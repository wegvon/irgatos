import { invoke } from "@tauri-apps/api/core";
import { beforeEach, expect, it, vi } from "vitest";
import { newSession, type Block, type Session } from "../../sessions/model/session";
import {
  keepRelayedSecrets,
  relayedSecretChat,
  withdrawRunSecretCards,
} from "./hiddenRunCards";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));

const request = (
  sessionId: string,
  state: "pending" | "saved" | "declined",
  persistent = false,
): Block => ({
  id: `secret-${sessionId}-${state}`,
  role: "system",
  text: "Secret requested: OVH_TOKEN",
  secretRequest: {
    requestId: `r-${state}`,
    sessionId,
    name: "OVH_TOKEN",
    label: "OVH token",
    description: "",
    hosts: ["api.ovh.com"],
    allowIn: [],
    once: false,
    state,
    ...(state === "saved" ? { persistent } : {}),
  },
});

const approval = (sessionId: string): Block => ({
  id: `approval-${sessionId}`,
  role: "system",
  text: "Allow OVH_TOKEN?",
  secretApproval: {
    requestId: "a1",
    sessionId,
    secretId: "s1",
    name: "OVH_TOKEN",
    label: "OVH token",
    kind: "token",
    action: "secrets.http",
    method: "GET",
    target: "api.ovh.com",
    state: "pending",
  },
});

const chat = (id: string, blocks: Block[]): Session => ({
  ...newSession("claude-code", "/w"),
  id,
  blocks,
});

beforeEach(() => vi.mocked(invoke).mockClear());

it("keeps a value saved on a relayed card in the Irgat's chat before the run goes", async () => {
  const sessions = [chat("run-1", []), chat("irgat-chat", [request("run-1", "saved")])];
  expect(relayedSecretChat(sessions, "run-1")).toBe("irgat-chat");
  await keepRelayedSecrets(sessions, "run-1");
  expect(invoke).toHaveBeenCalledWith("secrets_keep_for_chat", {
    runId: "run-1",
    chatId: "irgat-chat",
  });
});

it("leaves alone values saved for the whole Vault, declined cards and other runs", async () => {
  const sessions = [
    chat("irgat-chat", [
      request("run-1", "saved", true),
      request("run-1", "declined"),
      request("run-2", "saved"),
    ]),
  ];
  expect(relayedSecretChat(sessions, "run-1")).toBeUndefined();
  await keepRelayedSecrets(sessions, "run-1");
  expect(invoke).not.toHaveBeenCalled();
});

it("withdraws a stopped run's pending Vault cards only", () => {
  const untouched = chat("other", [request("run-2", "pending")]);
  const sessions = [
    chat("irgat-chat", [request("run-1", "pending"), approval("run-1"), request("run-1", "saved")]),
    untouched,
  ];
  const changed = withdrawRunSecretCards(sessions, "run-1");
  expect(changed.map((session) => session.id)).toEqual(["irgat-chat"]);
  const blocks = changed[0].blocks;
  expect(blocks[0].secretRequest?.state).toBe("declined");
  expect(blocks[1].secretApproval?.state).toBe("deny");
  expect(blocks[2].secretRequest?.state).toBe("saved");
  expect(withdrawRunSecretCards([untouched], "run-1")).toEqual([]);
});
