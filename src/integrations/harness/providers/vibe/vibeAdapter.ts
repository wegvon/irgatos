import {
  bindVibeSession,
  cancelVibeTurn,
  forgetVibeSession,
  respondVibeApproval,
  setVibeRuntimeMode,
  sendVibeTurn,
  steerVibeTurn,
  stopVibeSession,
} from "./vibe";
import { refreshVibeCatalog } from "./vibeCatalog";
import { registerHarness, type HarnessAdapter } from "../../core/registry";

export const vibeAdapter: HarnessAdapter = {
  id: "vibe",
  live: true,
  sendTurn: sendVibeTurn,
  steerTurn: steerVibeTurn,
  cancelTurn: cancelVibeTurn,
  respondApproval: respondVibeApproval,
  setRuntimeMode: setVibeRuntimeMode,
  stopSession: stopVibeSession,
  forgetSession: forgetVibeSession,
  bindSession: bindVibeSession,
  refreshCatalog: refreshVibeCatalog,
};

let registered = false;

export function ensureVibeRegistered(): void {
  if (registered) return;
  registerHarness(vibeAdapter);
  registered = true;
}
