import type { ComponentProps, RefObject } from "react";
import { createPortal } from "react-dom";
import { isIrgatSession } from "../../features/irgats/model/irgat";
import { IrgatGroupView } from "../../features/irgats/ui/IrgatGroupView";
import { sameProjectPath } from "../../features/projects/model/recents";
import type { Session } from "../../features/sessions/model/session";
import { SessionPane } from "../../features/sessions/ui/SessionPane";
import { DockHostSlot } from "../../features/terminal/ui/DockHostSlot";
import { ProjectTerminalDock } from "../../features/terminal/ui/ProjectTerminalDock";
import type { WorkspaceTab } from "../../features/workspace/model/layout";
import { PaneTree } from "../../features/workspace/ui/PaneTree";
import type { LinkedWorkItemPanelState } from "../controllers/workspaceLayoutController";
import type { useDockLayout } from "../hooks/useDockLayout";
import type { useIrgatOverviewPanels } from "../hooks/useIrgatOverviewPanels";
import { BrowserPanel, LinkedWorkItemPanel } from "../lazySurfaces";
import { workspaceChatTarget } from "../model/chatTarget";
import type { SharedSessionPaneProps } from "./dockedSurface";

type DockProps = ComponentProps<typeof ProjectTerminalDock>;
type TreeProps = ComponentProps<typeof PaneTree>;
type PaneProps = ComponentProps<typeof SessionPane>;
type GroupProps = ComponentProps<typeof IrgatGroupView>;
type LinkedProps = ComponentProps<typeof LinkedWorkItemPanel>;
type BrowserProps = ComponentProps<typeof BrowserPanel>;
type Overview = ReturnType<typeof useIrgatOverviewPanels>;

export type WorkspaceMainAreaProps = {
  dockGridRef: RefObject<HTMLDivElement | null>;
  workspaceDocks: ReturnType<typeof useDockLayout>["workspaceDocks"];
  dockPath: Parameters<typeof sameProjectPath>[1];
  projectTerminalFocused: boolean;
  focusProjectTerminal: DockProps["onFocus"];
  onHideProjectTerminal: DockProps["onHide"];
  onProjectTerminalSide: DockProps["onSideChange"];
  paintDockSize: DockProps["onSizePaint"];
  commitDockSize: DockProps["onSizeCommit"];
  onNewTerminal: DockProps["onAddTerminal"];
  onSelectProjectTerminal: DockProps["onSelectTerminal"];
  onCloseProjectTerminal: DockProps["onCloseTerminal"];
  onCloseOtherProjectTerminals: DockProps["onCloseOtherTerminals"];
  onReorderProjectTerminals: DockProps["onReorderTerminals"];
  onTerminalMetaChange: DockProps["onTerminalMetaChange"] & TreeProps["onTerminalMetaChange"];
  tabs: WorkspaceTab[];
  activeTabId: string;
  irgatCovers: boolean;
  sessionPaneProps: SharedSessionPaneProps;
  inboxViewOpen: boolean;
  sessions: Session[];
  dirtyFiles: TreeProps["dirtyFileIds"];
  fileErrorCounts: TreeProps["fileErrorCounts"];
  irgatViewId: string | null;
  active: Session | undefined;
  composerFocused: boolean;
  composerFocusToken: number;
  onSelectFileSurface: TreeProps["onSelectFile"];
  onCloseFile: TreeProps["onCloseFile"];
  onCloseOtherFiles: TreeProps["onCloseOtherFiles"];
  onPinFile: TreeProps["onPinFile"];
  onReorderFiles: TreeProps["onReorderFiles"];
  onFileDirtyChange: TreeProps["onFileDirtyChange"];
  onFileErrorCountChange: TreeProps["onFileErrorCountChange"];
  transcriptPool: TreeProps["transcriptPool"];
  onRatio: (tabId: string, splitId: string, index: number, ratio: number) => void;
  editorNavigation: TreeProps["editorNavigation"];
  onUpdatePlan: TreeProps["onUpdatePlan"];
  onMovePane: TreeProps["onMovePane"];
  onDetachPane: TreeProps["onDetachPane"];
  withSidePanes: Overview["withSidePanes"];
  irgatShownSessionActive: Overview["irgatShownSessionActive"];
  sidePaneFocusId: string | null;
  onShowIrgatActivity: PaneProps["onShowIrgatActivity"];
  onOpenIrgatArtifact: NonNullable<PaneProps["onOpenArtifact"]>;
  onOpenIrgatDiff: PaneProps["onOpenDiff"];
  onCommitIrgatChanges: PaneProps["onCommitChanges"];
  selectedIrgatActivity: Overview["selectedIrgatActivity"];
  onOpenIrgatSession: PaneProps["onOpenIrgatSession"];
  irgatLaunchedSessions: PaneProps["irgatLaunchedSessions"];
  shownIrgatSessionId: string | undefined;
  openIrgatGroupId: string | undefined;
  irgatGroups: GroupProps["runner"];
  openIrgatGroupSeat: Session | undefined;
  onApproval: GroupProps["onApproval"];
  onQuestionReply: GroupProps["onQuestionReply"];
  onQuestionInteraction: GroupProps["onQuestionInteraction"];
  onOpenFile: GroupProps["onOpenFile"];
  onOpenIrgat: (irgatId: string) => Promise<unknown>;
  linkedWorkItemPanels: ReadonlyMap<string, LinkedWorkItemPanelState>;
  repairSessions: LinkedProps["repairSessions"];
  onRepairChecks: LinkedProps["onRepairChecks"];
  closeLinkedWorkItemPanel: (sessionId: string) => void;
  onOpenInboxSession: (sessionId: string) => void;
  recents: LinkedProps["recents"];
  chromeSurfaceOpen: boolean;
  activeLinkedWorkItemPanel: LinkedWorkItemPanelState | null;
  browserMounted: boolean;
  chatViewOpen: boolean;
  browserHost: HTMLElement;
  browserShown: boolean;
  setBrowserOpen: (open: boolean) => void;
  browserRequest: BrowserProps["openRequest"];
  browserAgentName: BrowserProps["agentName"];
};

/**
 * The workspace's main area: the project terminal docks, each tab's panes,
 * the Irgat pages and group rooms, linked work item panels and the browser.
 */
export function WorkspaceMainArea(props: WorkspaceMainAreaProps) {
  const {
    dockGridRef, workspaceDocks, dockPath, projectTerminalFocused, focusProjectTerminal,
    onHideProjectTerminal, onProjectTerminalSide, paintDockSize, commitDockSize,
    onNewTerminal, onSelectProjectTerminal, onCloseProjectTerminal,
    onCloseOtherProjectTerminals, onReorderProjectTerminals, onTerminalMetaChange, tabs,
    activeTabId, irgatCovers, sessionPaneProps, inboxViewOpen, sessions, dirtyFiles,
    fileErrorCounts, irgatViewId, active, composerFocused, composerFocusToken,
    onSelectFileSurface, onCloseFile, onCloseOtherFiles, onPinFile, onReorderFiles,
    onFileDirtyChange, onFileErrorCountChange, transcriptPool, onRatio, editorNavigation,
    onUpdatePlan, onMovePane, onDetachPane, withSidePanes, irgatShownSessionActive,
    sidePaneFocusId, onShowIrgatActivity, onOpenIrgatArtifact, onOpenIrgatDiff,
    onCommitIrgatChanges, selectedIrgatActivity, onOpenIrgatSession,
    irgatLaunchedSessions, shownIrgatSessionId, openIrgatGroupId, irgatGroups,
    openIrgatGroupSeat, onApproval, onQuestionReply, onQuestionInteraction, onOpenFile,
    onOpenIrgat, linkedWorkItemPanels, repairSessions, onRepairChecks,
    closeLinkedWorkItemPanel, onOpenInboxSession, recents, chromeSurfaceOpen,
    activeLinkedWorkItemPanel, browserMounted, chatViewOpen, browserHost, browserShown,
    setBrowserOpen, browserRequest, browserAgentName,
  } = props;
  return (
    <main className="relative flex min-h-0 min-w-0 flex-1">
      <div
        ref={dockGridRef}
        className="grid h-full min-h-0 min-w-0 flex-1"
      >
        {workspaceDocks.map((dock) => {
          const show =
            dock.open &&
            sameProjectPath(dock.projectPath, dockPath);
          return (
            <div
              key={dock.projectPath}
              className={
                show
                  ? "h-full min-h-0 min-w-0 w-full overflow-hidden"
                  : "hidden"
              }
              style={show ? { gridArea: "dock" } : undefined}
              aria-hidden={!show}
            >
              <ProjectTerminalDock
                dock={dock}
                focused={show && projectTerminalFocused}
                onFocus={focusProjectTerminal}
                onHide={onHideProjectTerminal}
                onSideChange={onProjectTerminalSide}
                onSizePaint={paintDockSize}
                onSizeCommit={commitDockSize}
                onAddTerminal={onNewTerminal}
                onSelectTerminal={onSelectProjectTerminal}
                onCloseTerminal={onCloseProjectTerminal}
                onCloseOtherTerminals={
                  onCloseOtherProjectTerminals
                }
                onReorderTerminals={onReorderProjectTerminals}
                onTerminalMetaChange={onTerminalMetaChange}
              />
            </div>
          );
        })}
        <div
          className="relative flex min-h-0 min-w-0 flex-row"
          style={{ gridArea: "main" }}
        >
          <div className="relative min-h-0 min-w-0 flex-1">
            {tabs.map((tab) => (
              <div
                key={tab.id}
                aria-hidden={
                  tab.id !== activeTabId || irgatCovers
                }
                className={
                  tab.id === activeTabId && !irgatCovers
                    ? "absolute inset-0 flex h-full min-h-0 flex-col"
                    : "hidden"
                }
              >
                <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
                  <PaneTree
                    {...sessionPaneProps}
                    visible={
                      tab.id === activeTabId &&
                      !inboxViewOpen &&
                      !irgatCovers
                    }
                    layout={tab.layout}
                    sessions={sessions}
                    editorPanes={[
                      ...tab.editorPanes,
                      ...(tab.terminalPanes ?? []),
                    ]}
                    dirtyFileIds={dirtyFiles}
                    fileErrorCounts={fileErrorCounts}
                    focusedId={
                      tab.id === activeTabId &&
                      !irgatViewId &&
                      !inboxViewOpen &&
                      !tab.diffFocused &&
                      !projectTerminalFocused
                        ? tab.focusedId
                        : ""
                    }
                    addToChatSessionId={workspaceChatTarget({
                      tabId: tab.id,
                      activeTabId,
                      activeSessionId: active?.id,
                      irgatViewId,
                    })}
                    composerFocused={
                      composerFocused &&
                      !projectTerminalFocused &&
                      !irgatViewId
                    }
                    composerFocusToken={composerFocusToken}
                    onSelectFile={onSelectFileSurface}
                    onCloseFile={onCloseFile}
                    onCloseOtherFiles={onCloseOtherFiles}
                    onPinFile={onPinFile}
                    onReorderFiles={onReorderFiles}
                    onFileDirtyChange={onFileDirtyChange}
                    onFileErrorCountChange={
                      onFileErrorCountChange
                    }
                    transcriptPool={transcriptPool}
                    onRatio={(splitId, index, ratio) =>
                      onRatio(tab.id, splitId, index, ratio)
                    }
                    editorNavigation={editorNavigation}
                    onUpdatePlan={onUpdatePlan}
                    onMovePane={onMovePane}
                    onDetachPane={onDetachPane}
                    onTerminalMetaChange={onTerminalMetaChange}
                  />
                </div>
              </div>
            ))}
            {sessions
              .filter((session) => isIrgatSession(session.id))
              .map((session) => {
                const visible = irgatViewId === session.id;
                return (
                  <div
                    key={session.id}
                    data-irgat-view={session.id}
                    aria-hidden={!visible}
                    inert={!visible || undefined}
                    className={
                      visible
                        ? "absolute inset-0 flex h-full min-h-0 flex-col"
                        : "hidden"
                    }
                  >
                    {withSidePanes(
                    <SessionPane
                      {...sessionPaneProps}
                      session={session}
                      visible={visible}
                      focused={
                        visible &&
                        !projectTerminalFocused &&
                        !irgatShownSessionActive &&
                        !sidePaneFocusId
                      }
                      inSplit={false}
                      addToChatTarget={visible}
                      composerFocused={
                        visible &&
                        composerFocused &&
                        !projectTerminalFocused &&
                        !irgatShownSessionActive &&
                        !sidePaneFocusId
                      }
                      composerFocusToken={composerFocusToken}
                      onShowIrgatActivity={onShowIrgatActivity}
                      onOpenArtifact={onOpenIrgatArtifact}
                      onOpenDiff={onOpenIrgatDiff}
                      onCommitChanges={onCommitIrgatChanges}
                      irgatActivityTurnId={
                        selectedIrgatActivity?.turnId
                      }
                      onOpenIrgatSession={onOpenIrgatSession}
                      irgatLaunchedSessions={
                        visible
                          ? irgatLaunchedSessions
                          : undefined
                      }
                      openIrgatSessionId={shownIrgatSessionId}
                    />,
                    session.id,
                    visible,
                    )}
                  </div>
                );
              })}
            {openIrgatGroupId ? (
              <div
                data-irgat-group-pane={openIrgatGroupId}
                className="absolute inset-0 flex h-full min-h-0 flex-col"
              >
                <IrgatGroupView
                  key={openIrgatGroupId}
                  groupId={openIrgatGroupId}
                  runner={irgatGroups}
                  liveSeat={openIrgatGroupSeat}
                  visible={
                    !projectTerminalFocused && composerFocused
                  }
                  focusToken={composerFocusToken}
                  onApproval={onApproval}
                  onQuestionReply={onQuestionReply}
                  onQuestionInteraction={onQuestionInteraction}
                  onOpenFile={onOpenFile}
                  onOpenArtifact={(irgatId, artifactId) =>
                    void onOpenIrgat(irgatId).then(() =>
                      onOpenIrgatArtifact("", artifactId),
                    )
                  }
                />
              </div>
            ) : null}
          </div>
        </div>
      </div>
      {[...linkedWorkItemPanels.values()].map((panel) => (
        <LinkedWorkItemPanel
          repairSessions={repairSessions}
          onRepairChecks={onRepairChecks}
          onOpenSession={(sessionId) => {
            closeLinkedWorkItemPanel(panel.sessionId);
            onOpenInboxSession(sessionId);
          }}
          key={panel.sessionId}
          target={panel.item}
          cwd={panel.cwd}
          recents={recents}
          visible={
            !chromeSurfaceOpen &&
            !irgatViewId &&
            activeLinkedWorkItemPanel?.sessionId ===
              panel.sessionId
          }
          onClose={() =>
            closeLinkedWorkItemPanel(panel.sessionId)
          }
        />
      ))}
      {browserMounted && !chatViewOpen ? (
        <DockHostSlot host={browserHost} className="contents" />
      ) : null}
      {browserMounted
        ? // One browser for the whole window: it sits beside
          // the session, or beside the open chat, and keeps
          // its pages while it moves between them.
          createPortal(
        <BrowserPanel
          visible={browserShown}
          onClose={() => setBrowserOpen(false)}
          openRequest={browserRequest}
          agentName={browserAgentName}
        />,
            browserHost,
          )
        : null}
    </main>
  );
}
