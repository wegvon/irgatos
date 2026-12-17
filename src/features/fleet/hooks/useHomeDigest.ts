import { useEffect, useState, useSyncExternalStore } from "react";
import {
  listAutoReviewStatuses,
  subscribeAutoReviewStatus,
  type AutoReviewStatus,
} from "../../code-pipeline/model/autoReview";
import {
  loadMailUnreadSummary,
  loadPendingAgentDrafts,
  subscribeAgentDrafts,
  subscribeIncomingMail,
  type MailUnreadSummary,
  type PendingAgentDraft,
} from "../../mail/model/mail";
import { loadNotes, subscribeNotesChanged, type Note } from "../../notes/notes";

/** Home's Mail, Notes and Auto Review reads, all from the app's own stores. */

export type MailDigest = { unread: MailUnreadSummary; drafts: PendingAgentDraft[] };

/** Unread mail per account and the drafts Irgats left, read again on each push. */
export function useMailDigest(): MailDigest {
  const [digest, setDigest] = useState<MailDigest>({ unread: { total: 0, byAccount: {} }, drafts: [] });
  const [bump, setBump] = useState(0);
  useEffect(() => {
    let live = true;
    void Promise.all([loadMailUnreadSummary(false), loadPendingAgentDrafts()]).then(([unread, drafts]) => {
      if (live) setDigest({ unread, drafts });
    });
    return () => {
      live = false;
    };
  }, [bump]);
  useEffect(() => {
    const again = () => setBump((value) => value + 1);
    const stopDrafts = subscribeAgentDrafts(again);
    const stopIncoming = subscribeIncomingMail(again);
    return () => {
      stopDrafts();
      stopIncoming();
    };
  }, []);
  return digest;
}

/** Pinned notes first, then the most recently changed. */
export function topNotes(notes: readonly Note[], max = 5): Note[] {
  return [...notes]
    .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt)
    .slice(0, max);
}

/** The notes list, read again whenever any note changes. */
export function useNotesDigest(): Note[] {
  const [notes, setNotes] = useState<Note[]>([]);
  useEffect(() => {
    let live = true;
    const load = () =>
      void loadNotes()
        .then((list) => {
          if (live) setNotes(Array.isArray(list) ? list : []);
        })
        .catch(() => undefined);
    load();
    const stop = subscribeNotesChanged(load);
    return () => {
      live = false;
      stop();
    };
  }, []);
  return notes;
}

/** Every session's live Auto Review state, by session id. */
export function useAutoReviewStatuses(): Record<string, AutoReviewStatus> {
  return useSyncExternalStore(subscribeStatuses, statusesSnapshot, statusesSnapshot);
}

let snapshot: Record<string, AutoReviewStatus> | undefined;
function subscribeStatuses(onChange: () => void) {
  // Reviews may have moved on while Home was closed and nothing listened.
  snapshot = listAutoReviewStatuses();
  return subscribeAutoReviewStatus(() => {
    snapshot = listAutoReviewStatuses();
    onChange();
  });
}
function statusesSnapshot() {
  return (snapshot ??= listAutoReviewStatuses());
}

export type ReviewBadge = { label: string; tone?: "ok" | "warn" | "bad" | "accent" };

/** Auto Review's state for a session in a few words, or the session's own. */
export function reviewBadge(status: AutoReviewStatus | undefined, busy: boolean): ReviewBadge {
  if (!status) return busy ? { label: "Working", tone: "accent" } : { label: "No review" };
  switch (status.state) {
    case "reviewing":
      return { label: status.queued ? "Review queued" : `Reviewing · round ${status.round}`, tone: "accent" };
    case "patching":
      return { label: `Fixing ${status.findingsCount} ${status.findingsCount === 1 ? "finding" : "findings"}`, tone: "warn" };
    case "approved":
      return { label: status.score == null ? "Review passed" : `Review passed · ${status.score}`, tone: "ok" };
    case "needs_attention":
      return { label: `${status.findingsCount} ${status.findingsCount === 1 ? "finding" : "findings"} to check`, tone: "warn" };
    case "error":
      return { label: "Review failed", tone: "bad" };
  }
}
