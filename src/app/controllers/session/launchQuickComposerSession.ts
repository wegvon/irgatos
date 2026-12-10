import type { Dispatch, RefObject, SetStateAction } from "react";
import { type WorkspaceTab, leafIds, splitPane } from "../../../features/workspace/model/layout";
import { type SubmissionAcceptance } from "../../model/submissionAcceptance";
import { type ControlOutcome } from "../../../features/orchestration/model/orchestration";
import { type Attachment, type Session } from "../../../features/sessions/model/session";
import { flushSync } from "react-dom";
import { type RecentProject, sameProjectPath } from "../../../features/projects/model/recents";
import { submitWithSettlement } from "../../model/managedSubmission";
import type { SidebarTabId } from "../../../features/settings/model/appearance";
import { acceptQuickLaunch } from "../../model/quickLaunchSession";
import type { AppSessionPlacement } from "../../../features/agent-app/model/agentApp";
import type { QuickLaunch } from "../../../features/quick-composer/model/quickComposer";
import { type SubmitOptions } from "./sessionHelpers";

export type LaunchQuickComposerSessionContext = {
  sessionsRef: RefObject<Session[]>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  appendTab: (tab: WorkspaceTab, cwd?: string) => void;
  tabsRef: RefObject<WorkspaceTab[]>;
  setTabs: Dispatch<SetStateAction<WorkspaceTab[]>>;
  setProjectCwd: Dispatch<SetStateAction<string>>;
  setRecents: Dispatch<SetStateAction<RecentProject[]>>;
  setActiveTabId: (id: string) => void;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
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
  onSaveDraft: (
    sessionId: string,
    text: string,
    attachments?: Attachment[],
    appRequestId?: string,
  ) => boolean;
};

export function launchQuickComposerSession(
  ctx: LaunchQuickComposerSessionContext,
  launch: QuickLaunch,
  deliveryId: string,
  placement?: AppSessionPlacement,
  onSettled?: (outcome: ControlOutcome) => void,
  openTab?: boolean,
) {
  const {
    sessionsRef,
    setSessions,
    appendTab,
    tabsRef,
    setTabs,
    setProjectCwd,
    setRecents,
    setActiveTabId,
    setComposerFocused,
    setSearchViewOpen,
    setInboxViewOpen,
    setNotesViewOpen,
    setAutomationsViewOpen,
    setKanbanViewOpen,
    setFleetViewOpen,
    setSidebarTab,
    submitSession,
    onSaveDraft,
  } = ctx;
  return acceptQuickLaunch(
    launch,
    deliveryId,
    {
      getSessions: () => sessionsRef.current,
      updateSessions: (update) => {
        sessionsRef.current = update(sessionsRef.current);
        // Compose with submission's queued transcript updates.
        setSessions(update);
      },
      appendTab,
      placeSession: (sessionId, target, cwd) => {
        const anchor = sessionsRef.current.find(
          (session) => session.id === target.besideSessionId,
        );
        const tab = tabsRef.current.find((entry) =>
          leafIds(entry.layout).includes(target.besideSessionId),
        );
        if (!anchor || !sameProjectPath(anchor.cwd, cwd) || !tab)
          throw new Error("The target session must be open in this project");
        const nextTabs = tabsRef.current.map((entry) =>
          entry.id === tab.id
            ? {
                ...entry,
                layout: splitPane(
                  entry.layout,
                  target.besideSessionId,
                  target.direction,
                  sessionId,
                ),
                focusedId: launch.reveal ? sessionId : entry.focusedId,
                diffFocused: launch.reveal ? false : entry.diffFocused,
              }
            : entry,
        );
        tabsRef.current = nextTabs;
        setTabs(nextTabs);
        return tab.id;
      },
      setProjectCwd,
      setRecents,
      revealTab: (id, cwd) => {
        setActiveTabId(id);
        setComposerFocused(false);
        setSearchViewOpen(false);
        setInboxViewOpen(false);
        setNotesViewOpen(false);
        setAutomationsViewOpen(false);
        setKanbanViewOpen(false);
        setFleetViewOpen(false);
        setSidebarTab("sessions", cwd);
      },
      submit: (id, text, attachments, options) =>
        onSettled
          ? submitWithSettlement({
              submit: (settle) =>
                submitSession(id, text, attachments, {
                  ...options,
                  appRequestId: deliveryId,
                  onSettled: settle,
                }),
              onSettled,
              rejectionMessage: "The monitored session could not start.",
            })
          : submitSession(id, text, attachments, options),
      saveDraft: (id, prompt, attachments, requestId) =>
        flushSync(() => onSaveDraft(id, prompt, attachments, requestId)),
    },
    placement,
    openTab,
  );
}
