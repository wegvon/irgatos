import {
  startTransition,
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { OPEN_GOAL_EVENT } from "../../features/goals/ui/GoalLine";
import { showFleetHome, subscribeOpenSurface } from "../../features/abotix/model/navigation";
import type { KanbanFocusRequest } from "../../features/kanban/ui/KanbanView";
import type { MailOpenTarget } from "../../features/mail/ui/MailView";
import { loadNotesEnabled } from "../../features/settings/model/settings";

type Setter<T> = Dispatch<SetStateAction<T>>;

type Options = {
  cancelWorkspaceNavigation: () => void;
  fleetViewOpen: boolean;
  /** Closes Chat, Mail, Ideas and Feed along with Fleet. */
  setFleetViewOpen: (open: boolean) => void;
  setFilePickerOpen: Setter<boolean>;
  setSettingsOpen: Setter<boolean>;
  setSearchViewOpen: Setter<boolean>;
  setSearchViewFocusToken: Setter<number>;
  setInboxViewOpen: Setter<boolean>;
  setNotesViewOpen: Setter<boolean>;
  setAutomationsViewOpen: Setter<boolean>;
  setKanbanViewOpen: Setter<boolean>;
  setKanbanFocus: Setter<KanbanFocusRequest | null>;
  setMailViewOpen: Setter<boolean>;
  setMailOpenTarget: Setter<MailOpenTarget | null>;
  setIdeasViewOpen: Setter<boolean>;
  setFeedViewOpen: Setter<boolean>;
};

/** Opening and leaving the full-window workspace pages (Search … Feed). */
export function useSurfacePageNavigation({
  cancelWorkspaceNavigation,
  fleetViewOpen,
  setFleetViewOpen,
  setFilePickerOpen,
  setSettingsOpen,
  setSearchViewOpen,
  setSearchViewFocusToken,
  setInboxViewOpen,
  setNotesViewOpen,
  setAutomationsViewOpen,
  setKanbanViewOpen,
  setKanbanFocus,
  setMailViewOpen,
  setMailOpenTarget,
  setIdeasViewOpen,
  setFeedViewOpen,
}: Options) {
  const onOpenSearch = useCallback(() => {
    cancelWorkspaceNavigation();
    startTransition(() => {
      setFilePickerOpen(false);
      setSettingsOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setKanbanViewOpen(false);
      setFleetViewOpen(false);
      setSearchViewOpen(true);
      setSearchViewFocusToken((token) => token + 1);
    });
  }, [
    cancelWorkspaceNavigation,
    setAutomationsViewOpen,
    setFilePickerOpen,
    setFleetViewOpen,
    setInboxViewOpen,
    setKanbanViewOpen,
    setNotesViewOpen,
    setSearchViewFocusToken,
    setSearchViewOpen,
    setSettingsOpen,
  ]);

  const onLeaveSearch = useCallback(() => {
    setSearchViewOpen(false);
  }, [setSearchViewOpen]);

  const onOpenInbox = useCallback(() => {
    cancelWorkspaceNavigation();
    startTransition(() => {
      setFilePickerOpen(false);
      setSettingsOpen(false);
      setSearchViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setKanbanViewOpen(false);
      setFleetViewOpen(false);
      setInboxViewOpen(true);
    });
  }, [
    cancelWorkspaceNavigation,
    setAutomationsViewOpen,
    setFilePickerOpen,
    setFleetViewOpen,
    setInboxViewOpen,
    setKanbanViewOpen,
    setNotesViewOpen,
    setSearchViewOpen,
    setSettingsOpen,
  ]);

  const onLeaveInbox = useCallback(() => {
    setInboxViewOpen(false);
  }, [setInboxViewOpen]);

  const onOpenNotes = useCallback(() => {
    cancelWorkspaceNavigation();
    if (!loadNotesEnabled()) return;
    startTransition(() => {
      setFilePickerOpen(false);
      setSettingsOpen(false);
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setAutomationsViewOpen(false);
      setKanbanViewOpen(false);
      setFleetViewOpen(false);
      setNotesViewOpen(true);
    });
  }, [
    cancelWorkspaceNavigation,
    setAutomationsViewOpen,
    setFilePickerOpen,
    setFleetViewOpen,
    setInboxViewOpen,
    setKanbanViewOpen,
    setNotesViewOpen,
    setSearchViewOpen,
    setSettingsOpen,
  ]);

  const onLeaveNotes = useCallback(() => {
    setNotesViewOpen(false);
  }, [setNotesViewOpen]);

  const onOpenAutomations = useCallback(() => {
    cancelWorkspaceNavigation();
    startTransition(() => {
      setFilePickerOpen(false);
      setSettingsOpen(false);
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setKanbanViewOpen(false);
      setFleetViewOpen(false);
      setAutomationsViewOpen(true);
    });
  }, [
    cancelWorkspaceNavigation,
    setAutomationsViewOpen,
    setFilePickerOpen,
    setFleetViewOpen,
    setInboxViewOpen,
    setKanbanViewOpen,
    setNotesViewOpen,
    setSearchViewOpen,
    setSettingsOpen,
  ]);

  const onLeaveAutomations = useCallback(() => {
    setAutomationsViewOpen(false);
  }, [setAutomationsViewOpen]);

  const onOpenKanban = useCallback(() => {
    cancelWorkspaceNavigation();
    startTransition(() => {
      setFilePickerOpen(false);
      setSettingsOpen(false);
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setFleetViewOpen(false);
      setKanbanFocus(null);
      setKanbanViewOpen(true);
    });
  }, [
    cancelWorkspaceNavigation,
    setAutomationsViewOpen,
    setFilePickerOpen,
    setFleetViewOpen,
    setInboxViewOpen,
    setKanbanFocus,
    setKanbanViewOpen,
    setNotesViewOpen,
    setSearchViewOpen,
    setSettingsOpen,
  ]);

  const onLeaveKanban = useCallback(() => {
    setKanbanViewOpen(false);
  }, [setKanbanViewOpen]);

  const onOpenFleet = useCallback(() => {
    cancelWorkspaceNavigation();
    startTransition(() => {
      setFilePickerOpen(false);
      setSettingsOpen(false);
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setKanbanViewOpen(false);
      setFleetViewOpen(true);
    });
  }, [
    cancelWorkspaceNavigation,
    setAutomationsViewOpen,
    setFilePickerOpen,
    setFleetViewOpen,
    setInboxViewOpen,
    setKanbanViewOpen,
    setNotesViewOpen,
    setSearchViewOpen,
    setSettingsOpen,
  ]);

  const onLeaveFleet = useCallback(() => {
    setFleetViewOpen(false);
  }, [setFleetViewOpen]);

  // A chat's goal line opens Fleet on that goal.
  const [fleetGoalFocus, setFleetGoalFocus] = useState<string>();
  useEffect(() => {
    const onOpenGoal = (event: Event) => {
      const goalId = (event as CustomEvent<{ goalId?: string }>).detail?.goalId;
      if (!goalId) return;
      setFleetGoalFocus(goalId);
      onOpenFleet();
    };
    window.addEventListener(OPEN_GOAL_EVENT, onOpenGoal);
    return () => window.removeEventListener(OPEN_GOAL_EVENT, onOpenGoal);
  }, [onOpenFleet]);
  useEffect(() => {
    if (!fleetViewOpen) setFleetGoalFocus(undefined);
  }, [fleetViewOpen]);

  const onOpenMail = useCallback(() => {
    cancelWorkspaceNavigation();
    startTransition(() => {
      setFilePickerOpen(false);
      setSettingsOpen(false);
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setKanbanViewOpen(false);
      setFleetViewOpen(false);
      setMailViewOpen(true);
    });
  }, [
    cancelWorkspaceNavigation,
    setAutomationsViewOpen,
    setFilePickerOpen,
    setFleetViewOpen,
    setInboxViewOpen,
    setKanbanViewOpen,
    setMailViewOpen,
    setNotesViewOpen,
    setSearchViewOpen,
    setSettingsOpen,
  ]);

  // A fresh nonce each time, so clicking the same draft twice jumps again.
  const mailTargetNonce = useRef(0);

  /** Opens Mail straight on a draft or a thread, e.g. from Fleet. */
  const onOpenMailDraft = useCallback(
    (target: { account: string; threadId?: string }) => {
      mailTargetNonce.current += 1;
      setMailOpenTarget({
        account: target.account,
        ...(target.threadId ? { threadId: target.threadId } : {}),
        folder: target.threadId ? "all" : "drafts",
        nonce: mailTargetNonce.current,
      });
      onOpenMail();
    },
    [onOpenMail, setMailOpenTarget],
  );

  const onLeaveMail = useCallback(() => {
    setMailViewOpen(false);
  }, [setMailViewOpen]);

  const onOpenIdeas = useCallback(() => {
    cancelWorkspaceNavigation();
    startTransition(() => {
      setFilePickerOpen(false);
      setSettingsOpen(false);
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setKanbanViewOpen(false);
      setFleetViewOpen(false);
      setIdeasViewOpen(true);
    });
  }, [
    cancelWorkspaceNavigation,
    setAutomationsViewOpen,
    setFilePickerOpen,
    setFleetViewOpen,
    setIdeasViewOpen,
    setInboxViewOpen,
    setKanbanViewOpen,
    setNotesViewOpen,
    setSearchViewOpen,
    setSettingsOpen,
  ]);

  const onLeaveIdeas = useCallback(() => {
    setIdeasViewOpen(false);
  }, [setIdeasViewOpen]);

  const onOpenFeed = useCallback(() => {
    cancelWorkspaceNavigation();
    startTransition(() => {
      setFilePickerOpen(false);
      setSettingsOpen(false);
      setSearchViewOpen(false);
      setInboxViewOpen(false);
      setNotesViewOpen(false);
      setAutomationsViewOpen(false);
      setKanbanViewOpen(false);
      setFleetViewOpen(false);
      setFeedViewOpen(true);
    });
  }, [
    cancelWorkspaceNavigation,
    setAutomationsViewOpen,
    setFeedViewOpen,
    setFilePickerOpen,
    setFleetViewOpen,
    setInboxViewOpen,
    setKanbanViewOpen,
    setNotesViewOpen,
    setSearchViewOpen,
    setSettingsOpen,
  ]);

  const onLeaveFeed = useCallback(() => {
    setFeedViewOpen(false);
  }, [setFeedViewOpen]);

  // Home's cards and the Abotix sidebar open pages through one event.
  useEffect(
    () =>
      subscribeOpenSurface((surface) => {
        if (surface === "mail") return onOpenMail();
        if (surface === "notes") return onOpenNotes();
        showFleetHome();
        onOpenFleet();
      }),
    [onOpenFleet, onOpenMail, onOpenNotes],
  );

  return {
    onOpenSearch,
    onLeaveSearch,
    onOpenInbox,
    onLeaveInbox,
    onOpenNotes,
    onLeaveNotes,
    onOpenAutomations,
    onLeaveAutomations,
    onOpenKanban,
    onLeaveKanban,
    onOpenFleet,
    onLeaveFleet,
    onOpenMail,
    onOpenMailDraft,
    onLeaveMail,
    onOpenIdeas,
    onLeaveIdeas,
    onOpenFeed,
    onLeaveFeed,
    fleetGoalFocus,
  };
}
