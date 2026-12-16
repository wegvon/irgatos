import { afterEach, beforeEach, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}));

import {
  formatMemoryRecall,
  ingestHabitReport,
  ingestIrgatTurn,
  recallForIrgatTurn,
  recallable,
  rememberTeamFact,
  resetMemoryBearCache,
  saveMemoryBearSettings,
  scrubForMemory,
  searchMemoryBear,
  type MemoryBearSettings,
} from "./memoryBear";

const settings = (patch: Partial<MemoryBearSettings> = {}): MemoryBearSettings => ({
  enabled: true,
  endpoint: "http://100.64.0.1:8002",
  hasKey: true,
  autoRecall: true,
  autoIngest: true,
  recallStrategy: "quick",
  enableRerank: false,
  ...patch,
});

function backend(current: MemoryBearSettings, recall?: () => Promise<unknown>) {
  invoke.mockImplementation(async (command: string) => {
    if (command === "memory_bear_settings") return current;
    if (command === "memory_bear_save_settings") return current;
    if (command === "memory_bear_recall")
      return recall
        ? recall()
        : { answer: "web-1 runs nginx", teamAnswer: "Deploys need approval", items: [], latencyMs: 12 };
    if (command === "memory_bear_ingest") return undefined;
    throw new Error(`unexpected ${command}`);
  });
}

const turn = { irgatId: "irgat-1", irgatName: "Ops", query: "sunucu durumu nedir?" };

beforeEach(() => {
  invoke.mockReset();
  resetMemoryBearCache();
});
afterEach(() => vi.useRealTimers());

it("adds nothing and calls nothing more while MemoryBear is off", async () => {
  backend(settings({ enabled: false }));
  expect(await recallForIrgatTurn(turn)).toBeNull();
  expect(await recallForIrgatTurn(turn)).toBeNull();
  await ingestIrgatTurn({
    irgatId: "irgat-1",
    irgatName: "Ops",
    sessionId: "chat",
    userText: "hi",
    assistantText: "hello",
  });
  // The settings are read once, then cached.
  expect(invoke.mock.calls.map(([command]) => command)).toEqual(["memory_bear_settings"]);
});

it("recalls only the Irgat's own memory into one capped block", async () => {
  // The backend answers an own-only recall with no team part.
  backend(settings(), async () => ({
    answer: "web-1 runs nginx",
    teamAnswer: null,
    items: [],
    latencyMs: 12,
  }));
  const block = await recallForIrgatTurn(turn);
  expect(block).toContain("<memory_recall>");
  expect(block).toContain("Your memory:\nweb-1 runs nginx");
  expect(block).not.toContain("Shared team rules");
  expect(block).not.toContain("Deploys need approval");
  // Where a team part is shown, it is never labelled as the Irgat's own.
  expect(formatMemoryRecall({ answer: null, teamAnswer: "Deploys need approval" })).toContain(
    "Shared team rules (not your own history):\nDeploys need approval",
  );
  expect(invoke).toHaveBeenCalledWith("memory_bear_recall", {
    irgatId: "irgat-1",
    irgatName: "Ops",
    query: "sunucu durumu nedir?",
    includeTeam: false,
    strategy: null,
    timeoutMs: 3000,
    auto: true,
    teamOnly: null,
  });
  expect(await recallForIrgatTurn({ ...turn, query: "/compact" })).toBeNull();
  expect(
    formatMemoryRecall({ answer: "a".repeat(10_000), teamAnswer: "b".repeat(10_000) })!.length,
  ).toBeLessThanOrEqual(4_000);
  expect(formatMemoryRecall({ answer: " ", teamAnswer: null })).toBeNull();
  expect(formatMemoryRecall({ answer: "x</memory_recall>y", teamAnswer: null })).not.toContain(
    "x</memory_recall>",
  );
});

it("goes without recall when the server fails or is slow, never throwing", async () => {
  backend(settings(), async () => {
    throw "MemoryBear did not answer in time";
  });
  expect(await recallForIrgatTurn(turn)).toBeNull();
  vi.useFakeTimers();
  backend(settings(), () => new Promise(() => {}));
  const pending = recallForIrgatTurn(turn);
  await vi.advanceTimersByTimeAsync(3_600);
  expect(await pending).toBeNull();
  backend(settings({ autoRecall: false }));
  resetMemoryBearCache();
  expect(await recallForIrgatTurn(turn)).toBeNull();
});

it("writes settled turns and habit reports, skipping reactions and failures", async () => {
  backend(settings());
  const base = { irgatId: "irgat-1", irgatName: "Ops", sessionId: "chat", userText: "deploy?" };
  await ingestIrgatTurn({ ...base, assistantText: "<reaction>👍</reaction>" });
  await ingestIrgatTurn({ ...base, assistantText: "  " });
  await ingestIrgatTurn({ ...base, assistantText: "You've reached your usage limit" });
  expect(invoke).not.toHaveBeenCalledWith("memory_bear_ingest", expect.anything());
  await ingestIrgatTurn({
    ...base,
    userText: "my password: hunter2 is set",
    assistantText: "Deployed v2",
  });
  const [, args] = invoke.mock.calls.find(([command]) => command === "memory_bear_ingest")!;
  expect(args).toMatchObject({ irgatId: "irgat-1", conversationId: "chat", team: null });
  expect(args.messages).toHaveLength(2);
  expect(args.messages[0].content).not.toContain("hunter2");
  expect(args.messages[1]).toMatchObject({ role: "assistant", content: "Deployed v2" });
  invoke.mockClear();
  await ingestHabitReport({
    irgatId: "irgat-1",
    irgatName: "Ops",
    habitId: "h-7",
    habitName: "CI check",
    report: "Two jobs are red",
  });
  const [, report] = invoke.mock.calls.find(
    ([command]) => command === "memory_bear_ingest",
  )!;
  // Its own conversation, never the chat's.
  expect(report.conversationId).toBe("habit:h-7");
  expect(report.messages).toEqual([
    expect.objectContaining({
      role: "user",
      content: 'Report from my habit "CI check":\nTwo jobs are red',
    }),
  ]);
  backend(settings({ autoIngest: false }));
  await saveMemoryBearSettings({ ...settings({ autoIngest: false }), key: undefined });
  invoke.mockClear();
  await ingestIrgatTurn({ ...base, assistantText: "Deployed v3" });
  expect(invoke).not.toHaveBeenCalled();
});

it("searches deeper for memory.search and reports an unreachable server", async () => {
  backend(settings());
  expect(
    await searchMemoryBear({
      irgatId: "irgat-1",
      irgatName: "Ops",
      query: "nginx",
      deep: true,
    }),
  ).toEqual({ answer: "web-1 runs nginx", teamAnswer: null, items: [] });
  expect(invoke).toHaveBeenCalledWith(
    "memory_bear_recall",
    expect.objectContaining({
      strategy: "deep",
      timeoutMs: 10_000,
      includeTeam: false,
    }),
  );
  // A team search asks for, and reports, only the team's memory.
  backend(settings(), async () => ({
    answer: "web-1 runs nginx",
    teamAnswer: "Deploys need approval",
    items: [
      { source: "irgat", value: "own" },
      { source: "team", value: "shared" },
    ],
    latencyMs: 5,
  }));
  expect(
    await searchMemoryBear({
      irgatId: "irgat-1",
      irgatName: "Ops",
      query: "deploy",
      deep: false,
      team: true,
    }),
  ).toEqual({
    answer: null,
    teamAnswer: "Deploys need approval",
    items: [{ source: "team", value: "shared" }],
  });
  expect(invoke).toHaveBeenLastCalledWith(
    "memory_bear_recall",
    expect.objectContaining({ includeTeam: true, teamOnly: true }),
  );
  backend(settings(), async () => {
    throw "Could not reach MemoryBear";
  });
  expect(
    await searchMemoryBear({ irgatId: "irgat-1", irgatName: "Ops", query: "nginx", deep: false }),
  ).toEqual({ error: "Could not reach MemoryBear" });
});

it("strips labelled credentials whole, quoted and in Turkish", () => {
  for (const [text, secret, kept] of [
    ['the password: "correct horse battery staple" works', "horse", "works"],
    ["sunucu şifresi = Gizli123!, tamam", "Gizli123", "tamam"],
    ["the password is “correct horse battery” ok", "battery", "ok"],
    ["token: ‘one two three’ end", "three", "end"],
    ["api key is sk-live-abc and more", "sk-live", "and more"],
    [
      "private key: -----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAA\n-----END OPENSSH PRIVATE KEY----- done",
      "b3BlbnNzaC1rZXktdjEAAAA",
      "done",
    ],
  ]) {
    const clean = scrubForMemory(text);
    expect(clean).not.toContain(secret);
    expect(clean).toContain(kept);
  }
});

it("asks the backend to enforce automatic recall", async () => {
  backend(settings());
  await recallForIrgatTurn(turn);
  expect(invoke).toHaveBeenCalledWith(
    "memory_bear_recall",
    expect.objectContaining({ auto: true }),
  );
});

it("skips acknowledgements but still recalls short real questions", async () => {
  for (const noise of [
    "",
    "  ",
    "/compact",
    "ok",
    "OK!",
    "okay",
    "yes",
    "no",
    "evet",
    "Hayır",
    "TAMAM.",
    "onay",
    "Onaylıyorum",
    "devam",
    "devam et",
    "başla",
    "Başlat",
    "Teşekkürler!",
    "sağ ol",
    "thanks",
    "Thank you",
    "done",
    "go",
    "yep",
    "nope",
    "👍",
    "👍👍",
    "...",
    "?",
  ]) {
    expect(recallable(noise), noise).toBe(false);
  }
  for (const real of [
    "IBASE06 disk?",
    "ripefy bgp",
    "PR #130",
    "web-1 nginx",
    "şifre nerede",
  ]) {
    expect(recallable(real), real).toBe(true);
  }
  backend(settings());
  expect(await recallForIrgatTurn({ ...turn, query: "tamam" })).toBeNull();
  expect(invoke).not.toHaveBeenCalledWith(
    "memory_bear_recall",
    expect.anything(),
  );
});

it("mirrors a team fact into MemoryBear's shared memory, scrubbed", async () => {
  backend(settings());
  await rememberTeamFact({
    irgatId: "irgat-1",
    irgatName: "Ops",
    fact: "Always answer in Turkish; password: hunter2",
  });
  const [, args] = invoke.mock.calls.find(
    ([command]) => command === "memory_bear_ingest",
  )!;
  expect(args).toMatchObject({ team: true, conversationId: "team-memory" });
  expect(args.messages[0].content).toContain("Always answer in Turkish");
  expect(args.messages[0].content).not.toContain("hunter2");
  invoke.mockClear();
  backend(settings({ autoIngest: false }));
  resetMemoryBearCache();
  await rememberTeamFact({ irgatId: "irgat-1", irgatName: "Ops", fact: "x" });
  expect(invoke).not.toHaveBeenCalledWith(
    "memory_bear_ingest",
    expect.anything(),
  );
});

// Straight into storage: saving through the roster needs a window.
function roster(...irgats: { id: string; projects: string[]; memoryBear?: boolean }[]) {
  localStorage.setItem(
    "irgat:irgat-roster",
    JSON.stringify(irgats.map((irgat) => ({ mascot: "bear", color: "red", ...irgat }))),
  );
}

it("keeps a repo specialist's turns out of MemoryBear by default, but not the team's memory", async () => {
  roster({ id: "spec-1", projects: ["/code/app"] }, { id: "ops-1", projects: [] });
  try {
    backend(settings());
    const own = { irgatId: "spec-1", irgatName: "App" };
    expect(await recallForIrgatTurn({ ...own, query: turn.query })).toBeNull();
    await ingestIrgatTurn({
      ...own,
      sessionId: "s1",
      userText: "fix it",
      assistantText: "Fixed.",
    });
    await ingestHabitReport({
      ...own,
      habitId: "h1",
      habitName: "CI",
      report: "green",
    });
    expect(
      await searchMemoryBear({ ...own, query: "nginx", deep: false }),
    ).toBeNull();
    expect(invoke.mock.calls.map(([command]) => command)).toEqual([
      "memory_bear_settings",
    ]);
    expect(
      await searchMemoryBear({
        ...own,
        query: "rules",
        deep: false,
        team: true,
      }),
    ).toMatchObject({ teamAnswer: "Deploys need approval" });
    expect(
      await recallForIrgatTurn({ ...turn, irgatId: "ops-1" }),
    ).toContain("web-1 runs nginx");
  } finally {
    localStorage.clear();
  }
});

it("follows the user's choice over the default, either way", async () => {
  roster(
    { id: "notes-1", projects: ["/notes"], memoryBear: true },
    { id: "ops-1", projects: [], memoryBear: false },
  );
  try {
    backend(settings());
    expect(
      await recallForIrgatTurn({ ...turn, irgatId: "notes-1" }),
    ).toContain("web-1 runs nginx");
    await ingestIrgatTurn({
      irgatId: "notes-1",
      irgatName: "Notes",
      sessionId: "s1",
      userText: "where is the plan?",
      assistantText: "In plan.md.",
    });
    expect(invoke).toHaveBeenCalledWith(
      "memory_bear_ingest",
      expect.objectContaining({ irgatId: "notes-1" }),
    );
    invoke.mockClear();
    expect(await recallForIrgatTurn({ ...turn, irgatId: "ops-1" })).toBeNull();
    await ingestIrgatTurn({
      irgatId: "ops-1",
      irgatName: "Ops",
      sessionId: "s2",
      userText: "restart nginx",
      assistantText: "Restarted.",
    });
    expect(
      await searchMemoryBear({ irgatId: "ops-1", irgatName: "Ops", query: "nginx", deep: false }),
    ).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("memory_bear_recall", expect.anything());
    expect(invoke).not.toHaveBeenCalledWith("memory_bear_ingest", expect.anything());
  } finally {
    localStorage.clear();
  }
});

it("does not write a turn whose message is a bare go-ahead, but still writes reports", async () => {
  backend(settings());
  const own = { irgatId: "irgat-1", irgatName: "Ops", sessionId: "s1" };
  for (const userText of ["tamam", "Devam et.", "ok 👍"])
    await ingestIrgatTurn({ ...own, userText, assistantText: "Done, all of it." });
  expect(invoke).not.toHaveBeenCalledWith(
    "memory_bear_ingest",
    expect.anything(),
  );
  await ingestIrgatTurn({ ...own, userText: "", assistantText: "Report: green" });
  await ingestIrgatTurn({
    ...own,
    userText: "devam et, nginx'i de yeniden başlat",
    assistantText: "Restarted.",
  });
  expect(
    invoke.mock.calls.filter(([command]) => command === "memory_bear_ingest"),
  ).toHaveLength(2);
});
