import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostSession } from "../src/features/connections/model/protocol";
import { HostStore, searchQuery } from "./store";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function session(projectId: string, id: string, title: string, texts: string[]): HostSession {
  return {
    projectId,
    revision: 1,
    status: "idle",
    createdAt: 1,
    updatedAt: 1,
    session: {
      id,
      cwd: "/repo",
      harness: "claude",
      model: "claude:test",
      runtimeMode: "supervised",
      title,
      blocks: texts.map((text, index) => ({
        id: `${id}-${index}`,
        role: index % 2 ? "assistant" : "user",
        text,
      })),
    },
  };
}

it("quotes every query word so FTS5 operators stay literal", () => {
  expect(searchQuery('parser OR "drop" NEAR(x)')).toBe('"parser"* "OR"* "drop"* "NEAR"* "x"*');
  expect(searchQuery("  ** ")).toBeNull();
});

it("finds sessions by title, messages and metadata, and follows edits", () => {
  const directory = mkdtempSync(join(tmpdir(), "irgat-search-"));
  directories.push(directory);
  const store = new HostStore(join(directory, "host.db"));
  try {
    const project = store.addProject(directory, "Repo");
    const other = store.addProject(join(directory, "other"), "Other");
    store.save(session(project.id, "a", "Fix the tokenizer", ["Why does çalışma fail?", "Unicode folding"]), {});
    store.save(session(project.id, "b", "Release notes", ["Draft the changelog"]), {});
    store.save(session(other.id, "c", "Tokenizer elsewhere", []), {});
    expect(store.search(project.id, "token").map((item) => item.id)).toEqual(["a"]);
    expect(store.search(project.id, "calisma").map((item) => item.id)).toEqual(["a"]);
    expect(store.search(project.id, "ÇALIŞMA").map((item) => item.id)).toEqual(["a"]);
    expect(store.search(project.id, "changelog draft").map((item) => item.id)).toEqual(["b"]);
    expect(store.search(project.id, "missing")).toEqual([]);
    expect(store.search(project.id, " ")).toHaveLength(2);

    const updated = store.updateSession("b", {
      folder: "Releases",
      pinned: true,
      archived: true,
      worktreeRemoved: true,
      linkedWorkItem: { kind: "pr", repo: "o/r", number: 42, url: "https://github.com/o/r/pull/42" },
    });
    expect(updated).toMatchObject({
      folder: "Releases",
      pinned: true,
      archived: true,
      worktreeRemoved: true,
      linkedWorkItem: { number: 42 },
    });
    expect(store.search(project.id, "releases").map((item) => item.id)).toEqual(["b"]);
    expect(store.search(project.id, "o/r 42").map((item) => item.id)).toEqual(["b"]);
    expect(store.updateSession("b", { folder: null, worktreeRemoved: false })).toMatchObject({
      folder: undefined,
      worktreeRemoved: false,
    });
    expect(() => store.updateSession("b", { folder: " " })).toThrow("Invalid session folder");

    store.deleteSession("a");
    expect(store.search(project.id, "token")).toEqual([]);
  } finally {
    store.close();
  }
});

it("indexes sessions written by an older host without the search tables", () => {
  const directory = mkdtempSync(join(tmpdir(), "irgat-search-migrate-"));
  directories.push(directory);
  const path = join(directory, "host.db");
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, cwd TEXT NOT NULL UNIQUE, name TEXT NOT NULL);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), snapshot TEXT NOT NULL);
    INSERT INTO projects VALUES ('p', '${directory}', 'Repo');`);
  old
    .prepare("INSERT INTO sessions VALUES (?, ?, ?)")
    .run("legacy", "p", JSON.stringify(session("p", "legacy", "Legacy chat", ["Migrate the database"])));
  old.close();
  const store = new HostStore(path);
  try {
    expect(store.search("p", "migrate").map((item) => item.id)).toEqual(["legacy"]);
    expect(store.summaries("p")[0]).toMatchObject({ id: "legacy", worktreeRemoved: false });
  } finally {
    store.close();
  }
});
