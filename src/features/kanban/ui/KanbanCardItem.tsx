import { useSyncExternalStore } from "react";
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from "react";
import { notePreview } from "../../notes/notes";
import { Check, CheckList, Clock, CornerDownRight } from "../../../shared/ui/icons";
import { parseCardBrief, type CardLinks } from "../model/cardLinks";
import {
  KANBAN_PRIORITY_LABEL,
  type KanbanCard,
  type KanbanChecklistItem,
  type KanbanPriority,
} from "../model/kanban";
import {
  irgatLook,
  irgatsView,
  subscribeIrgats,
} from "../../irgats/model/irgat";
import { formatCardTime, formatDueDate, isDueOverdue } from "./cardTime";

const LABEL_TONES = [
  "bg-sky-500",
  "bg-violet-500",
  "bg-amber-500",
  "bg-emerald-500",
  "bg-rose-500",
  "bg-cyan-500",
  "bg-fuchsia-500",
  "bg-lime-500",
] as const;

/** Stable dot colour per label, so the same label reads the same everywhere. */
export function labelTone(label: string): string {
  let hash = 0;
  for (const char of label) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return LABEL_TONES[hash % LABEL_TONES.length]!;
}

/** Sub-task, progress and waiting chips for a card; nothing when it has no links. */
export function CardLinkChips({ links }: { links?: CardLinks }) {
  if (!links) return null;
  const { parent, children, childrenDone, waitingOn } = links;
  if (!parent && children.length === 0 && waitingOn.length === 0) return null;
  const chip =
    "inline-flex h-4.5 max-w-40 shrink-0 items-center gap-1 rounded px-1.5 text-[10.5px]";
  return (
    <>
      {waitingOn.length ? (
        <span
          data-kanban-card-waiting
          className={`${chip} bg-amber-500/12 text-amber-400`}
          title={`Waits until these are done: ${waitingOn.map((card) => card.title).join(", ")}`}
        >
          <Clock className="size-3 shrink-0" strokeWidth={1.75} />
          <span className="truncate">
            Waiting on {waitingOn[0]!.title}
            {waitingOn.length > 1 ? ` +${waitingOn.length - 1}` : ""}
          </span>
        </span>
      ) : null}
      {children.length ? (
        <span
          data-kanban-card-subtasks
          className={`${chip} ${
            childrenDone === children.length
              ? "bg-emerald-500/12 text-emerald-400"
              : "bg-content/8 text-content/65"
          }`}
          title={`${childrenDone} of ${children.length} sub-tasks done`}
        >
          <Check className="size-3 shrink-0" strokeWidth={2} />
          <span className="tabular-nums">
            {childrenDone}/{children.length}
          </span>
        </span>
      ) : null}
      {parent ? (
        <span
          data-kanban-card-parent
          className={`${chip} bg-content/8 text-content/60`}
          title={`Sub-task of ${parent.title}`}
        >
          <CornerDownRight className="size-3 shrink-0" strokeWidth={1.75} />
          <span className="truncate">{parent.title}</span>
        </span>
      ) : null}
    </>
  );
}

export function CardLabels({ labels }: { labels: readonly string[] }) {
  if (labels.length === 0) return null;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1">
      {labels.map((label) => (
        <span
          key={label}
          className="inline-flex h-4.5 max-w-32 items-center gap-1 rounded bg-content/8 px-1.5 text-[10.5px] text-content/70"
        >
          <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${labelTone(label)}`} />
          <span className="truncate">{label}</span>
        </span>
      ))}
    </span>
  );
}

const CHIP = "inline-flex h-4.5 max-w-36 shrink-0 items-center gap-1 rounded px-1.5 text-[10.5px]";

/** Who the card is for: its Irgat's name, read from the roster. */
function AssigneePill({ irgatId }: { irgatId: string }) {
  const roster = useSyncExternalStore(subscribeIrgats, irgatsView);
  const irgat = roster.find((item) => item.id === irgatId);
  if (!irgat) return null;
  const look = irgatLook(irgat);
  return (
    <span
      data-kanban-card-assignee={irgatId}
      title={`Assigned to ${look.name}`}
      className={`${CHIP} bg-content/8 text-content/70`}
    >
      <span
        aria-hidden
        className="size-1.5 shrink-0 rounded-full"
        style={{ background: look.color }}
      />
      <span className="truncate">{look.name}</span>
    </span>
  );
}

const PRIORITY_TONE: Partial<Record<KanbanPriority, { chip: string; dot: string }>> = {
  urgent: { chip: "bg-red-500/15 text-red-400", dot: "bg-red-400" },
  high: { chip: "bg-amber-500/15 text-amber-400", dot: "bg-amber-400" },
};

/** Only what asks for attention is shown; Low and Normal stay quiet. */
function PriorityBadge({ priority }: { priority: KanbanPriority | undefined }) {
  const tone = priority ? PRIORITY_TONE[priority] : undefined;
  if (!priority || !tone) return null;
  return (
    <span
      data-kanban-card-priority={priority}
      title={`${KANBAN_PRIORITY_LABEL[priority]} priority`}
      className={`${CHIP} ${tone.chip}`}
    >
      <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${tone.dot}`} />
      {KANBAN_PRIORITY_LABEL[priority]}
    </span>
  );
}

function DueBadge({ dueAt }: { dueAt: number | undefined }) {
  const label = dueAt ? formatDueDate(dueAt) : "";
  if (!label) return null;
  const overdue = isDueOverdue(dueAt);
  return (
    <span
      data-kanban-card-due={overdue ? "overdue" : "soon"}
      title={`Due ${new Date(dueAt!).toLocaleDateString()}`}
      className={`${CHIP} ${overdue ? "bg-red-500/15 text-red-400" : "bg-amber-500/12 text-amber-400"}`}
    >
      <Clock className="size-3 shrink-0" strokeWidth={1.75} />
      {label}
    </span>
  );
}

function ChecklistBadge({ items }: { items: KanbanChecklistItem[] | undefined }) {
  if (!items?.length) return null;
  const done = items.filter((item) => item.done).length;
  const complete = done === items.length;
  return (
    <span
      data-kanban-card-checklist={`${done}/${items.length}`}
      title={`${done} of ${items.length} checklist items done`}
      className={`${CHIP} ${complete ? "bg-emerald-500/12 text-emerald-400" : "bg-content/8 text-content/65"}`}
    >
      <CheckList className="size-3 shrink-0" strokeWidth={1.75} />
      <span className="tabular-nums">
        {done}/{items.length}
      </span>
    </span>
  );
}

/** What the card is for and how far along: assignee, priority, due, checklist. */
export function CardMetaChips({ card }: { card: KanbanCard }) {
  return (
    <>
      {card.assigneeIrgatId ? <AssigneePill irgatId={card.assigneeIrgatId} /> : null}
      <PriorityBadge priority={card.priority} />
      <DueBadge dueAt={card.dueAt} />
      <ChecklistBadge items={card.checklist} />
    </>
  );
}

type Props = {
  card: KanbanCard;
  /** Roving tab stop: only one card in the board is tabbable. */
  tabbable?: boolean;
  lifted?: boolean;
  highlighted?: boolean;
  /** Its session is waiting on the user. */
  attention?: boolean;
  /** Parent, sub-tasks and blockers, read from its board. */
  links?: CardLinks;
  overlay?: boolean;
  hintId?: string;
  style?: CSSProperties;
  accessory?: ReactNode;
  onPointerDown?: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onClick?: () => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  onFocus?: () => void;
};

export function KanbanCardItem({
  card,
  tabbable = false,
  lifted = false,
  highlighted = false,
  attention = false,
  links,
  overlay = false,
  hintId,
  style,
  accessory,
  onPointerDown,
  onClick,
  onKeyDown,
  onFocus,
}: Props) {
  const brief = parseCardBrief(card.brief);
  const preview = brief?.now
    ? ""
    : card.notes
      ? notePreview(card.notes, card.title).replace(/\[[ xX]\]\s*/g, "")
      : "";
  const waiting = !!links?.waitingOn.length && !links.done;
  const label = card.labels.length
    ? `${card.title}. Labels: ${card.labels.join(", ")}`
    : card.title;
  return (
    <div
      data-kanban-card={overlay ? undefined : card.id}
      data-kanban-highlighted={highlighted || undefined}
      data-kanban-lifted={lifted || undefined}
      data-kanban-attention={attention || undefined}
      data-kanban-waiting={waiting || undefined}
      role={overlay ? undefined : "button"}
      tabIndex={overlay ? undefined : tabbable ? 0 : -1}
      aria-roledescription={overlay ? undefined : "card"}
      aria-label={overlay ? undefined : label}
      aria-describedby={overlay ? undefined : hintId}
      aria-hidden={overlay || undefined}
      style={style}
      onPointerDown={onPointerDown}
      onClick={onClick}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      className={`group/card relative flex w-full shrink-0 cursor-grab select-none flex-col gap-1.5 rounded-lg border bg-background-base px-2.5 py-2 text-left outline-none transition-[border-color,box-shadow] focus-visible:ring-2 focus-visible:ring-accent ${
        overlay
          ? "cursor-grabbing border-content/25 shadow-xl shadow-black/30"
          : lifted
            ? "border-accent shadow-lg shadow-black/20 ring-2 ring-accent/60"
            : highlighted
              ? "border-accent/70 ring-2 ring-accent/40"
              : attention
                ? "border-amber-400/50 shadow-sm shadow-amber-500/10 hover:border-amber-400/70"
                : "border-content/10 shadow-sm shadow-black/5 hover:border-content/20"
      }`}
    >
      <span
        className={`line-clamp-3 break-words text-[13px] leading-snug ${
          waiting ? "text-content/60" : "text-content"
        }`}
      >
        {card.title}
      </span>
      {brief?.now ? (
        <span
          data-kanban-card-now
          className="line-clamp-2 break-words text-[11.5px] leading-snug text-content/55"
          title={brief.goal ? `Goal: ${brief.goal}` : undefined}
        >
          <span className="text-content/35">Now: </span>
          {brief.now}
        </span>
      ) : null}
      {brief?.questions?.length ? (
        <span
          data-kanban-card-questions
          className="line-clamp-1 break-words text-[11px] leading-snug text-sky-400/80"
          title={brief.questions.join("\n")}
        >
          {brief.questions.length === 1
            ? "1 open question"
            : `${brief.questions.length} open questions`}
        </span>
      ) : null}
      {preview ? (
        <span className="line-clamp-2 break-words text-[11.5px] leading-snug text-content/45">
          {preview}
        </span>
      ) : null}
      <span className="flex min-w-0 flex-wrap items-center gap-1.5">
        <CardLabels labels={card.labels} />
        <CardLinkChips links={links} />
        <CardMetaChips card={card} />
        {accessory}
        <span
          className="ml-auto shrink-0 text-[10.5px] text-content/35"
          title={`Updated ${new Date(card.updatedAt).toLocaleString()}`}
        >
          {formatCardTime(card.updatedAt)}
        </span>
      </span>
    </div>
  );
}
