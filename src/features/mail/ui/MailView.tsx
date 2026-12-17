import { viewOwnsKey } from "../../workspace/model/surfaceDock";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  AlertCircle,
  Archive,
  ChevronDown,
  ChevronLeft,
  ExternalLink,
  LoaderCircle,
  Mail,
  MessageSquare,
  PenLine,
  Plus,
  RefreshCw,
  Search,
  Send,
  Settings,
  Trash2,
  X,
} from "../../../shared/ui/icons";
import { recordOutsideActions } from "../../irgats/model/outsideActions";
import {
  findIrgat,
  irgatCanAccessMailbox,
  irgatForSession,
  irgatLook,
  listIrgats,
  subscribeIrgats,
} from "../../irgats/model/irgat";
import { mainIrgatId } from "../../irgats/model/mainIrgat";
import { addTask } from "../../irgats/model/irgatTasks";
import { OverlayNav } from "../../../app/shell/TitleBar";
import { WindowControls } from "../../../app/shell/WindowControls";
import { IS_MAC } from "../../../platform/tauri/platform";
import { useLockOverscroll } from "../../../shared/hooks/useLockOverscroll";
import { formatRelativeTime } from "../../inbox/model/githubTasks";
import { AgentMarkdown } from "../../sessions/ui/AgentMarkdown";
import {
  DEFAULT_MAIL_ASK,
  DEFAULT_MAIL_FOLDER,
  MAIL_FOLDERS,
  accountDisplayName,
  accountLabel,
  GOG_SETUP_STEPS,
  clearLocalMailDraft,
  composeMailDraft,
  deleteMailDraft,
  executorAccountsUrl,
  getLocalMailDraft,
  gogSignInCommand,
  isDeleteShortcut,
  isFromMe,
  listMail,
  loadMailAccounts,
  loadMailLabels,
  loadMailSettings,
  loadMailThread,
  mailConnected,
  mailQuery,
  mailThreadSessions,
  modifyMailThread,
  needsReconnect,
  neighbourOf,
  replyAllCc,
  restoreRow,
  saveMailDraft,
  saveMailSettings,
  sendMailDraft,
  senderName,
  setLocalMailDraft,
  type MailAccount,
  type MailDraft,
  type MailFolderId,
  type MailRow,
  type MailSettings,
  type MailThread,
  type MailThreadSummary,
} from "../model/mail";
import { refreshMailUnread } from "../hooks/useMailUnread";
import {
  DEFAULT_KANBAN_COLUMNS,
  boardDisplayName,
  createKanbanCard,
  createKanbanColumn,
  listKanbanBoards,
  loadKanbanBoard,
  setKanbanCardMeta,
  type BoardSummary,
} from "../../kanban/model/kanban";
import { ensureGeneralBoard, GENERAL_BOARD } from "../../kanban/model/generalBoard";
import { ImapAccountsPanel } from "./ImapAccountsPanel";
import { BloopStatusCard } from "./BloopStatusCard";
import { MailMessageCard } from "./MailMessageCard";

export type MailAskRequest = {
  account: string;
  threadId: string;
  subject: string;
  text: string;
  /** A chat already working on this thread; the text goes to it. */
  sessionId?: string;
  /** The Irgat that should own a new chat about this thread. */
  irgatId?: string;
};

/** A mail Fleet or another page asks Mail to open. */
export type MailOpenTarget = {
  account: string;
  threadId?: string;
  folder?: MailFolderId;
  /** Changes with every request, so the page jumps once per click. */
  nonce: number;
};

/** One Irgat as the mail page picks it. */
type IrgatChoice = { id: string; name: string };

export type MailChat = {
  title: string;
  busy: boolean;
  /** The agent's latest answer, shown under the mail. */
  reply?: string;
  /** Waiting on the user: an approval or a question in the chat. */
  needsInput?: boolean;
  /** The chat's last turn stopped on this error. */
  error?: string;
  /** The provider stopped the turn at a usage limit. */
  usageLimit?: boolean;
};

type Props = {
  besideRail?: boolean;
  compactRail?: boolean;
  /** Title and state of a chat, or undefined when it no longer exists. */
  describeChat: (sessionId: string) => MailChat | undefined;
  /** Loads a saved chat so `describeChat` can show it after a restart. */
  onLoadChat: (sessionId: string) => void;
  onAsk: (request: MailAskRequest) => Promise<string>;
  onOpenSession: (sessionId: string) => void;
  onClose: () => void;
  onToggleSidebar?: () => void;
  /** A draft or thread another page asked Mail to open. */
  openTarget?: MailOpenTarget | null;
};

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const time = (ms: number) =>
  ms ? formatRelativeTime(new Date(ms).toISOString()) : "";

/** A thread is only unique within its account. */
type Selection = { account: string; id: string };

const rowKey = (account: string, id: string) => `${account}\n${id}`;

const sameRow = (a: Selection, b: Selection) =>
  a.id === b.id && a.account === b.account;

/** How long "Moved to Trash · Undo" stays under the list. */
const UNDO_MS = 8000;

/** Under this width — a docked column, a split pane — one pane at a time. */
const NARROW_MAIL_WIDTH = 680;

/** The three ways the reply box can answer a thread. */
type MailReplyMode = "reply" | "replyAll" | "forward";

const REPLY_MODES: readonly MailReplyMode[] = ["reply", "replyAll", "forward"];

const MODE_LABEL: Record<MailReplyMode, string> = {
  reply: "Reply",
  replyAll: "Reply All",
  forward: "Forward",
};

const MODE_TITLE: Record<MailReplyMode, string> = {
  reply: "Reply",
  replyAll: "Reply all",
  forward: "Forward",
};

/** What an Irgat reads first about a mail the user filed as its task. */
function mailTaskNote(thread: MailThread): string {
  const latest = thread.messages[thread.messages.length - 1];
  if (!latest) return `Draft: ${thread.subject}`;
  const gist = latest.body.replace(/\s+/g, " ").trim().slice(0, 160);
  return `From ${senderName(latest.from)}: ${gist}`;
}

/** A thread reloaded on focus costs a Gmail call; a docked window focuses a lot. */
const FOCUS_REFRESH_MS = 15_000;

/** The line under the list after a delete. */
type TrashNotice =
  | { kind: "trashing" }
  | {
      kind: "trashed";
      /** The row to put back; null when a reload already dropped it. */
      row: MailRow | null;
      account: string;
      id: string;
      index: number;
      /** Which list it was in, so Undo only puts it back into its own. */
      list: string;
    }
  | { kind: "restoring" }
  | { kind: "failed"; text: string };

/** `work@x.com` → `work`, short enough for a list row. */
const shortAddress = (email: string) => email.split("@")[0] || email;

let rememberedFolder: MailFolderId = DEFAULT_MAIL_FOLDER;
/** "" lists every folder; otherwise a Gmail label's name. */
let rememberedLabel = "";
/** "" shows every account. */
let rememberedAccount = "";
let rememberedSelection: Selection | null = null;
/** The Irgat the last new chat was started with; null until one is picked. */
let rememberedIrgat: string | null = null;

/** The Irgats a mail chat can belong to, as the picker lists them. */
const irgatChoices = (): IrgatChoice[] =>
  listIrgats().map((irgat) => ({ id: irgat.id, name: irgatLook(irgat).name }));

/** Asistan when there is one, else the first Irgat, else a quick chat. */
const defaultIrgatId = () => mainIrgatId() ?? listIrgats()[0]?.id ?? "";

export function MailView({
  besideRail = false,
  compactRail = false,
  describeChat,
  onLoadChat,
  onAsk,
  onOpenSession,
  onClose,
  onToggleSidebar,
  openTarget = null,
}: Props) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [settings, setSettings] = useState<MailSettings | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [editingSettings, setEditingSettings] = useState(false);
  const editingSettingsRef = useRef(editingSettings);
  editingSettingsRef.current = editingSettings;
  const [folder, setFolder] = useState<MailFolderId>(rememberedFolder);
  const [label, setLabel] = useState(rememberedLabel);
  const [labels, setLabels] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [accounts, setAccounts] = useState<MailAccount[] | null>(null);
  const [account, setAccount] = useState(rememberedAccount);
  const [threads, setThreads] = useState<MailRow[]>([]);
  const [nextPages, setNextPages] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [accountErrors, setAccountErrors] = useState<
    { account: string; message: string }[]
  >([]);
  /** Accounts whose Google sign-in Executor says must be renewed. */
  const [expired, setExpired] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<Selection | null>(
    rememberedSelection,
  );
  const [trashNotice, setTrashNotice] = useState<TrashNotice | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  /** The Irgats a new mail chat may belong to, kept current with the roster. */
  const [irgats, setIrgats] = useState<IrgatChoice[]>(irgatChoices);
  const [pickedIrgat, setPickedIrgat] = useState<string>(
    () => rememberedIrgat ?? defaultIrgatId(),
  );
  /** Compose takes the right pane, in place of an open thread. */
  const [composing, setComposing] = useState(false);
  /** True while the open thread is saving, sending or archiving: the list's
   *  shortcuts would act on a mail the user is still working in. */
  const detailBusyRef = useRef(false);
  /** The panes fit side by side only above this width. */
  const [narrow, setNarrow] = useState(false);
  const [rootEl, setRootEl] = useState<HTMLDivElement | null>(null);
  const trashTimer = useRef<number | undefined>(undefined);
  /** The latest delete or undo; an older one finishing late stays quiet. */
  const trashOp = useRef(0);
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const listRequest = useRef(0);
  const accountsRequest = useRef(0);
  const listLock = useLockOverscroll<HTMLDivElement>();

  const connected = mailConnected(settings);

  const loadSettings = useCallback(async (fresh = false) => {
    setSettingsError(null);
    try {
      setSettings(await loadMailSettings(fresh));
    } catch (err: unknown) {
      setSettingsError(message(err));
    }
  }, []);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  // Leaving Mail is when its badge should count the mail that arrived.
  useEffect(() => () => refreshMailUnread(), []);

  // A column this narrow shows the list or the open thread, never both.
  useEffect(() => {
    if (!rootEl || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? rootEl.clientWidth;
      setNarrow(width < NARROW_MAIL_WIDTH);
    });
    observer.observe(rootEl);
    return () => observer.disconnect();
  }, [rootEl]);

  useEffect(() => {
    rememberedFolder = folder;
    rememberedLabel = label;
    rememberedAccount = account;
    rememberedSelection = selected;
  }, [folder, label, account, selected]);

  // Starting, renaming or removing an Irgat shows in the picker at once.
  useEffect(
    () => subscribeIrgats(() => setIrgats(irgatChoices())),
    [],
  );

  useEffect(() => {
    rememberedIrgat = pickedIrgat;
  }, [pickedIrgat]);

  // A picked Irgat that was removed gives way to Asistan, or the first one.
  useEffect(() => {
    if (pickedIrgat && !irgats.some((irgat) => irgat.id === pickedIrgat))
      setPickedIrgat(defaultIrgatId());
  }, [irgats, pickedIrgat]);

  // Fleet's "Open in Mail" jumps straight to its draft or thread.
  useEffect(() => {
    if (!openTarget) return;
    setComposing(false);
    setEditingSettings(false);
    setSearch("");
    setAppliedSearch("");
    setLabel("");
    setAccount(openTarget.account);
    setFolder(
      openTarget.folder ?? (openTarget.threadId ? "all" : "drafts"),
    );
    setSelected(
      openTarget.threadId
        ? { account: openTarget.account, id: openTarget.threadId }
        : null,
    );
  }, [openTarget]);

  // The labels of the account in view (all accounts' when none is picked).
  useEffect(() => {
    if (!connected || !accounts) return;
    let current = true;
    loadMailLabels(account ? [account] : [])
      .then((found) => {
        if (!current) return;
        setLabels(found);
        // A label this account does not have shows every folder again.
        setLabel((picked) => (picked && !found.includes(picked) ? "" : picked));
      })
      .catch(() => {
        if (!current) return;
        setLabels([]);
        // Never leave the user in a label filter that is no longer offered.
        setLabel("");
      });
    return () => {
      current = false;
    };
  }, [connected, accounts, account]);

  const loadAccounts = useCallback(async (fresh = false) => {
    const request = ++accountsRequest.current;
    if (fresh) setRefreshing(true);
    try {
      const found = await loadMailAccounts(fresh);
      if (request !== accountsRequest.current) return;
      setAccounts(found);
      // An account removed in Executor falls back to all accounts.
      setAccount((current) =>
        found.some((a) => a.id === current) ? current : "",
      );
    } catch (err: unknown) {
      if (request !== accountsRequest.current) return;
      setAccounts([]);
      setError(message(err));
    } finally {
      if (request === accountsRequest.current) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (connected) void loadAccounts();
    else setAccounts(null);
  }, [connected, loadAccounts]);

  const emailOf = useCallback(
    (id: string) => {
      const found =
        accounts?.find((a) => a.id === id) ??
        (accounts?.length === 1 ? accounts[0] : undefined);
      return found ? accountLabel(found) : "";
    },
    [accounts],
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!viewOwnsKey(event, "mail")) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']"))
        return;
      if (event.key === "Escape") {
        event.preventDefault();
        // Out of the connection form first; the page closes second.
        if (editingSettingsRef.current) setEditingSettings(false);
        else onCloseRef.current();
        return;
      }
      // A delete or an undo would act on a mail the user is still writing in.
      if (editingSettingsRef.current || detailBusyRef.current) return;
      if (isDeleteShortcut(event)) {
        const current = selectedRef.current;
        if (!current || event.repeat) return;
        event.preventDefault();
        void trashRef.current(current);
      } else if (
        // Caps Lock sends "Z"; the shortcut is the same key either way.
        event.key.toLowerCase() === "z" &&
        event.metaKey &&
        !event.shiftKey &&
        !event.altKey
      ) {
        if (trashNoticeRef.current?.kind !== "trashed") return;
        event.preventDefault();
        void undoTrashRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => () => window.clearTimeout(trashTimer.current), []);

  const load = useCallback(
    async (more = false) => {
      const request = ++listRequest.current;
      const asked = more
        ? Object.keys(nextPages)
        : account
          ? [account]
          : (accounts ?? []).map((a) => a.id);
      setLoading(true);
      if (!more) {
        // A new folder, account or search never shows the old view's rows,
        // and its page tokens must not page this one.
        setThreads([]);
        setNextPages({});
      }
      try {
        const page = await listMail(
          mailQuery(folder, appliedSearch, label),
          account ? [account] : [],
          more ? nextPages : null,
        );
        if (request !== listRequest.current) return;
        setThreads((current) => {
          if (!more) return page.threads;
          const seen = new Set(current.map((row) => rowKey(row.account, row.id)));
          return [
            ...current,
            ...page.threads.filter(
              (row) => !seen.has(rowKey(row.account, row.id)),
            ),
          ].sort((a, b) => b.date - a.date);
        });
        setNextPages(page.nextPageTokens);
        // More mail from one account does not answer another's error.
        setAccountErrors((current) => {
          const kept = more
            ? current.filter((entry) => !asked.includes(entry.account))
            : [];
          for (const entry of page.errors)
            if (!kept.some((old) => old.account === entry.account))
              kept.push(entry);
          return kept;
        });
        setExpired((current) => {
          const next = new Set(current);
          for (const id of asked) next.delete(id);
          for (const e of page.errors)
            if (needsReconnect(e.message)) next.add(e.account);
          return next;
        });
        setError(null);
      } catch (err: unknown) {
        if (request === listRequest.current) setError(message(err));
      } finally {
        if (request === listRequest.current) setLoading(false);
      }
    },
    [folder, appliedSearch, label, account, accounts, nextPages],
  );
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    if (connected && accounts) void loadRef.current();
  }, [connected, accounts, folder, appliedSearch, label, account]);

  const onThreadChanged = useCallback(
    (target: Selection, change: Partial<MailThreadSummary> | "removed") => {
      const same = (t: MailRow) =>
        t.id === target.id && t.account === target.account;
      setThreads((current) =>
        change === "removed"
          ? current.filter((t) => !same(t))
          : current.map((t) => (same(t) ? { ...t, ...change } : t)),
      );
      // Reading, archiving or replying moves the unread count the badge shows.
      refreshMailUnread();
    },
    [],
  );

  /** Takes the row out of the list and opens the one below it. */
  const removeAndAdvance = useCallback((target: Selection) => {
    const rows = threadsRef.current;
    const index = rows.findIndex((t) => sameRow(t, target));
    const next = neighbourOf(rows, index);
    if (selectedRef.current && sameRow(selectedRef.current, target))
      setSelected(next ? { account: next.account, id: next.id } : null);
    setThreads((current) => current.filter((t) => !sameRow(t, target)));
    return index < 0 ? null : { row: rows[index], index };
  }, []);

  const showTrashNotice = useCallback((notice: TrashNotice | null) => {
    window.clearTimeout(trashTimer.current);
    setTrashNotice(notice);
    if (notice?.kind === "trashed" || notice?.kind === "failed")
      trashTimer.current = window.setTimeout(
        () => setTrashNotice(null),
        UNDO_MS,
      );
  }, []);

  /** Which list is on screen, so Undo only puts a row back into its own. */
  const listKey = `${folder}\n${label}\n${account}\n${appliedSearch}`;
  const listKeyRef = useRef(listKey);
  listKeyRef.current = listKey;

  /** Moves the whole thread to Gmail's Trash; Undo brings it back. */
  const trash = useCallback(
    async (target: Selection) => {
      const op = ++trashOp.current;
      const list = listKeyRef.current;
      const wasOpen =
        !!selectedRef.current && sameRow(selectedRef.current, target);
      const removed = removeAndAdvance(target);
      // The row a reload already dropped is gone from the list but may still
      // be open; the mail itself is what goes to Trash.
      if (!removed && wasOpen) setSelected(null);
      showTrashNotice({ kind: "trashing" });
      try {
        await modifyMailThread(target.account, target.id, "trash");
        refreshMailUnread();
        if (op === trashOp.current)
          showTrashNotice({
            kind: "trashed",
            row: removed?.row ?? null,
            account: target.account,
            id: target.id,
            index: removed?.index ?? 0,
            list,
          });
      } catch (err: unknown) {
        if (removed && listKeyRef.current === list) {
          setThreads((current) =>
            restoreRow(current, removed.row, removed.index, sameRow),
          );
        }
        // A failed delete leaves the mail open, the way the list shows it.
        if (wasOpen) setSelected({ account: target.account, id: target.id });
        if (op === trashOp.current)
          showTrashNotice({
            kind: "failed",
            text: `Could not delete: ${message(err)}`,
          });
      }
    },
    [removeAndAdvance, showTrashNotice],
  );
  const trashRef = useRef(trash);
  trashRef.current = trash;

  const undoTrash = useCallback(async () => {
    const notice = trashNotice;
    if (notice?.kind !== "trashed") return;
    const op = ++trashOp.current;
    const row = notice.row;
    showTrashNotice({ kind: "restoring" });
    try {
      await modifyMailThread(notice.account, notice.id, "untrash");
      refreshMailUnread();
      if (row && listKeyRef.current === notice.list)
        setThreads((current) =>
          restoreRow(current, row, notice.index, sameRow),
        );
      setSelected({ account: notice.account, id: notice.id });
      if (op === trashOp.current) showTrashNotice(null);
    } catch (err: unknown) {
      if (op === trashOp.current)
        showTrashNotice({
          kind: "failed",
          text: `Could not undo: ${message(err)}`,
        });
    }
  }, [trashNotice, showTrashNotice]);
  const undoTrashRef = useRef(undoTrash);
  undoTrashRef.current = undoTrash;
  const trashNoticeRef = useRef(trashNotice);
  trashNoticeRef.current = trashNotice;

  const myAddresses = (accounts ?? []).map((a) => a.email).filter(Boolean);
  const showAccount = account === "" && (accounts?.length ?? 0) > 1;
  const hasMore = Object.keys(nextPages).length > 0;

  const header = (
    <div
      className="flex h-10 shrink-0 select-none items-center border-b border-stroke"
      data-tauri-drag-region="deep"
    >
      {IS_MAC && compactRail ? <div className="w-4 shrink-0" /> : null}
      {IS_MAC && !besideRail ? <div className="w-[78px] shrink-0" /> : null}
      {besideRail ? null : (
        <OverlayNav onBack={onClose} onToggleSidebar={onToggleSidebar} />
      )}
      <div className="flex min-w-0 flex-1 items-center gap-2 px-3 text-[13px]">
        <Mail
          className="size-3.5 shrink-0 text-content/45"
          strokeWidth={1.75}
        />
        <span className="min-w-0 truncate text-content">Mail</span>
      </div>
      {connected ? (
        <div className="flex items-center gap-1 px-2">
          <IconAction
            label="Compose a new mail"
            active={composing}
            onClick={() => {
              setComposing((open) => !open);
              setEditingSettings(false);
            }}
          >
            <PenLine className="size-3.5" strokeWidth={1.75} />
          </IconAction>
          <IconAction
            label="Refresh"
            onClick={() => void loadAccounts(true)}
            disabled={refreshing}
          >
            <RefreshCw
              className={`size-3.5 ${refreshing || loading ? "animate-spin" : ""}`}
              strokeWidth={1.75}
            />
          </IconAction>
          <IconAction
            label="Mail connection"
            active={editingSettings}
            onClick={() => setEditingSettings((open) => !open)}
          >
            <Settings className="size-3.5" strokeWidth={1.75} />
          </IconAction>
        </div>
      ) : null}
      {IS_MAC ? null : <WindowControls />}
    </div>
  );

  if (settings === null) {
    return (
      <Shell header={header} rootRef={setRootEl}>
        <div className="flex flex-1 items-center justify-center px-6 text-[12px] text-content/50">
          {settingsError ? (
            <div className="flex flex-col items-center gap-2">
              <p className="text-center text-red-400">{settingsError}</p>
              <button
                type="button"
                onClick={() => void loadSettings(true)}
                className="rounded-md px-3 py-1.5 text-content/70 hover:bg-content/5 hover:text-content"
              >
                Retry
              </button>
            </div>
          ) : (
            <LoaderCircle className="size-4 animate-spin" />
          )}
        </div>
      </Shell>
    );
  }

  if (!connected || editingSettings) {
    return (
      <Shell header={header} rootRef={setRootEl}>
        <ConnectionForm
          settings={settings}
          onSaved={(next) => {
            setSettings(next);
            setEditingSettings(false);
            setError(null);
            setSelected(null);
            // What the old connection showed is not what this one holds.
            setThreads([]);
            setNextPages({});
            setLabels([]);
            setAccountErrors([]);
            setExpired(new Set());
            showTrashNotice(null);
            if (mailConnected(next)) void loadAccounts(true);
          }}
          onCancel={connected ? () => setEditingSettings(false) : undefined}
        />
      </Shell>
    );
  }

  /** Puts the folder's search back in front of the mail in view. */
  const submitSearch = () => {
    if (search === appliedSearch) void loadRef.current();
    else setAppliedSearch(search);
  };

  const list = (
    <div
      data-abx-mail-list
      className={`flex min-h-0 min-w-0 flex-col ${
        narrow ? "flex-1" : "w-[340px] shrink-0 border-r border-stroke"
      }`}
    >
      <div className="flex shrink-0 gap-3 px-3 pt-2" role="tablist">
        {MAIL_FOLDERS.map((f) => (
          <button
            key={f.id}
            type="button"
            role="tab"
            aria-selected={folder === f.id}
            onClick={() => setFolder(f.id)}
            className={`relative h-8 text-[12px] ${
              folder === f.id
                ? "text-content"
                : "text-content/50 hover:text-content"
            }`}
          >
            {f.label}
            {folder === f.id ? (
              <span className="absolute inset-x-0 bottom-0 h-0.5 bg-content" />
            ) : null}
          </button>
        ))}
      </div>
      {(accounts && accounts.length > 1) || labels.length ? (
        <div className="flex shrink-0 gap-2 px-3 pt-2">
          {accounts && accounts.length > 1 ? (
            <select
              value={account}
              onChange={(event) => {
                // A label belongs to one account: switching would look the
                // same mail up twice, once still filtered by the old label.
                setAccount(event.target.value);
                setLabel("");
              }}
              aria-label="Mail account"
              className="min-w-0 flex-1 rounded-md border border-stroke bg-transparent px-2 py-1 text-[12px] text-content outline-none focus:border-content/40"
            >
              <option value="">All accounts ({accounts.length})</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {expired.has(a.id)
                    ? `⚠︎ ${accountDisplayName(a)} (sign in again)`
                    : accountDisplayName(a)}
                </option>
              ))}
            </select>
          ) : null}
          {labels.length ? (
            <select
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              aria-label="Mail folder"
              className="w-full min-w-0 rounded-md border border-stroke bg-transparent px-2 py-1 text-[12px] text-content outline-none focus:border-content/40"
            >
              <option value="">All folders</option>
              {labels.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          ) : null}
        </div>
      ) : null}
      <form
        className="flex shrink-0 items-center gap-1.5 border-b border-stroke px-3 py-2"
        onSubmit={(event) => {
          event.preventDefault();
          submitSearch();
        }}
      >
        <Search
          className="size-3.5 shrink-0 text-content/40"
          strokeWidth={1.75}
        />
        <input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search mail (Gmail search, Enter)"
          aria-label="Search mail"
          className="min-w-0 flex-1 bg-transparent text-[12px] outline-none placeholder:text-content/35"
        />
        {search ? (
          <button
            type="button"
            aria-label="Clear search"
            title="Clear search"
            onClick={() => {
              setSearch("");
              if (appliedSearch) setAppliedSearch("");
            }}
            className="flex size-5 shrink-0 items-center justify-center rounded text-content/40 hover:bg-content/5 hover:text-content"
          >
            <X className="size-3" strokeWidth={2} />
          </button>
        ) : null}
      </form>
      <div
        ref={listLock}
        className="min-h-0 flex-1 overflow-y-auto p-1.5"
        aria-busy={loading}
      >
        {error ? (
          <div className="flex items-start gap-2 px-2 py-3 text-[12px]">
            <p className="min-w-0 flex-1 break-words text-red-400">{error}</p>
            <button
              type="button"
              onClick={() => void loadRef.current()}
              className="shrink-0 rounded px-2 py-0.5 text-content/60 hover:bg-content/5 hover:text-content"
            >
              Retry
            </button>
          </div>
        ) : null}
        {accountErrors.map((e) => (
          <AccountNotice
            key={e.account}
            name={emailOf(e.account) || "An account"}
            message={e.message}
            reconnectUrl={
              needsReconnect(e.message) && settings.backend === "executor"
                ? executorAccountsUrl(settings.endpoint, e.account)
                : ""
            }
            signInCommand={
              needsReconnect(e.message) && settings.backend === "gog"
                ? gogSignInCommand(emailOf(e.account))
                : ""
            }
          />
        ))}
        {(loading || !accounts) && !error && threads.length === 0 ? (
          <div className="flex justify-center py-6 text-content/45">
            <LoaderCircle className="size-4 animate-spin" />
          </div>
        ) : null}
        {!loading && accounts && !error && threads.length === 0 ? (
          <p className="px-2 py-3 text-[12px] text-content/45">No mail here.</p>
        ) : null}
        {threads.map((thread) => (
          <ThreadRow
            key={rowKey(thread.account, thread.id)}
            thread={thread}
            account={showAccount ? shortAddress(emailOf(thread.account)) : ""}
            active={
              thread.id === selected?.id && thread.account === selected.account
            }
            onSelect={() => {
              setComposing(false);
              setSelected({ account: thread.account, id: thread.id });
            }}
          />
        ))}
        {hasMore ? (
          <button
            type="button"
            disabled={loading}
            onClick={() => void load(true)}
            className="mt-1 w-full rounded-md py-1.5 text-[12px] text-content/60 hover:bg-content/5 hover:text-content disabled:opacity-50"
          >
            {loading ? "Loading…" : "Load more"}
          </button>
        ) : null}
      </div>
      {trashNotice ? (
        <TrashLine
          notice={trashNotice}
          onUndo={() => void undoTrash()}
          onDismiss={() => showTrashNotice(null)}
        />
      ) : null}
    </div>
  );

  const fallbackAccounts = settings.bloop?.accounts.length
    ? settings.bloop.accounts
    : settings.gog.accounts;
  const composeAccount =
    account || accounts?.[0]?.id || fallbackAccounts[0]?.id || "";
  const detail = composing ? (
    <ComposePane
      key="compose"
      accounts={accounts ?? fallbackAccounts}
      account={composeAccount}
      onClose={() => setComposing(false)}
      onDone={() => {
        setComposing(false);
        void loadRef.current();
      }}
    />
  ) : selected ? (
    <ThreadDetail
      key={rowKey(selected.account, selected.id)}
      account={selected.account}
      accountEmail={(accounts?.length ?? 0) > 1 ? emailOf(selected.account) : ""}
      accountProvider={
        accounts?.find((a) => a.id === selected.account)?.provider ?? ""
      }
      myAddresses={myAddresses}
      threadId={selected.id}
      irgats={irgats}
      pickedIrgat={pickedIrgat}
      onPickIrgat={setPickedIrgat}
      describeChat={describeChat}
      onLoadChat={onLoadChat}
      onAsk={onAsk}
      onOpenSession={onOpenSession}
      onChanged={(change) => onThreadChanged(selected, change)}
      onArchived={() => {
        // Only the inbox folders lose a thread when it is archived.
        if (folder === "inbox" || folder === "unread")
          removeAndAdvance(selected);
        else onThreadChanged(selected, { inInbox: false });
      }}
      onTrash={() => void trash(selected)}
      onSent={(change) => onThreadChanged(selected, change)}
      onBusy={(busy) => {
        detailBusyRef.current = busy;
      }}
      onBack={narrow ? () => setSelected(null) : undefined}
    />
  ) : narrow ? null : (
    <div className="flex flex-1 items-center justify-center text-[12px] text-content/40">
      Choose an email
    </div>
  );

  return (
    <Shell header={header} rootRef={setRootEl}>
      <div className="flex min-h-0 min-w-0 flex-1">
        {/* Docked, one of the two panes fills the column; wider, both do. */}
        {narrow && (selected || composing) ? null : list}
        {detail}
      </div>
    </Shell>
  );
}

function Shell({
  header,
  children,
  rootRef,
}: {
  header: React.ReactNode;
  children: React.ReactNode;
  /** The element whose width decides whether both panes fit. */
  rootRef?: React.Ref<HTMLDivElement>;
}) {
  return (
    <div
      ref={rootRef}
      role="region"
      aria-label="Mail"
      data-app-mail
      className="flex min-h-0 min-w-0 flex-1 flex-col text-content"
    >
      {header}
      {children}
    </div>
  );
}

/**
 * One line for an account that could not be read. The raw Executor answer
 * stays behind Details so it does not crowd the list.
 */
function AccountNotice({
  name,
  message,
  reconnectUrl,
  signInCommand,
}: {
  name: string;
  message: string;
  /** Executor's page for the account, when signing in again fixes it. */
  reconnectUrl: string;
  /** The gog command that signs the account in again, when that fixes it. */
  signInCommand: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div
      role="alert"
      className="mx-0.5 mb-1 rounded-md bg-amber-500/10 px-2 py-1.5 text-[12px]"
    >
      <div className="flex items-start gap-1.5">
        <AlertCircle
          className="mt-px size-3.5 shrink-0 text-amber-500"
          strokeWidth={1.75}
        />
        <div className="min-w-0 flex-1">
          <p className="text-content">
            {reconnectUrl ? (
              <>
                Gmail access for <span className="font-medium">{name}</span>{" "}
                expired. Sign in again in Executor.
              </>
            ) : signInCommand ? (
              <>
                Gmail access for <span className="font-medium">{name}</span>{" "}
                expired. Run this in Terminal to sign in again:
              </>
            ) : (
              <>
                Could not load mail for{" "}
                <span className="font-medium">{name}</span>.
              </>
            )}
          </p>
          {signInCommand ? <CommandLine command={signInCommand} /> : null}
          <div className="mt-1 flex items-center gap-3 text-content/60">
            {reconnectUrl ? (
              <button
                type="button"
                onClick={() =>
                  void openUrl(reconnectUrl).catch(() => undefined)
                }
                className="flex items-center gap-1 text-content hover:underline"
              >
                Open Executor
                <ExternalLink className="size-3" strokeWidth={1.75} />
              </button>
            ) : null}
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpen((value) => !value)}
              className="flex items-center gap-0.5 hover:text-content"
            >
              Details
              <ChevronDown
                className={`size-3 transition-transform ${open ? "rotate-180" : ""}`}
                strokeWidth={1.75}
              />
            </button>
          </div>
          {open ? (
            <p className="mt-1 select-text break-words text-[11px] text-content/50">
              {message}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function TrashLine({
  notice,
  onUndo,
  onDismiss,
}: {
  notice: TrashNotice;
  onUndo: () => void;
  onDismiss: () => void;
}) {
  return (
    <div
      role="status"
      className="flex shrink-0 items-center gap-2 border-t border-stroke px-3 py-2 text-[12px]"
    >
      {notice.kind === "trashing" || notice.kind === "restoring" ? (
        <LoaderCircle className="size-3 shrink-0 animate-spin text-content/50" />
      ) : null}
      <span
        className={`min-w-0 flex-1 truncate ${
          notice.kind === "failed" ? "text-red-400" : "text-content/70"
        }`}
        title={notice.kind === "failed" ? notice.text : undefined}
      >
        {notice.kind === "trashing"
          ? "Moving to Trash…"
          : notice.kind === "restoring"
            ? "Bringing it back…"
            : notice.kind === "trashed"
              ? "Moved to Trash."
              : notice.text}
      </span>
      {notice.kind === "trashed" ? (
        <button
          type="button"
          onClick={onUndo}
          title="Undo (⌘Z)"
          className="rounded-md px-2 py-0.5 font-medium text-content hover:bg-content/5"
        >
          Undo
        </button>
      ) : null}
      {notice.kind === "failed" ? (
        <button
          type="button"
          onClick={onDismiss}
          className="rounded-md px-2 py-0.5 text-content/50 hover:bg-content/5 hover:text-content"
        >
          Close
        </button>
      ) : null}
    </div>
  );
}

function IconAction({
  label,
  active = false,
  disabled = false,
  onClick,
  children,
}: {
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active || undefined}
      disabled={disabled}
      onClick={onClick}
      className={`flex size-7 items-center justify-center rounded-md hover:bg-content/5 disabled:opacity-50 ${
        active
          ? "bg-selection text-content"
          : "text-content/60 hover:text-content"
      }`}
    >
      {children}
    </button>
  );
}

/** A Terminal command with a Copy button. */
function CommandLine({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-1 flex items-center gap-2 rounded-md bg-content/5 px-2 py-1.5 font-mono text-[11px]">
      <code className="min-w-0 flex-1 select-text break-all text-content">
        {command}
      </code>
      <button
        type="button"
        onClick={() => {
          void navigator.clipboard
            .writeText(command)
            .then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1500);
            })
            .catch(() => undefined);
        }}
        className="shrink-0 font-sans text-[11px] text-content/60 hover:text-content"
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

/**
 * How Mail reaches the user's mail: any IMAP/SMTP mailbox of their own, and
 * Gmail through gog on this Mac, set up with three Terminal steps. Either
 * alone is enough; both together work too. An Executor connection saved
 * earlier stays usable until gog is ready and can be forgotten here.
 */
function ConnectionForm({
  settings,
  onSaved,
  onCancel,
}: {
  settings: MailSettings;
  onSaved: (settings: MailSettings) => void;
  onCancel?: () => void;
}) {
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const gog = settings.gog;
  const ready = gog.accounts.length > 0;

  const recheck = async () => {
    setChecking(true);
    setError(null);
    try {
      onSaved(await loadMailSettings(true));
    } catch (err: unknown) {
      setError(message(err));
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto mt-10 mb-10 flex w-full max-w-lg flex-col gap-4 px-4 text-[13px]">
        <div>
          <h2 className="text-[15px] font-semibold">Mail connections</h2>
          <p className="mt-1 text-[12px] leading-relaxed text-content/55">
            Read any mailbox of your own over IMAP and send through SMTP, or
            read Gmail through gog, a small Google tool on this Mac. Either one
            is enough, and both work together. Sign-ins stay in the Mac's
            Keychain and mail goes straight between this Mac and your provider.
            Agents can only read a thread and save a reply draft; mail is sent
            only when you press Send.
          </p>
        </div>

        <BloopStatusCard
          bloop={settings.bloop}
          checking={checking}
          onRecheck={() => void recheck()}
        />

        <ImapAccountsPanel
          accounts={settings.imapAccounts ?? []}
          onSettingsChanged={onSaved}
        />

        <div className="mt-2 border-t border-stroke pt-3">
          <p className="font-medium text-content">Gmail through gog</p>
          <p className="mt-0.5 text-[12px] leading-relaxed text-content/55">
            Every Google account you sign in to gog shows up here, beside the
            mailboxes above.
          </p>
        </div>

        {ready ? (
          <div className="rounded-md border border-stroke px-3 py-2 text-[12px]">
            <p className="font-medium text-content">Connected accounts</p>
            <ul className="mt-1 text-content/70">
              {gog.accounts.map((a) => (
                <li key={a.id}>{a.email}</li>
              ))}
            </ul>
            <p className="mt-2 text-content/50">
              To add another account, run step 3 again with its address, then
              press Check again.
            </p>
          </div>
        ) : (
          <p className="rounded-md bg-amber-500/10 px-3 py-2 text-[12px] text-content">
            {!gog.path
              ? "gog is not installed on this Mac yet."
              : gog.error && !/no Google account/i.test(gog.error)
                ? `gog is installed but could not list accounts: ${gog.error}`
                : "gog is installed; no Gmail account is signed in yet."}
          </p>
        )}

        <ol className="flex flex-col gap-3">
          {GOG_SETUP_STEPS.map((step, index) => (
            <li key={step.title} className="text-[12px]">
              <p className="font-medium text-content">
                {index + 1}. {step.title}
              </p>
              {"detail" in step ? (
                <p className="mt-0.5 leading-relaxed text-content/55">
                  {step.detail}
                  {"link" in step ? (
                    <>
                      {" "}
                      <button
                        type="button"
                        onClick={() =>
                          void openUrl(step.link).catch(() => undefined)
                        }
                        className="inline-flex items-center gap-0.5 text-content hover:underline"
                      >
                        Open Google Cloud
                        <ExternalLink className="size-3" strokeWidth={1.75} />
                      </button>
                    </>
                  ) : null}
                </p>
              ) : null}
              <CommandLine command={step.command} />
            </li>
          ))}
        </ol>

        {error ? <p className="text-[12px] text-red-400">{error}</p> : null}
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={checking}
            onClick={() => void recheck()}
            className="rounded-md bg-content px-3 py-1.5 text-[12px] font-medium text-background-base disabled:opacity-40"
          >
            {checking ? "Checking…" : "Check again"}
          </button>
          {onCancel ? (
            <button
              type="button"
              onClick={onCancel}
              className="rounded-md px-3 py-1.5 text-[12px] text-content/60 hover:bg-content/5 hover:text-content"
            >
              Close
            </button>
          ) : null}
        </div>

        {settings.hasKey || settings.endpoint ? (
          <ExecutorConnection
            settings={settings}
            inUse={settings.backend === "executor"}
            onSaved={onSaved}
          />
        ) : null}
      </div>
    </div>
  );
}

/** The older Executor connection: kept until gog is ready, then forgettable. */
function ExecutorConnection({
  settings,
  inUse,
  onSaved,
}: {
  settings: MailSettings;
  inUse: boolean;
  onSaved: (settings: MailSettings) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const forget = async () => {
    setSaving(true);
    setError(null);
    try {
      onSaved(await saveMailSettings("", ""));
    } catch (err: unknown) {
      setError(message(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-2 border-t border-stroke pt-3 text-[12px]">
      <p className="font-medium text-content">Older connection: Executor</p>
      <p className="mt-0.5 leading-relaxed text-content/55">
        {inUse
          ? `Mail still reads through Executor (${settings.endpoint}) until gog has an account.`
          : `Executor (${settings.endpoint}) is no longer used for Mail now that gog is ready.`}{" "}
        Forgetting it removes the Executor key from Irgatos; shared MCP tools
        that use this Executor stop working too.
      </p>
      {error ? <p className="mt-1 text-red-400">{error}</p> : null}
      <button
        type="button"
        disabled={saving}
        onClick={() => {
          if (window.confirm("Forget the Executor connection and its key?")) {
            void forget();
          }
        }}
        className="mt-2 rounded-md px-3 py-1.5 text-red-400 hover:bg-content/5"
      >
        {saving ? "Forgetting…" : "Forget Executor"}
      </button>
    </div>
  );
}

function ThreadRow({
  thread,
  account,
  active,
  onSelect,
}: {
  thread: MailThreadSummary;
  /** Which mailbox, shown when several are listed together. */
  account: string;
  active: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-current={active ? "true" : undefined}
      onClick={onSelect}
      data-abx-thread
      data-unread={thread.unread || undefined}
      className={`flex w-full flex-col rounded-md px-2.5 py-2 text-left ${
        active
          ? "bg-selection text-content"
          : "text-content/80 hover:bg-content/5 hover:text-content"
      }`}
    >
      <span className="flex items-center gap-2">
        {thread.unread ? (
          <span
            aria-label="Unread"
            className="size-1.5 shrink-0 rounded-full bg-accent"
          />
        ) : null}
        <span
          className={`min-w-0 flex-1 truncate text-[12px] ${
            thread.unread ? "font-semibold text-content" : "text-content/70"
          }`}
        >
          {senderName(thread.from) || "(unknown sender)"}
          {thread.messageCount > 1 ? (
            <span className="ml-1 text-content/40">{thread.messageCount}</span>
          ) : null}
        </span>
        {account ? (
          <span className="max-w-[90px] shrink-0 truncate rounded bg-content/5 px-1 text-[10px] text-content/55">
            {account}
          </span>
        ) : null}
        <span className="shrink-0 text-[11px] tabular-nums text-content/45">
          {time(thread.date)}
        </span>
      </span>
      <span
        className={`mt-0.5 line-clamp-1 text-[13px] leading-snug ${
          thread.unread ? "font-semibold" : ""
        }`}
      >
        {thread.subject}
      </span>
      <span className="mt-0.5 line-clamp-1 text-[12px] leading-snug text-content/45">
        {thread.snippet}
      </span>
    </button>
  );
}

function ThreadDetail({
  account,
  accountEmail,
  accountProvider,
  myAddresses,
  threadId,
  irgats,
  pickedIrgat,
  onPickIrgat,
  describeChat,
  onLoadChat,
  onAsk,
  onOpenSession,
  onChanged,
  onArchived,
  onTrash,
  onSent,
  onBusy,
  onBack,
}: {
  account: string;
  /** Shown above the thread when there are several accounts. */
  accountEmail: string;
  /** The backend that reads it, so an IMAP mailbox reads apart from Gmail. */
  accountProvider: string;
  /** Every connected account's address, so mail the user sent from any of
   *  them reads as theirs. */
  myAddresses: string[];
  threadId: string;
  /** The Irgats a new chat or a task can belong to. */
  irgats: readonly IrgatChoice[];
  /** The Irgat a new chat about this thread starts with; "" is a quick chat. */
  pickedIrgat: string;
  onPickIrgat: (irgatId: string) => void;
  describeChat: (sessionId: string) => MailChat | undefined;
  onLoadChat: (sessionId: string) => void;
  onAsk: (request: MailAskRequest) => Promise<string>;
  onOpenSession: (sessionId: string) => void;
  onChanged: (change: Partial<MailThreadSummary>) => void;
  onArchived: () => void;
  /** Moves the whole thread to Trash; the list shows Undo. */
  onTrash: () => void;
  /** The reply went out; the list's row shows the thread as read. */
  onSent: (change: Partial<MailThreadSummary>) => void;
  /** A save, send or archive is in flight; the list's shortcuts step aside. */
  onBusy: (busy: boolean) => void;
  /** A narrow column goes back to the list instead of showing both. */
  onBack?: () => void;
}) {
  const [thread, setThread] = useState<MailThread | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [chats, setChats] = useState<string[]>([]);
  const [reply, setReply] = useState(
    () => getLocalMailDraft(account, threadId)?.reply ?? "",
  );
  const [replyDirty, setReplyDirty] = useState(
    () => !!getLocalMailDraft(account, threadId)?.reply,
  );
  const [askText, setAskText] = useState(
    () => getLocalMailDraft(account, threadId)?.askText ?? "",
  );
  const [askEdited, setAskEdited] = useState(
    () => !!getLocalMailDraft(account, threadId)?.askText,
  );
  const [busy, setBusy] = useState<
    "save" | "send" | "archive" | "ask" | "unread" | "discard" | "task" | "board" | null
  >(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [askError, setAskError] = useState<string | null>(null);
  /** The send waits on this: nothing is saved or sent before the user says so. */
  const [confirmSend, setConfirmSend] = useState(false);
  /** Reply, reply to everyone, or forward the thread. */
  const [mode, setMode] = useState<MailReplyMode>("reply");
  const [cc, setCc] = useState("");
  const [showCc, setShowCc] = useState(false);
  const [forwardTo, setForwardTo] = useState("");
  /** A draft-only thread is edited here: its own To, Cc and subject. */
  const [draftTo, setDraftTo] = useState("");
  const [draftCc, setDraftCc] = useState("");
  const [draftSubject, setDraftSubject] = useState("");
  const [fieldsDirty, setFieldsDirty] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  /** The inline "+ Task" row, and what came of its Add task. */
  const [taskOpen, setTaskOpen] = useState(false);
  const [taskIrgat, setTaskIrgat] = useState("");
  const [taskTitle, setTaskTitle] = useState("");
  const [taskNote, setTaskNote] = useState("");
  const [taskNotice, setTaskNotice] = useState<string | null>(null);
  /** The inline "+ Board" row: the mail as a card on any board. */
  const [boardOpen, setBoardOpen] = useState(false);
  const [boardTarget, setBoardTarget] = useState(GENERAL_BOARD);
  const [boardTitle, setBoardTitle] = useState("");
  const [boardNote, setBoardNote] = useState("");
  const [boardChoices, setBoardChoices] = useState<readonly BoardSummary[]>([]);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const onSentRef = useRef(onSent);
  onSentRef.current = onSent;
  const onBusyRef = useRef(onBusy);
  onBusyRef.current = onBusy;
  const replyDirtyRef = useRef(replyDirty);
  replyDirtyRef.current = replyDirty;
  const fieldsDirtyRef = useRef(fieldsDirty);
  fieldsDirtyRef.current = fieldsDirty;
  const ccRef = useRef(cc);
  ccRef.current = cc;
  const askEditedRef = useRef(askEdited);
  askEditedRef.current = askEdited;
  /** The newest reload; an answer to an older one is dropped. */
  const requestSeq = useRef(0);
  const mounted = useRef(true);
  /** A send just emptied the box: a reload must not fill it again. */
  const keepReply = useRef(false);
  /** When the window last reloaded the thread on focus. */
  const lastFocus = useRef(0);
  const scroller = useRef<HTMLDivElement | null>(null);
  const lastMessage = useRef<HTMLDivElement | null>(null);
  const scrolledThread = useRef<string | null>(null);

  const draft = thread?.drafts[thread.drafts.length - 1];
  /** A thread Gmail only holds a draft in: the user writes its lines here. */
  const draftOnly = !!thread && thread.messages.length === 0 && !!draft;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // What the user typed is kept per thread: switching mail, or closing Mail,
  // never silently loses it.
  useEffect(() => {
    setLocalMailDraft(account, threadId, {
      reply: replyDirty ? reply : "",
      askText: askEdited ? askText : "",
    });
  }, [account, threadId, reply, askText, replyDirty, askEdited]);

  // The list's delete and undo stay out of the way while this pane works.
  useEffect(() => {
    onBusyRef.current(busy !== null);
    return () => onBusyRef.current(false);
  }, [busy]);

  const refresh = useCallback(async () => {
    const request = ++requestSeq.current;
    setLoading(true);
    try {
      const [next, sessions] = await Promise.all([
        loadMailThread(account, threadId),
        mailThreadSessions(account, threadId),
      ]);
      // Another mail, or a newer reload, owns the screen now.
      if (!mounted.current || request !== requestSeq.current) return;
      setThread(next);
      setChats(sessions);
      setError(null);
      // Never overwrite what the user typed, or the box a send just emptied.
      if (!replyDirtyRef.current && !keepReply.current) {
        const newest = next.drafts[next.drafts.length - 1];
        setReply(newest?.body ?? "");
        // A draft-only thread is edited in its own To, Cc and subject.
        if (!fieldsDirtyRef.current) {
          setDraftTo(newest?.to ?? "");
          setDraftCc(newest?.cc ?? "");
          setDraftSubject(newest?.subject ?? "");
        }
        // A reply-all an agent saved keeps its copies when it is edited here.
        if (!ccRef.current.trim() && newest?.cc) setCc(newest.cc);
      }
      // The agent's box only starts with the standing request when this
      // thread has no chat yet.
      if (!askEditedRef.current)
        setAskText((current) =>
          current.trim() ? current : sessions.length ? "" : DEFAULT_MAIL_ASK,
        );
      if (next.unread) {
        modifyMailThread(account, threadId, "read")
          .then(() => {
            // The user left, or reloaded, before it landed.
            if (!mounted.current || request !== requestSeq.current) return;
            onChangedRef.current({ unread: false });
          })
          .catch(() => undefined);
      }
    } catch (err: unknown) {
      if (mounted.current && request === requestSeq.current)
        setError(message(err));
    } finally {
      if (mounted.current && request === requestSeq.current) setLoading(false);
    }
  }, [account, threadId]);

  useEffect(() => {
    lastFocus.current = Date.now();
    void refresh();
  }, [refresh]);

  // A draft an agent saved while the user was in the chat shows on return.
  // A docked window takes focus constantly, so this reload is throttled.
  useEffect(() => {
    const onFocus = () => {
      if (replyDirtyRef.current) return;
      const now = Date.now();
      if (now - lastFocus.current < FOCUS_REFRESH_MS) return;
      lastFocus.current = now;
      void refresh();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  // A long thread opens at its newest message, not its oldest.
  useEffect(() => {
    if (!thread || thread.messages.length < 2) return;
    if (scrolledThread.current === thread.id) return;
    scrolledThread.current = thread.id;
    const box = scroller.current;
    const last = lastMessage.current;
    if (box && last) box.scrollTop = Math.max(0, last.offsetTop - 8);
  }, [thread]);

  const run = async (
    kind: NonNullable<typeof busy>,
    work: () => Promise<void>,
  ) => {
    setBusy(kind);
    setError(null);
    setNotice(null);
    try {
      await work();
    } catch (err: unknown) {
      setError(message(err));
    } finally {
      setBusy(null);
    }
  };

  /** Puts `saved` where the thread's drafts are, newest last. */
  const keepDraft = (saved: MailDraft) =>
    setThread((current) =>
      current
        ? {
            ...current,
            drafts: [...current.drafts.filter((d) => d.id !== saved.id), saved],
          }
        : current,
    );

  /** The lines a reply, a reply-all, a forward or a draft edit carries. */
  const draftOptions = () => {
    const copied = cc.trim() ? { cc } : {};
    if (draftOnly)
      return {
        ...(draftCc.trim() ? { cc: draftCc } : {}),
        ...(draft ? { draftId: draft.id } : {}),
        to: draftTo,
        subject: draftSubject,
      };
    if (mode === "forward") return { ...copied, forwardTo };
    if (mode === "replyAll") return { ...copied, replyAll: true };
    return copied;
  };

  /** Saves the draft, then shows the lines Gmail kept for it. */
  const saveReply = () =>
    run("save", async () => {
      const saved = await saveMailDraft(
        account,
        threadId,
        reply,
        draftOptions(),
      );
      keepDraft(saved);
      setReplyDirty(false);
      setFieldsDirty(false);
      setDraftTo(saved.to ?? "");
      setDraftCc(saved.cc ?? "");
      setDraftSubject(saved.subject ?? "");
      if (!cc.trim() && saved.cc) setCc(saved.cc);
      setNotice("Draft saved to Gmail.");
    });

  /** Where a reply goes: the saved draft's recipient, else the last person
   *  who wrote in the thread. */
  const replyTo =
    draft?.to ||
    (thread
      ? ([...thread.messages]
          .reverse()
          .find((m) => !isFromMe(m.from, thread.me, myAddresses))?.from ?? "")
      : "");

  /** Reply All fills the Cc the way Gmail does; the user can still edit it. */
  const pickMode = (next: MailReplyMode) => {
    setMode(next);
    setConfirmSend(false);
    if (next !== "reply") setShowCc(false);
    if (next === "replyAll" && thread && !cc.trim())
      setCc(replyAllCc(thread.messages, thread.me, myAddresses, replyTo));
  };

  /** Asks first: a send cannot be taken back, and nothing is saved yet. */
  const sendReply = () => {
    if (busy || !thread) return;
    setConfirmSend(true);
  };

  const confirmSending = () =>
    run("send", async () => {
      setConfirmSend(false);
      // Whatever is on screen is what goes out.
      const saved =
        replyDirty || fieldsDirty || !draft
          ? await saveMailDraft(account, threadId, reply, draftOptions())
          : draft;
      await sendMailDraft(account, saved.id);
      keepReply.current = true;
      setReply("");
      setReplyDirty(false);
      setFieldsDirty(false);
      clearLocalMailDraft(account, threadId);
      try {
        await refresh();
      } finally {
        keepReply.current = false;
      }
      onSentRef.current({ unread: false });
      recordOutsideActions([
        {
          at: Date.now(),
          who: "Mail",
          sessionId: "",
          what: `Sent email to ${saved.to}`,
          targets: saved.to ? [saved.to] : [],
        },
      ]);
      setNotice(`Sent to ${saved.to}.`);
    });

  /** Withdraws the draft from Gmail: nothing in the mailbox is touched. */
  const discardDraft = () =>
    run("discard", async () => {
      const removing = draft;
      if (!removing) return;
      await deleteMailDraft(account, removing.id);
      setThread((current) =>
        current
          ? {
              ...current,
              drafts: current.drafts.filter((d) => d.id !== removing.id),
            }
          : current,
      );
      setReply("");
      setReplyDirty(false);
      setFieldsDirty(false);
      setConfirmDiscard(false);
      setConfirmSend(false);
      clearLocalMailDraft(account, threadId);
      setNotice("Draft discarded.");
    });

  /** The Irgat that should pick the mail up: this chat's, else Asistan. */
  const taskOwner = () =>
    (current ? irgatForSession(current.id)?.id : undefined) ||
    mainIrgatId() ||
    irgats[0]?.id ||
    "";

  const openTask = () => {
    setTaskIrgat(taskOwner());
    setTaskTitle(thread?.subject ?? "");
    setTaskNote(thread ? mailTaskNote(thread) : "");
    setTaskNotice(null);
    setTaskOpen(true);
  };

  /** Files the mail in an Irgat's ledger, so it comes back to it. */
  const addMailTask = () =>
    run("task", async () => {
      if (!thread || !taskIrgat) return;
      await addTask(taskIrgat, {
        title: taskTitle.trim() || thread.subject,
        target: `${account}:${threadId}`,
        nextStep: taskNote.trim() || `Read the mail thread and answer it`,
        priority: "normal",
        ...(current ? { sourceSessionId: current.id } : {}),
      });
      const irgat = findIrgat(taskIrgat);
      setTaskOpen(false);
      setTaskNotice(
        `Added to ${irgat ? irgatLook(irgat).name : "the Irgat"}'s tasks.`,
      );
    });

  /** Every board the card can go on: the General one is always offered. */
  const boardOptions = useMemo(() => {
    const choices = new Map<string, string>();
    for (const board of boardChoices) {
      choices.set(board.project, board.title?.trim() || boardDisplayName(board.project));
    }
    if (!choices.has(GENERAL_BOARD)) choices.set(GENERAL_BOARD, "General");
    return [...choices].map(([project, title]) => ({ project, title }));
  }, [boardChoices]);

  const openBoardCard = () => {
    setTaskOpen(false);
    setBoardTitle(thread?.subject ?? "");
    setBoardNote(thread ? mailTaskNote(thread) : "");
    setBoardTarget(GENERAL_BOARD);
    setTaskNotice(null);
    setBoardOpen(true);
    void listKanbanBoards()
      .then((list) => setBoardChoices(list))
      .catch(() => setBoardChoices([]));
  };

  /** Files the mail as a card on a board, in one click, Irgat and all. */
  const addMailCard = () =>
    run("board", async () => {
      if (!thread) return;
      const board = await loadKanbanBoard(boardTarget).catch(() => ensureGeneralBoard());
      const column =
        board.columns[0] ??
        (await createKanbanColumn(
          board.id,
          crypto.randomUUID(),
          DEFAULT_KANBAN_COLUMNS[0],
        ));
      const card = await createKanbanCard(column.id, {
        id: crypto.randomUUID(),
        title: boardTitle.trim() || thread.subject,
        notes: boardNote.trim(),
        labels: [],
      });
      if (taskIrgat) await setKanbanCardMeta(card.id, { assigneeIrgatId: taskIrgat });
      const irgat = taskIrgat ? findIrgat(taskIrgat) : undefined;
      setBoardOpen(false);
      setTaskNotice(
        `Added to the ${board.title?.trim() || boardDisplayName(board.project)} board${
          irgat ? ` for ${irgatLook(irgat).name}` : ""
        }.`,
      );
    });

  useEffect(() => {
    if (!taskNotice) return;
    const timer = window.setTimeout(() => setTaskNotice(null), 6000);
    return () => window.clearTimeout(timer);
  }, [taskNotice]);

  const archive = () =>
    run("archive", async () => {
      await modifyMailThread(account, threadId, "archive");
      onArchived();
    });

  const markUnread = () =>
    run("unread", async () => {
      await modifyMailThread(account, threadId, "unread");
      setThread((current) => (current ? { ...current, unread: true } : current));
      onChangedRef.current({ unread: true });
      setNotice("Marked as unread.");
    });

  // The agent works beside the mail: its latest answer shows here and the
  // draft it saves lands in the reply box once it is done.
  const liveChats = chats
    .map((id) => ({ id, chat: describeChat(id) }))
    .filter((entry): entry is { id: string; chat: MailChat } => !!entry.chat);
  const current = liveChats[liveChats.length - 1];
  const currentBusy = !!current?.chat.busy;
  const onLoadChatRef = useRef(onLoadChat);
  onLoadChatRef.current = onLoadChat;
  const lastChatId = chats[chats.length - 1];
  useEffect(() => {
    if (lastChatId) onLoadChatRef.current(lastChatId);
  }, [lastChatId]);
  const wasBusy = useRef(currentBusy);
  useEffect(() => {
    if (wasBusy.current && !currentBusy && !replyDirtyRef.current)
      void refresh();
    wasBusy.current = currentBusy;
  }, [currentBusy, refresh]);

  /**
   * The Irgats that may open this thread's mailbox. One without access stays
   * listed but disabled, so the user sees why and can grant it in its Settings.
   * A task cares about no mailbox, so its picker offers every Irgat.
   */
  const mailIrgats = irgats.map((choice) => {
    const irgat = findIrgat(choice.id);
    return {
      ...choice,
      allowed:
        !!irgat &&
        (irgatCanAccessMailbox(irgat, account) ||
          (!!accountEmail && irgatCanAccessMailbox(irgat, accountEmail))),
    };
  });
  /** The picked Irgat when it may read this mailbox, else Asistan, else the
   *  first that may. "" is the quick chat the user asked for, kept as it is. */
  const askIrgat =
    pickedIrgat === "" ||
    mailIrgats.some((choice) => choice.id === pickedIrgat && choice.allowed)
      ? pickedIrgat
      : (mailIrgats.find(
          (choice) => choice.id === mainIrgatId() && choice.allowed,
        )?.id ??
        mailIrgats.find((choice) => choice.allowed)?.id ??
        "");

  const ask = async () => {
    // ⌘↩ must not start a second turn behind a working agent.
    if (!thread || busy || currentBusy) return;
    const text = askText.trim() || (current ? "" : DEFAULT_MAIL_ASK);
    if (!text) return;
    setBusy("ask");
    setAskError(null);
    try {
      const id = await onAsk({
        account,
        threadId,
        subject: thread.subject,
        text,
        sessionId: current?.id,
        // A follow-up stays in the chat it belongs to; a new one is routed.
        ...(current ? {} : { irgatId: askIrgat || undefined }),
      });
      setChats((ids) => (ids.includes(id) ? ids : [...ids, id]));
      setAskText("");
      setAskEdited(false);
    } catch (err: unknown) {
      setAskError(message(err));
    } finally {
      setBusy(null);
    }
  };

  if (!thread) {
    return (
      <div className="flex flex-1 flex-col">
        {onBack ? <BackRow onBack={onBack} label="Mail" /> : null}
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-[12px] text-content/50">
          {error ? (
            <>
              <p className="text-center break-words text-red-400">{error}</p>
              <button
                type="button"
                onClick={() => void refresh()}
                className="rounded-md px-3 py-1.5 text-content/70 hover:bg-content/5 hover:text-content"
              >
                Retry
              </button>
            </>
          ) : (
            <LoaderCircle className="size-4 animate-spin" />
          )}
        </div>
      </div>
    );
  }

  /** What the agent is doing, in one word: never "Working…" forever. */
  const chatStatus = !current
    ? ""
    : current.chat.needsInput
      ? "Waiting for you"
      : current.chat.usageLimit
        ? "Stopped at the usage limit"
        : current.chat.error
          ? "Stopped with an error"
          : current.chat.busy
            ? "Working…"
            : "Done";

  /** The Irgat the open chat belongs to, so its name shows beside the title. */
  const chatOwner = current ? irgatForSession(current.id) : undefined;
  const chatIrgat = chatOwner ? irgatLook(chatOwner).name : "";

  /** Who the send goes to, as the confirmation names it. */
  const sendTarget = draftOnly
    ? draftTo || draft?.to || "the address you type"
    : mode === "forward"
      ? forwardTo || "the address you type"
      : draft?.to || senderName(replyTo) || replyTo || "the latest sender";

  return (
    <div data-abx-reader className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-stroke px-4 py-2">
        {onBack ? (
          <button
            type="button"
            onClick={onBack}
            aria-label="Back to the mail list"
            className="flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[12px] text-content/60 hover:bg-content/5 hover:text-content"
          >
            <ChevronLeft className="size-3.5" strokeWidth={1.75} />
            Back
          </button>
        ) : null}
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[14px] font-semibold">
            {thread.subject}
          </h2>
          {accountEmail ? (
            <p className="truncate text-[11px] text-content/45">
              {accountDisplayName({
                id: account,
                email: accountEmail,
                provider: accountProvider,
              })}
            </p>
          ) : null}
        </div>
        {irgats.length ? (
          <button
            type="button"
            aria-label="Add this mail to an Irgat's tasks"
            aria-expanded={taskOpen}
            title="Add to Irgat tasks"
            onClick={() => (taskOpen ? setTaskOpen(false) : openTask())}
            className={`flex h-7 items-center gap-1 rounded-md px-2 text-[12px] ${
              taskOpen
                ? "bg-selection text-content"
                : "text-content/60 hover:bg-content/5 hover:text-content"
            }`}
          >
            <Plus className="size-3.5" strokeWidth={2} />
            Task
          </button>
        ) : null}
        <button
          type="button"
          aria-label="Add this mail to a Kanban board"
          aria-expanded={boardOpen}
          title="Add to a Kanban board"
          onClick={() => (boardOpen ? setBoardOpen(false) : openBoardCard())}
          className={`flex h-7 items-center gap-1 rounded-md px-2 text-[12px] ${
            boardOpen
              ? "bg-selection text-content"
              : "text-content/60 hover:bg-content/5 hover:text-content"
          }`}
        >
          <Plus className="size-3.5" strokeWidth={2} />
          Board
        </button>
        <IconAction
          label="Reload thread"
          onClick={() => void refresh()}
          disabled={loading}
        >
          <RefreshCw
            className={`size-3.5 ${loading ? "animate-spin" : ""}`}
            strokeWidth={1.75}
          />
        </IconAction>
        <IconAction
          label="Mark as unread"
          onClick={() => void markUnread()}
          disabled={busy !== null}
        >
          <Mail className="size-3.5" strokeWidth={1.75} />
        </IconAction>
        {thread.inInbox ? (
          <IconAction
            label="Archive"
            onClick={() => void archive()}
            disabled={busy !== null}
          >
            <Archive className="size-3.5" strokeWidth={1.75} />
          </IconAction>
        ) : null}
        {/* Kept apart from Archive so one is not clicked for the other. */}
        <div className="ml-2 border-l border-stroke pl-2">
          <IconAction
            label="Delete (⌘⌫) · moves to Trash"
            onClick={onTrash}
            disabled={busy !== null}
          >
            <Trash2 className="size-3.5" strokeWidth={1.75} />
          </IconAction>
        </div>
      </div>
      {/* Boss hands the mail to an Irgat, which picks it up in its own ledger. */}
      {taskOpen ? (
        <form
          aria-label="Add to Irgat tasks"
          className="flex shrink-0 flex-col gap-1.5 border-b border-stroke bg-content/[0.02] px-4 py-2 text-[12px]"
          onSubmit={(event) => {
            event.preventDefault();
            if (!taskTitle.trim() || busy !== null) return;
            void addMailTask();
          }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2 text-content/55">
              <span className="shrink-0">Irgat</span>
              <select
                value={taskIrgat}
                onChange={(event) => setTaskIrgat(event.target.value)}
                aria-label="Task owner"
                className="rounded-md border border-stroke bg-transparent px-2 py-1 text-[12px] text-content outline-none focus:border-content/40"
              >
                {irgats.map((choice) => (
                  <option key={choice.id} value={choice.id}>
                    {choice.name}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="submit"
              disabled={!taskTitle.trim() || busy !== null}
              className="rounded-md bg-content px-3 py-1 font-medium text-background-base disabled:opacity-40"
            >
              {busy === "task" ? "Adding…" : "Add task"}
            </button>
            <button
              type="button"
              onClick={() => setTaskOpen(false)}
              className="rounded-md px-2.5 py-1 text-content/60 hover:bg-content/5 hover:text-content"
            >
              Cancel
            </button>
          </div>
          <input
            value={taskTitle}
            onChange={(event) => setTaskTitle(event.target.value)}
            aria-label="Task title"
            placeholder="Task title"
            className="w-full rounded-md border border-stroke bg-transparent px-2 py-1 text-[12px] outline-none focus:border-content/40"
          />
          <input
            value={taskNote}
            onChange={(event) => setTaskNote(event.target.value)}
            aria-label="Task note"
            placeholder="What the Irgat should do with this mail"
            className="w-full rounded-md border border-stroke bg-transparent px-2 py-1 text-[12px] outline-none focus:border-content/40"
          />
        </form>
      ) : null}
      {/* The mail as a card on any board, with the Irgat it is for. */}
      {boardOpen ? (
        <form
          aria-label="Add to a Kanban board"
          className="flex shrink-0 flex-col gap-1.5 border-b border-stroke bg-content/[0.02] px-4 py-2 text-[12px]"
          onSubmit={(event) => {
            event.preventDefault();
            if (!boardTitle.trim() || busy !== null) return;
            void addMailCard();
          }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2 text-content/55">
              <span className="shrink-0">Board</span>
              <select
                value={boardTarget}
                onChange={(event) => setBoardTarget(event.target.value)}
                aria-label="Board"
                className="max-w-52 rounded-md border border-stroke bg-transparent px-2 py-1 text-[12px] text-content outline-none focus:border-content/40"
              >
                {boardOptions.map((board) => (
                  <option key={board.project} value={board.project}>
                    {board.title}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-2 text-content/55">
              <span className="shrink-0">Irgat</span>
              <select
                value={taskIrgat}
                onChange={(event) => setTaskIrgat(event.target.value)}
                aria-label="Card assignee"
                className="max-w-40 rounded-md border border-stroke bg-transparent px-2 py-1 text-[12px] text-content outline-none focus:border-content/40"
              >
                <option value="">Unassigned</option>
                {irgats.map((choice) => (
                  <option key={choice.id} value={choice.id}>
                    {choice.name}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="submit"
              disabled={!boardTitle.trim() || busy !== null}
              className="rounded-md bg-content px-3 py-1 font-medium text-background-base disabled:opacity-40"
            >
              {busy === "board" ? "Adding…" : "Add card"}
            </button>
            <button
              type="button"
              onClick={() => setBoardOpen(false)}
              className="rounded-md px-2.5 py-1 text-content/60 hover:bg-content/5 hover:text-content"
            >
              Cancel
            </button>
          </div>
          <input
            value={boardTitle}
            onChange={(event) => setBoardTitle(event.target.value)}
            aria-label="Card title"
            placeholder="Card title"
            className="w-full rounded-md border border-stroke bg-transparent px-2 py-1 text-[12px] outline-none focus:border-content/40"
          />
          <input
            value={boardNote}
            onChange={(event) => setBoardNote(event.target.value)}
            aria-label="Card notes"
            placeholder="What the card is about"
            className="w-full rounded-md border border-stroke bg-transparent px-2 py-1 text-[12px] outline-none focus:border-content/40"
          />
        </form>
      ) : null}
      {taskNotice ? (
        <p
          role="status"
          className="flex shrink-0 items-center gap-2 border-b border-stroke px-4 py-1.5 text-[12px] text-content/70"
        >
          <span className="min-w-0 flex-1 truncate">{taskNotice}</span>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => setTaskNotice(null)}
            className="flex size-5 shrink-0 items-center justify-center rounded text-content/50 hover:bg-content/5 hover:text-content"
          >
            <X className="size-3" strokeWidth={2} />
          </button>
        </p>
      ) : null}
      {/* An error is read where the mail is, not at the bottom of the box. */}
      {error ? (
        <div
          role="alert"
          className="flex shrink-0 items-start gap-2 border-b border-stroke bg-red-500/10 px-4 py-2 text-[12px]"
        >
          <AlertCircle
            className="mt-px size-3.5 shrink-0 text-red-400"
            strokeWidth={1.75}
          />
          <p className="min-w-0 flex-1 select-text break-words text-content/90">
            {error}
          </p>
          <button
            type="button"
            onClick={() => void refresh()}
            className="shrink-0 rounded px-2 py-0.5 text-content/70 hover:bg-content/5 hover:text-content"
          >
            Retry
          </button>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => setError(null)}
            className="flex size-5 shrink-0 items-center justify-center rounded text-content/50 hover:bg-content/5 hover:text-content"
          >
            <X className="size-3" strokeWidth={2} />
          </button>
        </div>
      ) : null}
      <div ref={scroller} className="relative min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {thread.messages.map((m, index) => (
          <div
            key={m.id}
            ref={index === thread.messages.length - 1 ? lastMessage : undefined}
          >
            <MailMessageCard
              account={account}
              message={m}
              mine={isFromMe(m.from, thread.me, myAddresses)}
              time={time(m.date)}
            />
          </div>
        ))}

        <section data-abx-card className="mb-3 rounded-md border border-stroke px-3 py-2">
          <div className="flex items-center gap-2 text-[12px] font-medium">
            <MessageSquare
              className="size-3.5 text-content/50"
              strokeWidth={1.75}
            />
            Ask an agent
          </div>
          {current ? (
            <div className="mt-2 rounded-md bg-content/5 px-2 py-1.5">
              <div className="flex items-center gap-1.5 text-[12px]">
                {current.chat.busy && !current.chat.needsInput ? (
                  <LoaderCircle className="size-3 animate-spin text-content/50" />
                ) : (
                  <span
                    className={`size-1.5 rounded-full ${
                      current.chat.needsInput ||
                      current.chat.error ||
                      current.chat.usageLimit
                        ? "bg-amber-500"
                        : "bg-content/30"
                    }`}
                  />
                )}
                <span className="min-w-0 truncate text-content/80">
                  {current.chat.title}
                </span>
                {chatIrgat ? (
                  <span className="shrink-0 rounded bg-content/10 px-1.5 py-0.5 text-[10.5px] font-medium text-content/70">
                    {chatIrgat}
                  </span>
                ) : null}
                <span className="shrink-0 text-content/60">{chatStatus}</span>
                <button
                  type="button"
                  onClick={() => onOpenSession(current.id)}
                  className="ml-auto shrink-0 text-content/50 hover:text-content"
                >
                  Open chat
                </button>
              </div>
              {/* Never leave the user watching "Working…" on a stopped chat. */}
              {current.chat.needsInput ? (
                <div className="mt-1.5 flex items-center gap-2 rounded bg-amber-500/15 px-2 py-1.5 text-[12px]">
                  <AlertCircle
                    className="size-3.5 shrink-0 text-amber-500"
                    strokeWidth={1.75}
                  />
                  <span className="min-w-0 flex-1 text-content">
                    The agent needs your approval or an answer.
                  </span>
                  <button
                    type="button"
                    onClick={() => onOpenSession(current.id)}
                    className="shrink-0 rounded bg-amber-500/20 px-2 py-0.5 font-medium text-content hover:bg-amber-500/30"
                  >
                    Open chat to approve / reply
                  </button>
                </div>
              ) : null}
              {current.chat.usageLimit ? (
                <div className="mt-1.5 flex items-center gap-2 rounded bg-amber-500/15 px-2 py-1.5 text-[12px]">
                  <AlertCircle
                    className="size-3.5 shrink-0 text-amber-500"
                    strokeWidth={1.75}
                  />
                  <span className="min-w-0 flex-1 text-content">
                    The agent stopped at the provider's usage limit. Send the
                    next message once the limit resets.
                  </span>
                  <button
                    type="button"
                    onClick={() => onOpenSession(current.id)}
                    className="shrink-0 rounded bg-amber-500/20 px-2 py-0.5 font-medium text-content hover:bg-amber-500/30"
                  >
                    Open chat
                  </button>
                </div>
              ) : null}
              {current.chat.error ? (
                <div className="mt-1.5 rounded bg-red-500/15 px-2 py-1.5 text-[12px]">
                  <p className="select-text break-words text-content/90">
                    The agent stopped: {current.chat.error}
                  </p>
                  <button
                    type="button"
                    onClick={() => onOpenSession(current.id)}
                    className="mt-1 rounded bg-content/10 px-2 py-0.5 text-content hover:bg-content/15"
                  >
                    Open chat to retry
                  </button>
                </div>
              ) : null}
              {current.chat.reply ? (
                <div className="mt-1.5 max-h-72 overflow-y-auto break-words text-[13px]">
                  <AgentMarkdown
                    text={current.chat.reply}
                    streaming={current.chat.busy}
                  />
                </div>
              ) : null}
            </div>
          ) : irgats.length ? (
            <label className="mt-2 flex items-center gap-2 text-[12px] text-content/55">
              <span className="shrink-0">Irgat</span>
              <select
                value={askIrgat}
                onChange={(event) => onPickIrgat(event.target.value)}
                aria-label="Irgat for this chat"
                className="min-w-0 flex-1 rounded-md border border-stroke bg-transparent px-2 py-1 text-[12px] text-content outline-none focus:border-content/40"
              >
                {mailIrgats.map((choice) => (
                  <option
                    key={choice.id}
                    value={choice.id}
                    disabled={!choice.allowed}
                  >
                    {choice.allowed
                      ? choice.name
                      : `${choice.name} (no access to this inbox)`}
                  </option>
                ))}
                <option value="">Quick chat (no Irgat)</option>
              </select>
            </label>
          ) : null}
          <textarea
            value={askText}
            onChange={(event) => {
              setAskText(event.target.value);
              setAskEdited(true);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && event.metaKey) {
                event.preventDefault();
                void ask();
              }
            }}
            rows={2}
            placeholder={
              current ? "Ask a follow-up about this mail" : undefined
            }
            aria-label="What the agent should do"
            className="mt-2 w-full resize-y rounded-md border border-stroke bg-transparent px-2 py-1.5 text-[13px] outline-none focus:border-content/40"
          />
          <div className="mt-1.5 flex items-center gap-2">
            {askError ? (
              <p className="min-w-0 flex-1 text-[12px] text-red-400">
                {askError}
              </p>
            ) : null}
            <button
              type="button"
              disabled={
                busy !== null || currentBusy || (!!current && !askText.trim())
              }
              onClick={() => void ask()}
              className="ml-auto rounded-md bg-content px-3 py-1.5 text-[12px] font-medium text-background-base disabled:opacity-40"
            >
              {busy === "ask" ? "Starting…" : current ? "Send" : "Start chat"}
            </button>
          </div>
        </section>

        <section data-abx-card className="rounded-md border border-stroke px-3 py-2">
          <div className="flex flex-wrap items-center gap-2 text-[12px]">
            <Send className="size-3.5 shrink-0 text-content/50" strokeWidth={1.75} />
            <span className="font-medium">{MODE_TITLE[mode]}</span>
            <div
              role="group"
              aria-label="Reply, reply all or forward"
              className="ml-auto flex items-center rounded-md border border-stroke p-0.5 text-[11px]"
            >
              {REPLY_MODES.map((option) => (
                <button
                  key={option}
                  type="button"
                  aria-pressed={mode === option}
                  onClick={() => pickMode(option)}
                  className={`rounded px-2 py-0.5 ${
                    mode === option
                      ? "bg-selection text-content"
                      : "text-content/55 hover:text-content"
                  }`}
                >
                  {MODE_LABEL[option]}
                </button>
              ))}
            </div>
          </div>
          <div className="mt-2 flex flex-col gap-1.5">
            {draftOnly ? (
              <>
                <DraftField
                  label="To"
                  ariaLabel="Draft recipient"
                  value={draftTo}
                  placeholder="name@example.com"
                  onChange={(value) => {
                    setDraftTo(value);
                    setFieldsDirty(true);
                  }}
                />
                <DraftField
                  label="Cc"
                  ariaLabel="Draft Cc"
                  value={draftCc}
                  placeholder="Optional"
                  onChange={(value) => {
                    setDraftCc(value);
                    setFieldsDirty(true);
                  }}
                />
                <DraftField
                  label="Subject"
                  ariaLabel="Draft subject"
                  value={draftSubject}
                  placeholder="Subject"
                  onChange={(value) => {
                    setDraftSubject(value);
                    setFieldsDirty(true);
                  }}
                />
              </>
            ) : mode === "forward" ? (
              <DraftField
                label="To"
                ariaLabel="Forward to"
                value={forwardTo}
                placeholder="Who receives the forward"
                onChange={setForwardTo}
              />
            ) : (
              <p className="min-w-0 truncate text-[12px] text-content/55">
                To:{" "}
                <span className="text-content/80">
                  {draft?.to || senderName(replyTo) || replyTo || "the latest sender"}
                </span>
              </p>
            )}
            {!draftOnly && (showCc || !!cc.trim()) ? (
              <DraftField
                label="Cc"
                ariaLabel="Cc"
                value={cc}
                placeholder="Optional"
                onChange={setCc}
              />
            ) : !draftOnly ? (
              <button
                type="button"
                onClick={() => setShowCc(true)}
                className="self-start text-[11.5px] text-content/45 hover:text-content"
              >
                + Cc
              </button>
            ) : null}
          </div>
          <textarea
            value={reply}
            onChange={(event) => {
              setReply(event.target.value);
              setReplyDirty(true);
            }}
            rows={6}
            placeholder={
              draftOnly
                ? "Write this mail, or ask an agent to draft one."
                : "Write a reply, or ask an agent to draft one."
            }
            aria-label="Reply"
            className="mt-2 w-full resize-y rounded-md border border-stroke bg-transparent px-2 py-1.5 text-[13px] leading-relaxed outline-none focus:border-content/40"
          />
          {notice ? (
            <p className="mt-1 text-[12px] text-content/60">{notice}</p>
          ) : null}
          {confirmSend ? (
            <div
              role="alertdialog"
              aria-label="Confirm send"
              className="mt-1.5 flex flex-wrap items-center gap-2 rounded-md bg-amber-500/15 px-2 py-1.5 text-[12px]"
            >
              <span className="min-w-0 flex-1 text-content">
                Send {mode === "forward" ? "the forward" : "mail"} to{" "}
                <span className="font-medium">{sendTarget}</span>?
              </span>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void confirmSending()}
                className="rounded-md bg-content px-2.5 py-1 font-medium text-background-base disabled:opacity-40"
              >
                {busy === "send" ? "Sending…" : "Confirm send"}
              </button>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => setConfirmSend(false)}
                className="rounded-md px-2.5 py-1 text-content/70 hover:bg-content/5 hover:text-content"
              >
                Cancel
              </button>
            </div>
          ) : null}
          {confirmDiscard ? (
            <div
              role="alertdialog"
              aria-label="Confirm discard"
              className="mt-1.5 flex flex-wrap items-center gap-2 rounded-md bg-content/5 px-2 py-1.5 text-[12px]"
            >
              <span className="min-w-0 flex-1 text-content/80">
                Delete this draft from Gmail?
              </span>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void discardDraft()}
                className="rounded-md bg-content px-2.5 py-1 font-medium text-background-base disabled:opacity-40"
              >
                {busy === "discard" ? "Discarding…" : "Discard draft"}
              </button>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => setConfirmDiscard(false)}
                className="rounded-md px-2.5 py-1 text-content/70 hover:bg-content/5 hover:text-content"
              >
                Keep it
              </button>
            </div>
          ) : null}
          <div className="mt-1.5 flex flex-wrap items-center justify-end gap-2">
            {draft && !confirmDiscard ? (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => setConfirmDiscard(true)}
                className="mr-auto rounded-md px-2.5 py-1.5 text-[12px] text-content/50 hover:bg-content/5 hover:text-red-400 disabled:opacity-40"
              >
                Discard draft
              </button>
            ) : null}
            <button
              type="button"
              disabled={
                busy !== null ||
                !reply.trim() ||
                (!replyDirty && !fieldsDirty)
              }
              onClick={() => void saveReply()}
              className="rounded-md px-3 py-1.5 text-[12px] text-content/70 hover:bg-content/5 hover:text-content disabled:opacity-40"
            >
              {busy === "save" ? "Saving…" : "Save draft"}
            </button>
            <button
              type="button"
              disabled={
                busy !== null ||
                !reply.trim() ||
                (mode === "forward" && !forwardTo.trim())
              }
              onClick={sendReply}
              className="flex items-center gap-1.5 rounded-md bg-content px-3 py-1.5 text-[12px] font-medium text-background-base disabled:opacity-40"
            >
              <Send className="size-3.5" strokeWidth={1.75} />
              Send…
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}

/** The way back from an open thread in a narrow column. */
function BackRow({ onBack, label }: { onBack: () => void; label: string }) {
  return (
    <button
      type="button"
      onClick={onBack}
      aria-label="Back to the mail list"
      className="flex shrink-0 items-center gap-0.5 border-b border-stroke px-3 py-2 text-[12px] text-content/60 hover:bg-content/5 hover:text-content"
    >
      <ChevronLeft className="size-3.5" strokeWidth={1.75} />
      {label}
    </button>
  );
}

/** One labelled line of a draft: To, Cc or Subject. */
function DraftField({
  label,
  ariaLabel,
  value,
  placeholder,
  onChange,
}: {
  label: string;
  ariaLabel: string;
  value: string;
  placeholder: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="flex items-center gap-2 text-[12px]">
      <span className="w-14 shrink-0 text-content/55">{label}</span>
      <input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        aria-label={ariaLabel}
        className="min-w-0 flex-1 rounded-md border border-stroke bg-transparent px-2 py-1 text-[12px] text-content outline-none focus:border-content/40"
      />
    </label>
  );
}

/**
 * A new mail, written here: saved as a Gmail draft, sent only after the user
 * says so, and discarded with nothing left behind.
 */
function ComposePane({
  accounts,
  account,
  onClose,
  onDone,
}: {
  accounts: readonly MailAccount[];
  /** The account the page is looking at, when it is one. */
  account: string;
  onClose: () => void;
  /** The mail went out or the draft was dropped; the list is read again. */
  onDone: () => void;
}) {
  const [from, setFrom] = useState(account);
  const [to, setTo] = useState("");
  const [cc, setCc] = useState("");
  const [bcc, setBcc] = useState("");
  const [showCc, setShowCc] = useState(false);
  const [showBcc, setShowBcc] = useState(false);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [saved, setSaved] = useState<MailDraft | null>(null);
  const [saving, setSaving] = useState<"save" | "send" | "discard" | null>(null);
  const [confirmSend, setConfirmSend] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const write = async () => {
    const draft = await composeMailDraft({
      account: from,
      to,
      cc,
      bcc,
      subject,
      body,
      ...(saved ? { draftId: saved.id } : {}),
    });
    setSaved(draft);
    return draft;
  };

  const run = async (
    kind: NonNullable<typeof saving>,
    work: () => Promise<void>,
  ) => {
    setSaving(kind);
    setError(null);
    setNotice(null);
    try {
      await work();
    } catch (err: unknown) {
      setError(message(err));
    } finally {
      setSaving(null);
    }
  };

  const saveDraft = () =>
    run("save", async () => {
      await write();
      setNotice("Draft saved to Gmail.");
    });

  const send = () =>
    run("send", async () => {
      setConfirmSend(false);
      const draft = await write();
      await sendMailDraft(from, draft.id);
      recordOutsideActions([
        {
          at: Date.now(),
          who: "Mail",
          sessionId: "",
          what: `Sent email to ${to}`,
          targets: to ? [to] : [],
        },
      ]);
      onDone();
    });

  const discard = () =>
    run("discard", async () => {
      // Only a draft that reached Gmail has anything to delete there.
      if (saved) await deleteMailDraft(from, saved.id);
      onClose();
    });

  const field =
    "min-w-0 flex-1 rounded-md border border-stroke bg-transparent px-2 py-1 text-[12px] text-content outline-none focus:border-content/40";
  const canSend = !!to.trim() && !!body.trim() && !saving;

  return (
    <div data-abx-reader className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-stroke px-4 py-2">
        <button
          type="button"
          onClick={onClose}
          aria-label="Back to the mail list"
          className="flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[12px] text-content/60 hover:bg-content/5 hover:text-content"
        >
          <ChevronLeft className="size-3.5" strokeWidth={1.75} />
          Back
        </button>
        <h2 className="min-w-0 flex-1 truncate text-[14px] font-semibold">
          New mail
        </h2>
        {saved ? (
          <span className="shrink-0 text-[11px] text-content/40">
            Draft saved
          </span>
        ) : null}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        <div className="flex flex-col gap-1.5">
          {accounts.length > 1 ? (
            <label className="flex items-center gap-2 text-[12px]">
              <span className="w-14 shrink-0 text-content/55">From</span>
              <select
                value={from}
                onChange={(event) => setFrom(event.target.value)}
                aria-label="Send from"
                className={field}
              >
                {accounts.map((choice) => (
                  <option key={choice.id} value={choice.id}>
                    {accountDisplayName(choice)}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <DraftField
            label="To"
            ariaLabel="To"
            value={to}
            placeholder="name@example.com"
            onChange={setTo}
          />
          {showCc ? (
            <DraftField
              label="Cc"
              ariaLabel="Cc"
              value={cc}
              placeholder="Optional"
              onChange={setCc}
            />
          ) : null}
          {showBcc ? (
            <DraftField
              label="Bcc"
              ariaLabel="Bcc"
              value={bcc}
              placeholder="Optional"
              onChange={setBcc}
            />
          ) : null}
          <div className="flex items-center gap-3 pl-16 text-[11.5px] text-content/45">
            {showCc ? null : (
              <button
                type="button"
                onClick={() => setShowCc(true)}
                className="hover:text-content"
              >
                + Cc
              </button>
            )}
            {showBcc ? null : (
              <button
                type="button"
                onClick={() => setShowBcc(true)}
                className="hover:text-content"
              >
                + Bcc
              </button>
            )}
          </div>
          <DraftField
            label="Subject"
            ariaLabel="Subject"
            value={subject}
            placeholder="Subject"
            onChange={setSubject}
          />
          <textarea
            value={body}
            onChange={(event) => setBody(event.target.value)}
            rows={12}
            placeholder="Write the mail."
            aria-label="Mail body"
            className="mt-1 w-full resize-y rounded-md border border-stroke bg-transparent px-2 py-1.5 text-[13px] leading-relaxed outline-none focus:border-content/40"
          />
        </div>
        {error ? (
          <p role="alert" className="mt-1.5 break-words text-[12px] text-red-400">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p className="mt-1.5 text-[12px] text-content/60">{notice}</p>
        ) : null}
        {confirmSend ? (
          <div
            role="alertdialog"
            aria-label="Confirm send"
            className="mt-1.5 flex flex-wrap items-center gap-2 rounded-md bg-amber-500/15 px-2 py-1.5 text-[12px]"
          >
            <span className="min-w-0 flex-1 text-content">
              Send this mail to{" "}
              <span className="font-medium">{to || "nobody yet"}</span>?
            </span>
            <button
              type="button"
              disabled={!canSend}
              onClick={() => void send()}
              className="rounded-md bg-content px-2.5 py-1 font-medium text-background-base disabled:opacity-40"
            >
              {saving === "send" ? "Sending…" : "Confirm send"}
            </button>
            <button
              type="button"
              disabled={saving !== null}
              onClick={() => setConfirmSend(false)}
              className="rounded-md px-2.5 py-1 text-content/70 hover:bg-content/5 hover:text-content"
            >
              Cancel
            </button>
          </div>
        ) : null}
        <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            disabled={saving !== null}
            onClick={() => void discard()}
            className="mr-auto rounded-md px-2.5 py-1.5 text-[12px] text-content/50 hover:bg-content/5 hover:text-red-400 disabled:opacity-40"
          >
            {saving === "discard"
              ? "Discarding…"
              : saved
                ? "Discard draft"
                : "Close"}
          </button>
          <button
            type="button"
            disabled={saving !== null || !to.trim() || !body.trim()}
            onClick={() => void saveDraft()}
            className="rounded-md px-3 py-1.5 text-[12px] text-content/70 hover:bg-content/5 hover:text-content disabled:opacity-40"
          >
            {saving === "save" ? "Saving…" : "Save draft"}
          </button>
          <button
            type="button"
            disabled={!canSend}
            onClick={() => setConfirmSend(true)}
            className="flex items-center gap-1.5 rounded-md bg-content px-3 py-1.5 text-[12px] font-medium text-background-base disabled:opacity-40"
          >
            <Send className="size-3.5" strokeWidth={1.75} />
            Send…
          </button>
        </div>
      </div>
    </div>
  );
}
