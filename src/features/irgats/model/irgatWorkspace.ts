import { newSession, type Session } from "../../sessions/model/session";
import {
  closeLeaf,
  leafIds,
  newTab,
  type WorkspaceTab,
} from "../../workspace/model/layout";
import { workspaceTabCwd } from "../../workspace/model/workspaceTabGroups";
import { sameProjectPath } from "../../projects/model/recents";
import {
  archiveIrgatChildSession,
  findIrgat,
  isIrgatSession,
  irgatForSession,
  resolveIrgatChoice,
  saveIrgatSessionId,
  unarchiveIrgatChildSession,
  updateIrgat,
  type Irgat,
} from "./irgat";
import { removeSessionMailAccess } from "../../mail/model/mail";
import { forgetAgentContext, irgatWorkspaceDir } from "./irgatFiles";
import { forgetIrgatRotation } from "./irgatRotation";
import { removeIrgatSessionScope } from "./irgatScope";
import { forgetIrgatStoredSession } from "./irgatStoredTitles";
import { setSessionArchived } from "../../sessions/data/sessionStore";

const openingIrgats = new Map<string, Promise<Session | undefined>>();

/**
 * The Irgat's own empty folder, where its chats, habit runs, task wake-ups
 * and group seats start. In `$HOME` every Irgat shared one Claude memory and
 * saw every project as its own. `fallback` only outside the app (tests).
 */
export async function irgatWorkspaceCwd(
  irgatId: string,
  fallback: string,
): Promise<string> {
  try {
    return (await irgatWorkspaceDir(irgatId)) || fallback;
  } catch (error) {
    // Running in the fallback (normally $HOME) undoes the isolation: say so.
    if (!warnedWorkspace.has(irgatId)) {
      warnedWorkspace.add(irgatId);
      console.warn(
        `Irgat ${irgatId}: its own workspace folder is unavailable, using ${fallback}`,
        error,
      );
    }
    return fallback;
  }
}

const warnedWorkspace = new Set<string>();

/**
 * Where an Irgat chat that still starts in the home folder (made before
 * Irgats had their own) moves to; undefined when it needs no move.
 */
export async function migratedIrgatCwd(
  irgatId: string,
  cwd: string,
  home: string,
): Promise<string | undefined> {
  if (!home || !sameProjectPath(cwd, home)) return undefined;
  const moved = await irgatWorkspaceCwd(irgatId, cwd);
  return sameProjectPath(moved, cwd) ? undefined : moved;
}

/**
 * The chat as it is after moving to `cwd`, with `note` said once. Its provider
 * conversation stays behind: Claude resumes only in the folder it began in, so
 * keeping the id would fail with "No conversation found" on every turn.
 */
export function movedIrgatSession(
  session: Session,
  cwd: string,
  note: Session["blocks"][number],
): Session {
  return {
    ...session,
    cwd,
    providerSessionId: undefined,
    blocks: [...session.blocks, note],
  };
}

/**
 * Load the Irgat's conversation without opening or replacing a workspace tab.
 * A new one starts with Auto permissions in the Irgat's own workspace
 * folder: no single project is its own.
 */
export function ensureIrgatSession(
  irgatId: string,
  host: {
    home(): Promise<string>;
    load(id: string): Promise<Session | null | undefined>;
    create(cwd: string): Session;
    add(session: Session): void;
  },
): Promise<Session | undefined> {
  const pending = openingIrgats.get(irgatId);
  if (pending) return pending;
  const opening = loadIrgatSession(irgatId, host).finally(() => {
    if (openingIrgats.get(irgatId) === opening) openingIrgats.delete(irgatId);
  });
  openingIrgats.set(irgatId, opening);
  return opening;
}

async function loadIrgatSession(
  irgatId: string,
  host: Parameters<typeof ensureIrgatSession>[1],
): Promise<Session | undefined> {
  const irgat = findIrgat(irgatId);
  if (!irgat) return undefined;
  if (irgat.sessionId) {
    const existing = await host.load(irgat.sessionId);
    if (existing) return existing;
  }
  const cwd = await irgatWorkspaceCwd(irgatId, await host.home());
  // Removed while its folder was looked up.
  const latest = findIrgat(irgatId);
  if (!latest) return undefined;
  const created: Session = { ...host.create(cwd), runtimeMode: "auto" };
  const session = latest.defaultChoice
    ? sessionWithChoice(created, resolveIrgatChoice(latest, created))
    : created;
  saveIrgatSessionId(irgatId, session.id);
  host.add(session);
  return session;
}

/** A new session with this provider, model, effort, access and account. */
function sessionWithChoice(
  base: Pick<Session, "cwd">,
  choice: ReturnType<typeof resolveIrgatChoice>,
): Session {
  return {
    ...newSession(
      choice.harness,
      base.cwd,
      choice.model,
      choice.runtimeMode,
      choice.modelSettings,
    ),
    ...(choice.providerAccountId
      ? { providerAccountId: choice.providerAccountId }
      : {}),
  };
}

/**
 * A fresh conversation inherits configuration, never another chat’s history.
 * It starts with the Irgat's default model, unless `keepParentModel` (an
 * account switch must stay on the parent's provider).
 */
export function createIrgatChildSession(
  irgatId: string,
  parent: Session,
  titleOf: (sessionId: string) => string | undefined = () => undefined,
  options: { title?: string; keepParentModel?: boolean } = {},
): Session {
  const irgat = findIrgat(irgatId);
  if (!irgat || irgatForSession(parent.id)?.id !== irgatId)
    throw new Error("Irgat is no longer available");
  // A deleted chat frees its number, so skip names still in use, archived
  // ones included.
  const children = [
    ...(irgat.childSessionIds ?? []),
    ...(irgat.archivedChildSessionIds ?? []),
  ];
  const taken = new Set(children.map(titleOf));
  let number = children.length + 1;
  while (taken.has(`Chat ${number}`)) number += 1;
  const child = {
    ...sessionWithChoice(
      parent,
      resolveIrgatChoice(options.keepParentModel ? undefined : irgat, parent),
    ),
    title: options.title?.trim() || `Chat ${number}`,
  };
  updateIrgat(irgatId, (current) => ({
    ...current,
    childSessionIds: [...(current.childSessionIds ?? []), child.id],
    chatsCollapsed: false,
  }));
  return child;
}

/** Drops a child chat from both of the Irgat's lists. */
function dropChild(sessionId: string) {
  return ({ archivedChildSessionIds, ...irgat }: Irgat): Irgat => {
    const archived = archivedChildSessionIds?.filter((id) => id !== sessionId);
    return {
      ...irgat,
      childSessionIds: irgat.childSessionIds?.filter((id) => id !== sessionId),
      ...(archived?.length ? { archivedChildSessionIds: archived } : {}),
    };
  };
}

/** Remove only this child after storage succeeds; shared Irgat files stay. */
export async function deleteIrgatChildSession(
  irgatId: string,
  sessionId: string,
  remove: () => Promise<boolean>,
): Promise<boolean> {
  const irgat = findIrgat(irgatId);
  if (
    !irgat?.childSessionIds?.includes(sessionId) &&
    !irgat?.archivedChildSessionIds?.includes(sessionId)
  )
    return false;
  if (!(await remove())) return false;
  syncIrgatChildRemoval(sessionId, "delete");
  return true;
}

/**
 * Keeps the roster in step when a child chat is archived or deleted from
 * anywhere (a tab, Fleet, history, the CLI). The main chat is left alone:
 * it is reset or goes with its Irgat.
 */
export function syncIrgatChildRemoval(
  sessionId: string,
  mode: "archive" | "delete",
): void {
  const irgat = irgatForSession(sessionId);
  if (!irgat || irgat.sessionId === sessionId) return;
  if (mode === "archive") {
    archiveIrgatChildSession(irgat.id, sessionId);
    return;
  }
  updateIrgat(irgat.id, dropChild(sessionId));
  forgetAgentContext(sessionId);
  forgetIrgatRotation(sessionId);
  forgetIrgatStoredSession(sessionId);
  void removeIrgatSessionScope(sessionId).catch(() => undefined);
  void removeSessionMailAccess(sessionId).catch(() => undefined);
}

/**
 * Brings an archived child chat back onto the rail when something lands in
 * it that the user should see (a report, approval or completion turn).
 * Returns whether it was archived.
 */
export function revealArchivedIrgatChildSession(sessionId: string): boolean {
  const irgat = irgatForSession(sessionId);
  if (!irgat || !irgat.archivedChildSessionIds?.includes(sessionId))
    return false;
  unarchiveIrgatChildSession(irgat.id, sessionId);
  void setSessionArchived(sessionId, false).catch(() => undefined);
  return true;
}

/** Reset only the Irgat's chat, keeping its identity, habits and memory. */
export async function resetIrgatSession(
  current: Session,
  host: {
    stop(id: string): Promise<Session | undefined>;
    remove(session: Session): Promise<void>;
    replace(session: Session): void;
  },
): Promise<Session> {
  const irgatId = irgatForSession(current.id)?.id;
  const stopped = (await host.stop(current.id)) ?? current;
  // A reset also moves a chat still in the home folder to the Irgat's own.
  const cwd = irgatId
    ? await irgatWorkspaceCwd(irgatId, stopped.cwd)
    : stopped.cwd;
  const fresh = newSession(
    stopped.harness,
    cwd,
    stopped.model,
    stopped.runtimeMode,
    stopped.modelSettings,
  );
  // A failed deletion must leave the original conversation selected.
  await host.remove(stopped);
  forgetAgentContext(current.id);
  forgetIrgatRotation(current.id);
  forgetIrgatStoredSession(current.id);
  void removeIrgatSessionScope(current.id).catch(() => undefined);
  void removeSessionMailAccess(current.id).catch(() => undefined);
  if (irgatId)
    updateIrgat(irgatId, (irgat) =>
      irgat.sessionId === current.id
        ? { ...irgat, sessionId: fresh.id }
        : {
            ...irgat,
            childSessionIds: irgat.childSessionIds?.map((id) =>
              id === current.id ? fresh.id : id,
            ),
            // A chat reset after it was opened from the archive stays there.
            ...(irgat.archivedChildSessionIds
              ? {
                  archivedChildSessionIds: irgat.archivedChildSessionIds.map(
                    (id) => (id === current.id ? fresh.id : id),
                  ),
                }
              : {}),
          },
    );
  host.replace(fresh);
  return fresh;
}

/** Migrate the earlier agent tabs into a separate view, keeping ordinary panes. */
export function detachIrgatTabs(
  tabs: WorkspaceTab[],
  sessions: Session[],
  activeTabId: string,
  fallbackCwd: string,
  createSession: (cwd: string) => Session,
) {
  let changed = false;
  const removedProjects = new Set<string>();
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  const agentViewId =
    activeTab && isIrgatSession(activeTab.focusedId)
      ? activeTab.focusedId
      : undefined;
  const regularTabs: WorkspaceTab[] = [];
  for (const tab of tabs) {
    const agentIds = leafIds(tab.layout).filter(isIrgatSession);
    if (agentIds.length === 0) {
      regularTabs.push(tab);
      continue;
    }
    changed = true;
    const cwd = workspaceTabCwd(tab, sessions) ?? fallbackCwd;
    let remaining: WorkspaceTab | null = tab;
    for (const id of agentIds) {
      if (remaining) remaining = closeLeaf(remaining, id);
    }
    if (remaining) regularTabs.push(remaining);
    else removedProjects.add(cwd);
  }
  if (!changed) return undefined;

  const addedSessions: Session[] = [];
  for (const cwd of removedProjects) {
    if (
      regularTabs.some((tab) => {
        const project = workspaceTabCwd(tab, sessions);
        return project && sameProjectPath(project, cwd);
      })
    )
      continue;
    const session = createSession(cwd);
    addedSessions.push(session);
    regularTabs.push(newTab(session.id));
  }
  const activeCwd = activeTab
    ? (workspaceTabCwd(activeTab, sessions) ?? fallbackCwd)
    : fallbackCwd;
  const allSessions = [...sessions, ...addedSessions];
  const nextActive =
    regularTabs.find((tab) => tab.id === activeTabId) ??
    regularTabs.find((tab) => {
      const cwd = workspaceTabCwd(tab, allSessions);
      return cwd && sameProjectPath(cwd, activeCwd);
    }) ??
    regularTabs[0];
  return {
    tabs: regularTabs,
    addedSessions,
    activeTabId: nextActive.id,
    agentViewId,
  };
}
