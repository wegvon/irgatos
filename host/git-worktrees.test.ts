import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { HostEngine } from "./engine";
import { HostStore } from "./store";
import {
  createHostWorktree,
  hostWorktrees,
  removeHostWorktree,
  renameHostWorktreeBranch,
  resolveHostWorktree,
} from "./git-worktrees";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it.each([false, true])("applies generated worktree names only to retained sessions (deleted: %s)", async (deleted) => {
  const cwd = mkdtempSync(join(tmpdir(), "irgat-host-names-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd });
  git("init", "-q");
  git("checkout", "-q", "-b", "main");
  writeFileSync(join(cwd, "file.txt"), "initial\n");
  git("add", "file.txt");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-q",
    "-m",
    "initial",
  );
  const store = new HostStore(join(cwd, "host.db"));
  const title = vi.fn(async () => ({
    title: "Fix remote naming",
    workItem: null,
  }));
  let finishBranch!: (branch: string) => void;
  const branch = vi.fn(() => new Promise<string>((resolve) => { finishBranch = resolve; }));
  const engine = new HostEngine(store, {
    codex: {
      send: async () => {},
      cancel: async () => {},
      stop: async () => {},
      bind: () => {},
      approve: () => {},
      answer: () => {},
      generateTitle: title,
      generateBranchName: branch,
    },
  });
  const project = store.addProject(cwd, "Test");
  const root = (await hostWorktrees(cwd)).defaultRoot;
  cleanups.push(async () => {
    await engine.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });
  const tree = await createHostWorktree(cwd, "irgat/12345678", "HEAD", false);
  const { sessionId } = engine.command({
    type: "create",
    commandId: "create-named",
    projectId: project.id,
    worktreeCwd: tree.path,
    autoWorktreeBranch: tree.branch!,
    harness: "codex",
    model: "codex:test",
    runtimeMode: "supervised",
  });
  engine.command({
    type: "send",
    commandId: "first",
    sessionId,
    text: "Fix remote session and worktree naming",
  });
  await vi.waitFor(() => expect(branch).toHaveBeenCalledTimes(1));
  if (deleted) {
    await vi.waitFor(() => expect(store.session(sessionId).status).toBe("idle"));
    store.deleteSession(sessionId);
    const logged = vi.spyOn(console, "debug").mockImplementation(() => {});
    try {
      finishBranch("remote-naming");
      await vi.waitFor(() => expect(logged).toHaveBeenCalledWith("[irgat] remote worktree branch", expect.any(Error)));
      expect((await hostWorktrees(cwd)).worktrees.find((item) => item.path === tree.path)?.branch).toBe("irgat/12345678");
    } finally { logged.mockRestore(); }
    return;
  }
  finishBranch("remote-naming");
  await vi.waitFor(() => {
    expect(store.session(sessionId).session).toMatchObject({
      title: "codex · Fix remote naming",
      branch: "irgat/remote-naming",
      worktreeCwd: tree.path,
    });
  });
  expect(
    (await hostWorktrees(cwd)).worktrees.find((item) => item.path === tree.path)
      ?.branch,
  ).toBe("irgat/remote-naming");
  expect(title).toHaveBeenCalledTimes(1);
  expect(branch).toHaveBeenCalledTimes(1);
  engine.command({
    type: "send",
    commandId: "second",
    sessionId,
    text: "More work",
  });
  await vi.waitFor(() => expect(store.session(sessionId).status).toBe("idle"));
  expect(title).toHaveBeenCalledTimes(1);
  expect(branch).toHaveBeenCalledTimes(1);
  await expect(
    renameHostWorktreeBranch(cwd, tree.path, "irgat/12345678", "irgat/other"),
  ).rejects.toThrow("changed");
});

it("creates registered host worktrees and binds new sessions to the selected checkout", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "irgat-host-worktrees-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd });
  git("init", "-q");
  git("checkout", "-q", "-b", "main");
  writeFileSync(join(cwd, "file.txt"), "initial\n");
  git("add", "file.txt");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-q",
    "-m",
    "initial",
  );
  git("branch", "existing");
  git("branch", "existing-2");
  const store = new HostStore(join(cwd, "host.db"));
  const engine = new HostEngine(store, {
    codex: {
      send: async () => {},
      cancel: async () => {},
      stop: async () => {},
      bind: () => {},
      approve: () => {},
      answer: () => {},
    },
  });
  const project = store.addProject(cwd, "Test");
  const root = (await hostWorktrees(cwd)).defaultRoot;
  cleanups.push(async () => {
    await engine.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  const tree = await createHostWorktree(cwd, "feature/task", "HEAD", false);
  expect(tree).toMatchObject({
    branch: "feature/task",
    isMain: false,
    missing: false,
  });
  expect(resolveHostWorktree(cwd, tree.path)).toBe(tree.path);
  const listed = await hostWorktrees(cwd);
  expect(listed.worktrees.map((item) => item.branch)).toEqual([
    "main",
    "feature/task",
  ]);
  const receipt = engine.command({
    type: "create",
    commandId: "worktree-session",
    projectId: project.id,
    worktreeCwd: tree.path,
    harness: "codex",
    model: "codex:test",
    runtimeMode: "supervised",
  });
  expect(store.session(receipt.sessionId).session.cwd).toBe(tree.path);
  expect(() =>
    engine.command({
      type: "create",
      commandId: "outside",
      projectId: project.id,
      worktreeCwd: tmpdir(),
      harness: "codex",
      model: "codex:test",
      runtimeMode: "supervised",
    }),
  ).toThrow("Choose an available worktree");
  await expect(
    createHostWorktree(cwd, "feature/task", "HEAD", false),
  ).rejects.toThrow("already has a working copy");
  const existing = await createHostWorktree(cwd, "existing", "HEAD", true);
  expect(existing.branch).toBe("existing");
  // The desktop leaves `base` out for an existing branch; it must still work.
  const withoutBase = await createHostWorktree(cwd, "existing-2", undefined, true);
  expect(withoutBase.branch).toBe("existing-2");
});

it("deletes a linked worktree only when it is safe", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "irgat-host-remove-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd });
  git("init", "-q");
  git("checkout", "-q", "-b", "main");
  writeFileSync(join(cwd, "file.txt"), "initial\n");
  git("add", "file.txt");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "initial");
  const root = (await hostWorktrees(cwd)).defaultRoot;
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });
  const main = (await hostWorktrees(cwd)).worktrees[0].path;
  const tree = await createHostWorktree(cwd, "feature/gone", "HEAD", false);

  await expect(removeHostWorktree(cwd, main, false, [])).rejects.toThrow("main working copy");
  await expect(removeHostWorktree(cwd, join(cwd, "nope"), false, [])).rejects.toThrow(
    "not a registered worktree",
  );
  await expect(
    removeHostWorktree(cwd, tree.path, false, [join(tree.path, "sub")]),
  ).rejects.toThrow("chats using this worktree");
  writeFileSync(join(tree.path, "scratch.txt"), "draft\n");
  await expect(removeHostWorktree(cwd, tree.path, false, [])).rejects.toThrow(
    "uncommitted or untracked",
  );
  execFileSync("git", ["worktree", "lock", tree.path], { cwd });
  await expect(removeHostWorktree(cwd, tree.path, true, [])).rejects.toThrow("locked");
  execFileSync("git", ["worktree", "unlock", tree.path], { cwd });

  await expect(removeHostWorktree(cwd, tree.path, true, [main])).resolves.toEqual({
    path: tree.path,
    branch: "feature/gone",
  });
  expect((await hostWorktrees(cwd)).worktrees.map((item) => item.branch)).toEqual(["main"]);
  // The branch stays, so its commits are not lost.
  expect(git("branch", "--list", "feature/gone").toString()).toContain("feature/gone");
});

it("creates a worktree when its default root is a symlink", async () => {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "irgat-host-linked-root-")));
  const elsewhere = realpathSync.native(mkdtempSync(join(tmpdir(), "irgat-host-linked-target-")));
  const git = (...args: string[]) => execFileSync("git", args, { cwd });
  git("init", "-q");
  git("checkout", "-q", "-b", "main");
  writeFileSync(join(cwd, "file.txt"), "initial\n");
  git("add", "file.txt");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "initial");
  const root = (await hostWorktrees(cwd)).defaultRoot;
  symlinkSync(elsewhere, root, "dir");
  cleanups.push(() => {
    rmSync(root, { force: true });
    rmSync(elsewhere, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });
  const tree = await createHostWorktree(cwd, "feature/linked", "HEAD", false);
  expect(tree.path).toBe(join(elsewhere, "wt-feature-linked"));
  expect(tree.branch).toBe("feature/linked");
});
