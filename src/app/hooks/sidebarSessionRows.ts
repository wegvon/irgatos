import {
  summaryFromSession,
  type SessionGitHint,
} from "../../features/sessions/data/sessionHistory";
import { type SessionSummary } from "../../features/sessions/data/sessionStore";
import { type Session } from "../../features/sessions/model/session";
import { sameProjectPath } from "../../features/projects/model/recents";
import { projectName } from "../../shared/lib/paths";

/** Branch and repo labels the sidebar's rows show for the project at `cwd`. */
export function projectRowHint(
  cwd: string,
  branch: string | null | undefined,
): SessionGitHint {
  return {
    ...(branch ? { branch } : {}),
    ...(cwd && cwd !== "~" ? { repo: projectName(cwd) } : {}),
  };
}

/**
 * Every chat linked to a work item, stored or open, newest first. An open
 * chat's live title, model and project win over its stored row.
 */
export function inboxRelatedSessionSummaries(
  storedLinkedSessions: readonly SessionSummary[],
  history: readonly SessionSummary[],
  sessions: readonly Session[],
): SessionSummary[] {
  const byId = new Map<string, SessionSummary>();
  for (const session of storedLinkedSessions) byId.set(session.id, session);
  for (const session of history) {
    if (session.linkedWorkItem) byId.set(session.id, session);
  }
  for (const session of sessions) {
    if (session.inboxAsk || !session.linkedWorkItem) continue;
    const current = byId.get(session.id);
    const summary = summaryFromSession(session);
    byId.set(
      session.id,
      current
        ? {
            ...current,
            harness: summary.harness,
            model: summary.model,
            runtimeMode: summary.runtimeMode,
            title: summary.title,
            cwd: summary.cwd,
            linkedWorkItem: summary.linkedWorkItem,
          }
        : summary,
    );
  }
  return [...byId.values()].sort(
    (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
  );
}

/** The project's open chats as sidebar rows, leaving out asks, ephemeral chats and workers. */
export function openProjectSessionSummaries(
  sessions: readonly Session[],
  cwd: string,
  branch: string | null | undefined,
): SessionSummary[] {
  return sessions
    .filter(
      (session) =>
        !session.inboxAsk &&
        !session.ephemeral &&
        !session.orchestrationLeadId &&
        sameProjectPath(session.cwd, cwd),
    )
    .map((session) => summaryFromSession(session, projectRowHint(cwd, branch)));
}
