import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  useEffect,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { DockSide, ProjectTerminalDock as ProjectTerminal } from "../../features/projects/model/projectTerminal";
import type { ProjectReturnMemory } from "../../features/projects/model/projectReturn";
import { syncDockBadge } from "../../features/notifications/model/dockBadge";
import { setWindowFocused } from "../../features/notifications/model/notifications";
import { loadCloseToTray } from "../../features/settings/model/settings";
import type { Session } from "../../features/sessions/model/session";
import type { WorkspaceTab } from "../../features/workspace/model/layout";
import { IS_MAC } from "../../platform/tauri/platform";
import {
  closeBusyWindow,
  closeCurrentWindow,
  hasInFlightSessions,
  hideCurrentWindow,
  persistLiveTranscripts,
  persistQuitState,
  setQuitWorkspace,
} from "../model/appLifecycle";

type WindowFocusSyncOptions = {
  sessions: Session[];
  sessionsRef: RefObject<Session[]>;
  flushHarnessEvents: () => void;
  flushForegroundHarnessEvents: () => void;
  projectTerminalFocusedRef: RefObject<boolean>;
  searchViewOpenRef: RefObject<boolean>;
  inboxViewOpenRef: RefObject<boolean>;
  notesViewOpenRef: RefObject<boolean>;
  automationsViewOpenRef: RefObject<boolean>;
  kanbanViewOpenRef: RefObject<boolean>;
  fleetViewOpenRef: RefObject<boolean>;
  mailViewOpenRef: RefObject<boolean>;
  ideasViewOpenRef: RefObject<boolean>;
  feedViewOpenRef: RefObject<boolean>;
  settingsOpenRef: RefObject<boolean>;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  setComposerFocusToken: Dispatch<SetStateAction<number>>;
};

export function useWindowFocusSync({
  sessions,
  sessionsRef,
  flushHarnessEvents,
  flushForegroundHarnessEvents,
  projectTerminalFocusedRef,
  searchViewOpenRef,
  inboxViewOpenRef,
  notesViewOpenRef,
  automationsViewOpenRef,
  kanbanViewOpenRef,
  fleetViewOpenRef,
  mailViewOpenRef,
  ideasViewOpenRef,
  feedViewOpenRef,
  settingsOpenRef,
  setComposerFocused,
  setComposerFocusToken,
}: WindowFocusSyncOptions) {
  useEffect(() => {
    syncDockBadge(sessions);
  }, [sessions]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void getCurrentWindow()
      .onFocusChanged(({ payload: focused }) => {
        setWindowFocused(focused);
        if (focused) {
          flushForegroundHarnessEvents();
          syncDockBadge(sessionsRef.current);
          if (
            document.activeElement === document.body &&
            !projectTerminalFocusedRef.current &&
            !searchViewOpenRef.current &&
            !inboxViewOpenRef.current &&
            !notesViewOpenRef.current &&
            !automationsViewOpenRef.current &&
            !kanbanViewOpenRef.current &&
            !fleetViewOpenRef.current &&
            !mailViewOpenRef.current &&
            !ideasViewOpenRef.current &&
            !feedViewOpenRef.current &&
            !settingsOpenRef.current
          ) {
            setComposerFocused(true);
            setComposerFocusToken((token) => token + 1);
          }
        }
      })
      .then((fn) => {
        unlisten = fn;
      });
    return () => {
      unlisten?.();
    };
    // Refs and state setters passed in are stable; the original deps stay.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flushForegroundHarnessEvents]);

  useEffect(() => {
    const onVisible = () => {
      // Flush on hiding too: WebKit can suspend a pending animation frame,
      // leaving the last output stranded until another event or activation.
      flushHarnessEvents();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [flushHarnessEvents]);
}

type WindowCloseOptions = {
  sessionsRef: RefObject<Session[]>;
  tabsRef: RefObject<WorkspaceTab[]>;
  activeTabIdRef: RefObject<string>;
  projectCwdRef: RefObject<string>;
  projectTerminalsRef: RefObject<ProjectTerminal[]>;
  lastDockSideRef: RefObject<DockSide | null>;
  readProjectReturnMemory: () => ProjectReturnMemory;
  flushHarnessEvents: () => void;
  keepWorkspaceTab: (tab: WorkspaceTab) => boolean;
};

export function useWindowCloseHandler({
  sessionsRef,
  tabsRef,
  activeTabIdRef,
  projectCwdRef,
  projectTerminalsRef,
  lastDockSideRef,
  readProjectReturnMemory,
  flushHarnessEvents,
  keepWorkspaceTab,
}: WindowCloseOptions) {
  useEffect(() => {
    let unlistenClose: (() => void) | undefined;
    const releaseQuit = setQuitWorkspace(
      () => sessionsRef.current,
      () => tabsRef.current,
      () => activeTabIdRef.current,
      () => projectCwdRef.current,
      () => projectTerminalsRef.current,
      readProjectReturnMemory,
      flushHarnessEvents,
      () => lastDockSideRef.current,
      keepWorkspaceTab,
    );
    void getCurrentWindow()
      .onCloseRequested(async (event) => {
        // Listening here makes close our job. Letting the default path run
        // calls JS `window.destroy`, which Tauri denies without a permission.
        event.preventDefault();
        if (
          IS_MAC &&
          (await invoke<boolean>("irgat_chat_keep_alive").catch(() => false))
        ) {
          flushHarnessEvents();
          void persistLiveTranscripts(sessionsRef.current);
          void hideCurrentWindow();
          return;
        }
        const toTray = loadCloseToTray();
        if (hasInFlightSessions(sessionsRef.current)) {
          flushHarnessEvents();
          if (!toTray && !IS_MAC) {
            void closeBusyWindow();
            return;
          }
          // Not `persistQuitState`: that marks the live turns interrupted.
          void persistLiveTranscripts(sessionsRef.current);
          void hideCurrentWindow();
          return;
        }
        void persistQuitState(
          sessionsRef.current,
          tabsRef.current,
          activeTabIdRef.current,
          projectCwdRef.current,
          readProjectReturnMemory(),
          "unload",
          projectTerminalsRef.current,
          lastDockSideRef.current ?? undefined,
          keepWorkspaceTab,
        ).finally(() => {
          void (toTray ? hideCurrentWindow() : closeCurrentWindow());
        });
      })
      .then((fn) => {
        unlistenClose = fn;
      });
    return () => {
      releaseQuit();
      unlistenClose?.();
    };
    // Refs passed in are stable; the original deps stay.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flushHarnessEvents, keepWorkspaceTab, readProjectReturnMemory]);
}
