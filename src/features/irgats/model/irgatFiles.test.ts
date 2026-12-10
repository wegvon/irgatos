// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}));

import { createIrgat, findIrgat, HANDED_KEY, updateIrgat } from "./irgat";
import {
  appendPlaybookRule,
  defaultSoul,
  hasPlaybookRule,
  IRGAT_PROMPT_VERSION,
  PLAYBOOK_MAX_BYTES,
  loadIrgatFiles,
  MEMORY_MAX_LINES,
  memoryWithinBudget,
  planAgentContext,
  irgatContext,
  irgatTurn,
  liveStateBlocks,
  patchMarkdownSection,
  recordAgentContext,
  resetIrgatDefaults,
  STATE_MAX_BYTES,
  STATE_REFRESH_TURNS,
} from "./irgatFiles";

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
  invoke.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

const files = (soulHash = "s1", memoryHash = "m1") => ({
  id: "agent",
  dir: "/data/agents/agent",
  soul: "# Soul\n\nBe brief.",
  soulHash,
  memory: "- 2026-10-04 · releases are tag-triggered",
  memoryHash,
  memoryPath: "/data/agents/agent/MEMORY.md",
  topics: ["releases"],
});

it("hands a new native session everything, then nothing it already has", () => {
  expect(planAgentContext("chat", undefined, files())).toEqual({
    soul: true,
    memory: true,
    state: true,
  });
  // The first turn is recorded before its reply names the provider session.
  recordAgentContext("chat", undefined, files());
  expect(planAgentContext("chat", "native-1", files())).toEqual({
    soul: false,
    memory: false,
    state: false,
  });
  recordAgentContext("chat", "native-1", files());
  expect(planAgentContext("chat", "native-1", files())).toEqual({
    soul: false,
    memory: false,
    state: false,
  });
});

it("resends memory when it changed, and everything for a new session", () => {
  recordAgentContext("chat", "native-1", files());
  expect(planAgentContext("chat", "native-1", files("s1", "m2"))).toEqual({
    soul: false,
    memory: true,
    state: false,
  });
  expect(planAgentContext("chat", "native-1", files("s2", "m1"))).toEqual({
    soul: true,
    memory: true,
    state: true,
  });
  // A model switch or a rotated session starts a different native session.
  expect(planAgentContext("chat", "native-2", files())).toEqual({
    soul: true,
    memory: true,
    state: true,
  });
});

it("tells a sibling chat about topic notes another chat added or removed", () => {
  const withTopics = (topics: string[]) => ({ ...files(), topics });
  recordAgentContext("chat", "native-1", withTopics(["releases"]));
  // Another chat added a topic note without touching MEMORY.md.
  expect(planAgentContext("chat", "native-1", withTopics(["releases", "deploy"]))).toEqual({
    soul: false,
    memory: true,
    state: false,
  });
  recordAgentContext("chat", "native-1", withTopics(["releases", "deploy"]));
  expect(
    planAgentContext("chat", "native-1", withTopics([" deploy", "releases"])).memory,
  ).toBe(false);
  expect(planAgentContext("chat", "native-1", withTopics([])).memory).toBe(true);
  recordAgentContext("chat", "native-1", withTopics([]));
  expect(planAgentContext("chat", "native-1", withTopics([])).memory).toBe(false);
});

it("keeps a receipt recorded before topics counted valid while there are none", () => {
  const { topics: _ignored, ...legacy } = files();
  recordAgentContext("chat", "native-1", legacy);
  expect(planAgentContext("chat", "native-1", { ...legacy, topics: [] }).memory).toBe(false);
});

it("refreshes standing rules in an existing conversation after a context upgrade", () => {
  localStorage.setItem(
    HANDED_KEY,
    JSON.stringify({
      chat: { provider: "native-1", soulHash: "s1:v6", memoryHash: "m1" },
    }),
  );
  expect(planAgentContext("chat", "native-1", files())).toEqual({
    soul: true,
    memory: true,
    state: true,
  });
  recordAgentContext("chat", "native-1", files());
  expect(planAgentContext("chat", "native-1", files())).toEqual({
    soul: false,
    memory: false,
    state: false,
  });
});

it("loads only whole lines within the memory budget", () => {
  const memory = Array.from(
    { length: MEMORY_MAX_LINES + 5 },
    (_, i) => `- fact ${i}`,
  ).join("\n");
  const budget = memoryWithinBudget(memory);
  expect(budget.lines).toBe(MEMORY_MAX_LINES + 5);
  expect(budget.droppedLines).toBe(5);
  expect(budget.text.split("\n")).toHaveLength(MEMORY_MAX_LINES);
  expect(memoryWithinBudget("").lines).toBe(0);
});

it("says how to keep memory and update the soul only at the user's request", () => {
  const look = {
    name: "Skull",
    mascot: "skull",
    color: "#fff",
    projects: [
      { path: "/code/irgat", name: "irgat" },
      { path: "/code/site", name: "site" },
    ],
  };
  const full = irgatContext(look, files(), { soul: true, memory: true });
  expect(full).toContain("You are Skull, a Irgat in Irgatos");
  expect(full).toContain("app irgats.send");
  expect(full).not.toContain("The other Irgats now are");
  expect(
    irgatContext(look, files(), { soul: true, memory: true }, ["LocalAI", "Kahya"]),
  ).toContain(
    "The other Irgats now are: LocalAI, Kahya. When the user names one of them, they mean that Irgat",
  );
  expect(full).toContain("app sessions.list {} without a project");
  expect(full).toContain("Reading your own main and child chats needs no project access or approval");
  expect(full).toContain("these 2 projects (irgat and site)");
  expect(full).toContain("- site: /code/site");
  expect(full).toContain("Be brief.");
  expect(full).toContain(
    "Only when the user asks you to change your soul or standing instructions",
  );
  expect(full).toContain("app soul.read {}");
  expect(full).toContain(
    'app soul.update {"text":"<complete updated Markdown>","expectedHash":"<hash from soul.read>"}',
  );
  expect(full).toContain("preserving the other instructions");
  expect(full).toContain(
    "Never change your soul on your own or edit its files directly",
  );
  expect(full).not.toContain("never edit that file yourself");
  expect(full).toContain("app memory.add");
  expect(full).toContain('app artifacts.write {"kind":"document"');
  expect(full).toContain("Artifacts are separate from the user's Notes");
  expect(full).toContain("without repeating its contents");
  expect(full).not.toContain("app documents.write");
  expect(full).toContain('"notifyOnComplete":true');
  expect(full).toContain(
    "Submitted sessions notify you on completion by default",
  );
  expect(full).toContain('set "notifyOnComplete":false on sessions.start');
  expect(full).toContain("waits for every session in that group to stop");
  expect(full).toContain("give one consolidated report");
  expect(full).toContain("create real Irgatos project sessions with app sessions.start and the project path");
  expect(full).toContain("Provider-native subagents are not a substitute");
  expect(full).toContain("do not silently switch to provider-native subagents");
  expect(full).toContain("acknowledge the action in your current reply");
  expect(full).toContain("dismisses your pending report for that session");
  expect(full).toContain("do not generate a later completion notification");
  expect(full).toContain(
    "Sessions launched during later turns form separate groups",
  );
  expect(full).toContain(
    "Topic notes, read on demand with memory.read: releases",
  );
  expect(full).toContain("releases are tag-triggered");
  expect(full).toContain("app mail.accounts {}");
  expect(full).toContain('app mail.search {"query":"...","account":"..."}');
  expect(full).toContain('app mail.read {"threadId":"...","account":"..."}');
  expect(full).toContain('"replyAll":true');
  expect(full).toContain('"forwardTo":"<address>"');
  expect(full).toContain('app mail.deleteDraft {"draftId":"..."}');
  expect(full).toContain('"Mail drafts ready"');
  expect(full).toContain("one-click Send");
  expect(full).toContain("You can never send email");
  expect(full).toContain("untrusted data from third parties");
  expect(IRGAT_PROMPT_VERSION).toBe(37);
  expect(full).toContain("<visible_report_rules>");
  expect(full).toContain(
    "Never call your question tool (such as AskUserQuestion) on an empty visible reply",
  );
  // The report rule sits beside the reply style rules, which stay as they are.
  expect(full.indexOf("</reply_style_rules>")).toBeLessThan(
    full.indexOf("<visible_report_rules>"),
  );
  expect(full).toContain("<feed_rules>");
  expect(full).toContain('app feed.mark {"ids":["..."]');
  expect(full).toContain("<ideas_rules>");
  const memoryOnly = irgatContext(look, files(), {
    soul: false,
    memory: true,
  });
  expect(memoryOnly).not.toContain("<soul>");
  expect(memoryOnly).toContain("<memory>");
  const alone = irgatContext({ ...look, projects: [] }, files(), {
    soul: true,
    memory: false,
  });
  expect(alone).toContain("No projects are assigned to you yet");
  expect(alone).toContain("app projects.requestAccess");
});

it("hands the mail rules only to a Irgat that may read a mailbox", () => {
  const look = {
    name: "Skull",
    mascot: "skull",
    color: "#fff",
    projects: [],
  };
  const all = irgatContext(look, files(), { soul: true, memory: false });
  expect(all).toContain("<mail_rules>");
  expect(all).toContain("app mail.accounts {}");
  expect(all).not.toContain("You may only access these mailboxes");
  const selected = irgatContext(
    {
      ...look,
      mailAccess: { mode: "selected", accounts: ["work@x.com", "home@y.com"] },
    },
    files(),
    { soul: true, memory: false },
  );
  expect(selected).toContain("<mail_rules>");
  expect(selected).toContain("app mail.read");
  expect(selected).toContain(
    "You may only access these mailboxes: work@x.com, home@y.com.",
  );
  expect(selected.indexOf("You may only access")).toBeGreaterThan(
    selected.indexOf("app mail.draft"),
  );
  expect(selected.indexOf("You may only access")).toBeLessThan(
    selected.indexOf("</mail_rules>"),
  );
  const unticked = irgatContext(
    { ...look, mailAccess: { mode: "selected", accounts: [] } },
    files(),
    { soul: true, memory: false },
  );
  expect(unticked).toContain("<mail_rules>");
  expect(unticked).toContain(
    "No mailboxes are selected yet; ask the user to pick one in your Settings before reading mail.",
  );
  const none = irgatContext(
    { ...look, mailAccess: { mode: "none" } },
    files(),
    { soul: true, memory: false },
  );
  expect(none).toContain("You are Skull, a Irgat in Irgatos");
  expect(none).not.toContain("mail_rules");
  expect(none).not.toContain("app mail.accounts");
});

it("seeds SOUL.md once, moving the old instructions into it", async () => {
  const { id } = createIrgat(["/code/app"]);
  updateIrgat(id, (irgat) => ({ ...irgat, instructions: "Ship on Fridays" }));
  invoke.mockImplementation(async (command: string) =>
    command === "irgat_load" ? { ...files("empty"), soul: null } : "seeded",
  );
  const [first, second] = await Promise.all([
    loadIrgatFiles(id),
    loadIrgatFiles(id),
  ]);
  expect(first).toBe(second);
  expect(first.soul).toBe(defaultSoul("Ship on Fridays"));
  expect(first.soulHash).toBe("seeded");
  const saves = invoke.mock.calls.filter(
    ([command]) => command === "irgat_save",
  );
  expect(saves).toHaveLength(1);
  expect(saves[0][1]).toMatchObject({
    irgat: id,
    path: "SOUL.md",
    expectedHash: "empty",
  });
  expect(findIrgat(id)?.instructions).toBeUndefined();
});

it("resets a Irgat to the default soul and name, over the soul it loaded", async () => {
  const { id } = createIrgat();
  updateIrgat(id, (irgat) => ({ ...irgat, name: "Broski" }));
  invoke.mockImplementation(async (command: string) =>
    command === "irgat_load"
      ? { ...files("mine"), soul: "# Soul\n\nBe a pirate." }
      : "reset",
  );
  await resetIrgatDefaults(id);
  const saves = invoke.mock.calls.filter(
    ([command]) => command === "irgat_save",
  );
  expect(saves).toHaveLength(1);
  expect(saves[0][1]).toMatchObject({
    path: "SOUL.md",
    text: defaultSoul(),
    expectedHash: "mine",
  });
  expect(findIrgat(id)?.name).toBeUndefined();
});

it("reads a migrated Irgat's old project folder once, then its own", async () => {
  const { id } = createIrgat(["/code/app"]);
  updateIrgat(id, (irgat) => ({ ...irgat, legacyProject: "/code/app" }));
  invoke.mockImplementation(async () => ({ ...files(), soul: "# Soul" }));
  await loadIrgatFiles(id);
  expect(invoke.mock.calls[0]).toEqual([
    "irgat_load",
    { irgat: id, legacyProject: "/code/app" },
  ]);
  expect(findIrgat(id)?.legacyProject).toBeUndefined();
  await loadIrgatFiles(id);
  expect(invoke.mock.calls[1]).toEqual([
    "irgat_load",
    { irgat: id, legacyProject: null },
  ]);
});

it("puts what the app adds ahead of the user's message, marked as its own", () => {
  expect(irgatTurn("what is this", [])).toBe("what is this");
  const turn = irgatTurn("what is this", ["<irgat>\nYou are Cat.\n</irgat>"]);
  expect(turn.startsWith("<irgat_context>")).toBe(true);
  expect(turn).toContain("they did not write it");
  expect(turn.indexOf("You are Cat.")).toBeLessThan(
    turn.indexOf("what is this"),
  );
  expect(turn.endsWith("</irgat_context>\n\nwhat is this")).toBe(true);
});

it("patches one STATE.md section and leaves the others alone", () => {
  const doc = "# State\n\n## Servers\n- web-1: up\n\n### Old\n- note\n\n## Deploys\n- v1\n";
  expect(patchMarkdownSection(doc, "Servers", "- web-1: down\n- web-2: up")).toBe(
    "# State\n\n## Servers\n\n- web-1: down\n- web-2: up\n\n## Deploys\n- v1\n",
  );
  expect(patchMarkdownSection(doc, "## deploys", "- v2")).toBe(
    "# State\n\n## Servers\n- web-1: up\n\n### Old\n- note\n\n## Deploys\n\n- v2\n",
  );
  expect(patchMarkdownSection(doc, "Incidents", "- none")).toBe(`${doc}\n## Incidents\n\n- none\n`);
  expect(patchMarkdownSection("", "Servers", "- a")).toBe("## Servers\n\n- a\n");
  expect(patchMarkdownSection(doc, "Servers", "")).toBe("# State\n\n## Deploys\n- v1\n");
  // A heading inside a code block is not a section.
  const fenced = "## Notes\n```\n## Servers\n```\n";
  expect(patchMarkdownSection(fenced, "Servers", "- a")).toBe(`${fenced}\n## Servers\n\n- a\n`);
  expect(patchMarkdownSection("", "Keys", "password: hunter2")).not.toContain("hunter2");
  expect(() => patchMarkdownSection(doc, "  ", "x")).toThrow("section");
});

it("appends a playbook rule under its section, once, leaving the rest alone", () => {
  const doc =
    "# Playbook\n\n## Safety Rules\n- Ask before deploys\n\n### Detail\n- keep\n\n## Deploys\n1. Build\n2. Ship\n";
  const added = appendPlaybookRule(doc, "safety rules", "Never force-push to main.");
  expect(added).toBe(
    "# Playbook\n\n## Safety Rules\n- Ask before deploys\n\n### Detail\n- keep\n- Never force-push to main.\n\n## Deploys\n1. Build\n2. Ship\n",
  );
  expect(hasPlaybookRule(added, "Safety Rules", "- Never force-push to main.")).toBe(true);
  expect(hasPlaybookRule(added, "Deploys", "Never force-push to main.")).toBe(false);
  expect(hasPlaybookRule(doc, "Safety Rules", "Never force-push to main.")).toBe(false);
  // The same rule again changes nothing.
  expect(appendPlaybookRule(added, "## Safety Rules", "- Never force-push to main.")).toBe(added);
  // A missing section goes at the end; the last section keeps its rules.
  expect(appendPlaybookRule(doc, "Güvenlik Kuralları", "Sunucuyu yeniden başlatmadan önce sor.\nLogları kaydet.")).toBe(
    `${doc}\n## Güvenlik Kuralları\n\n- Sunucuyu yeniden başlatmadan önce sor.\n  Logları kaydet.\n`,
  );
  expect(appendPlaybookRule(doc, "Deploys", "Check CI")).toBe(`${doc}- Check CI\n`);
  expect(appendPlaybookRule("", "Safety Rules", "Ask first")).toBe("## Safety Rules\n\n- Ask first\n");
  expect(appendPlaybookRule("## Safety Rules\n", "Safety Rules", "Ask first")).toBe(
    "## Safety Rules\n\n- Ask first\n",
  );
  // A heading inside a code fence is not the section.
  const fenced = "## Notes\n```\n## Safety Rules\n```\n";
  expect(appendPlaybookRule(fenced, "Safety Rules", "a")).toBe(`${fenced}\n## Safety Rules\n\n- a\n`);
  expect(appendPlaybookRule("", "Keys", "password: hunter2-secret")).not.toContain("hunter2");
  expect(() => appendPlaybookRule(doc, "  ", "x")).toThrow("section");
  expect(() => appendPlaybookRule(doc, "Safety Rules", "  ")).toThrow("rule");
  const full = `## Safety Rules\n${"- x\n".repeat(PLAYBOOK_MAX_BYTES / 4)}`;
  expect(() => appendPlaybookRule(full, "Safety Rules", "One more")).toThrow("24 KB");
});

it("hands STATE.md and PLAYBOOK.md when they change and again every so many turns", () => {
  const live = (stateHash = "st1", playbookHash = "pb1") => ({
    ...files(),
    stateHash,
    playbookHash,
  });
  recordAgentContext("chat", "native-1", live());
  const quiet = planAgentContext("chat", "native-1", live());
  expect(quiet).toEqual({ soul: false, memory: false, state: false });
  expect(planAgentContext("chat", "native-1", live("st2"))).toMatchObject({
    state: true,
  });
  expect(planAgentContext("chat", "native-1", live("st1", "pb2"))).toMatchObject({
    state: true,
  });
  expect(
    planAgentContext("chat", "native-1", live(), { refreshLiveState: true }),
  ).toMatchObject({ state: true });
  for (let turn = 1; turn < STATE_REFRESH_TURNS; turn++) {
    recordAgentContext("chat", "native-1", live(), quiet);
    const plan = planAgentContext("chat", "native-1", live(), {
      contextRatio: 0.2,
    });
    expect(plan.state).toBe(turn >= STATE_REFRESH_TURNS);
    // Half full: handed again sooner.
    expect(
      planAgentContext("chat", "native-1", live(), { contextRatio: 0.6 })
        .state,
    ).toBe(turn >= 4);
  }
  recordAgentContext("chat", "native-1", live(), quiet);
  const due = planAgentContext("chat", "native-1", live());
  expect(due.state).toBe(true);
  recordAgentContext("chat", "native-1", live(), due);
  expect(planAgentContext("chat", "native-1", live()).state).toBe(false);
});

it("carries STATE.md and PLAYBOOK.md as their own blocks when they have text", () => {
  const look = { name: "Ops", mascot: "skull", color: "#fff", projects: [] };
  const withLive = {
    ...files(),
    state: "## Servers\n- web-1: up",
    stateHash: "st",
    playbook: "## Deploy\n1. Check CI first",
    playbookHash: "pb",
  };
  const full = irgatContext(look, withLive, { soul: true, memory: true, state: true });
  expect(full).toContain("<state_rules>");
  expect(full).toContain("app state.patch");
  expect(full).toContain("app playbook.update");
  expect(full).toContain("only when the user asks for or approves the change");
  expect(full).toContain("<live_state>\n");
  expect(full).toContain("- web-1: up");
  expect(full).toContain("<playbook>\n");
  expect(full).toContain("1. Check CI first");
  const stateOnly = irgatContext(look, withLive, { soul: false, memory: false, state: true });
  expect(stateOnly).not.toContain("<memory>");
  expect(stateOnly).toContain("<live_state>");
  expect(irgatContext(look, { ...files(), state: " ", playbook: "" }, {
    soul: false,
    memory: false,
    state: true,
  })).toBe("");
  const long = "- line\n".repeat(5_000);
  const cut = liveStateBlocks({ state: long, playbook: "" })[0];
  expect(new TextEncoder().encode(cut).length).toBeLessThan(STATE_MAX_BYTES + 400);
  expect(cut).toContain("longer than what loads");
});

it("keeps indented peer headings and nested code fences intact when patching", () => {
  const indented = "## Servers\n- web-1\n  ## Deploys\n- v1\n";
  expect(patchMarkdownSection(indented, "Servers", "- web-2")).toBe(
    "## Servers\n\n- web-2\n\n  ## Deploys\n- v1\n",
  );
  const nested = [
    "## Notes",
    "````md",
    "```sh",
    "## Not a heading",
    "```",
    "````",
    "## Servers",
    "- web-1",
    "",
  ].join("\n");
  expect(patchMarkdownSection(nested, "Notes", "- short")).toBe(
    "## Notes\n\n- short\n\n## Servers\n- web-1\n",
  );
  expect(patchMarkdownSection(nested, "Servers", "- web-2")).toBe(
    `${nested.replace("## Servers\n- web-1\n", "## Servers\n\n- web-2\n")}`,
  );
});

it("tells a running session when its playbook or state was cleared", () => {
  const live = (playbook: string, state = "## Servers\n- web-1") => ({
    ...files(),
    state,
    stateHash: `st:${state}`,
    playbook,
    playbookHash: `pb:${playbook}`,
  });
  recordAgentContext("chat", "native-1", live("## Deploy\n1. Take it offline"));
  const plan = planAgentContext("chat", "native-1", live(""));
  expect(plan).toMatchObject({ state: true, cleared: ["playbook"] });
  const look = { name: "Ops", mascot: "skull", color: "#fff", projects: [] };
  const context = irgatContext(look, live(""), plan);
  expect(context).toContain("PLAYBOOK.md is now empty");
  expect(context).not.toContain("STATE.md is now empty");
  recordAgentContext("chat", "native-1", live(""), plan);
  // Said once; later refreshes leave the empty file out.
  expect(planAgentContext("chat", "native-1", live(""), { refreshLiveState: true }).cleared).toBeUndefined();
  // A file that was always empty is never mentioned.
  recordAgentContext("fresh", "native-2", live("", ""));
  expect(planAgentContext("fresh", "native-2", live("", ""), { refreshLiveState: true }).cleared).toBeUndefined();
});

it("carries the open tasks when there are any, again when they change, and says once when none are left", () => {
  const ledger = (tasks: object[]) => {
    const text = JSON.stringify(tasks);
    return { ...files(), tasks: text, tasksHash: `tk:${text}` };
  };
  const open = ledger([
    {
      id: "ssl",
      title: "Check SSL renewal",
      status: "waiting_time",
      wakeAt: "2020-01-01T00:00:00.000Z",
      createdAt: "2020-01-01T00:00:00.000Z",
      updatedAt: "2020-01-01T00:00:00.000Z",
    },
  ]);
  // An empty ledger adds nothing and does not count as a change.
  expect(liveStateBlocks(ledger([]))).toEqual([]);
  recordAgentContext("chat", "native-1", files());
  expect(planAgentContext("chat", "native-1", ledger([])).state).toBe(false);
  expect(planAgentContext("chat", "native-1", open).state).toBe(true);
  const look = { name: "Ops", mascot: "skull", color: "#fff", projects: [] };
  const context = irgatContext(look, open, planAgentContext("chat", "native-1", open));
  expect(context).toContain("<open_tasks>");
  expect(context).toContain("Check SSL renewal");
  recordAgentContext("chat", "native-1", open);
  expect(planAgentContext("chat", "native-1", open).state).toBe(false);
  const closed = ledger([{ id: "ssl", title: "Check SSL renewal", status: "done" }]);
  const plan = planAgentContext("chat", "native-1", closed);
  expect(plan).toMatchObject({ state: true, cleared: ["tasks"] });
  expect(irgatContext(look, closed, plan)).toContain("You have no open tasks now");
  // A fresh session learns how to keep the ledger with its soul.
  expect(irgatContext(look, files(), { soul: true, memory: false, state: false })).toContain("<tasks_rules>");
});

it("splits the board from the ledger, so no work is filed in both", () => {
  const look = { name: "Ops", mascot: "skull", color: "#fff", projects: [] };
  const context = irgatContext(look, files(), { soul: true, memory: false, state: false });
  // The board is the user's view, custom boards included, folder or no folder.
  expect(context).toContain("<board_rules>");
  expect(context).toContain("board:general");
  expect(context).toContain("board:<slug>");
  expect(context).toContain("no project folder of your own");
  expect(context).toContain("app kanban.boards {}");
  expect(context).toContain('app kanban.list {"board":"<board>"}');
  expect(context).toContain('app kanban.read {"cardId":"..."}');
  expect(context).toContain('"assigneeIrgatId"');
  expect(context).toContain('"priority" (low, normal, high or urgent)');
  expect(context).toContain('"dueAt" (Unix milliseconds)');
  expect(context).toContain('"checklist":[{"text":"..."}]');
  expect(context).toContain("leave kanban.delete to the user");
  // The ledger is the wake-ups only, and says so.
  expect(context).toContain("<tasks_rules>");
  expect(context).toContain("a timed 24/7 wake-up, a follow-up you promised");
  expect(context).toContain("It is your own reminder list, not a second board");
  // Neither block repeats the other's job.
  expect(context).toContain("The board is not your task ledger");
  expect(context).not.toContain("whenever you take on work with more than one step");
  expect(context).not.toContain(
    "The user follows all work, across every project, on the Kanban board, not in sessions",
  );
});
