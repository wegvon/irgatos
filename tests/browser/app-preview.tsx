import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { PREVIEW_DATA } from "./app-preview-data";
import { dismissIrgatIntro } from "../../src/features/irgats/model/irgat";

// The whole app over an IPC mock: sample data for Mail, Ideas and Feed, an
// empty value for everything else. For theme checks; add ?scheme=light,
// ?palette=sage, ?ui=v2 (or ?ui=studio / ?ui=abotix) and ?project=1.
const scheme = new URLSearchParams(location.search).get("scheme");
if (scheme) localStorage.setItem("irgat.colorScheme", scheme);
const palette = new URLSearchParams(location.search).get("palette");
if (palette) localStorage.setItem("irgat.palette", palette);
if (scheme === "light") document.documentElement.classList.add("theme-light");
// ?ui=v2, ?ui=studio or ?ui=abotix turns that look on, ?ui=classic turns it back off.
const ui = new URLSearchParams(location.search).get("ui");
if (ui) localStorage.setItem("irgat.interfaceStyle", ui);

// ?project=1 adds one project with files and uncommitted changes, so the
// workspace sidebar, Explorer and Changes have something to show.
const PROJECT = "/Users/demo/mobile-app";
const withProject = new URLSearchParams(location.search).has("project");
if (withProject) {
  localStorage.setItem(
    "irgat.recentProjects",
    JSON.stringify([{ path: PROJECT, openedAt: 1 }]),
  );
  localStorage.setItem("irgat.developerMode", "1");
  // A seeded, empty seen-list, so the sample Inbox items show as unseen.
  localStorage.setItem("irgat.inboxSeen", JSON.stringify({ seeded: true, items: {} }));
}
const TREE: Record<string, [name: string, isDir: boolean][]> = {
  "": [["docs", true], ["src", true], ["package.json", false], ["README.md", false]],
  "/docs": [["install.md", false]],
  "/src": [["queue", true], ["main.tsx", false]],
  "/src/queue": [
    ["QueueList.tsx", false],
    ["QueuePanel.tsx", false],
    ["queue.test.ts", false],
    ["queue.ts", false],
  ],
};
const CHANGED = [
  ["src/queue/queue.ts", "modified", 61, 4, true],
  ["src/queue/QueuePanel.tsx", "modified", 24, 6, true],
  ["src/queue/queue.test.ts", "added", 52, 0, true],
  ["src/queue/QueueList.tsx", "modified", 18, 3, false],
  ["src/queue/steer.ts", "untracked", 8, 0, false],
  ["src/legacyQueue.ts", "deleted", 0, 2, false],
] as const;
const DIFF_INDEX = {
  branch: "chore/mobile-1.0.23",
  head: "abc1234",
  files: CHANGED.map(([relative, status, additions, deletions, staged]) => ({
    path: `${PROJECT}/${relative}`,
    relative,
    status,
    additions,
    deletions,
    staged,
    unstaged: !staged,
  })),
  additions: 163,
  deletions: 15,
  remote: "origin",
  upstream: "origin/chore/mobile-1.0.23",
  defaultBranch: "main",
  ahead: 2,
  behind: 0,
  aheadOfDefault: 2,
  headPushed: false,
};
const SOURCE = [
  "export type QueueItem = {",
  "  id: string;",
  "  text: string;",
  "};",
  "",
  "export async function loadQueue(sessionId: string) {",
  "  const rows = await store.list(sessionId);",
  "  return rows;",
  "}",
  "",
].join("\n");
const SOURCE_NEXT = SOURCE.replace(
  "  text: string;",
  "  text: string;\n  owner: string | null;\n  steer: boolean;",
).replace(
  "  return rows;",
  "  return rows\n    .filter((row) => !row.sent)\n    .sort((left, right) => left.at - right.at);",
);
function projectReply(cmd: string, args: Record<string, unknown>): unknown {
  if (cmd === "list_dir") {
    const dir = String(args.path).replace(PROJECT, "");
    return (TREE[dir] ?? []).map(([name, isDir]) => ({
      name,
      path: `${PROJECT}${dir}/${name}`,
      isDir,
      ignored: false,
    }));
  }
  if (cmd === "git_diff_index" || cmd === "git_diff_files") return DIFF_INDEX;
  if (cmd === "git_diff_stats")
    return { files: CHANGED.length, additions: 163, deletions: 15 };
  if (cmd === "git_file_diff") {
    const relative = String(args.relative);
    const row = CHANGED.find(([path]) => path === relative);
    return {
      path: `${PROJECT}/${relative}`,
      relative,
      status: row?.[1] ?? "modified",
      original: row?.[1] === "added" || row?.[1] === "untracked" ? "" : SOURCE,
      current: row?.[1] === "deleted" ? "" : SOURCE_NEXT,
      binary: false,
      tooLarge: false,
    };
  }
  if (cmd === "read_text_file") return SOURCE_NEXT;
  if (cmd === "git_worktrees") return { worktrees: [], defaultRoot: "" };
  if (cmd === "git_branches")
    return { current: DIFF_INDEX.branch, detached: false, branches: [] };
  return undefined;
}

const LISTS: Record<string, true> = { service_status_check: true };

dismissIrgatIntro();
mockWindows("main");
const seen = new Set<string>();
(window as unknown as { ipcSeen: Set<string> }).ipcSeen = seen;
// ?notesError=1 makes Notes fail to load, to check its error banner layout.
const notesError = new URLSearchParams(location.search).has("notesError");
mockIPC((cmd, args) => {
  seen.add(cmd);
  if (notesError && cmd === "notes_list") throw new Error("Notes could not load");
  if (withProject) {
    const reply = projectReply(cmd, (args ?? {}) as Record<string, unknown>);
    if (reply !== undefined) return reply;
  }
  if (cmd in PREVIEW_DATA) return PREVIEW_DATA[cmd];
  if (cmd.startsWith("plugin:event|")) return 0;
  if (cmd === "plugin:path|resolve_directory") return "/Users/demo";
  if (cmd in LISTS || /^(list|get_all|load_all)|_list$|s$/.test(cmd)) return [];
  return null;
});

void import("../../src/main");
