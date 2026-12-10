import { useCallback, useEffect, useRef, useState } from "react";
import { irgatForSession } from "../../features/irgats/model/irgat";
import {
  closeSidePane,
  forgetSidePane,
  irgatSidePaneKey,
  loadSidePanes,
  saveSidePanes,
  type SidePaneKey,
  type SidePaneMap,
} from "../../features/workspace/model/sidePanes";
import {
  openBesideInWorkspace,
  type OpenBesideInWorkspaceContext,
} from "../controllers/workspaceLayoutController";

type Options = Omit<
  OpenBesideInWorkspaceContext,
  "sidePaneKeyRef" | "setSidePanes" | "setSidePaneFocusId"
> & {
  irgatViewId: string | null;
  chatViewOpen: boolean;
};

/** Chats open beside the Irgat's or the Chat page's own chat. */
export function useSidePanes({
  irgatViewId,
  chatViewOpen,
  sessionsRef,
  ensureOpenSession,
  freeChatIdRef,
  irgatViewIdRef,
  openFreeChat,
  setProjectTerminalFocused,
  setComposerFocused,
  setComposerFocusToken,
  tabsRef,
  activeTabIdRef,
  onPlaceSessionOnPane,
}: Options) {
  const [sidePanes, setSidePanes] = useState<SidePaneMap>(loadSidePanes);
  const sidePanesRef = useRef(sidePanes);
  sidePanesRef.current = sidePanes;
  useEffect(() => saveSidePanes(sidePanes), [sidePanes]);
  const [sidePaneFocusId, setSidePaneFocusId] = useState<string | null>(null);
  const sidePaneIrgat = irgatViewId ? irgatForSession(irgatViewId) : undefined;
  const sidePaneKey: SidePaneKey | null = sidePaneIrgat
    ? irgatSidePaneKey(sidePaneIrgat.id)
    : chatViewOpen && !irgatViewId
      ? "chats"
      : null;
  const sidePaneKeyRef = useRef(sidePaneKey);
  sidePaneKeyRef.current = sidePaneKey;
  // Starts a new chat beside the open one; set once the creators exist below.
  const newChatBesideRef = useRef<() => void>(() => {});
  // Focus goes back to the main chat when the view changes.
  useEffect(() => setSidePaneFocusId(null), [sidePaneKey]);
  // A row saved before a restart loads its chats; ones that are gone leave it.
  useEffect(() => {
    if (!sidePaneKey) return;
    for (const id of sidePanesRef.current[sidePaneKey]?.ids ?? []) {
      if (sessionsRef.current.some((session) => session.id === id)) continue;
      void ensureOpenSession(id)
        .catch(() => null)
        .then((session) => {
          if (!session) setSidePanes((map) => forgetSidePane(map, id));
        });
    }
    // Only on entering a view; opening beside loads its chat itself.
  }, [sidePaneKey, ensureOpenSession, sessionsRef]);

  /**
   * Shows `sessionId` next to what is open: beside the Irgat's or the Chat
   * page's chat, or as a split right of the focused pane in a project.
   */
  const onOpenBeside = useCallback(
    (sessionId: string) =>
      openBesideInWorkspace(
        {
          sidePaneKeyRef,
          ensureOpenSession,
          freeChatIdRef,
          irgatViewIdRef,
          openFreeChat,
          setSidePanes,
          setSidePaneFocusId,
          setProjectTerminalFocused,
          setComposerFocused,
          setComposerFocusToken,
          tabsRef,
          activeTabIdRef,
          sessionsRef,
          onPlaceSessionOnPane,
        },
        sessionId,
      ),
    // Every other input is a ref or a state setter, stable across renders.
    [
      ensureOpenSession,
      onPlaceSessionOnPane,
      openFreeChat,
      freeChatIdRef,
      irgatViewIdRef,
      setProjectTerminalFocused,
      setComposerFocused,
      setComposerFocusToken,
      tabsRef,
      activeTabIdRef,
      sessionsRef,
    ],
  );
  const onCloseSidePane = useCallback((sessionId: string) => {
    const key = sidePaneKeyRef.current;
    if (!key) return;
    setSidePanes((map) => {
      const next = { ...map };
      const after = closeSidePane(map[key], sessionId);
      if (after) next[key] = after;
      else delete next[key];
      return next;
    });
    setSidePaneFocusId((focused) => (focused === sessionId ? null : focused));
  }, []);

  return {
    sidePanes,
    setSidePanes,
    sidePaneFocusId,
    setSidePaneFocusId,
    sidePaneKey,
    sidePaneKeyRef,
    newChatBesideRef,
    onOpenBeside,
    onCloseSidePane,
  };
}
