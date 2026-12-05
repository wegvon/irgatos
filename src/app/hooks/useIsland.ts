import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { IS_MAC } from "../../platform/tauri/platform";
import { buildFleet, type FleetOptions } from "../../features/fleet/model/fleet";
import {
  ISLAND_ACTION,
  islandSnapshot,
  loadIslandEnabled,
  subscribeIslandEnabled,
  type IslandAction,
} from "../../features/island/model/island";
import type { Session } from "../../features/sessions/model/session";
import type { UserQuestionReply } from "../../features/sessions/model/userQuestion";

type Host = {
  open(sessionId: string): void;
  approval(sessionId: string, requestId: number, decision: "allow" | "deny"): void;
  question(sessionId: string, requestId: number, reply: UserQuestionReply): void;
};

/** A turn streams many updates a second; the island needs a few. */
const PUBLISH_EVERY_MS = 400;

/**
 * Keeps the island told about this window's chats, and carries out what the
 * user answers there. The island's own page never boots providers.
 */
export function useIsland(
  sessions: readonly Session[],
  options: Pick<FleetOptions, "unseenFinishedIds" | "interruptedIds" | "deferrals">,
  host: Host,
) {
  const supported = IS_MAC && isTauri();
  const enabled = useSyncExternalStore(subscribeIslandEnabled, loadIslandEnabled);
  const [focused, setFocused] = useState(true);
  const current = useRef({ sessions, options, host, focused });
  current.current = { sessions, options, host, focused };

  useEffect(() => {
    if (!supported) return;
    void invoke("island_set_enabled", { enabled }).catch(console.error);
  }, [enabled, supported]);

  useEffect(() => {
    if (!supported) return;
    const window = getCurrentWebviewWindow();
    let disposed = false;
    const stops: (() => void)[] = [];
    const keep = (stop: () => void) => (disposed ? stop() : stops.push(stop));
    void window.isFocused().then((value) => !disposed && setFocused(value));
    void window.onFocusChanged((event) => setFocused(event.payload)).then(keep);
    void window
      .listen<IslandAction>(ISLAND_ACTION, ({ payload }) => {
        const { host } = current.current;
        if (payload.kind === "open") host.open(payload.sessionId);
        else if (payload.kind === "approval")
          host.approval(payload.sessionId, payload.requestId, payload.decision);
        else if (payload.kind === "question")
          host.question(payload.sessionId, payload.requestId, payload.reply);
      })
      .then(keep);
    return () => {
      disposed = true;
      stops.forEach((stop) => stop());
    };
  }, [supported]);

  const timer = useRef<number | null>(null);
  const sent = useRef("");
  useEffect(() => {
    if (!supported || !enabled) return;
    if (timer.current != null) return;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      const { sessions, options, focused } = current.current;
      const snapshot = islandSnapshot(buildFleet(sessions, options), focused);
      const key = JSON.stringify(snapshot);
      if (key === sent.current) return;
      sent.current = key;
      void invoke("island_publish", { snapshot }).catch(console.error);
    }, PUBLISH_EVERY_MS);
  }, [sessions, options, focused, enabled, supported]);
  useEffect(
    () => () => {
      if (timer.current != null) window.clearTimeout(timer.current);
    },
    [],
  );
}
