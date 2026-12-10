import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { artifactCards } from "../../features/artifacts/artifacts";
import { irgatArtifactScope } from "../../features/artifacts/model/pinnedArtifacts";
import {
  irgatForSession,
  irgatLook,
  irgatState,
} from "../../features/irgats/model/irgat";
import { resolveIrgatActivity } from "../../features/irgats/model/irgatActivity";
import { IrgatActivityPanel } from "../../features/irgats/ui/IrgatActivityPanel";
import { IrgatOverview } from "../../features/irgats/ui/IrgatOverview";
import {
  irgatReviewScope,
  projectReviewScope,
  setActiveReviewScope,
} from "../../features/redline/model/reviewStore";
import { type SessionSummary } from "../../features/sessions/data/sessionStore";
import { sessionEditPaths } from "../../features/sessions/model/checkpointEdits";
import {
  sessionDisplayTitle,
  sessionWorkCwd,
  type IrgatSpawnedSession,
  type Session,
} from "../../features/sessions/model/session";
import {
  SessionPane,
  type SessionPaneProps,
} from "../../features/sessions/ui/SessionPane";
import { useSessionChangeTotals } from "../../features/sessions/ui/SessionReview";
import { shownSidePanes } from "../../features/workspace/model/sidePanes";
import { SidePaneRow } from "../../features/workspace/ui/SidePaneRow";
import { IS_MAC } from "../../platform/tauri/platform";
import { NO_SIDE_PANES } from "../controllers/workspaceLayoutController";
import { WindowControls } from "../shell/WindowControls";
import { type useFileOpening } from "./useFileOpening";
import { type useHistorySessionActions } from "./useHistorySessionActions";
import { useIrgatLaunchCards } from "./useIrgatLaunchCards";
import { type useIrgatViewState } from "./useIrgatViewState";
import { type useSidePanes } from "./useSidePanes";

type HistoryActions = ReturnType<typeof useHistorySessionActions>;
type OverviewProps = Parameters<typeof IrgatOverview>[0];

type Options = {
  irgatViewState: ReturnType<typeof useIrgatViewState>;
  sidePaneState: ReturnType<typeof useSidePanes>;
  sessions: Session[];
  history: SessionSummary[];
  active: Session | undefined;
  /** Whether a file, rather than a chat, is in front in the active tab. */
  activeFile: unknown;
  sidebarCwd: string;
  irgatCovers: boolean;
  irgatViewSession: Session | undefined;
  irgatViewCwd: string;
  sessionPaneProps: Omit<
    SessionPaneProps,
    "session" | "visible" | "focused" | "inSplit" | "composerFocused"
  >;
  composerFocused: boolean;
  composerFocusToken: number;
  projectTerminalFocused: boolean;
  setProjectTerminalFocused: (focused: boolean) => void;
  artifactIrgatRef: ReturnType<typeof useFileOpening>["artifactIrgatRef"];
  unseenFinishedIds: NonNullable<OverviewProps["sessionActions"]>["unseenIds"];
  interruptedSessionIds: NonNullable<
    OverviewProps["sessionActions"]
  >["interruptedIds"];
  onApproval: SessionPaneProps["onApproval"];
  onOpenFile: SessionPaneProps["onOpenFile"];
  onOpenDiff: SessionPaneProps["onOpenDiff"];
  onOpenIrgatDiff: SessionPaneProps["onOpenDiff"];
  onModelChange: SessionPaneProps["onModelChange"];
  onModelSettingsChange: SessionPaneProps["onModelSettingsChange"];
  onRuntimeModeChange: SessionPaneProps["onRuntimeModeChange"];
  onResetIrgat: (sessionId: string) => Promise<void>;
  showIrgatLaunchedSession: (
    irgatSessionId: string,
    launchedId: string,
  ) => Promise<void>;
  onOpenIrgatLaunchedSession: OverviewProps["onOpenSessionInWorkspace"];
  onRetryAgent: OverviewProps["onRetryAgent"];
  onRenameHistorySession: HistoryActions["onRenameHistorySession"];
  onArchiveHistorySession: HistoryActions["onArchiveHistorySession"];
  onDeleteHistorySession: HistoryActions["onDeleteHistorySession"];
};

/**
 * What the covering Irgat view renders around its chat: the overview
 * sidebar, a turn's activity, the session shown over the overview and the
 * chats open beside the main one. Also the review scope the title bar shows.
 */
export function useIrgatOverviewPanels({
  irgatViewState: {
    irgatViewId,
    irgatOverviewOpen,
    setIrgatOverviewOpen,
    irgatOverviewTab,
    setIrgatOverviewTab,
    irgatChangesRequest,
    irgatActivity,
    setIrgatActivity,
    setIrgatShownSession,
    irgatOverviewDocument,
    setIrgatOverviewDocument,
    irgatOverviewArtifact,
    setIrgatOverviewArtifact,
    irgatShownSessionFocused,
    setIrgatShownSessionFocused,
    shownIrgatSessionId,
  },
  sidePaneState: {
    sidePanes,
    setSidePanes,
    sidePaneFocusId,
    setSidePaneFocusId,
    sidePaneKey,
    onCloseSidePane,
  },
  sessions,
  history,
  active,
  activeFile,
  sidebarCwd,
  irgatCovers,
  irgatViewSession,
  irgatViewCwd,
  sessionPaneProps,
  composerFocused,
  composerFocusToken,
  projectTerminalFocused,
  setProjectTerminalFocused,
  artifactIrgatRef,
  unseenFinishedIds,
  interruptedSessionIds,
  onApproval,
  onOpenFile,
  onOpenDiff,
  onOpenIrgatDiff,
  onModelChange,
  onModelSettingsChange,
  onRuntimeModeChange,
  onResetIrgat,
  showIrgatLaunchedSession,
  onOpenIrgatLaunchedSession,
  onRetryAgent,
  onRenameHistorySession,
  onArchiveHistorySession,
  onDeleteHistorySession,
}: Options) {
  // Renames, mascot picks and new projects show up on the rail.
  const irgatViewIrgat = irgatViewId ? irgatForSession(irgatViewId) : undefined;
  const reviewIrgat =
    irgatViewIrgat ??
    (active && !activeFile ? irgatForSession(active.id) : undefined);
  const activeReviewScope = reviewIrgat
    ? irgatReviewScope(reviewIrgat.id)
    : sidebarCwd && sidebarCwd !== "~"
      ? projectReviewScope(sidebarCwd)
      : null;
  useEffect(() => {
    setActiveReviewScope(activeReviewScope);
  }, [activeReviewScope]);
  const selectedIrgatActivity = resolveIrgatActivity(
    irgatActivity,
    irgatViewSession,
  );
  const irgatSidebarOpen = irgatOverviewOpen || !!selectedIrgatActivity;
  const irgatViewBlocks = irgatViewSession?.blocks;
  const irgatViewBusy = !!irgatViewSession?.busy;
  const irgatEditedPaths = useMemo(
    () =>
      irgatViewBlocks && !irgatViewBusy
        ? sessionEditPaths(irgatViewBlocks)
        : undefined,
    [irgatViewBlocks, irgatViewBusy],
  );
  // The session's changes, on the overview's tab instead of under a message.
  const irgatChangeTotals = useSessionChangeTotals(
    irgatViewSession?.id ?? "",
    irgatViewCwd,
    {
      enabled: !irgatViewSession?.worktreeRemoved,
      busy: irgatViewBusy,
      editedPaths: irgatEditedPaths,
    },
  );
  const irgatLaunchesRef = useRef<IrgatSpawnedSession[]>([]);
  const { irgatLaunches, irgatLaunchedSessions } = useIrgatLaunchCards(
    irgatViewIrgat,
    irgatViewSession,
    sessions,
    irgatLaunchesRef,
  );
  const irgatDocuments = useMemo(
    () => (irgatViewBlocks ? artifactCards(irgatViewBlocks) : []),
    [irgatViewBlocks],
  );
  // Another sidebar opened over it hides the overview until that one closes.
  const irgatOverviewShown = irgatOverviewOpen && !selectedIrgatActivity;
  const irgatActivityPanel =
    irgatViewIrgat && irgatViewSession && selectedIrgatActivity ? (
      <IrgatActivityPanel
        key={`${irgatViewIrgat.id}:${selectedIrgatActivity.turnId}`}
        agent={irgatLook(irgatViewIrgat)}
        blocks={selectedIrgatActivity.blocks}
        live={selectedIrgatActivity.live}
        cwd={sessionWorkCwd(irgatViewSession)}
        onClose={() => setIrgatActivity(null)}
        onApproval={
          irgatViewSession.worktreeRemoved
            ? undefined
            : (requestId, decision) =>
                onApproval(irgatViewSession.id, requestId, decision)
        }
        onOpenFile={onOpenFile}
        onOpenDiff={onOpenDiff}
        windowControls={irgatCovers && !IS_MAC ? <WindowControls /> : undefined}
      />
    ) : null;
  // The view's chat with the chats opened beside it. Every Irgat chat and the
  // Chat page's chat render through this, with or without side panes, so
  // opening the first one does not remount the chat already shown.
  const withSidePanes = (
    main: ReactNode,
    mainId: string | undefined,
    showSides: boolean,
  ) => {
    const shown =
      showSides && sidePaneKey
        ? shownSidePanes(sidePanes[sidePaneKey], mainId, (id) =>
            sessions.some((session) => session.id === id),
          )
        : undefined;
    const key = sidePaneKey;
    return (
      <SidePaneRow
        main={main}
        layout={shown ?? NO_SIDE_PANES}
        panes={(shown?.ids ?? []).flatMap((id) => {
          const session = sessions.find((entry) => entry.id === id);
          if (!session) return [];
          const focused = sidePaneFocusId === id && !projectTerminalFocused;
          return [
            {
              id,
              node: (
                <SessionPane
                  {...sessionPaneProps}
                  key={id}
                  session={session}
                  visible
                  focused={focused}
                  inSplit
                  addToChatTarget={false}
                  composerFocused={focused && composerFocused}
                  composerFocusToken={composerFocusToken}
                  onFocus={() => setSidePaneFocusId(id)}
                  onClose={onCloseSidePane}
                  // Handing off or a second opinion belongs in its own tab.
                  onSecondOpinion={undefined}
                  onHandoff={undefined}
                />
              ),
            },
          ];
        })}
        onResize={(layout) =>
          key && setSidePanes((map) => ({ ...map, [key]: layout }))
        }
        onFocusMain={() => setSidePaneFocusId(null)}
        onFocusPane={(id) => {
          setSidePaneFocusId(id);
          setProjectTerminalFocused(false);
        }}
      />
    );
  };
  const irgatShownSessionPane = shownIrgatSessionId
    ? sessions.find((session) => session.id === shownIrgatSessionId)
    : undefined;
  const irgatShownSessionActive =
    !!irgatShownSessionPane && irgatShownSessionFocused;
  const irgatShownSessionView = irgatShownSessionPane
    ? {
        sessionId: irgatShownSessionPane.id,
        title: sessionDisplayTitle(
          irgatShownSessionPane.title,
          irgatShownSessionPane.harness,
        ),
        pane: (
          <SessionPane
            {...sessionPaneProps}
            session={irgatShownSessionPane}
            // The Irgat view covers the workspace, so a review opens
            // beside the chat rather than in a hidden tab.
            onOpenDiff={onOpenIrgatDiff}
            // The Irgat runs this session; handing it off or asking for a
            // second opinion belongs in its own tab.
            onSecondOpinion={undefined}
            onHandoff={undefined}
            visible={irgatCovers}
            focused={irgatShownSessionActive && !projectTerminalFocused}
            inSplit={false}
            addToChatTarget={false}
            composerFocused={
              irgatShownSessionActive &&
              composerFocused &&
              !projectTerminalFocused
            }
            composerFocusToken={composerFocusToken}
          />
        ),
      }
    : undefined;
  artifactIrgatRef.current =
    irgatViewIrgat && irgatViewSession
      ? {
          scope: irgatArtifactScope(irgatViewIrgat.id),
          sessionIds: new Set([
            irgatViewSession.id,
            ...irgatLaunches.map((launch) => launch.sessionId),
          ]),
        }
      : null;
  const irgatOverviewPanel =
    irgatViewIrgat && irgatViewSession ? (
      <IrgatOverview
        key={irgatViewIrgat.id}
        open={irgatOverviewShown}
        irgatId={irgatViewIrgat.id}
        cwd={irgatViewSession.cwd}
        agent={irgatLook(irgatViewIrgat)}
        state={irgatState(irgatViewSession)}
        launches={irgatLaunches}
        sessions={sessions}
        history={history}
        documents={irgatDocuments}
        changes={{
          sessionId: irgatViewSession.id,
          cwd: irgatViewCwd,
          totals: irgatChangeTotals,
          request: irgatChangesRequest,
          textHarness: irgatViewSession.harness,
          projects: irgatViewIrgat.projects,
        }}
        settings={{
          cwd: irgatViewSession.cwd,
          harness: irgatViewSession.harness,
          model: irgatViewSession.model,
          modelSettings: irgatViewSession.modelSettings,
          runtimeMode: irgatViewSession.runtimeMode,
          busy: !!irgatViewSession.busy,
          onModelChange: (harness, model) =>
            onModelChange(irgatViewSession.id, harness, model),
          onModelSettingsChange: (settings) =>
            onModelSettingsChange(irgatViewSession.id, settings),
          onRuntimeModeChange: (mode) =>
            onRuntimeModeChange(irgatViewSession.id, mode),
          onReset: () => onResetIrgat(irgatViewSession.id),
        }}
        tab={irgatOverviewTab}
        onTabChange={setIrgatOverviewTab}
        onOpenSession={(sessionId) =>
          showIrgatLaunchedSession(irgatViewSession.id, sessionId)
        }
        sessionActions={{
          unseenIds: unseenFinishedIds,
          interruptedIds: interruptedSessionIds,
          onRename: (sessionId, title) =>
            void onRenameHistorySession(sessionId, title),
          onArchive: (sessionId, archived) =>
            void onArchiveHistorySession(sessionId, archived),
          onDelete: (sessionId) => void onDeleteHistorySession(sessionId),
        }}
        shownSession={irgatShownSessionView}
        // Back lands on every session it started.
        onBackFromSession={() => {
          setIrgatShownSession(null);
          setIrgatShownSessionFocused(false);
        }}
        onOpenSessionInWorkspace={onOpenIrgatLaunchedSession}
        onRetryAgent={onRetryAgent}
        onOpenDocument={(id) => {
          setIrgatShownSession(null);
          setIrgatOverviewDocument(id);
        }}
        shownDocumentId={irgatOverviewDocument ?? undefined}
        onBackFromDocument={() => setIrgatOverviewDocument(null)}
        irgatSessionId={irgatViewSession.id}
        shownArtifactId={
          irgatOverviewTab === "artifacts"
            ? (irgatOverviewArtifact ?? undefined)
            : undefined
        }
        onOpenArtifact={(id) => {
          setIrgatShownSession(null);
          setIrgatOverviewDocument(null);
          setIrgatOverviewArtifact(id);
        }}
        onBackFromArtifact={() => setIrgatOverviewArtifact(null)}
        onOpenFile={onOpenFile}
        onClose={() => setIrgatOverviewOpen(false)}
        windowControls={irgatCovers && !IS_MAC ? <WindowControls /> : undefined}
      />
    ) : null;

  return {
    irgatViewIrgat,
    activeReviewScope,
    selectedIrgatActivity,
    irgatSidebarOpen,
    irgatLaunchesRef,
    irgatLaunchedSessions,
    irgatOverviewShown,
    irgatActivityPanel,
    withSidePanes,
    irgatShownSessionActive,
    irgatOverviewPanel,
  };
}
