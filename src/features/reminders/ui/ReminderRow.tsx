import { useState } from "react";
import type {
  AppleReminder,
  InboxTarget,
  ReminderInput,
  ReminderList,
  ReminderPriority,
} from "../../../platform/tauri/appleReminders";
import {
  Bot,
  Check,
  Kanban,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Trash2,
} from "../../../shared/ui/icons";
import {
  PRIORITY_LABEL,
  dueInputValue,
  dueLabel,
  isOverdue,
  linkLabel,
  parseDueInput,
} from "../model/reminders";

export type IrgatChoice = { id: string; name: string };

type Props = {
  reminder: AppleReminder;
  lists: readonly ReminderList[];
  /** Asistan first. */
  irgats: readonly IrgatChoice[];
  onToggle: () => void;
  onSave: (input: ReminderInput) => Promise<unknown>;
  onDelete: () => void;
  onRoute: (target: InboxTarget, irgatId?: string) => void;
  onOpenChat?: (sessionId: string) => void;
};

const PRIORITY_MARK: Record<ReminderPriority, string> = {
  none: "",
  low: "!",
  medium: "!!",
  high: "!!!",
};

function RowAction({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      className="flex size-6 items-center justify-center rounded-md text-content/50 hover:bg-content/10 hover:text-content focus-visible:outline-2 focus-visible:outline-accent"
    >
      {children}
    </button>
  );
}

/** One reminder: tick it off, edit it in place, or hand it on. */
export function ReminderRow({
  reminder,
  lists,
  irgats,
  onToggle,
  onSave,
  onDelete,
  onRoute,
  onOpenChat,
}: Props) {
  const [editing, setEditing] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const link = reminder.link;
  const mirror = link?.kind === "session" || link?.kind === "attention";
  const overdue = isOverdue(reminder);
  const asistan = irgats[0];
  const handedTo = irgats.find((irgat) => irgat.id === link?.irgatId)?.name;
  const due = dueLabel(reminder);
  const sessionId = link?.sessionId;

  if (editing) {
    return (
      <ReminderEditor
        reminder={reminder}
        lists={lists}
        onCancel={() => setEditing(false)}
        onSave={async (input) => {
          // A refused save keeps the editor open with what was typed.
          if ((await onSave(input)) !== undefined) setEditing(false);
        }}
      />
    );
  }

  return (
    <li
      className="group relative flex items-start gap-2.5 rounded-lg px-2 py-2 hover:bg-content/[0.04]"
      data-reminder-row
      data-completed={reminder.completed || undefined}
    >
      <button
        type="button"
        role="checkbox"
        aria-checked={reminder.completed}
        aria-label={
          reminder.completed
            ? `Reopen ${reminder.title}`
            : `Complete ${reminder.title}`
        }
        onClick={onToggle}
        className="mt-0.5 flex size-[18px] shrink-0 items-center justify-center rounded-full border-[1.5px] text-background-base transition-colors focus-visible:outline-2 focus-visible:outline-accent"
        style={{
          borderColor: reminder.listColor || "var(--color-accent)",
          background: reminder.completed
            ? reminder.listColor || "var(--color-accent)"
            : "transparent",
        }}
      >
        {reminder.completed ? (
          <Check className="size-3" strokeWidth={2.5} />
        ) : null}
      </button>
      <div className="min-w-0 flex-1">
        <div
          className={`break-words text-[13px] leading-5 ${
            reminder.completed ? "text-content/45 line-through" : "text-content"
          }`}
        >
          {PRIORITY_MARK[reminder.priority] ? (
            <span className="mr-1 font-semibold text-accent">
              {PRIORITY_MARK[reminder.priority]}
            </span>
          ) : null}
          {reminder.title}
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-content/50">
          {due ? (
            <span
              data-abx-due
              data-overdue={overdue || undefined}
              className={overdue ? "font-medium text-red-400" : ""}
            >
              {due}
            </span>
          ) : null}
          <span className="inline-flex items-center gap-1">
            <span
              aria-hidden
              className="size-1.5 rounded-full"
              style={{ background: reminder.listColor || "currentColor" }}
            />
            {reminder.listName}
          </span>
          {link ? (
            <span className="rounded bg-accent/10 px-1.5 py-px text-[10.5px] text-accent">
              {linkLabel(link, handedTo)}
            </span>
          ) : null}
        </div>
        {reminder.notes ? (
          <p className="mt-0.5 line-clamp-2 whitespace-pre-line text-[12px] text-content/45">
            {reminder.notes}
          </p>
        ) : null}
      </div>
      {/* Over the row's right edge, so the title keeps the full width. */}
      <div
        className={`absolute right-1.5 top-1.5 z-10 flex items-center gap-0.5 rounded-md border border-stroke bg-background-base p-0.5 shadow-sm transition-opacity focus-within:opacity-100 group-hover:opacity-100 ${
          menuOpen
            ? "opacity-100"
            : "pointer-events-none opacity-0 group-hover:pointer-events-auto focus-within:pointer-events-auto"
        }`}
      >
        {sessionId && onOpenChat ? (
          <RowAction label="Open chat" onClick={() => onOpenChat(sessionId)}>
            <MessageSquare className="size-3.5" strokeWidth={1.75} />
          </RowAction>
        ) : null}
        {!mirror && !reminder.completed && !link?.cardId ? (
          <RowAction label="Send to Board" onClick={() => onRoute("kanban")}>
            <Kanban className="size-3.5" strokeWidth={1.75} />
          </RowAction>
        ) : null}
        {!mirror && !reminder.completed && !link?.taskId && asistan ? (
          <RowAction
            label={`Hand to ${asistan.name}`}
            onClick={() => onRoute("asistan", asistan.id)}
          >
            <Bot className="size-3.5" strokeWidth={1.75} />
          </RowAction>
        ) : null}
        <RowAction label="Edit" onClick={() => setEditing(true)}>
          <Pencil className="size-3.5" strokeWidth={1.75} />
        </RowAction>
        <RowAction
          label="More"
          onClick={() => {
            setMenuOpen((open) => !open);
            setConfirmDelete(false);
          }}
        >
          <MoreHorizontal className="size-3.5" strokeWidth={1.75} />
        </RowAction>
      </div>
      {menuOpen ? (
        <div
          role="menu"
          className="absolute right-2 top-9 z-20 min-w-[190px] rounded-lg border border-stroke bg-background-base p-1 text-[12px] shadow-lg"
          onKeyDown={(event) => {
            if (event.key === "Escape") setMenuOpen(false);
          }}
        >
          {!mirror && !reminder.completed && !link?.taskId
            ? irgats.slice(1).map((irgat) => (
                <MenuItem
                  key={irgat.id}
                  onClick={() => {
                    setMenuOpen(false);
                    onRoute("asistan", irgat.id);
                  }}
                >
                  <Bot className="size-3.5" strokeWidth={1.75} /> Hand to{" "}
                  {irgat.name}
                </MenuItem>
              ))
            : null}
          <MenuItem
            danger
            onClick={() => {
              if (!confirmDelete) return setConfirmDelete(true);
              setMenuOpen(false);
              onDelete();
            }}
          >
            <Trash2 className="size-3.5" strokeWidth={1.75} />
            {confirmDelete ? "Click again to delete for good" : "Delete"}
          </MenuItem>
        </div>
      ) : null}
    </li>
  );
}

function MenuItem({
  danger = false,
  onClick,
  children,
}: {
  danger?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-content/10 ${
        danger ? "text-red-400" : "text-content/80"
      }`}
    >
      {children}
    </button>
  );
}

const FIELD =
  "w-full rounded-md border border-content/10 bg-transparent px-2 py-1 text-[12.5px] text-content outline-none focus:border-accent/60";

/** Title, notes, due, priority and list, edited in place. */
function ReminderEditor({
  reminder,
  lists,
  onCancel,
  onSave,
}: {
  reminder: AppleReminder;
  lists: readonly ReminderList[];
  onCancel: () => void;
  onSave: (input: ReminderInput) => Promise<void>;
}) {
  const initialDue =
    reminder.dueAt === null
      ? null
      : { dueAt: reminder.dueAt, allDay: reminder.allDay };
  const [title, setTitle] = useState(reminder.title);
  const [notes, setNotes] = useState(reminder.notes ?? "");
  const [allDay, setAllDay] = useState(reminder.allDay);
  const [due, setDue] = useState(dueInputValue(initialDue));
  const [priority, setPriority] = useState<ReminderPriority>(reminder.priority);
  const [listId, setListId] = useState(reminder.listId);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    if (!title.trim() || saving) return;
    const parsed = parseDueInput(due);
    setSaving(true);
    try {
      await onSave({
        title: title.trim(),
        notes,
        priority,
        ...(listId !== reminder.listId ? { listId } : {}),
        ...(parsed
          ? { dueAt: parsed.dueAt, allDay: parsed.allDay }
          : { clearDue: true }),
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <li className="flex flex-col gap-2 rounded-lg border border-accent/30 bg-content/[0.03] p-2.5">
      <input
        autoFocus
        aria-label="Title"
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") void save();
          if (event.key === "Escape") onCancel();
        }}
        className={FIELD}
      />
      <textarea
        aria-label="Notes"
        placeholder="Notes"
        rows={2}
        value={notes}
        onChange={(event) => setNotes(event.target.value)}
        className={`${FIELD} resize-y`}
      />
      <div className="flex flex-wrap items-center gap-2 text-[12px] text-content/70">
        <input
          aria-label="Due"
          type={allDay ? "date" : "datetime-local"}
          value={due}
          onChange={(event) => setDue(event.target.value)}
          className={`${FIELD} w-auto`}
        />
        <label className="inline-flex items-center gap-1">
          <input
            type="checkbox"
            checked={allDay}
            onChange={(event) => {
              const parsed = parseDueInput(due);
              setAllDay(event.target.checked);
              if (parsed)
                setDue(
                  dueInputValue({
                    dueAt: parsed.dueAt,
                    allDay: event.target.checked,
                  }),
                );
            }}
          />
          All day
        </label>
        {due ? (
          <button
            type="button"
            className="text-content/50 hover:text-content"
            onClick={() => setDue("")}
          >
            Clear date
          </button>
        ) : null}
        <select
          aria-label="Priority"
          value={priority}
          onChange={(event) =>
            setPriority(event.target.value as ReminderPriority)
          }
          className={`${FIELD} w-auto`}
        >
          {(Object.keys(PRIORITY_LABEL) as ReminderPriority[]).map((value) => (
            <option key={value} value={value}>
              {PRIORITY_LABEL[value]}
            </option>
          ))}
        </select>
        <select
          aria-label="List"
          value={listId}
          onChange={(event) => setListId(event.target.value)}
          className={`${FIELD} w-auto`}
        >
          {lists.map((list) => (
            <option key={list.id} value={list.id}>
              {list.title}
            </option>
          ))}
        </select>
      </div>
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-md px-2.5 py-1 text-[12px] text-content/60 hover:bg-content/10"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={!title.trim() || saving}
          onClick={() => void save()}
          className="rounded-md bg-accent px-2.5 py-1 text-[12px] font-medium text-background-base disabled:opacity-40"
        >
          Save
        </button>
      </div>
    </li>
  );
}
