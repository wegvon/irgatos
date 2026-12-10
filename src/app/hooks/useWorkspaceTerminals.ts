import { useCallback } from "react";
import {
  findProjectTerminal,
  mapProjectTerminal,
  withDockOpen,
} from "../../features/projects/model/projectTerminal";
import { sessionWorkCwd } from "../../features/sessions/model/session";
import {
  openTerminalInWorkspace,
  type OpenTerminalInWorkspaceContext,
  revealTerminalTab,
  type RevealTerminalTabContext,
} from "../controllers/workspaceLayoutController";

type Options = OpenTerminalInWorkspaceContext &
  RevealTerminalTabContext & {
    projectCwd: string;
  };

/** Opening, revealing and adding terminals in the dock or as workspace tabs. */
export function useWorkspaceTerminals({
  activeTab,
  activeTabIdRef,
  appendTab,
  focusProjectTerminal,
  openProjectTerminal,
  persistence,
  projectCwd,
  projectCwdRef,
  projectTerminalsRef,
  sessionsRef,
  setActiveTabId,
  setComposerFocused,
  setProjectTerminalFocused,
  setProjectTerminals,
  setSessions,
  setTabs,
  sidebarCwd,
  tabsRef,
  terminalCwd,
  viewDockRef,
}: Options) {
  const onOpenTerminal = useCallback(
    (cwd: string, asWorkspaceTab = false, occupySessionId?: string) =>
      openTerminalInWorkspace(
        {
          terminalCwd,
          viewDockRef,
          openProjectTerminal,
          projectCwdRef,
          activeTab,
          sidebarCwd,
          appendTab,
          setActiveTabId,
          setComposerFocused,
          sessionsRef,
          persistence,
          setSessions,
          setTabs,
        },
        cwd,
        asWorkspaceTab,
        occupySessionId,
      ),
    [
      terminalCwd,
      viewDockRef,
      openProjectTerminal,
      projectCwdRef,
      activeTab,
      sidebarCwd,
      appendTab,
      setActiveTabId,
      setComposerFocused,
      sessionsRef,
      persistence,
      setSessions,
      setTabs,
    ],
  );

  const onNewTerminal = useCallback(() => {
    // A Irgat or chat opens its shells in its own folder, in its own dock.
    if (viewDockRef.current.kind !== "project") {
      openProjectTerminal(viewDockRef.current.path);
      return;
    }
    onOpenTerminal(terminalCwd);
  }, [viewDockRef, onOpenTerminal, terminalCwd, openProjectTerminal]);

  const onShowProjectTerminal = useCallback(() => {
    const path = viewDockRef.current.path;
    const dock = findProjectTerminal(projectTerminalsRef.current, path);
    if (dock && dock.pane.files.length > 0) {
      if (!dock.open) {
        setProjectTerminals((prev) =>
          mapProjectTerminal(prev, path, (entry) => withDockOpen(entry, true)),
        );
      }
      focusProjectTerminal();
      return;
    }
    onNewTerminal();
  }, [
    focusProjectTerminal,
    onNewTerminal,
    projectTerminalsRef,
    setProjectTerminals,
    viewDockRef,
  ]);

  const onNewTerminalInSession = useCallback(
    (sessionId: string) => {
      const session = sessionsRef.current.find(
        (entry) => entry.id === sessionId,
      );
      if (session?.worktreeRemoved) return;
      onOpenTerminal(
        session ? sessionWorkCwd(session) : projectCwd,
        false,
        sessionId,
      );
    },
    [onOpenTerminal, projectCwd, sessionsRef],
  );

  /** Bring a running terminal forward; with `toggle`, a showing one hides. */
  const revealTerminal = useCallback(
    (fileId: string, toggle: boolean) =>
      revealTerminalTab(
        {
          projectTerminalsRef,
          setProjectTerminals,
          setProjectTerminalFocused,
          focusProjectTerminal,
          tabsRef,
          activeTabIdRef,
          setComposerFocused,
          setActiveTabId,
          setTabs,
        },
        fileId,
        toggle,
      ),
    [
      activeTabIdRef,
      focusProjectTerminal,
      projectTerminalsRef,
      setActiveTabId,
      setComposerFocused,
      setProjectTerminalFocused,
      setProjectTerminals,
      setTabs,
      tabsRef,
    ],
  );

  const onToggleRunningTerminal = useCallback(
    (fileId: string) => revealTerminal(fileId, true),
    [revealTerminal],
  );

  const onNewTerminalTab = useCallback(() => {
    onOpenTerminal(terminalCwd, true);
  }, [terminalCwd, onOpenTerminal]);

  return {
    onNewTerminal,
    onNewTerminalInSession,
    onNewTerminalTab,
    onOpenTerminal,
    onShowProjectTerminal,
    onToggleRunningTerminal,
    revealTerminal,
  };
}
