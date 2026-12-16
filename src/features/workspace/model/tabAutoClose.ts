import { pendingDeploys } from "../../connections/model/deployRequest";
import { sessionActivityAt } from "../../sessions/data/sessionReferenceDirectory";
import { shouldPersistSession } from "../../sessions/data/sessionStore";
import { isRemoteProjectPath } from "../../projects/model/recents";
import {
  sessionDraftBlock,
  sessionNeedsInput,
  type Session,
} from "../../sessions/model/session";
import { leafIds, type WorkspaceTab } from "./layout";

const TAB_AUTO_CLOSE_KEY = "irgat.tabAutoClose";

const HOUR_MS = 60 * 60 * 1000;

/** How long a tab may sit idle before it closes on its own. */
export const TAB_AUTO_CLOSE_CHOICES = [
  { value: "off", label: "Off", idleMs: null },
  { value: "8h", label: "8 hours", idleMs: 8 * HOUR_MS },
  { value: "24h", label: "24 hours", idleMs: 24 * HOUR_MS },
  { value: "3d", label: "3 days", idleMs: 72 * HOUR_MS },
  { value: "7d", label: "7 days", idleMs: 168 * HOUR_MS },
] as const;
export type TabAutoClose = (typeof TAB_AUTO_CLOSE_CHOICES)[number]["value"];
export const TAB_AUTO_CLOSE_DEFAULT: TabAutoClose = "24h";

/** Past this many open tabs, the oldest closable ones close regardless of age. */
export const TAB_AUTO_CLOSE_CAP = 30;

export function loadTabAutoClose(): TabAutoClose {
  try {
    const raw = localStorage.getItem(TAB_AUTO_CLOSE_KEY);
    return (
      TAB_AUTO_CLOSE_CHOICES.find((choice) => choice.value === raw)?.value ??
      TAB_AUTO_CLOSE_DEFAULT
    );
  } catch {
    return TAB_AUTO_CLOSE_DEFAULT;
  }
}

export function saveTabAutoClose(value: TabAutoClose) {
  try {
    localStorage.setItem(TAB_AUTO_CLOSE_KEY, value);
  } catch {
    // private mode / quota
  }
}

/** Idle threshold for a setting; null when the feature is off. */
export function tabAutoCloseIdleMs(value: TabAutoClose): number | null {
  return (
    TAB_AUTO_CLOSE_CHOICES.find((choice) => choice.value === value)?.idleMs ??
    null
  );
}

/** Something in this session would be lost, interrupted or missed if its tab closed now. */
function sessionKeepsTab(session: Session): boolean {
  return (
    !!session.busy ||
    !!session.worktreePreparing ||
    sessionNeedsInput(session) ||
    (session.queuedMessages?.length ?? 0) > 0 ||
    session.queueStatus != null ||
    session.usageLimit != null ||
    sessionDraftBlock(session) != null ||
    // One-shot composer chips live only in memory.
    session.composerSeed != null ||
    session.inboxCard != null ||
    session.noteCard != null ||
    session.handoffCard != null ||
    session.linkedWorkItemUpdateCard != null ||
    pendingDeploys(session.deployRequests).length > 0 ||
    (session.backgroundTasks?.length ?? 0) > 0 ||
    // A chat with content that is not saved locally nor kept by a remote host
    // would not come back from the sidebar.
    (session.blocks.length > 0 &&
      !shouldPersistSession(session) &&
      !isRemoteProjectPath(session.cwd))
  );
}

/**
 * When a chat was last active. A remote chat restored from the workspace
 * snapshot has no transcript until its host answers, so its age is unknown:
 * it counts from the start of this run rather than as infinitely old.
 */
function sessionLastAt(
  session: Session,
  runStartedAt: number,
  now: number,
): number {
  if (isRemoteProjectPath(session.cwd) && session.blocks.length === 0) {
    return Math.max(runStartedAt, sessionActivityAt(session, now));
  }
  return sessionActivityAt(session, now);
}

export type TabAutoCloseInput = {
  tabs: readonly WorkspaceTab[];
  sessions: readonly Session[];
  activeTabId: string;
  /** Last time each tab was the active one during this app run. */
  visitedAt: ReadonlyMap<string, number>;
  /** When this app run started: the age floor for chats of unknown age. */
  runStartedAt: number;
  now: number;
  /** Null turns the whole feature off, cap included. */
  idleMs: number | null;
  cap?: number;
  /** Sessions kept for signals that live outside the session record. */
  protectedSessionIds: ReadonlySet<string>;
  /** Unsent composer text or attachments held outside the session record. */
  hasUnsentInput: (sessionId: string) => boolean;
};

/**
 * Tabs to close: idle past the threshold, then the oldest closable ones while
 * more than `cap` tabs are open. Oldest first. Never the active tab, a tab
 * with files or terminals, or one whose chats still need it.
 */
export function tabsToAutoClose({
  tabs,
  sessions,
  activeTabId,
  visitedAt,
  runStartedAt,
  now,
  idleMs,
  cap = TAB_AUTO_CLOSE_CAP,
  protectedSessionIds,
  hasUnsentInput,
}: TabAutoCloseInput): string[] {
  if (idleMs == null) return [];
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const candidates: { id: string; lastAt: number }[] = [];
  for (const tab of tabs) {
    if (tab.id === activeTabId) continue;
    const panes = [...tab.editorPanes, ...(tab.terminalPanes ?? [])];
    if (panes.some((pane) => pane.files.length > 0)) continue;
    const paneIds = new Set(panes.map((pane) => pane.id));
    let lastAt = visitedAt.get(tab.id) ?? 0;
    let keep = false;
    for (const id of leafIds(tab.layout)) {
      if (paneIds.has(id)) continue;
      const session = byId.get(id);
      // Unknown panes are still loading or not ours to judge.
      if (
        !session ||
        protectedSessionIds.has(id) ||
        hasUnsentInput(id) ||
        sessionKeepsTab(session)
      ) {
        keep = true;
        break;
      }
      lastAt = Math.max(lastAt, sessionLastAt(session, runStartedAt, now));
    }
    if (!keep) candidates.push({ id: tab.id, lastAt });
  }
  candidates.sort((a, b) => a.lastAt - b.lastAt);

  const closing: string[] = [];
  let open = tabs.length;
  for (const candidate of candidates) {
    if (now - candidate.lastAt > idleMs || open > cap) {
      closing.push(candidate.id);
      open -= 1;
    }
  }
  // Something has to stay on screen even when the active tab is not a tab.
  if (closing.length === tabs.length) closing.pop();
  return closing;
}
