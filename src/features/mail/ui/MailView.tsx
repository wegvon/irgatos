import { viewOwnsKey } from "../../workspace/model/surfaceDock";
import { useCallback, useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  AlertCircle,
  Archive,
  ChevronDown,
  ExternalLink,
  LoaderCircle,
  Mail,
  MessageSquare,
  RefreshCw,
  Search,
  Send,
  Settings,
  Trash2,
} from "../../../shared/ui/icons";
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
  accountLabel,
  GOG_SETUP_STEPS,
  executorAccountsUrl,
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
  restoreRow,
  saveMailDraft,
  saveMailSettings,
  sendMailDraft,
  senderName,
  type MailAccount,
  type MailFolderId,
  type MailRow,
  type MailSettings,
  type MailThread,
  type MailThreadSummary,
} from "../model/mail";
import { MailMessageCard } from "./MailMessageCard";

export type MailAskRequest = {
  account: string;
  threadId: string;
  subject: string;
  text: string;
  /** A chat already working on this thread; the text goes to it. */
  sessionId?: string;
};

export type MailChat = {
  title: string;
  busy: boolean;
  /** The agent's latest answer, shown under the mail. */
  reply?: string;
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

/** The line under the list after a delete. */
type TrashNotice =
  | { kind: "trashing" }
  | { kind: "trashed"; row: MailRow; index: number; list: string }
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

export function MailView({
  besideRail = false,
  compactRail = false,
  describeChat,
  onLoadChat,
  onAsk,
  onOpenSession,
  onClose,
  onToggleSidebar,
}: Props) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [settings, setSettings] = useState<MailSettings | null>(null);
  const [editingSettings, setEditingSettings] = useState(false);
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
  const trashTimer = useRef<number | undefined>(undefined);
  /** The latest delete or undo; an older one finishing late stays quiet. */
  const trashOp = useRef(0);
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const listRequest = useRef(0);
  const listLock = useLockOverscroll<HTMLDivElement>();

  const connected = mailConnected(settings);

  useEffect(() => {
    loadMailSettings()
      .then(setSettings)
      .catch((err: unknown) => setError(message(err)));
  }, []);

  useEffect(() => {
    rememberedFolder = folder;
    rememberedLabel = label;
    rememberedAccount = account;
    rememberedSelection = selected;
  }, [folder, label, account, selected]);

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
        if (current) setLabels([]);
      });
    return () => {
      current = false;
    };
  }, [connected, accounts, account]);

  const loadAccounts = useCallback(async (fresh = false) => {
    try {
      const found = await loadMailAccounts(fresh);
      setAccounts(found);
      // An account removed in Executor falls back to all accounts.
      setAccount((current) =>
        found.some((a) => a.id === current) ? current : "",
      );
    } catch (err: unknown) {
      setAccounts([]);
      setError(message(err));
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
        onCloseRef.current();
      } else if (isDeleteShortcut(event)) {
        const current = selectedRef.current;
        if (!current || event.repeat) return;
        event.preventDefault();
        void trashRef.current(current);
      } else if (
        event.key === "z" &&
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
      try {
        const page = await listMail(
          mailQuery(folder, appliedSearch, label),
          account ? [account] : [],
          more ? nextPages : null,
        );
        if (request !== listRequest.current) return;
        setThreads((current) =>
          more ? [...current, ...page.threads] : page.threads,
        );
        setNextPages(page.nextPageTokens);
        setAccountErrors(page.errors);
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
      const removed = removeAndAdvance(target);
      showTrashNotice({ kind: "trashing" });
      try {
        await modifyMailThread(target.account, target.id, "trash");
        if (op === trashOp.current)
          showTrashNotice(
            removed ? { kind: "trashed", ...removed, list } : null,
          );
      } catch (err: unknown) {
        if (removed && listKeyRef.current === list)
          setThreads((current) =>
            restoreRow(current, removed.row, removed.index, sameRow),
          );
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
    showTrashNotice({ kind: "restoring" });
    try {
      await modifyMailThread(notice.row.account, notice.row.id, "untrash");
      if (listKeyRef.current === notice.list)
        setThreads((current) =>
          restoreRow(current, notice.row, notice.index, sameRow),
        );
      setSelected({ account: notice.row.account, id: notice.row.id });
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
            label="Refresh"
            onClick={() => void loadAccounts(true)}
            disabled={loading}
          >
            <RefreshCw
              className={`size-3.5 ${loading ? "animate-spin" : ""}`}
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
      <Shell header={header}>
        <div className="flex flex-1 items-center justify-center text-[12px] text-content/50">
          {error ?? <LoaderCircle className="size-4 animate-spin" />}
        </div>
      </Shell>
    );
  }

  if (!connected || editingSettings) {
    return (
      <Shell header={header}>
        <ConnectionForm
          settings={settings}
          onSaved={(next) => {
            setSettings(next);
            setEditingSettings(false);
            setError(null);
            setSelected(null);
            if (mailConnected(next)) void loadAccounts(true);
          }}
          onCancel={connected ? () => setEditingSettings(false) : undefined}
        />
      </Shell>
    );
  }

  return (
    <Shell header={header}>
      <div className="flex min-h-0 min-w-0 flex-1">
        <div className="flex w-[340px] shrink-0 flex-col border-r border-stroke">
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
                onChange={(event) => setAccount(event.target.value)}
                aria-label="Mail account"
                className="w-full rounded-md border border-stroke bg-transparent px-2 py-1 text-[12px] text-content outline-none focus:border-content/40"
              >
                <option value="">All accounts ({accounts.length})</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {expired.has(a.id)
                      ? `⚠︎ ${accountLabel(a)} (sign in again)`
                      : accountLabel(a)}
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
              setAppliedSearch(search);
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
          </form>
          <div
            ref={listLock}
            className="min-h-0 flex-1 overflow-y-auto p-1.5"
            aria-busy={loading}
          >
            {error ? (
              <p className="px-2 py-3 text-[12px] text-red-400">{error}</p>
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
              <p className="px-2 py-3 text-[12px] text-content/45">
                No mail here.
              </p>
            ) : null}
            {threads.map((thread) => (
              <ThreadRow
                key={rowKey(thread.account, thread.id)}
                thread={thread}
                account={
                  showAccount ? shortAddress(emailOf(thread.account)) : ""
                }
                active={
                  thread.id === selected?.id &&
                  thread.account === selected.account
                }
                onSelect={() =>
                  setSelected({ account: thread.account, id: thread.id })
                }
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
        {selected ? (
          <ThreadDetail
            key={rowKey(selected.account, selected.id)}
            account={selected.account}
            accountEmail={
              (accounts?.length ?? 0) > 1 ? emailOf(selected.account) : ""
            }
            myAddresses={myAddresses}
            threadId={selected.id}
            describeChat={describeChat}
            onLoadChat={onLoadChat}
            onAsk={onAsk}
            onOpenSession={onOpenSession}
            onChanged={(change) => onThreadChanged(selected, change)}
            onArchived={() => removeAndAdvance(selected)}
            onTrash={() => void trash(selected)}
          />
        ) : (
          <div className="flex flex-1 items-center justify-center text-[12px] text-content/40">
            Choose an email
          </div>
        )}
      </div>
    </Shell>
  );
}

function Shell({
  header,
  children,
}: {
  header: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div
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
 * How Mail reaches Gmail: gog on this Mac, set up with three Terminal
 * steps. An Executor connection saved earlier stays usable until gog is
 * ready and can be forgotten here.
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
          <h2 className="text-[15px] font-semibold">Connect Gmail with gog</h2>
          <p className="mt-1 text-[12px] leading-relaxed text-content/55">
            Irgatos reads and answers Gmail through gog, a small Google tool on
            this Mac. Your Google sign-ins stay in the Mac's Keychain and mail
            goes straight between this Mac and Gmail. Every account you sign in
            shows up here. Agents can only read a thread and save a reply
            draft; mail is sent only when you press Send.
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
  myAddresses,
  threadId,
  describeChat,
  onLoadChat,
  onAsk,
  onOpenSession,
  onChanged,
  onArchived,
  onTrash,
}: {
  account: string;
  /** Shown above the thread when there are several accounts. */
  accountEmail: string;
  /** Every connected account's address, so mail the user sent from any of
   *  them reads as theirs. */
  myAddresses: string[];
  threadId: string;
  describeChat: (sessionId: string) => MailChat | undefined;
  onLoadChat: (sessionId: string) => void;
  onAsk: (request: MailAskRequest) => Promise<string>;
  onOpenSession: (sessionId: string) => void;
  onChanged: (change: Partial<MailThreadSummary>) => void;
  onArchived: () => void;
  /** Moves the whole thread to Trash; the list shows Undo. */
  onTrash: () => void;
}) {
  const [thread, setThread] = useState<MailThread | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [chats, setChats] = useState<string[]>([]);
  const [reply, setReply] = useState("");
  const [replyDirty, setReplyDirty] = useState(false);
  const [busy, setBusy] = useState<"save" | "send" | "archive" | "ask" | null>(
    null,
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [askText, setAskText] = useState(DEFAULT_MAIL_ASK);
  const [askError, setAskError] = useState<string | null>(null);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const replyDirtyRef = useRef(replyDirty);
  replyDirtyRef.current = replyDirty;

  const draft = thread?.drafts[thread.drafts.length - 1];

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [next, sessions] = await Promise.all([
        loadMailThread(account, threadId),
        mailThreadSessions(account, threadId),
      ]);
      setThread(next);
      setChats(sessions);
      setError(null);
      if (!replyDirtyRef.current)
        setReply(next.drafts[next.drafts.length - 1]?.body ?? "");
      if (next.unread) {
        modifyMailThread(account, threadId, "read")
          .then(() => onChangedRef.current({ unread: false }))
          .catch(() => undefined);
      }
    } catch (err: unknown) {
      setError(message(err));
    } finally {
      setLoading(false);
    }
  }, [account, threadId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // A draft an agent saved while the user was in the chat shows on return.
  useEffect(() => {
    const onFocus = () => {
      if (!replyDirty) void refresh();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh, replyDirty]);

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

  const saveReply = () =>
    run("save", async () => {
      const saved = await saveMailDraft(account, threadId, reply);
      setThread((current) =>
        current
          ? {
              ...current,
              drafts: [
                ...current.drafts.filter((d) => d.id !== saved.id),
                saved,
              ],
            }
          : current,
      );
      setReplyDirty(false);
      setNotice("Draft saved to Gmail.");
    });

  const sendReply = () =>
    run("send", async () => {
      // Whatever is on screen is what goes out.
      const saved =
        replyDirty || !draft
          ? await saveMailDraft(account, threadId, reply)
          : draft;
      if (!window.confirm(`Send this reply to ${saved.to}?`)) {
        setReplyDirty(false);
        setThread((current) =>
          current
            ? {
                ...current,
                drafts: [
                  ...current.drafts.filter((d) => d.id !== saved.id),
                  saved,
                ],
              }
            : current,
        );
        return;
      }
      await sendMailDraft(account, saved.id);
      setReply("");
      setReplyDirty(false);
      await refresh();
      setNotice(`Sent to ${saved.to}.`);
    });

  const archive = () =>
    run("archive", async () => {
      await modifyMailThread(account, threadId, "archive");
      onArchived();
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

  const ask = async () => {
    if (!thread || busy) return;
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
      });
      setChats((ids) => (ids.includes(id) ? ids : [...ids, id]));
      setAskText("");
    } catch (err: unknown) {
      setAskError(message(err));
    } finally {
      setBusy(null);
    }
  };

  if (!thread) {
    return (
      <div className="flex flex-1 items-center justify-center text-[12px] text-content/50">
        {error ? (
          <span className="text-red-400">{error}</span>
        ) : (
          <LoaderCircle className="size-4 animate-spin" />
        )}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-stroke px-4 py-2">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[14px] font-semibold">
            {thread.subject}
          </h2>
          {accountEmail ? (
            <p className="truncate text-[11px] text-content/45">
              {accountEmail}
            </p>
          ) : null}
        </div>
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
            label="Delete (⌫) · moves to Trash"
            onClick={onTrash}
            disabled={busy !== null}
          >
            <Trash2 className="size-3.5" strokeWidth={1.75} />
          </IconAction>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {thread.messages.map((m) => (
          <MailMessageCard
            key={m.id}
            message={m}
            mine={isFromMe(m.from, thread.me, myAddresses)}
            time={time(m.date)}
          />
        ))}

        <section className="mb-3 rounded-md border border-stroke px-3 py-2">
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
                {current.chat.busy ? (
                  <LoaderCircle className="size-3 animate-spin text-content/50" />
                ) : (
                  <span className="size-1.5 rounded-full bg-content/30" />
                )}
                <span className="text-content/60">
                  {current.chat.busy ? "Working…" : "Done"}
                </span>
                <button
                  type="button"
                  onClick={() => onOpenSession(current.id)}
                  className="ml-auto text-content/50 hover:text-content"
                >
                  Open chat
                </button>
              </div>
              {current.chat.reply ? (
                <div className="mt-1.5 max-h-72 overflow-y-auto break-words text-[13px]">
                  <AgentMarkdown
                    text={current.chat.reply}
                    streaming={current.chat.busy}
                  />
                </div>
              ) : null}
            </div>
          ) : null}
          <textarea
            value={askText}
            onChange={(event) => setAskText(event.target.value)}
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

        <section className="rounded-md border border-stroke px-3 py-2">
          <div className="flex items-center gap-2 text-[12px]">
            <Send className="size-3.5 text-content/50" strokeWidth={1.75} />
            <span className="font-medium">Reply</span>
            <span className="min-w-0 flex-1 truncate text-content/45">
              {draft ? `draft to ${draft.to}` : "goes to the latest sender"}
            </span>
          </div>
          <textarea
            value={reply}
            onChange={(event) => {
              setReply(event.target.value);
              setReplyDirty(true);
            }}
            rows={6}
            placeholder="Write a reply, or ask an agent to draft one."
            aria-label="Reply"
            className="mt-2 w-full resize-y rounded-md border border-stroke bg-transparent px-2 py-1.5 text-[13px] leading-relaxed outline-none focus:border-content/40"
          />
          {error ? (
            <p className="mt-1 text-[12px] text-red-400">{error}</p>
          ) : null}
          {notice ? (
            <p className="mt-1 text-[12px] text-content/60">{notice}</p>
          ) : null}
          <div className="mt-1.5 flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={busy !== null || !reply.trim() || !replyDirty}
              onClick={() => void saveReply()}
              className="rounded-md px-3 py-1.5 text-[12px] text-content/70 hover:bg-content/5 hover:text-content disabled:opacity-40"
            >
              {busy === "save" ? "Saving…" : "Save draft"}
            </button>
            <button
              type="button"
              disabled={busy !== null || !reply.trim()}
              onClick={() => void sendReply()}
              className="flex items-center gap-1.5 rounded-md bg-content px-3 py-1.5 text-[12px] font-medium text-background-base disabled:opacity-40"
            >
              <Send className="size-3.5" strokeWidth={1.75} />
              {busy === "send" ? "Sending…" : "Send"}
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
