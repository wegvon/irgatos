import { invoke } from "@tauri-apps/api/core";
import { useEffect } from "react";
import { clearComputerUseStatusCache } from "../../features/settings/ui/ComputerUseSettings";
import {
  loadDriverAutoUpdate,
  runDriverUpdate,
} from "../../features/settings/model/computerUse";

/** Lets startup settle before the first check. */
export const DRIVER_UPDATE_FIRST_DELAY_MS = 60_000;
/** Irgatos itself checks at most once per 20 hours; this only wakes it. */
export const DRIVER_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;

export async function updateCuaDriverIfEnabled() {
  if (!loadDriverAutoUpdate()) return null;
  try {
    const update = await runDriverUpdate(invoke, false);
    if (update.outcome === "updated") clearComputerUseStatusCache();
    return update;
  } catch {
    // Offline or the driver is missing; Settings → Computer use checks on demand.
    return null;
  }
}

export function useCuaDriverAutoUpdate() {
  useEffect(() => {
    const first = window.setTimeout(
      () => void updateCuaDriverIfEnabled(),
      DRIVER_UPDATE_FIRST_DELAY_MS,
    );
    const every = window.setInterval(
      () => void updateCuaDriverIfEnabled(),
      DRIVER_UPDATE_INTERVAL_MS,
    );
    return () => {
      window.clearTimeout(first);
      window.clearInterval(every);
    };
  }, []);
}
