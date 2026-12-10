import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  type WorkspaceTab,
  leafIds,
  newTab,
} from "../../../features/workspace/model/layout";
import type { SubmissionAcceptance } from "../../model/submissionAcceptance";
import {
  HARNESS_LABEL,
  formatSessionTitle,
  type Attachment,
  type Session,
  newSession,
  type LinkedWorkItem,
} from "../../../features/sessions/model/session";
import {
  holdAccountId,
  usageLimitRegistry,
} from "../../../features/quotas/model/usageLimitStore";
import { automationHoldId } from "../../../features/quotas/model/usageLimitRegistry";
import { looksLikeProject } from "../../../features/projects/model/recents";
import { linkedWorkItemFromAutomationEvent } from "../../../features/sessions/model/sessionWorkItem";
import { submitWithSettlement } from "../../model/managedSubmission";
import type { SidebarTabId } from "../../../features/settings/model/appearance";
import {
  loadSessionFolders,
  placeSessionInFolder,
  saveSessionFolders,
} from "../../../features/sessions/model/sessionFolders";
import {
  startAutomationRun,
  updateAutomationRun,
  type Automation,
  type AutomationRun,
} from "../../../features/automations/model/automations";
import { previousConversation } from "../../../features/automations/model/automationReuse";
import type { SubmitOptions } from "./sessionHelpers";

export type LaunchAutomationRunContext = {
  heldAutomationRuns: RefObject<
    Map<
      string,
      {
        automation: Automation;
        run: AutomationRun;
        prompt: string;
        sourceWorkItem?: LinkedWorkItem;
      }
    >
  >;
  automationSessionReservations: RefObject<Set<string>>;
  ensureOpenSession: (sessionId: string) => Promise<Session | null>;
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  appendTab: (tab: WorkspaceTab, cwd?: string) => void;
  setActiveTabId: (id: string) => void;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  tabsRef: RefObject<WorkspaceTab[]>;
  focusOpenSession: (sessionId: string) => boolean;
  setSearchViewOpen: Dispatch<SetStateAction<boolean>>;
  setInboxViewOpen: Dispatch<SetStateAction<boolean>>;
  setNotesViewOpen: Dispatch<SetStateAction<boolean>>;
  setAutomationsViewOpen: Dispatch<SetStateAction<boolean>>;
  setKanbanViewOpen: Dispatch<SetStateAction<boolean>>;
  setFleetViewOpen: (open: boolean) => void;
  setSidebarTab: (tab: SidebarTabId, project?: string) => void;
  submitSession: (
    sessionId: string,
    text: string,
    attachments?: Attachment[],
    options?: SubmitOptions,
  ) => SubmissionAcceptance;
};

export async function launchAutomationRun(
  ctx: LaunchAutomationRunContext,
  automation: Automation,
  run: AutomationRun,
  reveal = false,
  prompt = run.prompt ?? automation.prompt,
  sourceWorkItem?: LinkedWorkItem,
  force = false,
) {
  const {
    heldAutomationRuns,
    automationSessionReservations,
    ensureOpenSession,
    sessionsRef,
    setSessions,
    appendTab,
    setActiveTabId,
    setComposerFocused,
    tabsRef,
    focusOpenSession,
    setSearchViewOpen,
    setInboxViewOpen,
    setNotesViewOpen,
    setAutomationsViewOpen,
    setKanbanViewOpen,
    setFleetViewOpen,
    setSidebarTab,
    submitSession,
  } = ctx;
  // A scheduled run whose provider is out of quota waits, still pending,
  // for the reset instead of failing. A manual run is the user's call.
  if (!force && run.trigger !== "manual") {
    const accountId = holdAccountId(
      automation.harness,
      undefined,
      automation.cwd,
    );
    if (usageLimitRegistry.get(automation.harness, accountId)) {
      const id = automationHoldId(run.id);
      heldAutomationRuns.current.set(id, {
        automation,
        run,
        prompt,
        ...(sourceWorkItem ? { sourceWorkItem } : {}),
      });
      usageLimitRegistry.holdWork({
        id,
        kind: "automation",
        harness: automation.harness,
        accountId,
        label: automation.name,
        ownerId: automation.id,
      });
      return;
    }
  }
  let reservationId: string | undefined;
  let releaseAfterSettle = false;
  const releaseReservation = () => {
    if (!reservationId) return;
    automationSessionReservations.current.delete(reservationId);
    reservationId = undefined;
  };
  try {
    // Claim it: one window executes a run, and only while its automation
    // still exists and is on. A run that waited starts with the
    // automation's current settings; an Inbox event run keeps its own
    // prompt, written for that event.
    const started = await startAutomationRun(run.id);
    if (!started) return;
    automation = started.automation;
    if (run.trigger !== "event") prompt = automation.prompt;
    run = started.run;
    const eventRun = run.trigger === "event";
    const linkedWorkItem =
      sourceWorkItem ?? linkedWorkItemFromAutomationEvent(run);
    // Continue the last run: from history when its tab was closed.
    const previous =
      automation.reuseSession &&
      automation.lastSessionId &&
      automation.workspaceMode !== "worktree"
        ? await ensureOpenSession(automation.lastSessionId).catch(() => null)
        : undefined;
    const continuing = previousConversation(
      automation,
      previous,
      automationSessionReservations.current,
    );
    if (continuing.kind === "busy") {
      await updateAutomationRun(run.id, "skipped", {
        error: continuing.reason,
      });
      return;
    }
    const startNote = continuing.kind === "new" ? continuing.note : undefined;
    let session = continuing.kind === "reuse" ? continuing.session : undefined;

    if (!session) {
      session = {
        ...newSession(
          automation.harness,
          automation.cwd,
          automation.model,
          automation.runtimeMode,
          automation.modelSettings,
        ),
        title: eventRun
          ? HARNESS_LABEL[automation.harness]
          : formatSessionTitle(automation.harness, automation.name),
        automationId: automation.id,
        ...(linkedWorkItem ? { linkedWorkItem } : {}),
        ...(automation.workspaceMode === "worktree"
          ? { workspaceMode: "worktree" as const, worktreeBase: "HEAD" }
          : automation.workspaceMode === "existing" && automation.worktreeCwd
            ? { worktreeCwd: automation.worktreeCwd }
            : {}),
      };
      const nextSessions = [...sessionsRef.current, session];
      sessionsRef.current = nextSessions;
      setSessions(nextSessions);
      const tab = newTab(session.id);
      appendTab(tab, automation.cwd);
      if (reveal) {
        setActiveTabId(tab.id);
        setComposerFocused(false);
      }
    } else {
      const stamped = {
        ...session,
        automationId: automation.id,
        model: automation.model,
        modelSettings: automation.modelSettings ?? {},
        runtimeMode: automation.runtimeMode,
        ...(linkedWorkItem ? { linkedWorkItem } : {}),
      };
      session = stamped;
      const nextSessions = sessionsRef.current.map((entry) =>
        entry.id === stamped.id ? stamped : entry,
      );
      sessionsRef.current = nextSessions;
      setSessions(nextSessions);
      const reusedId = session.id;
      if (
        !tabsRef.current.some((tab) => leafIds(tab.layout).includes(reusedId))
      ) {
        const tab = newTab(reusedId);
        appendTab(tab, automation.cwd);
        if (reveal) {
          setActiveTabId(tab.id);
          setComposerFocused(false);
        }
      } else if (reveal) {
        focusOpenSession(session.id);
      }
    }

    reservationId = session.id;
    automationSessionReservations.current.add(session.id);

    if (automation.sessionFolderId && looksLikeProject(automation.cwd)) {
      saveSessionFolders(
        automation.cwd,
        placeSessionInFolder(loadSessionFolders(automation.cwd), session.id, {
          kind: "existing",
          folderId: automation.sessionFolderId,
        }),
      );
    }

    if (reveal) {
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setKanbanViewOpen(false);
      setFleetViewOpen(false);
      setSidebarTab("sessions", session.cwd);
    }

    await updateAutomationRun(run.id, "running", {
      sessionId: session.id,
    });
    // From here the settlement callback owns reservation cleanup, including
    // a rejected submission that never starts an agent turn.
    releaseAfterSettle = true;
    await submitWithSettlement({
      submit: (onSettled) =>
        submitSession(session.id, prompt, [], {
          refreshTitle: eventRun,
          onSettled,
        }),
      rejectionMessage: "The selected agent session could not start this run.",
      onSettled: (outcome) => {
        const status =
          outcome.status === "completed"
            ? "succeeded"
            : outcome.status === "cancelled"
              ? "cancelled"
              : "failed";
        const error = outcome.error ?? startNote;
        void updateAutomationRun(run.id, status, {
          sessionId: session.id,
          ...(error ? { error } : {}),
        })
          .catch(() => undefined)
          .finally(releaseReservation);
      },
    });
  } catch (reason: unknown) {
    await updateAutomationRun(run.id, "failed", {
      error: reason instanceof Error ? reason.message : String(reason),
    }).catch(() => undefined);
    throw reason;
  } finally {
    if (!releaseAfterSettle) releaseReservation();
  }
}
