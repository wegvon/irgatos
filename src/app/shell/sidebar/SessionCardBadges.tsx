import { openUrl } from "@tauri-apps/plugin-opener";
import {
  Check,
  CircleAlert,
  CircleDashed,
  CircleDot,
  GitPullRequest,
  RotateCcw,
} from "../../../shared/ui/icons";
import { MOD } from "../../../platform/tauri/platform";
import { orchestrationTaskLabel } from "../../../features/orchestration/model/orchestrationSummary";
import { taskWaitReason } from "../../../features/orchestration/model/orchestrationWaiting";
import { orchestrator } from "../../../features/orchestration/model/orchestration";
import type { LinkedWorkItem } from "../../../features/sessions/model/session";
import { HarnessIcon } from "../../../features/sessions/ui/HarnessIcon";
import { TerminalSpinner } from "../../../features/sessions/ui/TerminalSpinner";
import type {
  OrchestrationSummary,
} from "../../../features/orchestration/model/orchestrationSummary";

/** The card's state: approval, working, interrupted, done, draft, or its time. */
export function SessionStatusBadge({
  needsApproval,
  busy,
  interrupted,
  done,
  draft,
  orchestration,
  statusLabel,
  time,
}: {
  needsApproval: boolean;
  busy: boolean;
  interrupted: boolean;
  done: boolean;
  draft: boolean;
  orchestration: boolean;
  statusLabel?: string;
  time: string;
}) {
  const statusClass = needsApproval
    ? "text-amber-400"
    : busy
      ? "text-accent"
      : interrupted
        ? "text-rose-400"
        : done
        ? "text-emerald-400"
        : draft
          ? "text-content/55"
          : "text-content/45";
  return (
    <span
      data-session-status={
        needsApproval
          ? "attention"
          : busy
            ? "working"
            : interrupted
              ? "interrupted"
              : done
                ? "done"
                : draft
                  ? "draft"
                  : "idle"
      }
      className={`flex shrink-0 items-center gap-1 text-[11px] tabular-nums ${statusClass}`}
    >
      {needsApproval ? (
        <>
          <CircleAlert className="size-3" strokeWidth={1.75} />
          <span>{orchestration ? "Needs input" : "Need approval"}</span>
        </>
      ) : busy ? (
        <>
          <TerminalSpinner className="inline-block w-3 select-none text-center text-[11px] leading-none text-accent" />
          <span>Working...</span>
        </>
      ) : interrupted ? (
        <span
          className="flex items-center gap-1"
          title="The agent stopped mid-turn. Open the chat to resume it."
          data-session-interrupted-badge
        >
          <RotateCcw className="size-3" strokeWidth={1.75} />
          <span>Interrupted</span>
        </span>
      ) : done ? (
        <>
          <Check className="size-3" strokeWidth={2.25} />
          <span>Done</span>
        </>
      ) : draft ? (
        <>
          <CircleDashed className="size-3" strokeWidth={1.75} />
          <span>Draft</span>
        </>
      ) : (
        <span>{statusLabel ?? time}</span>
      )}
    </span>
  );
}

/** Opens the linked PR or issue beside the session ({MOD}-click for GitHub). */
export function SessionWorkItemBadge({
  linkedWorkItem,
  sessionId,
  onOpenWorkItem,
}: {
  linkedWorkItem: LinkedWorkItem;
  sessionId: string;
  onOpenWorkItem?: (item: LinkedWorkItem, sessionId: string) => void;
}) {
  return (
    <button
      type="button"
      data-no-drag
      data-tauri-drag-region="false"
      title={`Open ${linkedWorkItem.kind === "pr" ? "PR" : "issue"} #${linkedWorkItem.number} beside this session (${MOD}-click for GitHub)`}
      aria-label={`Open ${linkedWorkItem.kind === "pr" ? "PR" : "issue"} #${linkedWorkItem.number}`}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (event.metaKey || event.ctrlKey) {
          void openUrl(linkedWorkItem.url).catch(() => undefined);
          return;
        }
        if (onOpenWorkItem) onOpenWorkItem(linkedWorkItem, sessionId);
        else void openUrl(linkedWorkItem.url).catch(() => undefined);
      }}
      onAuxClick={(event) => {
        if (event.button !== 1) return;
        event.preventDefault();
        event.stopPropagation();
        void openUrl(linkedWorkItem.url).catch(() => undefined);
      }}
      className="flex shrink-0 cursor-pointer items-center gap-0.5 rounded px-0.5 text-[11px] tabular-nums text-accent hover:underline"
    >
      {linkedWorkItem.kind === "pr" ? (
        <GitPullRequest className="size-3" strokeWidth={1.75} />
      ) : (
        <CircleDot className="size-3" strokeWidth={1.75} />
      )}
      <span>#{linkedWorkItem.number}</span>
    </button>
  );
}

/** Subagent rows in the orchestration tooltip. */
export function SessionOrchestrationTaskList({
  sessionId,
  orchestration,
}: {
  sessionId: string;
  orchestration: OrchestrationSummary;
}) {
  return (
    <div className="mt-1.5 flex flex-col gap-0.5">
      {orchestration.tasks.map((task) => {
        // Hover shows why a queued agent waits, not a bare "Queued".
        const liveRun = orchestrator.run(sessionId);
        const liveTask = liveRun?.tasks.find(
          (entry) => entry.sessionId === task.sessionId,
        );
        const label = orchestrationTaskLabel(
          task,
          orchestration,
          liveRun && liveTask
            ? taskWaitReason(liveRun, liveTask)
            : undefined,
        );
        return (
          <div
            key={task.sessionId}
            className="flex min-w-0 items-center gap-1.5 rounded-md px-1 py-1"
          >
            <HarnessIcon
              harness={task.harness}
              className="size-3.5 shrink-0 opacity-75"
            />
            <span className="min-w-0 flex-1 truncate text-[11px] text-content/75">
              {task.title}
            </span>
            <span
              className={`shrink-0 text-[10px] ${
                task.needsInput ||
                task.status === "failed" ||
                task.status === "blocked" ||
                task.status === "interrupted"
                  ? "text-amber-400"
                  : label === "Working"
                    ? "text-accent"
                    : task.status === "completed"
                      ? "text-emerald-400"
                      : "text-content/45"
              }`}
            >
              {label}
            </span>
          </div>
        );
      })}
    </div>
  );
}
