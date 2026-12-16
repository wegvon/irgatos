import { useEffect, useState, type ReactNode } from "react";
import type { WebIrgatDetail } from "../../model/protocol";
import { write } from "../client";
import {
  Spinner,
  plainButton,
  primaryButton,
  secondaryButton,
  useAction,
} from "./parts";
import { Plus } from "../../../../shared/ui/icons";

/**
 * What the phone adds to an Irgat beyond the Mac's read-outs: a new habit,
 * a new task, and STATE.md / PLAYBOOK.md edited in place.
 */

const field =
  "web-field glass block w-full rounded-[14px] bg-transparent px-3.5 py-2.5 text-[15px] text-(--ink) outline-none";

function Label({ text, children }: { text: string; children: ReactNode }) {
  return (
    <label className="flex min-w-0 flex-col gap-1.5">
      <span className="px-1 text-[12.5px] font-medium text-(--ink-2)">
        {text}
      </span>
      {children}
    </label>
  );
}

/** A collapsed "+ New …" button that opens its form in place. */
function Opener({
  label,
  open,
  onOpen,
  children,
}: {
  label: string;
  open: boolean;
  onOpen: () => void;
  children: ReactNode;
}) {
  if (!open)
    return (
      <button
        className={`${secondaryButton} h-10 self-start px-4 text-[14px]`}
        onClick={onOpen}
      >
        <Plus className="size-4" strokeWidth={2.4} />
        {label}
      </button>
    );
  return (
    <div className="glass web-pop-in flex flex-col gap-3 rounded-[22px] p-4">
      {children}
    </div>
  );
}

type Kind = "daily" | "weekdays" | "weekly" | "hourly" | "once";

const KINDS: { id: Kind; label: string }[] = [
  { id: "daily", label: "Every day" },
  { id: "weekdays", label: "Weekdays" },
  { id: "weekly", label: "Every week" },
  { id: "hourly", label: "Every hour" },
  { id: "once", label: "Once" },
];

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function today() {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** The schedule as the Mac's `habitSchedule` reads it. */
export function habitScheduleInput(
  kind: Kind,
  time: string,
  day: number,
  date: string,
): Record<string, unknown> {
  if (kind === "hourly") return { kind, minute: Number(time.split(":")[1] ?? 0) };
  if (kind === "weekly") return { kind, time, dayOfWeek: day };
  if (kind === "once") return { kind, time, date };
  return { kind, time };
}

export function NewHabit({
  irgat,
  onCreated,
}: {
  irgat: WebIrgatDetail;
  onCreated: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [kind, setKind] = useState<Kind>("weekdays");
  const [time, setTime] = useState("09:00");
  const [day, setDay] = useState(1);
  const [date, setDate] = useState(today);
  const [readOnly, setReadOnly] = useState(true);
  const { busy, run } = useAction();
  const ready = !!name.trim() && !!instructions.trim() && busy === null;

  const create = () =>
    void run(
      "habit",
      async () => {
        await write("irgatHabit", {
          irgatId: irgat.id,
          command: "create",
          name: name.trim(),
          instructions: instructions.trim(),
          schedule: habitScheduleInput(kind, time, day, date),
          readOnly,
        });
        setOpen(false);
        setName("");
        setInstructions("");
        onCreated();
      },
      "Habit added",
    );

  return (
    <Opener label="New habit" open={open} onOpen={() => setOpen(true)}>
      <Label text="Name">
        <input
          className={field}
          value={name}
          maxLength={80}
          placeholder="Morning digest"
          onChange={(event) => setName(event.target.value)}
        />
      </Label>
      <Label text={`What ${irgat.name} does each time`}>
        <textarea
          className={`${field} resize-y`}
          rows={4}
          value={instructions}
          maxLength={4000}
          placeholder="Check the open pull requests and tell me which need me."
          onChange={(event) => setInstructions(event.target.value)}
        />
      </Label>
      <div className="grid grid-cols-2 gap-2.5">
        <Label text="When">
          <select
            className={field}
            value={kind}
            onChange={(event) => setKind(event.target.value as Kind)}
          >
            {KINDS.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.label}
              </option>
            ))}
          </select>
        </Label>
        <Label text={kind === "hourly" ? "Past the hour" : "Time"}>
          <input
            type="time"
            className={field}
            value={time}
            onChange={(event) => setTime(event.target.value || "09:00")}
          />
        </Label>
        {kind === "weekly" ? (
          <Label text="Day">
            <select
              className={field}
              value={day}
              onChange={(event) => setDay(Number(event.target.value))}
            >
              {DAYS.map((label, index) => (
                <option key={label} value={index}>
                  {label}
                </option>
              ))}
            </select>
          </Label>
        ) : null}
        {kind === "once" ? (
          <Label text="Date">
            <input
              type="date"
              className={field}
              value={date}
              min={today()}
              onChange={(event) => setDate(event.target.value)}
            />
          </Label>
        ) : null}
      </div>
      <label className="flex items-center gap-3 px-1 text-[14px] text-(--ink)">
        <input
          type="checkbox"
          className="size-4 accent-(--accent)"
          checked={readOnly}
          onChange={(event) => setReadOnly(event.target.checked)}
        />
        Only look, change nothing
      </label>
      <div className="flex justify-end gap-2">
        <button className={plainButton} onClick={() => setOpen(false)}>
          Cancel
        </button>
        <button
          className={`${primaryButton} h-10 px-5 text-[14px]`}
          disabled={!ready}
          onClick={create}
        >
          {busy ? <Spinner className="size-4" /> : null}
          Add habit
        </button>
      </div>
    </Opener>
  );
}

const PRIORITIES = ["low", "normal", "high", "urgent"] as const;

export function NewTask({
  irgat,
  onAdded,
}: {
  irgat: WebIrgatDetail;
  onAdded: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [nextStep, setNextStep] = useState("");
  const [priority, setPriority] = useState<(typeof PRIORITIES)[number]>("normal");
  const { busy, run } = useAction();

  const add = () =>
    void run(
      "task",
      async () => {
        await write("irgatTask", {
          irgatId: irgat.id,
          command: "add",
          title: title.trim(),
          ...(nextStep.trim() ? { nextStep: nextStep.trim() } : {}),
          priority,
        });
        setOpen(false);
        setTitle("");
        setNextStep("");
        setPriority("normal");
        onAdded();
      },
      "Task added",
    );

  return (
    <Opener label="New task" open={open} onOpen={() => setOpen(true)}>
      <Label text="Task">
        <input
          className={field}
          value={title}
          maxLength={160}
          placeholder="Renew the TLS certificate"
          onChange={(event) => setTitle(event.target.value)}
        />
      </Label>
      <Label text="Next step (optional)">
        <textarea
          className={`${field} resize-y`}
          rows={2}
          value={nextStep}
          maxLength={1000}
          onChange={(event) => setNextStep(event.target.value)}
        />
      </Label>
      <Label text="Priority">
        <select
          className={field}
          value={priority}
          onChange={(event) =>
            setPriority(event.target.value as (typeof PRIORITIES)[number])
          }
        >
          {PRIORITIES.map((entry) => (
            <option key={entry} value={entry}>
              {entry.charAt(0).toUpperCase() + entry.slice(1)}
            </option>
          ))}
        </select>
      </Label>
      <div className="flex justify-end gap-2">
        <button className={plainButton} onClick={() => setOpen(false)}>
          Cancel
        </button>
        <button
          className={`${primaryButton} h-10 px-5 text-[14px]`}
          disabled={!title.trim() || busy !== null}
          onClick={add}
        >
          {busy ? <Spinner className="size-4" /> : null}
          Add task
        </button>
      </div>
    </Opener>
  );
}

/** STATE.md or PLAYBOOK.md, read and edited in place. */
export function IrgatFileEditor({
  irgat,
  file,
  onSaved,
}: {
  irgat: WebIrgatDetail;
  file: "state" | "playbook";
  onSaved: () => void;
}) {
  const saved = irgat[file] ?? "";
  // The file as it was when editing began, so a change on the Mac is caught.
  const [base, setBase] = useState(saved);
  const [draft, setDraft] = useState(saved);
  const [editing, setEditing] = useState(false);
  const { busy, run } = useAction();
  useEffect(() => {
    if (!editing) {
      setBase(saved);
      setDraft(saved);
    }
  }, [saved, editing]);

  const title = file === "state" ? "Live State (STATE.md)" : "Playbook (PLAYBOOK.md)";
  const save = () =>
    void run(
      file,
      async () => {
        await write("irgatSoul", {
          irgatId: irgat.id,
          file,
          text: draft,
          // A blank file is left out of the detail, so there is nothing to compare.
          ...(base.trim() ? { was: base } : {}),
        });
        setEditing(false);
        onSaved();
      },
      "Saved",
    );

  return (
    <section>
      <div className="flex items-center justify-between px-1 pb-2">
        <h3 className="text-[13px] font-semibold text-(--ink-2)">{title}</h3>
        {editing ? null : (
          <button
            className={`${plainButton} -mr-2 h-8 px-2.5 text-[13.5px]`}
            onClick={() => setEditing(true)}
          >
            {saved.trim() ? "Edit" : "Write"}
          </button>
        )}
      </div>
      {editing ? (
        <div className="glass rounded-[22px] p-1.5">
          <textarea
            aria-label={title}
            value={draft}
            rows={10}
            autoFocus
            onChange={(event) => setDraft(event.target.value)}
            className="web-field block w-full resize-y rounded-[18px] bg-transparent px-3 py-2.5 font-mono text-[13px] leading-relaxed text-(--ink) outline-none"
          />
          <div className="flex justify-end gap-2 px-1.5 pb-1.5">
            <button
              className={plainButton}
              disabled={busy !== null}
              onClick={() => {
                setDraft(base);
                setEditing(false);
              }}
            >
              Cancel
            </button>
            <button
              className={`${primaryButton} h-10 px-5 text-[14px]`}
              disabled={busy !== null || draft === base}
              onClick={save}
            >
              {busy ? <Spinner className="size-4" /> : null}
              Save
            </button>
          </div>
        </div>
      ) : saved.trim() ? (
        <pre className="glass web-selectable max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-[22px] p-4 font-mono text-[12.5px] leading-relaxed text-(--ink-2)">
          {saved.trim()}
        </pre>
      ) : (
        <p className="px-1 text-[13px] text-(--ink-3)">Empty.</p>
      )}
    </section>
  );
}
