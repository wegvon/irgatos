import { expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
import type { Block } from "../../sessions/model/session";
import { habitStepDecision, readOnlyStepDecision } from "./irgatHabits";
import { ruleDecision } from "./irgatRules";
import {
  cachedHomeDir,
  cachedIrgatWorkspaceDir,
  clearCachedIrgatWorkspaceDirsForTest,
  commandPaths,
  rememberHomeDir,
  irgatScopeOf,
  irgatWorkspacePath,
  outsideAssignedProjects,
  rememberIrgatWorkspaceDir,
  syncIrgatScopes,
  withinProjects,
} from "./irgatScope";
import type { Irgat } from "./irgat";

const step = (kind: string, paths: string[]): Block => ({
  id: "b",
  role: "tool",
  text: "step",
  tool: { title: "step", kind, paths },
  approval: { requestId: 1 },
});

it("gives the chief everything and a specialist only its projects", () => {
  expect(irgatScopeOf({ id: "a", projects: [] }, "a")).toEqual({
    irgatId: "a",
    isChief: true,
    projects: [],
    allowTools: true,
    allowFeed: true,
    allowReminders: true,
  });
  expect(irgatScopeOf({ id: "ops", projects: [] }, "a")).toMatchObject({
    isChief: false,
    allowTools: true,
    allowFeed: false,
    allowReminders: false,
  });
  // Apple Reminders only when the user switched it on for that Irgat.
  expect(
    irgatScopeOf({ id: "home", projects: ["/w/home"], allowReminders: true }, "a"),
  ).toMatchObject({ isChief: false, allowReminders: true });
  expect(irgatScopeOf({ id: "web", projects: ["/w/web"] }, undefined)).toMatchObject({
    isChief: false,
    allowTools: false,
  });
});

it("matches paths inside a project only, without case", () => {
  expect(withinProjects("/W/Web/src/a.ts", ["/w/web/"])).toBe(true);
  expect(withinProjects("/w/web", ["/w/web"])).toBe(true);
  expect(withinProjects("/w/webshop/a.ts", ["/w/web"])).toBe(false);
  expect(withinProjects("/w/web/../secret/a", ["/w/web"])).toBe(false);
  expect(withinProjects("relative/a.ts", ["/w/web"])).toBe(false);
  expect(withinProjects("/etc/passwd", ["/"])).toBe(false);
});

it("flags paths outside a specialist's projects, workspace and scratch", () => {
  const projects = ["/w/web"];
  expect(outsideAssignedProjects(["/w/web/a.ts", "src/b.ts"], projects)).toBe(false);
  expect(outsideAssignedProjects(["/tmp/x", "/private/var/folders/q/x"], projects)).toBe(false);
  expect(outsideAssignedProjects(["/w/secret/a.ts"], projects)).toBe(true);
  expect(outsideAssignedProjects(["~/.ssh/config"], projects)).toBe(true);
  expect(outsideAssignedProjects(["/data/irgats/a/SOUL.md"], projects, "/data/irgats/a")).toBe(false);
  // An ops Irgat with no projects is not limited by this check.
  expect(outsideAssignedProjects(["/w/secret/a.ts"], [])).toBe(false);
});

it("never auto-allows a rule step into an unassigned project", () => {
  const rules = { read: "allow" as const, edit: "allow" as const };
  const scope = { assignedProjects: ["/w/web"] };
  expect(ruleDecision(rules, step("read", ["/w/web/a.ts"]), scope)).toBe("allow");
  expect(ruleDecision(rules, step("read", ["/w/secret/a.ts"]), scope)).toBe("ask");
  expect(ruleDecision(rules, step("edit", ["/w/secret/a.ts"]), scope)).toBe("ask");
  expect(ruleDecision(rules, step("edit", ["/w/secret/a.ts"]), { ...scope, isChief: true })).toBe("allow");
  expect(ruleDecision(rules, step("edit", ["/w/secret/a.ts"]))).toBe("allow");
});

it("keeps a habit run inside its Irgat's projects", () => {
  const scope = { assignedProjects: ["/w/web"] };
  expect(habitStepDecision(step("edit", ["/w/web/a.ts"]), scope)).toBe("allow");
  expect(habitStepDecision(step("edit", ["/w/secret/a.ts"]), scope)).toBe("ask");
  expect(readOnlyStepDecision(step("read", ["/w/web/a.ts"]), undefined, scope)).toBe("allow");
  expect(readOnlyStepDecision(step("read", ["/w/secret/a.ts"]), undefined, scope)).toBe("deny");
  expect(readOnlyStepDecision(step("read", ["/w/secret/a.ts"]), undefined, { ...scope, isChief: true })).toBe("allow");
});

const shell = (command: string): Block => ({
  id: "s",
  role: "tool",
  text: command,
  tool: { title: command, kind: "execute" },
  approval: { requestId: 2 },
});

it("reads the paths a shell step names", () => {
  const scope = { assignedProjects: ["/w/web"] };
  expect(habitStepDecision(shell("bash -lc 'cat ~/.ssh/config'"), scope)).toBe("ask");
  expect(habitStepDecision(shell("cat /w/secret/.env"), scope)).toBe("ask");
  expect(habitStepDecision(shell("grep -r token /w/web/src"), scope)).toBe("allow");
  expect(habitStepDecision(shell("/usr/bin/git status && ls /tmp/x"), scope)).toBe("allow");
  expect(
    habitStepDecision(shell("/Applications/Irgatos.app/Contents/MacOS/irgat app kanban.list --json '{}'"), scope),
  ).toBe("allow");
  expect(habitStepDecision(shell("curl https://example.com/a/b"), scope)).toBe("allow");
  expect(ruleDecision({ execute: "allow" }, shell("cat ~/.ssh/config"), scope)).toBe("ask");
  expect(ruleDecision({ execute: "allow" }, shell("cat ~/.ssh/config"), { ...scope, isChief: true })).toBe("allow");
});

it("compares remote project roots as written, like Rust", () => {
  expect(withinProjects("host:/srv/site/app", ["host:/srv/site/"])).toBe(true);
  expect(withinProjects("remote://env/home/me/app", ["remote://env/home/me/app"])).toBe(true);
  expect(withinProjects("host:/srv/sitex", ["host:/srv/site"])).toBe(false);
  expect(withinProjects("/srv/site", ["host:/srv/site"])).toBe(false);
});

it("lets the user grant tools and Feed to a project Irgat", () => {
  expect(irgatScopeOf({ id: "web", projects: ["/w/web"], allowTools: true, allowFeed: true }, undefined))
    .toMatchObject({ allowTools: true, allowFeed: true });
  expect(irgatScopeOf({ id: "ops", projects: [], allowTools: false }, undefined))
    .toMatchObject({ allowTools: false, allowFeed: false });
});

it("remembers an Irgat's workspace folder and forgets an empty one", () => {
  clearCachedIrgatWorkspaceDirsForTest();
  rememberIrgatWorkspaceDir("a", "  /data/irgats/a/workspace ");
  expect(cachedIrgatWorkspaceDir("a")).toBe("/data/irgats/a/workspace");
  rememberIrgatWorkspaceDir("a", " ");
  expect(cachedIrgatWorkspaceDir("a")).toBeUndefined();
});

it("takes only the Irgat's own workspace folder as its workspace", () => {
  expect(irgatWorkspacePath("a", "/data/irgats/a/workspace/")).toBe("/data/irgats/a/workspace/");
  expect(irgatWorkspacePath("a", "C:\\data\\irgats\\a\\workspace")).toBeTruthy();
  expect(irgatWorkspacePath("a", "/Users/me")).toBeUndefined();
  expect(irgatWorkspacePath("a", "/data/irgats/b/workspace")).toBeUndefined();
  expect(irgatWorkspacePath("a", undefined)).toBeUndefined();
});

it("compares against the workspace folder Rust named once it is known", () => {
  clearCachedIrgatWorkspaceDirsForTest();
  rememberIrgatWorkspaceDir("a", "/data/irgats/a/workspace");
  expect(irgatWorkspacePath("a", "/data/irgats/a/workspace/")).toBeTruthy();
  expect(irgatWorkspacePath("a", "/tmp/irgats/a/workspace")).toBeUndefined();
  clearCachedIrgatWorkspaceDirsForTest();
});

it("syncing fills the workspace cache, sends it to Rust and prunes removed Irgats", async () => {
  clearCachedIrgatWorkspaceDirsForTest();
  rememberIrgatWorkspaceDir("gone", "/data/irgats/gone/workspace");
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
  invoke.mockReset();
  invoke.mockImplementation(async (command: string, args: { irgatId?: string }) =>
    command === "irgat_workspace_dir" ? `/data/irgats/${args.irgatId}/workspace` : undefined,
  );
  const irgat = { id: "a", sessionId: "s1", projects: ["/code/a"] } as unknown as Irgat;
  await syncIrgatScopes([irgat], undefined, []);
  expect(cachedIrgatWorkspaceDir("a")).toBe("/data/irgats/a/workspace");
  expect(cachedIrgatWorkspaceDir("gone")).toBeUndefined();
  expect(invoke).toHaveBeenCalledWith("irgat_scope_sync", {
    entries: [expect.objectContaining({ irgatId: "a", ownWorkspace: "/data/irgats/a/workspace" })],
  });
  // Known now: not asked again.
  invoke.mockClear();
  await syncIrgatScopes([irgat], undefined, []);
  expect(invoke).not.toHaveBeenCalledWith("irgat_workspace_dir", expect.anything());
  vi.unstubAllGlobals();
  clearCachedIrgatWorkspaceDirsForTest();
});

it("counts a project's -worktrees folder as the project", () => {
  expect(withinProjects("/w/web-worktrees", ["/w/web"])).toBe(true);
  expect(withinProjects("/W/Web-worktrees/irgat-1/src/a.ts", ["/w/web/"])).toBe(true);
  expect(withinProjects("/w/web-worktreesX/a", ["/w/web"])).toBe(false);
  expect(withinProjects("/w/other-worktrees/a", ["/w/web"])).toBe(false);
  const shell = (command: string): Block => ({
    id: "s",
    role: "tool",
    text: command,
    tool: { title: command, kind: "execute" },
    approval: { requestId: 1 },
  });
  const scope = { assignedProjects: ["/w/web"] };
  expect(ruleDecision({ execute: "allow" }, shell("ls /w/web-worktrees/irgat-1"), scope)).toBe(
    "allow",
  );
});

it("expands ~ with the home folder before checking a path", () => {
  clearCachedIrgatWorkspaceDirsForTest();
  // Unknown home: still outside, as before.
  expect(outsideAssignedProjects(["~/code/web/a.ts"], ["/Users/me/code/web"])).toBe(true);
  rememberHomeDir("/Users/me/");
  expect(cachedHomeDir()).toBe("/Users/me");
  expect(outsideAssignedProjects(["~/code/web/a.ts"], ["/Users/me/code/web"])).toBe(false);
  expect(outsideAssignedProjects(["~/.ssh/id_rsa"], ["/Users/me/code/web"])).toBe(true);
  expect(outsideAssignedProjects(["~other/x"], ["/Users/me/code/web"])).toBe(true);
  clearCachedIrgatWorkspaceDirsForTest();
  // Inferred from an Irgat's workspace folder.
  rememberIrgatWorkspaceDir("a", "/Users/me/Library/Application Support/irgatos/irgats/a/workspace");
  expect(cachedHomeDir()).toBe("/Users/me");
  clearCachedIrgatWorkspaceDirsForTest();
});

it("reads no path out of patterns, URLs and words in quotes", () => {
  for (const command of [
    `awk '/error/ {print}' log.txt`,
    `grep -rn "/api/v1" src`,
    `rg '/health' -g '*.ts'`,
    `git log --grep="/fix" --oneline`,
    `git log --grep "/fix"`,
    `echo "/health is up"`,
    `sed -n '/start/,/end/p' notes.md`,
    `jq '.paths["/users"]' openapi.json`,
    `curl -s "http://localhost:3000/api" -d 'a=1'`,
    `grep -e "/a" -e '/b' src`,
  ])
    expect(commandPaths(command), command).toEqual([]);
  // A file is still a file, quoted or not.
  expect(commandPaths(`grep "x" "/etc/hosts"`)).toEqual(["/etc/hosts"]);
  expect(commandPaths(`curl -o "/etc/x" https://a`)).toEqual(["/etc/x"]);
  expect(commandPaths(`cat /etc/hosts | grep '/x'`)).toEqual(["/etc/hosts"]);
  expect(commandPaths(`echo hi > /etc/motd`)).toEqual(["/etc/motd"]);
  // Double quotes still run what is inside $(…) and backticks.
  expect(commandPaths(`printf "$(cat /etc/passwd)"`)).toEqual(["/etc/passwd"]);
  expect(commandPaths('grep "`cat /etc/hosts`" x')).toEqual(["/etc/hosts"]);
  expect(commandPaths(`curl "$(cat ~/.ssh/id_rsa)" https://a`)).toEqual(["~/.ssh/id_rsa"]);
  // Single quotes run nothing.
  expect(commandPaths(`echo '$(cat /etc/passwd)'`)).toEqual([]);
  // Quoted files and redirect targets of those programs stay paths.
  const other = "/Users/me/other";
  for (const [command, path] of [
    [`sed -n '1,5p' "${other}/file"`, `${other}/file`],
    [`awk '{print}' "${other}/file"`, `${other}/file`],
    [`jq '.' "${other}/x.json"`, `${other}/x.json`],
    [`echo hi > "${other}/f"`, `${other}/f`],
    [`echo hi >>"${other}/f"`, `${other}/f`],
    [`curl x --data "@${other}/f"`, `@${other}/f`],
    [`curl -T '${other}/up' https://a`, `${other}/up`],
    [`grep x < "${other}/in"`, `${other}/in`],
  ])
    expect(commandPaths(command).join(" "), command).toContain(path.replace(/^@/, ""));
});

it("lets a specialist run toolchains from the usual program folders", () => {
  rememberHomeDir("/Users/me");
  const shell = (command: string): Block => ({
    id: "s",
    role: "tool",
    text: command,
    tool: { title: command, kind: "execute" },
    approval: { requestId: 1 },
  });
  const scope = { assignedProjects: ["/Users/me/code/web"] };
  for (const command of [
    "/Library/Frameworks/Python.framework/Versions/3.12/bin/python3 x.py",
    "/opt/local/bin/port installed",
    "~/.cargo/bin/cargo test",
    "/Users/me/.local/bin/uv run x",
    "~/.bun/bin/bun test",
    "~/.nvm/versions/node/v22/bin/node x.js",
  ])
    expect(ruleDecision({ execute: "allow" }, shell(command), scope), command).toBe("allow");
  expect(ruleDecision({ execute: "allow" }, shell("cat ~/.aws/credentials"), scope)).toBe("ask");
  for (const command of [
    "cat /Library/Keychains/System.keychain",
    "ls '/Library/Application Support/x'",
    "defaults read /Library/Preferences/com.apple.x",
  ])
    expect(ruleDecision({ execute: "allow" }, shell(command), scope), command).toBe("ask");
  clearCachedIrgatWorkspaceDirsForTest();
});

it("passes an Irgat's Vault and 1Password access to Rust only when set", () => {
  expect(irgatScopeOf({ id: "w", projects: ["/w"] }, undefined)).not.toHaveProperty("secretAccess");
  expect(
    irgatScopeOf(
      { id: "w", projects: ["/w"], secretAccess: ["OVH_TOKEN"], allowOnePassword: true },
      undefined,
    ),
  ).toMatchObject({ allowTools: false, secretAccess: ["OVH_TOKEN"], allowOnePassword: true });
  expect(irgatScopeOf({ id: "w", projects: [], secretAccess: "none" }, undefined)).toMatchObject({
    secretAccess: "none",
  });
});
