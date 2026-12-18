import { useEffect, useRef, useState } from "react";
import { fetchMe } from "./client";

export const POLL_MS = 4000;

export interface LiveSource {
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  addEventListener(type: string, listener: () => void): void;
  close(): void;
}

export type LiveStatus = "connecting" | "live" | "down";

export type SourceFactory = (url: string) => LiveSource;

const browserSource: SourceFactory = (url) => new EventSource(url);

/**
 * Calls `onChange` whenever the server says something changed, and every
 * few seconds while `busy` or while the stream is down. A dropped stream
 * checks the session, so a revoked member lands on the login screen.
 * Returns the stream's state; `down` only after it failed.
 */
export function useLiveUpdates(
  enabled: boolean,
  busy: boolean,
  onChange: () => void,
  createSource: SourceFactory = browserSource,
): LiveStatus {
  const [status, setStatus] = useState<LiveStatus>("connecting");
  const connected = status === "live";
  const latest = useRef(onChange);
  useEffect(() => {
    latest.current = onChange;
  });

  useEffect(() => {
    if (!enabled) return;
    let source: LiveSource | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const open = () => {
      source = createSource("/api/events");
      const changed = () => latest.current();
      source.onopen = () => {
        setStatus("live");
        changed();
      };
      source.onmessage = changed;
      source.addEventListener("change", changed);
      source.onerror = () => {
        setStatus("down");
        source?.close();
        // A 401 here calls the signed-out listeners; anything else retries.
        fetchMe().catch(() => undefined);
        clearTimeout(retry);
        if (!stopped) retry = setTimeout(open, POLL_MS);
      };
    };
    open();
    return () => {
      stopped = true;
      clearTimeout(retry);
      source?.close();
      setStatus("connecting");
    };
  }, [enabled, createSource]);

  useEffect(() => {
    if (!enabled || (connected && !busy)) return;
    const timer = setInterval(() => latest.current(), POLL_MS);
    return () => clearInterval(timer);
  }, [enabled, connected, busy]);

  return status;
}
