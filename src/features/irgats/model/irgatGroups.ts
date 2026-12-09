import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { ArtifactCard } from "../../artifacts/artifacts";
import { persistableAttachment } from "../../sessions/model/attachments";
import type { Attachment, HarnessId } from "../../sessions/model/session";
import {
  backupKey,
  readStoredJson,
  writeStoredJson,
} from "../../../shared/lib/safeStorage";
import {
  keyedSnapshotView,
  snapshotView,
} from "../../../shared/lib/snapshotView";
import { findIrgat, irgatLook, listIrgats, type Irgat } from "./irgat";
import type { IrgatCard } from "./irgatCards";

/**
 * A group room: several Irgats and the user in one conversation. Each member
 * keeps its own soul, memory and model; the room only holds who is in it and
 * what was said, labeled by speaker.
 */
export type IrgatGroup = {
  id: string;
  /** Replaces the name made from its members. */
  name?: string;
  /** Member Irgats, in the order they reply. */
  memberIds: string[];
  /**
   * Who answers a message that mentions nobody: every member in order, or
   * only the ones picked above the composer.
   */
  mode: IrgatGroupMode;
  /** A reply that mentions another member hands it a follow-up turn. */
  autoHandoff: boolean;
  createdAt: number;
};

/**
 * Who replies to a message nobody @mentioned: every member in order
 * ("round"), only those picked above the composer ("pick"), or the members
 * whose abilities fit it, everyone when it is for all or fits nobody
 * ("auto"). In "round" and in an "auto" round for everyone, a member with
 * nothing to add may pass.
 */
export type IrgatGroupMode = "round" | "pick" | "auto";

/** One line of the room's transcript. */
export type IrgatGroupMessage = {
  id: string;
  role: "user" | "irgat" | "notice";
  text: string;
  at: number;
  /** The Irgat that spoke, for "irgat" messages and a failed turn's notice. */
  irgatId?: string;
  /** Its name when it spoke, so the line still reads after a rename or removal. */
  name?: string;
  mascot?: string;
  color?: string;
  harness?: HarnessId;
  model?: string;
  /** A reply that was only an emoji on the message it answers. */
  reaction?: string;
  attachments?: Attachment[];
  /** What prompted this turn when it was not the user's message. */
  trigger?: IrgatGroupTrigger;
  /** The members this message hands the floor to with an @mention. */
  handoffs?: string[];
  /** The turn did not finish; a notice says why. */
  error?: string;
  /** The member chose to stay quiet; why, in a line. Shown small, never read as a reply. */
  passed?: string;
  /** On the user's message in a best-fit room: why these members answer. */
  route?: string;
  /** On a member's line: the user message whose round it answers. */
  round?: string;
  /** Documents and visuals the member saved in this turn. */
  artifactCards?: ArtifactCard[];
  /** Cards the member put under its reply (a rule to approve, a link…). */
  irgatCards?: IrgatCard[];
  /** The steps the member took, in a line: "3 steps: Read a file, …". */
  activity?: string;
};

export type IrgatGroupTrigger = {
  kind: "handoff" | "review";
  /** The message the turn answers. */
  messageId: string;
};

const ROOMS_KEY = "irgat:irgat-groups";
const TRANSCRIPT_PREFIX = "irgat:irgat-group-chat:";
const GROUPS_CHANGED = "irgat:irgat-groups-changed";
/** The oldest lines go first once a room holds this many. */
export const GROUP_TRANSCRIPT_LIMIT = 500;
/** Only this much of one message is kept. */
const MESSAGE_MAX_CHARS = 40_000;
/** The view key of a group room, which shares the slot an open Irgat uses. */
const VIEW_PREFIX = "irgat-group:";

function readJson(key: string): unknown {
  return readStoredJson(key);
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function changed(): void {
  window.dispatchEvent(new CustomEvent(GROUPS_CHANGED));
}

function uniqueIds(ids: readonly string[]): string[] {
  return [...new Set(ids.filter((id) => typeof id === "string" && !!id))];
}

function parseGroup(value: unknown): IrgatGroup | undefined {
  const entry = record(value);
  if (typeof entry.id !== "string" || !/^[A-Za-z0-9-]+$/.test(entry.id))
    return undefined;
  const name = typeof entry.name === "string" ? entry.name.trim() : "";
  return {
    id: entry.id,
    ...(name ? { name } : {}),
    memberIds: Array.isArray(entry.memberIds)
      ? uniqueIds(entry.memberIds as string[])
      : [],
    mode: entry.mode === "pick" || entry.mode === "auto" ? entry.mode : "round",
    autoHandoff: entry.autoHandoff !== false,
    createdAt: typeof entry.createdAt === "number" ? entry.createdAt : 0,
  };
}

function parseGroups(value: unknown): IrgatGroup[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => parseGroup(entry) ?? []);
}

function parseMessages(value: unknown): IrgatGroupMessage[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => parseMessage(entry) ?? []);
}

/**
 * In the app, rooms and transcripts live on disk (app data /irgat-groups),
 * held here in memory so reads stay synchronous; every change is written
 * through in order. A browser preview or a test keeps them in localStorage.
 */
type Transcript = {
  messages: IrgatGroupMessage[];
  loaded: boolean;
  /** Changed before the saved copy arrived: merged with it, then written. */
  dirty: boolean;
  version: number;
  loading?: Promise<void>;
};

type Disk = {
  ready: boolean;
  groups: IrgatGroup[];
  version: number;
  transcripts: Map<string, Transcript>;
  /** Changes made before the saved rooms were read, applied once they are. */
  waiting: (() => void)[];
  hydrating: Promise<void>;
  /** Writes in flight: their own change events are not read back. */
  pending: number;
};

let disk: Disk | undefined;
let writes: Promise<unknown> = Promise.resolve();

function onDisk(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function store(): Disk | undefined {
  if (!onDisk()) return undefined;
  if (!disk) {
    const created: Disk = {
      ready: false,
      groups: [],
      version: 0,
      transcripts: new Map(),
      waiting: [],
      hydrating: Promise.resolve(),
      pending: 0,
    };
    disk = created;
    created.hydrating = hydrate(created);
  }
  return disk;
}

function write(target: Disk, command: string, args: Record<string, unknown>): void {
  target.pending++;
  writes = writes
    .then(() => invoke(command, args))
    .catch(() => undefined)
    .finally(() => {
      target.pending--;
    });
}

/**
 * Writes a room's transcript as it is when its turn in the queue comes. When
 * disk refuses it as too large, the oldest half goes rather than the newest
 * line, as in localStorage. Any other failure changes nothing.
 */
function writeTranscript(
  target: Disk,
  groupId: string,
  transcript: Transcript,
): void {
  target.pending++;
  writes = writes
    .then(async () => {
      for (;;) {
        try {
          await invoke("irgat_group_transcript_save", {
            groupId,
            messages: transcript.messages,
          });
          return;
        } catch (error) {
          // Only Rust's size refusal costs history; any other failure keeps
          // the room as it is, and the last good copy stays on disk.
          if (
            transcript.messages.length <= 1 ||
            !/too large to save/i.test(String(error))
          )
            throw error;
          transcript.messages = transcript.messages.slice(
            Math.floor(transcript.messages.length / 2),
          );
          transcript.version++;
          changed();
        }
      }
    })
    .catch(() => undefined)
    .finally(() => {
      target.pending--;
    });
}

/**
 * Moves rooms kept by an older version from localStorage to disk, once. The
 * list is written last and the browser copies go only after, so a failed
 * move is tried again on the next launch and nothing is lost.
 */
async function migrate(target: Disk): Promise<void> {
  const groups = parseGroups(readJson(ROOMS_KEY));
  for (const group of groups) {
    const messages = parseMessages(readJson(TRANSCRIPT_PREFIX + group.id));
    if (messages.length)
      await invoke("irgat_group_transcript_save", {
        groupId: group.id,
        messages,
      });
  }
  await invoke("irgat_groups_save", { groups });
  target.groups = groups;
  try {
    for (const group of groups)
      localStorage.removeItem(TRANSCRIPT_PREFIX + group.id);
    localStorage.removeItem(ROOMS_KEY);
    localStorage.removeItem(backupKey(ROOMS_KEY));
  } catch {
    // The copies stay behind, unread.
  }
}

async function hydrate(target: Disk): Promise<void> {
  try {
    const saved = await invoke<unknown>("irgat_groups_load");
    if (saved == null) await migrate(target);
    else target.groups = parseGroups(saved);
  } catch {
    target.groups = parseGroups(readJson(ROOMS_KEY));
  }
  target.ready = true;
  target.version++;
  for (const change of target.waiting.splice(0)) change();
  changed();
  // Another window changed a room: read it again, unless this one is writing.
  void listen<{ kind?: string; groupId?: string }>(
    "irgat-groups:changed",
    ({ payload }) => {
      if (target.pending > 0) return;
      if (payload?.kind === "groups") {
        void invoke<unknown>("irgat_groups_load")
          .then((groups) => {
            if (groups == null || target.pending > 0) return;
            target.groups = parseGroups(groups);
            target.version++;
            changed();
          })
          .catch(() => undefined);
        return;
      }
      const id = payload?.groupId;
      const transcript = id ? target.transcripts.get(id) : undefined;
      if (!id || !transcript) return;
      if (payload?.kind === "deleted") {
        target.transcripts.delete(id);
        changed();
        return;
      }
      if (transcript.loaded && !transcript.loading)
        transcript.loading = loadTranscript(target, id, transcript, true);
    },
  ).catch(() => undefined);
}

async function loadTranscript(
  target: Disk,
  groupId: string,
  transcript: Transcript,
  reload = false,
): Promise<void> {
  try {
    const saved = await invoke<unknown>("irgat_group_transcript_load", {
      groupId,
    });
    // A room the move above has not reached yet still reads its old copy.
    const messages =
      saved == null
        ? parseMessages(readJson(TRANSCRIPT_PREFIX + groupId))
        : parseMessages(saved);
    if (reload && target.pending > 0) return;
    if (transcript.dirty) {
      const mine = new Set(transcript.messages.map((message) => message.id));
      transcript.messages = [
        ...messages.filter((message) => !mine.has(message.id)),
        ...transcript.messages,
      ].slice(-GROUP_TRANSCRIPT_LIMIT);
      transcript.dirty = false;
      writeTranscript(target, groupId, transcript);
    } else transcript.messages = messages;
  } catch {
    // Unreadable: the room starts empty rather than blocking.
  } finally {
    transcript.loaded = true;
    transcript.loading = undefined;
    transcript.version++;
    changed();
  }
}

function transcriptOf(target: Disk, groupId: string): Transcript {
  let transcript = target.transcripts.get(groupId);
  if (!transcript) {
    transcript = { messages: [], loaded: false, dirty: false, version: 0 };
    target.transcripts.set(groupId, transcript);
  }
  if (!transcript.loaded && !transcript.loading)
    transcript.loading = loadTranscript(target, groupId, transcript);
  return transcript;
}

/**
 * Resolves once the rooms, and one room's transcript when named, are read
 * from disk; at once outside the app.
 */
export async function ensureIrgatGroupsLoaded(groupId?: string): Promise<void> {
  const target = store();
  if (!target) return;
  await target.hydrating;
  if (groupId) await transcriptOf(target, groupId).loading;
}

/** Every group room, oldest first. */
export function listIrgatGroups(): IrgatGroup[] {
  const target = store();
  if (target) return target.groups.map((group) => ({ ...group }));
  return parseGroups(readJson(ROOMS_KEY));
}

/** Changes the list of rooms; before the saved list is read, once it is. */
function changeGroups(change: (groups: IrgatGroup[]) => IrgatGroup[]): void {
  const target = store();
  if (!target) {
    try {
      writeStoredJson(ROOMS_KEY, change(listIrgatGroups()), { backup: true });
    } catch {
      return;
    }
    changed();
    return;
  }
  const apply = () => {
    target.groups = change(target.groups.map((group) => ({ ...group })));
    target.version++;
    write(target, "irgat_groups_save", { groups: target.groups });
    changed();
  };
  if (target.ready) apply();
  else target.waiting.push(apply);
}

export function findIrgatGroup(id: string): IrgatGroup | undefined {
  return listIrgatGroups().find((group) => group.id === id);
}

/** A room needs two members to be a group. */
export const MIN_GROUP_MEMBERS = 2;

export function createIrgatGroup(
  memberIds: readonly string[],
  name?: string,
  now = Date.now(),
): IrgatGroup {
  const members = uniqueIds(memberIds);
  if (members.length < MIN_GROUP_MEMBERS)
    throw new Error("Pick at least two Irgats for a group chat.");
  const trimmed = name?.trim().slice(0, 60);
  const group: IrgatGroup = {
    id: newId(),
    ...(trimmed ? { name: trimmed } : {}),
    memberIds: members,
    mode: "auto",
    autoHandoff: true,
    createdAt: now,
  };
  changeGroups((groups) => [...groups, group]);
  return group;
}

export function updateIrgatGroup(
  id: string,
  change: (group: IrgatGroup) => IrgatGroup,
): IrgatGroup | undefined {
  let updated: IrgatGroup | undefined;
  changeGroups((groups) => {
    const index = groups.findIndex((group) => group.id === id);
    if (index < 0) return groups;
    const next = change(groups[index]);
    const name = next.name?.trim().slice(0, 60);
    if (name) next.name = name;
    else delete next.name;
    next.memberIds = uniqueIds(next.memberIds);
    updated = next;
    return groups.map((group, at) => (at === index ? next : group));
  });
  return updated;
}

export function renameIrgatGroup(id: string, name: string): void {
  updateIrgatGroup(id, (group) => ({ ...group, name }));
}

export function addIrgatGroupMember(id: string, irgatId: string): void {
  updateIrgatGroup(id, (group) => ({
    ...group,
    memberIds: [...group.memberIds, irgatId],
  }));
}

export function removeIrgatGroupMember(id: string, irgatId: string): void {
  updateIrgatGroup(id, (group) => ({
    ...group,
    memberIds: group.memberIds.filter((member) => member !== irgatId),
  }));
}

/** Forgets the room and what was said in it. The members are untouched. */
export function removeIrgatGroup(id: string): void {
  const target = store();
  if (target) {
    target.transcripts.delete(id);
    write(target, "irgat_group_delete", { groupId: id });
  }
  try {
    localStorage.removeItem(TRANSCRIPT_PREFIX + id);
  } catch {
    // The transcript is orphaned, never shown again.
  }
  changeGroups((groups) => groups.filter((group) => group.id !== id));
}

/**
 * Drops members that are no longer Irgats from every room, so a deleted
 * Irgat does not linger in a room's member list.
 */
export function pruneIrgatGroupMembers(
  irgatIds: readonly string[] = listIrgats().map((irgat) => irgat.id),
): void {
  const alive = new Set(irgatIds);
  if (
    listIrgatGroups().every((group) =>
      group.memberIds.every((id) => alive.has(id)),
    )
  )
    return;
  changeGroups((groups) =>
    groups.map((group) =>
      group.memberIds.every((id) => alive.has(id))
        ? group
        : { ...group, memberIds: group.memberIds.filter((id) => alive.has(id)) },
    ),
  );
}

/** The members that are still Irgats, in reply order. */
export function groupMembers(
  group: Pick<IrgatGroup, "memberIds">,
  roster: readonly Irgat[] = listIrgats(),
): Irgat[] {
  const byId = new Map(roster.map((irgat) => [irgat.id, irgat]));
  return group.memberIds.flatMap((id) => byId.get(id) ?? []);
}

/** "Architect + Security + Frontend", or the first three and how many more. */
export function autoGroupName(names: readonly string[]): string {
  if (!names.length) return "Group chat";
  if (names.length <= 3) return names.join(" + ");
  return `${names.slice(0, 3).join(" + ")} +${names.length - 3}`;
}

/** The room's name: the user's, or its members'. */
export function irgatGroupName(
  group: Pick<IrgatGroup, "name" | "memberIds">,
  roster: readonly Irgat[] = listIrgats(),
): string {
  return (
    group.name?.trim() ||
    autoGroupName(groupMembers(group, roster).map((irgat) => irgatLook(irgat).name))
  );
}

function parseMessage(value: unknown): IrgatGroupMessage | undefined {
  const entry = record(value);
  if (typeof entry.id !== "string" || typeof entry.text !== "string")
    return undefined;
  if (entry.role !== "user" && entry.role !== "irgat" && entry.role !== "notice")
    return undefined;
  return entry as unknown as IrgatGroupMessage;
}

/** What was said in the room, oldest first. */
export function loadIrgatGroupMessages(groupId: string): IrgatGroupMessage[] {
  const target = store();
  if (target) return [...transcriptOf(target, groupId).messages];
  return parseMessages(readJson(TRANSCRIPT_PREFIX + groupId));
}

function storable(message: IrgatGroupMessage): IrgatGroupMessage {
  return {
    ...message,
    text:
      message.text.length > MESSAGE_MAX_CHARS
        ? `${message.text.slice(0, MESSAGE_MAX_CHARS - 1)}…`
        : message.text,
    ...(message.attachments?.length
      ? { attachments: message.attachments.map(persistableAttachment) }
      : { attachments: undefined }),
  };
}

function saveMessages(groupId: string, messages: IrgatGroupMessage[]): void {
  // A reply finishing after its room was deleted must not bring it back.
  if (!findIrgatGroup(groupId)) return;
  let kept = messages.slice(-GROUP_TRANSCRIPT_LIMIT);
  const target = store();
  if (target) {
    const transcript = transcriptOf(target, groupId);
    transcript.messages = kept;
    transcript.version++;
    if (transcript.loaded) writeTranscript(target, groupId, transcript);
    else transcript.dirty = true;
    changed();
    return;
  }
  for (;;) {
    try {
      writeStoredJson(TRANSCRIPT_PREFIX + groupId, kept);
      break;
    } catch {
      // Storage is full: let the oldest half go rather than lose the new line.
      if (kept.length <= 1) return;
      kept = kept.slice(Math.floor(kept.length / 2));
    }
  }
  changed();
}

export function appendIrgatGroupMessage(
  groupId: string,
  message: Omit<IrgatGroupMessage, "id" | "at"> &
    Partial<Pick<IrgatGroupMessage, "id" | "at">>,
): IrgatGroupMessage {
  const full = storable({
    ...message,
    id: message.id ?? newId(),
    at: message.at ?? Date.now(),
  } as IrgatGroupMessage);
  saveMessages(groupId, [...loadIrgatGroupMessages(groupId), full]);
  return full;
}

export function updateIrgatGroupMessage(
  groupId: string,
  messageId: string,
  change: (message: IrgatGroupMessage) => IrgatGroupMessage,
): void {
  const messages = loadIrgatGroupMessages(groupId);
  const index = messages.findIndex((message) => message.id === messageId);
  if (index < 0) return;
  messages[index] = storable(change(messages[index]));
  saveMessages(groupId, messages);
}

export function clearIrgatGroupMessages(groupId: string): void {
  saveMessages(groupId, []);
}

/** A member's look as a message records it. */
export function speakerFields(
  irgatId: string,
): Pick<IrgatGroupMessage, "irgatId" | "name" | "mascot" | "color"> {
  const irgat = findIrgat(irgatId);
  if (!irgat) return { irgatId };
  const look = irgatLook(irgat);
  return { irgatId, name: look.name, mascot: look.mascot, color: look.color };
}

export function subscribeIrgatGroups(onChange: () => void): () => void {
  window.addEventListener(GROUPS_CHANGED, onChange);
  return () => window.removeEventListener(GROUPS_CHANGED, onChange);
}

/** Snapshot for `useSyncExternalStore`; stable while the rooms are unchanged. */
export function irgatGroupsSnapshot(): string {
  const target = store();
  if (target) return `disk:${target.version}`;
  try {
    return localStorage.getItem(ROOMS_KEY) ?? "";
  } catch {
    return "";
  }
}

/** Snapshot of one room's transcript. */
export function irgatGroupTranscriptSnapshot(groupId: string): string {
  const target = store();
  if (target) return `disk:${transcriptOf(target, groupId).version}`;
  try {
    return localStorage.getItem(TRANSCRIPT_PREFIX + groupId) ?? "";
  } catch {
    return "";
  }
}

/** The rooms as of {@link irgatGroupsSnapshot}; never mutate them. */
export const irgatGroupsView: () => readonly IrgatGroup[] = snapshotView(
  irgatGroupsSnapshot,
  listIrgatGroups,
);

/** One room's messages as of its transcript snapshot; never mutate them. */
export const irgatGroupMessagesView: (
  groupId: string,
) => readonly IrgatGroupMessage[] = keyedSnapshotView(
  irgatGroupTranscriptSnapshot,
  loadIrgatGroupMessages,
);

export function irgatGroupViewKey(groupId: string): string {
  return VIEW_PREFIX + groupId;
}

/** The room a view key opens, when it is a group room's. */
export function irgatGroupOfView(
  viewId: string | null | undefined,
): string | undefined {
  return viewId?.startsWith(VIEW_PREFIX)
    ? viewId.slice(VIEW_PREFIX.length)
    : undefined;
}
