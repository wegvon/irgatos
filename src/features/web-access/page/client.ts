import { useCallback, useEffect, useRef, useState } from "react";
import type { WebReadAction, WebWriteAction } from "../../../contracts/actions";
import { readWebApiEnvelope } from "../../../contracts/webAccess";

/**
 * Talks to the running Irgatos on the Mac. Reads are GETs; writes are POSTs
 * with the header the Mac requires, so another site can never post a form
 * into it. The session cookie rides along on both.
 */
export class SignedOut extends Error {}
export class Unreachable extends Error {}

const signedOutListeners = new Set<() => void>();
const refreshListeners = new Set<() => void>();

export function onSignedOut(listener: () => void) {
  signedOutListeners.add(listener);
  return () => void signedOutListeners.delete(listener);
}

/** Every open view reloads now, e.g. right after an action. */
export function refreshAll() {
  for (const listener of refreshListeners) listener();
}

async function call<T>(url: string, init: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      credentials: "same-origin",
      cache: "no-store",
    });
  } catch {
    throw new Unreachable("Can't reach your Mac.");
  }
  const body = readWebApiEnvelope<T>(
    await response.json().catch(() => null),
  );
  const error = body && !body.ok ? body.error : undefined;
  if (response.status === 401) {
    for (const listener of signedOutListeners) listener();
    throw new SignedOut(error ?? "Signed out");
  }
  if (!body?.ok) throw new Error(error ?? `Error ${response.status}`);
  return body.result;
}

export function read<T>(
  action: WebReadAction,
  query: Record<string, string> = {},
): Promise<T> {
  const search = new URLSearchParams(query).toString();
  return call<T>(`/api/${action}${search ? `?${search}` : ""}`, {});
}

/** `refresh: false` skips reloading every view, e.g. for each upload piece. */
export async function write<T = unknown>(
  action: WebWriteAction,
  body: Record<string, unknown>,
  refresh = true,
): Promise<T> {
  try {
    return await quietWrite<T>(action, body);
  } finally {
    if (refresh) refreshAll();
  }
}

/** A write that changes nothing on screen, such as a piece of dictation. */
export function quietWrite<T = unknown>(
  action: WebWriteAction,
  body: Record<string, unknown>,
): Promise<T> {
  return call<T>(`/api/${action}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Irgatos-Web": "1",
    },
    body: JSON.stringify(body),
  });
}

/** What the Mac's change stream (`GET /api/events`) says changed. */
export type LiveChange = { type: "session" | "overview"; sessionId?: string };

/** The part of `EventSource` the page uses, so tests can stand in for it. */
export type LiveSource = {
  readonly readyState: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  close(): void;
};

/** While the stream is up, a pushed view still reloads this often, in case a note is lost. */
export const PUSH_FALLBACK_MS = 15_000;
const RECONNECT_MS = [2_000, 5_000, 15_000, 30_000];
/**
 * A view reloads at most this often on notes: a streaming chat changes many
 * times a second, and the lists with it.
 */
export const PUSH_GAP_MS = { session: 300, overview: 1_000 } as const;
const CLOSED = 2;

/** The views the stream reloads: the lists, and each open chat. */
export const pushedKey = (key: string) =>
  key === "overview" || key.startsWith("session:");

/**
 * The Mac's change stream, open while a pushed view is on screen and the
 * page visible. Each note reloads the views it names; while it is down, the
 * views poll at their own pace and it tries again after a pause.
 */
export class LiveEvents {
  live = false;
  private source: LiveSource | null = null;
  private readonly keys = new Map<string, Set<() => void>>();
  private retry = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private paused = false;
  private readonly gates = new Map<
    string,
    { at: number; timer: ReturnType<typeof setTimeout> | null }
  >();

  constructor(
    private readonly open: () => LiveSource | null,
    private readonly now: () => number = Date.now,
  ) {}

  /** Reloads `reload` on notes for `key`, keeping the stream open meanwhile. */
  watch(key: string, reload: () => void): () => void {
    let set = this.keys.get(key);
    if (!set) this.keys.set(key, (set = new Set()));
    set.add(reload);
    this.connect();
    return () => {
      set.delete(reload);
      if (!set.size) {
        this.keys.delete(key);
        this.ungate(key);
      }
      if (!this.keys.size) this.disconnect();
    };
  }

  /** A hidden page lets go of the stream and catches up when shown. */
  setPaused(paused: boolean) {
    this.paused = paused;
    if (paused) this.disconnect();
    else this.connect();
  }

  dispatch(change: LiveChange) {
    const key =
      change.type === "session" ? `session:${change.sessionId}` : "overview";
    if (!this.keys.has(key)) return;
    let gate = this.gates.get(key);
    if (!gate) this.gates.set(key, (gate = { at: -Infinity, timer: null }));
    if (gate.timer) return;
    const fire = () => {
      gate.timer = null;
      gate.at = this.now();
      for (const reload of [...(this.keys.get(key) ?? [])]) reload();
    };
    const wait = gate.at + PUSH_GAP_MS[change.type] - this.now();
    if (wait <= 0) fire();
    else gate.timer = setTimeout(fire, wait);
  }

  private ungate(key: string) {
    const timer = this.gates.get(key)?.timer;
    if (timer) clearTimeout(timer);
    this.gates.delete(key);
  }

  private connect() {
    if (this.source || this.timer || this.paused || !this.keys.size) return;
    const source = this.open();
    if (!source) return;
    this.source = source;
    source.onopen = () => {
      this.retry = 0;
      this.setLive(true);
    };
    source.onmessage = (event) => {
      try {
        const change = JSON.parse(String(event.data)) as LiveChange;
        if (change?.type === "session" || change?.type === "overview")
          this.dispatch(change);
      } catch {
        // A note the page does not know; the fallback poll covers it.
      }
    };
    source.onerror = () => {
      this.setLive(false);
      // A refused stream (signed out, busy, an older Mac) stays closed.
      if (source.readyState !== CLOSED) return;
      this.drop();
      const wait = RECONNECT_MS[Math.min(this.retry++, RECONNECT_MS.length - 1)];
      this.timer = setTimeout(() => {
        this.timer = null;
        this.connect();
      }, wait);
    };
  }

  private drop() {
    if (!this.source) return;
    this.source.onopen = this.source.onmessage = this.source.onerror = null;
    this.source.close();
    this.source = null;
  }

  private disconnect() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const key of [...this.gates.keys()]) this.ungate(key);
    this.drop();
    this.setLive(false);
  }

  /** Every pushed view reloads, to catch up or to resume its own pace. */
  private setLive(live: boolean) {
    if (live === this.live) return;
    this.live = live;
    for (const set of [...this.keys.values()])
      for (const reload of [...set]) reload();
  }
}

export const liveEvents = new LiveEvents(() =>
  typeof EventSource === "undefined"
    ? null
    : new EventSource("/api/events", { withCredentials: true }),
);
if (typeof document !== "undefined")
  document.addEventListener("visibilitychange", () =>
    liveEvents.setPaused(document.hidden),
  );

export function signIn(token: string) {
  location.href = `/?token=${encodeURIComponent(token.trim())}`;
}

type Poll<T> = {
  data: T | null;
  error: Error | null;
  /** Loaded at least once for the current key. */
  ready: boolean;
  reload: () => void;
  /** Shows a change right away; the next load replaces it with the Mac's state. */
  mutate: (update: (data: T) => T) => void;
};

/**
 * Loads `key` now and again every `every(data)` ms while the page is visible.
 * A hidden tab stops polling and catches up the moment it comes back, so a
 * phone in a pocket costs the Mac nothing. A pushed view (`pushedKey`)
 * reloads on the Mac's change notes instead, polling only every
 * `PUSH_FALLBACK_MS` while the stream is up.
 */
export function usePoll<T>(
  key: string | null,
  load: () => Promise<T>,
  every: (data: T | null) => number,
): Poll<T> {
  const [state, setState] = useState<{
    key: string | null;
    data: T | null;
    error: Error | null;
  }>({ key, data: null, error: null });
  const loadRef = useRef(load);
  const everyRef = useRef(every);
  loadRef.current = load;
  everyRef.current = every;
  const tick = useRef<() => void>(() => {});

  useEffect(() => {
    if (key === null) return;
    let alive = true;
    let timer = 0;
    let inFlight = false;
    let again = false;
    let last: T | null = null;
    const pushed = pushedKey(key);

    const run = async () => {
      window.clearTimeout(timer);
      if (inFlight) {
        again = true;
        return;
      }
      inFlight = true;
      try {
        const data = await loadRef.current();
        last = data;
        if (alive) setState({ key, data, error: null });
      } catch (error) {
        if (alive)
          setState((current) => ({
            key,
            data: current.key === key ? current.data : null,
            error: error instanceof Error ? error : new Error(String(error)),
          }));
        if (error instanceof SignedOut) alive = false;
      } finally {
        inFlight = false;
      }
      if (!alive) return;
      if (again) {
        again = false;
        void run();
      } else if (!document.hidden) {
        const every = everyRef.current(last);
        timer = window.setTimeout(
          run,
          pushed && liveEvents.live ? Math.max(every, PUSH_FALLBACK_MS) : every,
        );
      }
    };
    const onVisible = () => {
      if (!document.hidden) void run();
    };

    tick.current = () => void run();
    setState((current) =>
      current.key === key ? current : { key, data: null, error: null },
    );
    void run();
    refreshListeners.add(tick.current);
    const unwatch = pushed ? liveEvents.watch(key, tick.current) : () => {};
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onVisible);
    return () => {
      alive = false;
      unwatch();
      window.clearTimeout(timer);
      refreshListeners.delete(tick.current);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onVisible);
    };
  }, [key]);

  const reload = useCallback(() => tick.current(), []);
  const mutate = useCallback(
    (update: (data: T) => T) =>
      setState((current) =>
        current.key === key && current.data !== null
          ? { ...current, data: update(current.data) }
          : current,
      ),
    [key],
  );
  const current = state.key === key;
  return {
    data: current ? state.data : null,
    error: current ? state.error : null,
    ready: current && (state.data !== null || state.error !== null),
    reload,
    mutate,
  };
}
