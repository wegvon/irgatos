import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { flushSync } from "react-dom";
import { useProjectArtifacts } from "../../features/artifacts/hooks/useArtifacts";
import {
  loadArtifactScope,
  saveArtifactScope,
} from "../../features/artifacts/model/artifactScopePref";
import { projectArtifactScope } from "../../features/artifacts/model/pinnedArtifacts";
import { type ArtifactScope } from "../../features/artifacts/model/workspaceArtifacts";
import { ArtifactsList } from "../../features/artifacts/ui/ArtifactsList";
import { type ArtifactHost } from "../../features/artifacts/ui/artifactContext";
import { requestAddToChat } from "../../features/sessions/model/quoteDraft";
import { type SessionSummary } from "../../features/sessions/data/sessionStore";
import {
  sessionDisplayTitle,
  type Session,
} from "../../features/sessions/model/session";
import {
  leafIds,
  type WorkspaceTab,
} from "../../features/workspace/model/layout";
import { type SidebarTabId } from "../../features/settings/model/appearance";
import { type useFileOpening } from "./useFileOpening";

type FileOpening = ReturnType<typeof useFileOpening>;

type Options = {
  active: Session | undefined;
  sidebarCwd: string;
  promptableSessions: readonly Session[];
  projectHistory: readonly SessionSummary[];
  /** Only the sidebar's Artifacts tab lists them, and not under a covering Irgat. */
  enabled: boolean;
  selectedArtifactId: string | undefined;
  openArtifact: FileOpening["openArtifact"];
  onOpenFile: FileOpening["onOpenFile"];
  onOpenNotes: (() => void) | undefined;
  setSidebarTab: (tab: SidebarTabId, project?: string) => void;
  activateTab: (id: string, paneId?: string) => void;
  setComposerFocused: Dispatch<SetStateAction<boolean>>;
  tabsRef: RefObject<WorkspaceTab[]>;
  sessionsRef: RefObject<Session[]>;
  activeTabIdRef: RefObject<string>;
  activeSessionIdRef: RefObject<string | undefined>;
  irgatViewIdRef: RefObject<string | null>;
};

/** The sidebar's artifact list and the host its cards reach the app through. */
export function useArtifactsPanel({
  active,
  sidebarCwd,
  promptableSessions,
  projectHistory,
  enabled,
  selectedArtifactId,
  openArtifact,
  onOpenFile,
  onOpenNotes,
  setSidebarTab,
  activateTab,
  setComposerFocused,
  tabsRef,
  sessionsRef,
  activeTabIdRef,
  activeSessionIdRef,
  irgatViewIdRef,
}: Options) {
  const [artifactScope, setArtifactScopeState] =
    useState<ArtifactScope>(loadArtifactScope);
  const setArtifactScope = useCallback((scope: ArtifactScope) => {
    saveArtifactScope(scope);
    setArtifactScopeState(scope);
  }, []);
  // "This session" stays on the last chat while an artifact tab is in front.
  const lastChatSessionRef = useRef<string | undefined>(undefined);
  if (active?.id && !active.ephemeral) lastChatSessionRef.current = active.id;
  const projectArtifacts = useProjectArtifacts({
    cwd: sidebarCwd,
    sessions: promptableSessions,
    history: projectHistory,
    activeSessionId: active?.id ?? lastChatSessionRef.current,
    scope: artifactScope,
    enabled,
  });
  const artifactsPanel = useMemo(
    () =>
      sidebarCwd && sidebarCwd !== "~" ? (
        <ArtifactsList
          artifacts={projectArtifacts.artifacts}
          selectedId={selectedArtifactId}
          onOpen={openArtifact}
          scope={artifactScope}
          onScopeChange={setArtifactScope}
          hasActiveSession={projectArtifacts.hasActiveSession}
          loading={projectArtifacts.loading}
          error={projectArtifacts.error}
          onRetry={projectArtifacts.retry}
          createScope={projectArtifactScope(sidebarCwd)}
        />
      ) : undefined,
    [
      sidebarCwd,
      projectArtifacts,
      selectedArtifactId,
      openArtifact,
      artifactScope,
      setArtifactScope,
    ],
  );
  const artifactChatTargets = useCallback(() => {
    const open = new Set(tabsRef.current.flatMap((tab) => leafIds(tab.layout)));
    const current = activeSessionIdRef.current ?? lastChatSessionRef.current;
    return sessionsRef.current
      .filter(
        (session) =>
          open.has(session.id) && !session.ephemeral && !session.inboxAsk,
      )
      .map((session) => ({
        sessionId: session.id,
        title: sessionDisplayTitle(session.title, session.harness),
        active: session.id === current,
      }));
  }, [tabsRef, activeSessionIdRef, sessionsRef]);
  const addArtifactToChat = useCallback(
    (text: string, sessionId?: string) => {
      const activeEntry = tabsRef.current.find(
        (entry) => entry.id === activeTabIdRef.current,
      );
      const chatInFront =
        !!activeEntry &&
        leafIds(activeEntry.layout).some((id) =>
          sessionsRef.current.some((session) => session.id === id),
        );
      const targetId =
        sessionId ??
        (irgatViewIdRef.current || chatInFront
          ? undefined
          : lastChatSessionRef.current);
      const owner = targetId
        ? tabsRef.current.find((entry) =>
            leafIds(entry.layout).includes(targetId),
          )
        : undefined;
      if (!owner || !targetId) {
        requestAddToChat(text, "plain");
        return;
      }
      // The pane only listens once it is the target, after this render.
      flushSync(() => activateTab(owner.id, targetId));
      setComposerFocused(true);
      window.setTimeout(() => requestAddToChat(text, "plain"), 0);
    },
    [
      activateTab,
      tabsRef,
      activeTabIdRef,
      sessionsRef,
      irgatViewIdRef,
      setComposerFocused,
    ],
  );
  const artifactHost = useMemo<ArtifactHost>(
    () => ({
      chatTargets: artifactChatTargets,
      addToChat: addArtifactToChat,
      openFile: (path) => onOpenFile(path, undefined, { pin: true }),
      revealInExplorer: (path) => {
        setSidebarTab("files");
        onOpenFile(path);
      },
      openNotes: onOpenNotes,
      defaultScope:
        sidebarCwd && sidebarCwd !== "~"
          ? projectArtifactScope(sidebarCwd)
          : undefined,
    }),
    [
      artifactChatTargets,
      addArtifactToChat,
      onOpenFile,
      setSidebarTab,
      onOpenNotes,
      sidebarCwd,
    ],
  );

  return { projectArtifacts, artifactsPanel, artifactHost };
}
