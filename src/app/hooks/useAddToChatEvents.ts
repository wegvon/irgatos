import {
  useEffect,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { applyAddToChatRequest } from "../../features/sessions/model/addChatToWorkspace";
import {
  ADD_TO_CHAT_EVENT,
  type AddToChatRequest,
} from "../../features/sessions/model/quoteDraft";
import type {
  RuntimeMode,
  Session,
} from "../../features/sessions/model/session";
import type { WorkspaceTab } from "../../features/workspace/model/layout";

type Setter<T> = Dispatch<SetStateAction<T>>;

/** "Add to chat" from elsewhere in the app opens or fills a workspace chat. */
export function useAddToChatEvents({
  sessionsRef,
  tabsRef,
  activeTabIdRef,
  projectCwdRef,
  irgatViewIdRef,
  fallbackCwd,
  defaultRuntimeMode,
  setSessions,
  setTabs,
  setActiveTabId,
  setProjectTerminalFocused,
  setComposerFocused,
}: {
  sessionsRef: RefObject<Session[]>;
  tabsRef: RefObject<WorkspaceTab[]>;
  activeTabIdRef: RefObject<string>;
  projectCwdRef: RefObject<string>;
  irgatViewIdRef: RefObject<string | null>;
  fallbackCwd: string | undefined;
  defaultRuntimeMode: RuntimeMode | undefined;
  setSessions: Setter<Session[]>;
  setTabs: Setter<WorkspaceTab[]>;
  setActiveTabId: (id: string) => void;
  setProjectTerminalFocused: Setter<boolean>;
  setComposerFocused: Setter<boolean>;
}) {
  useEffect(() => {
    const openSessionForAddToChat = (event: Event) => {
      const detail = (event as CustomEvent<AddToChatRequest>).detail;
      if (!detail?.text) return;
      // The Irgat in full view takes it; a new session would open out of sight.
      if (irgatViewIdRef.current) return;

      const result = applyAddToChatRequest({
        sessions: sessionsRef.current,
        tabs: tabsRef.current,
        activeTabId: activeTabIdRef.current,
        projectCwd: projectCwdRef.current,
        fallbackCwd,
        defaultRuntimeMode,
        text: detail.text,
        mode: detail.mode,
      });
      if (!result) return;

      sessionsRef.current = result.sessions;
      tabsRef.current = result.tabs;
      setSessions(result.sessions);
      setTabs(result.tabs);
      setActiveTabId(result.activeTabId);
      setProjectTerminalFocused(false);
      setComposerFocused(true);
    };

    window.addEventListener(ADD_TO_CHAT_EVENT, openSessionForAddToChat);
    return () =>
      window.removeEventListener(ADD_TO_CHAT_EVENT, openSessionForAddToChat);
  }, [
    fallbackCwd,
    defaultRuntimeMode,
    setActiveTabId,
    irgatViewIdRef,
    sessionsRef,
    tabsRef,
    activeTabIdRef,
    projectCwdRef,
    setSessions,
    setTabs,
    setProjectTerminalFocused,
    setComposerFocused,
  ]);
}
