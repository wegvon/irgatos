import { useEffect, useState, type ReactNode } from "react";
import { Check, CheckCircle, Clock, X } from "../../../shared/ui/icons";
import {
  isOpenTask,
  sortOpenTasks,
  TASK_PRIORITY_LABEL,
  TASK_STATUS_LABEL,
  TASK_TITLE_MAX,
  taskActions,
  taskOverdue,
  wakeText,
  type IrgatTask,
  type IrgatTaskStatus,
} from "../model/irgatTasks";
import { EmptyState } from "./irgatPanelParts";

/** The open groups in the order the user reads them: their own turn first. */
const GROUPS: { status: IrgatTaskStatus; title: string }[] = [
  { status: "waiting_user", title: TASK_STATUS_LABEL.waiting_user },
  { status: "active", title: TASK_STATUS_LABEL.active },
  { status: "waiting_time", title: TASK_STATUS_LABEL.waiting_time },
  { status: "waiting_session", title: TASK_STATUS_LABEL.waiting_session },
];

const CLOSED_SHOWN = 5;

const STATUS_TONE: Record<IrgatTaskStatus, string> = {
  waiting_user: "bg-amber-400",
  active: "bg-accent",
  waiting_time: "bg-content/35",
  waiting_session: "bg-content/35",
  done: "bg-content/20",
  failed: "bg-rose-400",
  cancelled: "bg-content/20",
};

function useMinute(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/** The line under a task's title: what it is about, when it wakes, the latest note. */
export function taskDetail(task: IrgatTask, now: number): string {
  return [
    task.target,
    wakeText(task, now),
    task.status === "waiting_session" ? "until its session stops" : undefined,
    task.lastNote ?? task.nextStep,
  ]
    .filter(Boolean)
    .join(" · ");
}

function RowButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      className="grid size-6 place-items-center rounded-md text-content/45 hover:bg-content/10 hover:text-content"
    >
      {children}
    </button>
  );
}

function TaskRow({
  task,
  now,
  actions,
}: {
  task: IrgatTask;
  now: number;
  actions: ReturnType<typeof taskActions>;
}) {
  const open = isOpenTask(task);
  const detail = taskDetail(task, now);
  const [expanded, setExpanded] = useState(false);
  // The whole of what the task says, for the row opened up.
  const target = task.target?.trim();
  const nextStep = task.nextStep?.trim();
  const lastNote = task.lastNote?.trim();
  return (
    <li
      data-irgat-task={task.id}
      data-task-status={task.status}
      className="group flex min-w-0 items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-content/5"
    >
      <span
        aria-hidden
        className={`size-1.5 shrink-0 rounded-full ${STATUS_TONE[task.status]}`}
      />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={expanded ? "Hide task detail" : "Show task detail"}
            onClick={() => setExpanded((shown) => !shown)}
            className="min-w-0 rounded-sm text-left outline-none focus-visible:ring-1 focus-visible:ring-accent/50"
          >
            <span
              title={task.title}
              className={`block text-[12px] leading-5 ${
                expanded ? "whitespace-pre-wrap break-words" : "truncate"
              } ${
                open ? "text-content/85" : "text-content/45 line-through decoration-content/25"
              }`}
            >
              {task.title}
            </span>
          </button>
          {task.priority === "high" || task.priority === "urgent" ? (
            <span
              className={`shrink-0 rounded px-1 text-[10px] leading-4 ${
                task.priority === "urgent"
                  ? "bg-rose-400/15 text-rose-500 dark:text-rose-300"
                  : "bg-amber-400/15 text-amber-600 dark:text-amber-300"
              }`}
            >
              {TASK_PRIORITY_LABEL[task.priority]}
            </span>
          ) : null}
          {taskOverdue(task, now) ? (
            <span className="shrink-0 text-[10px] leading-4 text-amber-600 dark:text-amber-300">
              Due
            </span>
          ) : null}
        </span>
        {expanded ? (
          <span
            data-task-detail
            className="flex flex-col gap-0.5 pt-1 text-[11px] leading-4 text-content/60"
          >
            {target ? (
              <span className="whitespace-pre-wrap break-words">{target}</span>
            ) : null}
            {nextStep ? (
              <span className="whitespace-pre-wrap break-words">{nextStep}</span>
            ) : null}
            {lastNote ? (
              <span className="whitespace-pre-wrap break-words">{lastNote}</span>
            ) : null}
          </span>
        ) : detail ? (
          <span className="truncate text-[11px] leading-4 text-content/40" title={detail}>
            {detail}
          </span>
        ) : null}
      </span>
      {open ? (
        <span className="flex shrink-0 items-center gap-0.5 opacity-60 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
          <RowButton label="Mark done" onClick={() => void actions.done(task.id)}>
            <Check className="size-3.5" strokeWidth={1.75} />
          </RowButton>
          <RowButton label="Snooze for an hour" onClick={() => void actions.snooze(task.id)}>
            <Clock className="size-3.5" strokeWidth={1.75} />
          </RowButton>
          <RowButton label="Cancel task" onClick={() => void actions.cancel(task.id)}>
            <X className="size-3.5" strokeWidth={1.75} />
          </RowButton>
        </span>
      ) : (
        <span className="shrink-0 text-[11px] text-content/35">
          {TASK_STATUS_LABEL[task.status]}
        </span>
      )}
    </li>
  );
}

function AddTask({ onAdd }: { onAdd: (title: string) => Promise<unknown> }) {
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string>();
  const submit = () => {
    const text = title.trim();
    if (!text) return;
    setError(undefined);
    void onAdd(text).then(
      () => setTitle(""),
      (reason: unknown) =>
        setError(reason instanceof Error ? reason.message : String(reason)),
    );
  };
  return (
    <form
      className="flex flex-col gap-1 px-1"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <input
        type="text"
        value={title}
        maxLength={TASK_TITLE_MAX}
        placeholder="Add a task…"
        aria-label="Add a task"
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && title) {
            event.preventDefault();
            event.stopPropagation();
            setTitle("");
          }
        }}
        className="h-8 w-full rounded-md border border-stroke bg-transparent px-2.5 text-[12px] text-content outline-none placeholder:text-content/35 focus:border-content/25"
      />
      {error ? (
        <p role="alert" className="px-1 text-[11px] text-rose-500 dark:text-rose-300">
          {error}
        </p>
      ) : null}
    </form>
  );
}

/**
 * The Irgat's task ledger on its own tab: open work grouped by what it waits
 * on, quick Done / Snooze / Cancel, the last few closed, and a way to add one.
 */
export function IrgatTasksList({
  irgatId,
  name,
  tasks,
}: {
  irgatId: string;
  name: string;
  tasks: IrgatTask[] | undefined;
}) {
  const now = useMinute();
  const actions = taskActions(irgatId);
  if (!tasks) return null;
  const open = sortOpenTasks(tasks.filter(isOpenTask), now);
  const closed = tasks
    .filter((task) => !isOpenTask(task))
    .sort((a, b) => Date.parse(b.doneAt ?? b.updatedAt) - Date.parse(a.doneAt ?? a.updatedAt))
    .slice(0, CLOSED_SHOWN);
  const group = (title: string, items: IrgatTask[]) =>
    items.length ? (
      <section key={title} aria-label={title} className="flex flex-col gap-1.5">
        <h4 className="px-2 text-[11px] font-medium uppercase tracking-wide text-content/40">
          {title}
          <span className="ml-1.5 tabular-nums text-content/30">{items.length}</span>
        </h4>
        <ul className="flex flex-col gap-px">
          {items.map((task) => (
            <TaskRow key={task.id} task={task} now={now} actions={actions} />
          ))}
        </ul>
      </section>
    ) : null;
  return (
    <div className="flex flex-col gap-4 pt-1" data-irgat-tasks>
      <AddTask onAdd={actions.add} />
      {open.length ? (
        GROUPS.map(({ status, title }) =>
          group(title, open.filter((task) => task.status === status)),
        )
      ) : (
        <EmptyState icon={CheckCircle}>
          {name} keeps its multi-step work and follow-ups here, like checking a
          certificate renewal in two hours, and wakes itself when one is due.
        </EmptyState>
      )}
      {group("Recently closed", closed)}
    </div>
  );
}
