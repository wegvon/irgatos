import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { flushSync } from "react-dom";
import {
  OPEN_ARTIFACT_EVENT,
  type OpenArtifactRequest,
} from "../../features/artifacts/model/artifactActions";
import {
  getRegisteredArtifact,
  registerArtifacts,
} from "../../features/artifacts/model/artifactRegistry";
import {
  artifactFileName,
  type WorkspaceArtifact,
} from "../../features/artifacts/model/workspaceArtifacts";
import {
  rememberOpenedFile,
  resolveFileOpenRequest,
} from "../../features/files/model/fileIndex";
import type {
  EditorNavigationTarget,
  OpenFileFn,
} from "../../features/search/model/search";
import { planTitle } from "../../features/sessions/model/plan";
import {
  sessionWorkCwd,
  type Session,
} from "../../features/sessions/model/session";
import { loadFileTabMode } from "../../features/settings/model/settings";
import {
  newArtifactTab,
  newEditorWorkspaceTab,
  newFileTab,
  newPlanTab,
  openEditorTab,
  openWorkspaceFile,
  type WorkspaceTab,
} from "../../features/workspace/model/layout";

// Same name as `opened_files::OPENED_FILES_EVENT` in Rust.
const OPENED_FILES_EVENT = "opened_files";

type Setter<T> = Dispatch<SetStateAction<T>>;

type Options = {
  tabsRef: RefObject<WorkspaceTab[]>;
  sessionsRef: RefObject<Session[]>;
  activeTabId: string;
  activeTabIdRef: RefObject<string>;
  gitCwdRef: RefObject<string>;
  sidebarCwdRef: RefObject<string>;
  irgatViewIdRef: RefObject<string | null>;
  setTabs: Setter<WorkspaceTab[]>;
  setActiveTabId: (id: string) => void;
  activateTab: (tabId: string, paneId?: string) => void;
  appendTab: (tab: WorkspaceTab, cwd?: string) => void;
  insertBesideActive: (
    tabs: WorkspaceTab[],
    tab: WorkspaceTab,
    cwd?: string,
  ) => WorkspaceTab[];
  closeIrgatView: () => void;
  setSidebarTab: (tab: "artifacts", project?: string) => void;
  setProjectTerminalFocused: Setter<boolean>;
  setComposerFocused: Setter<boolean>;
  setEditorNavigation: Setter<EditorNavigationTarget | null>;
  setIrgatActivity: (value: null) => void;
  setIrgatShownSession: (value: null) => void;
  setIrgatOverviewDocument: (value: null) => void;
  setIrgatOverviewArtifact: (id: string) => void;
  setIrgatOverviewTab: (tab: "artifacts") => void;
  setIrgatOverviewOpen: (open: boolean) => void;
};

/**
 * Opening files, plans and artifacts in the workspace, including files the
 * system hands over and artifacts other views ask to show.
 */
export function useFileOpening({
  tabsRef,
  sessionsRef,
  activeTabId,
  activeTabIdRef,
  gitCwdRef,
  sidebarCwdRef,
  irgatViewIdRef,
  setTabs,
  setActiveTabId,
  activateTab,
  appendTab,
  insertBesideActive,
  closeIrgatView,
  setSidebarTab,
  setProjectTerminalFocused,
  setComposerFocused,
  setEditorNavigation,
  setIrgatActivity,
  setIrgatShownSession,
  setIrgatOverviewDocument,
  setIrgatOverviewArtifact,
  setIrgatOverviewTab,
  setIrgatOverviewOpen,
}: Options) {
  const editorNavigationToken = useRef(0);
  const onOpenFile = useCallback<OpenFileFn>(
    (path, navigation, options) => {
      closeIrgatView();
      void (async () => {
        const fileCwd = gitCwdRef.current;
        const fileProjectCwd = sidebarCwdRef.current;
        const resolved = await resolveFileOpenRequest(fileCwd, path, options);
        rememberOpenedFile(fileCwd, resolved);
        const tab = tabsRef.current.find(
          (entry) => entry.id === activeTabIdRef.current,
        );
        if (!tab) return;
        const file = newFileTab(
          resolved,
          fileCwd,
          false,
          undefined,
          fileProjectCwd,
        );
        const pin = !!options?.pin;
        if (loadFileTabMode() === "workspace") {
          // Built once: the updater may run twice in StrictMode.
          const created = newEditorWorkspaceTab(
            pin ? file : { ...file, preview: true },
          );
          let target: { tabId: string; paneId?: string } | undefined;
          // Select inside the updater, not from `tabsRef`: two opens resuming
          // before a render would otherwise both miss the preview and append
          // twice. flushSync runs the updater now so `target` is set below.
          flushSync(() => {
            setTabs((prev) => {
              const result = openWorkspaceFile(
                prev,
                file,
                created,
                (tabs, tab) => insertBesideActive(tabs, tab, fileProjectCwd),
                pin,
              );
              target = result;
              return result.tabs;
            });
          });
          if (target?.paneId) activateTab(target.tabId, target.paneId);
          else if (target) setActiveTabId(target.tabId);
          setProjectTerminalFocused(false);
          setComposerFocused(false);
          if (navigation) {
            editorNavigationToken.current += 1;
            setEditorNavigation({
              path: resolved,
              ...navigation,
              token: editorNavigationToken.current,
            });
          }
          return;
        }
        setTabs((prev) =>
          prev.map((entry) => {
            if (entry.id !== tab.id) return entry;
            const focusedSession = sessionsRef.current.find(
              (session) => session.id === entry.focusedId,
            );
            return openEditorTab(entry, file, {
              split: focusedSession?.blocks.length === 0 ? "left" : "right",
              pin,
            });
          }),
        );
        if (navigation) {
          editorNavigationToken.current += 1;
          setEditorNavigation({
            path: resolved,
            ...navigation,
            token: editorNavigationToken.current,
          });
        }
        setComposerFocused(false);
      })();
    },
    [
      closeIrgatView,
      gitCwdRef,
      sidebarCwdRef,
      tabsRef,
      setTabs,
      setComposerFocused,
      activeTabIdRef,
      activateTab,
      setActiveTabId,
      setProjectTerminalFocused,
      insertBesideActive,
      setEditorNavigation,
      sessionsRef,
    ],
  );
  // Markdown files the system handed over (Finder "Open With", a
  // double-click, a launch path). Rust queues them; the window takes the
  // queue on load and whenever it is told more arrived.
  const onOpenFileRef = useRef(onOpenFile);
  onOpenFileRef.current = onOpenFile;
  useEffect(() => {
    const take = () => {
      void invoke<string[]>("take_opened_files")
        .then((paths) => {
          for (const path of paths) {
            onOpenFileRef.current(path, undefined, { exact: true, pin: true });
          }
        })
        .catch(() => {});
    };
    take();
    const listening = listen(OPENED_FILES_EVENT, take);
    return () => {
      void listening.then((unlisten) => unlisten());
    };
  }, []);

  const onOpenPlan = useCallback(
    (sessionId: string, blockId: string) => {
      const tab = tabsRef.current.find((entry) => entry.id === activeTabId);
      const session = sessionsRef.current.find(
        (entry) => entry.id === sessionId,
      );
      const block = session?.blocks.find((entry) => entry.id === blockId);
      if (!tab || !session || !block) return;
      const file = {
        ...newPlanTab(
          session.id,
          block.id,
          planTitle(block.text),
          sessionWorkCwd(session),
        ),
        ...(session.worktreeCwd ? { projectCwd: session.cwd } : {}),
      };
      setTabs((prev) =>
        prev.map((entry) =>
          entry.id === tab.id ? openEditorTab(entry, file) : entry,
        ),
      );
      setComposerFocused(false);
    },
    [activeTabId, sessionsRef, setComposerFocused, setTabs, tabsRef],
  );

  // The Irgat in front and the sessions whose artifacts belong to it.
  const artifactIrgatRef = useRef<{
    scope: string;
    sessionIds: Set<string>;
  } | null>(null);
  const openArtifact = useCallback(
    (artifact: WorkspaceArtifact, pin = false) => {
      // A block opened from the transcript is already listed under its turn's time.
      if (!getRegisteredArtifact(artifact.id)) registerArtifacts([artifact]);
      const irgat = irgatViewIdRef.current ? artifactIrgatRef.current : null;
      if (
        irgat &&
        (artifact.scope === irgat.scope ||
          (!!artifact.sessionId && irgat.sessionIds.has(artifact.sessionId)))
      ) {
        setIrgatActivity(null);
        setIrgatShownSession(null);
        setIrgatOverviewDocument(null);
        setIrgatOverviewArtifact(artifact.id);
        setIrgatOverviewTab("artifacts");
        setIrgatOverviewOpen(true);
        return;
      }
      closeIrgatView();
      const projectCwd = sidebarCwdRef.current;
      const cwd = artifact.cwd ?? projectCwd;
      const file = {
        ...newArtifactTab(
          {
            id: artifact.id,
            title: artifact.title,
            fileName: artifactFileName(artifact),
            ...(artifact.sessionId ? { sessionId: artifact.sessionId } : {}),
            ...(artifact.sessionTitle
              ? { sessionTitle: artifact.sessionTitle }
              : {}),
          },
          cwd,
        ),
        ...(projectCwd && projectCwd !== cwd ? { projectCwd } : {}),
      };
      setSidebarTab("artifacts", projectCwd);
      setProjectTerminalFocused(false);
      setComposerFocused(false);
      if (loadFileTabMode() === "workspace") {
        const created = newEditorWorkspaceTab(
          pin ? file : { ...file, preview: true },
        );
        let target: { tabId: string; paneId?: string } | undefined;
        flushSync(() => {
          setTabs((prev) => {
            const result = openWorkspaceFile(
              prev,
              file,
              created,
              (tabs, tab) => insertBesideActive(tabs, tab, projectCwd),
              pin,
            );
            target = result;
            return result.tabs;
          });
        });
        if (target?.paneId) activateTab(target.tabId, target.paneId);
        else if (target) setActiveTabId(target.tabId);
        return;
      }
      const tab = tabsRef.current.find(
        (entry) => entry.id === activeTabIdRef.current,
      );
      if (!tab) {
        appendTab(newEditorWorkspaceTab(file), projectCwd);
        return;
      }
      setTabs((prev) =>
        prev.map((entry) =>
          entry.id === tab.id
            ? openEditorTab(entry, file, { split: "right", pin })
            : entry,
        ),
      );
    },
    [
      activateTab,
      activeTabIdRef,
      appendTab,
      closeIrgatView,
      insertBesideActive,
      irgatViewIdRef,
      setActiveTabId,
      setComposerFocused,
      setIrgatActivity,
      setIrgatOverviewArtifact,
      setIrgatOverviewDocument,
      setIrgatOverviewOpen,
      setIrgatOverviewTab,
      setIrgatShownSession,
      setProjectTerminalFocused,
      setSidebarTab,
      setTabs,
      sidebarCwdRef,
      tabsRef,
    ],
  );
  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<OpenArtifactRequest>).detail;
      if (detail?.artifact) openArtifact(detail.artifact, !!detail.pin);
    };
    window.addEventListener(OPEN_ARTIFACT_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_ARTIFACT_EVENT, onOpen);
  }, [openArtifact]);
  return { onOpenFile, onOpenPlan, openArtifact, artifactIrgatRef };
}
