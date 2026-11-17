import { useEffect, useRef, useState } from "react";
import { isImeComposition } from "../../../shared/lib/keyboard";
import { SearchableSelect } from "../../../shared/ui/SearchableSelect";
import { AUTOMATION_WEEKDAYS } from "../../automations/model/automations";
import {
  addHabit,
  HABIT_EVENT_KINDS,
  HABIT_EVENT_LABEL,
  HABIT_EVENT_MATCH_MAX,
  nextHabitRunAt,
  type HabitSchedule,
} from "../model/irgatHabits";
import { FRESH_EYES_HABIT_TEMPLATES } from "../model/freshEyes";
import { when } from "./HabitPage";
import { AutoTextarea, PageHeader, Property, Section } from "./irgatPanelParts";

const KINDS = [
  { value: "once", label: "Once" },
  { value: "daily", label: "Daily" },
  { value: "weekdays", label: "Weekdays" },
  { value: "weekly", label: "Weekly" },
  { value: "hourly", label: "Hourly" },
  { value: "event", label: "When something happens" },
] as const;

/** Today's local date, "YYYY-MM-DD", where a one-off starts. */
function today(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

const DAYS = AUTOMATION_WEEKDAYS.map((label, value) => ({
  value: String(value),
  label,
}));

const MINUTES = [0, 15, 30, 45].map((value) => ({
  value: String(value),
  label: `:${String(value).padStart(2, "0")}`,
}));

/**
 * A habit written by hand rather than set up in the chat, laid out like the
 * habit's own page: its name, when it runs, and what it does.
 */
export function NewHabitPage({
  irgatId,
  onBack,
  onCreated,
}: {
  irgatId: string;
  onBack: () => void;
  onCreated: () => void;
}) {
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [schedule, setSchedule] = useState<HabitSchedule>({
    scheduleKind: "daily",
    time: "09:00",
    minute: 0,
    dayOfWeek: 1,
  });
  const [readOnly, setReadOnly] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const nameRef = useRef<HTMLInputElement>(null);
  // Set before the first await, so a second click or ⌘↵ in the same frame
  // cannot add the habit twice.
  const creating = useRef(false);
  // The page mounts offscreen to slide in; autoFocus would scroll the panel
  // over to it first, so the slide would jump.
  useEffect(() => nameRef.current?.focus({ preventScroll: true }), []);
  const ready =
    !!name.trim() &&
    !!instructions.trim() &&
    !saving &&
    (schedule.scheduleKind !== "event" || !!schedule.events?.length);

  const create = () => {
    if (!ready || creating.current) return;
    creating.current = true;
    setSaving(true);
    setError(undefined);
    addHabit(irgatId, {
      name: name.trim().slice(0, 80),
      instructions: instructions.trim().slice(0, 4_000),
      schedule,
      ...(readOnly ? { readOnly: true } : {}),
    })
      .then(onCreated)
      .catch((reason: unknown) => {
        creating.current = false;
        setSaving(false);
        setError(
          reason instanceof Error ? reason.message : "Could not add the habit.",
        );
      });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-new-habit>
      <PageHeader title="New habit" onBack={onBack}>
        <button
          type="button"
          disabled={!ready}
          aria-busy={saving || undefined}
          onClick={create}
          data-tauri-drag-region="false"
          className="h-6 rounded-md bg-content/10 px-2 text-[12px] text-content enabled:hover:bg-content/[0.14] disabled:opacity-40"
        >
          Create
        </button>
      </PageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-none">
        <div className="px-2 pt-3">
          <input
            ref={nameRef}
            aria-label="Name"
            value={name}
            maxLength={80}
            placeholder="Name"
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !isImeComposition(event.nativeEvent)
              ) {
                create();
              }
            }}
            className="h-8 w-full rounded-md bg-transparent px-2 text-[13px] font-medium text-content outline-none placeholder:text-content/35 hover:bg-content/5 focus:bg-content/5"
          />
        </div>

        <div
          className="flex flex-wrap items-center gap-1.5 px-4 pt-2"
          role="group"
          aria-label="Ready-made habits"
        >
          <span className="text-[12px] text-content/45">Ready-made:</span>
          {FRESH_EYES_HABIT_TEMPLATES.map((template) => (
            <button
              key={template.id}
              type="button"
              onClick={() => {
                setName(template.draft.name);
                setInstructions(template.draft.instructions);
                setSchedule(template.draft.schedule);
                setReadOnly(!!template.draft.readOnly);
              }}
              className="h-6 rounded-md bg-content/10 px-2 text-[12px] text-content/75 hover:bg-content/[0.14] hover:text-content"
            >
              {template.label}
            </button>
          ))}
        </div>

        <dl className="flex flex-col gap-0.5 px-4 py-3">
          <Property label="Runs">
            <ScheduleFields schedule={schedule} onChange={setSchedule} />
          </Property>
          <Property label="Next">
            {when(nextHabitRunAt(schedule, Date.now()))}
          </Property>
          <Property label="Only looks">
            <label className="flex items-center gap-1.5 py-0.5 text-[12px] text-content/70">
              <input
                type="checkbox"
                checked={readOnly}
                onChange={(event) => setReadOnly(event.target.checked)}
              />
              Reads and reports; changes nothing
            </label>
          </Property>
        </dl>

        <Section title="What it does">
          <Instructions
            value={instructions}
            onChange={setInstructions}
            onSubmit={create}
          />
          {error ? (
            <p className="px-2 pt-2 text-[12px] text-red-500/80">{error}</p>
          ) : null}
        </Section>
      </div>
    </div>
  );
}

function ScheduleFields({
  schedule,
  onChange,
}: {
  schedule: HabitSchedule;
  onChange: (schedule: HabitSchedule) => void;
}) {
  const kind = schedule.scheduleKind;
  return (
    <span className="flex flex-wrap items-center gap-1.5 py-0.5">
      <SearchableSelect
        label="Repeats"
        value={kind}
        options={KINDS}
        variant="pill"
        searchable={false}
        onChange={(value) => {
          const { date, events, match, ...rest } = schedule;
          onChange({
            ...rest,
            scheduleKind: value as HabitSchedule["scheduleKind"],
            // Only a one-off has a date, and only an event habit events.
            ...(value === "once" ? { date: date ?? today() } : {}),
            ...(value === "event"
              ? { events: events?.length ? events : ["card_done"], ...(match ? { match } : {}) }
              : {}),
          });
        }}
      />
      {kind === "event" ? <EventFields schedule={schedule} onChange={onChange} /> : null}
      {kind === "once" ? (
        <>
          <span className="text-content/45">on</span>
          <input
            type="date"
            aria-label="Date"
            value={schedule.date ?? today()}
            min={today()}
            required
            onChange={(event) => {
              if (event.target.value)
                onChange({ ...schedule, date: event.target.value });
            }}
            className="h-7 rounded-md bg-content/10 px-2 text-[12px] text-content outline-none hover:bg-content/[0.14] focus-visible:bg-content/[0.14]"
          />
        </>
      ) : null}
      {kind === "weekly" ? (
        <>
          <span className="text-content/45">on</span>
          <SearchableSelect
            label="Day"
            value={String(schedule.dayOfWeek)}
            options={DAYS}
            variant="pill"
            searchable={false}
            onChange={(value) =>
              onChange({ ...schedule, dayOfWeek: Number(value) })
            }
          />
        </>
      ) : null}
      {kind === "event" ? null : <span className="text-content/45">at</span>}
      {kind === "event" ? null : kind === "hourly" ? (
        <SearchableSelect
          label="Minute"
          value={String(schedule.minute)}
          options={MINUTES}
          variant="pill"
          searchable={false}
          onChange={(value) => onChange({ ...schedule, minute: Number(value) })}
        />
      ) : (
        <input
          type="time"
          aria-label="Time"
          value={schedule.time}
          required
          onChange={(event) => {
            if (event.target.value)
              onChange({ ...schedule, time: event.target.value });
          }}
          className="h-7 rounded-md bg-content/10 px-2 text-[12px] text-content outline-none hover:bg-content/[0.14] focus-visible:bg-content/[0.14]"
        />
      )}
    </span>
  );
}

/** What starts an event habit, and which cards count. */
function EventFields({
  schedule,
  onChange,
}: {
  schedule: HabitSchedule;
  onChange: (schedule: HabitSchedule) => void;
}) {
  const chosen = new Set(schedule.events ?? []);
  return (
    <span className="flex basis-full flex-col gap-1.5 pt-1">
      <span className="flex flex-wrap gap-1.5" role="group" aria-label="Runs when">
        {HABIT_EVENT_KINDS.map((kind) => {
          const on = chosen.has(kind);
          return (
            <button
              key={kind}
              type="button"
              aria-pressed={on}
              onClick={() => {
                const next = new Set(chosen);
                if (on) next.delete(kind);
                else next.add(kind);
                onChange({
                  ...schedule,
                  events: HABIT_EVENT_KINDS.filter((item) => next.has(item)),
                });
              }}
              className={`h-7 rounded-md px-2 text-[12px] ${
                on
                  ? "bg-accent/15 text-accent"
                  : "bg-content/10 text-content/70 hover:bg-content/[0.14]"
              }`}
            >
              {HABIT_EVENT_LABEL[kind]}
            </button>
          );
        })}
      </span>
      <input
        aria-label="Only cards with"
        value={schedule.match ?? ""}
        maxLength={HABIT_EVENT_MATCH_MAX}
        placeholder="Only cards or projects with… (optional)"
        onChange={(event) => {
          const { match: _, ...rest } = schedule;
          const match = event.target.value;
          onChange(match ? { ...rest, match } : rest);
        }}
        className="h-7 w-full rounded-md bg-content/10 px-2 text-[12px] text-content outline-none placeholder:text-content/40 hover:bg-content/[0.14] focus-visible:bg-content/[0.14]"
      />
    </span>
  );
}

/** The habit's instructions, growing with what is typed. ⌘↵ creates it. */
function Instructions({
  value,
  onChange,
  onSubmit,
}: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
}) {
  return (
    <AutoTextarea
      aria-label="What it does"
      value={value}
      rows={3}
      maxLength={4_000}
      placeholder="What it should do on each run, and when it's worth telling you about."
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          onSubmit();
        }
      }}
      className="block w-full resize-none rounded-md bg-transparent px-2 py-1 text-[12px] leading-5 text-content/75 outline-none placeholder:text-content/35 hover:bg-content/5 focus:bg-content/5 focus:text-content/90"
    />
  );
}
