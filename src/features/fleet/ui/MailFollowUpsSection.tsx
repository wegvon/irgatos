import { useCallback, useEffect, useState } from "react";
import { Check, Clock, Mail } from "../../../shared/ui/icons";
import { formatRelativeTime } from "../../inbox/model/githubTasks";
import {
  loadMailFollowUps,
  markMailFollowUpDone,
  subscribeIncomingMail,
  type MailFollowUp,
} from "../../mail/model/mail";

type Props = {
  /** The clock Home already ticks, so waiting durations stay current. */
  now: number;
  /** Opens Mail directly on the sent thread. */
  onOpenMail?: (target: { account: string; threadId?: string }) => void;
};

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * Sent emails Bloop.email flagged as still waiting for a reply. Stays hidden
 * when empty so Fleet remains calm and noise-free.
 */
export function MailFollowUpsSection({ now, onOpenMail }: Props) {
  const [items, setItems] = useState<MailFollowUp[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setItems(await loadMailFollowUps(10));
  }, []);

  useEffect(() => {
    void reload();
  }, [reload, now]);

  useEffect(() => subscribeIncomingMail(() => void reload()), [reload]);

  const markDone = async (item: MailFollowUp) => {
    setBusy(item.id);
    setError(null);
    try {
      await markMailFollowUpDone(item.id);
      setItems((current) => current.filter((entry) => entry.id !== item.id));
    } catch (err: unknown) {
      setError(message(err));
    } finally {
      setBusy(null);
    }
  };

  if (!items.length) return null;

  return (
    <section
      className="flex flex-col gap-2"
      data-fleet-mail-follow-ups
      aria-label="Emails waiting for reply"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-content/50">
          <Clock className="size-3.5" strokeWidth={1.75} />
          <span>Waiting for reply</span>
          <span className="rounded bg-surface-hover px-1.5 py-0.5 text-[10px] text-content/70">
            {items.length}
          </span>
        </div>
      </div>

      {error ? (
        <p className="rounded-md bg-rose-500/10 px-2.5 py-1.5 text-[12px] text-rose-500">
          {error}
        </p>
      ) : null}

      <ul className="grid gap-1.5 md:grid-cols-2">
        {items.map((item) => {
          const working = busy === item.id;
          return (
            <li
              key={item.id}
              className="flex flex-col justify-between gap-2 rounded-lg border border-stroke bg-surface p-3 text-[12px]"
            >
              <div className="min-w-0">
                <div className="flex items-center justify-between gap-2 text-[11px] text-content/55">
                  <span className="truncate font-medium text-content/80">
                    {item.to || item.account}
                  </span>
                  <span className="shrink-0">
                    {item.waitingSince > 0
                      ? formatRelativeTime(
                          new Date(item.waitingSince).toISOString(),
                          now,
                        )
                      : ""}
                  </span>
                </div>
                <p className="mt-1 truncate font-medium text-content">
                  {item.subject || "(No subject)"}
                </p>
                {item.preview ? (
                  <p className="mt-0.5 line-clamp-2 text-[11px] text-content/60">
                    {item.preview}
                  </p>
                ) : null}
              </div>

              <div className="flex items-center justify-end gap-1.5 pt-1">
                {onOpenMail ? (
                  <button
                    type="button"
                    disabled={working}
                    onClick={() =>
                      onOpenMail({ account: item.account, threadId: item.id })
                    }
                    className="inline-flex items-center gap-1 rounded border border-stroke px-2 py-1 text-[11px] text-content/80 hover:bg-surface-hover disabled:opacity-50"
                  >
                    <Mail className="size-3" strokeWidth={1.75} />
                    Open
                  </button>
                ) : null}
                <button
                  type="button"
                  disabled={working}
                  onClick={() => void markDone(item)}
                  className="inline-flex items-center gap-1 rounded border border-stroke px-2 py-1 text-[11px] text-content/80 hover:bg-surface-hover disabled:opacity-50"
                >
                  <Check className="size-3" strokeWidth={1.75} />
                  Done
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
