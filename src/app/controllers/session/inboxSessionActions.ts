import { type LinkedWorkItemPanelState } from "../workspaceLayoutController";
import { message } from "@tauri-apps/plugin-dialog";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { type Session, type LinkedWorkItem, newDefaultSession } from "../../../features/sessions/model/session";
import { type SessionSummary, setSessionLinkedWorkItem } from "../../../features/sessions/data/sessionStore";
import { invoke } from "@tauri-apps/api/core";
import { inboxAskKey } from "../../../features/inbox/model/inboxAsk";
import { githubWorkItemThread, type InboxItem } from "../../../features/inbox/model/githubTasks";
import {
  completeLinkedWorkItemUpdateCard,
  failLinkedWorkItemUpdateCard,
  pendingLinkedWorkItemUpdateCard,
  type LinkedWorkItemUpdateCard,
} from "../../../features/inbox/model/linkedWorkItemActivity";
import type { LinkedSessionUpdate } from "../../../features/inbox/model/linkedSessionUpdates";
import { inboxTrackerDescription } from "../../../features/inbox/model/inboxContext";
import { gitlabWorkItemDetails, peekGitlabWorkItemDetails } from "../../../features/inbox/model/gitlab";
import { azureDevOpsWorkItemDetails, peekAzureDevOpsWorkItemDetails } from "../../../features/inbox/model/azureDevOps";

export type RevealLinkedUpdateContext = {
  sessionsRef: RefObject<Session[]>;
  linkedWorkItemActivityFetches: RefObject<Map<string, number>>;
  setLinkedWorkItemUpdateCard: (
    sessionId: string,
    update: (
      card: LinkedWorkItemUpdateCard | undefined,
    ) => LinkedWorkItemUpdateCard | undefined,
  ) => void;
  linkedSessionUpdatesRef: RefObject<ReadonlyMap<string, LinkedSessionUpdate>>;
};

export function revealLinkedUpdate(
  ctx: RevealLinkedUpdateContext,
  sessionId: string,
  update: LinkedSessionUpdate,
) {
  const {
    sessionsRef,
    linkedWorkItemActivityFetches,
    setLinkedWorkItemUpdateCard,
    linkedSessionUpdatesRef,
  } = ctx;
  const session = sessionsRef.current.find((entry) => entry.id === sessionId);
  if (!session?.linkedWorkItem) return;
  if (
    session.linkedWorkItemUpdateCard?.updatedAt === update.updatedAt &&
    session.linkedWorkItemUpdateCard.status !== "error"
  ) {
    return;
  }
  if (
    linkedWorkItemActivityFetches.current.get(sessionId) === update.updatedAt
  ) {
    return;
  }
  const pending = pendingLinkedWorkItemUpdateCard(update);
  linkedWorkItemActivityFetches.current.set(sessionId, update.updatedAt);
  // A stale/error card should not remain visible while fresh details load.
  // The session itself is already open; this request stays fully detached
  // from the navigation path.
  setLinkedWorkItemUpdateCard(sessionId, (current) =>
    current?.updatedAt === update.updatedAt && current.status === "ready"
      ? current
      : undefined,
  );

  void githubWorkItemThread(
    session.cwd,
    session.linkedWorkItem.repo,
    session.linkedWorkItem.kind,
    session.linkedWorkItem.number,
    { force: true },
  ).then(
    (thread) => {
      if (
        linkedWorkItemActivityFetches.current.get(sessionId) !==
        pending.updatedAt
      ) {
        return;
      }
      linkedWorkItemActivityFetches.current.delete(sessionId);
      if (
        linkedSessionUpdatesRef.current.get(sessionId)?.updatedAt !==
        pending.updatedAt
      ) {
        return;
      }
      setLinkedWorkItemUpdateCard(sessionId, () =>
        completeLinkedWorkItemUpdateCard(pending, thread),
      );
    },
    () => {
      if (
        linkedWorkItemActivityFetches.current.get(sessionId) !==
        pending.updatedAt
      ) {
        return;
      }
      linkedWorkItemActivityFetches.current.delete(sessionId);
      if (
        linkedSessionUpdatesRef.current.get(sessionId)?.updatedAt !==
        pending.updatedAt
      ) {
        return;
      }
      setLinkedWorkItemUpdateCard(sessionId, () =>
        failLinkedWorkItemUpdateCard(pending),
      );
    },
  );
}

export type AskAboutInboxItemContext = {
  openingInboxSessions: RefObject<Map<string, Promise<string>>>;
  sessionsRef: RefObject<Session[]>;
  sidebarCwd: string;
  setSessions: Dispatch<SetStateAction<Session[]>>;
};

export function askAboutInboxItem(
  ctx: AskAboutInboxItemContext,
  item: InboxItem,
): Promise<string> {
  const { openingInboxSessions, sessionsRef, sidebarCwd, setSessions } = ctx;
  const key = inboxAskKey(item);
  const pending = openingInboxSessions.current.get(key);
  if (pending) return pending;
  const opening = (async () => {
    let session = sessionsRef.current.find(
      (entry) => entry.inboxAsk?.key === key,
    );
    if (!session) {
      const candidate = item.projectPath || sidebarCwd;
      const cwd =
        candidate && candidate !== "~"
          ? candidate
          : await invoke<string>("default_cwd");
      const description =
        item.provider === "linear" || item.provider === "jira"
          ? await inboxTrackerDescription(item)
          : item.provider === "gitlab" &&
              (item.kind === "issue" || item.kind === "pr")
            ? (
                peekGitlabWorkItemDetails(item.repo, item.kind, item.number) ??
                (await gitlabWorkItemDetails(item.repo, item.kind, item.number))
              ).body
            : item.provider === "azuredevops" &&
                (item.kind === "issue" || item.kind === "pr")
              ? (
                  peekAzureDevOpsWorkItemDetails(
                    item.repo,
                    item.kind,
                    item.number,
                  ) ??
                  (await azureDevOpsWorkItemDetails(
                    item.repo,
                    item.kind,
                    item.number,
                  ))
                ).body
              : undefined;
      session = {
        ...newDefaultSession(cwd),
        title: `Ask · ${item.title}`,
        inboxAsk: {
          key,
          title: item.title,
          url: item.url,
          provider: item.provider,
          description,
        },
      };
      sessionsRef.current = [...sessionsRef.current, session];
      setSessions(sessionsRef.current);
    }
    return session.id;
  })();
  openingInboxSessions.current.set(key, opening);
  void opening.then(
    () => openingInboxSessions.current.delete(key),
    () => openingInboxSessions.current.delete(key),
  );
  return opening;
}

export type LinkSessionWorkItemContext = {
  sessionsRef: RefObject<Session[]>;
  history: SessionSummary[];
  invalidateLoadedSession: (sessionId: string) => void;
  loadedSessionCache: RefObject<Map<string, Session>>;
  setSessions: Dispatch<SetStateAction<Session[]>>;
  setHistory: Dispatch<SetStateAction<SessionSummary[]>>;
  setStoredLinkedSessions: Dispatch<SetStateAction<SessionSummary[]>>;
  setLinkedWorkItemPanels: Dispatch<
    SetStateAction<ReadonlyMap<string, LinkedWorkItemPanelState>>
  >;
  refreshHistory: (cwd: string) => Promise<void>;
  sidebarCwd: string;
};

export function linkSessionWorkItem(
  ctx: LinkSessionWorkItemContext,
  sessionId: string,
  linkedWorkItem: LinkedWorkItem | undefined,
) {
  const {
    sessionsRef,
    history,
    invalidateLoadedSession,
    loadedSessionCache,
    setSessions,
    setHistory,
    setStoredLinkedSessions,
    setLinkedWorkItemPanels,
    refreshHistory,
    sidebarCwd,
  } = ctx;
  const previousLinkedWorkItem =
    sessionsRef.current.find((session) => session.id === sessionId)
      ?.linkedWorkItem ??
    history.find((session) => session.id === sessionId)?.linkedWorkItem;
  invalidateLoadedSession(sessionId);
  loadedSessionCache.current.delete(sessionId);

  const nextSessions = sessionsRef.current.map((session) =>
    session.id === sessionId ? { ...session, linkedWorkItem } : session,
  );
  sessionsRef.current = nextSessions;
  setSessions(nextSessions);
  setHistory((current) =>
    current.map((session) =>
      session.id === sessionId ? { ...session, linkedWorkItem } : session,
    ),
  );
  setStoredLinkedSessions((current) =>
    linkedWorkItem
      ? current.map((session) =>
          session.id === sessionId ? { ...session, linkedWorkItem } : session,
        )
      : current.filter((session) => session.id !== sessionId),
  );
  setLinkedWorkItemPanels((current) => {
    if (!current.has(sessionId)) return current;
    const next = new Map(current);
    next.delete(sessionId);
    return next;
  });

  void setSessionLinkedWorkItem(sessionId, linkedWorkItem).catch((error) => {
    const rolledBackSessions = sessionsRef.current.map((session) =>
      session.id === sessionId && session.linkedWorkItem === linkedWorkItem
        ? { ...session, linkedWorkItem: previousLinkedWorkItem }
        : session,
    );
    sessionsRef.current = rolledBackSessions;
    setSessions(rolledBackSessions);
    setHistory((current) =>
      current.map((session) =>
        session.id === sessionId && session.linkedWorkItem === linkedWorkItem
          ? { ...session, linkedWorkItem: previousLinkedWorkItem }
          : session,
      ),
    );
    setStoredLinkedSessions((current) =>
      previousLinkedWorkItem
        ? current.map((session) =>
            session.id === sessionId
              ? {
                  ...session,
                  linkedWorkItem: previousLinkedWorkItem,
                }
              : session,
          )
        : current.filter((session) => session.id !== sessionId),
    );
    void refreshHistory(sidebarCwd);
    void message(
      `Could not update this conversation's GitHub link.\n\n${String(error)}`,
      { title: "Irgatos", kind: "error" },
    );
  });
}
