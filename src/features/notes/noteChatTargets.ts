import {
  sessionDisplayTitle,
  type HarnessId,
  type Session,
} from "../sessions/model/session";
import { leafIds, type WorkspaceTab } from "../workspace/model/layout";
import { looksLikeProject } from "../projects/model/recents";
import { projectName } from "../../shared/lib/paths";
import type { NoteComposerCard } from "./notes";

/** An Irgat a note can be handed to, whether or not its chat is open. */
export type NoteIrgatTarget = {
  id: string;
  name?: string;
  /** Its conversation, absent until it is first opened. */
  sessionId?: string;
  /** The folder the menu files it under. */
  cwd?: string;
};

/** A chat or Irgat a saved note can be added to. */
export type NoteChatTarget = {
  kind: "chat" | "irgat";
  /** The open chat's session, when there is one. */
  sessionId?: string;
  /** The Irgat this target hands the note to. */
  irgatId?: string;
  title: string;
  harness?: HarnessId;
  model?: string;
  /** Project folder name, or null for a chat outside any project. */
  project: string | null;
  /** The chat that was in front before Notes opened. */
  current: boolean;
};

/** What a menu item's `data-note-chat-target` says for this target. */
export function noteChatTargetKey(target: NoteChatTarget): string {
  if (target.irgatId) return `irgat:${target.irgatId}`;
  return target.sessionId ?? "";
}

type TargetSession = Pick<
  Session,
  | "id"
  | "title"
  | "harness"
  | "model"
  | "cwd"
  | "inboxAsk"
  | "orchestrationLeadId"
>;

/**
 * Every chat open right now, the one in front first: the Irgat in full view
 * if there is one, otherwise the active tab's focused pane, then that tab's
 * other panes, then the other tabs in strip order. The user's Irgats follow,
 * so a note can go to any of them without opening their chat first.
 *
 * Inbox asks and orchestration workers are left out; neither takes a draft.
 */
export function openNoteChatTargets({
  sessions,
  tabs,
  activeTabId,
  irgat,
  irgats = [],
}: {
  sessions: readonly TargetSession[];
  tabs: readonly Pick<WorkspaceTab, "id" | "layout" | "focusedId">[];
  activeTabId: string;
  /** The Irgat in full view, with the name its chat goes by. */
  irgat?: { sessionId: string; name?: string };
  /** Every Irgat the user has; those without an open chat are listed too. */
  irgats?: readonly NoteIrgatTarget[];
}): NoteChatTarget[] {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const irgatOfSession = new Map<string, NoteIrgatTarget>();
  for (const item of irgats) {
    if (item.sessionId) irgatOfSession.set(item.sessionId, item);
  }
  const targets: NoteChatTarget[] = [];
  const seen = new Set<string>();
  const seenIrgats = new Set<string>();
  const projectOf = (cwd?: string) =>
    looksLikeProject(cwd ?? "") ? projectName(cwd ?? "") : null;
  const add = (id: string, asIrgat?: { name?: string }) => {
    if (seen.has(id)) return;
    const session = byId.get(id);
    if (!session || session.inboxAsk || session.orchestrationLeadId) return;
    seen.add(id);
    const owner = irgatOfSession.get(id);
    targets.push({
      kind: owner || asIrgat ? "irgat" : "chat",
      sessionId: id,
      ...(owner ? { irgatId: owner.id } : {}),
      title:
        owner?.name?.trim() ||
        asIrgat?.name?.trim() ||
        sessionDisplayTitle(session.title, session.harness),
      harness: session.harness,
      model: session.model,
      project: projectOf(session.cwd),
      current: targets.length === 0,
    });
    if (owner) seenIrgats.add(owner.id);
  };
  if (irgat) add(irgat.sessionId, irgat);
  const active = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0];
  const ordered = active
    ? [active, ...tabs.filter((tab) => tab !== active)]
    : [...tabs];
  for (const tab of ordered) {
    add(tab.focusedId);
    for (const id of leafIds(tab.layout)) add(id);
  }
  for (const item of irgats) {
    if (seenIrgats.has(item.id)) continue;
    if (item.sessionId && seen.has(item.sessionId)) continue;
    seenIrgats.add(item.id);
    targets.push({
      kind: "irgat",
      irgatId: item.id,
      ...(item.sessionId ? { sessionId: item.sessionId } : {}),
      title: item.name?.trim() || "Irgat",
      project: projectOf(item.cwd),
      current: false,
    });
  }
  return targets;
}

/**
 * How a note lands in an open chat without touching what is already typed
 * there: as the composer's note card when that slot is free (or already
 * holds this note), otherwise as a "Note: …" block appended to the draft.
 * An Irgat's chat box has no card slot, so it always takes the block.
 */
export function noteChatPlacement(
  session: { noteCard?: Pick<NoteComposerCard, "id"> },
  card: Pick<NoteComposerCard, "id">,
  irgat: boolean,
): "card" | "text" {
  if (irgat) return "text";
  return !session.noteCard || session.noteCard.id === card.id ? "card" : "text";
}
