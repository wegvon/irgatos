import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from "react";
import { viewOwnsKey } from "../../workspace/model/surfaceDock";
import { useStableValue } from "../../../shared/hooks/useStableValue";
import { projectName } from "../../../shared/lib/paths";
import {
  Check,
  ChevronDown,
  ChevronRight,
  LoaderCircle,
  MessageSquare,
  Plus,
  Search,
  X,
} from "../../../shared/ui/icons";
import { isFreeChatCwd } from "../../freechat/model/freeChatPath";
import { irgatLook, irgatsView, subscribeIrgats } from "../../irgats/model/irgat";
import { useIrgatTaskLists } from "../../irgats/hooks/useTaskLedger";
import {
  OPEN_TASK_STATUSES,
  TASK_STATUS_LABEL,
  taskActions,
  type IrgatTask,
} from "../../irgats/model/irgatTasks";
import { mergeBoards, waitingCount } from "../model/allBoards";
import type { LiveCardSession } from "../model/cardSession";
import {
  DEFAULT_KANBAN_COLUMNS,
  KANBAN_ANY_PROJECT,
  createKanbanCard,
  createKanbanColumn,
  deleteKanbanCard,
  kanbanProject,
  linkKanbanSession,
  loadKanbanBoard,
  moveKanbanCard,
  peekKanbanBoard,
  relateKanbanCard,
  restoreKanbanCard,
  setKanbanCardMeta,
  subscribeKanban,
  updateKanbanCard,
  type BoardSummary,
  type KanbanBoard,
  type KanbanCard,
  type KanbanCardInput,
  type KanbanCardMeta,
} from "../model/kanban";
import {
  findCard,
  insertCardInBoard,
  moveCardInBoard,
  removeCardFromBoard,
  replaceCardInBoard,
} from "../model/boardOps";
import { boardLinks, doneColumn, type CardLinks } from "../model/cardLinks";
import { BoardToast, UNDO_MS, type Notice, type NoticeInput } from "./BoardToast";
import { CardApprovalActions, CardSessionSection, SessionChip } from "./CardSession";
import { CardDialog } from "./CardDialog";
import { CardQuickActions, type CardQuickHandlers } from "./CardQuickActions";
import { KanbanCardItem } from "./KanbanCardItem";

/** Done fills up over time; the newest stay in view. */
const DONE_SHOWN = 20;
/** On the board at once in the 24/7 list; the rest are a click away in Fleet. */
const TASKS_SHOWN = 12;

type Props = {
  /** Every project whose board is shown, in rail order. */
  projects: readonly string[];
  liveSessions?: ReadonlyMap<string, LiveCardSession>;
  onApproval?: (sessionId: string, requestId: number, decision: "allow" | "deny") => void;
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  onStartSession?: (card: KanbanCard, project: string) => void;
  /** Starts a chat under an Irgat to get the card done. */
  onRunCardWithIrgat?: (project: string, card: KanbanCard, irgatId: string) => void;
  /** Every board the app holds, so a card can be filed on any of them. */
  summaries?: readonly BoardSummary[];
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
  onStartSession,
  onRunCardWithIrgat,
  summaries,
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
  /** The newest load; an answer to an older one is dropped. */
  const loadSeq = useRef(0);

  useEffect(() => {
    loadSeq.current += 1;
    const mine = loadSeq.current;
    let active = true;
    const current = () => active && mine === loadSeq.current;
    const apply = (key: string, board: KanbanBoard) => {
      if (!current()) return;
      setBoards((cached) => new Map(cached).set(key, board));
      setFailed((cached) => cached.filter((entry) => entry !== key));
    };
    const load = (key: string) =>
      loadKanbanBoard(key).then(
        (board) => apply(key, board),
        () => {
          if (!current()) return;
          setFailed((cached) => (cached.includes(key) ? cached : [...cached, key]));
        },
      );
    void Promise.all(keys.map(load)).then(() => {
      if (current()) setLoading(false);
    });
    const stop = subscribeKanban((project) => {
      if (!current()) return;
      for (const key of keys) {
        if (project === key || project === KANBAN_ANY_PROJECT) void load(key);
      }
    });
    return () => {
      active = false;
      stop();
    };
  }, [keys]);

  const refreshBoard = useCallback(async (project: string) => {
    const key = kanbanProject(project);
    const mine = loadSeq.current;
    try {
      const fresh = await loadKanbanBoard(key);
      if (mine !== loadSeq.current) return;
      setBoards((cached) => new Map(cached).set(key, fresh));
      setFailed((cached) => cached.filter((entry) => entry !== key));
    } catch {
      // The notice already said the save did not land.
    }
  }, []);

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
  /** A one-line answer to an add or a move, where the work is. */
  const [status, setStatus] = useState<string | null>(null);
  useEffect(() => {
    if (!status) return;
    const timer = window.setTimeout(() => setStatus(null), 6000);
    return () => window.clearTimeout(timer);
  }, [status]);
  const runUndo = () => {
    if (notice?.kind !== "undo") return false;
    setNotice(null);
    notice.undo();
    return true;
  };
  const runUndoRef = useRef(runUndo);
  runUndoRef.current = runUndo;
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
      if (runUndoRef.current()) event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const labels = useMemo(() => new Map(summaries?.map((entry) => [entry.project, entry.title])), [
    summaries,
  ]);
  const labelOf = useCallback(
    (project: string) => labels.get(kanbanProject(project))?.trim() || boardName(project),
    [labels],
  );

  /** A card's parent, sub-tasks and blockers, read once per board. */
  const linksByProject = useMemo(() => {
    const map = new Map<string, (card: KanbanCard) => CardLinks>();
    for (const [key, board] of boards) map.set(key, boardLinks(board));
    return map;
  }, [boards]);
  const linksFor = (project: string, card: KanbanCard) =>
    linksByProject.get(kanbanProject(project))?.(card);

  const waiting = useCallback(
    (card: KanbanCard) =>
      !!card.session && liveSessions?.get(card.session.id)?.status === "needs-input",
    [liveSessions],
  );
  const shown = useMemo(
    () =>
      keys.flatMap((key) => {
        const board = boards.get(key);
        return board ? [board] : [];
      }),
    [boards, keys],
  );
  const columns = useMemo(() => mergeBoards(shown, waiting), [shown, waiting]);
  const waitingTotal = waitingCount(columns, waiting);
  const running = useMemo(
    () =>
      columns.reduce(
        (total, column) =>
          total +
          column.entries.filter(
            (entry) =>
              !!entry.card.session &&
              liveSessions?.get(entry.card.session.id)?.status === "running",
          ).length,
        0,
      ),
    [columns, liveSessions],
  );

  const [query, setQuery] = useState("");
  const [assignee, setAssignee] = useState("");
  const [needsMe, setNeedsMe] = useState(false);
  const [showAllDone, setShowAllDone] = useState(false);
  const [openCard, setOpenCard] = useState<{ project: string; cardId: string } | null>(null);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [movingTask, setMovingTask] = useState<string | null>(null);

  const roster = useSyncExternalStore(subscribeIrgats, irgatsView);
  const irgats = useMemo(
    () => roster.map((irgat) => ({ id: irgat.id, ...irgatLook(irgat) })),
    [roster],
  );

  /** Urgent work, whatever is waiting on the user, or a deadline already gone. */
  const urgent = useCallback(
    (card: KanbanCard) =>
      waiting(card) ||
      card.priority === "urgent" ||
      card.priority === "high" ||
      (!!card.dueAt && card.dueAt > 0 && card.dueAt < Date.now()),
    [waiting],
  );
  const filtering = query.trim().length > 0 || assignee !== "" || needsMe;
  const visible = useMemo(() => {
    const text = query.trim().toLowerCase();
    const matches = (card: KanbanCard) => {
      if (assignee && card.assigneeIrgatId !== assignee) return false;
      if (needsMe && !urgent(card)) return false;
      if (!text) return true;
      return (
        card.title.toLowerCase().includes(text) ||
        card.notes.toLowerCase().includes(text) ||
        card.labels.some((label) => label.toLowerCase().includes(text))
      );
    };
    return columns
      .map((column) => ({
        ...column,
        entries: column.entries.filter((entry) => matches(entry.card)),
      }))
      .filter((column) => column.entries.length > 0 || !filtering);
  }, [assignee, columns, filtering, needsMe, query, urgent]);
  const shownCards = visible.reduce((total, column) => total + column.entries.length, 0);
  const totalCards = columns.reduce((total, column) => total + column.entries.length, 0);

  /** Every board a card can be filed on: the hand-made ones and the shown ones. */
  const boardChoices = useMemo(() => {
    const choices = new Map<string, string>();
    for (const summary of summaries ?? []) {
      choices.set(summary.project, summary.title?.trim() || boardName(summary.project));
    }
    for (const key of keys) if (!choices.has(key)) choices.set(key, boardName(key));
    return [...choices].map(([project, title]) => ({ project, title }));
  }, [keys, summaries]);
  const [target, setTarget] = useState("");
  const addTarget = boardChoices.some((choice) => choice.project === target)
    ? target
    : (boardChoices[0]?.project ?? "");

  const addCardTo = useCallback(
    async (project: string, title: string, notes: string, irgatId?: string) => {
      const board = boards.get(kanbanProject(project)) ?? (await loadKanbanBoard(project));
      const column =
        board.columns[0] ??
        (await createKanbanColumn(
          board.id,
          crypto.randomUUID(),
          DEFAULT_KANBAN_COLUMNS[0] ?? "Backlog",
        ));
      const card = await createKanbanCard(column.id, {
        id: crypto.randomUUID(),
        title,
        notes,
        labels: [],
      });
      if (irgatId) await setKanbanCardMeta(card.id, { assigneeIrgatId: irgatId });
      await refreshBoard(project);
      return card;
    },
    [boards, refreshBoard],
  );

  const [addTitle, setAddTitle] = useState("");
  const [adding, setAdding] = useState(false);
  const quickAdd = (event: FormEvent) => {
    event.preventDefault();
    const title = addTitle.trim();
    if (!title || adding || !addTarget) return;
    setAdding(true);
    void addCardTo(addTarget, title, "", assignee || undefined)
      .then(() => {
        setAddTitle("");
        setStatus(`Added “${title}” to ${labelOf(addTarget)}.`);
      })
      .catch((reason: unknown) => setStatus(`Couldn't add the card. ${errorText(reason)}`))
      .finally(() => setAdding(false));
  };

  const openSession = (sessionId: string) => {
    if (!onOpenSession) return;
    void Promise.resolve(onOpenSession(sessionId)).catch((reason: unknown) => {
      pushNotice({ kind: "error", text: `Couldn't open that session. ${errorText(reason)}` });
    });
  };

  const editBoard = (project: string, change: (board: KanbanBoard) => KanbanBoard) =>
    setBoards((cached) => {
      const key = kanbanProject(project);
      const entry = cached.get(key);
      if (!entry) return cached;
      const next = change(entry);
      if (next === entry) return cached;
      const map = new Map(cached);
      map.set(key, next);
      return map;
    });

  const persist = (write: Promise<unknown>, project: string) => {
    write.catch((reason: unknown) => {
      pushNotice({ kind: "error", text: `Couldn't save that change. ${errorText(reason)}` });
      void refreshBoard(project);
    });
  };

  /** Moves the card on screen at once; the store follows. */
  const place = (project: string, cardId: string, columnId: string, index: number) =>
    editBoard(project, (board) => moveCardInBoard(board, cardId, { columnId, index }));

  const complete = async (project: string, card: KanbanCard) => {
    const board = boards.get(kanbanProject(project));
    const done = board ? doneColumn(board) : undefined;
    if (!board || !done) throw new Error("This board has no Done column");
    const from = board.columns.find((column) => column.id === card.columnId);
    const index = from ? from.cards.findIndex((item) => item.id === card.id) : -1;
    await moveKanbanCard(card.id, done.id, 0);
    place(project, card.id, done.id, 0);
    if (!from || index < 0) return;
    pushNotice({
      kind: "undo",
      text: `Completed “${card.title}”`,
      undo: () => {
        place(project, card.id, from.id, index);
        persist(moveKanbanCard(card.id, from.id, index), project);
      },
    });
  };

  /** The dialog's edits, kept on screen while the write lands. */
  const saveCard = (project: string, input: KanbanCardInput) => {
    editBoard(project, (board) => {
      const found = findCard(board, input.id);
      if (!found) return board;
      return replaceCardInBoard(board, { ...found.card, ...input, updatedAt: Date.now() });
    });
    persist(updateKanbanCard(input), project);
  };

  const moveCardTo = (project: string, cardId: string, columnId: string) => {
    const board = boards.get(kanbanProject(project));
    const column = board?.columns.find((item) => item.id === columnId);
    if (!board || !column) return;
    const index = column.cards.filter((item) => item.id !== cardId).length;
    place(project, cardId, columnId, index);
    persist(moveKanbanCard(cardId, columnId, index), project);
  };

  const setMeta = (project: string, cardId: string, meta: KanbanCardMeta) => {
    persist(
      setKanbanCardMeta(cardId, meta).then(() => refreshBoard(project)),
      project,
    );
    if (meta.archived) setOpenCard(null);
  };

  const deleteCard = (project: string, card: KanbanCard) => {
    const board = boards.get(kanbanProject(project));
    const column = board?.columns.find((item) => item.id === card.columnId);
    const index = column ? column.cards.findIndex((item) => item.id === card.id) : -1;
    setOpenCard(null);
    editBoard(project, (current) => removeCardFromBoard(current, card.id));
    persist(deleteKanbanCard(card.id), project);
    if (index < 0) return;
    pushNotice({
      kind: "undo",
      text: `Deleted “${card.title}”`,
      undo: () => {
        editBoard(project, (current) => insertCardInBoard(current, card, index));
        persist(restoreKanbanCard(card, index), project);
      },
    });
  };

  const linkCard = (project: string, cardId: string, session: { id: string; title: string } | null) => {
    editBoard(project, (board) => {
      const found = findCard(board, cardId);
      if (!found) return board;
      return replaceCardInBoard(board, {
        ...found.card,
        updatedAt: Date.now(),
        session: session
          ? { id: session.id, title: session.title, status: null, saved: true }
          : null,
      });
    });
    persist(
      linkKanbanSession(cardId, session?.id ?? null).then(() => refreshBoard(project)),
      project,
    );
  };

  const taskLists = useIrgatTaskLists();
  const openTasks = useMemo(
    () =>
      taskLists
        .flatMap((list) => {
          const look = { irgatName: list.irgatName, color: list.color };
          return list.tasks
            .filter((task) => OPEN_TASK_STATUSES.includes(task.status))
            .map((task) => ({
              ...look,
              irgatId: list.irgatId,
              irgatSessionId: list.irgatSessionId,
              task,
            }));
        })
        .sort((a, b) => Date.parse(a.task.updatedAt) - Date.parse(b.task.updatedAt))
        .slice(0, TASKS_SHOWN),
    [taskLists],
  );
  const waitingOnUser = openTasks.filter((entry) => entry.task.status === "waiting_user").length;

  const markTaskDone = (irgatId: string, task: IrgatTask) => {
    void taskActions(irgatId)
      .done(task.id)
      .then((next) =>
        setStatus(
          next ? `Marked “${task.title}” done.` : `Couldn't mark “${task.title}” done.`,
        ),
      );
  };

  const moveTaskToBoard = (irgatId: string, irgatName: string, task: IrgatTask) => {
    if (!addTarget || movingTask) return;
    setMovingTask(task.id);
    const notes = [task.nextStep, task.lastNote].filter(Boolean).join("\n\n");
    void addCardTo(addTarget, task.title, notes, irgatId)
      .then(() =>
        setStatus(`Filed “${task.title}” on ${labelOf(addTarget)} for ${irgatName}.`),
      )
      .catch((reason: unknown) =>
        setStatus(`Couldn't file that task. ${errorText(reason)}`),
      )
      .finally(() => setMovingTask(null));
  };

  const open = useMemo(() => {
    if (!openCard) return null;
    const { project } = openCard;
    const board = boards.get(kanbanProject(project));
    const found = board ? findCard(board, openCard.cardId) : null;
    return board && found ? { project, board, found } : null;
  }, [boards, openCard]);

  if (keys.length === 0)
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 pb-12 text-center text-[12px] text-content/50">
        Add a project to see its work here.
      </div>
    );

  return (
    <div data-kanban-all className="relative flex min-h-0 flex-1 flex-col">
      <div
        data-kanban-all-filters
        className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-stroke px-3 py-1.5"
      >
        <label className="relative flex h-7 min-w-40 flex-1 items-center">
          <Search className="pointer-events-none absolute left-2 size-3 shrink-0 opacity-50" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) {
                event.preventDefault();
                event.stopPropagation();
                setQuery("");
              }
            }}
            placeholder="Search every card"
            aria-label="Search cards"
            spellCheck={false}
            autoComplete="off"
            className="h-7 w-full rounded-md border border-content/10 bg-transparent pl-7 pr-7 text-[12px] text-content outline-none select-text placeholder:text-content/40 focus:border-content/25"
          />
          {query ? (
            <button
              type="button"
              aria-label="Clear search"
              title="Clear search"
              onClick={() => setQuery("")}
              className="absolute right-1 grid size-5 place-items-center rounded text-content/40 hover:bg-content/10 hover:text-content"
            >
              <X className="size-3" strokeWidth={2} />
            </button>
          ) : null}
        </label>
        <select
          value={assignee}
          onChange={(event) => setAssignee(event.target.value)}
          aria-label="Assignee"
          title="Only cards for one Irgat"
          className={`h-7 max-w-40 rounded-md border bg-transparent px-1.5 text-[12px] outline-none hover:border-content/25 ${
            assignee
              ? "border-content/25 text-content"
              : "border-content/10 text-content/70"
          }`}
        >
          <option value="">Every Irgat</option>
          {irgats.map((irgat) => (
            <option key={irgat.id} value={irgat.id}>
              {irgat.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          aria-pressed={needsMe}
          title="Urgent cards, ones past due, and the ones waiting on you"
          onClick={() => setNeedsMe((on) => !on)}
          className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2 text-[12px] ${
            needsMe
              ? "border-content/25 bg-selection text-content"
              : "border-content/10 text-content/70 hover:border-content/25 hover:bg-content/8 hover:text-content"
          }`}
        >
          Urgent / Needs me
        </button>
        <form onSubmit={quickAdd} className="flex min-w-0 items-center gap-1.5">
          <select
            value={addTarget}
            onChange={(event) => setTarget(event.target.value)}
            aria-label="Board for the new card"
            title="Which board the card goes on"
            className="h-7 max-w-36 rounded-md border border-content/10 bg-transparent px-1.5 text-[12px] text-content/70 outline-none hover:border-content/25"
          >
            {boardChoices.map((choice) => (
              <option key={choice.project} value={choice.project}>
                {choice.title}
              </option>
            ))}
          </select>
          <input
            value={addTitle}
            onChange={(event) => setAddTitle(event.target.value)}
            aria-label="New card title"
            placeholder="Add a card…"
            maxLength={200}
            spellCheck={false}
            autoComplete="off"
            className="h-7 min-w-32 flex-1 rounded-md border border-content/10 bg-transparent px-1.5 text-[12px] text-content outline-none placeholder:text-content/35 hover:border-content/25 focus:border-content/40"
          />
          <button
            type="submit"
            disabled={!addTitle.trim() || adding}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md bg-content px-2 text-[12px] font-medium text-background-base hover:bg-content/80 disabled:opacity-40"
          >
            <Plus className="size-3" strokeWidth={2} />
            Add card
          </button>
        </form>
      </div>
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
        {filtering ? (
          <span>
            {shownCards} of {totalCards} cards
          </span>
        ) : null}
        {loading ? <LoaderCircle className="size-3 animate-spin text-content/40" /> : null}
        {failed.length ? (
          <span className="text-red-400" title={failed.join("\n")}>
            {failed.length === 1 ? "1 board" : `${failed.length} boards`} could not load
          </span>
        ) : null}
        {filtering ? (
          <button
            type="button"
            onClick={() => {
              setQuery("");
              setAssignee("");
              setNeedsMe(false);
            }}
            className="ml-auto rounded-md px-1.5 py-0.5 text-content/70 hover:bg-content/8 hover:text-content"
          >
            Clear filters
          </button>
        ) : null}
      </div>
      {openTasks.length ? (
        <section data-kanban-tasks className="flex shrink-0 flex-col border-b border-stroke">
          <button
            type="button"
            aria-expanded={tasksOpen}
            data-kanban-tasks-toggle
            title="What the Irgats are doing on their own, from tasks.json"
            onClick={() => setTasksOpen((open) => !open)}
            className="flex w-full items-center gap-2 px-4 py-1.5 text-left text-[11.5px] text-content/55 hover:bg-content/5"
          >
            {tasksOpen ? (
              <ChevronDown className="size-3 shrink-0" strokeWidth={2} />
            ) : (
              <ChevronRight className="size-3 shrink-0" strokeWidth={2} />
            )}
            <span className="font-medium text-content/80">Irgat 24/7 Tasks</span>
            <span className="shrink-0 text-content/40">tasks.json</span>
            <span className="shrink-0 tabular-nums">{openTasks.length}</span>
            {waitingOnUser ? (
              <span className="text-amber-400">{waitingOnUser} waiting on you</span>
            ) : null}
          </button>
          {tasksOpen ? (
            <ul className="flex max-h-56 flex-col gap-0.5 overflow-y-auto px-2 pb-2">
              {openTasks.map(({ irgatId, irgatSessionId, irgatName, color, task }) => {
                const chatId = task.sourceSessionId ?? irgatSessionId;
                return (
                  <li
                    key={`${irgatId}\u0000${task.id}`}
                    data-kanban-task={task.id}
                    className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-md px-2 py-1 text-[12px] hover:bg-content/5"
                  >
                    <span className="inline-flex shrink-0 items-center gap-1.5" title={`${irgatName}'s task`}>
                      <span
                        aria-hidden
                        className="size-1.5 shrink-0 rounded-full"
                        style={{ background: color }}
                      />
                      <span className="text-content/60">{irgatName}</span>
                    </span>
                    <span className="min-w-0 flex-1 truncate text-content/85" title={task.title}>
                      {task.title}
                    </span>
                    <span
                      className={`shrink-0 rounded px-1.5 text-[10.5px] ${
                        task.status === "waiting_user"
                          ? "bg-amber-500/12 text-amber-400"
                          : "bg-content/8 text-content/60"
                      }`}
                    >
                      {TASK_STATUS_LABEL[task.status]}
                    </span>
                    {task.wakeAt ? (
                      <span
                        className="shrink-0 text-[10.5px] tabular-nums text-content/45"
                        title={`Wakes ${new Date(task.wakeAt).toLocaleString()}`}
                      >
                        {wakeLabel(task.wakeAt)}
                      </span>
                    ) : null}
                    <span className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        aria-label={`Mark ${task.title} done`}
                        title="Mark done"
                        onClick={() => markTaskDone(irgatId, task)}
                        className="inline-flex h-6 items-center gap-1 rounded-md border border-content/10 px-1.5 text-[11px] text-content/70 hover:border-content/25 hover:bg-content/8 hover:text-content"
                      >
                        <Check className="size-3" strokeWidth={2} />
                        Done
                      </button>
                      {onOpenSession && chatId ? (
                        <button
                          type="button"
                          aria-label={`Open ${irgatName}'s chat`}
                          title="Open the chat this task belongs to"
                          onClick={() => openSession(chatId)}
                          className="inline-flex h-6 items-center gap-1 rounded-md border border-content/10 px-1.5 text-[11px] text-content/70 hover:border-content/25 hover:bg-content/8 hover:text-content"
                        >
                          <MessageSquare className="size-3" strokeWidth={1.75} />
                          Chat
                        </button>
                      ) : null}
                      <button
                        type="button"
                        aria-label={`Move ${task.title} to the board`}
                        title={`File it on ${addTarget ? labelOf(addTarget) : "a board"} with ${irgatName} assigned`}
                        disabled={!addTarget || movingTask === task.id}
                        onClick={() => moveTaskToBoard(irgatId, irgatName, task)}
                        className="inline-flex h-6 items-center gap-1 rounded-md border border-content/10 px-1.5 text-[11px] text-content/70 hover:border-content/25 hover:bg-content/8 hover:text-content disabled:opacity-40"
                      >
                        <Plus className="size-3" strokeWidth={2} />
                        Board
                      </button>
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </section>
      ) : null}
      {status ? (
        <p
          role="status"
          className="flex shrink-0 items-center gap-2 border-b border-stroke px-4 py-1.5 text-[12px] text-content/70"
        >
          <span className="min-w-0 flex-1 truncate">{status}</span>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => setStatus(null)}
            className="grid size-5 shrink-0 place-items-center rounded text-content/45 hover:bg-content/8 hover:text-content"
          >
            <X className="size-3" strokeWidth={2} />
          </button>
        </p>
      ) : null}
      <div className="flex min-h-0 flex-1 items-start gap-3 overflow-x-auto overscroll-x-contain px-4 pb-4 pt-3">
        {visible.map((column) => {
          const isDone = column.entries.length > 0 && column.entries.every((entry) => entry.done);
          const entries = isDone && !showAllDone ? column.entries.slice(0, DONE_SHOWN) : column.entries;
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
                      tabbable
                      links={links}
                      attention={waiting(card)}
                      onClick={() => setOpenCard({ project, cardId: card.id })}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter" && event.key !== " ") return;
                        event.preventDefault();
                        setOpenCard({ project, cardId: card.id });
                      }}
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
                            onOpen={onOpenSession ? openSession : undefined}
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
                  <button
                    type="button"
                    data-kanban-all-show-all
                    onClick={() => setShowAllDone(true)}
                    className="rounded-md px-1.5 py-1 text-left text-[11px] text-content/50 hover:bg-content/8 hover:text-content"
                  >
                    Show all {column.entries.length} (…{hidden} older)
                  </button>
                ) : null}
                {column.entries.length === 0 ? (
                  <span className="px-1 py-2 text-[11.5px] text-content/35">No cards</span>
                ) : null}
              </div>
            </section>
          );
        })}
      </div>
      {open ? (
        <CardDialog
          key={open.found.card.id}
          card={open.found.card}
          columns={open.board.columns}
          project={open.project}
          links={linksFor(open.project, open.found.card)}
          onRelate={(parentId, blockedBy) => {
            const cardId = open.found.card.id;
            editBoard(open.project, (board) => {
              const found = findCard(board, cardId);
              if (!found) return board;
              return replaceCardInBoard(board, {
                ...found.card,
                parentId,
                blockedBy,
                updatedAt: Date.now(),
              });
            });
            persist(relateKanbanCard(cardId, parentId, blockedBy), open.project);
          }}
          onOpenCard={(cardId) => setOpenCard({ project: open.project, cardId })}
          onSave={(input) => saveCard(open.project, input)}
          onSetMeta={(meta) => setMeta(open.project, open.found.card.id, meta)}
          onRunWithIrgat={
            onRunCardWithIrgat
              ? (irgatId) => {
                  const { project, found } = open;
                  setOpenCard(null);
                  onRunCardWithIrgat(project, found.card, irgatId);
                }
              : undefined
          }
          onMove={(columnId) => moveCardTo(open.project, open.found.card.id, columnId)}
          onDelete={() => deleteCard(open.project, open.found.card)}
          onClose={() => setOpenCard(null)}
        >
          <CardSessionSection
            card={open.found.card}
            project={open.project}
            live={
              open.found.card.session
                ? liveSessions?.get(open.found.card.session.id)
                : undefined
            }
            onApproval={onApproval}
            onStart={
              onStartSession
                ? () => {
                    const { project, found } = open;
                    setOpenCard(null);
                    onStartSession(found.card, project);
                  }
                : undefined
            }
            onOpen={onOpenSession ? openSession : undefined}
            onLink={(session) => linkCard(open.project, open.found.card.id, session)}
          />
          <div className="flex items-center gap-2 text-[11.5px] text-content/45">
            <span className="min-w-0 flex-1 truncate">On {labelOf(open.project)}</span>
            <button
              type="button"
              onClick={() => onOpenCard(open.project, open.found.card.id)}
              className="shrink-0 rounded px-1.5 py-0.5 text-content/70 hover:bg-content/8 hover:text-content"
            >
              Open on its board
            </button>
          </div>
        </CardDialog>
      ) : null}
      <BoardToast notice={notice} onUndo={runUndo} onDismiss={() => setNotice(null)} />
    </div>
  );
}

/** How soon a wake-up is, or when on a later day. */
function wakeLabel(iso: string): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "";
  const delta = at - Date.now();
  if (delta <= 0) return "due now";
  const minutes = Math.round(delta / 60_000);
  if (minutes < 1) return "in a minute";
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `in ${hours}h`;
  return `in ${Math.round(hours / 24)}d`;
}

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}
