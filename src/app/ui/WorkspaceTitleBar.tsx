import type { ComponentProps, ReactNode } from "react";
import { irgatLook, irgatState } from "../../features/irgats/model/irgat";
import { RedlineReviewBadge } from "../../features/redline/ui/RedlineReviewBadge";
import type { Session } from "../../features/sessions/model/session";
import { NO_TITLE_TABS } from "../controllers/workspaceLayoutController";
import type { useIrgatOverviewPanels } from "../hooks/useIrgatOverviewPanels";
import { TitleBar } from "../shell/TitleBar";

type BarProps = ComponentProps<typeof TitleBar>;
type Overview = ReturnType<typeof useIrgatOverviewPanels>;

export type WorkspaceTitleBarProps = {
  irgatCovers: boolean;
  titleTabs: BarProps["tabs"];
  irgatViewIrgat: Overview["irgatViewIrgat"];
  irgatViewSession: Session | undefined;
  setIrgatActivity: (activity: null) => void;
  setIrgatOverviewOpen: (open: boolean) => void;
  irgatOverviewShown: boolean;
  onNewChatBeside: () => void;
  onResetIrgat: (sessionId: string) => Promise<void>;
  irgatSidebarOpen: boolean;
  irgatOverviewPanel: ReactNode;
  activeTabId: string;
  sidebarCwd: BarProps["cwd"];
  projectRailOpen: boolean;
  sessionSidebarOpen: boolean;
  compactTitleNavigation: boolean;
  irgatViewId: string | null;
  tabVisitNav: { canBack: boolean; canForward: boolean };
  onRailBack: BarProps["onGoBack"];
  onRailForward: BarProps["onGoForward"];
  onToggleSidebar: BarProps["onToggleSidebar"];
  onToggleSessionSidebar: BarProps["onToggleSessionSidebar"];
  activateTab: BarProps["onSelect"];
  onNewTerminal: BarProps["onNewTerminal"];
  onOpenSettings: BarProps["onOpenSettings"];
  onOpenInbox: BarProps["onOpenInbox"];
  notesEnabled: boolean;
  onOpenNotes: NonNullable<BarProps["onOpenNotes"]>;
  onCloseTitleTab: BarProps["onClose"];
  onCloseTabs: BarProps["onCloseMany"];
  onArchiveTitleTab: BarProps["onArchiveTab"];
  onDeleteTitleTab: BarProps["onDeleteTab"];
  onReorderTabs: BarProps["onReorder"];
  onPlaceTabOnPane: BarProps["onPlaceOnPane"];
  onPinFile: BarProps["onPinFile"];
  recents: BarProps["recents"];
  onSelectProject: BarProps["onSelectProject"];
  activeReviewScope: Overview["activeReviewScope"];
};

/** The workspace's title bar: the project's tabs, or the Irgat in full view. */
export function WorkspaceTitleBar(props: WorkspaceTitleBarProps) {
  const {
    irgatCovers, titleTabs, irgatViewIrgat, irgatViewSession, setIrgatActivity,
    setIrgatOverviewOpen, irgatOverviewShown, onNewChatBeside, onResetIrgat,
    irgatSidebarOpen, irgatOverviewPanel, activeTabId, sidebarCwd, projectRailOpen,
    sessionSidebarOpen, compactTitleNavigation, irgatViewId, tabVisitNav, onRailBack,
    onRailForward, onToggleSidebar, onToggleSessionSidebar, activateTab, onNewTerminal,
    onOpenSettings, onOpenInbox, notesEnabled, onOpenNotes, onCloseTitleTab, onCloseTabs,
    onArchiveTitleTab, onDeleteTitleTab, onReorderTabs, onPlaceTabOnPane, onPinFile,
    recents, onSelectProject, activeReviewScope,
  } = props;
  return (
    <TitleBar
      // A Irgat in full view stands apart from the project's tabs.
      tabs={irgatCovers ? NO_TITLE_TABS : titleTabs}
      irgat={
        irgatCovers && irgatViewIrgat && irgatViewSession
          ? { look: irgatLook(irgatViewIrgat), state: irgatState(irgatViewSession) }
          : undefined
      }
      onToggleIrgatOverview={
        irgatCovers && irgatViewIrgat
          ? () => {
              setIrgatActivity(null);
                      setIrgatOverviewOpen(!irgatOverviewShown);
            }
          : undefined
      }
      irgatOverviewOpen={irgatOverviewShown}
      onNewIrgatChatBeside={
        irgatCovers && irgatViewIrgat ? onNewChatBeside : undefined
      }
      onResetIrgatConversation={
        irgatCovers && irgatViewIrgat && irgatViewSession
          ? () => onResetIrgat(irgatViewSession.id)
          : undefined
      }
      hideWindowControls={irgatCovers && irgatSidebarOpen && !!irgatOverviewPanel}
      activeId={irgatViewSession ? "" : activeTabId}
      cwd={sidebarCwd}
      projectRailOpen={projectRailOpen}
      sessionSidebarOpen={sessionSidebarOpen}
      compactRail={compactTitleNavigation}
      canGoBack={!!irgatViewId || tabVisitNav.canBack}
      canGoForward={tabVisitNav.canForward}
      onGoBack={onRailBack}
      onGoForward={onRailForward}
      onToggleSidebar={onToggleSidebar}
      onToggleSessionSidebar={onToggleSessionSidebar}
      onSelect={activateTab}
      onNewTerminal={onNewTerminal}
      onOpenSettings={onOpenSettings}
      onOpenInbox={onOpenInbox}
      onOpenNotes={notesEnabled ? onOpenNotes : undefined}
      onClose={onCloseTitleTab}
      onCloseMany={onCloseTabs}
      onArchiveTab={onArchiveTitleTab}
      onDeleteTab={onDeleteTitleTab}
      onReorder={onReorderTabs}
      onPlaceOnPane={onPlaceTabOnPane}
      onPinFile={onPinFile}
      recents={recents}
      onSelectProject={onSelectProject}
      reviewBadge={
        activeReviewScope ? (
          <RedlineReviewBadge scope={activeReviewScope} />
        ) : undefined
      }
    />
  );
}
