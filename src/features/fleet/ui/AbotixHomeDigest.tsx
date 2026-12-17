import { useMemo } from "react";
import { projectName } from "../../../shared/lib/paths";
import { Activity, File, Mail, Pin } from "../../../shared/ui/icons";
import { requestOpenSurface } from "../../abotix/model/navigation";
import { isFreeChatCwd } from "../../freechat/model/freeChatPath";
import { irgatForSession, irgatLook } from "../../irgats/model/irgat";
import { connectionName } from "../../mail/model/mail";
import { notePreview } from "../../notes/notes";
import { sessionDisplayTitle, type Session } from "../../sessions/model/session";
import { loadNotesEnabled } from "../../settings/model/settings";
import { when, who } from "../hooks/useHomeData";
import { reviewBadge, topNotes, useAutoReviewStatuses, useMailDigest, useNotesDigest } from "../hooks/useHomeDigest";
import { AbotixTray } from "./AbotixHomeLeft";

function OpenLink({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="abx-btn" onClick={onClick}>
      {label}
    </button>
  );
}

/** Unread mail per account and the drafts Irgats wrote, with Mail one click away. */
export function AbotixMail({ now, onOpenMailDraft }: {
  now: number;
  onOpenMailDraft?: (target: { account: string; threadId?: string }) => void;
}) {
  const { unread, drafts } = useMailDigest();
  const accounts = Object.entries(unread.byAccount).filter(([, count]) => count > 0);
  const sub = [
    `${unread.total} unread`,
    drafts.length ? `${drafts.length} ${drafts.length === 1 ? "draft" : "drafts"} ready` : "",
  ].filter(Boolean).join(" · ");
  return (
    <AbotixTray icon={<Mail className="size-4" />} title="Mail" sub={sub}
      extra={<OpenLink label="Open Mail" onClick={() => requestOpenSurface("mail")} />}>
      <div className="abx-inner" data-abx-mail>
        {accounts.map(([account, count]) => (
          <div key={account} className="abx-row" data-abx-mail-account={account}>
            <span className="abx-dot" data-tone="accent" />
            <span className="min-w-0 flex-1 truncate"><b>{connectionName(account)}</b></span>
            <span className="abx-badge" data-tone="accent">{count} unread</span>
          </div>
        ))}
        {drafts.slice(0, 3).map((draft) => {
          const irgat = irgatForSession(draft.sessionId);
          return (
            <button
              key={draft.draftId}
              type="button"
              className="abx-row"
              data-abx-mail-draft={draft.draftId}
              onClick={() =>
                onOpenMailDraft
                  ? onOpenMailDraft({ account: draft.account, ...(draft.threadId ? { threadId: draft.threadId } : {}) })
                  : requestOpenSurface("mail")
              }
            >
              <span className="abx-dot" data-tone="warn" />
              <span className="min-w-0 flex-1">
                <b className="block truncate">{draft.subject || "(no subject)"}</b>
                <small className="abx-sub block truncate text-[12px]">
                  {[draft.to && `To ${draft.to}`, irgat ? irgatLook(irgat).name : null].filter(Boolean).join(" · ")}
                </small>
              </span>
              <span className="abx-badge" data-tone="warn">Draft</span>
              <span className="abx-sub abx-mono shrink-0 text-[11.5px]">{when(draft.updatedAt, now)}</span>
            </button>
          );
        })}
        {accounts.length || drafts.length ? null : <p className="abx-empty">No unread mail and no drafts waiting.</p>}
      </div>
    </AbotixTray>
  );
}

/** Pinned notes, then the latest ones, opening Notes on a click. */
export function AbotixNotes({ now }: { now: number }) {
  const notes = useNotesDigest();
  const shown = useMemo(() => topNotes(notes), [notes]);
  if (!loadNotesEnabled()) return null;
  const open = () => requestOpenSurface("notes");
  return (
    <AbotixTray icon={<File className="size-4" />} title="Notes" sub={notes.length ? `${notes.length} in all` : undefined}
      extra={<OpenLink label="Open Notes" onClick={open} />}>
      <div className="abx-inner" data-abx-notes>
        {shown.map((note) => {
          const preview = notePreview(note.body, note.title);
          return (
            <button key={note.id} type="button" className="abx-row" data-abx-note={note.id} onClick={open}>
              {note.pinned ? <Pin className="size-3.5 shrink-0 text-[var(--abx-accent)]" /> : <span className="abx-dot" />}
              <span className="min-w-0 flex-1">
                <b className="block truncate">{note.title || "Untitled"}</b>
                {preview ? <small className="abx-sub block truncate text-[12px]">{preview}</small> : null}
              </span>
              <span className="abx-sub abx-mono shrink-0 text-[11.5px]">{when(note.updatedAt, now)}</span>
            </button>
          );
        })}
        {shown.length ? null : <p className="abx-empty">No notes yet.</p>}
      </div>
    </AbotixTray>
  );
}

/** The newest moment anything happened in a session; 0 when nothing is timed. */
export function lastActivity(session: Session): number {
  let latest = 0;
  for (const block of session.blocks) if (block.startedAt != null && block.startedAt > latest) latest = block.startedAt;
  return latest;
}

/** Latest activity first, a running session counting as now; untimed ones last. */
export function recentSessions(sessions: readonly Session[], now: number, max = 6) {
  return sessions
    .map((session) => ({ session, at: lastActivity(session) }))
    .sort((a, b) => (b.session.busy ? now : b.at) - (a.session.busy ? now : a.at))
    .slice(0, max);
}

/** The latest sessions with their Auto Review state; a click opens one. */
export function AbotixRecentSessions({ sessions, now, onOpenSession }: {
  sessions: readonly Session[];
  now: number;
  onOpenSession: (sessionId: string) => void;
}) {
  const reviews = useAutoReviewStatuses();
  const recent = useMemo(() => recentSessions(sessions, now), [sessions, now]);
  return (
    <AbotixTray icon={<Activity className="size-4" />} title="Recent sessions" sub="with Auto Review">
      <div className="abx-inner" data-abx-recent>
        {recent.map(({ session, at }) => {
          const title = sessionDisplayTitle(session.title, session.harness);
          const by = who(session);
          const badge = reviewBadge(reviews[session.id], !!session.busy);
          return (
            <button key={session.id} type="button" className="abx-row" data-abx-recent-session={session.id} onClick={() => onOpenSession(session.id)}>
              <span className="abx-dot" data-tone={badge.tone} />
              <span className="min-w-0 flex-1">
                <b className="block truncate">{title}</b>
                <small className="abx-sub block truncate text-[12px]">
                  {[isFreeChatCwd(session.cwd) ? "Chat" : projectName(session.cwd), by === title ? null : by].filter(Boolean).join(" · ")}
                </small>
              </span>
              <span className="abx-badge" data-tone={badge.tone} data-abx-review>{badge.label}</span>
              <span className="abx-sub abx-mono shrink-0 text-[11.5px]">{at ? when(at, now) : ""}</span>
            </button>
          );
        })}
        {recent.length ? null : <p className="abx-empty">No sessions yet.</p>}
      </div>
    </AbotixTray>
  );
}
