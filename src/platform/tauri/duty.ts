import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** Sent by the native 30 s duty heartbeat (`src-tauri/src/duty.rs`). */
export const DUTY_TICK_EVENT = "irgat:duty-tick";

export type DutyStatus = {
  active: boolean;
  lastTickMs: number;
  appNapDisabled: boolean;
};

/**
 * Calls `onTick` on every native duty tick. WebKit throttles timers in hidden
 * windows; native events still arrive. Outside Tauri (browser previews,
 * tests without a bridge) this quietly does nothing.
 */
export function subscribeDutyTick(onTick: (at: number) => void): () => void {
  let disposed = false;
  let unlisten: (() => void) | undefined;
  Promise.resolve()
    .then(() => listen<number>(DUTY_TICK_EVENT, (event) => onTick(event.payload)))
    .then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    })
    .catch(() => {});
  return () => {
    disposed = true;
    unlisten?.();
  };
}

/** The heartbeat's state, or null where there is no native side. */
export async function loadDutyStatus(): Promise<DutyStatus | null> {
  try {
    return await invoke<DutyStatus>("duty_status");
  } catch {
    return null;
  }
}
