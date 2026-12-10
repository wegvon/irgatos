import { type Dispatch, type SetStateAction, useCallback } from "react";
import { type IrgatActivitySelection } from "../../features/irgats/model/irgatActivity";
import { type IrgatChangesRequest } from "../../features/irgats/ui/IrgatChangesView";
import { type IrgatOverviewTab } from "../../features/irgats/ui/IrgatOverview";
import {
  openChangesTab,
  openCommitTab,
} from "../../features/workspace/model/layout";
import {
  type GitFileDiffKind,
  type GitHistoryCommit,
} from "../../platform/tauri/fs";
import {
  openDiffInWorkspace,
  type OpenDiffInWorkspaceContext,
} from "../controllers/workspaceLayoutController";

type Options = OpenDiffInWorkspaceContext & {
  setIrgatActivity: Dispatch<SetStateAction<IrgatActivitySelection | null>>;
  setIrgatShownSession: Dispatch<SetStateAction<string | null>>;
  setIrgatOverviewDocument: Dispatch<SetStateAction<string | null>>;
  setIrgatChangesRequest: Dispatch<SetStateAction<IrgatChangesRequest>>;
  setIrgatOverviewTab: Dispatch<SetStateAction<IrgatOverviewTab>>;
  setIrgatOverviewOpen: Dispatch<SetStateAction<boolean>>;
};

/** Opening diffs, commits and change reviews, and a Irgat's Changes tab. */
export function useChangesViews({
  activeTabId,
  gitCwdRef,
  sessionsRef,
  setComposerFocused,
  setIrgatActivity,
  setIrgatChangesRequest,
  setIrgatOverviewDocument,
  setIrgatOverviewOpen,
  setIrgatOverviewTab,
  setIrgatShownSession,
  setSidebarTab,
  setTabs,
  sidebarCwdRef,
}: Options) {
  const onOpenDiff = useCallback(
    (
      path?: string,
      session?: { sessionId: string; cwd: string },
      changeKind?: GitFileDiffKind,
      pin = false,
      options?: { exact?: boolean },
    ) =>
      openDiffInWorkspace(
        {
          gitCwdRef,
          sessionsRef,
          sidebarCwdRef,
          setTabs,
          activeTabId,
          setSidebarTab,
          setComposerFocused,
        },
        path,
        session,
        changeKind,
        pin,
        options,
      ),
    [
      activeTabId,
      gitCwdRef,
      sessionsRef,
      setComposerFocused,
      setSidebarTab,
      setTabs,
      sidebarCwdRef,
    ],
  );

  // A Irgat view covers the workspace, so its session changes open on the
  // overview's Changes tab instead of in a project tab hidden behind it.
  const openIrgatChanges = useCallback(
    (request: IrgatChangesRequest) => {
      setIrgatActivity(null);
      setIrgatShownSession(null);
      setIrgatOverviewDocument(null);
      setIrgatChangesRequest(request);
      setIrgatOverviewTab("changes");
      setIrgatOverviewOpen(true);
    },
    [
      setIrgatActivity,
      setIrgatChangesRequest,
      setIrgatOverviewDocument,
      setIrgatOverviewOpen,
      setIrgatOverviewTab,
      setIrgatShownSession,
    ],
  );
  const onOpenIrgatDiff = useCallback(
    (path?: string, session?: { sessionId: string; cwd: string }) => {
      if (!session) {
        onOpenDiff(path);
        return;
      }
      openIrgatChanges({ path });
    },
    [onOpenDiff, openIrgatChanges],
  );
  const onCommitIrgatChanges = useCallback(
    () => openIrgatChanges({}),
    [openIrgatChanges],
  );

  const onOpenWorkingTreeDiff = useCallback(
    (path: string, kind?: GitFileDiffKind, pin?: boolean) =>
      onOpenDiff(path, undefined, kind, pin, { exact: true }),
    [onOpenDiff],
  );

  /** Stack one section's working-tree changes in one review, whatever the diff-view setting. */
  const onOpenAllChanges = useCallback(
    (kind: GitFileDiffKind) => {
      setTabs((prev) =>
        prev.map((tab) =>
          tab.id === activeTabId
            ? openChangesTab(
                tab,
                gitCwdRef.current,
                undefined,
                kind,
                sidebarCwdRef.current,
              )
            : tab,
        ),
      );
      setComposerFocused(false);
    },
    [activeTabId, gitCwdRef, setComposerFocused, setTabs, sidebarCwdRef],
  );

  const onOpenCommit = useCallback(
    (commit: GitHistoryCommit, pin?: boolean) => {
      setTabs((prev) =>
        prev.map((tab) =>
          tab.id === activeTabId
            ? openCommitTab(
                tab,
                gitCwdRef.current,
                {
                  sha: commit.sha,
                  shortSha: commit.shortSha,
                  subject: commit.subject,
                },
                sidebarCwdRef.current,
                pin,
              )
            : tab,
        ),
      );
      setComposerFocused(false);
    },
    [activeTabId, gitCwdRef, setComposerFocused, setTabs, sidebarCwdRef],
  );

  const onShowSourceControl = useCallback(() => {
    setSidebarTab("changes");
  }, [setSidebarTab]);

  const onToggleChanges = useCallback(() => {
    onShowSourceControl();
  }, [onShowSourceControl]);

  return {
    onCommitIrgatChanges,
    onOpenAllChanges,
    onOpenCommit,
    onOpenDiff,
    onOpenIrgatDiff,
    onOpenWorkingTreeDiff,

    onToggleChanges,
  };
}
