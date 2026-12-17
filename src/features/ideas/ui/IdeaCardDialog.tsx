import { useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  Calendar,
  Check,
  CheckList,
  Plus,
  Tag,
  Trash2,
  X,
} from "../../../shared/ui/icons";
import { Modal } from "../../../shared/ui/Modal";
import { AgentMarkdown } from "../../sessions/ui/AgentMarkdown";
import { SearchableProjectPicker } from "../../projects/ui/SearchableProjectPicker";
import type { RecentProject } from "../../projects/model/recents";
import { formatRelativeTime } from "../../inbox/model/githubTasks";
import {
  LABEL_COLORS,
  LABEL_STYLES,
  LABEL_SWATCHES,
  cardInput,
  dateInputValue,
  newIdeaId,
  parseDateInput,
  safeSourceUrl,
  sourceHost,
  taskProgress,
  type IdeaBoard,
  type IdeaCard,
  type IdeaCardInput,
  type IdeaLabel,
  type IdeasState,
  type LabelColor,
} from "../model/ideas";

/** Where an idea can go in one click. Each resolves to a short confirmation. */
export type IdeaBridges = {
  irgats: { id: string; name: string }[];
  /** Absent when this window cannot start chats. */
  onResearch?: (irgatId: string) => Promise<string>;
  onOpenChat?: (sessionId: string) => void;
  loadKanbanBoards: () => Promise<{ project: string; title: string }[]>;
  onPromote: (project: string) => Promise<string>;
  onIrgatTask: (irgatId: string) => Promise<string>;
  onSaveNote: () => Promise<string>;
};

type Props = {
  state: IdeasState;
  board: IdeaBoard;
  card: IdeaCard;
  recents: RecentProject[];
  error?: string | null;
  onDismissError?: () => void;
  bridges?: IdeaBridges;
  onSave: (input: IdeaCardInput) => void;
  onMove: (listId: string) => void;
  onArchive: (archived: boolean) => void;
  onDelete: () => void;
  onSaveLabel: (label: IdeaLabel) => Promise<IdeaLabel | null>;
  onDeleteLabel: (id: string) => void;
  onClose: () => void;
};

const time = (ms: number) => formatRelativeTime(new Date(ms).toISOString());
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

export function IdeaCardDialog({
  state,
  board,
  card,
  recents,
  error,
  onDismissError,
  bridges,
  onSave,
  onMove,
  onArchive,
  onDelete,
  onSaveLabel,
  onDeleteLabel,
  onClose,
}: Props) {
  const [title, setTitleState] = useState(card.title);
  const [description, setDescriptionState] = useState(card.description);
  const [pickingDue, setPickingDue] = useState(false);
  const [editingDescription, setEditingDescription] = useState(
    card.description.trim() === "",
  );
  const [newTask, setNewTask] = useState("");
  const [editingLabels, setEditingLabels] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  // The newest version of everything, so a save never builds on a stale
  // render: the last thing sent, or what the card says once it changes.
  const draftRef = useRef<IdeaCardInput>(cardInput(card));
  const seenCard = useRef(card);
  if (seenCard.current !== card) {
    seenCard.current = card;
    draftRef.current = cardInput(card);
  }
  const titleRef = useRef(title);
  const descriptionRef = useRef(description);
  const editingTitle = useRef(false);
  const setTitle = (value: string) => {
    titleRef.current = value;
    setTitleState(value);
  };
  const setDescription = (value: string) => {
    descriptionRef.current = value;
    setDescriptionState(value);
  };

  // Another window or an undo can change the card under the dialog.
  useEffect(() => {
    if (!editingTitle.current) setTitle(card.title);
  }, [card.title]);
  useEffect(() => {
    if (!editingDescription) setDescription(card.description);
  }, [card.description, editingDescription]);

  const save = (patch: Partial<IdeaCardInput>) => {
    const next = { ...draftRef.current, ...patch };
    draftRef.current = next;
    onSave(next);
  };

  const commitTitle = () => {
    const next = oneLine(titleRef.current);
    if (!next) setTitle(draftRef.current.title);
    else if (next !== draftRef.current.title) save({ title: next });
  };
  const commitDescription = () => {
    if (descriptionRef.current !== draftRef.current.description)
      save({ description: descriptionRef.current });
  };

  /** Title and description pending in their fields, saved as one change. */
  const close = () => {
    const patch: Partial<IdeaCardInput> = {};
    const nextTitle = oneLine(titleRef.current);
    if (nextTitle && nextTitle !== draftRef.current.title) patch.title = nextTitle;
    if (editingDescription && descriptionRef.current !== draftRef.current.description)
      patch.description = descriptionRef.current;
    if (Object.keys(patch).length) save(patch);
    onClose();
  };

  const toggleLabel = (id: string) => {
    const ids = draftRef.current.labelIds;
    save({ labelIds: ids.includes(id) ? ids.filter((label) => label !== id) : [...ids, id] });
  };

  const addTask = () => {
    const text = oneLine(newTask);
    if (!text) return;
    save({ tasks: [...draftRef.current.tasks, { id: newIdeaId(), text, done: false }] });
    setNewTask("");
  };

  const progress = taskProgress(card);
  const list = board.lists.find((l) => l.id === card.listId);
  const sourceUrl = safeSourceUrl(card.sourceUrl);

  return (
    <Modal
      title={card.archived ? "Idea (archived)" : "Idea"}
      description={`${board.title} · ${list?.title ?? ""}`}
      size="lg"
      fitViewport
      onClose={close}
    >
      {error ? (
        <div
          role="alert"
          className="mx-4 mt-2 flex items-center gap-2 rounded-md bg-red-500/10 px-3 py-1.5 text-[12px] text-red-600 dark:text-red-300"
        >
          <span className="min-w-0 flex-1">{error}</span>
          {onDismissError ? (
            <button
              type="button"
              aria-label="Dismiss"
              onClick={onDismissError}
              className="grid size-5 place-items-center rounded hover:bg-content/8"
            >
              <X className="size-3" strokeWidth={2} />
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 gap-5 overflow-y-auto px-4 pb-4 pt-2 max-sm:flex-col">
        <div className="flex min-w-0 flex-1 flex-col gap-4">
          <textarea
            value={title}
            rows={1}
            aria-label="Idea title"
            data-escape-local
            onFocus={() => {
              editingTitle.current = true;
            }}
            onChange={(event) => setTitle(event.target.value)}
            onBlur={() => {
              editingTitle.current = false;
              commitTitle();
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                (event.target as HTMLTextAreaElement).blur();
              } else if (event.key === "Escape") {
                // Escape undoes the edit; a second Escape closes the dialog.
                event.preventDefault();
                setTitle(draftRef.current.title);
                (event.target as HTMLTextAreaElement).blur();
              }
            }}
            className="field-sizing-content w-full resize-none rounded-md border border-transparent bg-transparent px-1 py-0.5 text-[17px] font-semibold leading-snug text-content outline-none hover:border-content/10 focus:border-content/25"
          />

          <LinkBadges card={card} bridges={bridges} sourceUrl={sourceUrl} />

          {board.labels.length > 0 ? (
            <section className="flex flex-wrap gap-1.5" aria-label="Labels">
              {board.labels.map((label) => {
                const on = card.labelIds.includes(label.id);
                return (
                  <button
                    key={label.id}
                    type="button"
                    aria-pressed={on}
                    onClick={() => toggleLabel(label.id)}
                    className={`rounded-md px-2 py-0.5 text-[11.5px] font-medium transition-opacity ${LABEL_STYLES[label.color]} ${
                      on ? "" : "opacity-35 hover:opacity-70"
                    }`}
                  >
                    {label.name}
                  </button>
                );
              })}
            </section>
          ) : null}

          <section className="flex flex-col gap-1.5">
            <h3 className="text-[11px] font-medium uppercase tracking-wide text-content/45">
              Description
            </h3>
            {editingDescription ? (
              <>
                <textarea
                  value={description}
                  autoFocus={card.description.trim() !== ""}
                  placeholder="Write the idea out. Markdown works."
                  aria-label="Description"
                  data-escape-local
                  onChange={(event) => setDescription(event.target.value)}
                  // Saves but stays open, so nothing below moves under the pointer.
                  onBlur={commitDescription}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      setDescription(draftRef.current.description);
                      if (draftRef.current.description.trim()) setEditingDescription(false);
                      else (event.target as HTMLTextAreaElement).blur();
                    }
                  }}
                  className="min-h-32 w-full resize-y rounded-md border border-content/10 bg-content/[0.03] px-2.5 py-2 text-[13px] leading-relaxed text-content outline-none placeholder:text-content/35 focus:border-content/25"
                />
                {description.trim() ? (
                  <button
                    type="button"
                    onClick={() => {
                      commitDescription();
                      setEditingDescription(false);
                    }}
                    className="self-end rounded px-2 py-0.5 text-[12px] text-content/60 hover:bg-content/8 hover:text-content"
                  >
                    Done
                  </button>
                ) : null}
              </>
            ) : (
              <div
                role="button"
                tabIndex={0}
                title="Edit description"
                onClick={(event) => {
                  if ((event.target as HTMLElement).closest("a")) return;
                  setEditingDescription(true);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") setEditingDescription(true);
                }}
                className="cursor-text rounded-md px-2.5 py-2 text-[13px] hover:bg-content/[0.04]"
              >
                <AgentMarkdown text={card.description} hardBreaks />
              </div>
            )}
          </section>

          <section className="flex flex-col gap-1.5">
            <h3 className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide text-content/45">
              <CheckList className="size-3.5" strokeWidth={1.75} />
              Checklist
              {progress.total ? (
                <span className="ml-1 normal-case tabular-nums">
                  {progress.done}/{progress.total}
                </span>
              ) : null}
            </h3>
            {progress.total ? (
              <div className="h-1 overflow-hidden rounded-full bg-content/10">
                <div
                  className="h-full rounded-full bg-accent transition-[width]"
                  style={{ width: `${(progress.done / progress.total) * 100}%` }}
                />
              </div>
            ) : null}
            <ul className="flex flex-col">
              {card.tasks.map((task) => (
                <li
                  key={task.id}
                  className="group/task flex items-center gap-2 rounded-md px-1 py-1 hover:bg-content/[0.04]"
                >
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={task.done}
                    aria-label={task.text}
                    onClick={() =>
                      save({
                        tasks: draftRef.current.tasks.map((t) =>
                          t.id === task.id ? { ...t, done: !t.done } : t,
                        ),
                      })
                    }
                    className={`grid size-4 shrink-0 place-items-center rounded border ${
                      task.done
                        ? "border-accent bg-accent text-background-base"
                        : "border-content/30 hover:border-content/60"
                    }`}
                  >
                    {task.done ? <Check className="size-3" strokeWidth={2.5} /> : null}
                  </button>
                  <span
                    className={`min-w-0 flex-1 break-words text-[13px] ${
                      task.done ? "text-content/40 line-through" : "text-content"
                    }`}
                  >
                    {task.text}
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove ${task.text}`}
                    onClick={() =>
                      save({ tasks: draftRef.current.tasks.filter((t) => t.id !== task.id) })
                    }
                    className="invisible grid size-6 place-items-center rounded text-content/40 hover:bg-content/8 hover:text-content group-hover/task:visible"
                  >
                    <X className="size-3" strokeWidth={2} />
                  </button>
                </li>
              ))}
            </ul>
            <form
              className="flex items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                addTask();
              }}
            >
              <Plus className="size-3.5 shrink-0 text-content/40" strokeWidth={1.75} />
              <input
                value={newTask}
                onChange={(event) => setNewTask(event.target.value)}
                placeholder="Add a step"
                aria-label="Add a checklist item"
                className="min-w-0 flex-1 bg-transparent py-1 text-[13px] outline-none placeholder:text-content/35"
              />
            </form>
          </section>
        </div>

        <aside className="flex w-56 shrink-0 flex-col gap-4 text-[12px] max-sm:w-full">
          <Field label="Board">
            <select
              value={board.id}
              aria-label="Board"
              onChange={(event) => {
                const target = state.boards.find((b) => b.id === event.target.value);
                if (target?.lists[0]) onMove(target.lists[0].id);
              }}
              className="w-full rounded-md border border-stroke bg-transparent px-2 py-1 text-[12px] text-content outline-none focus:border-content/40"
            >
              {state.boards.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.title}
                </option>
              ))}
            </select>
          </Field>

          <Field label="List">
            <select
              value={card.listId}
              aria-label="List"
              onChange={(event) => onMove(event.target.value)}
              className="w-full rounded-md border border-stroke bg-transparent px-2 py-1 text-[12px] text-content outline-none focus:border-content/40"
            >
              {board.lists.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.title}
                </option>
              ))}
            </select>
          </Field>

          <Field label="Project">
            <div className="flex items-center gap-1">
              <SearchableProjectPicker
                cwd={card.project ?? "~"}
                recents={recents}
                mode="move"
                actionLabel="Link this idea to a project"
                buttonClassName="px-1.5"
                onSelectProject={(project) => save({ project })}
              />
              {card.project ? (
                <button
                  type="button"
                  onClick={() => save({ project: null })}
                  className="rounded px-1.5 py-1 text-content/50 hover:bg-content/8 hover:text-content"
                >
                  Clear
                </button>
              ) : null}
            </div>
            {card.project ? null : (
              <p className="text-[11px] text-content/40">Not about a project.</p>
            )}
          </Field>

          <Field label="Due" icon={<Calendar className="size-3.5" strokeWidth={1.75} />}>
            {card.dueAt === null && !pickingDue ? (
              // An empty date input in WebKit shows today's date in grey,
              // which reads as a due date that was never set.
              <button
                type="button"
                onClick={() => setPickingDue(true)}
                className="self-start rounded px-1.5 py-1 text-[12px] text-content/50 hover:bg-content/8 hover:text-content"
              >
                Add a due date
              </button>
            ) : (
              <div className="flex items-center gap-1">
                <input
                  type="date"
                  autoFocus={card.dueAt === null}
                  value={dateInputValue(card.dueAt)}
                  aria-label="Due date"
                  onChange={(event) =>
                    save({ dueAt: parseDateInput(event.target.value) })
                  }
                  onBlur={() => setPickingDue(false)}
                  className="min-w-0 flex-1 rounded-md border border-stroke bg-transparent px-2 py-1 text-[12px] text-content outline-none focus:border-content/40"
                />
                {card.dueAt !== null ? (
                  <button
                    type="button"
                    onClick={() => save({ dueAt: null })}
                    className="rounded px-1.5 py-1 text-content/50 hover:bg-content/8 hover:text-content"
                  >
                    Clear
                  </button>
                ) : null}
              </div>
            )}
          </Field>

          <Field label="Labels" icon={<Tag className="size-3.5" strokeWidth={1.75} />}>
            {editingLabels ? (
              <LabelEditor
                labels={board.labels}
                onSave={onSaveLabel}
                onDelete={onDeleteLabel}
                onDone={() => setEditingLabels(false)}
              />
            ) : (
              <button
                type="button"
                onClick={() => setEditingLabels(true)}
                className="self-start rounded px-1.5 py-1 text-content/60 hover:bg-content/8 hover:text-content"
              >
                {board.labels.length ? "Edit labels" : "Create a label"}
              </button>
            )}
          </Field>

          {bridges ? <SendTo bridges={bridges} card={card} /> : null}

          <div className="mt-auto flex flex-col gap-2 border-t border-stroke pt-3">
            <p className="text-[11px] leading-relaxed text-content/40">
              Added {time(card.createdAt)}
              {card.updatedAt !== card.createdAt ? ` · edited ${time(card.updatedAt)}` : ""}
            </p>
            <button
              type="button"
              onClick={() => onArchive(!card.archived)}
              className="self-start rounded px-1.5 py-1 text-content/60 hover:bg-content/8 hover:text-content"
            >
              {card.archived ? "Put back on the board" : "Archive"}
            </button>
            {confirmDelete ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={onDelete}
                  className="rounded-md bg-red-500/90 px-2.5 py-1 text-[12px] font-medium text-white hover:bg-red-500"
                >
                  Delete idea
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="rounded-md px-2 py-1 text-content/60 hover:bg-content/8 hover:text-content"
                >
                  Keep
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="flex items-center gap-1.5 self-start rounded px-1.5 py-1 text-content/50 hover:bg-red-500/10 hover:text-red-500"
              >
                <Trash2 className="size-3.5" strokeWidth={1.75} />
                Delete
              </button>
            )}
          </div>
        </aside>
      </div>
    </Modal>
  );
}

function LinkBadges({
  card,
  bridges,
  sourceUrl,
}: {
  card: IdeaCard;
  bridges?: IdeaBridges;
  sourceUrl: string | null;
}) {
  const irgat = card.assignedIrgatId
    ? (bridges?.irgats.find((i) => i.id === card.assignedIrgatId)?.name ?? "An Irgat")
    : null;
  if (!sourceUrl && !irgat && !card.sessionId) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
      {sourceUrl ? (
        <button
          type="button"
          title={sourceUrl}
          onClick={() => void openUrl(sourceUrl).catch(() => undefined)}
          className="max-w-full truncate rounded-md bg-content/[0.06] px-2 py-0.5 text-content/70 hover:bg-content/10 hover:text-content"
        >
          ↗ {sourceHost(sourceUrl)}
          {card.sourceAuthor ? ` · ${card.sourceAuthor}` : ""}
        </button>
      ) : null}
      {irgat ? (
        <span className="rounded-md bg-accent/10 px-2 py-0.5 text-accent">
          {irgat} is on it
        </span>
      ) : null}
      {card.sessionId && bridges?.onOpenChat ? (
        <button
          type="button"
          onClick={() => bridges.onOpenChat?.(card.sessionId!)}
          className="rounded-md px-2 py-0.5 text-accent hover:bg-accent/10"
        >
          Open chat
        </button>
      ) : null}
    </div>
  );
}

type Picking = null | "research" | "task" | "kanban";

/** One-click hand-offs: an Irgat chat, a Kanban card, an Irgat task, a note. */
function SendTo({ bridges, card }: { bridges: IdeaBridges; card: IdeaCard }) {
  const [picking, setPicking] = useState<Picking>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [boards, setBoards] = useState<{ project: string; title: string }[] | null>(null);

  const run = async (work: () => Promise<string>) => {
    setPicking(null);
    setBusy(true);
    setNotice(null);
    try {
      setNotice(await work());
    } catch (err: unknown) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const pick = (next: Picking) => {
    setNotice(null);
    setPicking((current) => (current === next ? null : next));
    if (next === "kanban" && boards === null)
      void bridges.loadKanbanBoards().then(setBoards, () => setBoards([]));
  };

  const action = (label: string, onClick: () => void, disabled = false) => (
    <button
      type="button"
      data-abx-idea-action
      disabled={busy || disabled}
      onClick={onClick}
      className="rounded-md border border-stroke px-2 py-1 text-left text-[12px] text-content/80 hover:bg-content/5 hover:text-content disabled:opacity-40"
    >
      {label}
    </button>
  );

  const options =
    picking === "kanban"
      ? (boards ?? []).map((b) => ({ id: b.project, name: b.title }))
      : picking
        ? bridges.irgats
        : [];

  return (
    <Field label="Send to">
      <div className="flex flex-col gap-1">
        {bridges.onResearch
          ? action("Research with Irgat", () => pick("research"), bridges.irgats.length === 0)
          : null}
        {card.sessionId && bridges.onOpenChat
          ? action("Open chat", () => bridges.onOpenChat?.(card.sessionId!))
          : null}
        {action("Promote to Kanban", () => pick("kanban"))}
        {action("+ Irgat Task", () => pick("task"), bridges.irgats.length === 0)}
        {action("Save as Note", () => void run(bridges.onSaveNote))}
      </div>
      {picking ? (
        <div
          role="menu"
          aria-label={picking === "kanban" ? "Pick a board" : "Pick an Irgat"}
          className="flex max-h-48 flex-col overflow-y-auto rounded-md border border-stroke p-1"
        >
          {picking === "kanban" && boards === null ? (
            <p className="px-2 py-1 text-content/45">Loading boards…</p>
          ) : null}
          {options.length === 0 && (picking !== "kanban" || boards !== null) ? (
            <p className="px-2 py-1 text-content/45">Nothing to pick yet.</p>
          ) : null}
          {options.map((option) => (
            <button
              key={option.id}
              type="button"
              role="menuitem"
              onClick={() =>
                void run(() =>
                  picking === "research"
                    ? bridges.onResearch!(option.id)
                    : picking === "task"
                      ? bridges.onIrgatTask(option.id)
                      : bridges.onPromote(option.id),
                )
              }
              className="truncate rounded px-2 py-1 text-left text-[12px] text-content hover:bg-content/8"
            >
              {option.name}
            </button>
          ))}
        </div>
      ) : null}
      {notice ? (
        <p role="status" className="text-[11.5px] text-content/60">
          {notice}
        </p>
      ) : null}
    </Field>
  );
}

function Field({
  label,
  icon,
  children,
}: {
  label: string;
  icon?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide text-content/45">
        {icon}
        {label}
      </span>
      {children}
    </div>
  );
}

const nextColor = (count: number): LabelColor =>
  LABEL_COLORS[(count * 2) % LABEL_COLORS.length];

function LabelEditor({
  labels,
  onSave,
  onDelete,
  onDone,
}: {
  labels: IdeaLabel[];
  onSave: (label: IdeaLabel) => Promise<IdeaLabel | null>;
  onDelete: (id: string) => void;
  onDone: () => void;
}) {
  const [draft, setDraft] = useState<IdeaLabel>(() => ({
    id: newIdeaId(),
    name: "",
    color: nextColor(labels.length),
  }));
  const create = async () => {
    if (!draft.name.trim()) return true;
    const saved = await onSave({ ...draft, name: draft.name.trim() });
    if (saved) setDraft({ id: newIdeaId(), name: "", color: nextColor(labels.length + 1) });
    return Boolean(saved);
  };
  return (
    <div className="flex flex-col gap-2 rounded-md border border-stroke p-2">
      {labels.map((label) => (
        <LabelRow key={label.id} label={label} onSave={onSave} onDelete={onDelete} />
      ))}
      <form
        className="flex flex-col gap-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <div className="flex items-center gap-1">
          <input
            value={draft.name}
            onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            placeholder="New label"
            aria-label="New label name"
            className="min-w-0 flex-1 rounded-md border border-stroke bg-transparent px-2 py-1 text-[12px] outline-none placeholder:text-content/35 focus:border-content/40"
          />
          <button
            type="submit"
            disabled={!draft.name.trim()}
            className="rounded-md bg-content/8 px-2 py-1 text-[12px] text-content hover:bg-content/12 disabled:opacity-40"
          >
            Add
          </button>
        </div>
        <ColorPicker
          value={draft.color}
          onChange={(color) => setDraft({ ...draft, color })}
        />
      </form>
      <button
        type="button"
        // A name typed but not added yet is added, not lost.
        onClick={() => void create().then((ok) => ok && onDone())}
        className="self-end rounded px-1.5 py-0.5 text-content/60 hover:bg-content/8 hover:text-content"
      >
        Done
      </button>
    </div>
  );
}

function LabelRow({
  label,
  onSave,
  onDelete,
}: {
  label: IdeaLabel;
  onSave: (label: IdeaLabel) => Promise<IdeaLabel | null>;
  onDelete: (id: string) => void;
}) {
  const [name, setName] = useState(label.name);
  useEffect(() => setName(label.name), [label.name]);
  // The name being typed wins over the one saved, so a color click right
  // after a rename never brings the old name back.
  const currentName = () => name.trim() || label.name;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1">
        <input
          value={name}
          aria-label={`Label ${label.name}`}
          onChange={(event) => setName(event.target.value)}
          onBlur={() => {
            if (!name.trim()) setName(label.name);
            else if (name !== label.name) void onSave({ ...label, name: currentName() });
          }}
          className={`min-w-0 flex-1 rounded-md px-2 py-0.5 text-[12px] font-medium outline-none ${LABEL_STYLES[label.color]}`}
        />
        <button
          type="button"
          aria-label={`Delete label ${label.name}`}
          onClick={() => onDelete(label.id)}
          className="grid size-6 place-items-center rounded text-content/40 hover:bg-content/8 hover:text-red-500"
        >
          <Trash2 className="size-3" strokeWidth={1.75} />
        </button>
      </div>
      <ColorPicker
        value={label.color}
        onChange={(color) => void onSave({ ...label, name: currentName(), color })}
      />
    </div>
  );
}

function ColorPicker({
  value,
  onChange,
}: {
  value: LabelColor;
  onChange: (color: LabelColor) => void;
}) {
  return (
    <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Label color">
      {LABEL_COLORS.map((color) => (
        <button
          key={color}
          type="button"
          role="radio"
          aria-checked={value === color}
          aria-label={color}
          onClick={() => onChange(color)}
          className={`size-4 rounded-full ${LABEL_SWATCHES[color]} ${
            value === color ? "ring-2 ring-content/70 ring-offset-1 ring-offset-background-base" : ""
          }`}
        />
      ))}
    </div>
  );
}
