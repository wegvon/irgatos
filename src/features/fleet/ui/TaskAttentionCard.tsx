import { CheckCircle, ChevronRight, CircleAlert } from "../../../shared/ui/icons";
import { formatLiveElapsed } from "../../sessions/model/liveAgents";
import type { WaitingUserTask } from "../../irgats/hooks/useTaskLedger";
import {
  FLEET_CARD,
  FLEET_CARD_HEAD,
  FLEET_CARD_WAITING,
  FLEET_ICON_TILE,
} from "./cardStyles";

/** Only the tasks a filter's text appears in: title, Irgat, target or note. */
export function filterWaitingTasks(
  entries: readonly WaitingUserTask[],
  query: string,
): readonly WaitingUserTask[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return entries;
  return entries.filter((entry) =>
    [entry.task.title, entry.irgatName, entry.task.target, entry.task.lastNote]
      .filter(Boolean)
      .join("\n")
      .toLocaleLowerCase()
      .includes(needle),
  );
}

/**
 * A task an Irgat handed to the user: what it is, what they need to do, and
 * the way to its chat or to mark it done.
 */
export function TaskAttentionCard({
  entry,
  now,
  onOpen,
  onDone,
}: {
  entry: WaitingUserTask;
  now: number;
  onOpen?: () => void;
  onDone: () => void;
}) {
  const { task } = entry;
  return (
    <article
      data-fleet-task={task.id}
      className={`${FLEET_CARD} ${FLEET_CARD_WAITING}`}
    >
      <button
        type="button"
        disabled={!onOpen}
        onClick={onOpen}
        aria-label={`Open ${entry.irgatName}`}
        className={`${FLEET_CARD_HEAD} enabled:hover:bg-content/[0.03]`}
      >
        <span className={FLEET_ICON_TILE}>
          <CheckCircle
            className="size-4 shrink-0"
            style={{ color: entry.color }}
            strokeWidth={1.75}
          />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-px">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate text-[13px] font-medium leading-5 tracking-[-0.005em] text-content">
              {task.title}
            </span>
            <span className="ml-auto shrink-0 pl-1 text-[11px] tabular-nums text-content/35">
              {formatLiveElapsed(Date.parse(task.updatedAt), now)} ago
            </span>
          </span>
          <span className="truncate text-[11px] leading-4 text-content/45">
            {[entry.irgatName, "task", task.target].filter(Boolean).join(" · ")}
          </span>
        </span>
        {onOpen ? (
          <ChevronRight className="size-3.5 shrink-0 text-content/25 transition-colors group-hover:text-content/50" />
        ) : null}
      </button>
      <div
        data-fleet-request="task"
        className="flex flex-col gap-2 border-t border-stroke px-3 py-2 sm:flex-row sm:items-center"
      >
        <span className="flex min-w-0 flex-1 items-start gap-1.5 text-[12px] text-content/80">
          <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-amber-400" strokeWidth={1.75} />
          <span className="line-clamp-2 min-w-0 leading-relaxed">
            {task.lastNote ?? `${entry.irgatName} is waiting on you for this.`}
          </span>
        </span>
        <span className="flex shrink-0 gap-2">
          {onOpen ? (
            <button
              type="button"
              className="flex-1 rounded-md bg-content px-3 py-1 text-[12px] font-medium text-background-base hover:bg-content/80 sm:flex-none"
              onClick={onOpen}
            >
              Open chat
            </button>
          ) : null}
          <button
            type="button"
            className="flex-1 rounded-md bg-content/10 px-3 py-1 text-[12px] font-medium text-content/70 hover:bg-content/20 sm:flex-none"
            onClick={onDone}
          >
            Mark done
          </button>
        </span>
      </div>
    </article>
  );
}
