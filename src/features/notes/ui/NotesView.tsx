import { viewOwnsKey } from "../../workspace/model/surfaceDock";
import {
  ArrowLeft,
  Check,
  CheckList,
  ChevronDown,
  Copy,
  File,
  ImageIcon,
  Kanban,
  LoaderCircle,
  Pin,
  Plus,
  Search,
  SourceCode,
  Trash2,
  X,
} from "../../../shared/ui/icons";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { ProjectLogoIcon } from "../../projects/ui/ProjectLogoIcon";
import { ProjectMascot } from "../../projects/ui/ProjectMascot";
import { SearchableProjectPicker } from "../../projects/ui/SearchableProjectPicker";
import { OverlayNav } from "../../../app/shell/TitleBar";
import { WindowControls } from "../../../app/shell/WindowControls";
import { useDragResize } from "../../../shared/hooks/useDragResize";
import { useLockOverscroll } from "../../../shared/hooks/useLockOverscroll";
import { useTabGroupLogos } from "../../projects/hooks/useTabGroupLogos";
import { formatRelativeTime } from "../../inbox/model/githubTasks";
import {
  createNote,
  deleteNote,
  getNote,
  loadNotes,
  MAX_NOTE_TAGS,
  normalizeNoteTags,
  notePreview,
  noteSourceProject,
  noteTitle,
  peekNotes,
  requestAddNoteToChat,
  subscribeNotesChanged,
  upsertNote,
  type Note,
  type NoteUpsertInput,
} from "../notes";
import {
  insertNoteImagesMarkdown,
  saveNoteImagesFromFiles,
  saveNoteImagesFromPaths,
  savePastedNoteImages,
  type NoteImageAsset,
} from "../noteImages";
import { projectKey, projectName } from "../../../shared/lib/paths";
import { copyText } from "../../../platform/tauri/clipboard";
import { IS_MAC } from "../../../platform/tauri/platform";
import {
  looksLikeProject,
  type RecentProject,
} from "../../projects/model/recents";
import {
  loadTabGroupColors,
  loadTabGroupCustomColors,
  loadTabGroupMascots,
  resolveTabGroupColor,
  resolveTabGroupLogo,
  resolveTabGroupMascot,
} from "../../workspace/model/tabGroups";
import { AgentMarkdown } from "../../sessions/ui/AgentMarkdown";
import { HarnessIcon } from "../../sessions/ui/HarnessIcon";
import { HARNESS_TITLE } from "../../sessions/model/session";
import { Popover } from "../../../shared/ui/Popover";
import { noteChatTargetKey, type NoteChatTarget } from "../noteChatTargets";
import { listIrgats } from "../../irgats/model/irgat";
import { mainIrgatId } from "../../irgats/model/mainIrgat";
import { addTask } from "../../irgats/model/irgatTasks";
import { createKanbanCard, loadKanbanBoard } from "../../kanban/model/kanban";

const MIN_WIDTH = 240;
const MAX_WIDTH = 420;
const DEFAULT_WIDTH = 280;
/** Below this the list and the editor take turns instead of sharing a row. */
const NARROW_WIDTH = 640;
const MIN_BODY_HEIGHT = 448;

let rememberedWidth = DEFAULT_WIDTH;
/** Docks get their own width, so a narrow one never shrinks the full view. */
let rememberedDockWidth = DEFAULT_WIDTH;
let rememberedNoteId: string | null = null;

type Edits = Partial<Pick<Note, "title" | "body" | "tags" | "pinned">>;

/** Kept so a note reopened while its save is in flight shows what was typed. */
type DraftMap = Map<string, Edits>;

type ProjectChange = { cwd?: string; clear?: boolean };

// Keep pending saves ordered across editor unmounts and reopened notes.
const noteSaveQueues = new Map<
  string,
  { pending: Promise<void>; saved?: Note }
>();

function enqueueNoteSave(
  id: string,
  save: (latest?: Note) => void | Promise<Note | void>,
) {
  const queue = noteSaveQueues.get(id) ?? { pending: Promise.resolve() };
  const persist = async () => {
    const saved = await save(queue.saved);
    if (saved) queue.saved = saved;
  };
  const pending = queue.pending.then(persist, persist).finally(() => {
    if (queue.pending === pending) noteSaveQueues.delete(id);
  });
  queue.pending = pending;
  noteSaveQueues.set(id, queue);
  return pending;
}

type Props = {
  besideRail?: boolean;
  compactRail?: boolean;
  /** Sits in the workspace dock rather than filling the main area. */
  docked?: boolean;
  cwd?: string;
  /** Chats open in the workspace, the one in front first. */
  chatTargets?: NoteChatTarget[];
  recents: RecentProject[];
  onClose: () => void;
  onToggleSidebar?: () => void;
};

export function NotesView({
  besideRail = false,
  compactRail = false,
  docked = false,
  cwd,
  chatTargets = [],
  recents,
  onClose,
  onToggleSidebar,
}: Props) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const rootRef = useRef<HTMLDivElement>(null);
  const listLock = useLockOverscroll<HTMLDivElement>();
  const resize = useDragResize({
    min: MIN_WIDTH,
    max: () => Math.min(MAX_WIDTH, Math.round(window.innerWidth * 0.5)),
    defaultWidth: DEFAULT_WIDTH,
    initial: docked ? rememberedDockWidth : rememberedWidth,
    onCommit: (width) => {
      if (docked) rememberedDockWidth = width;
      else rememberedWidth = width;
    },
  });
  const [notes, setNotes] = useState<Note[]>(() => peekNotes() ?? []);
  const [loading, setLoading] = useState(() => peekNotes() === null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [projectFilter, setProjectFilter] = useState("all");
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    const cached = peekNotes();
    return (
      cached?.find((note) => note.id === rememberedNoteId)?.id ??
      cached?.[0]?.id ??
      rememberedNoteId
    );
  });
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  // The blank note "New note" made last, until something is typed in it.
  const freshNoteId = useRef<string | null>(null);
  const [focusNoteId, setFocusNoteId] = useState<string | null>(null);
  const [narrow, setNarrow] = useState(false);
  // Narrow layouts show one pane at a time: the list, or the open note.
  const [pane, setPane] = useState<"list" | "editor">("list");
  const localDrafts = useRef<DraftMap>(new Map());
  const logos = useTabGroupLogos();
  const [groupMascots] = useState(loadTabGroupMascots);
  const [groupColors] = useState(loadTabGroupColors);
  const [groupCustomColors] = useState(loadTabGroupCustomColors);

  const refresh = useCallback(async () => {
    try {
      const next = await loadNotes(true);
      setNotes(next);
      setError(null);
      setSelectedId((current) => {
        const preferred = current ?? rememberedNoteId;
        if (preferred && next.some((note) => note.id === preferred)) {
          return preferred;
        }
        return next[0]?.id ?? null;
      });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    // Saves from chats, Irgats, voice and other windows land here too.
    return subscribeNotesChanged(() => void refresh());
  }, [refresh]);

  useEffect(() => {
    rememberedNoteId = selectedId;
  }, [selectedId]);

  // A dock can be as narrow as 440px, where two panes are useless.
  useEffect(() => {
    const element = rootRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? element.clientWidth;
      setNarrow(width > 0 && width < NARROW_WIDTH);
    });
    observer.observe(element);
    if (element.clientWidth > 0) setNarrow(element.clientWidth < NARROW_WIDTH);
    return () => observer.disconnect();
  }, []);

  const filters = useRef({ query, tagFilter, projectFilter, pane });
  filters.current = { query, tagFilter, projectFilter, pane };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!viewOwnsKey(event, "notes")) return;
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      const target = event.target;
      // Escape leaves a field before it leaves Notes.
      if (
        target instanceof HTMLElement &&
        target.closest("input, textarea, [contenteditable='true']")
      ) {
        target.blur();
        return;
      }
      if (
        filters.current.query ||
        filters.current.tagFilter ||
        filters.current.projectFilter !== "all"
      ) {
        setQuery("");
        setTagFilter(null);
        setProjectFilter("all");
        return;
      }
      if (filters.current.pane === "editor") {
        setPane("list");
        return;
      }
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const projectOptions = useMemo(() => {
    const projects = new Map<string, string>();
    const paths = [
      cwd,
      ...recents.map((project) => project.path),
      ...notes.map((note) => note.sourceCwd),
    ];
    for (const path of paths) {
      if (!path || !looksLikeProject(path)) continue;
      const key = projectKey(path);
      if (!projects.has(key)) projects.set(key, projectName(path) || path);
    }
    return [...projects].map(([key, name]) => ({ key, name }));
  }, [cwd, recents, notes]);

  const tagsInUse = useMemo(() => {
    const counts = new Map<string, number>();
    for (const note of notes) {
      for (const tag of note.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    return [...counts]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([tag, count]) => ({ tag, count }));
  }, [notes]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const tag = tagFilter;
    const project = projectFilter === "all" ? null : projectFilter;
    return notes.filter((note) => {
      if (tag && !note.tags.includes(tag)) return false;
      if (project === "global" && note.sourceCwd) return false;
      if (
        project &&
        project !== "global" &&
        (!note.sourceCwd || projectKey(note.sourceCwd) !== project)
      ) {
        return false;
      }
      if (!needle) return true;
      const projectNameOf =
        noteSourceProject(note.sourceCwd)?.toLowerCase() ?? "";
      return (
        note.title.toLowerCase().includes(needle) ||
        note.body.toLowerCase().includes(needle) ||
        note.slug.toLowerCase().includes(needle) ||
        note.tags.some((item) => item.includes(needle.replace(/^#/, ""))) ||
        projectNameOf.includes(needle)
      );
    });
  }, [notes, query, tagFilter, projectFilter]);

  const selected =
    filtered.find((note) => note.id === selectedId) ??
    notes.find((note) => note.id === selectedId) ??
    null;

  const openNote = (id: string) => {
    setSelectedId(id);
    setPane("editor");
  };

  const rememberDraft = useCallback((id: string, edits: Edits) => {
    if (Object.keys(edits).length === 0) localDrafts.current.delete(id);
    else localDrafts.current.set(id, edits);
  }, []);

  const onCreate = async () => {
    if (creatingRef.current) return;
    const fresh = freshNoteId.current;
    if (fresh && notes.some((note) => note.id === fresh)) {
      // Another click on New note means "let me write", and that note is
      // still empty; a second blank one would only need deleting.
      setSelectedId(fresh);
      setQuery("");
      setTagFilter(null);
      setProjectFilter("all");
      setFocusNoteId(fresh);
      setPane("editor");
      return;
    }
    creatingRef.current = true;
    setCreating(true);
    try {
      // A blank title marks the note's generated slug as pending.
      const note = await createNote({
        title: "",
        body: "",
        ...(cwd && looksLikeProject(cwd) ? { sourceCwd: cwd } : {}),
      });
      freshNoteId.current = note.id;
      setNotes(await loadNotes(true));
      setSelectedId(note.id);
      setQuery("");
      setTagFilter(null);
      setProjectFilter("all");
      setPane("editor");
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  };

  const onEdited = (id: string) => {
    if (freshNoteId.current === id) freshNoteId.current = null;
  };

  const onSaved = (note: Note) => {
    setNotes((current) => {
      const next = current.map((item) => (item.id === note.id ? note : item));
      next.sort(
        (a, b) =>
          Number(!!b.pinned) - Number(!!a.pinned) ||
          b.updatedAt - a.updatedAt ||
          a.id.localeCompare(b.id),
      );
      return next;
    });
  };

  const onDelete = async (id: string): Promise<boolean> => {
    onEdited(id);
    localDrafts.current.delete(id);
    try {
      await deleteNote(id);
      const next = await loadNotes(true);
      setNotes(next);
      setSelectedId((current) => {
        if (current !== id) return current;
        return next[0]?.id ?? null;
      });
      setPane("list");
      return true;
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  const onAddToChat = (
    note: Note,
    target?: { sessionId?: string; irgatId?: string },
  ) => {
    requestAddNoteToChat(note, target);
    // A dock stays where it is; the note lands in the chat beside it.
    if (!docked) onClose();
  };

  const list = (
    <div
      data-abx-notes-list
      ref={narrow ? undefined : resize.setPaneRef}
      className={`relative flex h-full min-h-0 flex-col ${
        narrow ? "min-w-0 flex-1" : "shrink-0 border-r border-stroke"
      }`}
    >
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-stroke px-2">
        <div className="relative flex h-7 min-w-0 flex-1 items-center">
          <Search className="pointer-events-none absolute left-2 size-3 shrink-0 opacity-50" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Filter notes"
            aria-label="Filter notes"
            spellCheck={false}
            autoComplete="off"
            className={`h-7 w-full rounded-md bg-transparent pl-7 text-[12px] text-content outline-none placeholder:text-content/40 ${
              query ? "pr-7" : "pr-2"
            }`}
          />
          {query ? (
            <button
              type="button"
              title="Clear filter"
              aria-label="Clear filter"
              onClick={() => setQuery("")}
              className="absolute right-0.5 grid size-5 place-items-center rounded text-content/40 hover:bg-content/10 hover:text-content"
            >
              <X className="size-2.5" strokeWidth={1.75} />
            </button>
          ) : null}
        </div>
        <button
          type="button"
          title="New note"
          aria-label="New note"
          disabled={creating}
          aria-busy={creating || undefined}
          onClick={() => void onCreate()}
          className="grid size-6 shrink-0 place-items-center rounded-md text-content/45 hover:bg-content/10 hover:text-content disabled:opacity-40"
        >
          {creating ? (
            <LoaderCircle
              className="size-3.5 animate-spin"
              strokeWidth={1.75}
            />
          ) : (
            <Plus className="size-3.5" strokeWidth={1.75} />
          )}
        </button>
      </div>
      <div className="flex shrink-0 items-center gap-1 border-b border-stroke px-2 py-1.5">
        <select
          value={projectFilter}
          onChange={(event) => setProjectFilter(event.target.value)}
          aria-label="Filter by project"
          className="h-6 min-w-0 flex-1 rounded-md bg-content/5 px-1 text-[11px] text-content/75 outline-none"
        >
          <option value="all">All notes</option>
          <option value="global">Global</option>
          {projectOptions.map((project) => (
            <option key={project.key} value={project.key}>
              {project.name}
            </option>
          ))}
        </select>
      </div>
      {tagsInUse.length > 0 ? (
        <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-stroke px-2 py-1.5">
          {tagsInUse.map(({ tag, count }) => {
            const active = tagFilter === tag;
            return (
              <button
                key={tag}
                type="button"
                aria-pressed={active}
                title={`Filter by #${tag}`}
                onClick={() => setTagFilter(active ? null : tag)}
                className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] leading-none ${
                  active
                    ? "bg-content text-background-base"
                    : "bg-content/8 text-content/55 hover:bg-content/15 hover:text-content"
                }`}
              >
                #{tag}
                <span className={active ? "opacity-70" : "opacity-45"}>
                  {" "}
                  {count}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
      <div
        ref={listLock}
        className="min-h-0 flex-1 overflow-y-auto overscroll-none"
      >
        {loading && notes.length === 0 ? (
          <div className="flex justify-center py-10 text-content/40">
            <LoaderCircle className="size-4 animate-spin" strokeWidth={1.75} />
          </div>
        ) : filtered.length === 0 ? (
          <p className="px-3 py-2 text-[12px] text-content/50">
            {query.trim() || tagFilter || projectFilter !== "all"
              ? "No matching notes"
              : "No notes yet. Save a turn from the transcript, or create one here."}
          </p>
        ) : (
          <ul className="flex flex-col gap-0.5 p-1.5">
            {filtered.map((note) => (
              <li key={note.id}>
                <NoteCard
                  note={note}
                  active={selected?.id === note.id}
                  logos={logos}
                  mascots={groupMascots}
                  colors={groupColors}
                  customColors={groupCustomColors}
                  onSelect={() => openNote(note.id)}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
      {narrow ? null : (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize notes list"
          className={`absolute inset-y-0 -right-px z-10 w-1.5 cursor-col-resize touch-none ${
            resize.dragging ? "bg-content/15" : "hover:bg-content/10"
          }`}
          onPointerDown={resize.onPointerDown}
          onDoubleClick={resize.onDoubleClick}
        />
      )}
    </div>
  );

  const detail = (
    <NoteDetail
      note={selected}
      recents={recents}
      activeCwd={cwd}
      narrow={narrow}
      focusEditor={!!selected && focusNoteId === selected.id}
      drafts={localDrafts}
      onEditorFocused={() => setFocusNoteId(null)}
      onDraft={rememberDraft}
      onSaved={onSaved}
      onEdited={onEdited}
      onDelete={onDelete}
      onBack={narrow ? () => setPane("list") : undefined}
      chatTargets={chatTargets}
      onAddToChat={onAddToChat}
    />
  );

  return (
    <div
      ref={rootRef}
      role="region"
      aria-label="Notes"
      data-app-notes
      className="flex min-h-0 min-w-0 flex-1 flex-col text-content"
    >
      {docked ? null : (
        <div
          className="flex h-10 shrink-0 select-none items-center border-b border-stroke"
          data-tauri-drag-region="deep"
        >
          {IS_MAC && compactRail ? <div className="w-4 shrink-0" /> : null}
          {IS_MAC && !besideRail ? <div className="w-[78px] shrink-0" /> : null}
          {besideRail ? null : (
            <OverlayNav onBack={onClose} onToggleSidebar={onToggleSidebar} />
          )}
          <div className="flex min-w-0 flex-1 items-center gap-2 px-3 text-[13px]">
            <File
              className="size-3.5 shrink-0 text-content/45"
              strokeWidth={1.75}
            />
            <span className="min-w-0 truncate text-content">Notes</span>
          </div>
          {IS_MAC ? null : <WindowControls />}
        </div>
      )}
      {error ? (
        <div
          role="alert"
          className="flex shrink-0 items-center gap-2 border-b border-stroke bg-content/5 px-3 py-1.5 text-[12px] text-red-400/90"
        >
          <span className="min-w-0 flex-1 truncate">{error}</span>
          <button
            type="button"
            onClick={() => void refresh()}
            className="shrink-0 underline hover:no-underline"
          >
            Retry
          </button>
        </div>
      ) : null}
      <div className="flex min-h-0 min-w-0 flex-1">
        {narrow ? (
          pane === "editor" && selected ? (
            detail
          ) : (
            list
          )
        ) : (
          <>
            {list}
            {detail}
          </>
        )}
      </div>
    </div>
  );
}

type ProjectMarks = {
  logos: Record<string, string>;
  mascots: Record<string, string>;
  colors: Record<string, number>;
  customColors: Record<string, string>;
};

function NoteProjectMark({
  cwd,
  logos,
  mascots,
  colors,
  customColors,
}: { cwd: string } & ProjectMarks) {
  const project = projectName(cwd);
  const key = projectKey(cwd);
  const logoPath = resolveTabGroupLogo(key, logos);
  const mascotName = resolveTabGroupMascot(key, mascots);
  const mascotColor = resolveTabGroupColor(key, colors, customColors, project);
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      {logoPath ? (
        <ProjectLogoIcon
          path={logoPath}
          className="size-3.5 shrink-0 rounded-sm"
          imageClassName="size-3.5"
        />
      ) : (
        <ProjectMascot
          project={project}
          color={mascotColor}
          name={mascotName}
          className="size-3 shrink-0"
        />
      )}
      <span className="min-w-0 truncate">{project}</span>
    </span>
  );
}

function NoteCard({
  note,
  active,
  logos,
  mascots,
  colors,
  customColors,
  onSelect,
}: {
  note: Note;
  active: boolean;
  onSelect: () => void;
} & ProjectMarks) {
  const preview = notePreview(note.body, note.title);
  const project = noteSourceProject(note.sourceCwd);
  const time = formatRelativeTime(new Date(note.updatedAt).toISOString());
  const hint = [note.title, project].filter(Boolean).join(" · ");
  return (
    <button
      type="button"
      data-abx-note-card
      title={hint}
      aria-current={active ? "true" : undefined}
      onClick={onSelect}
      className={`flex w-full flex-col rounded-md border px-2.5 py-2 text-left ${
        active
          ? "border-transparent bg-selection text-content"
          : "border-transparent text-content/80 hover:bg-content/5 hover:text-content"
      }`}
    >
      <span className="flex items-center gap-2">
        {project && note.sourceCwd ? (
          <span className="min-w-0 flex-1 text-[11px] text-content/50">
            <NoteProjectMark
              cwd={note.sourceCwd}
              logos={logos}
              mascots={mascots}
              colors={colors}
              customColors={customColors}
            />
          </span>
        ) : (
          <span className="min-w-0 flex-1" />
        )}
        {note.pinned ? (
          <Pin
            className="size-3 shrink-0 text-content/50"
            strokeWidth={1.75}
            aria-label="Pinned"
          />
        ) : null}
        {time ? (
          <span className="shrink-0 text-[11px] tabular-nums text-content/45">
            {time}
          </span>
        ) : null}
      </span>
      <span className="mt-1 line-clamp-1 text-[13px] font-semibold leading-snug text-content">
        {note.title}
      </span>
      {preview ? (
        <span className="mt-1 line-clamp-1 text-[12px] leading-snug text-content/45">
          {preview}
        </span>
      ) : null}
      {note.tags.length > 0 ? (
        <span className="mt-1.5 flex min-w-0 items-center gap-1 overflow-hidden">
          {note.tags.slice(0, 3).map((tag) => (
            <span
              key={tag}
              className="max-w-24 truncate rounded bg-content/8 px-1.5 py-0.5 text-[10px] leading-none text-content/55"
            >
              #{tag}
            </span>
          ))}
          {note.tags.length > 3 ? (
            <span className="shrink-0 text-[10px] text-content/40">
              +{note.tags.length - 3}
            </span>
          ) : null}
        </span>
      ) : null}
    </button>
  );
}

function NoteDetail({
  note,
  recents,
  activeCwd,
  narrow,
  focusEditor,
  drafts,
  onEditorFocused,
  onDraft,
  onSaved,
  onEdited,
  onDelete,
  onBack,
  chatTargets,
  onAddToChat,
}: {
  note: Note | null;
  recents: RecentProject[];
  activeCwd?: string;
  narrow: boolean;
  focusEditor: boolean;
  drafts: { current: DraftMap };
  onEditorFocused: () => void;
  onDraft: (id: string, edits: Edits) => void;
  onSaved: (note: Note) => void;
  onEdited: (id: string) => void;
  onDelete: (id: string) => Promise<boolean>;
  onBack?: () => void;
  chatTargets: NoteChatTarget[];
  onAddToChat: (
    note: Note,
    target?: { sessionId?: string; irgatId?: string },
  ) => void;
}) {
  if (!note) {
    return (
      <div className="flex h-full min-w-0 flex-1 flex-col items-center justify-center px-6 text-center">
        <File className="mb-3 size-6 text-content/30" strokeWidth={1.75} />
        <p className="text-[13px] text-content/45">Select a note</p>
      </div>
    );
  }
  return (
    <NoteEditor
      key={note.id}
      note={note}
      recents={recents}
      activeCwd={activeCwd}
      narrow={narrow}
      focusEditor={focusEditor}
      drafts={drafts}
      onEditorFocused={onEditorFocused}
      onDraft={onDraft}
      onSaved={onSaved}
      onEdited={onEdited}
      onDelete={onDelete}
      onBack={onBack}
      chatTargets={chatTargets}
      onAddToChat={onAddToChat}
    />
  );
}

/** Flips the nth markdown task line between `- [ ]` and `- [x]`. */
function toggleTaskLine(body: string, index: number): string | null {
  const lines = body.split("\n");
  let seen = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const done = /^(\s*[-*+]\s+)\[[xX]\](\s)/.exec(line);
    const open = /^(\s*[-*+]\s+)\[ \](\s)/.exec(line);
    if (!done && !open) continue;
    seen += 1;
    if (seen !== index) continue;
    lines[i] = done
      ? line.replace(/^(\s*[-*+]\s+)\[[xX]\]/, "$1[ ]")
      : line.replace(/^(\s*[-*+]\s+)\[ \]/, "$1[x]");
    return lines.join("\n");
  }
  return null;
}

function isNoteConflict(message: string): boolean {
  return /\(conflict\)/i.test(message) || /updated elsewhere/i.test(message);
}

function NoteEditor({
  note,
  recents,
  activeCwd,
  narrow,
  focusEditor,
  drafts,
  onEditorFocused,
  onDraft,
  onSaved,
  onEdited,
  onDelete,
  onBack,
  chatTargets,
  onAddToChat,
}: {
  note: Note;
  recents: RecentProject[];
  activeCwd?: string;
  narrow: boolean;
  focusEditor: boolean;
  drafts: { current: DraftMap };
  onEditorFocused: () => void;
  onDraft: (id: string, edits: Edits) => void;
  onSaved: (note: Note) => void;
  onEdited: (id: string) => void;
  onDelete: (id: string) => Promise<boolean>;
  onBack?: () => void;
  chatTargets: NoteChatTarget[];
  onAddToChat: (
    note: Note,
    target?: { sessionId?: string; irgatId?: string },
  ) => void;
}) {
  const lockOverscroll = useLockOverscroll<HTMLDivElement>();
  const blank = !note.body.trim() && note.title === "Untitled";
  // Every note opens ready to type in; Preview is there to read or tick tasks.
  const [mode, setMode] = useState<"edit" | "preview">("edit");
  const [edits, setEdits] = useState<Edits>(
    () => drafts.current.get(note.id) ?? {},
  );
  const title = edits.title ?? note.title;
  const body = edits.body ?? note.body;
  const tags = edits.tags ?? note.tags;
  const pinned = edits.pinned ?? !!note.pinned;
  // Keep only an unsaved choice locally so completed moves survive reopening.
  const [projectChange, setProjectChange] = useState<ProjectChange | null>(null);
  const sourceCwd = projectChange ? projectChange.cwd : note.sourceCwd;
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [taskPickerOpen, setTaskPickerOpen] = useState(false);
  const [boardPickerOpen, setBoardPickerOpen] = useState(false);
  const [imageDrag, setImageDrag] = useState(false);
  const [imageBusy, setImageBusy] = useState(false);
  const editsRef = useRef<Edits>(edits);
  const bodyRef = useRef(body);
  const projectChangeRef = useRef<ProjectChange | null>(projectChange);
  const noteRef = useRef(note);
  const dropZoneRef = useRef<HTMLDivElement>(null);
  const titleFieldRef = useRef<HTMLInputElement>(null);
  const bodyFieldRef = useRef<HTMLTextAreaElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const taskAnchorRef = useRef<HTMLButtonElement>(null);
  const boardAnchorRef = useRef<HTMLButtonElement>(null);
  const lastDropAt = useRef(0);
  const skipSave = useRef(false);
  const mountedRef = useRef(true);
  const saveTimer = useRef<number | null>(null);
  const noticeTimer = useRef<number | null>(null);
  // A save the user confirmed when their version conflicts may drop the check.
  const skipExpected = useRef(false);
  // The title field was typed in; a body edit no longer derives the title.
  const titleDirty = useRef(false);
  // Title the user finished typing (blur/close). Any later title edit drops
  // it; a save clears it only if the same request is still current.
  const finalizeRef = useRef<{ title: string } | null>(null);
  const onSavedRef = useRef(onSaved);
  const onEditedRef = useRef(onEdited);
  const onDraftRef = useRef(onDraft);
  onEditedRef.current = onEdited;
  onDraftRef.current = onDraft;
  bodyRef.current = body;
  noteRef.current = note;
  onSavedRef.current = onSaved;
  const time = formatRelativeTime(new Date(note.updatedAt).toISOString());
  const irgats = useMemo(() => listIrgats(), []);
  const defaultIrgatId = useMemo(
    () => mainIrgatId() ?? irgats[0]?.id,
    [irgats],
  );

  const announce = useCallback((text: string) => {
    setNotice(text);
    if (noticeTimer.current != null) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => {
      noticeTimer.current = null;
      setNotice(null);
    }, 2400);
  }, []);

  useEffect(() => {
    return () => {
      mountedRef.current = false;
      if (noticeTimer.current != null) window.clearTimeout(noticeTimer.current);
    };
  }, []);

  const focusBody = useCallback(() => {
    const field = bodyFieldRef.current;
    if (!field) return;
    field.focus();
    const end = field.value.length;
    field.setSelectionRange(end, end);
  }, []);

  const enterEdit = useCallback(() => {
    setMode("edit");
    window.requestAnimationFrame(focusBody);
  }, [focusBody]);

  useEffect(() => {
    if (!focusEditor) return;
    setMode("edit");
    (bodyFieldRef.current ?? titleFieldRef.current)?.focus();
    onEditorFocused();
  }, [focusEditor, onEditorFocused]);

  const editNote = useCallback((change: Edits) => {
    // Filling in the placeholder title on blur is not writing in the note.
    if (
      change.body?.trim() ||
      change.tags?.length ||
      change.pinned !== undefined ||
      (change.title?.trim() && change.title.trim() !== noteRef.current.title)
    ) {
      onEditedRef.current(noteRef.current.id);
    }
    const next = { ...editsRef.current, ...change };
    // A note still called Untitled takes its title from what is typed in it,
    // until the title field itself is used.
    if (
      change.body !== undefined &&
      !titleDirty.current &&
      (editsRef.current.title ?? noteRef.current.title) === "Untitled" &&
      document.activeElement !== titleFieldRef.current
    ) {
      const derived = noteTitle(change.body);
      if (derived && derived !== "Untitled") next.title = derived;
    }
    editsRef.current = next;
    if (change.body !== undefined) bodyRef.current = change.body;
    setEdits(next);
    onDraftRef.current(noteRef.current.id, next);
  }, []);

  const persist = useCallback(async (latest?: Note) => {
    if (skipSave.current) return;
    const current = latest ?? noteRef.current;
    const changes = editsRef.current;
    const nextBody = changes.body ?? current.body;
    const titleFocused = document.activeElement === titleFieldRef.current;
    const nextTitle =
      (changes.title ?? current.title).trim() ||
      (titleFocused ? current.title : noteTitle(nextBody));
    const nextTags = changes.tags ?? current.tags;
    const nextProject = projectChangeRef.current;
    const projectChanged =
      !!nextProject &&
      (nextProject.clear
        ? !!current.sourceCwd
        : nextProject.cwd !== current.sourceCwd);
    const nextPinned = changes.pinned;
    const pinChanged =
      nextPinned !== undefined && nextPinned !== !!current.pinned;
    const acceptSaved = (saved: Note) => {
      noteRef.current = saved;
      // A completed save only clears the edits included in that request.
      const remaining = { ...editsRef.current };
      // Keep the focused draft, including blanks and spaces, until blur.
      // Leave the draft for a queued blur or unmount save to commit as well.
      if (
        remaining.title === changes.title &&
        !titleFocused &&
        document.activeElement !== titleFieldRef.current
      ) {
        delete remaining.title;
      }
      if (remaining.body === changes.body) delete remaining.body;
      if (remaining.tags === changes.tags) delete remaining.tags;
      if (remaining.pinned === changes.pinned) delete remaining.pinned;
      editsRef.current = remaining;
      bodyRef.current = remaining.body ?? saved.body;
      setEdits(remaining);
      onDraftRef.current(saved.id, remaining);
      if (nextProject && projectChangeRef.current === nextProject) {
        projectChangeRef.current = null;
        setProjectChange(null);
      }
      setSaveError(null);
    };
    // Bound to the finished title so a newer partial edit never finalizes.
    const finalizeRequest = finalizeRef.current;
    const finalizeSlug = finalizeRequest?.title === nextTitle;
    if (
      !finalizeSlug &&
      !projectChanged &&
      !pinChanged &&
      nextTitle === current.title &&
      nextBody === current.body &&
      sameTags(nextTags, current.tags)
    ) {
      acceptSaved(current);
      return current;
    }
    try {
      const request: NoteUpsertInput = {
        id: current.id,
        title: nextTitle,
        body: nextBody,
        tags: nextTags,
        ...(finalizeSlug ? { finalizeSlug: true } : {}),
        ...(nextProject?.clear
          ? { clearSourceCwd: true }
          : nextProject?.cwd
            ? { sourceCwd: nextProject.cwd }
            : {}),
        ...(pinChanged && nextPinned !== undefined
          ? { pinned: nextPinned }
          : {}),
        ...(skipExpected.current
          ? {}
          : { expectedUpdatedAt: current.updatedAt }),
      };
      const saved = await upsertNote(request);
      if (finalizeSlug && finalizeRef.current === finalizeRequest) {
        finalizeRef.current = null;
      }
      skipExpected.current = false;
      setConflict(false);
      acceptSaved(saved);
      onSavedRef.current(saved);
      return saved;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (isNoteConflict(message)) {
        setConflict(true);
        setSaveError(null);
      } else {
        setSaveError(message);
      }
      return current;
    }
  }, []);

  const saveNow = useCallback(() => {
    if (saveTimer.current != null) window.clearTimeout(saveTimer.current);
    saveTimer.current = null;
    return enqueueNoteSave(note.id, persist);
  }, [note.id, persist]);

  const scheduleSave = useCallback(() => {
    if (saveTimer.current != null) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      saveTimer.current = null;
      void saveNow();
    }, 400);
  }, [saveNow]);

  const insertionRange = useCallback(() => {
    const field = bodyFieldRef.current;
    if (!field) {
      const end = bodyRef.current.length;
      return { start: end, end };
    }
    return {
      start: field.selectionStart,
      end: field.selectionEnd,
    };
  }, []);

  const insertBody = useCallback(
    (text: string) => {
      const range = insertionRange();
      const next = `${bodyRef.current.slice(0, range.start)}${text}${bodyRef.current.slice(range.end)}`;
      editNote({ body: next });
      scheduleSave();
      const cursor = range.start + text.length;
      window.requestAnimationFrame(() => {
        const field = bodyFieldRef.current;
        if (!field) return;
        field.focus();
        field.setSelectionRange(cursor, cursor);
      });
    },
    [editNote, insertionRange, scheduleSave],
  );

  const wrapSelection = useCallback(
    (wrapper: string) => {
      const field = bodyFieldRef.current;
      if (!field) {
        insertBody(`${wrapper}${wrapper}`);
        return;
      }
      const start = field.selectionStart;
      const end = field.selectionEnd;
      const selected = bodyRef.current.slice(start, end);
      const next = `${bodyRef.current.slice(0, start)}${wrapper}${selected}${wrapper}${bodyRef.current.slice(end)}`;
      editNote({ body: next });
      scheduleSave();
      const from = start + wrapper.length;
      const to = from + selected.length;
      window.requestAnimationFrame(() => {
        const again = bodyFieldRef.current;
        if (!again) return;
        again.focus();
        again.setSelectionRange(from, to);
      });
    },
    [editNote, insertBody, scheduleSave],
  );

  const prefixLine = useCallback(
    (prefix: string) => {
      const field = bodyFieldRef.current;
      const value = bodyRef.current;
      const start = field?.selectionStart ?? value.length;
      const lineStart = value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
      const next = `${value.slice(0, lineStart)}${prefix}${value.slice(lineStart)}`;
      editNote({ body: next });
      scheduleSave();
      const cursor = start + prefix.length;
      window.requestAnimationFrame(() => {
        const again = bodyFieldRef.current;
        if (!again) return;
        again.focus();
        again.setSelectionRange(cursor, cursor);
      });
    },
    [editNote, scheduleSave],
  );

  const addDroppedImages = useCallback(
    async (
      load: () => Promise<NoteImageAsset[]>,
      range: { start: number; end: number },
    ) => {
      setImageBusy(true);
      setImageDrag(false);
      try {
        const images = await load();
        // The note was switched away from, or closed, while copying.
        if (!mountedRef.current) return;
        const inserted = insertNoteImagesMarkdown(
          bodyRef.current,
          range.start,
          range.end,
          images,
        );
        editNote({ body: inserted.value });
        setSaveError(null);
        scheduleSave();
        window.requestAnimationFrame(() => {
          const field = bodyFieldRef.current;
          if (!field) return;
          field.focus();
          field.setSelectionRange(inserted.cursor, inserted.cursor);
        });
      } catch (err: unknown) {
        if (mountedRef.current) {
          setSaveError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) setImageBusy(false);
      }
    },
    [editNote, scheduleSave],
  );

  // The textarea grows with its text, so a long note never scrolls inside it.
  useEffect(() => {
    const field = bodyFieldRef.current;
    if (!field) return;
    field.style.height = "auto";
    field.style.height = `${Math.max(
      field.scrollHeight,
      narrow ? 320 : MIN_BODY_HEIGHT,
    )}px`;
  }, [body, narrow]);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;

    const toClientPoint = (x: number, y: number) => {
      // Tauri reports physical pixels; the page lays out in CSS pixels, and on
      // a Retina screen that is true in every quadrant of the window.
      const scale = window.devicePixelRatio || 1;
      return scale === 1 ? { x, y } : { x: x / scale, y: y / scale };
    };
    const overDropZone = (x: number, y: number) => {
      const zone = dropZoneRef.current;
      if (!zone) return false;
      const point = toClientPoint(x, y);
      const rect = zone.getBoundingClientRect();
      return (
        point.x >= rect.left &&
        point.x <= rect.right &&
        point.y >= rect.top &&
        point.y <= rect.bottom
      );
    };

    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type === "leave") {
          setImageDrag(false);
          return;
        }
        const { x, y } = event.payload.position;
        const over = overDropZone(x, y);
        if (event.payload.type === "enter" || event.payload.type === "over") {
          setImageDrag(over);
          return;
        }
        if (event.payload.type !== "drop") return;
        setImageDrag(false);
        if (!over || Date.now() - lastDropAt.current < 250) return;
        lastDropAt.current = Date.now();
        const range = insertionRange();
        const paths = event.payload.paths;
        void addDroppedImages(
          () => saveNoteImagesFromPaths(note.id, paths),
          range,
        );
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [addDroppedImages, insertionRange, note.id]);

  useEffect(() => {
    return () => {
      // Only notes whose slug is still pending need a finalizing save.
      if (noteRef.current.slugPending) {
        finalizeRef.current = {
          title:
            (editsRef.current.title ?? noteRef.current.title).trim() ||
            noteTitle(bodyRef.current),
        };
      }
      void saveNow();
    };
  }, [saveNow]);

  const onTitleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    event.currentTarget.blur();
  };

  const onTitleBlur = () => {
    const next = title.trim() || noteTitle(body);
    if (next !== title) editNote({ title: next });
    if (noteRef.current.slugPending) {
      finalizeRef.current = { title: next };
    }
    void saveNow();
  };

  const onBodyKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void saveNow();
      return;
    }
    if (mod && event.key.toLowerCase() === "b") {
      event.preventDefault();
      wrapSelection("**");
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      insertBody("  ");
    }
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.key.toLowerCase() !== "e") return;
      if (!viewOwnsKey(event, "notes")) return;
      event.preventDefault();
      setMode((current) => (current === "edit" ? "preview" : "edit"));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const onBodyPaste = (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...(event.clipboardData?.files ?? [])].filter((file) =>
      file.type.startsWith("image/"),
    );
    if (files.length === 0) return;
    event.preventDefault();
    const range = insertionRange();
    void addDroppedImages(() => savePastedNoteImages(note.id, files), range);
  };

  const onPreviewClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const target = event.target;
    if (!(target instanceof HTMLElement) || target.tagName !== "INPUT") return;
    const input = target as HTMLInputElement;
    if (input.type !== "checkbox") return;
    event.preventDefault();
    const boxes = [
      ...event.currentTarget.querySelectorAll<HTMLInputElement>(
        'input[type="checkbox"]',
      ),
    ];
    const index = boxes.indexOf(input);
    if (index < 0) return;
    const next = toggleTaskLine(bodyRef.current, index);
    if (!next) return;
    editNote({ body: next });
    void saveNow();
  };

  const reloadLatest = async () => {
    try {
      const latest = await getNote(note.id);
      if (!latest) {
        setConflict(false);
        await onDelete(note.id);
        return;
      }
      noteRef.current = latest;
      editsRef.current = {};
      bodyRef.current = latest.body;
      setEdits({});
      projectChangeRef.current = null;
      setProjectChange(null);
      onDraftRef.current(note.id, {});
      setConflict(false);
      setSaveError(null);
      onSavedRef.current(latest);
    } catch (err: unknown) {
      setSaveError(err instanceof Error ? err.message : String(err));
    }
  };

  const keepMine = () => {
    skipExpected.current = true;
    setConflict(false);
    setSaveError(null);
    void saveNow();
  };

  const confirmDeletion = async () => {
    setConfirmDelete(false);
    skipSave.current = true;
    if (saveTimer.current != null) window.clearTimeout(saveTimer.current);
    saveTimer.current = null;
    let deleted = false;
    await enqueueNoteSave(note.id, async () => {
      deleted = await onDelete(note.id);
    });
    // The backend refused, so this editor must keep saving.
    if (!deleted) skipSave.current = false;
  };

  const togglePin = () => {
    editNote({ pinned: !pinned });
    void saveNow();
  };

  const clearProject = () => {
    const change: ProjectChange = { clear: true };
    projectChangeRef.current = change;
    setProjectChange(change);
    void saveNow();
  };

  const copySlug = () => {
    void copyText(`@note/${note.slug}`).then(
      () => announce("Copied mention"),
      () => announce("Could not copy"),
    );
  };

  const draft: Note = {
    ...note,
    title: title.trim() || noteTitle(body),
    body,
    tags,
    sourceCwd,
    pinned,
  };

  const addToTasks = async (irgatId: string) => {
    setTaskPickerOpen(false);
    const irgatName =
      irgats.find((irgat) => irgat.id === irgatId)?.name?.trim() || "Irgat";
    try {
      await addTask(irgatId, {
        title: draft.title,
        target: note.slug ? `@note/${note.slug}` : note.id,
        nextStep: notePreview(draft.body, draft.title),
        priority: "normal",
      });
      announce(`Added to ${irgatName}'s tasks.`);
    } catch (err: unknown) {
      setSaveError(err instanceof Error ? err.message : String(err));
    }
  };

  const addToBoard = async (project: string) => {
    setBoardPickerOpen(false);
    try {
      const board = await loadKanbanBoard(project);
      const column = board.columns[0];
      if (!column) throw new Error("This board has no columns yet.");
      await createKanbanCard(column.id, {
        id: crypto.randomUUID(),
        title: draft.title,
        notes: draft.body,
        labels: [],
      });
      announce("Added to Board.");
    } catch (err: unknown) {
      setSaveError(err instanceof Error ? err.message : String(err));
    }
  };

  const openBoard = () => {
    if (sourceCwd && looksLikeProject(sourceCwd)) {
      void addToBoard(sourceCwd);
      return;
    }
    const projects = recents.filter((project) =>
      looksLikeProject(project.path),
    );
    if (projects.length === 0) {
      announce("Open a project to file a board card.");
      return;
    }
    if (projects.length === 1) {
      void addToBoard(projects[0]!.path);
      return;
    }
    setBoardPickerOpen(true);
  };

  const addImagesFromPicker = (files: File[]) => {
    if (files.length === 0) return;
    const range = insertionRange();
    void addDroppedImages(() => saveNoteImagesFromFiles(note.id, files), range);
  };

  const canAddToChat = Boolean(body.trim());

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        ref={lockOverscroll}
        className="min-h-0 flex-1 overflow-y-auto overscroll-none"
      >
        <div
          className={`mx-auto flex w-full max-w-5xl flex-col gap-4 ${
            narrow ? "px-4 py-4" : "px-8 py-8"
          }`}
        >
          <header className="flex flex-col gap-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2 text-[12px] text-content/50">
              {onBack ? (
                <button
                  type="button"
                  aria-label="Back to notes"
                  onClick={onBack}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-content/70 hover:bg-content/10 hover:text-content"
                >
                  <ArrowLeft className="size-3.5" strokeWidth={1.75} />
                  Back
                </button>
              ) : null}
              <File className="size-3.5 shrink-0" strokeWidth={1.75} />
              <span>Note</span>
              {note.slug ? (
                <span className="flex min-w-0 items-center gap-0.5">
                  <span className="min-w-0 truncate">@note/{note.slug}</span>
                  <button
                    type="button"
                    title="Copy note mention"
                    aria-label="Copy note mention"
                    onClick={copySlug}
                    className="grid size-5 shrink-0 place-items-center rounded text-content/40 hover:bg-content/10 hover:text-content"
                  >
                    <Copy className="size-2.5" strokeWidth={1.75} />
                  </button>
                </span>
              ) : null}
              <SearchableProjectPicker
                cwd={sourceCwd ?? "~"}
                recents={recents}
                mode="move"
                railCwd={activeCwd}
                buttonClassName="px-1.5"
                onSelectProject={(path) => {
                  const change: ProjectChange = { cwd: path };
                  projectChangeRef.current = change;
                  setProjectChange(change);
                  void saveNow();
                }}
              />
              {sourceCwd ? (
                <button
                  type="button"
                  title="Make this a global note"
                  aria-label="Detach note from project"
                  onClick={clearProject}
                  className="grid size-5 shrink-0 place-items-center rounded text-content/40 hover:bg-content/10 hover:text-content"
                >
                  <X className="size-2.5" strokeWidth={1.75} />
                </button>
              ) : null}
            </div>
            <input
              ref={titleFieldRef}
              value={title}
              onChange={(event) => {
                titleDirty.current = true;
                finalizeRef.current = null;
                editNote({ title: event.target.value });
                scheduleSave();
              }}
              onBlur={onTitleBlur}
              onKeyDown={onTitleKeyDown}
              aria-label="Note title"
              className="w-full border-0 bg-transparent p-0 text-[20px] font-semibold leading-tight text-content outline-none placeholder:text-content/35"
              placeholder="Untitled"
            />
            {time ? (
              <div className="text-[12px] text-content/50">Updated {time}</div>
            ) : null}
            <NoteTagsEditor
              tags={tags}
              onChange={(next) => {
                editNote({ tags: next });
                scheduleSave();
              }}
            />
            <div className="flex flex-wrap items-center gap-1.5">
              <AddToChatButton
                disabled={!canAddToChat}
                targets={chatTargets}
                onAdd={(target) => onAddToChat(draft, target)}
              />
              <button
                type="button"
                aria-pressed={pinned}
                aria-label={pinned ? "Unpin note" : "Pin note"}
                title={pinned ? "Unpin note" : "Pin note"}
                onClick={togglePin}
                className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[12px] ${
                  pinned
                    ? "bg-content/10 text-content"
                    : "text-content/70 hover:bg-content/10 hover:text-content"
                }`}
              >
                <Pin
                  className="size-3.5"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                {pinned ? "Pinned" : "Pin"}
              </button>
              <button
                ref={taskAnchorRef}
                type="button"
                aria-haspopup="menu"
                aria-expanded={taskPickerOpen}
                onClick={() => setTaskPickerOpen((value) => !value)}
                disabled={irgats.length === 0}
                className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[12px] text-content/70 hover:bg-content/10 hover:text-content disabled:opacity-40"
              >
                <CheckList className="size-3.5" strokeWidth={1.75} />
                + Task
              </button>
              <button
                ref={boardAnchorRef}
                type="button"
                aria-haspopup="menu"
                aria-expanded={boardPickerOpen}
                onClick={openBoard}
                className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[12px] text-content/70 hover:bg-content/10 hover:text-content"
              >
                <Kanban className="size-3.5" strokeWidth={1.75} />
                + Board
              </button>
              {confirmDelete ? (
                <span
                  role="group"
                  aria-label="Delete note"
                  className="inline-flex h-7 items-center gap-1 rounded-md bg-red-500/10 px-1.5 text-[12px] text-red-300"
                >
                  Delete this note?
                  <button
                    type="button"
                    onClick={() => void confirmDeletion()}
                    className="rounded px-1.5 py-0.5 hover:bg-red-500/20"
                  >
                    Delete
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    className="rounded px-1.5 py-0.5 text-content/70 hover:bg-content/10"
                  >
                    Cancel
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md px-3 text-[12px] text-content/70 hover:bg-content/10 hover:text-red-400"
                >
                  <Trash2 className="size-3.5" strokeWidth={1.75} />
                  Delete
                </button>
              )}
            </div>
            {notice ? (
              <p role="status" className="text-[12px] text-content/55">
                {notice}
              </p>
            ) : null}
            {conflict ? (
              <div
                role="alert"
                className="flex flex-wrap items-center gap-2 rounded-md bg-amber-500/10 px-2 py-1.5 text-[12px] text-amber-200"
              >
                <span className="min-w-0 flex-1">
                  This note was updated elsewhere.
                </span>
                <button
                  type="button"
                  onClick={() => void reloadLatest()}
                  className="rounded px-1.5 py-0.5 underline hover:no-underline"
                >
                  Reload latest
                </button>
                <button
                  type="button"
                  onClick={keepMine}
                  className="rounded px-1.5 py-0.5 underline hover:no-underline"
                >
                  Keep my version
                </button>
              </div>
            ) : null}
            {saveError ? (
              <div
                role="alert"
                className="flex items-center gap-2 text-[12px] text-red-400/90"
              >
                <span>Could not save note: {saveError}</span>
                <button
                  type="button"
                  onClick={() => {
                    setSaveError(null);
                    void saveNow();
                  }}
                  className="shrink-0 underline hover:no-underline"
                >
                  Retry
                </button>
              </div>
            ) : null}
          </header>
          <div
            role="tablist"
            aria-label="Note sections"
            className="flex h-9 items-stretch gap-4 border-b border-stroke"
          >
            <NoteDetailTab
              label="Edit"
              selected={mode === "edit"}
              onSelect={enterEdit}
            />
            <NoteDetailTab
              label="Preview"
              selected={mode === "preview"}
              onSelect={() => setMode("preview")}
            />
            {mode === "preview" ? (
              <button
                type="button"
                onClick={enterEdit}
                className="my-auto ml-auto inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] text-content/60 hover:bg-content/10 hover:text-content"
              >
                Edit
              </button>
            ) : null}
          </div>
          <div
            ref={dropZoneRef}
            aria-busy={imageBusy}
            className={`relative min-h-[320px] rounded-lg border transition-colors ${
              imageDrag ? "border-accent/60 bg-accent/5" : "border-transparent"
            }`}
            onDragOver={(event: ReactDragEvent<HTMLDivElement>) => {
              if (!hasDroppedFiles(event.dataTransfer)) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "copy";
              setImageDrag(true);
            }}
            onDragLeave={(event: ReactDragEvent<HTMLDivElement>) => {
              const next = event.relatedTarget as Node | null;
              if (next && event.currentTarget.contains(next)) return;
              setImageDrag(false);
            }}
            onDrop={(event: ReactDragEvent<HTMLDivElement>) => {
              if (!hasDroppedFiles(event.dataTransfer)) return;
              event.preventDefault();
              setImageDrag(false);
              if (Date.now() - lastDropAt.current < 250) return;
              lastDropAt.current = Date.now();
              const files = [...event.dataTransfer.files];
              if (files.length === 0) return;
              const range = insertionRange();
              void addDroppedImages(
                () => saveNoteImagesFromFiles(note.id, files),
                range,
              );
            }}
          >
            {imageDrag || imageBusy ? (
              <div className="pointer-events-none absolute inset-0 z-20 grid place-items-center rounded-lg bg-background-base/80 text-[12px] text-content/70 backdrop-blur-sm">
                {imageBusy ? "Adding images…" : "Drop images here"}
              </div>
            ) : null}
            {mode === "edit" ? (
              <div className="flex flex-col">
                <div
                  role="toolbar"
                  aria-label="Formatting"
                  className="flex flex-wrap items-center gap-0.5 px-1 pb-1.5"
                >
                  <FormatButton
                    label="Heading"
                    onClick={() => prefixLine("# ")}
                    text="#"
                  />
                  <FormatButton
                    label="Bold"
                    onClick={() => wrapSelection("**")}
                    text="B"
                  />
                  <FormatButton
                    label="Checklist"
                    onClick={() => prefixLine("- [ ] ")}
                  >
                    <CheckList
                      className="size-3.5"
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                  </FormatButton>
                  <FormatButton
                    label="Code"
                    onClick={() => wrapSelection("`")}
                  >
                    <SourceCode
                      className="size-3.5"
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                  </FormatButton>
                  <FormatButton
                    label="Add image"
                    onClick={() => imageInputRef.current?.click()}
                  >
                    <ImageIcon
                      className="size-3.5"
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                    <span>Add image</span>
                  </FormatButton>
                  <span className="ml-auto shrink-0 pr-1 text-[10px] text-content/35">
                    Paste or drop images
                  </span>
                  <input
                    ref={imageInputRef}
                    type="file"
                    accept="image/*"
                    multiple
                    aria-label="Add image file"
                    className="hidden"
                    onChange={(event) => {
                      addImagesFromPicker([...(event.target.files ?? [])]);
                      event.target.value = "";
                    }}
                  />
                </div>
                <textarea
                  ref={bodyFieldRef}
                  value={body}
                  onChange={(event) => {
                    editNote({ body: event.target.value });
                    scheduleSave();
                  }}
                  onKeyDown={onBodyKeyDown}
                  onPaste={onBodyPaste}
                  autoFocus={blank}
                  spellCheck
                  aria-label="Note body"
                  placeholder="Write in markdown…"
                  className="w-full resize-none border-0 bg-transparent px-4 pb-4 pt-1 font-mono text-[13px] leading-[1.7] text-content outline-none placeholder:text-content/30"
                />
              </div>
            ) : (
              <div
                onClick={onPreviewClick}
                onDoubleClick={enterEdit}
                className="min-h-[320px] cursor-text px-1 py-1"
              >
                {body.trim() ? (
                  <AgentMarkdown
                    text={body}
                    cwd={sourceCwd}
                    hardBreaks
                    interactiveTasks
                  />
                ) : (
                  <p className="text-[13px] text-content/45">No description</p>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
      {taskPickerOpen ? (
        <IrgatTaskPicker
          anchor={taskAnchorRef}
          irgats={irgats}
          defaultIrgatId={defaultIrgatId}
          onPick={(irgatId) => void addToTasks(irgatId)}
          onDismiss={() => setTaskPickerOpen(false)}
        />
      ) : null}
      {boardPickerOpen ? (
        <BoardPicker
          anchor={boardAnchorRef}
          projects={recents.filter((project) =>
            looksLikeProject(project.path),
          )}
          onPick={(path) => void addToBoard(path)}
          onDismiss={() => setBoardPickerOpen(false)}
        />
      ) : null}
    </div>
  );
}

function NoteDetailTab({
  label,
  selected,
  onSelect,
}: {
  label: string;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      onClick={onSelect}
      className={`relative flex h-9 items-center text-[12px] leading-none ${
        selected ? "text-content" : "text-content/50 hover:text-content"
      }`}
    >
      {label}
      {selected ? (
        <span className="absolute inset-x-0 bottom-0 h-0.5 bg-content" />
      ) : null}
    </button>
  );
}

function FormatButton({
  label,
  onClick,
  text,
  children,
}: {
  label: string;
  onClick: () => void;
  text?: string;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-content/55 hover:bg-content/10 hover:text-content"
    >
      {text ? <span className="text-[12px] font-semibold">{text}</span> : null}
      {children}
    </button>
  );
}

function IrgatTaskPicker({
  anchor,
  irgats,
  defaultIrgatId,
  onPick,
  onDismiss,
}: {
  anchor: { current: HTMLElement | null };
  irgats: ReturnType<typeof listIrgats>;
  defaultIrgatId?: string;
  onPick: (irgatId: string) => void;
  onDismiss: () => void;
}) {
  return (
    <Popover
      anchor={anchor}
      side="bottom"
      align="start"
      width={240}
      autoFocus
      onDismiss={onDismiss}
      role="menu"
      aria-label="Add to Irgat tasks"
      className="p-1"
    >
      <p className="px-2 pb-1 pt-0.5 text-[10px] font-medium uppercase tracking-wide text-content/40">
        Add task to
      </p>
      {irgats.map((irgat) => (
        <button
          key={irgat.id}
          type="button"
          role="menuitem"
          onClick={() => onPick(irgat.id)}
          className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] text-content hover:bg-content/10"
        >
          <span className="min-w-0 flex-1 truncate">
            {irgat.name?.trim() || "Irgat"}
          </span>
          {irgat.id === defaultIrgatId ? (
            <span className="shrink-0 text-[10px] text-content/40">Main</span>
          ) : null}
        </button>
      ))}
    </Popover>
  );
}

function BoardPicker({
  anchor,
  projects,
  onPick,
  onDismiss,
}: {
  anchor: { current: HTMLElement | null };
  projects: RecentProject[];
  onPick: (path: string) => void;
  onDismiss: () => void;
}) {
  return (
    <Popover
      anchor={anchor}
      side="bottom"
      align="start"
      width={240}
      autoFocus
      onDismiss={onDismiss}
      role="menu"
      aria-label="Add to board"
      className="p-1"
    >
      <p className="px-2 pb-1 pt-0.5 text-[10px] font-medium uppercase tracking-wide text-content/40">
        Board project
      </p>
      {projects.map((project) => (
        <button
          key={project.path}
          type="button"
          role="menuitem"
          onClick={() => onPick(project.path)}
          className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] text-content hover:bg-content/10"
        >
          <span className="min-w-0 flex-1 truncate">
            {projectName(project.path)}
          </span>
        </button>
      ))}
    </Popover>
  );
}

function NoteTagsEditor({
  tags,
  onChange,
}: {
  tags: string[];
  onChange: (tags: string[]) => void;
}) {
  const [value, setValue] = useState("");

  const addTag = (input = value) => {
    const next = normalizeNoteTags([...tags, input]);
    setValue("");
    if (!sameTags(next, tags)) onChange(next);
  };

  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-1.5"
      aria-label="Tags"
    >
      <span className="mr-0.5 text-[11px] text-content/45">Tags</span>
      {tags.map((tag) => (
        <span
          key={tag}
          className="inline-flex h-6 max-w-48 items-center gap-1 rounded-md bg-content/8 pl-2 pr-1 text-[11px] text-content/70"
        >
          <span className="truncate">#{tag}</span>
          <button
            type="button"
            title={`Remove #${tag}`}
            aria-label={`Remove #${tag}`}
            onClick={() => onChange(tags.filter((item) => item !== tag))}
            className="grid size-4 shrink-0 place-items-center rounded text-content/40 hover:bg-content/10 hover:text-content"
          >
            <X className="size-2.5" strokeWidth={1.75} />
          </button>
        </span>
      ))}
      {tags.length < MAX_NOTE_TAGS ? (
        <input
          value={value}
          onChange={(event) => {
            const next = event.target.value;
            if (next.endsWith(",")) addTag(next.slice(0, -1));
            else setValue(next);
          }}
          onBlur={() => {
            if (value.trim()) addTag();
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === ",") {
              event.preventDefault();
              addTag();
              return;
            }
            if (event.key === "Backspace" && !value && tags.length > 0) {
              onChange(tags.slice(0, -1));
            }
          }}
          aria-label="Add note tag"
          placeholder="Add tag…"
          spellCheck={false}
          autoComplete="off"
          className="h-6 min-w-20 flex-1 border-0 bg-transparent px-1 text-[11px] text-content outline-none placeholder:text-content/35"
        />
      ) : null}
    </div>
  );
}

function sameTags(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((tag, index) => tag === right[index])
  );
}

function hasDroppedFiles(data: DataTransfer | null): data is DataTransfer {
  if (!data) return false;
  return [...data.types].some(
    (type) => type === "Files" || type === "application/x-moz-file",
  );
}

/**
 * Add to chat: straight into a new chat when none is open, otherwise a menu
 * of the open chats and every Irgat. It stays clickable, so a docked Notes
 * can hand the same note to several places in a row.
 */
function AddToChatButton({
  disabled,
  targets,
  onAdd,
}: {
  disabled: boolean;
  targets: NoteChatTarget[];
  onAdd: (target?: { sessionId?: string; irgatId?: string }) => void;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [added, setAdded] = useState(false);
  const addedTimer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (addedTimer.current != null) window.clearTimeout(addedTimer.current);
    },
    [],
  );

  const add = (target?: { sessionId?: string; irgatId?: string }) => {
    setOpen(false);
    setAdded(true);
    if (addedTimer.current != null) window.clearTimeout(addedTimer.current);
    addedTimer.current = window.setTimeout(() => {
      addedTimer.current = null;
      setAdded(false);
    }, 1600);
    onAdd(target);
  };
  const menu = targets.length > 0;
  return (
    <>
      <button
        ref={anchor}
        type="button"
        disabled={disabled}
        aria-haspopup={menu ? "menu" : undefined}
        aria-expanded={menu ? open : undefined}
        onClick={() => (menu ? setOpen((value) => !value) : add())}
        className="inline-flex items-center gap-1 rounded-md bg-content px-3 h-6.5 text-[12px] text-background-base hover:bg-content/80 disabled:cursor-default disabled:opacity-40"
      >
        {added ? (
          <>
            <Check className="size-3" strokeWidth={2} aria-hidden />
            Added
          </>
        ) : (
          "Add to chat"
        )}
        {menu && !added ? (
          <ChevronDown className="-mr-1 size-3" strokeWidth={2} aria-hidden />
        ) : null}
      </button>
      {open && menu ? (
        <Popover
          anchor={anchor}
          side="bottom"
          align="start"
          width={280}
          autoFocus
          onDismiss={() => setOpen(false)}
          role="menu"
          aria-label="Add to chat"
          className="p-1"
        >
          <p className="px-2 pb-1 pt-0.5 text-[10px] font-medium uppercase tracking-wide text-content/40">
            Open chats
          </p>
          {targets.map((target) => (
            <button
              key={noteChatTargetKey(target)}
              type="button"
              role="menuitem"
              data-note-chat-target={noteChatTargetKey(target)}
              onClick={() =>
                add({
                  ...(target.sessionId
                    ? { sessionId: target.sessionId }
                    : {}),
                  ...(target.irgatId ? { irgatId: target.irgatId } : {}),
                })
              }
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-content hover:bg-content/10"
            >
              {target.harness ? (
                <HarnessIcon
                  harness={target.harness}
                  className="size-3.5 shrink-0 text-content/60"
                />
              ) : (
                <File
                  className="size-3.5 shrink-0 text-content/60"
                  strokeWidth={1.75}
                />
              )}
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] leading-4">
                  {target.title || "New session"}
                </span>
                <span className="block truncate text-[11px] leading-4 text-content/45">
                  {[
                    target.kind === "irgat"
                      ? "Irgat"
                      : target.harness
                        ? HARNESS_TITLE[target.harness]
                        : "",
                    target.model,
                    target.project,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </span>
              {target.current ? (
                <span className="shrink-0 text-[10px] text-content/40">
                  Current
                </span>
              ) : null}
            </button>
          ))}
          <div className="my-1 h-px bg-content/8" />
          <button
            type="button"
            role="menuitem"
            data-note-chat-target="new"
            onClick={() => add()}
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] text-content hover:bg-content/10"
          >
            <Plus
              className="size-3.5 shrink-0 text-content/60"
              strokeWidth={1.75}
            />
            New chat
          </button>
        </Popover>
      ) : null}
    </>
  );
}
