import {
  useCallback,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  HANDOFF_TITLE,
  buildDeterministicHandoff,
  buildHandoffComposerCard,
  sessionThroughTurn,
} from "../../features/sessions/model/handoff";
import {
  mergeModelSettings,
  resolveModel,
} from "../../features/sessions/model/models";
import {
  SECOND_OPINION_TITLE,
  buildSecondOpinionRequest,
  harnessForTurn,
  turnEditedFiles,
  turnUserRequest,
} from "../../features/sessions/model/secondOpinion";
import {
  formatSessionTitle,
  newDefaultSession,
  newSession,
  sessionDisplayTitle,
  sessionWorkCwd,
  type Block,
  type ModelTarget,
  type Session,
} from "../../features/sessions/model/session";
import {
  leafIds,
  newTab,
  splitPane,
  type WorkspaceTab,
} from "../../features/workspace/model/layout";
import type { Submit } from "../controllers/sessionController";
import { useBtwThreads } from "./useBtwThreads";
import type { useHistorySync } from "./useHistorySync";
import type { useSidePanes } from "./useSidePanes";

type SidePanes = ReturnType<typeof useSidePanes>;

type SessionBesideActionsOptions = {
  sessions: Session[];
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  tabsRef: RefObject<WorkspaceTab[]>;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  activeTabIdRef: RefObject<string>;
  setActiveTabId: (id: string) => void;
  appendTab: (tab: WorkspaceTab, cwd?: string) => void;
  setProjectTerminalFocused: Dispatch<SetStateAction<boolean>>;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  sessionDefaults: Session | undefined;
  sidePaneKeyRef: SidePanes["sidePaneKeyRef"];
  newChatBesideRef: SidePanes["newChatBesideRef"];
  onSubmit: (...args: Parameters<Submit>) => boolean;
  persistSession: ReturnType<typeof useHistorySync>["persistSession"];
};

/**
 * Chats opened beside another one, split right of it: a new chat, a second
 * opinion from another model, a handoff, and the chat's /btw side threads.
 */
export function useSessionBesideActions({
  sessions,
  sessionsRef,
  setSessions,
  tabsRef,
  setTabs,
  activeTabIdRef,
  setActiveTabId,
  appendTab,
  setProjectTerminalFocused,
  setComposerFocused,
  sessionDefaults,
  sidePaneKeyRef,
  newChatBesideRef,
  onSubmit,
  persistSession,
}: SessionBesideActionsOptions) {
  const openSessionBeside = useCallback(
    (
      sourceId: string,
      session: Session,
      cwd: string,
      focusComposer = false,
    ) => {
      const nextSessions = [...sessionsRef.current, session];
      sessionsRef.current = nextSessions;
      setSessions(nextSessions);

      const tab = tabsRef.current.find((entry) =>
        leafIds(entry.layout).includes(sourceId),
      );
      if (tab) {
        const nextTabs = tabsRef.current.map((entry) =>
          entry.id === tab.id
            ? {
                ...entry,
                layout: splitPane(entry.layout, sourceId, "right", session.id),
                focusedId: session.id,
                diffFocused: false,
              }
            : entry,
        );
        tabsRef.current = nextTabs;
        setTabs(nextTabs);
        if (tab.id !== activeTabIdRef.current) setActiveTabId(tab.id);
      } else {
        const nextTab = newTab(session.id);
        appendTab(nextTab, cwd);
        setActiveTabId(nextTab.id);
      }

      setProjectTerminalFocused(false);
      setComposerFocused(focusComposer);
    },
    [
      activeTabIdRef,
      appendTab,
      sessionsRef,
      setActiveTabId,
      setComposerFocused,
      setProjectTerminalFocused,
      setSessions,
      setTabs,
      tabsRef,
    ],
  );

  /**
   * A pane header's "New chat beside": a new chat on the Irgat or Chat page,
   * or a new session in the pane's project, split right of it.
   */
  const onNewSessionBeside = useCallback(
    (sourceId: string) => {
      if (sidePaneKeyRef.current) {
        newChatBesideRef.current();
        return;
      }
      const source = sessionsRef.current.find(
        (session) => session.id === sourceId,
      );
      if (!source) return;
      const session = newDefaultSession(
        source.cwd,
        sessionDefaults?.runtimeMode,
      );
      openSessionBeside(sourceId, session, source.cwd, true);
    },
    [
      newChatBesideRef,
      openSessionBeside,
      sessionDefaults?.runtimeMode,
      sessionsRef,
      sidePaneKeyRef,
    ],
  );

  const onSecondOpinion = useCallback(
    (sourceId: string, target: ModelTarget, turn: Block[]) => {
      const source = sessionsRef.current.find(
        (session) => session.id === sourceId,
      );
      if (!source || source.worktreeRemoved) return;
      const { harness, model, modelSettings } = target;
      const cwd = sessionWorkCwd(source);
      const from = harnessForTurn(source.blocks, turn, source.harness);
      const request = buildSecondOpinionRequest({
        from,
        to: harness,
        turn,
        cwd,
      });
      const session = {
        ...newSession(harness, source.cwd, model, source.runtimeMode),
        worktreeCwd: source.worktreeCwd,
        branch: source.branch,
        modelSettings: mergeModelSettings(
          resolveModel(harness, model),
          modelSettings,
        ),
        title: formatSessionTitle(harness, SECOND_OPINION_TITLE),
      };
      openSessionBeside(sourceId, session, source.cwd);
      onSubmit(session.id, request.prompt, [], request.options);
    },
    [onSubmit, openSessionBeside, sessionsRef],
  );
  const { onBtwSubmit, onBtwModelChange, onBtwDelete, onBtwStop, onBtwRetry } =
    useBtwThreads({ sessions, sessionsRef, setSessions, persistSession });

  const onHandoff = useCallback(
    (sourceId: string, target: ModelTarget, turn: Block[]) => {
      const source = sessionsRef.current.find(
        (session) => session.id === sourceId,
      );
      if (!source || source.worktreeRemoved) return;
      const { harness, model, modelSettings } = target;
      const cwd = sessionWorkCwd(source);
      const from = harnessForTurn(source.blocks, turn, source.harness);
      const sliced = sessionThroughTurn(source, turn);
      const userRequest = turnUserRequest(turn);
      const files = turnEditedFiles(sliced.blocks, cwd);
      const display = sessionDisplayTitle(source.title, source.harness);
      const session = {
        ...newSession(harness, source.cwd, model, source.runtimeMode),
        worktreeCwd: source.worktreeCwd,
        branch: source.branch,
        modelSettings: mergeModelSettings(
          resolveModel(harness, model),
          modelSettings,
        ),
        title: formatSessionTitle(
          harness,
          display === "New session" ? HANDOFF_TITLE : display,
        ),
        handoffCard: buildHandoffComposerCard({
          from,
          to: harness,
          brief: buildDeterministicHandoff(sliced),
          userRequest,
          files,
        }),
      };
      openSessionBeside(sourceId, session, source.cwd, true);
    },
    [openSessionBeside, sessionsRef],
  );

  return {
    onNewSessionBeside,
    onSecondOpinion,
    onBtwSubmit,
    onBtwModelChange,
    onBtwDelete,
    onBtwStop,
    onBtwRetry,
    onHandoff,
  };
}
