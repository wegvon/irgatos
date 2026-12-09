import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { fuzzyMatch } from "../../shared/lib/fuzzy";
import type { ProjectFile } from "../../platform/tauri/fs";
import type { RankedFile } from "../files/model/fileIndex";
import type { NoteImageAsset } from "./noteImages";
import { projectName } from "../../shared/lib/paths";
import { looksLikeProject } from "../projects/model/recents";

export const NOTE_MENTION_PREFIX = "note/";
export const NOTE_PATH_PREFIX = "note:";

export type Note = {
  id: string;
  slug: string;
  title: string;
  body: string;
  tags: string[];
  /** Kept at the top of the list however old the note is. */
  pinned?: boolean;
  sourceSessionId?: string;
  sourceCwd?: string;
  /** Slug generated for a note created without a title; replaced once from its first real title. */
  slugPending: boolean;
  createdAt: number;
  updatedAt: number;
};

export type NoteUpsertInput = {
  id: string;
  title: string;
  body: string;
  tags: string[];
  sourceSessionId?: string;
  /** Omit on update to keep the saved project directory. */
  sourceCwd?: string;
  /** Replace a pending slug from the title. Set once the title is done being typed; ignored unless the slug is pending. */
  finalizeSlug?: boolean;
  /** Pin the note. Omitting it leaves an existing note's pin alone. */
  pinned?: boolean;
  /** The `updatedAt` this editor loaded; a save against a newer note is refused as a conflict. */
  expectedUpdatedAt?: number;
  /** Detach the note from its project. */
  clearSourceCwd?: boolean;
};

export type NoteUpsert = NoteUpsertInput;

/** A note body appended to by an Irgat or another window. */
export type NoteAppendInput = {
  id: string;
  text: string;
  heading?: string;
  expectedUpdatedAt?: number;
};

export type NoteSearchInput = {
  query?: string;
  tag?: string;
  project?: string;
  limit?: number;
  offset?: number;
};

export type NoteSearchPage = {
  total: number;
  offset: number;
  notes: Note[];
};

/** Note chip shown in the composer and on the user turn in the thread. */
export type NoteCardMeta = {
  id: string;
  slug: string;
  title: string;
  sourceCwd?: string;
};

/** Composer chip: display fields plus the body injected into the harness prompt. */
export type NoteComposerCard = NoteCardMeta & {
  body: string;
};

export function noteCardMeta(card: NoteComposerCard): NoteCardMeta {
  return {
    id: card.id,
    slug: card.slug,
    title: card.title,
    ...(card.sourceCwd ? { sourceCwd: card.sourceCwd } : {}),
  };
}

export const ADD_NOTE_TO_CHAT_EVENT = "irgat:add-note-to-chat";
export const NOTES_CHANGED_EVENT = "irgat:notes-changed";

const MAX_TITLE = 200;
export const MAX_NOTE_TAGS = 20;
export const MAX_NOTE_TAG_LENGTH = 48;
const MAX_NOTE_PICKER = 8;
const NOTE_SLUG_RE = /(^|[\s([{"'“”‘’<*_~])@note\/([A-Za-z0-9_-]+)/g;
/** A note image the markdown points at, held in the app's data folder. */
const NOTE_ASSET_REF_RE = /(\]\(\s*)(\/note-assets\/[^\s)]+)(\s*\))/g;
const NOTES_TAURI_EVENT = "notes:changed";

let cache: Note[] | null = null;
let inflight: Promise<Note[]> | null = null;
/**
 * Bumped by every write. A list that started before a write must not put its
 * older rows back into the cache, and must not be joined by later callers.
 */
let revision = 0;

export function peekNotes(): Note[] | null {
  return cache;
}

export function invalidateNotes() {
  cache = null;
  inflight = null;
  revision += 1;
}

/** Cache out, listeners in: every window and surface reloads the note list. */
function notesChanged() {
  invalidateNotes();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(NOTES_CHANGED_EVENT));
  }
}

export async function loadNotes(refresh = false): Promise<Note[]> {
  if (!refresh && cache) return cache;
  if (!refresh && inflight) return inflight;

  const startedAt = revision;
  const promise = invoke<Note[]>("notes_list")
    .then((notes) => {
      // A save landed while this list was in flight, so its rows are stale.
      if (startedAt === revision) cache = notes;
      return notes;
    })
    .finally(() => {
      if (inflight === promise) inflight = null;
    });
  inflight = promise;
  return promise;
}

export async function getNote(id: string): Promise<Note | null> {
  const note = await invoke<Note | null>("notes_get", { id });
  return note;
}

export async function upsertNote(note: NoteUpsertInput): Promise<Note> {
  const saved = await invoke<Note>("notes_upsert", { note });
  notesChanged();
  return saved;
}

export async function deleteNote(id: string): Promise<void> {
  await invoke("notes_delete", { id });
  notesChanged();
}

export async function appendNote(input: NoteAppendInput): Promise<Note> {
  const saved = await invoke<Note>("notes_append", {
    id: input.id,
    text: input.text,
    ...(input.heading ? { heading: input.heading } : {}),
    ...(input.expectedUpdatedAt != null
      ? { expectedUpdatedAt: input.expectedUpdatedAt }
      : {}),
  });
  notesChanged();
  return saved;
}

export async function searchNotes(
  input: NoteSearchInput = {},
): Promise<NoteSearchPage> {
  return invoke<NoteSearchPage>("notes_search", {
    query: input.query ?? null,
    tag: input.tag ?? null,
    project: input.project ?? null,
    limit: input.limit ?? null,
    offset: input.offset ?? null,
  });
}

/** Saves a pasted clipboard image, which has no file on disk to copy from. */
export async function saveNoteImageBytes(
  noteId: string,
  bytes: Uint8Array,
  extension: string,
  alt?: string,
): Promise<NoteImageAsset> {
  return invoke<NoteImageAsset>("notes_save_image_bytes", {
    noteId,
    bytes: Array.from(bytes),
    extension,
    ...(alt ? { alt } : {}),
  });
}

/**
 * Every note write, from this window or another, from an Irgat or a habit run.
 * Tauri emits `notes:changed` for the Rust-side writes; the window event covers
 * this window's own, so a listener reacts to both but only once per source.
 */
export function subscribeNotesChanged(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener(NOTES_CHANGED_EVENT, onChange);
  let disposed = false;
  let unlisten: (() => void) | undefined;
  try {
    void listen(NOTES_TAURI_EVENT, () => onChange())
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch(() => undefined);
  } catch {
    // Outside Tauri there is no native event to listen to.
  }
  return () => {
    disposed = true;
    window.removeEventListener(NOTES_CHANGED_EVENT, onChange);
    unlisten?.();
  };
}

export async function createNote(input: {
  title?: string;
  body?: string;
  tags?: string[];
  sourceSessionId?: string;
  sourceCwd?: string;
}): Promise<Note> {
  const body = (input.body ?? "").replace(/\r\n?/g, "\n");
  return upsertNote({
    id: crypto.randomUUID(),
    title: (input.title ?? noteTitle(body)).slice(0, MAX_TITLE),
    body,
    tags: normalizeNoteTags(input.tags ?? []),
    ...(input.sourceSessionId
      ? { sourceSessionId: input.sourceSessionId }
      : {}),
    ...(input.sourceCwd ? { sourceCwd: input.sourceCwd } : {}),
  });
}

const savesInFlight = new Map<string, Promise<SavedNote>>();
const savedNoteIds = new Map<string, string>();

export type SavedNote = { note: Note; created: boolean };

/**
 * Save `body` as a note once. Saving the same text from the same session
 * again, whether while the first save is still running or later, returns
 * the note already holding it instead of filing a copy.
 */
export function saveNoteOnce(input: {
  title?: string;
  body: string;
  sourceSessionId?: string;
  sourceCwd?: string;
}): Promise<SavedNote> {
  const body = input.body.replace(/\r\n?/g, "\n");
  const key = `${input.sourceSessionId ?? ""}\u0000${body}`;
  const running = savesInFlight.get(key);
  if (running) return running;
  const save = (async (): Promise<SavedNote> => {
    const notes = await loadNotes();
    const existing = notes.find(
      (note) =>
        note.body === body &&
        (note.sourceSessionId ?? "") === (input.sourceSessionId ?? ""),
    );
    if (existing) return { note: existing, created: false };
    // A list fetched before the last save landed would not show it yet.
    const savedId = savedNoteIds.get(key);
    if (savedId) {
      const saved = await getNote(savedId).catch(() => null);
      if (saved && saved.body === body) return { note: saved, created: false };
    }
    const note = await createNote({ ...input, body });
    savedNoteIds.set(key, note.id);
    return { note, created: true };
  })().finally(() => {
    savesInFlight.delete(key);
  });
  savesInFlight.set(key, save);
  return save;
}

/** Canonical, case-insensitive tags for storage and filtering. */
export function normalizeNoteTags(tags: readonly string[]): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const input of tags) {
    const tag = input
      .trim()
      .replace(/^#+/, "")
      .replace(/\s+/g, "-")
      .toLowerCase()
      .slice(0, MAX_NOTE_TAG_LENGTH)
      .replace(/-+$/g, "");
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    normalized.push(tag);
    if (normalized.length === MAX_NOTE_TAGS) break;
  }
  return normalized;
}

export function isNoteMentionPath(path: string): boolean {
  return path.startsWith(NOTE_PATH_PREFIX);
}

export function noteMentionLabel(note: Note): string {
  return `${NOTE_MENTION_PREFIX}${note.slug}`;
}

export function notesAsProjectFiles(notes: Note[]): ProjectFile[] {
  return notes.map((note) => ({
    name: note.title,
    path: `${NOTE_PATH_PREFIX}${note.id}`,
    relative: noteMentionLabel(note),
  }));
}

export function rankNoteFiles(
  notes: Note[],
  query: string,
  limit = MAX_NOTE_PICKER,
): RankedFile[] {
  const needle = query.replace(/\/+$/, "").trim().toLowerCase();
  if (!needle) {
    return [...notes]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((note) => ({
        ...notesAsProjectFiles([note])[0]!,
        score: 0,
        positions: [],
      }));
  }

  const scored: { note: Note; score: number; positions: number[] }[] = [];
  for (const note of notes) {
    const titleHit = fuzzyMatch(needle, note.title);
    const slugHit = titleHit ? null : fuzzyMatch(needle, note.slug);
    const tagHit =
      titleHit || slugHit
        ? null
        : note.tags
            .map((tag) => fuzzyMatch(needle.replace(/^#/, ""), tag))
            .find(Boolean);
    const hit = titleHit ?? slugHit ?? tagHit;
    if (!hit) continue;
    scored.push({
      note,
      score: titleHit ? hit.score + 400 : tagHit ? hit.score + 200 : hit.score,
      positions: titleHit ? hit.positions : [],
    });
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.note.updatedAt - a.note.updatedAt;
  });
  return scored.slice(0, limit).map((row) => ({
    ...notesAsProjectFiles([row.note])[0]!,
    score: row.score,
    positions: row.positions,
  }));
}

/** First markdown heading, or the first non-empty prose line. */
export function noteTitle(text: string): string {
  const heading = text.match(/^\s{0,3}#{1,6}\s+(.+)$/m);
  if (heading) {
    const title = unwrapMarkdown(heading[1]).slice(0, MAX_TITLE);
    if (title) return title;
  }
  let inFence = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const trimmed = line.trim();
    if (!trimmed || trimmed === "---") continue;
    const title = unwrapMarkdown(trimmed).slice(0, MAX_TITLE);
    if (title) return title;
  }
  return "Untitled";
}

/** Folder name for a note saved from a session, or null when there is no project. */
export function noteSourceProject(cwd?: string): string | null {
  if (!cwd || !looksLikeProject(cwd)) return null;
  const name = projectName(cwd);
  return name || null;
}

export function notePreview(text: string, title: string): string {
  const parts: string[] = [];
  let inFence = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || /^\s{0,3}#{1,6}\s+/.test(line)) continue;
    const trimmed = line.trim();
    if (!trimmed || trimmed === "---") continue;
    const next = unwrapMarkdown(trimmed.replace(/^[-*+]\s+/, ""));
    if (!next || next === title) continue;
    parts.push(next);
    if (parts.join(" ").length >= 120) break;
  }
  const preview = parts.join(" ");
  if (!preview) return "";
  return preview.length > 120 ? `${preview.slice(0, 119)}…` : preview;
}

export function appendNoteReference(
  draft: string,
  title: string,
  body: string,
): string {
  const content = body.replace(/\r\n?/g, "\n").trim();
  if (!content) return draft;
  const heading = title.trim() || "Untitled";
  const block = `Note: ${heading}\n\n${content}`;
  const separator =
    draft.length === 0
      ? ""
      : draft.endsWith("\n\n")
        ? ""
        : draft.endsWith("\n")
          ? "\n"
          : "\n\n";
  return `${draft}${separator}${block}\n\n`;
}

export function noteSlugsInText(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  NOTE_SLUG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NOTE_SLUG_RE.exec(text))) {
    const slug = match[2];
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    found.push(slug);
  }
  return found;
}

export function injectNotePrompt(text: string, notes: Note[]): string {
  if (notes.length === 0) return text;
  const blocks = notes.map((note) => {
    const heading = note.title.trim() || "Untitled";
    return [`Referenced note "${heading}":`, "", note.body.trim()].join("\n");
  });
  return [text.trimEnd(), "", "---", ...blocks].join("\n");
}

export async function applyNotesToTurn(text: string): Promise<string> {
  const slugs = noteSlugsInText(text);
  if (slugs.length === 0) return text;
  const notes = await loadNotes();
  const picked: Note[] = [];
  const seen = new Set<string>();
  for (const slug of slugs) {
    const note = notes.find((item) => item.slug === slug);
    if (!note || seen.has(note.id)) continue;
    seen.add(note.id);
    picked.push(note);
  }
  if (picked.length === 0) return text;
  return injectNotePrompt(text, picked);
}

export function noteComposerCard(note: Note): NoteComposerCard {
  return {
    id: note.id,
    slug: note.slug,
    title: note.title,
    body: note.body,
    ...(note.sourceCwd ? { sourceCwd: note.sourceCwd } : {}),
  };
}

export type AddNoteToChatRequest = {
  card: NoteComposerCard;
  /** An open chat to add it to; a new chat when absent. */
  targetSessionId?: string;
  /** An Irgat to hand it to, opened or not. */
  targetIrgatId?: string;
};

export function requestAddNoteToChat(
  note: Note,
  target?: string | { sessionId?: string; irgatId?: string },
) {
  if (typeof window === "undefined") return;
  if (!note.body.replace(/\r\n?/g, "\n").trim()) return;
  const sessionId = typeof target === "string" ? target : target?.sessionId;
  const irgatId = typeof target === "string" ? undefined : target?.irgatId;
  window.dispatchEvent(
    new CustomEvent<AddNoteToChatRequest>(ADD_NOTE_TO_CHAT_EVENT, {
      detail: {
        card: noteComposerCard(note),
        ...(sessionId ? { targetSessionId: sessionId } : {}),
        ...(irgatId ? { targetIrgatId: irgatId } : {}),
      },
    }),
  );
}

/**
 * Replaces note image references with the real local file paths, so an Irgat
 * handed the note can open its screenshots instead of reading a URL that only
 * the app knows. Assets that no longer exist keep their reference.
 */
export async function resolveNotePromptAssets(text: string): Promise<string> {
  if (!text.includes("/note-assets/")) return text;
  const assets = new Set<string>();
  NOTE_ASSET_REF_RE.lastIndex = 0;
  for (const match of text.matchAll(NOTE_ASSET_REF_RE)) {
    const asset = match[2];
    if (asset) assets.add(asset);
  }
  if (assets.size === 0) return text;
  const paths = new Map<string, string>();
  await Promise.all(
    [...assets].map(async (asset) => {
      try {
        const path = await invoke<string>("notes_image_path", { asset });
        if (path) paths.set(asset, path);
      } catch {
        // The image was deleted with its note; the reference stays as it was.
      }
    }),
  );
  if (paths.size === 0) return text;
  return text.replace(NOTE_ASSET_REF_RE, (whole, open, asset, close) => {
    const path = paths.get(asset);
    return path ? `${open}${path}${close}` : whole;
  });
}

export function composeNoteMessage(
  card: NoteComposerCard | undefined,
  text: string,
): string {
  if (!card) return text.trim();
  const lead = text.trim() || "Use this note.";
  return injectNotePrompt(lead, [
    {
      id: card.id,
      slug: card.slug,
      title: card.title,
      body: card.body,
      tags: [],
      slugPending: false,
      createdAt: 0,
      updatedAt: 0,
    },
  ]);
}

function unwrapMarkdown(value: string): string {
  return value
    .replace(/!\[[^\]]*]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)]\([^)]*\)/g, "$1")
    .replace(/[*_`]+/g, "")
    .trim();
}
