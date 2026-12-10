import { NO_BRANCH_LABEL } from "../../../features/source-control/model/worktrees";
import {
  OrchestrationSidebarAgents,
} from "../../../features/orchestration/ui/OrchestrationSidebarAgents";
import { Archive, Folder, GitBranch, Pin, Share, Zap } from "../../../shared/ui/icons";
import {
  memo,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { resolveModel } from "../../../features/sessions/model/models";
import { sessionDisplayTitle } from "../../../features/sessions/model/session";
import { ParticleText } from "../../../shared/ui/ParticleText";
import type { PaneEdge } from "../../../features/workspace/model/layout";
import { type SessionListDropTarget } from "../../../features/sessions/model/sessionFolders";
import type { LinkedWorkItem } from "../../../features/sessions/model/session";
import type { SessionSummary } from "../../../features/sessions/data/sessionStore";
import { HarnessIcon } from "../../../features/sessions/ui/HarnessIcon";
import { Popover } from "../../../shared/ui/Popover";
import {
  SessionOrchestrationTaskList,
  SessionStatusBadge,
  SessionWorkItemBadge,
} from "./SessionCardBadges";
import { startSessionCardDrag } from "./sessionCardDrag";
import { formatGitLabel, formatRelative } from "./SessionCardParts";

const SESSION_PREFETCH_DELAY_MS = 120;

export const SessionCard = memo(function SessionCard({
  session,
  isActive,
  isSelected,
  busy,
  done,
  linkedUpdate,
  needsApproval,
  interrupted = false,
  dropTarget,
  compact = false,
  modelInFooter = false,
  statusLabel,
  activity,
  project,
  now,
  onSelect,
  onOpenWorkItem,
  onPrefetch,
  onPlaceOnPane,
  onListDrop,
  onListDropTargetChange,
  onContextMenu,
  onArchive,
  onRename,
  onDelete,
}: {
  session: SessionSummary;
  isActive: boolean;
  isSelected: boolean;
  busy: boolean;
  done: boolean;
  linkedUpdate: boolean;
  needsApproval: boolean;
  /** The agent went away mid-turn; the chat offers Resume. */
  interrupted?: boolean;
  dropTarget?: boolean;
  compact?: boolean;
  /** Shows the model as its provider's mark beside the branch, so the title
   * shares its row with the time and the card is a line shorter. */
  modelInFooter?: boolean;
  /** Stands in for the time, for a session with no state of its own to show. */
  statusLabel?: string;
  /** One line under the title on what the agent is doing now. */
  activity?: string;
  /** Names its project before the branch, where sessions span several. */
  project?: string;
  now: number;
  onSelect: (
    sessionId: string,
    event: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean },
  ) => void;
  onOpenWorkItem?: (item: LinkedWorkItem, sessionId: string) => void;
  onPrefetch?: (sessionId: string) => void;
  onPlaceOnPane?: (sessionId: string, targetId: string, edge: PaneEdge) => void;
  onListDrop?: (draggedId: string, target: SessionListDropTarget) => void;
  onListDropTargetChange?: (target: SessionListDropTarget | null) => void;
  onContextMenu?: (
    sessionId: string,
    e: ReactMouseEvent<HTMLDivElement>,
  ) => void;
  onArchive?: (sessionId: string, archived: boolean) => void;
  onRename?: (sessionId: string) => void;
  onDelete?: (sessionId: string) => void;
}) {
  const skipClickUntil = useRef(0);
  const prefetchTimer = useRef<number | null>(null);
  const orchestrationTooltipRootRef = useRef<HTMLDivElement>(null);
  const orchestrationTooltipId = useId();
  const [dragging, setDragging] = useState(false);
  const [orchestrationTooltipOpen, setOrchestrationTooltipOpen] =
    useState(false);
  const orchestration = session.orchestration;
  const draft = !!session.draft;
  const orchestrationExpanded =
    !!orchestration && (isActive || isSelected || busy);
  const orchestrationDone =
    orchestration?.tasks.filter((task) => task.status === "completed").length ??
    0;
  const title = sessionDisplayTitle(session.title, session.harness);
  const gitLabel = session.worktreeRemoved
    ? NO_BRANCH_LABEL
    : formatGitLabel(session.repo, session.branch);
  const time = formatRelative(session.updatedAt, now);
  const headerRow = !(compact && !orchestrationExpanded) && !modelInFooter;
  const model =
    compact && !orchestrationExpanded
      ? null
      : resolveModel(session.harness, session.model).name;
  const status = (
    <SessionStatusBadge
      needsApproval={needsApproval}
      busy={busy}
      interrupted={interrupted}
      done={done}
      draft={draft}
      orchestration={!!orchestration}
      statusLabel={statusLabel}
      time={time}
    />
  );

  const linkedWorkItem = session.linkedWorkItem;
  const linkedUpdateDot = linkedUpdate ? (
    <span
      title={`Linked ${linkedWorkItem?.kind === "pr" ? "PR" : "issue"} updated since this session`}
      aria-label="Linked work item updated"
      className="size-1.5 shrink-0 rounded-full bg-accent"
    />
  ) : null;
  const workItemBadge = linkedWorkItem ? (
    <SessionWorkItemBadge
      linkedWorkItem={linkedWorkItem}
      sessionId={session.id}
      onOpenWorkItem={onOpenWorkItem}
    />
  ) : null;

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onSelect(session.id, e);
      return;
    }
    if (e.key === "F2" && onRename) {
      e.preventDefault();
      onRename(session.id);
      return;
    }
    if ((e.key === "Delete" || e.key === "Backspace") && onDelete) {
      e.preventDefault();
      onDelete(session.id);
    }
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    // Warm the transcript during the press. Opening stays on click so a
    // drag-to-pane gesture does not switch conversations.
    if (prefetchTimer.current != null) {
      window.clearTimeout(prefetchTimer.current);
      prefetchTimer.current = null;
    }
    onPrefetch?.(session.id);
    startSessionCardDrag(event, {
      sessionId: session.id,
      onPlaceOnPane,
      onListDrop,
      onListDropTargetChange,
      setDragging,
      skipClickUntil,
    });
  };

  useEffect(
    () => () => {
      if (prefetchTimer.current != null) {
        window.clearTimeout(prefetchTimer.current);
        prefetchTimer.current = null;
      }
    },
    [onPrefetch, session.id],
  );

  const schedulePrefetch = () => {
    if (!onPrefetch || prefetchTimer.current != null) return;
    prefetchTimer.current = window.setTimeout(() => {
      prefetchTimer.current = null;
      onPrefetch(session.id);
    }, SESSION_PREFETCH_DELAY_MS);
  };

  const cancelScheduledPrefetch = () => {
    if (prefetchTimer.current == null) return;
    window.clearTimeout(prefetchTimer.current);
    prefetchTimer.current = null;
  };

  const archiveLabel = session.archived ? "Unarchive" : "Archive";
  // Expanding an orchestration card must not move its existing header. Keep
  // the collapsed top inset and give only the new detail area extra room at
  // the bottom.
  const cardPaddingY = orchestrationExpanded
    ? compact
      ? "pb-2.5 pt-1.5"
      : "pb-2.5 pt-2"
    : compact
      ? "py-1.5"
      : "py-2";

  return (
    <div className="group relative">
      <div
        title={title}
        data-session-card={session.id}
        data-orchestration-card={orchestration ? "true" : undefined}
        data-session-selected={isSelected ? "true" : undefined}
        data-tauri-drag-region="false"
        onPointerDown={onPointerDown}
        onPointerEnter={schedulePrefetch}
        onPointerLeave={cancelScheduledPrefetch}
        onClick={(event) => {
          if (performance.now() < skipClickUntil.current) return;
          onSelect(session.id, event);
        }}
        onContextMenu={
          onContextMenu
            ? (event) => onContextMenu(session.id, event)
            : undefined
        }
        className={`relative border flex w-full cursor-default select-none touch-none flex-col rounded-md px-2.5 text-left ${cardPaddingY} ${
          dragging ? "opacity-40" : ""
        } ${
          dropTarget
            ? "text-content border-transparent"
            : isSelected
              ? `bg-accent/15 text-content ${draft ? "border-content/30 border-dashed" : "border-transparent"}`
              : needsApproval
                ? "bg-content/20 text-content border-content/30 border-dashed"
                : isActive
                  ? `bg-selection text-content ${draft ? "border-content/30 border-dashed" : "border-transparent"}`
                  : draft
                    ? "border-content/25 border-dashed text-content/80 hover:bg-content/5 hover:text-content"
                    : `text-content/80 hover:text-content border-transparent ${
                        orchestrationExpanded
                          ? "bg-content/5 hover:bg-content/10"
                          : "hover:bg-content/5"
                      }`
        }`}
      >
        {dropTarget ? (
          <div className="pointer-events-none absolute inset-0 rounded-md bg-accent/20" />
        ) : null}
        <div
          role="button"
          tabIndex={0}
          aria-current={isActive ? "true" : undefined}
          aria-pressed={isSelected}
          data-session-select={session.id}
          onKeyDown={onKeyDown}
          onMouseDown={(event) => {
            if (event.button !== 0) return;
            // Shift-click can trigger :focus-visible. Mouse selection should
            // only highlight the card; Tab can still focus this button.
            event.preventDefault();
            // Clear prior focus too, so shortcuts cannot target another card.
            const focused = event.currentTarget.ownerDocument.activeElement;
            if (focused instanceof HTMLElement) focused.blur();
          }}
          className="rounded-sm outline-none focus-visible:ring-1 focus-visible:ring-accent/50"
        >
          {headerRow ? (
            <span className="relative flex items-center gap-2">
              <span className="flex min-w-0 flex-1 items-center gap-1.5">
                <HarnessIcon
                  harness={session.harness}
                  className="size-3.5 shrink-0"
                />
                <span className="min-w-0 truncate text-[11px] text-content/50">
                  {model}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-1.5">
                {linkedUpdateDot}
                {status}
              </span>
            </span>
          ) : null}
          <span
            className={`relative flex min-w-0 items-center gap-1.5 ${
              headerRow ? "mt-1" : ""
            }`}
          >
            {session.pinned ? (
              <Pin
                className="size-3 shrink-0 text-content/45"
                strokeWidth={1.75}
              />
            ) : null}
            <ParticleText
              text={title}
              className="line-clamp-1 text-[13px] font-semibold leading-snug text-content"
            />
            {headerRow ? null : (
              <span className="ml-auto flex shrink-0 items-center gap-1.5 pl-2">
                {linkedUpdateDot}
                {status}
              </span>
            )}
          </span>
          {activity ? (
            <span
              data-session-activity=""
              className="relative mt-0.5 line-clamp-1 text-[11px] text-content/55"
            >
              {activity}
            </span>
          ) : null}
        </div>
        {orchestrationExpanded ? (
          <OrchestrationSidebarAgents
            leadId={session.id}
            summary={orchestration!}
          />
        ) : null}
        <span data-session-meta className="relative mt-1 flex items-center gap-2">
          {project && !gitLabel ? (
            <span
              className="flex min-w-0 flex-1 items-center gap-1 text-[11px] text-content/45"
              title={session.cwd}
            >
              <Folder className="size-3 shrink-0" strokeWidth={1.75} />
              <span className="min-w-0 truncate">{project}</span>
            </span>
          ) : gitLabel ? (
            <span
              className="flex min-w-0 flex-1 items-center gap-1 text-[11px] text-content/45"
              title={session.worktreeCwd ? `${gitLabel}\n${session.worktreeCwd}` : gitLabel}
            >
              <GitBranch className="size-3 shrink-0" strokeWidth={1.75} />
              <span className="min-w-0 truncate">
                {project ? `${project} · ${gitLabel}` : gitLabel}
              </span>
            </span>
          ) : (
            <span className="min-w-0 flex-1" />
          )}
          <span className="relative flex shrink-0 items-center gap-px">
            {/* Just the provider's mark; the model's name slides out beside
                it while the card is hovered or focused. */}
            {modelInFooter && model ? (
              <span
                title={model}
                className="flex min-w-0 items-center text-[11px] text-content/50"
              >
                <span className="max-w-0 truncate pr-0 opacity-0 transition-[max-width,opacity,padding] duration-200 ease-out group-focus-within:max-w-32 group-focus-within:pr-1.5 group-focus-within:opacity-100 group-hover:max-w-32 group-hover:pr-1.5 group-hover:opacity-100 motion-reduce:transition-none">
                  {model}
                </span>
                <HarnessIcon
                  harness={session.harness}
                  className="size-3.5 shrink-0"
                />
              </span>
            ) : null}
            {onArchive ? (
              <button
                type="button"
                data-no-drag
                data-tauri-drag-region="false"
                title={archiveLabel}
                aria-label={`${archiveLabel} ${title}`}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  onArchive(session.id, !session.archived);
                }}
                className="pointer-events-none grid size-5 place-items-center rounded-md text-content/50 opacity-0 hover:bg-content/10 hover:text-content group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100"
              >
                <Archive className="size-3 shrink-0" strokeWidth={1.75} />
              </button>
            ) : null}
            {workItemBadge}
            {session.automationId ? (
              <span
                data-automation-icon
                role="img"
                title="Started by an automation"
                aria-label="Started by an automation"
                className="grid size-5 -mr-1 shrink-0 place-items-center text-amber-400"
              >
                <Zap className="size-3" strokeWidth={1.75} />
              </span>
            ) : null}
            {orchestration ? (
              <div
                ref={orchestrationTooltipRootRef}
                className="relative shrink-0"
                onMouseEnter={() => setOrchestrationTooltipOpen(true)}
                onMouseLeave={() => setOrchestrationTooltipOpen(false)}
              >
                <button
                  type="button"
                  data-no-drag
                  data-tauri-drag-region="false"
                  data-orchestration-icon
                  aria-label={`Orchestrator, ${orchestration.tasks.length} ${
                    orchestration.tasks.length === 1 ? "subagent" : "subagents"
                  }, ${orchestrationDone} done`}
                  aria-describedby={
                    orchestrationTooltipOpen
                      ? orchestrationTooltipId
                      : undefined
                  }
                  onPointerDown={(event) => event.stopPropagation()}
                  onFocus={() => setOrchestrationTooltipOpen(true)}
                  onBlur={() => setOrchestrationTooltipOpen(false)}
                  onClick={(event) => {
                    event.stopPropagation();
                    setOrchestrationTooltipOpen(false);
                    onSelect(session.id, event);
                  }}
                  className="grid size-5 shrink-0 place-items-center rounded-md text-fuchsia-300/65 hover:bg-content/10 hover:text-fuchsia-200/90"
                >
                  <Share className="size-3" />
                </button>
              </div>
            ) : null}
          </span>
        </span>
      </div>
      {orchestration && orchestrationTooltipOpen ? (
        <Popover
          anchor={orchestrationTooltipRootRef}
          side="right"
          align="end"
          width={248}
          maxHeight={320}
          role="tooltip"
          id={orchestrationTooltipId}
          className="pointer-events-none overflow-y-auto p-2.5"
        >
          <div className="flex items-center justify-between gap-3">
            <span className="text-[11px] font-semibold text-content/85">
              Subagents
            </span>
            <span className="shrink-0 text-[10px] tabular-nums text-content/45">
              {orchestrationDone}/{orchestration.tasks.length} done
            </span>
          </div>
          <SessionOrchestrationTaskList
            sessionId={session.id}
            orchestration={orchestration}
          />
        </Popover>
      ) : null}
    </div>
  );
});
