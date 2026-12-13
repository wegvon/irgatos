import { useState } from "react";
import type {
  ReminderInput,
  ReminderList,
  ReminderPriority,
} from "../../../platform/tauri/appleReminders";
import { Plus } from "../../../shared/ui/icons";
import {
  DUE_PRESETS,
  PRIORITY_LABEL,
  duePreset,
  dueInputValue,
  parseDueInput,
  type Due,
  type DuePresetId,
} from "../model/reminders";

type Props = {
  lists: readonly ReminderList[];
  /** The list picked in the view, else the user's default. */
  listId?: string;
  onAdd: (input: ReminderInput) => Promise<unknown>;
};

const CHIP =
  "rounded-full border px-2 py-0.5 text-[11.5px] transition-colors focus-visible:outline-2 focus-visible:outline-accent";

/** One line to capture a reminder; options open once you start typing. */
export function RemindersQuickAdd({ lists, listId, onAdd }: Props) {
  const fallback =
    lists.find((list) => list.isDefault)?.id ?? lists[0]?.id ?? "";
  const [title, setTitle] = useState("");
  const [target, setTarget] = useState<string | undefined>();
  const [preset, setPreset] = useState<DuePresetId | "custom">("none");
  const [custom, setCustom] = useState("");
  const [priority, setPriority] = useState<ReminderPriority>("none");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const chosenList = target ?? listId ?? fallback;
  const open = title.trim().length > 0;
  const now = new Date();

  const due = (): Due | null =>
    preset === "custom" ? parseDueInput(custom) : duePreset(preset, now);

  const submit = async () => {
    const text = title.trim();
    if (!text || busy) return;
    const when = due();
    setBusy(true);
    try {
      const added = await onAdd({
        title: text,
        listId: chosenList || undefined,
        ...(when ? { dueAt: when.dueAt, allDay: when.allDay } : {}),
        ...(priority !== "none" ? { priority } : {}),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
      });
      // A refused reminder keeps what was typed, so it can be fixed.
      if (added === undefined) return;
      setTitle("");
      setNotes("");
      setPreset("none");
      setCustom("");
      setPriority("none");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="rounded-lg border border-content/10 bg-content/[0.02] px-2.5 py-2"
      data-reminders-quick-add
    >
      <div className="flex items-center gap-2">
        <Plus
          className="size-3.5 shrink-0 text-content/40"
          strokeWidth={1.75}
        />
        <input
          aria-label="New reminder"
          placeholder="Add a reminder…"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing)
              void submit();
            if (event.key === "Escape") setTitle("");
          }}
          className="min-w-0 flex-1 bg-transparent text-[13px] text-content outline-none placeholder:text-content/40"
        />
        {lists.length > 1 ? (
          <select
            aria-label="List"
            value={chosenList}
            onChange={(event) => setTarget(event.target.value)}
            className="max-w-[140px] truncate rounded-md bg-transparent text-[12px] text-content/60 outline-none hover:bg-content/5"
          >
            {lists.map((list) => (
              <option key={list.id} value={list.id}>
                {list.title}
              </option>
            ))}
          </select>
        ) : null}
      </div>
      {open ? (
        <div className="mt-2 flex flex-col gap-2 pl-5">
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="radiogroup"
            aria-label="When"
          >
            {DUE_PRESETS.map((choice) => {
              const disabled =
                choice.id === "tonight" && duePreset("tonight", now) === null;
              const active = preset === choice.id;
              return (
                <button
                  key={choice.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={disabled}
                  onClick={() => setPreset(choice.id)}
                  className={`${CHIP} ${
                    active
                      ? "border-accent/60 bg-accent/15 text-content"
                      : "border-content/10 text-content/60 hover:text-content"
                  } disabled:opacity-35`}
                >
                  {choice.label}
                </button>
              );
            })}
            <button
              type="button"
              role="radio"
              aria-checked={preset === "custom"}
              onClick={() => {
                setPreset("custom");
                if (!custom)
                  setCustom(dueInputValue(duePreset("tomorrow", now)));
              }}
              className={`${CHIP} ${
                preset === "custom"
                  ? "border-accent/60 bg-accent/15 text-content"
                  : "border-content/10 text-content/60 hover:text-content"
              }`}
            >
              Pick a time…
            </button>
            {preset === "custom" ? (
              <input
                aria-label="Due date and time"
                type="datetime-local"
                value={custom}
                onChange={(event) => setCustom(event.target.value)}
                className="rounded-md border border-content/10 bg-transparent px-1.5 py-0.5 text-[12px] text-content outline-none"
              />
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <input
              aria-label="Notes"
              placeholder="Notes (optional)"
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing)
                  void submit();
              }}
              className="min-w-0 flex-1 rounded-md border border-content/10 bg-transparent px-2 py-1 text-[12px] text-content outline-none placeholder:text-content/35"
            />
            <select
              aria-label="Priority"
              value={priority}
              onChange={(event) =>
                setPriority(event.target.value as ReminderPriority)
              }
              className="rounded-md bg-transparent text-[12px] text-content/60 outline-none hover:bg-content/5"
            >
              {(Object.keys(PRIORITY_LABEL) as ReminderPriority[]).map(
                (value) => (
                  <option key={value} value={value}>
                    {PRIORITY_LABEL[value]}
                  </option>
                ),
              )}
            </select>
            <button
              type="button"
              disabled={busy}
              onClick={() => void submit()}
              className="rounded-md bg-accent px-2.5 py-1 text-[12px] font-medium text-background-base disabled:opacity-40"
            >
              Add
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
