import { useEffect, useState } from "react";
import { loadMailUnreadSummary, subscribeIncomingMail } from "../model/mail";

/** Often enough to notice new mail, rarely enough to stay invisible. */
const POLL_MS = 3 * 60_000;

/** Startup stays instant: the first count waits for the page to settle. */
const FIRST_MS = 4_000;

/** A docked window focuses a lot; one count a minute is plenty. */
const FOCUS_MS = 60_000;

const listeners = new Set<() => void>();

/**
 * Asks every open badge to count again: Mail was closed, or a thread was
 * read, archived, trashed or sent.
 */
export function refreshMailUnread(): void {
  for (const listener of listeners) listener();
}

/**
 * The unread mail the rail and the sidebar show beside Mail. Counted a few
 * times a minute at most, and only when it can be: a Mail that is closed,
 * offline or not set up shows no badge and never an error.
 */
export function useMailUnread(): number {
  const [total, setTotal] = useState(0);

  useEffect(() => {
    let live = true;
    let counting = false;
    let again = false;
    let lastAt = 0;

    const count = async (fresh: boolean) => {
      if (counting) {
        again ||= fresh;
        return;
      }
      counting = true;
      lastAt = Date.now();
      try {
        const summary = await loadMailUnreadSummary(fresh);
        if (live) setTotal(summary.total);
      } finally {
        counting = false;
        if (live && again) {
          again = false;
          void count(true);
        }
      }
    };

    const first = window.setTimeout(() => void count(false), FIRST_MS);
    const poll = window.setInterval(() => void count(false), POLL_MS);
    const onFocus = () => {
      if (Date.now() - lastAt < FOCUS_MS) return;
      void count(false);
    };
    // Mail closing or a thread changing is worth counting at once.
    const onRefresh = () => void count(true);
    listeners.add(onRefresh);
    const stopIncoming = subscribeIncomingMail(() => void count(true));
    window.addEventListener("focus", onFocus);
    return () => {
      live = false;
      window.clearTimeout(first);
      window.clearInterval(poll);
      window.removeEventListener("focus", onFocus);
      listeners.delete(onRefresh);
      stopIncoming();
    };
  }, []);

  return total;
}
