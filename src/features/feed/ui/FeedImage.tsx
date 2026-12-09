import { useEffect, useState } from "react";
import { loadFeedMedia } from "../model/feed";

/** Pictures already fetched this session, by their address. */
const loaded = new Map<string, string>();

/**
 * A post's picture. The app fetches it (public https only) and hands it over
 * as a data URL, so the page never loads images from strangers itself.
 */
export function FeedImage({ src }: { src: string }) {
  const [data, setData] = useState<string | null>(loaded.get(src) ?? null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (loaded.has(src)) return;
    let live = true;
    loadFeedMedia(src)
      .then((url) => {
        loaded.set(src, url);
        if (live) setData(url);
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [src]);
  if (failed) return null;
  if (!data)
    return (
      <div className="h-28 w-40 shrink-0 animate-pulse rounded-md border border-stroke bg-content/5" />
    );
  return (
    <img
      src={data}
      alt=""
      className="h-28 max-w-[220px] rounded-md border border-stroke object-cover"
      onError={() => setFailed(true)}
    />
  );
}
