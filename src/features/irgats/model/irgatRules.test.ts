// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Block, Session } from "../../sessions/model/session";
import { newSession } from "../../sessions/model/session";
import { createIrgat, findIrgat, saveIrgatSessionId } from "./irgat";
import { markGroupSeat, unmarkGroupSeat } from "./irgatGroupSeats";
import {
  clearCachedIrgatWorkspaceDirsForTest,
  rememberHomeDir,
  rememberIrgatWorkspaceDir,
} from "./irgatScope";
import {
  irgatPathScopeFor,
  irgatRulesFor,
  normalizePreapproved,
  parseIrgatRules,
  ruleDecision,
  ruledApprovals,
  saveIrgatRules,
} from "./irgatRules";

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

const step = (kind: string, title: string, path?: string): Block => ({
  id: `${kind}:${title}`,
  role: "tool",
  text: title,
  tool: { title, kind, ...(path ? { preview: { kind: "write", path } } : {}) },
  approval: { requestId: 1 },
});

it("keeps only known levels, with ask as the default left out", () => {
  expect(
    parseIrgatRules({
      execute: "allow",
      edit: "ask",
      read: "whatever",
      preapproved: [" NPM test ", "npm test", "", 3],
    }),
  ).toEqual({ execute: "allow", preapproved: ["npm test"] });
  expect(parseIrgatRules({ edit: "ask" })).toBeUndefined();
  expect(normalizePreapproved(["a", "A", " b "])).toEqual(["a", "b"]);
});

it("answers each kind of step by its rule", () => {
  const rules = parseIrgatRules({
    execute: "preapproved",
    edit: "handoff",
    read: "allow",
    preapproved: ["npm test", "git status"],
  });
  expect(ruleDecision(rules, step("execute", "npm test -- --run"))).toBe("allow");
  expect(ruleDecision(rules, step("execute", "git status"))).toBe("allow");
  expect(ruleDecision(rules, step("execute", "npm testx"))).toBe("ask");
  expect(ruleDecision(rules, step("execute", "git push"))).toBe("ask");
  expect(ruleDecision(rules, step("edit", "Edit app.ts"))).toBe("handoff");
  expect(ruleDecision(rules, step("search", "Search TODO"))).toBe("allow");
  expect(ruleDecision(rules, step("fetch", "Fetch example.com"))).toBe("ask");
  expect(ruleDecision(undefined, step("execute", "rm -rf /"))).toBe("ask");
});

it("lets a listed path through for file changes", () => {
  const rules = parseIrgatRules({ edit: "preapproved", preapproved: ["docs/"] });
  expect(
    ruleDecision(rules, step("edit", "Edit guide.md", "/code/app/docs/guide.md")),
  ).toBe("allow");
  expect(
    ruleDecision(rules, step("edit", "Edit app.ts", "/code/app/src/app.ts")),
  ).toBe("ask");
});

it("covers an Irgat's chats and what it started, never the app's own asks", () => {
  const irgat = createIrgat();
  saveIrgatSessionId(irgat.id, "irgat-chat");
  saveIrgatRules(irgat.id, { execute: "allow" });
  expect(findIrgat(irgat.id)?.rules).toEqual({ execute: "allow" });

  const chat: Session = {
    ...newSession("claude", "/code/app"),
    id: "irgat-chat",
    blocks: [
      step("execute", "npm test"),
      { ...step("execute", "relayed"), irgatHabit: { id: "h", name: "x", at: 1 } } as Block,
    ],
  };
  expect(ruledApprovals(chat, irgatRulesFor(chat)).map(({ block }) => block.text)).toEqual([
    "npm test",
  ]);
  const started = { id: `app-irgat-chat-req1` };
  expect(irgatRulesFor(started)).toEqual({ execute: "allow" });
  expect(irgatRulesFor({ id: "someone-else" })).toBeUndefined();

  saveIrgatRules(irgat.id, {});
  expect(findIrgat(irgat.id)).not.toHaveProperty("rules");
});

it("never lets a listed command or path cover more than it names", () => {
  const listed = { execute: "preapproved", edit: "preapproved", preapproved: ["npm test", "docs/"] } as const;
  const rules = parseIrgatRules(listed);
  expect(ruleDecision(rules, step("execute", "npm test -- --run"))).toBe("allow");
  expect(ruleDecision(rules, step("execute", "npm test && rm -rf data"))).toBe("ask");
  expect(ruleDecision(rules, step("execute", "npm test; rm -rf data"))).toBe("ask");
  expect(ruleDecision(rules, step("execute", "npm test $(rm -rf data)"))).toBe("ask");
  // OpenCode names its shell steps "shell".
  expect(ruleDecision(rules, step("shell", "npm test | sh"))).toBe("ask");
  expect(ruleDecision(rules, step("shell", "npm test"))).toBe("allow");
  // Codex shows a label; the command behind it decides.
  const labelled: Block = {
    ...step("execute", "Read src/App.tsx"),
    tool: { title: "Read src/App.tsx", kind: "execute", preview: { kind: "shell", title: "npm test" } },
  };
  expect(ruleDecision(rules, labelled)).toBe("allow");
  const several: Block = {
    ...step("edit", "Edit files", "docs/guide.md"),
    tool: {
      title: "Edit files",
      kind: "edit",
      preview: { kind: "write", path: "docs/guide.md" },
      paths: ["docs/guide.md", "src/secret.ts"],
    },
  };
  expect(ruleDecision(rules, several)).toBe("ask");
});

it("files web searches under everything else, not reading", () => {
  const rules = parseIrgatRules({ read: "allow", other: "ask" });
  expect(ruleDecision(rules, step("search", "Grep TODO"))).toBe("allow");
  expect(ruleDecision(rules, step("search", "WebSearch: irgatos"))).toBe("ask");
});

it("never answers a command that sends a message, whatever the rule", () => {
  const rules = parseIrgatRules({ execute: "allow", preapproved: ["gog"] });
  expect(ruleDecision(rules, step("execute", "sleep 5"))).toBe("allow");
  expect(
    ruleDecision(rules, step("execute", "gog gmail send --to a@example.com --subject x")),
  ).toBe("ask");
  expect(ruleDecision(rules, step("execute", "himalaya message send < m.eml"))).toBe("ask");
  expect(
    ruleDecision(
      parseIrgatRules({ execute: "preapproved", preapproved: ["gog"] }),
      step("execute", "gog gmail send --to a@example.com"),
    ),
  ).toBe("ask");
});

it("applies an Irgat's rules in the seats it speaks from in a group room", () => {
  const irgat = createIrgat();
  saveIrgatRules(irgat.id, { execute: "allow" });
  markGroupSeat("seat-9", { groupId: "g", irgatId: irgat.id });
  expect(irgatRulesFor({ id: "seat-9" })).toEqual({ execute: "allow" });
  unmarkGroupSeat("seat-9");
  expect(irgatRulesFor({ id: "seat-9" })).toBeUndefined();
});

it("a specialist's path scope includes its own workspace once known", () => {
  clearCachedIrgatWorkspaceDirsForTest();
  const { id } = createIrgat(["/code/app"]);
  saveIrgatSessionId(id, "spec-chat");
  const dir = `/data/irgats/${id}/workspace`;
  expect(irgatPathScopeFor({ id: "spec-chat" }, undefined)).toEqual({
    assignedProjects: ["/code/app"],
    isChief: false,
  });
  rememberIrgatWorkspaceDir(id, dir);
  expect(irgatPathScopeFor({ id: "spec-chat" }, undefined)?.ownWorkspace).toBe(dir);
  expect(irgatPathScopeFor({ id: "app-spec-chat-r1" }, undefined)?.ownWorkspace).toBe(dir);
  clearCachedIrgatWorkspaceDirsForTest();
});

it("reads a listed command the same way however the agent wrote it", () => {
  const rules = { execute: "preapproved" as const, preapproved: ["ovhctl", "ssh"] };
  for (const command of [
    "Bash: ovhctl ip list",
    "ovhctl ip list 2>&1",
    "ovhctl ip list 2>/dev/null",
    "ovhctl note add 'nightly; check | done'",
  ])
    expect(ruleDecision(rules, step("execute", command)), command).toBe("allow");
  for (const command of ["ovhctl ip list; rm -rf x", "ovhctl ip list 2>&1 | sh", "ovhctlx list"])
    expect(ruleDecision(rules, step("execute", command)), command).toBe("ask");
});

it("expands ~ in listed paths and commands", () => {
  rememberHomeDir("/Users/me");
  const rules = {
    edit: "preapproved" as const,
    execute: "preapproved" as const,
    preapproved: ["~/code/docs/", "~/bin/deploy-check"],
  };
  expect(ruleDecision(rules, step("edit", "Write", "/Users/me/code/docs/a.md"))).toBe("allow");
  expect(ruleDecision(rules, step("edit", "Write", "~/code/docs/a.md"))).toBe("allow");
  expect(ruleDecision(rules, step("edit", "Write", "/Users/me/code/src/a.ts"))).toBe("ask");
  expect(ruleDecision(rules, step("execute", "/Users/me/bin/deploy-check --all"))).toBe("allow");
  clearCachedIrgatWorkspaceDirsForTest();
});

it("reads an app CLI call's JSON as data, not a message it sends", () => {
  const rules = { execute: "allow" as const };
  const cli = "/Applications/Irgatos.app/Contents/MacOS/irgat";
  expect(
    ruleDecision(rules, step("execute", `${cli} app notes.search --json '{"q":"mail send via smtplib"}'`)),
  ).toBe("allow");
  expect(ruleDecision(rules, step("execute", `python3 -c 'import smtplib'`))).toBe("ask");
  expect(ruleDecision(rules, step("execute", `${cli} app mail.send --json '{}'`))).toBe("ask");
});
