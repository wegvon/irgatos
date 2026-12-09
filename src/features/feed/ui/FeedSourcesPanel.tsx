import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, Plus, RefreshCw, Trash2 } from "../../../shared/ui/icons";
import { formatRelativeTime } from "../../inbox/model/githubTasks";
import {
  addFeedSource,
  addFeedUrl,
  importFeedBookmarks,
  importedLine,
  loadFeedSources,
  refreshFeedSources,
  removeFeedSource,
  toggleFeedSource,
  type FeedSource,
} from "../model/feed";

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const when = (ms: number | null) =>
  ms ? formatRelativeTime(new Date(ms).toISOString()) : "not read yet";

const field =
  "w-full rounded border border-stroke bg-transparent px-2 py-1 text-[12px] outline-none focus:border-content/40";

/**
 * Feeds Irgatos reads itself every half hour, with no agent: RSS and Atom
 * (blogs, YouTube channels, Reddit, Substack) and Hacker News.
 */
export function FeedSourcesPanel({
  changeKey,
  onError,
}: {
  /** Changes when the Feed changed, so fetch times and errors stay current. */
  changeKey: number;
  onError: (error: string) => void;
}) {
  const [sources, setSources] = useState<FeedSource[]>([]);
  const [adding, setAdding] = useState(false);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      setSources(await loadFeedSources());
    } catch (err: unknown) {
      onError(message(err));
    }
  }, [onError]);

  useEffect(() => {
    void reload();
  }, [reload, changeKey]);

  const run = async (work: () => Promise<string | null>) => {
    setBusy(true);
    setNote(null);
    try {
      setNote(await work());
      await reload();
    } catch (err: unknown) {
      setNote(message(err));
    } finally {
      setBusy(false);
    }
  };

  const add = (kind: FeedSource["kind"], address: string) =>
    run(async () => {
      await addFeedSource(kind, address);
      setUrl("");
      setAdding(false);
      return "Added. Its posts arrive in a moment.";
    });

  const hasHn = sources.some((s) => s.kind === "hn");

  return (
    <div className="border-b border-stroke pb-3">
      <div className="flex h-8 items-center justify-between px-3 pt-2 text-[11px] font-medium uppercase tracking-wide text-content/45">
        <span>Sources</span>
        <span className="flex">
          {sources.length ? (
            <SmallIcon
              label="Read all sources now"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const done = await refreshFeedSources();
                  return `${done.added} new posts${done.failed ? `, ${done.failed} sources failed` : ""}.`;
                })
              }
            >
              <RefreshCw className={`size-3 ${busy ? "animate-spin" : ""}`} strokeWidth={1.75} />
            </SmallIcon>
          ) : null}
          <SmallIcon label="Add a source" onClick={() => setAdding((a) => !a)}>
            <Plus className="size-3.5" strokeWidth={1.75} />
          </SmallIcon>
        </span>
      </div>
      <div className="flex flex-col gap-1.5 px-3 text-[12px]">
        {sources.length === 0 && !adding ? (
          <p className="leading-relaxed text-content/45">
            Feeds read for free, with no agent: blogs, YouTube channels,
            Reddit, Hacker News.
          </p>
        ) : null}
        {sources.map((source) => (
          <div key={source.id} className="group flex items-start gap-1.5">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={source.enabled}
              aria-label={`Read ${source.name}`}
              title={source.enabled ? "Reading; untick to pause" : "Paused; tick to read"}
              onChange={(event) =>
                void toggleFeedSource(source.id, event.target.checked)
                  .then(reload)
                  .catch((err: unknown) => onError(message(err)))
              }
            />
            <div className="min-w-0 flex-1">
              <div
                className={`truncate ${source.enabled ? "text-content/80" : "text-content/40"}`}
                title={source.url}
              >
                {source.name}
              </div>
              <div className="flex items-center gap-1 text-[11px] text-content/40">
                {source.lastError ? (
                  <span className="flex min-w-0 items-center gap-1 text-amber-400/90" title={source.lastError}>
                    <AlertCircle className="size-3 shrink-0" strokeWidth={1.75} />
                    <span className="truncate">{source.lastError}</span>
                  </span>
                ) : (
                  when(source.lastFetchedAt)
                )}
              </div>
            </div>
            <span className="opacity-0 group-hover:opacity-100">
              <SmallIcon
                label="Remove source (its posts stay)"
                onClick={() => {
                  if (!window.confirm(`Stop reading “${source.name}”? Its posts stay.`)) return;
                  void removeFeedSource(source.id)
                    .then(reload)
                    .catch((err: unknown) => onError(message(err)));
                }}
              >
                <Trash2 className="size-3" strokeWidth={1.75} />
              </SmallIcon>
            </span>
          </div>
        ))}
        {adding ? (
          <form
            className="flex flex-col gap-1.5 rounded-md border border-stroke p-2"
            onSubmit={(event) => {
              event.preventDefault();
              void add("rss", url);
            }}
          >
            <input
              autoFocus
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="Feed address, e.g. https://blog.example.com/feed"
              aria-label="Feed address"
              className={field}
            />
            <div className="flex flex-wrap justify-end gap-1.5">
              {!hasHn ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void add("hn", "")}
                  className="mr-auto rounded px-2 py-1 text-[12px] text-content/60 hover:text-content disabled:opacity-40"
                >
                  + Hacker News
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => setAdding(false)}
                className="rounded px-2 py-1 text-[12px] text-content/60 hover:text-content"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busy || !url.trim()}
                className="rounded bg-content px-2.5 py-1 text-[12px] text-background-base disabled:opacity-40"
              >
                Add feed
              </button>
            </div>
          </form>
        ) : null}
        {note ? <p className="text-content/55">{note}</p> : null}
      </div>
    </div>
  );
}

/** "+ Add URL" and "Import X Bookmarks", above the list of posts. */
export function FeedAddBar({ onNotice }: { onNotice: (text: string) => void }) {
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [save, setSave] = useState(true);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const run = async (work: () => Promise<string>) => {
    setBusy(true);
    try {
      onNotice(await work());
    } catch (err: unknown) {
      onNotice(message(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-1 text-[12px]">
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          className="rounded-md px-2 py-0.5 text-content/60 hover:bg-content/5 hover:text-content"
        >
          + Add URL
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => fileRef.current?.click()}
          title="A bookmarks.js from your X archive, or a JSON or CSV export"
          className="rounded-md px-2 py-0.5 text-content/60 hover:bg-content/5 hover:text-content disabled:opacity-40"
        >
          Import X Bookmarks
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".js,.json,.csv,application/json,text/csv,text/javascript"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (!file) return;
            void run(async () => {
              if (file.size > 30 * 1024 * 1024) throw new Error("That file is too big to import");
              const result = await importFeedBookmarks(await file.text(), true);
              return `Bookmarks imported: ${importedLine(result)}. They are under Saved.`;
            });
          }}
        />
      </div>
      {open ? (
        <form
          className="flex flex-col gap-1.5 rounded-md border border-stroke p-2"
          onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              const result = await addFeedUrl({ url, title, save });
              setUrl("");
              setTitle("");
              setOpen(false);
              return result.added
                ? `Link added${save ? " and saved" : ""}.`
                : `That link was already in the Feed${save ? "; it is saved now" : ""}.`;
            });
          }}
        >
          <input
            autoFocus
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            placeholder="Paste a link or an X post"
            aria-label="Link"
            className={field}
          />
          <input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="Title or note (optional)"
            aria-label="Title or note"
            maxLength={300}
            className={field}
          />
          <div className="flex items-center justify-end gap-2 text-[12px]">
            <label className="mr-auto flex cursor-pointer items-center gap-1.5 text-content/60">
              <input type="checkbox" checked={save} onChange={(e) => setSave(e.target.checked)} />
              Save it now
            </label>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded px-2 py-1 text-content/60 hover:text-content"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy || !url.trim()}
              className="rounded bg-content px-2.5 py-1 text-background-base disabled:opacity-40"
            >
              {busy ? "Adding…" : "Add"}
            </button>
          </div>
        </form>
      ) : null}
    </div>
  );
}

function SmallIcon({
  label,
  disabled = false,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="flex size-6 items-center justify-center rounded-md text-content/60 hover:bg-content/5 hover:text-content disabled:opacity-50"
    >
      {children}
    </button>
  );
}
