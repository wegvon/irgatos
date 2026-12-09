import { listen } from "@tauri-apps/api/event";
import { useEffect, useState } from "react";
import { FEED_CHANGED, loadFeedUnread } from "../model/feed";

/** Startup stays instant: the first count waits for the page to settle. */
const FIRST_MS = 5_000;

/**
 * Unread posts in the Feed, for the calm dot beside Feed in the rail and
 * the sidebar. Counted again whenever the Feed changes; a Feed that cannot
 * be read shows no dot and never an error.
 */
export function useFeedUnread(): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    let live = true;
    const recount = () =>
      void loadFeedUnread()
        .then((n) => live && setCount(n))
        .catch(() => undefined);
    const first = window.setTimeout(recount, FIRST_MS);
    // Outside the app (a preview, a test) there is nothing to listen to.
    const unlisten = listen(FEED_CHANGED, recount).catch(() => undefined);
    return () => {
      live = false;
      window.clearTimeout(first);
      void unlisten.then((stop) => stop?.());
    };
  }, []);
  return count;
}
