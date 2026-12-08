import { viewOwnsKey } from "../../workspace/model/surfaceDock";
import { useEffect, useMemo, useRef, useState } from "react";
import { useStableValue } from "../../../shared/hooks/useStableValue";
import { projectName } from "../../../shared/lib/paths";
import { LoaderCircle } from "../../../shared/ui/icons";
import { isFreeChatCwd } from "../../freechat/model/freeChatPath";
import { mergeBoards, waitingCount } from "../model/allBoards";
import type { LiveCardSession } from "../model/cardSession";
import {
  kanbanProject,
  loadKanbanBoard,
  moveKanbanCard,
  peekKanbanBoard,
  subscribeKanban,
  type KanbanBoard,
  type KanbanCard,
} from "../model/kanban";
import { boardLinks, doneColumn } from "../model/cardLinks";
import { BoardToast, UNDO_MS, type Notice, type NoticeInput } from "./BoardToast";
import { CardApprovalActions, SessionChip } from "./CardSession";
import { CardQuickActions, type CardQuickHandlers } from "./CardQuickActions";
import { KanbanCardItem } from "./KanbanCardItem";

/** Done fills up over time; the newest stay in view. */
const DONE_SHOWN = 20;

type Props = {
  /** Every project whose board is shown, in rail order. */
  projects: readonly string[];
  liveSessions?: ReadonlyMap<string, LiveCardSession>;
  onApproval?: (sessionId: string, requestId: number, decision: "allow" | "deny") => void;
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  /** Opens the card on its own project's board. */
  onOpenCard: (project: string, cardId: string) => void;
  handlers: CardQuickHandlers;
};

function boardName(project: string): string {
  return isFreeChatCwd(project) ? "Chats" : projectName(project);
}

/** Every project's board as one, so all work in progress shows at a glance. */
export function AllProjectsBoard({
  projects,
  liveSessions,
  onApproval,
  onOpenSession,
  onOpenCard,
  handlers,
}: Props) {
  // Keeps its identity while the same projects are shown.
  const keys = useStableValue(
    useMemo(() => [...new Set(projects.map(kanbanProject))], [projects]),
  );
  const [boards, setBoards] = useState<ReadonlyMap<string, KanbanBoard>>(() => {
    const cached = new Map<string, KanbanBoard>();
    for (const key of keys) {
      const board = peekKanbanBoard(key);
      if (board) cached.set(key, board);
    }
    return cached;
  });
  const [loading, setLoading] = useState(() => keys.some((key) => !peekKanbanBoard(key)));
  const [failed, setFailed] = useState<string[]>([]);

  useEffect(() => {
    let active = true;
    const load = (key: string) =>
      loadKanbanBoard(key).then(
        (board) => {
          if (!active) return;
          setBoards((current) => new Map(current).set(key, board));
          setFailed((current) => current.filter((entry) => entry !== key));
        },
        () => {
          if (active) setFailed((current) => (current.includes(key) ? current : [...current, key]));
        },
      );
    void Promise.all(keys.map(load)).then(() => {
      if (active) setLoading(false);
    });
    const stop = subscribeKanban((project) => {
      if (keys.includes(project)) void load(project);
    });
    return () => {
      active = false;
      stop();
    };
  }, [keys]);

  const [notice, setNotice] = useState<Notice | null>(null);
  const noticeSeq = useRef(0);
  const pushNotice = (next: NoticeInput) => {
    noticeSeq.current += 1;
    setNotice({ ...next, id: noticeSeq.current });
  };
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(
      () => setNotice((current) => (current?.id === notice.id ? null : current)),
      notice.kind === "undo" ? UNDO_MS : UNDO_MS * 1.5,
    );
    return () => window.clearTimeout(timer);
  }, [notice]);
  const runUndo = () => {
    if (notice?.kind !== "undo") return false;
    setNotice(null);
    notice.undo();
    return true;
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!viewOwnsKey(event, "kanban")) return;
      if (
        event.key.toLowerCase() !== "z" ||
        !(event.metaKey || event.ctrlKey) ||
        event.shiftKey ||
        event.defaultPrevented
      )
        return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      if (runUndo()) event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const linksByProject = useMemo(() => {
    const map = new Map<string, ReturnType<typeof boardLinks>>();
    for (const [key, board] of boards) map.set(key, boardLinks(board));
    return map;
  }, [boards]);
  const linksFor = (project: string, card: KanbanCard) =>
    linksByProject.get(kanbanProject(project))?.(card);

  const waiting = (card: KanbanCard) =>
    !!card.session && liveSessions?.get(card.session.id)?.status === "needs-input";
  const shown = keys.flatMap((key) => {
    const board = boards.get(key);
    return board ? [board] : [];
  });
  const columns = mergeBoards(shown, waiting);
  const waitingTotal = waitingCount(columns, waiting);
  const running = columns.reduce(
    (total, column) =>
      total +
      column.entries.filter(
        (entry) =>
          !!entry.card.session &&
          liveSessions?.get(entry.card.session.id)?.status === "running",
      ).length,
    0,
  );

  /** Moves the card on screen at once; the store follows. */
  const place = (project: string, card: KanbanCard, columnId: string, index: number) =>
    setBoards((current) => {
      const next = new Map(current);
      const key = kanbanProject(project);
      const entry = next.get(key);
      if (!entry) return current;
      next.set(key, {
        ...entry,
        columns: entry.columns.map((column) => {
          const rest = column.cards.filter((item) => item.id !== card.id);
          if (column.id !== columnId) return { ...column, cards: rest };
          const at = Math.min(Math.max(index, 0), rest.length);
          return {
            ...column,
            cards: [...rest.slice(0, at), { ...card, columnId, updatedAt: Date.now() }, ...rest.slice(at)],
          };
        }),
      });
      return next;
    });

  const complete = async (project: string, card: KanbanCard) => {
    const board = boards.get(kanbanProject(project));
    const done = board ? doneColumn(board) : undefined;
    if (!board || !done) throw new Error("This board has no Done column");
    const from = board.columns.find((column) => column.id === card.columnId);
    const index = from ? from.cards.findIndex((item) => item.id === card.id) : -1;
    await moveKanbanCard(card.id, done.id, 0);
    place(project, card, done.id, 0);
    if (!from || index < 0) return;
    pushNotice({
      kind: "undo",
      text: `Completed “${card.title}”`,
      undo: () => {
        place(project, card, from.id, index);
        moveKanbanCard(card.id, from.id, index).catch((reason: unknown) => {
          pushNotice({
            kind: "error",
            text: `Couldn't move it back. ${reason instanceof Error ? reason.message : String(reason)}`,
          });
          void loadKanbanBoard(kanbanProject(project)).then((fresh) =>
            setBoards((current) => new Map(current).set(kanbanProject(project), fresh)),
          );
        });
      },
    });
  };

  if (keys.length === 0)
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 pb-12 text-center text-[12px] text-content/50">
        Add a project to see its work here.
      </div>
    );

  return (
    <div data-kanban-all className="relative flex min-h-0 flex-1 flex-col">
      <div
        data-kanban-all-summary
        className="flex shrink-0 items-center gap-3 border-b border-stroke px-4 py-1.5 text-[11.5px] text-content/55"
      >
        <span>
          {shown.length} {shown.length === 1 ? "project" : "projects"}
        </span>
        {waitingTotal ? (
          <span className="font-medium text-amber-400">{waitingTotal} waiting on you</span>
        ) : (
          <span>Nothing waiting on you</span>
        )}
        {running ? <span>{running} running</span> : null}
        {loading ? <LoaderCircle className="size-3 animate-spin text-content/40" /> : null}
        {failed.length ? (
          <span className="text-red-400" title={failed.join("\n")}>
            {failed.length === 1 ? "1 board" : `${failed.length} boards`} could not load
          </span>
        ) : null}
      </div>
      <div className="flex min-h-0 flex-1 items-start gap-3 overflow-x-auto overscroll-x-contain px-4 pb-4 pt-3">
        {columns.map((column) => {
          const isDone = column.entries.length > 0 && column.entries.every((entry) => entry.done);
          const entries = isDone ? column.entries.slice(0, DONE_SHOWN) : column.entries;
          const hidden = column.entries.length - entries.length;
          return (
            <section
              key={column.key}
              aria-label={column.title}
              data-kanban-all-column={column.key}
              className="flex max-h-full w-72 shrink-0 flex-col rounded-xl bg-content/4"
            >
              <header className="flex h-9 shrink-0 items-center gap-2 px-3 text-[12.5px] font-medium text-content/80">
                <span className="min-w-0 flex-1 truncate">{column.title}</span>
                <span className="text-[11px] tabular-nums text-content/40">{column.entries.length}</span>
              </header>
              <div className="flex min-h-0 flex-col gap-2 overflow-y-auto px-2 pb-2">
                {entries.map(({ card, project, done }) => {
                  const live = card.session ? liveSessions?.get(card.session.id) : undefined;
                  const links = linksFor(project, card);
                  return (
                    <KanbanCardItem
                      key={`${project}\u0000${card.id}`}
                      card={card}
                      links={links}
                      attention={waiting(card)}
                      onClick={() => onOpenCard(project, card.id)}
                      accessory={
                        <>
                          <span
                            data-kanban-card-project
                            className="inline-flex h-4.5 max-w-32 shrink-0 items-center truncate rounded bg-content/8 px-1.5 text-[10.5px] text-content/60"
                            title={project}
                          >
                            {boardName(project)}
                          </span>
                          <SessionChip
                            card={card}
                            live={live}
                            chat={isFreeChatCwd(project)}
                            onOpen={onOpenSession ? (id) => void onOpenSession(id) : undefined}
                          />
                          {card.session && live?.approval && onApproval ? (
                            <CardApprovalActions
                              compact
                              sessionId={card.session.id}
                              approval={live.approval}
                              onApproval={onApproval}
                            />
                          ) : null}
                          <CardQuickActions
                            card={card}
                            project={project}
                            live={live}
                            done={done}
                            waiting={!!links?.waitingOn.length}
                            handlers={handlers}
                            onComplete={() => complete(project, card)}
                          />
                        </>
                      }
                    />
                  );
                })}
                {hidden > 0 ? (
                  <span className="px-1 py-1 text-[11px] text-content/40">{hidden} older</span>
                ) : null}
                {column.entries.length === 0 ? (
                  <span className="px-1 py-2 text-[11.5px] text-content/35">No cards</span>
                ) : null}
              </div>
            </section>
          );
        })}
      </div>
      <BoardToast notice={notice} onUndo={runUndo} onDismiss={() => setNotice(null)} />
    </div>
  );
}
