import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { HarnessEventQueue } from "../model/harnessFlush";
import { LocalEngineUpdateQueue } from "../model/localEngineFlush";
import { updateSessionState } from "../model/sessionState";
import { mergeLocalEngineTurn } from "../../features/local-engine/model/localEngineTransport";
import { syncDockBadge } from "../../features/notifications/model/dockBadge";
import { isSilentAutoReview } from "../../features/code-pipeline/model/silentAutoReview";
import { loadIdleAgentLimit } from "../../features/settings/model/settings";
import {
  applyHarnessEvents,
  configureHarnessIdlePark,
} from "../../integrations/harness";
import type { Session } from "../../features/sessions/model/session";
import { leafIds, type WorkspaceTab } from "../../features/workspace/model/layout";

/** Which sessions are on screen right now, for the event queues' cadence. */
export type ForegroundSurface = {
  workspaceVisible: boolean;
  standaloneSessionId?: string;
  /** A session shown beside the Irgat's chat. */
  sideSessionId?: string;
};

export type ForegroundViews = {
  searchViewOpen: boolean;
  inboxViewOpen: boolean;
  notesViewOpen: boolean;
  automationsViewOpen: boolean;
  kanbanViewOpen: boolean;
  fleetViewOpen: boolean;
  mailViewOpen: boolean;
  ideasViewOpen: boolean;
  feedViewOpen: boolean;
  chatViewOpen: boolean;
  settingsOpen: boolean;
  irgatViewId: string | null;
  inboxAskSessionId: string | undefined;
  freeChatId: string | undefined;
  shownIrgatSessionId: string | undefined;
};

export function foregroundSurface(views: ForegroundViews): ForegroundSurface {
  const {
    searchViewOpen,
    inboxViewOpen,
    notesViewOpen,
    automationsViewOpen,
    kanbanViewOpen,
    fleetViewOpen,
    mailViewOpen,
    ideasViewOpen,
    feedViewOpen,
    chatViewOpen,
    settingsOpen,
    irgatViewId,
  } = views;
  return {
    workspaceVisible:
      !searchViewOpen &&
      !inboxViewOpen &&
      !notesViewOpen &&
      !automationsViewOpen &&
      !kanbanViewOpen &&
      !fleetViewOpen &&
      !mailViewOpen &&
      !ideasViewOpen &&
      !feedViewOpen &&
      !chatViewOpen &&
      !settingsOpen &&
      !irgatViewId,
    standaloneSessionId: inboxViewOpen
      ? views.inboxAskSessionId
      : chatViewOpen && !settingsOpen && !searchViewOpen
        ? views.freeChatId
        : !searchViewOpen &&
            !notesViewOpen &&
            !automationsViewOpen &&
            !kanbanViewOpen &&
            !fleetViewOpen &&
            !mailViewOpen &&
            !ideasViewOpen &&
            !feedViewOpen &&
            !chatViewOpen &&
            !settingsOpen
          ? (irgatViewId ?? undefined)
          : undefined,
    sideSessionId:
      !inboxViewOpen &&
      !searchViewOpen &&
      !notesViewOpen &&
      !automationsViewOpen &&
      !kanbanViewOpen &&
      !fleetViewOpen &&
      !mailViewOpen &&
      !ideasViewOpen &&
      !feedViewOpen &&
      !chatViewOpen &&
      !settingsOpen
        ? views.shownIrgatSessionId
        : undefined,
  };
}

/** Whether a session's output shows on screen in the given surface. */
export function isForegroundSession(
  surface: ForegroundSurface,
  tab: WorkspaceTab | undefined,
  sessionId: string,
): boolean {
  // Standalone conversations live outside the workspace tab tree.
  return (
    surface.standaloneSessionId === sessionId ||
    surface.sideSessionId === sessionId ||
    (surface.workspaceVisible &&
      !!tab &&
      (leafIds(tab.layout).includes(sessionId) ||
        tab.editorPanes.some((pane) =>
          pane.files.some(
            (file) =>
              file.id === pane.activeFileId &&
              file.agent?.sessionId === sessionId,
          ),
        )))
  );
}

type Options = {
  views: ForegroundViews;
  tabsRef: RefObject<WorkspaceTab[]>;
  activeTabIdRef: RefObject<string>;
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
};

/**
 * The harness and local-engine event queues: visible output advances per
 * frame, hidden streams keep their own cadence.
 */
export function useSessionEventQueues({
  views,
  tabsRef,
  activeTabIdRef,
  sessionsRef,
  setSessions,
}: Options) {
  const foregroundSurfaceRef = useRef<ForegroundSurface>({
    workspaceVisible: true,
  });
  foregroundSurfaceRef.current = foregroundSurface(views);
  const [harnessEvents] = useState(
    () =>
      new HarnessEventQueue(
        (sessionId) =>
          isForegroundSession(
            foregroundSurfaceRef.current,
            tabsRef.current.find((entry) => entry.id === activeTabIdRef.current),
            sessionId,
          ),
        (batches) => {
          const previous = sessionsRef.current;
          const next = updateSessionState(
            sessionsRef,
            setSessions,
            (current) => {
              const updated = current.map((session) => {
                const events = batches.get(session.id);
                return events ? applyHarnessEvents(session, events) : session;
              });
              return updated.some((session, index) => session !== current[index])
                ? updated
                : current;
            },
          );
          if (next !== previous) syncDockBadge(next);
        },
        // A headless Auto Review re-renders the app once, when its turn ends.
        isSilentAutoReview,
      ),
  );
  // Engine pushes land once per cadence for all chats, not once per push.
  const [engineUpdates] = useState(
    () =>
      new LocalEngineUpdateQueue(
        harnessEvents.isForeground,
        (batches) => {
          // Events these chats got before this output still land first.
          for (const id of batches.keys()) harnessEvents.flushSession(id);
          const previous = sessionsRef.current;
          const next = updateSessionState(
            sessionsRef,
            setSessions,
            (current) => {
              let changed = false;
              const updated = current.map((session) => {
                const update = batches.get(session.id);
                if (!update) return session;
                changed = true;
                return mergeLocalEngineTurn(session, update);
              });
              return changed ? updated : current;
            },
          );
          if (next !== previous) syncDockBadge(next);
        },
        // A headless Auto Review re-renders the app once, when its turn ends.
        isSilentAutoReview,
      ),
  );
  // Cap warm agent CLIs, sparing the conversations on screen.
  useEffect(() => {
    configureHarnessIdlePark({
      limit: loadIdleAgentLimit,
      keep: harnessEvents.isForeground,
    });
  }, [harnessEvents]);
  // Lifecycle flushes land held engine output too, ahead of later events.
  const [flushHarnessEvents] = useState(() => () => {
    engineUpdates.flush();
    harnessEvents.flush();
  });
  const [flushForegroundHarnessEvents] = useState(() => () => {
    engineUpdates.flushForeground();
    harnessEvents.flushForeground();
  });
  return {
    harnessEvents,
    engineUpdates,
    flushHarnessEvents,
    flushForegroundHarnessEvents,
  };
}
