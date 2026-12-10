import { useEffect, useRef, useSyncExternalStore } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { IS_MAC } from "../../platform/tauri/platform";
import type { Session } from "../../features/sessions/model/session";
import { findIrgat } from "../../features/irgats/model/irgat";
import {
  loadIrgatMenuBarIcon,
  subscribeIrgatMenuBarIcon,
} from "../../features/settings/model/settings";
import {
  deliverFloatingIrgatRequest,
  floatingIrgatRoster,
  floatingIrgatMenuMascots,
  floatingIrgatSession,
  FLOATING_IRGAT_REQUEST,
  type FloatingIrgatHost,
  type FloatingIrgatRequest,
} from "../../features/irgats/model/floatingIrgat";
import { pressingIrgatSessionId } from "../../features/irgats/model/irgatThreads";

/** The Irgat chat the floating window shows: the one that needs it most. */
function shownSessionId(irgatId: string, sessions: readonly Session[]) {
  const irgat = findIrgat(irgatId);
  return irgat ? pressingIrgatSessionId(irgat, sessions) : undefined;
}

type Host = Omit<FloatingIrgatHost, "create"> & {
  /** Add a Irgat to the roster and return its id. */
  create(): string;
};

/** The floating webview never boots providers or persists the live transcript. */
export function useFloatingIrgat(
  sessions: Session[],
  rosterKey: string,
  enabled: boolean,
  host: Host,
) {
  const current = useRef({ sessions, enabled, host });
  current.current = { sessions, enabled, host };
  const active = useRef(new Set<string>());
  const syncing = useRef(Promise.resolve());
  const refresh = useRef<() => void>(() => {});
  const publish = useRef<() => void>(() => {});

  useEffect(() => {
    if (!IS_MAC || !isTauri()) return;
    let disposed = false;
    let draining = false;
    let again = false;
    let unlisten: (() => void) | undefined;
    const lastSessions = new Map<string, Session>();
    const publishSession = (irgatId: string, fallback?: Session) => {
      const sessionId = shownSessionId(irgatId, current.current.sessions);
      const session =
        current.current.sessions.find((s) => s.id === sessionId) ?? fallback;
      if (!session) return;
      lastSessions.set(irgatId, session);
      void invoke("irgat_chat_publish", {
        irgatId,
        session: floatingIrgatSession(session),
      }).catch(console.error);
    };
    publish.current = () => {
      for (const irgatId of active.current) {
        const irgat = findIrgat(irgatId);
        if (!irgat || !current.current.enabled) {
          active.current.delete(irgatId);
          lastSessions.delete(irgatId);
          continue;
        }
        const sessionId = shownSessionId(irgatId, current.current.sessions);
        const session = current.current.sessions.find(
          (s) => s.id === sessionId,
        );
        if (session && session !== lastSessions.get(irgatId)) {
          publishSession(irgatId);
        }
      }
    };
    const drain = async () => {
      again = true;
      if (draining || disposed) return;
      draining = true;
      try {
        while (again && !disposed) {
          again = false;
          const requests =
            await invoke<FloatingIrgatRequest[]>("irgat_chat_take");
          for (const request of requests) {
            if (disposed) break;
            let error: string | null = null;
            try {
              const session = await deliverFloatingIrgatRequest(
                request,
                { ...current.current.host, open: openShown, create },
                () =>
                  disposed
                    ? Promise.resolve(false)
                    : invoke<boolean>("irgat_chat_accept", { id: request.id }),
              );
              if (session) {
                active.current.add(request.irgatId);
                publishSession(request.irgatId, session);
              }
            } catch (reason) {
              error = reason instanceof Error ? reason.message : String(reason);
            }
            await invoke("irgat_chat_reply", { id: request.id, error });
          }
        }
      } finally {
        draining = false;
      }
    };
    // Actions go to the chat it shows; its main chat when none is loaded.
    const openShown = async (irgatId: string) => {
      const irgat = findIrgat(irgatId);
      const shown = shownSessionId(irgatId, current.current.sessions);
      const loaded =
        shown && shown !== irgat?.sessionId
          ? current.current.sessions.find((s) => s.id === shown)
          : undefined;
      return loaded ?? current.current.host.open(irgatId);
    };
    const roster = () => {
      const irgats = floatingIrgatRoster(
        current.current.enabled,
        current.current.sessions,
      );
      const hosted = irgats.flatMap((irgat) => {
        const session = current.current.sessions.find(
          (s) => s.id === irgat.sessionId,
        );
        return session ? [{ irgatId: irgat.id, busy: !!session.busy }] : [];
      });
      return { irgats, hosted, mascots: floatingIrgatMenuMascots(irgats) };
    };
    // The native side only opens Irgats it has heard of. This runs inside a
    // drain, so it must not wait on the sync queue, which waits on the drain.
    const create = async (from: string) => {
      const to = current.current.host.create();
      await invoke("irgat_chat_sync", roster());
      await invoke("irgat_chat_switch", { from, to });
    };
    const sync = () => {
      const args = roster();
      syncing.current = syncing.current
        .catch(() => undefined)
        .then(async () => {
          if (disposed) return;
          await invoke("irgat_chat_sync", args);
          await drain();
          publish.current();
        })
        .catch(console.error);
    };
    void getCurrentWebviewWindow()
      .listen(FLOATING_IRGAT_REQUEST, () => {
        void drain().catch(console.error);
      })
      .then((stop) => {
        if (disposed) {
          stop();
          return;
        }
        unlisten = stop;
        refresh.current = sync;
        sync();
      })
      .catch(console.error);
    return () => {
      disposed = true;
      refresh.current = () => {};
      publish.current = () => {};
      unlisten?.();
    };
  }, []);

  const roster = floatingIrgatRoster(enabled, sessions);
  const hostedKey = roster
    .map((m) => {
      const session = sessions.find((s) => s.id === m.sessionId);
      return `${m.sessionId}:${!!session?.busy}:${m.status}`;
    })
    .join("|");
  useEffect(() => {
    refresh.current();
  }, [rosterKey, enabled, hostedKey]);

  // The native side remembers this too; syncing here keeps it matching the
  // setting if the two ever drift.
  const menuBarIcon = useSyncExternalStore(
    subscribeIrgatMenuBarIcon,
    loadIrgatMenuBarIcon,
  );
  useEffect(() => {
    if (!IS_MAC || !isTauri()) return;
    void invoke("irgat_menu_bar_set_visible", { visible: menuBarIcon }).catch(
      console.error,
    );
  }, [menuBarIcon]);

  // Follow the same React commits as the main transcript. A polling interval
  // batches streamed lines into visible jumps and delays the send entrance.
  // This also keeps publishing when a hidden owner has no animation frames.
  useEffect(() => {
    publish.current();
  }, [sessions]);
}
