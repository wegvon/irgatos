import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  type RefObject,
} from "react";
import { isFreeChatCwd } from "../../features/freechat/model/freeChat";
import {
  applyDockGridStyle,
  findProjectTerminal,
  type ProjectTerminalDock,
  type ViewDock,
} from "../../features/projects/model/projectTerminal";
import { pathKey } from "../../shared/lib/paths";
import { type useProjectTerminalDock } from "./useProjectTerminalDock";
import { type useWorkspaceTerminals } from "./useWorkspaceTerminals";

type Options = {
  projectTerminals: ProjectTerminalDock[];
  projectTerminalsRef: RefObject<ProjectTerminalDock[]>;
  currentViewDock: ViewDock;
  viewDockRef: RefObject<ViewDock>;
  currentProjectDock: ProjectTerminalDock | undefined;
  dockVisible: boolean;
  dockTerminalAllowed: boolean;
  onProjectTerminalSize: ReturnType<
    typeof useProjectTerminalDock
  >["onProjectTerminalSize"];
  onNewTerminal: ReturnType<typeof useWorkspaceTerminals>["onNewTerminal"];
  onShowProjectTerminal: ReturnType<
    typeof useWorkspaceTerminals
  >["onShowProjectTerminal"];
};

/**
 * Sizing of the terminal docks: the workspace grid's dock, painted live while
 * it is dragged, and the chat view's docks, each rendered once into a host
 * node the chat view adopts.
 */
export function useDockLayout({
  projectTerminals,
  projectTerminalsRef,
  currentViewDock,
  viewDockRef,
  currentProjectDock,
  dockVisible,
  dockTerminalAllowed,
  onProjectTerminalSize,
  onNewTerminal,
  onShowProjectTerminal,
}: Options) {
  const dockGridRef = useRef<HTMLDivElement>(null);
  const dockDragSize = useRef<number | null>(null);
  const paintDockSize = useCallback(
    (size: number) => {
      const dock = findProjectTerminal(
        projectTerminalsRef.current,
        viewDockRef.current.path,
      );
      const el = dockGridRef.current;
      if (!dock || !el || viewDockRef.current.kind === "chat") return;
      dockDragSize.current = size;
      applyDockGridStyle(el, dock.side, size);
    },
    [projectTerminalsRef, viewDockRef],
  );
  const commitDockSize = useCallback(
    (size: number) => {
      dockDragSize.current = null;
      onProjectTerminalSize(size);
    },
    [onProjectTerminalSize],
  );
  // The chat's dock lives in the chat view, so the workspace grid leaves it.
  const workspaceDocks = useMemo(
    () => projectTerminals.filter((dock) => !isFreeChatCwd(dock.projectPath)),
    [projectTerminals],
  );
  const chatDocks = useMemo(
    () => projectTerminals.filter((dock) => isFreeChatCwd(dock.projectPath)),
    [projectTerminals],
  );
  // Each chat dock renders once, into a host node the chat view adopts while
  // it is open, so leaving the chat keeps its shells alive.
  const chatDockHosts = useRef(new Map<string, HTMLDivElement>());
  const chatDockHost = useCallback((projectPath: string) => {
    const key = pathKey(projectPath);
    let host = chatDockHosts.current.get(key);
    if (!host) {
      host = document.createElement("div");
      host.className = "h-full min-h-0 min-w-0";
      chatDockHosts.current.set(key, host);
    }
    return host;
  }, []);
  const paintChatDockSize = useCallback(
    (size: number) => {
      const slot = chatDockHost(viewDockRef.current.path).parentElement;
      if (slot) slot.style.height = `${size}px`;
    },
    [chatDockHost, viewDockRef],
  );
  // The status bar's Terminal button in an Irgat or chat, acting on its dock.
  const viewTerminalFooterProps = dockTerminalAllowed
    ? {
        onNewTerminal,
        onShowTerminal: onShowProjectTerminal,
        projectTerminalActive:
          !!currentProjectDock && currentProjectDock.pane.files.length > 0,
      }
    : {};
  const workspaceDockShown =
    dockVisible && currentViewDock.kind !== "chat" && !!currentProjectDock;
  useLayoutEffect(() => {
    if (dockDragSize.current != null) return;
    const el = dockGridRef.current;
    if (!el) return;
    applyDockGridStyle(
      el,
      workspaceDockShown && currentProjectDock ? currentProjectDock.side : null,
      currentProjectDock?.size ?? 0,
    );
  }, [currentProjectDock, workspaceDockShown]);

  return {
    dockGridRef,
    paintDockSize,
    commitDockSize,
    workspaceDocks,
    chatDocks,
    chatDockHost,
    paintChatDockSize,
    viewTerminalFooterProps,
    workspaceDockShown,
  };
}
