import {
  bindAntigravitySession,
  cancelAntigravityTurn,
  forgetAntigravitySession,
  respondAntigravityApproval,
  setAntigravityRuntimeMode,
  respondAntigravityQuestion,
  sendAntigravityTurn,
  settleAntigravityBeforeQuit,
  steerAntigravityTurn,
  stopAntigravitySession,
} from "./antigravity";
import { refreshAntigravityCatalog } from "./antigravityCatalog";
import { registerHarness, type HarnessAdapter } from "../../core/registry";

export const antigravityAdapter: HarnessAdapter = {
  id: "antigravity",
  live: true,
  canSteer: false,
  sendTurn: sendAntigravityTurn,
  steerTurn: steerAntigravityTurn,
  cancelTurn: cancelAntigravityTurn,
  settleBeforeQuit: settleAntigravityBeforeQuit,
  respondApproval: respondAntigravityApproval,
  setRuntimeMode: setAntigravityRuntimeMode,
  respondQuestion: respondAntigravityQuestion,
  stopSession: stopAntigravitySession,
  forgetSession: forgetAntigravitySession,
  bindSession: bindAntigravitySession,
  refreshCatalog: refreshAntigravityCatalog,
};

let registered = false;

export function ensureAntigravityRegistered(): void {
  if (registered) return;
  registerHarness(antigravityAdapter);
  registered = true;
}
