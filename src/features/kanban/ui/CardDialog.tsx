import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Modal } from "../../../shared/ui/Modal";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import { Archive, Check, Clock, CornerDownRight, Play, Plus, Trash2, X } from "../../../shared/ui/icons";
import { AgentMarkdown } from "../../sessions/ui/AgentMarkdown";
import { MarkdownSourceEditor } from "../../sessions/ui/MarkdownSourceEditor";
import { useMarkdownMode } from "../../sessions/ui/MarkdownModeToggle";
import {
  KANBAN_PRIORITIES,
  KANBAN_PRIORITY_LABEL,
  MAX_CARD_LABELS,
  MAX_CARD_TITLE,
  normalizeCardLabels,
  type KanbanCard,
  type KanbanCardInput,
  type KanbanCardMeta,
  type KanbanChecklistItem,
  type KanbanColumn,
} from "../model/kanban";
import {
  irgatLook,
  irgatsView,
  subscribeIrgats,
} from "../../irgats/model/irgat";
import { formatCardTime, dueAtFromDate, dueDateValue } from "./cardTime";
import { parseCardBrief, type CardBrief, type CardLinks } from "../model/cardLinks";

const SAVE_DELAY = 500;
/** Mirrors the store's checklist cap. */
const CHECKLIST_MAX = 50;

type Props = {
  card: KanbanCard;
  columns: readonly KanbanColumn[];
  project: string;
  onSave: (input: KanbanCardInput) => void;
  onMove: (columnId: string) => void;
  onDelete: () => void;
  onClose: () => void;
  /**
   * Rendered under the metadata, for the linked agent session. Given a
   * function, it receives `flush` so a run reads the edits the user just made.
   */
  children?: ReactNode | ((api: { flush: () => void }) => ReactNode);
  /** Its parent, sub-tasks and blockers on this board. */
  links?: CardLinks;
  /** Sets what the card is a sub-task of and which cards it waits on. */
  onRelate?: (parentId: string | null, blockedBy: string[]) => void;
  onClearBrief?: () => void;
  /** Opens another card from this board in the dialog. */
  onOpenCard?: (cardId: string) => void;
  /** Sets the card's Irgat, priority, due date, checklist or archive state. */
  onSetMeta?: (meta: KanbanCardMeta) => void;
  /** Starts a chat under an Irgat to get this card done. */
  onRunWithIrgat?: (irgatId: string) => void;
};


export function CardDialog({
  card,
  columns,
  project,
  onSave,
  onMove,
  onDelete,
  onClose,
  children,
  links,
  onRelate,
  onClearBrief,
  onOpenCard,
  onSetMeta,
  onRunWithIrgat,
}: Props) {
  const brief = parseCardBrief(card.brief);
  const [title, setTitle] = useState(card.title);
  const [notes, setNotes] = useState(card.notes);
  const [labels, setLabels] = useState(card.labels);
  const [mode, setMode] = useMarkdownMode(`kanban:${card.id}`, card.notes ? "preview" : "source");
  const timer = useRef<number | null>(null);
  const latest = useRef({ title, notes, labels });
  latest.current = { title, notes, labels };
  /** Fields the user changed since the store last heard about them. */
  const dirty = useRef({ title: false, notes: false, labels: false });
  const saved = useRef({ title: card.title, notes: card.notes, labels: card.labels });
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const columnFieldId = useId();
  const roster = useSyncExternalStore(subscribeIrgats, irgatsView);
  const irgats = roster.map((irgat) => ({
    id: irgat.id,
    ...irgatLook(irgat),
  }));
  const assignee = irgats.find((irgat) => irgat.id === card.assigneeIrgatId);

  const flush = () => {
    if (timer.current != null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    const next = latest.current;
    const before = saved.current;
    const changed =
      next.title.trim() !== before.title ||
      next.notes !== before.notes ||
      next.labels.join("\n") !== before.labels.join("\n");
    dirty.current = { title: false, notes: false, labels: false };
    if (!changed) return;
    saved.current = { ...next, title: next.title.trim() };
    onSaveRef.current({
      id: card.id,
      title: next.title.trim() || "Untitled",
      notes: next.notes,
      labels: next.labels,
    });
  };
  const flushRef = useRef(flush);
  flushRef.current = flush;

  useEffect(() => () => flushRef.current(), []);

  // An agent (`kanban.update`) or another window may change this card while
  // the dialog is open. Fields the user is not editing follow along, so a
  // blur or a close never writes stale text over the agent's work.
  useEffect(() => {
    const pending = dirty.current;
    if (!pending.title && card.title !== saved.current.title) {
      saved.current = { ...saved.current, title: card.title };
      setTitle(card.title);
    }
    if (!pending.notes && card.notes !== saved.current.notes) {
      saved.current = { ...saved.current, notes: card.notes };
      setNotes(card.notes);
    }
    const key = card.labels.join("\n");
    if (!pending.labels && key !== saved.current.labels.join("\n")) {
      saved.current = { ...saved.current, labels: card.labels };
      setLabels(card.labels);
    }
  }, [card.title, card.notes, card.labels]);

  const schedule = () => {
    if (timer.current != null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => flushRef.current(), SAVE_DELAY);
  };

  const close = () => {
    flush();
    onClose();
  };

  return (
    <Modal title="Card" size="md" minimalHeader fitViewport onClose={close}>
      <div className="flex flex-col gap-3 px-4 pt-4 pb-4" data-kanban-card-dialog>
        <input
          aria-label="Card title"
          value={title}
          maxLength={MAX_CARD_TITLE}
          autoFocus={!card.title || card.title === "Untitled"}
          onChange={(event) => {
            dirty.current.title = true;
            setTitle(event.target.value.replace(/\s*\n\s*/g, " "));
            schedule();
          }}
          onBlur={flush}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              flush();
            }
          }}
          placeholder="Card title"
          spellCheck={false}
          className="mr-9 w-[calc(100%-2.25rem)] border-0 bg-transparent text-[16px] font-semibold leading-tight text-content outline-none placeholder:text-content/30"
        />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12px] text-content/50">
          <label htmlFor={columnFieldId} className="sr-only">
            Column
          </label>
          <select
            id={columnFieldId}
            value={card.columnId}
            onChange={(event) => onMove(event.target.value)}
            className="h-6.5 rounded-md border border-content/10 bg-transparent px-1.5 text-[12px] text-content/80 outline-none hover:border-content/25 focus-visible:ring-2 focus-visible:ring-accent"
          >
            {columns.map((column) => (
              <option key={column.id} value={column.id}>
                {column.title}
              </option>
            ))}
          </select>
          <span title={new Date(card.createdAt).toLocaleString()}>
            Created {formatCardTime(card.createdAt)}
          </span>
          <span aria-hidden>·</span>
          <span title={new Date(card.updatedAt).toLocaleString()}>
            Updated {formatCardTime(card.updatedAt)}
          </span>
        </div>
        <LabelsEditor
          labels={labels}
          onChange={(next) => {
            dirty.current.labels = true;
            setLabels(next);
            latest.current = { ...latest.current, labels: next };
            flushRef.current();
          }}
        />
        {onSetMeta ? (
          <CardMetaPanel
            card={card}
            irgats={irgats}
            assignee={assignee}
            onSetMeta={onSetMeta}
            onRunWithIrgat={
              onRunWithIrgat
                ? (irgatId) => {
                    // The brief carries the notes, so it reads the newest text.
                    flushRef.current();
                    onRunWithIrgat(irgatId);
                  }
                : undefined
            }
          />
        ) : null}
        {onSetMeta ? (
          <ChecklistPanel
            items={card.checklist ?? []}
            onChange={(checklist) => onSetMeta({ checklist })}
          />
        ) : null}
        {typeof children === "function"
          ? children({ flush: () => flushRef.current() })
          : children}
        <BriefPanel brief={brief} onClear={onClearBrief} />
        {onRelate ? (
          <RelationsPanel
            card={card}
            columns={columns}
            links={links}
            onRelate={onRelate}
            onOpenCard={onOpenCard}
          />
        ) : null}
        <div className="flex flex-col rounded-lg border border-content/10">
          <div
            role="tablist"
            aria-label="Notes view"
            className="flex h-8 items-stretch gap-4 border-b border-content/10 px-3"
          >
            <span className="mr-auto self-center text-[11px] text-content/45">Notes</span>
            {(["preview", "source"] as const).map((value) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={mode === value}
                onClick={() => setMode(value)}
                className={`border-b text-[12px] ${
                  mode === value
                    ? "border-content text-content"
                    : "border-transparent text-content/45 hover:text-content/80"
                }`}
              >
                {value === "preview" ? "Preview" : "Write"}
              </button>
            ))}
          </div>
          <div className="max-h-[46vh] min-h-[180px] overflow-y-auto">
            {mode === "source" ? (
              <MarkdownSourceEditor
                label="Card notes"
                value={notes}
                lineNumbers={false}
                className="min-h-[180px]"
                placeholder="Add context, acceptance criteria, links… Markdown works."
                onChange={(next) => {
                  dirty.current.notes = true;
                  setNotes(next);
                  schedule();
                }}
                onBlur={flush}
              />
            ) : notes.trim() ? (
              <div className="px-3 py-2.5">
                <AgentMarkdown text={notes} cwd={project} hardBreaks />
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setMode("source")}
                className="h-full min-h-[180px] w-full px-3 py-2.5 text-left text-[13px] text-content/40 hover:text-content/60"
              >
                No notes yet. Click to write some.
              </button>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <SecondaryButton danger onClick={onDelete}>
            <Trash2 className="size-3.5" strokeWidth={1.75} />
            Delete card
          </SecondaryButton>
          {onSetMeta ? (
            <SecondaryButton onClick={() => onSetMeta({ archived: !card.archived })}>
              <Archive className="size-3.5" strokeWidth={1.75} />
              {card.archived ? "Restore card" : "Archive card"}
            </SecondaryButton>
          ) : null}
          <span className="ml-auto text-[11px] text-content/35">Changes save automatically</span>
        </div>
      </div>
    </Modal>
  );
}

const FIELD =
  "h-6.5 min-w-0 max-w-full rounded-md border border-content/10 bg-transparent px-1.5 text-[12px] text-content/80 outline-none hover:border-content/25 focus-visible:ring-2 focus-visible:ring-accent";

/**
 * Who the card is for, how urgent, when it is due, and a way to get it done:
 * the fields the board shows as badges on the card.
 */
function CardMetaPanel({
  card,
  irgats,
  assignee,
  onSetMeta,
  onRunWithIrgat,
}: {
  card: KanbanCard;
  irgats: readonly { id: string; name: string; color: string }[];
  assignee?: { id: string; name: string };
  onSetMeta: (meta: KanbanCardMeta) => void;
  onRunWithIrgat?: (irgatId: string) => void;
}) {
  const irgatFieldId = useId();
  const priorityFieldId = useId();
  const dueFieldId = useId();
  return (
    <section
      aria-label="Card details"
      data-kanban-card-meta
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-content/10 px-3 py-2.5 text-[12px] text-content/60"
    >
      {irgats.length ? (
        <label htmlFor={irgatFieldId} className="flex min-w-0 items-center gap-1.5">
          <span className="text-[11px] text-content/45">Irgat</span>
          <select
            id={irgatFieldId}
            value={assignee?.id ?? ""}
            onChange={(event) => onSetMeta({ assigneeIrgatId: event.target.value })}
            className={FIELD}
          >
            <option value="">Unassigned</option>
            {irgats.map((irgat) => (
              <option key={irgat.id} value={irgat.id}>
                {irgat.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <label htmlFor={priorityFieldId} className="flex min-w-0 items-center gap-1.5">
        <span className="text-[11px] text-content/45">Priority</span>
        <select
          id={priorityFieldId}
          value={card.priority ?? "normal"}
          onChange={(event) => onSetMeta({ priority: event.target.value })}
          className={FIELD}
        >
          {KANBAN_PRIORITIES.map((priority) => (
            <option key={priority} value={priority}>
              {KANBAN_PRIORITY_LABEL[priority]}
            </option>
          ))}
        </select>
      </label>
      <label htmlFor={dueFieldId} className="flex min-w-0 items-center gap-1.5">
        <span className="text-[11px] text-content/45">Due</span>
        <input
          id={dueFieldId}
          type="date"
          value={dueDateValue(card.dueAt)}
          onChange={(event) => onSetMeta({ dueAt: dueAtFromDate(event.target.value) })}
          className={FIELD}
        />
      </label>
      {card.dueAt ? (
        <button
          type="button"
          aria-label="Clear due date"
          title="Clear the due date"
          onClick={() => onSetMeta({ dueAt: 0 })}
          className="grid size-5 shrink-0 place-items-center rounded text-content/40 hover:bg-content/10 hover:text-content"
        >
          <X className="size-3" strokeWidth={1.75} />
        </button>
      ) : null}
      {onRunWithIrgat ? (
        <button
          type="button"
          disabled={!assignee}
          title={
            assignee
              ? `Start a chat under ${assignee.name} to get this card done`
              : "Assign an Irgat first, then run the card"
          }
          onClick={() => {
            if (assignee) onRunWithIrgat(assignee.id);
          }}
          className="ml-auto inline-flex h-6.5 shrink-0 items-center gap-1.5 rounded-md bg-accent/15 px-2.5 text-[12px] font-medium text-accent hover:bg-accent/25 disabled:cursor-default disabled:opacity-40"
        >
          <Play className="size-3" strokeWidth={2} />
          Run with Irgat
        </button>
      ) : null}
    </section>
  );
}

/** A card's steps, ticked off in the dialog and saved with the card. */
function ChecklistPanel({
  items,
  onChange,
}: {
  items: readonly KanbanChecklistItem[];
  onChange: (items: KanbanChecklistItem[]) => void;
}) {
  const [value, setValue] = useState("");
  const done = items.filter((item) => item.done).length;
  const add = () => {
    const text = value.trim();
    if (!text || items.length >= CHECKLIST_MAX) return;
    setValue("");
    onChange([...items, { id: crypto.randomUUID(), text, done: false }]);
  };
  const toggle = (id: string) =>
    onChange(items.map((item) => (item.id === id ? { ...item, done: !item.done } : item)));
  return (
    <section
      aria-label="Checklist"
      data-kanban-card-checklist-panel
      className="flex flex-col gap-1.5 rounded-lg border border-content/10 px-3 py-2.5"
    >
      <div className="flex items-center gap-2 text-[11px] text-content/45">
        Checklist
        {items.length ? (
          <span className="tabular-nums text-content/60">
            {done}/{items.length}
          </span>
        ) : null}
      </div>
      {items.length ? (
        <ul className="flex flex-col gap-0.5">
          {items.map((item) => (
            <li key={item.id} className="flex min-w-0 items-center gap-1.5 text-[12.5px]">
              <input
                type="checkbox"
                checked={item.done}
                onChange={() => toggle(item.id)}
                aria-label={`${item.done ? "Uncheck" : "Check"} ${item.text}`}
                className="size-3.5 shrink-0 accent-emerald-500"
              />
              <span
                className={`min-w-0 flex-1 truncate ${
                  item.done ? "text-content/40 line-through" : "text-content/85"
                }`}
                title={item.text}
              >
                {item.text}
              </span>
              <button
                type="button"
                aria-label={`Delete checklist item ${item.text}`}
                onClick={() => onChange(items.filter((entry) => entry.id !== item.id))}
                className="grid size-5 shrink-0 place-items-center rounded text-content/35 hover:bg-content/10 hover:text-content"
              >
                <X className="size-3" strokeWidth={1.75} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {items.length < CHECKLIST_MAX ? (
        <div className="flex items-center gap-1.5">
          <input
            value={value}
            aria-label="Add checklist item"
            placeholder="Add a step, then Return"
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                add();
              }
            }}
            spellCheck={false}
            autoComplete="off"
            className="h-6.5 min-w-0 flex-1 rounded-md border border-content/10 bg-transparent px-1.5 text-[12px] text-content outline-none placeholder:text-content/35 hover:border-content/25 focus-visible:ring-2 focus-visible:ring-accent"
          />
          <button
            type="button"
            disabled={!value.trim()}
            onClick={add}
            className="inline-flex h-6.5 shrink-0 items-center gap-1 rounded-md border border-content/10 px-2 text-[11.5px] text-content/70 hover:border-content/25 hover:bg-content/8 hover:text-content disabled:opacity-40"
          >
            <Plus className="size-3" strokeWidth={2} />
            Add
          </button>
        </div>
      ) : null}
    </section>
  );
}

function LabelsEditor({
  labels,
  onChange,
}: {
  labels: string[];
  onChange: (labels: string[]) => void;
}) {
  const [value, setValue] = useState("");
  const add = (input = value) => {
    const next = normalizeCardLabels([...labels, input]);
    setValue("");
    if (next.join("\n") !== labels.join("\n")) onChange(next);
  };
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5" role="group" aria-label="Labels">
      <span className="mr-0.5 text-[11px] text-content/45">Labels</span>
      {labels.map((label) => (
        <span
          key={label}
          className="inline-flex h-6 max-w-48 items-center gap-1 rounded-md bg-content/8 pl-2 pr-1 text-[11px] text-content/70"
        >
          <span className="truncate">{label}</span>
          <button
            type="button"
            title={`Remove ${label}`}
            aria-label={`Remove label ${label}`}
            onClick={() => onChange(labels.filter((item) => item !== label))}
            className="grid size-4 shrink-0 place-items-center rounded text-content/40 hover:bg-content/10 hover:text-content"
          >
            <X className="size-2.5" strokeWidth={1.75} />
          </button>
        </span>
      ))}
      {labels.length < MAX_CARD_LABELS ? (
        <input
          value={value}
          onChange={(event) => {
            const next = event.target.value;
            if (next.endsWith(",")) add(next.slice(0, -1));
            else setValue(next);
          }}
          onBlur={() => {
            if (value.trim()) add();
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === ",") {
              event.preventDefault();
              add();
              return;
            }
            if (event.key === "Backspace" && !value && labels.length > 0) {
              onChange(labels.slice(0, -1));
            }
          }}
          aria-label="Add label"
          placeholder={labels.length ? "Add label…" : "Add a label, like bug or p1…"}
          spellCheck={false}
          autoComplete="off"
          className="h-6 min-w-20 flex-1 border-0 bg-transparent px-1 text-[11px] text-content outline-none placeholder:text-content/35"
        />
      ) : null}
    </div>
  );
}

function BriefPanel({ brief, onClear }: { brief: CardBrief | null; onClear?: () => void }) {
  if (!brief) return null;
  const row = "flex min-w-0 gap-2 text-[12.5px] leading-snug";
  const key = "w-24 shrink-0 text-[11.5px] text-content/45";
  return (
    <section
      aria-label="Brief"
      data-kanban-brief
      className="flex flex-col gap-1.5 rounded-lg border border-content/10 px-3 py-2.5"
    >
      <div className="flex items-center">
        <span className="text-[11px] text-content/45">Brief, kept by the agents working on it</span>
        {onClear ? (
          <button
            type="button"
            onClick={onClear}
            className="ml-auto rounded px-1.5 py-0.5 text-[11px] text-content/40 hover:bg-content/10 hover:text-content"
          >
            Clear
          </button>
        ) : null}
      </div>
      {brief.goal ? (
        <div className={row}>
          <span className={key}>Goal</span>
          <span className="min-w-0 text-content/85">{brief.goal}</span>
        </div>
      ) : null}
      {brief.now ? (
        <div className={row}>
          <span className={key}>Now</span>
          <span className="min-w-0 text-content/85">{brief.now}</span>
        </div>
      ) : null}
      {brief.questions?.length ? (
        <div className={row}>
          <span className={key}>Open questions</span>
          <ul className="min-w-0 list-disc pl-4 text-sky-300/90">
            {brief.questions.map((item, index) => (
              <li key={`${index}-${item}`}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {brief.assumptions?.length ? (
        <div className={row}>
          <span className={key}>Assumptions</span>
          <ul className="min-w-0 list-disc pl-4 text-content/70">
            {brief.assumptions.map((item, index) => (
              <li key={`${index}-${item}`}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

function RelationsPanel({
  card,
  columns,
  links,
  onRelate,
  onOpenCard,
}: {
  card: KanbanCard;
  columns: readonly KanbanColumn[];
  links?: CardLinks;
  onRelate: (parentId: string | null, blockedBy: string[]) => void;
  onOpenCard?: (cardId: string) => void;
}) {
  const parentFieldId = useId();
  const blockerFieldId = useId();
  const cards = columns.flatMap((column) => column.cards);
  const parentOf = new Map(cards.map((item) => [item.id, item.parentId ?? null]));
  // A card can't sit under itself or under one of its own sub-tasks.
  const below = (candidate: string) => {
    let at: string | null = candidate;
    for (let depth = 0; at && depth < 32; depth++) {
      if (at === card.id) return true;
      at = parentOf.get(at) ?? null;
    }
    return false;
  };
  const parentChoices = cards.filter((item) => item.id !== card.id && !below(item.id));
  const blockedBy = card.blockedBy ?? [];
  const blockers = links?.blockers ?? [];
  /**
   * Whether a card is already waiting on this one, directly or through others:
   * picking it would close a loop nothing could ever finish.
   */
  const waitsOnThis = (candidate: string): boolean => {
    const blockersOf = new Map(cards.map((item) => [item.id, item.blockedBy ?? []]));
    const seen = new Set<string>();
    const pending = [...(blockersOf.get(candidate) ?? [])];
    while (pending.length) {
      const id = pending.pop()!;
      if (id === card.id) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      pending.push(...(blockersOf.get(id) ?? []));
    }
    return false;
  };
  const blockerChoices = cards.filter(
    (item) =>
      item.id !== card.id && !blockedBy.includes(item.id) && !waitsOnThis(item.id),
  );
  const parentId = card.parentId && cards.some((item) => item.id === card.parentId) ? card.parentId : "";
  const select =
    "h-6.5 min-w-0 max-w-full rounded-md border border-content/10 bg-transparent px-1.5 text-[12px] text-content/80 outline-none hover:border-content/25 focus-visible:ring-2 focus-visible:ring-accent";
  const chip =
    "inline-flex h-6 max-w-56 items-center gap-1 rounded-md pl-2 pr-1 text-[11px]";
  return (
    <section
      aria-label="Sub-tasks and order"
      data-kanban-relations
      className="flex flex-col gap-2 text-[12px] text-content/60"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <label htmlFor={parentFieldId} className="flex shrink-0 items-center gap-1 text-[11px] text-content/45">
          <CornerDownRight className="size-3" strokeWidth={1.75} />
          Sub-task of
        </label>
        <select
          id={parentFieldId}
          value={parentId}
          onChange={(event) => onRelate(event.target.value || null, blockedBy)}
          className={select}
        >
          <option value="">Nothing, it stands on its own</option>
          {parentChoices.map((item) => (
            <option key={item.id} value={item.id}>
              {item.title}
            </option>
          ))}
        </select>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <label htmlFor={blockerFieldId} className="flex shrink-0 items-center gap-1 text-[11px] text-content/45">
          <Clock className="size-3" strokeWidth={1.75} />
          Waits on
        </label>
        {blockers.map((blocker) => {
          const open = links?.waitingOn.some((item) => item.id === blocker.id);
          return (
            <span
              key={blocker.id}
              className={`${chip} ${open ? "bg-amber-500/12 text-amber-300" : "bg-emerald-500/12 text-emerald-300"}`}
              title={open ? "Not done yet" : "Done"}
            >
              {open ? null : <Check className="size-3 shrink-0" strokeWidth={2} />}
              {onOpenCard ? (
                <button
                  type="button"
                  onClick={() => onOpenCard(blocker.id)}
                  className="min-w-0 truncate hover:underline"
                >
                  {blocker.title}
                </button>
              ) : (
                <span className="min-w-0 truncate">{blocker.title}</span>
              )}
              <button
                type="button"
                aria-label={`Stop waiting on ${blocker.title}`}
                onClick={() =>
                  onRelate(
                    parentId || null,
                    blockedBy.filter((id) => id !== blocker.id),
                  )
                }
                className="grid size-4 shrink-0 place-items-center rounded opacity-60 hover:bg-content/10 hover:opacity-100"
              >
                <X className="size-2.5" strokeWidth={1.75} />
              </button>
            </span>
          );
        })}
        {blockerChoices.length && blockedBy.length < 12 ? (
          <select
            id={blockerFieldId}
            value=""
            onChange={(event) => {
              if (event.target.value)
                onRelate(parentId || null, [...blockedBy, event.target.value]);
            }}
            className={select}
          >
            <option value="">{blockers.length ? "Add another…" : "Nothing. Pick a card it waits on…"}</option>
            {blockerChoices.map((item) => (
              <option key={item.id} value={item.id}>
                {item.title}
              </option>
            ))}
          </select>
        ) : null}
      </div>
      {links?.children.length ? (
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-[11px] text-content/45">
            Sub-tasks · {links.childrenDone} of {links.children.length} done
          </span>
          <ul className="flex flex-col gap-0.5">
            {links.children.map((child) => {
              const done = links.childrenDone > 0 && isDoneIn(columns, child);
              return (
                <li key={child.id} className="flex min-w-0 items-center gap-1.5">
                  <span
                    aria-hidden
                    className={`grid size-3.5 shrink-0 place-items-center rounded-[3px] border ${
                      done ? "border-emerald-400 bg-emerald-400 text-background-base" : "border-content/30"
                    }`}
                  >
                    {done ? <Check className="size-2.5" strokeWidth={2.5} /> : null}
                  </span>
                  {onOpenCard ? (
                    <button
                      type="button"
                      onClick={() => onOpenCard(child.id)}
                      className={`min-w-0 truncate text-left hover:underline ${done ? "text-content/45 line-through" : "text-content/80"}`}
                    >
                      {child.title}
                    </button>
                  ) : (
                    <span className="min-w-0 truncate">{child.title}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

function isDoneIn(columns: readonly KanbanColumn[], card: KanbanCard): boolean {
  const done =
    columns.find((column) => column.title.trim().toLowerCase() === "done") ??
    columns[columns.length - 1];
  return !!done && card.columnId === done.id;
}
