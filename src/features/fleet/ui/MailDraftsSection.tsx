import { useCallback, useEffect, useState } from "react";
import { Mail, Send, Trash2, X } from "../../../shared/ui/icons";
import { formatRelativeTime } from "../../inbox/model/githubTasks";
import {
  deleteMailDraft,
  dismissAgentDraft,
  loadPendingAgentDrafts,
  sendMailDraft,
  subscribeAgentDrafts,
  type PendingAgentDraft,
} from "../../mail/model/mail";
import { irgatForSession, irgatLook } from "../../irgats/model/irgat";
import { recordOutsideActions } from "../../irgats/model/outsideActions";

/**
 * The drafts Irgats wrote, waiting for the user's own approval: one calm card
 * each, with a two-step Send. Nothing here is sent without that second click,
 * and a draft the user does not want is hidden or dropped.
 */
type Props = {
  /** The clock Home already ticks, so the times stay current. */
  now: number;
  /** Opens Mail on the draft's thread, or on the Drafts folder. */
  onOpenMail?: (target: { account: string; threadId?: string }) => void;
};

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** The Irgat that wrote the draft, or a plain name when it is gone. */
function authorOf(draft: PendingAgentDraft): string {
  const irgat = irgatForSession(draft.sessionId);
  return irgat ? irgatLook(irgat).name : "Mail agent";
}

export function MailDraftsSection({ now, onOpenMail }: Props) {
  const [drafts, setDrafts] = useState<PendingAgentDraft[]>([]);
  const [confirmSend, setConfirmSend] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setDrafts(await loadPendingAgentDrafts());
  }, []);

  // Read on mount, whenever an Irgat saves or withdraws a draft, and with
  // each tick of Home's clock so the times stay right.
  useEffect(() => {
    void reload();
  }, [reload, now]);

  useEffect(() => subscribeAgentDrafts(() => void reload()), [reload]);

  const approve = async (draft: PendingAgentDraft) => {
    setBusy(draft.draftId);
    setError(null);
    try {
      await sendMailDraft(draft.account, draft.draftId);
      recordOutsideActions([
        {
          at: Date.now(),
          who: authorOf(draft),
          sessionId: draft.sessionId,
          what: `Sent email to ${draft.to}`,
          targets: draft.to ? [draft.to] : [],
        },
      ]);
      setConfirmSend(null);
      setDrafts((current) =>
        current.filter((entry) => entry.draftId !== draft.draftId),
      );
      await reload();
    } catch (err: unknown) {
      setError(message(err));
    } finally {
      setBusy(null);
    }
  };

  const discard = async (draft: PendingAgentDraft) => {
    setBusy(draft.draftId);
    setError(null);
    try {
      await deleteMailDraft(draft.account, draft.draftId);
      setConfirmDiscard(null);
      setDrafts((current) =>
        current.filter((entry) => entry.draftId !== draft.draftId),
      );
      await reload();
    } catch (err: unknown) {
      setError(message(err));
    } finally {
      setBusy(null);
    }
  };

  const hide = async (draft: PendingAgentDraft) => {
    setBusy(draft.draftId);
    setError(null);
    try {
      await dismissAgentDraft(draft.draftId);
      setDrafts((current) =>
        current.filter((entry) => entry.draftId !== draft.draftId),
      );
    } catch (err: unknown) {
      setError(message(err));
    } finally {
      setBusy(null);
    }
  };

  // No drafts, no section: Home stays as quiet as it was.
  if (!drafts.length) return null;

  return (
    <section
      className="flex flex-col gap-2"
      data-fleet-mail-drafts
      aria-label="Mail drafts ready"
    >
      <div className="flex items-center gap-2">
        <Mail className="size-3.5 text-content/45" strokeWidth={1.75} />
        <h2 className="text-[11px] font-medium uppercase tracking-wide text-content/45">
          Mail drafts ready
        </h2>
        <span className="text-[11px] text-content/40">
          {drafts.length} to send
        </span>
      </div>
      {error ? (
        <p role="alert" className="px-2 text-[11.5px] text-red-400">
          {error}
        </p>
      ) : null}
      <ul className="flex flex-col gap-1.5">
        {drafts.map((draft) => {
          const open = expanded === draft.draftId;
          const working = busy === draft.draftId;
          return (
            <li
              key={draft.draftId}
              data-mail-draft={draft.draftId}
              className="flex flex-col gap-1.5 rounded-[10px] border border-content/[0.08] bg-content/[0.025] px-3 py-2"
            >
              <div className="flex items-center gap-2 text-[11px] text-content/45">
                <span className="rounded bg-content/[0.06] px-1.5 py-0.5 font-medium text-content/70">
                  {authorOf(draft)}
                </span>
                <span className="min-w-0 truncate">{draft.account}</span>
                <span className="ml-auto shrink-0 tabular-nums">
                  {formatRelativeTime(
                    new Date(draft.updatedAt).toISOString(),
                    now,
                  )}
                </span>
                <button
                  type="button"
                  aria-label="Hide this draft"
                  title="Hide"
                  onClick={() => void hide(draft)}
                  disabled={working}
                  className="shrink-0 text-content/35 hover:text-content disabled:opacity-40"
                >
                  <X className="size-3" strokeWidth={2} />
                </button>
              </div>
              <div className="flex flex-col gap-0.5 text-[12.5px]">
                <p className="min-w-0 truncate text-content/70">
                  To: <span className="text-content">{draft.to}</span>
                </p>
                {draft.cc.trim() ? (
                  <p className="min-w-0 truncate text-content/70">
                    Cc: <span className="text-content/80">{draft.cc}</span>
                  </p>
                ) : null}
                <p className="min-w-0 truncate font-medium text-content">
                  {draft.subject || "(no subject)"}
                </p>
              </div>
              {draft.note.trim() ? (
                <p className="text-[11.5px] leading-relaxed text-content/55">
                  {draft.note}
                </p>
              ) : null}
              {draft.body.trim() ? (
                <div className="rounded-md bg-content/[0.03] px-2 py-1.5">
                  <p
                    className={`whitespace-pre-wrap break-words text-[12px] leading-relaxed text-content/75 ${
                      open ? "" : "line-clamp-3"
                    }`}
                  >
                    {draft.body}
                  </p>
                  <button
                    type="button"
                    onClick={() =>
                      setExpanded(open ? null : draft.draftId)
                    }
                    className="mt-1 text-[11px] text-content/45 hover:text-content"
                  >
                    {open ? "Show less" : "Show the whole draft"}
                  </button>
                </div>
              ) : null}
              {confirmSend === draft.draftId ? (
                <div
                  role="alertdialog"
                  aria-label="Confirm send"
                  className="flex flex-wrap items-center gap-2 rounded-md bg-amber-500/15 px-2 py-1.5 text-[12px]"
                >
                  <span className="min-w-0 flex-1 text-content">
                    Send to <span className="font-medium">{draft.to}</span>?
                  </span>
                  <button
                    type="button"
                    disabled={working}
                    onClick={() => void approve(draft)}
                    className="rounded-md bg-content px-2.5 py-1 font-medium text-background-base disabled:opacity-40"
                  >
                    {working ? "Sending…" : "Confirm send"}
                  </button>
                  <button
                    type="button"
                    disabled={working}
                    onClick={() => setConfirmSend(null)}
                    className="rounded-md px-2.5 py-1 text-content/70 hover:bg-content/5 hover:text-content"
                  >
                    Cancel
                  </button>
                </div>
              ) : confirmDiscard === draft.draftId ? (
                <div
                  role="alertdialog"
                  aria-label="Confirm discard"
                  className="flex flex-wrap items-center gap-2 rounded-md bg-content/5 px-2 py-1.5 text-[12px]"
                >
                  <span className="min-w-0 flex-1 text-content/80">
                    Delete this draft from Gmail?
                  </span>
                  <button
                    type="button"
                    disabled={working}
                    onClick={() => void discard(draft)}
                    className="rounded-md bg-content px-2.5 py-1 font-medium text-background-base disabled:opacity-40"
                  >
                    {working ? "Discarding…" : "Discard"}
                  </button>
                  <button
                    type="button"
                    disabled={working}
                    onClick={() => setConfirmDiscard(null)}
                    className="rounded-md px-2.5 py-1 text-content/70 hover:bg-content/5 hover:text-content"
                  >
                    Keep it
                  </button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={working}
                    onClick={() => setConfirmSend(draft.draftId)}
                    className="flex items-center gap-1.5 rounded-md bg-content px-3 py-1 text-[12px] font-medium text-background-base disabled:opacity-40"
                  >
                    <Send className="size-3.5" strokeWidth={1.75} />
                    Approve &amp; Send
                  </button>
                  <button
                    type="button"
                    disabled={working}
                    onClick={() =>
                      onOpenMail?.({
                        account: draft.account,
                        threadId: draft.threadId || undefined,
                      })
                    }
                    className="rounded-md px-2.5 py-1 text-[12px] text-content/70 hover:bg-content/5 hover:text-content disabled:opacity-40"
                  >
                    Open in Mail
                  </button>
                  <button
                    type="button"
                    disabled={working}
                    onClick={() => setConfirmDiscard(draft.draftId)}
                    className="flex items-center gap-1 rounded-md px-2 py-1 text-[12px] text-content/45 hover:bg-content/5 hover:text-red-400 disabled:opacity-40"
                  >
                    <Trash2 className="size-3.5" strokeWidth={1.75} />
                    Discard
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
