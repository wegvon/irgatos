import {
  useEffect,
  useMemo,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { unmarkSilentAutoReview } from "../../features/code-pipeline/model/silentAutoReview";
import { irgatForSession, irgatLook } from "../../features/irgats/model/irgat";
import {
  dropRelays,
  relayApproval,
} from "../../features/irgats/model/irgatHabits";
import { ensureMainIrgat } from "../../features/irgats/model/mainIrgat";
import { ensureWatchIrgat } from "../../features/irgats/model/watchIrgat";
import { respondSessionApproval } from "../../features/local-engine/model/localEngineRouting";
import { announceSessionFinished } from "../../features/notifications/model/notifications";
import type { RecentProject } from "../../features/projects/model/recents";
import {
  keepRelayedSecrets,
  withdrawRunSecretCards,
} from "../../features/secrets/model/hiddenRunCards";
import { deleteSession } from "../../features/sessions/data/sessionStore";
import { sessionChildHarnesses } from "../../features/sessions/model/handoff";
import {
  type Block,
  type Session,
} from "../../features/sessions/model/session";
import { setLiveHost } from "../../features/voice/live/liveHost";
import {
  forgetHarnessSession,
  stopHarnessSession,
} from "../../integrations/harness";
import { type Submit } from "../controllers/sessionController";
import { archiveReviewerSession } from "../model/autoReviewArchive";
import { submitWithSettlement } from "../model/managedSubmission";
import { useCodePipelineWatcher } from "./useCodePipelineWatcher";
import { useCuaDriverAutoUpdate } from "./useCuaDriverAutoUpdate";
import { useHabitWebhooks } from "./useHabitWebhooks";
import { type useHistorySessionActions } from "./useHistorySessionActions";
import { type useHistorySync } from "./useHistorySync";
import { useIrgatHabits, type IrgatHabitHost } from "./useIrgatHabits";
import { useIrgatTasks } from "./useIrgatTasks";
import { useLightpandaAutostart } from "./useLightpandaAutostart";
import { useSemanticIndexScheduler } from "./useSemanticIndexScheduler";
import { useCodeGraphAutoRefresh } from "../../features/code-graph/model/codeGraph";

type Options = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  persistSession: ReturnType<typeof useHistorySync>["persistSession"];
  submitSession: Submit;
  submitSessionRef: RefObject<Submit>;
  ensureOpenSession: (sessionId: string) => Promise<Session | null>;
  stopSessionForRemoval: (sessionId: string) => Promise<Session | undefined>;
  onRemoveHistorySession: ReturnType<
    typeof useHistorySessionActions
  >["onRemoveHistorySession"];
  flushHarnessEvents: () => void;
  irgatReplies: { noteReply: (irgatId: string) => void };
  activeSessionIdRef: RefObject<string | undefined>;
  projectCwd: string;
  sidebarCwd: string;
  recents: readonly RecentProject[];
};

/**
 * What Irgats do outside a user's turn: posting into their chats, the voice
 * mode's live host, and the hidden runs habits, task wake-ups and the code
 * pipeline start. Keeps the main and watch Irgats set up.
 */
export function useIrgatBackgroundRuns({
  sessionsRef,
  setSessions,
  persistSession,
  submitSession,
  submitSessionRef,
  ensureOpenSession,
  stopSessionForRemoval,
  onRemoveHistorySession,
  flushHarnessEvents,
  irgatReplies,
  activeSessionIdRef,
  projectCwd,
  sidebarCwd,
  recents,
}: Options) {
  // onApproval is created once; it reaches the current helper through this.
  const decideIrgatBlockRef = useRef<
    (
      irgatId: string,
      blockId: string,
      decided: "allow" | "deny" | "cancelled",
    ) => void
  >(() => {});
  /** Adds a block to a Irgat's chat outside any turn, once no reply is streaming. */
  const appendToIrgat = (
    irgatId: string,
    block: Block,
    then?: (irgat: Session) => void,
    attempt = 0,
  ) => {
    const irgat = sessionsRef.current.find((session) => session.id === irgatId);
    if (!irgat) return;
    if (irgat.busy && attempt < 120) {
      window.setTimeout(
        () => appendToIrgat(irgatId, block, then, attempt + 1),
        5_000,
      );
      return;
    }
    const next: Session = { ...irgat, blocks: [...irgat.blocks, block] };
    sessionsRef.current = sessionsRef.current.map((session) =>
      session.id === irgatId ? next : session,
    );
    setSessions(sessionsRef.current);
    persistSession(next);
    then?.(next);
  };
  const decideIrgatBlock = (
    irgatId: string,
    blockId: string,
    decided: "allow" | "deny" | "cancelled",
  ) => {
    const decide = (session: Session) =>
      session.id === irgatId
        ? {
            ...session,
            blocks: session.blocks.map((block) =>
              block.id === blockId && block.approval
                ? { ...block, approval: { ...block.approval, decided } }
                : block,
            ),
          }
        : session;
    sessionsRef.current = sessionsRef.current.map(decide);
    setSessions(sessionsRef.current);
    persistSession(
      sessionsRef.current.find((session) => session.id === irgatId),
    );
  };
  decideIrgatBlockRef.current = decideIrgatBlock;
  const appendLiveRef = useRef(appendToIrgat);
  appendLiveRef.current = appendToIrgat;
  useEffect(
    () =>
      setLiveHost({
        session: (sessionId) => {
          const session = sessionsRef.current.find(
            (candidate) => candidate.id === sessionId,
          );
          return session
            ? {
                id: session.id,
                title: irgatForSession(session.id)
                  ? irgatLook(irgatForSession(session.id)!).name
                  : session.title,
                cwd: session.cwd,
                blocks: session.blocks,
              }
            : undefined;
        },
        append: (sessionId, block) => appendLiveRef.current(sessionId, block),
        delegate: async (sessionId, prompt) => {
          let settle!: (text: string | undefined) => void;
          const done = new Promise<string | undefined>((resolve) => {
            settle = resolve;
          });
          const accepted = await submitSessionRef.current(
            sessionId,
            prompt,
            [],
            {
              onSettled: (outcome) =>
                settle(
                  outcome.status === "completed" ? outcome.text : undefined,
                ),
            },
          );
          return accepted
            ? { started: true, done }
            : {
                started: false,
                reason: "The agent could not take the work right now",
              };
        },
      }),
    // Refs only: the host is set once.
    [sessionsRef, submitSessionRef],
  );

  // The main Irgat follows every project that comes onto the rail.
  useEffect(() => {
    void ensureMainIrgat(projectCwd).catch(() => undefined);
  }, [projectCwd, recents]);

  // The watch Irgat keeps an eye on servers and sites; set up once.
  useEffect(() => {
    void ensureWatchIrgat().catch(() => undefined);
  }, []);

  useLightpandaAutostart();
  useCuaDriverAutoUpdate();
  useHabitWebhooks();
  // Habits and task wake-ups run the same way: a hidden run per job.
  const irgatRunHost: IrgatHabitHost = {
    sessions: () => sessionsRef.current,
    open: async (id) => (await ensureOpenSession(id)) ?? undefined,
    add: (session) => {
      sessionsRef.current = [...sessionsRef.current, session];
      setSessions(sessionsRef.current);
    },
    run: (id, prompt) =>
      new Promise((resolve) => {
        void submitWithSettlement({
          submit: (onSettled) => submitSession(id, prompt, [], { onSettled }),
          onSettled: resolve,
          rejectionMessage: "The habit's run could not start.",
        });
      }),
    remove: async (id) => {
      const open = await stopSessionForRemoval(id);
      if (open)
        await Promise.all(
          sessionChildHarnesses(open).map((harness) =>
            forgetHarnessSession(harness, id),
          ),
        );
      // Deleting it ends its values; ones the user saved on a relayed card stay.
      await keepRelayedSecrets(sessionsRef.current, id);
      await deleteSession(id, []);
      sessionsRef.current = sessionsRef.current.filter(
        (session) => session.id !== id,
      );
      setSessions(sessionsRef.current);
    },
    post: (irgatId, habit, text, name, artifacts, cards) =>
      appendToIrgat(
        irgatId,
        {
          id: crypto.randomUUID(),
          role: "assistant",
          text,
          irgatHabit: { id: habit.id, name: habit.name, at: Date.now() },
          ...(artifacts?.length ? { artifactCards: artifacts } : {}),
          ...(cards?.length ? { irgatCards: cards } : {}),
        },
        (posted) => {
          irgatReplies.noteReply(irgatId);
          void announceSessionFinished(
            { ...posted, title: name },
            irgatId === activeSessionIdRef.current,
          );
        },
      ),
    // The chat shows it like any approval, and the usual approval banner
    // fires for the Irgat; the answer is routed back in onApproval.
    askApproval: (irgatId, habit, runId, block) => {
      const blockId = crypto.randomUUID();
      const requestId = relayApproval({
        irgatId,
        runId,
        requestId: block.approval!.requestId,
        blockId,
      });
      appendToIrgat(irgatId, {
        id: blockId,
        role: "approval",
        text: block.text,
        ...(block.tool ? { tool: block.tool } : {}),
        approval: { requestId },
        irgatHabit: { id: habit.id, name: habit.name, at: Date.now() },
      });
    },
    endApprovals: (runId) => {
      for (const relay of dropRelays(runId))
        decideIrgatBlock(relay.irgatId, relay.blockId, "cancelled");
      const withdrawn = withdrawRunSecretCards(sessionsRef.current, runId);
      if (!withdrawn.length) return;
      sessionsRef.current = sessionsRef.current.map(
        (session) => withdrawn.find((next) => next.id === session.id) ?? session,
      );
      setSessions(sessionsRef.current);
      withdrawn.forEach(persistSession);
    },
    respond: (runId, requestId, decision) => {
      const run = sessionsRef.current.find((session) => session.id === runId);
      if (run) respondSessionApproval(run.harness, run.id, requestId, decision);
    },
  };
  useIrgatHabits(irgatRunHost);
  useIrgatTasks(irgatRunHost);
  const pipelineProjectPaths = useMemo(
    () => recents.map((item) => item.path).filter(Boolean),
    [recents],
  );
  useCodePipelineWatcher(
    {
      ...irgatRunHost,
      archive: (id) =>
        archiveReviewerSession(id, {
          flush: flushHarnessEvents,
          find: (sessionId) =>
            sessionsRef.current.find((session) => session.id === sessionId),
          stop: stopHarnessSession,
          forget: forgetHarnessSession,
          archive: (sessionId) =>
            onRemoveHistorySession(sessionId, "archive", true, "cli"),
          keep: (sessionId) => {
            unmarkSilentAutoReview(sessionId);
            const open = sessionsRef.current.find(
              (session) => session.id === sessionId,
            );
            if (open) persistSession(open);
          },
        }),
    },
    pipelineProjectPaths,
  );
  useSemanticIndexScheduler(sidebarCwd, recents);
  useCodeGraphAutoRefresh(sidebarCwd, recents);

  return { decideIrgatBlockRef, appendLiveRef, pipelineProjectPaths };
}
