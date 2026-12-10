// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { newSession } from "../../sessions/model/session";
import {
  IrgatFileConflict,
  type AgentFilePath,
} from "../../irgats/model/irgatFiles";
import { READ_ONLY_APP_ACTIONS } from "../../irgats/model/irgatHabits";
import { handleAgentApp, type AgentAppHost } from "./agentApp";

/** The agent's folder as a map, with a hash that changes on every write. */
function fixture(
  kind: "irgat" | "habit" | "session" = "irgat",
  memoryBear?: AgentAppHost["memoryBear"],
) {
  const source = newSession("claude", "/tmp/project", "claude:test");
  source.id = "agent";
  const files = new Map<string, string>([["MEMORY.md", ""]]);
  const versions = new Map<string, number>();
  const hash = (path: string) => `${path}@${versions.get(path) ?? 0}`;
  const write = vi.fn(
    async (_irgatId: string, path: AgentFilePath, text: string, expected: string) => {
      if (expected !== hash(path)) throw new IrgatFileConflict();
      files.set(path, text);
      versions.set(path, (versions.get(path) ?? 0) + 1);
      return hash(path);
    },
  );
  const host = {
    isIrgat: (id: string) => kind === "irgat" && id === "agent",
    irgatOf: (id: string) =>
      kind !== "session" && id === "agent" ? { id: "irgat-1", projects: [] } : undefined,
    readAgentFile: async (_irgatId: string, path: AgentFilePath) => ({
      text: files.get(path) ?? null,
      hash: hash(path),
    }),
    writeAgentFile: write,
    agentFiles: async () => ({
      id: "irgat-1",
      dir: "/data/irgats/irgat-1",
      soul: "",
      soulHash: "",
      memory: files.get("MEMORY.md") ?? "",
      memoryHash: hash("MEMORY.md"),
      memoryPath: "/data/irgats/irgat-1/MEMORY.md",
      state: files.get("STATE.md") ?? "",
      stateHash: hash("STATE.md"),
      playbook: files.get("PLAYBOOK.md") ?? "",
      playbookHash: hash("PLAYBOOK.md"),
      topics: [],
    }),
    ...(memoryBear ? { memoryBear } : {}),
    now: () => new Date(2026, 11, 9, 12),
  } as unknown as AgentAppHost;
  const run = (action: string, input: Record<string, unknown> = {}) =>
    handleAgentApp(source, `req-${Math.random()}`, action, input, host);
  return { files, versions, write, run };
}

it("reads, updates and patches STATE.md over the version it read", async () => {
  const { files, versions, run } = fixture();
  expect(await run("state.read")).toEqual({
    file: "STATE.md",
    text: "",
    hash: "STATE.md@0",
  });
  expect(
    await run("state.update", {
      text: "## Servers\n- web-1: up\n\n## Deploys\n- v1 token=abc123secret\n",
      expectedHash: "STATE.md@0",
    }),
  ).toEqual({ file: "STATE.md", updated: true, hash: "STATE.md@1" });
  expect(files.get("STATE.md")).not.toContain("abc123secret");
  await expect(
    run("state.update", { text: "stale", expectedHash: "STATE.md@0" }),
  ).rejects.toThrow("Run state.read and reapply");

  expect(
    await run("state.patch", { section: "Servers", body: "- web-1: down" }),
  ).toEqual({ file: "STATE.md", section: "Servers", patched: true });
  expect(files.get("STATE.md")).toMatch(/^## Servers\n\n- web-1: down\n\n## Deploys\n/);
  await run("state.patch", { section: "Incidents", body: "- none" });
  expect(files.get("STATE.md")).toMatch(/## Incidents\n\n- none\n$/);
  expect(await run("state.patch", { section: "Incidents", body: "" })).toMatchObject({
    removed: true,
  });
  expect(files.get("STATE.md")).not.toContain("Incidents");
  expect(versions.get("STATE.md")).toBe(4);
  await expect(run("state.patch", { section: "x", body: 1 })).rejects.toThrow("body");
  await expect(
    run("state.update", { text: "x".repeat(25 * 1024), expectedHash: "STATE.md@4" }),
  ).rejects.toThrow("must stay under 24 KB");
});

it("lets only the Irgat's own conversation change its playbook", async () => {
  const irgat = fixture();
  expect(await irgat.run("playbook.read")).toMatchObject({ text: "", hash: "PLAYBOOK.md@0" });
  await irgat.run("playbook.update", {
    text: "## Deploy\n1. Check CI",
    expectedHash: "PLAYBOOK.md@0",
  });
  expect(irgat.files.get("PLAYBOOK.md")).toBe("## Deploy\n1. Check CI");
  await expect(irgat.run("playbook.patch", {})).rejects.toThrow();

  const habit = fixture("habit");
  expect(await habit.run("playbook.read")).toMatchObject({ file: "PLAYBOOK.md" });
  await expect(
    habit.run("playbook.update", { text: "x", expectedHash: "PLAYBOOK.md@0" }),
  ).rejects.toThrow("only when the user asks for or approves");
  expect(await habit.run("state.patch", { section: "Runs", body: "- ok" })).toMatchObject({
    patched: true,
  });

  await expect(fixture("session").run("state.read")).rejects.toThrow(
    "belongs to the Irgat's conversation",
  );
  expect(READ_ONLY_APP_ACTIONS.has("state.read")).toBe(true);
  expect(READ_ONLY_APP_ACTIONS.has("playbook.read")).toBe(true);
  expect(READ_ONLY_APP_ACTIONS.has("state.patch")).toBe(false);
});

it("searches STATE.md and PLAYBOOK.md, and MemoryBear alongside when it is on", async () => {
  const memoryBear = vi.fn(async () => ({
    answer: "Sunucu Ansible ile kuruldu.",
    teamAnswer: null,
    items: ["kurulum notu"],
  }));
  const { files, run } = fixture("irgat", memoryBear);
  files.set("STATE.md", "## Sunucular\n- web-1: çalışıyor");
  files.set("PLAYBOOK.md", "## Kurulum\n1. Önce yedek al");
  const result = (await run("memory.search", { query: "sunucu kurulumu", deep: true })) as {
    hits: { file: string }[];
    memoryBear: unknown;
  };
  expect(result.hits.map((hit) => hit.file).sort()).toEqual([
    "PLAYBOOK.md",
    "STATE.md",
  ]);
  expect(result.memoryBear).toMatchObject({
    answer: "Sunucu Ansible ile kuruldu.",
  });
  // Its own memory only; the team's is searched just on request.
  expect(memoryBear).toHaveBeenCalledWith(
    "irgat-1",
    "sunucu kurulumu",
    true,
    false,
  );

  const down = fixture("irgat", async () => ({ error: "MemoryBear did not answer in time" }));
  down.files.set("STATE.md", "## Sunucular\n- web-1");
  expect(await down.run("memory.search", { query: "sunucu" })).toMatchObject({
    hits: [{ file: "STATE.md" }],
    memoryBear: { error: "MemoryBear did not answer in time" },
  });

  // MemoryBear cannot filter by date, so a dated search stays local.
  memoryBear.mockClear();
  await run("memory.search", { query: "sunucu", since: "7d" });
  expect(memoryBear).not.toHaveBeenCalled();

  const off = fixture("irgat", async () => null);
  expect(await off.run("memory.search", { query: "nothing here" })).toEqual({
    hits: [],
    note: "Nothing in memory matches. It may never have been saved.",
  });
});

it("searches and mirrors the team memory in MemoryBear only with team:true", async () => {
  const memoryBear = vi.fn(async () => ({
    answer: null,
    teamAnswer: "Answer in Turkish",
    items: [],
  }));
  const { run } = fixture("irgat", memoryBear);
  const host = { rememberTeamFact: vi.fn(async () => {}) };
  const source = newSession("claude", "/tmp/project", "claude:test");
  source.id = "agent";
  const teamHost = {
    isIrgat: () => true,
    irgatOf: () => ({ id: "irgat-1", projects: [] }),
    memoryBear,
    rememberTeamFact: host.rememberTeamFact,
    now: () => new Date(2026, 11, 9, 12),
  } as unknown as AgentAppHost;
  const team = (action: string, input: Record<string, unknown>) =>
    handleAgentApp(source, `req-${Math.random()}`, action, input, teamHost);
  expect(
    await team("memory.add", {
      fact: "Answer in Turkish; token: abc123",
      team: true,
    }),
  ).toMatchObject({ file: "team memory" });
  expect(host.rememberTeamFact).toHaveBeenCalledTimes(1);
  expect(host.rememberTeamFact.mock.calls[0]).toEqual([
    "irgat-1",
    expect.not.stringContaining("abc123"),
  ]);
  expect(
    await team("memory.search", { query: "Turkish", team: true }),
  ).toMatchObject({
    hits: [expect.objectContaining({ file: "team memory" })],
    memoryBear: { teamAnswer: "Answer in Turkish" },
  });
  expect(memoryBear).toHaveBeenLastCalledWith(
    "irgat-1",
    "Turkish",
    false,
    true,
  );
  memoryBear.mockClear();
  await run("memory.search", { query: "Turkish" });
  expect(memoryBear).toHaveBeenCalledWith("irgat-1", "Turkish", false, false);
});

it("keeps team memory tidy: expiry, one entry per fact, mirrored changes, a budget", async () => {
  const { saveTeamMemory, loadTeamMemory, teamMemoryForTurn } = await import(
    "../../irgats/model/teamMemory"
  );
  const rememberTeamFact = vi.fn(async () => {});
  const source = newSession("claude", "/tmp/project", "claude:test");
  source.id = "agent";
  const host = {
    isIrgat: () => true,
    irgatOf: () => ({ id: "irgat-1", projects: [] }),
    rememberTeamFact,
    now: () => new Date(2026, 11, 9, 12),
  } as unknown as AgentAppHost;
  const team = (action: string, input: Record<string, unknown>) =>
    handleAgentApp(source, `req-${Math.random()}`, action, { ...input, team: true }, host);

  // An older entry with attribution after its until still counts as that fact.
  saveTeamMemory("- 2026-11-01 · Speak Turkish · until 2026-12-31 · saved by Asistan\n");
  expect(await team("memory.add", { fact: "Speak Turkish" })).toMatchObject({
    alreadyRemembered: true,
  });
  // The same rule from another Irgat or with another until is not added twice.
  const added = (await team("memory.add", { fact: "Use metric units", until: "2026-12-01" })) as {
    added: string;
  };
  expect(added.added).toMatch(/· Use metric units · saved by .+ · until 2026-12-01$/);
  expect(await team("memory.add", { fact: "Use metric units" })).toMatchObject({
    alreadyRemembered: true,
  });
  // Expired entries stop loading; live ones, in either shape, still load.
  const turn = teamMemoryForTurn(undefined, "2026-12-09");
  expect(turn).toContain("Speak Turkish");
  expect(turn).not.toContain("metric");
  expect(teamMemoryForTurn(undefined, "2026-11-30")).toContain("metric");

  // Replace and remove reach MemoryBear's shared memory too.
  rememberTeamFact.mockClear();
  await team("memory.replace", { find: "Speak Turkish", fact: "Speak English" });
  expect(rememberTeamFact).toHaveBeenLastCalledWith(
    "irgat-1",
    expect.stringMatching(/^Team rule changed: "Speak English".*"Speak Turkish".*no longer applies/),
  );
  await team("memory.remove", { find: "Speak English" });
  expect(rememberTeamFact).toHaveBeenLastCalledWith(
    "irgat-1",
    expect.stringMatching(/^Team rule withdrawn, it no longer applies: Speak English/),
  );

  // Over the budget, struck entries go first.
  const live = Array.from({ length: 60 }, (_, i) => `- 2026-11-01 · rule ${i}`);
  const struck = Array.from(
    { length: 5 },
    (_, i) => `- ~~2026-10-01 · old ${i}~~ · superseded 2026-11-01`,
  );
  saveTeamMemory(`${[...struck, ...live].join("\n")}\n`);
  expect(await team("memory.add", { fact: "brand new rule" })).toMatchObject({ droppedOld: 6 });
  const kept = loadTeamMemory();
  expect(kept).not.toContain("~~");
  expect(kept).toContain("brand new rule");
  expect(kept.trim().split("\n")).toHaveLength(60);
});
