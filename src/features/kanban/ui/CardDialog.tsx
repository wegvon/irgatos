import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Modal } from "../../../shared/ui/Modal";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import { Check, Clock, CornerDownRight, Trash2, X } from "../../../shared/ui/icons";
import { AgentMarkdown } from "../../sessions/ui/AgentMarkdown";
import { MarkdownSourceEditor } from "../../sessions/ui/MarkdownSourceEditor";
import { useMarkdownMode } from "../../sessions/ui/MarkdownModeToggle";
import {
  MAX_CARD_LABELS,
  MAX_CARD_TITLE,
  normalizeCardLabels,
  type KanbanCard,
  type KanbanCardInput,
  type KanbanColumn,
} from "../model/kanban";
import { formatCardTime } from "./cardTime";
import { parseCardBrief, type CardBrief, type CardLinks } from "../model/cardLinks";

const SAVE_DELAY = 500;

type Props = {
  card: KanbanCard;
  columns: readonly KanbanColumn[];
  project: string;
  onSave: (input: KanbanCardInput) => void;
  onMove: (columnId: string) => void;
  onDelete: () => void;
  onClose: () => void;
  /** Rendered under the metadata, for the linked agent session. */
  children?: ReactNode;
  /** Its parent, sub-tasks and blockers on this board. */
  links?: CardLinks;
  /** Sets what the card is a sub-task of and which cards it waits on. */
  onRelate?: (parentId: string | null, blockedBy: string[]) => void;
  onClearBrief?: () => void;
  /** Opens another card from this board in the dialog. */
  onOpenCard?: (cardId: string) => void;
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
}: Props) {
  const brief = parseCardBrief(card.brief);
  const [title, setTitle] = useState(card.title);
  const [notes, setNotes] = useState(card.notes);
  const [labels, setLabels] = useState(card.labels);
  const [mode, setMode] = useMarkdownMode(`kanban:${card.id}`, card.notes ? "preview" : "source");
  const timer = useRef<number | null>(null);
  const latest = useRef({ title, notes, labels });
  latest.current = { title, notes, labels };
  const saved = useRef({ title: card.title, notes: card.notes, labels: card.labels });
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const columnFieldId = useId();

  const flush = () => {
    if (timer.current != null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    const next = latest.current;
    const before = saved.current;
    if (
      next.title.trim() === before.title &&
      next.notes === before.notes &&
      next.labels.join("\n") === before.labels.join("\n")
    ) {
      return;
    }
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
            setLabels(next);
            latest.current = { ...latest.current, labels: next };
            flushRef.current();
          }}
        />
        {children}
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
        <div className="flex items-center gap-2 pt-1">
          <SecondaryButton danger onClick={onDelete}>
            <Trash2 className="size-3.5" strokeWidth={1.75} />
            Delete card
          </SecondaryButton>
          <span className="ml-auto text-[11px] text-content/35">Changes save automatically</span>
        </div>
      </div>
    </Modal>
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
            {brief.questions.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {brief.assumptions?.length ? (
        <div className={row}>
          <span className={key}>Assumptions</span>
          <ul className="min-w-0 list-disc pl-4 text-content/70">
            {brief.assumptions.map((item) => (
              <li key={item}>{item}</li>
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
  const blockerChoices = cards.filter(
    (item) => item.id !== card.id && !blockedBy.includes(item.id),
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
