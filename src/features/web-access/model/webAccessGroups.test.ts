// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIrgat, saveIrgatName } from "../../irgats/model/irgat";
import type { GroupRunState } from "../../irgats/model/irgatGroupRunner";
import {
  appendIrgatGroupMessage,
  createIrgatGroup,
  findIrgatGroup,
  listIrgatGroups,
  loadIrgatGroupMessages,
  updateIrgatGroup,
} from "../../irgats/model/irgatGroups";
import { handleWebAccess, webAccessDefaults, type WebAccessDeps } from "./webAccess";
import {
  handleWebGroups,
  isWebGroupsAction,
  type WebGroupsDeps,
  type WebGroupsRunner,
} from "./webAccessGroups";

let stored: Map<string, string>;
beforeEach(() => {
  stored = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
  stored.set("irgat:irgat-roster", "[]");
});
afterEach(() => vi.unstubAllGlobals());

function irgats() {
  const infra = createIrgat();
  saveIrgatName(infra.id, "Infra");
  const local = createIrgat();
  saveIrgatName(local.id, "LocalAI");
  return { infra, local };
}

function fakeRunner(states: Record<string, GroupRunState> = {}) {
  const calls: unknown[][] = [];
  const runner: WebGroupsRunner = {
    state: (groupId) => states[groupId] ?? { queue: [] },
    send: (groupId, text, _attachments, picked) => {
      calls.push(["send", groupId, text, picked]);
      return appendIrgatGroupMessage(groupId, { role: "user", text });
    },
    stop: async (groupId) => void calls.push(["stop", groupId]),
    forget: async (groupId) => void calls.push(["forget", groupId]),
  };
  return { runner, calls };
}

const deps = (runner?: WebGroupsRunner, enabled = true): WebGroupsDeps => ({
  irgatsEnabled: () => enabled,
  ...(runner ? { groupRunner: runner } : {}),
});

describe("group chat web actions", () => {
  it("knows its own actions only", () => {
    expect(isWebGroupsAction("irgatGroups")).toBe(true);
    expect(isWebGroupsAction("irgatGroupDelete")).toBe(true);
    expect(isWebGroupsAction("irgats")).toBe(false);
  });

  it("lists rooms with members, run state and message counts", async () => {
    const { infra, local } = irgats();
    const group = createIrgatGroup([infra.id, local.id], "Ops", 1_000);
    appendIrgatGroupMessage(group.id, { role: "user", text: "hi", at: 2_000 });
    const { runner } = fakeRunner({
      [group.id]: { speaking: { irgatId: infra.id }, queue: [local.id] },
    });
    const listed = (await handleWebGroups(deps(runner), "irgatGroups", {})) as {
      groups: Record<string, unknown>[];
    };
    expect(listed.groups).toEqual([
      {
        id: group.id,
        name: "Ops",
        memberIds: [infra.id, local.id],
        memberNames: ["Infra", "LocalAI"],
        mode: "auto",
        running: true,
        speaking: "Infra",
        queue: ["LocalAI"],
        messageCount: 1,
        createdAt: 1_000,
        updatedAt: 2_000,
      },
    ]);
  });

  it("reads a room's latest messages, 40 unless asked", async () => {
    const { infra, local } = irgats();
    const group = createIrgatGroup([infra.id, local.id]);
    for (let n = 0; n < 45; n++)
      appendIrgatGroupMessage(group.id, { role: "user", text: `m${n}` });
    const read = (await handleWebGroups(deps(), "irgatGroup", { id: group.id })) as {
      running: boolean;
      messages: { text: string }[];
    };
    expect(read.running).toBe(false);
    expect(read.messages).toHaveLength(40);
    expect(read.messages[39].text).toBe("m44");
    const few = (await handleWebGroups(deps(), "irgatGroup", {
      id: group.id,
      limit: "2",
    })) as { messages: { text: string }[] };
    expect(few.messages.map((m) => m.text)).toEqual(["m43", "m44"]);
    await expect(handleWebGroups(deps(), "irgatGroup", { id: "gone" })).rejects.toThrow(
      "no longer exists",
    );
  });

  it("creates a room of known Irgats only", async () => {
    const { infra, local } = irgats();
    const made = (await handleWebGroups(deps(), "irgatGroupCreate", {
      name: "Pair",
      memberIds: [infra.id, local.id],
    })) as { id: string; memberNames: string[] };
    expect(made.memberNames).toEqual(["Infra", "LocalAI"]);
    expect(findIrgatGroup(made.id)?.name).toBe("Pair");
    await expect(
      handleWebGroups(deps(), "irgatGroupCreate", { memberIds: [infra.id, "nope"] }),
    ).rejects.toThrow("No Irgat with id nope");
    await expect(
      handleWebGroups(deps(), "irgatGroupCreate", { memberIds: [infra.id] }),
    ).rejects.toThrow("at least two");
  });

  it("sends through the runner, picking everyone outside auto mode", async () => {
    const { infra, local } = irgats();
    const group = createIrgatGroup([infra.id, local.id]);
    const { runner, calls } = fakeRunner();
    await handleWebGroups(deps(runner), "irgatGroupSend", { id: group.id, text: " go " });
    updateIrgatGroup(group.id, (current) => ({ ...current, mode: "round" }));
    await handleWebGroups(deps(runner), "irgatGroupSend", { id: group.id, text: "again" });
    expect(calls).toEqual([
      ["send", group.id, "go", []],
      ["send", group.id, "again", [infra.id, local.id]],
    ]);
    expect(loadIrgatGroupMessages(group.id)).toHaveLength(2);
    await expect(
      handleWebGroups(deps(runner), "irgatGroupSend", { id: group.id, text: "  " }),
    ).rejects.toThrow('"text" is required');
    await expect(
      handleWebGroups(deps(), "irgatGroupSend", { id: group.id, text: "x" }),
    ).rejects.toThrow("cannot run from here");
  });

  it("stops a room's turn and deletes a room after forgetting it", async () => {
    const { infra, local } = irgats();
    const group = createIrgatGroup([infra.id, local.id]);
    const { runner, calls } = fakeRunner();
    expect(await handleWebGroups(deps(runner), "irgatGroupStop", { id: group.id })).toEqual({
      stopped: true,
    });
    expect(await handleWebGroups(deps(runner), "irgatGroupDelete", { id: group.id })).toEqual({
      deleted: true,
    });
    expect(calls).toEqual([
      ["stop", group.id],
      ["forget", group.id],
    ]);
    expect(listIrgatGroups()).toEqual([]);
  });

  it("refuses everything while Irgats are off", async () => {
    await expect(handleWebGroups(deps(undefined, false), "irgatGroups", {})).rejects.toThrow(
      "turned off",
    );
  });

  it("is reached through handleWebAccess with the app's runner", async () => {
    const { infra, local } = irgats();
    const group = createIrgatGroup([infra.id, local.id]);
    const { runner, calls } = fakeRunner();
    const app = {
      ...webAccessDefaults,
      irgatsEnabled: () => true,
      groupRunner: runner,
    } as unknown as WebAccessDeps;
    await handleWebAccess(app, "irgatGroupSend", { id: group.id, text: "hey" });
    expect(calls).toEqual([["send", group.id, "hey", []]]);
  });
});
