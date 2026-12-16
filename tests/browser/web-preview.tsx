import { StrictMode } from "react";
import ReactDOM from "react-dom/client";
import { WebApp } from "../../src/features/web-access/page/App";
import { restoreAppearance } from "../../src/features/web-access/page/theme";
import { applyLook, setLook } from "../../src/features/web-access/page/vigil/look";
import { ToastHost } from "../../src/features/web-access/page/ui/parts";
import type { HarnessId } from "../../src/features/sessions/model/session";
import "../../src/styles/index.css";
import "../../src/features/web-access/page/web.css";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "../../src/features/web-access/page/vigil/vigil.css";

/**
 * The browser access page over canned Mac answers, to look at its screens
 * without a Mac: `web-preview.html?look=vigil#/chats` (look: classic|vigil).
 */
const params = new URLSearchParams(location.search);
setLook(params.get("look") === "vigil" ? "vigil" : "classic");
document.documentElement.classList.add("web-companion");

const now = Date.now();
const MIN = 60_000;
let n = 0;
const entry = (
  bucket: string,
  title: string,
  harness: HarnessId,
  project: string,
  extra: Record<string, unknown> = {},
) => ({
  sessionId: `s${++n}`,
  bucket,
  title,
  harness,
  project: `/Users/me/${project}`,
  projectLabel: project,
  worktree: false,
  workCwd: `/Users/me/${project}`,
  requests: [],
  editedPaths: [],
  artifacts: 0,
  unseen: false,
  turnAt: now - n * 7 * MIN,
  at: now - n * 7 * MIN,
  ...extra,
});

const overview = {
  needsYou: [
    entry("needsYou", "Migrate billing webhooks to the new queue", "claude", "billing-api", {
      requests: [{ kind: "approval", requestId: 1, label: "Run npm test", detail: "npm test -- --run webhooks", at: now - 3 * MIN }],
    }),
    entry("needsYou", "Pick a retry policy for the importer", "codex", "importer", {
      requests: [{ kind: "question", requestId: 2, prompt: { questions: [{ question: "Which retry policy should the importer use?", header: "Retries", options: [{ label: "Exponential", description: "Back off up to 5 minutes" }, { label: "Fixed", description: "Every 30 seconds" }] }] }, at: now - 9 * MIN }],
    }),
  ],
  running: [
    entry("running", "Write the release notes for 2.26", "claude", "irgatos", { activity: "Reading CHANGELOG.md" }),
    entry("running", "Profile the search index build", "vibe", "irgatos", { activity: "Running cargo bench" }),
  ],
  review: [entry("review", "Fix flaky login test on CI", "claude", "web-app", { editedPaths: ["a.ts", "b.ts"], artifacts: 1 })],
  interrupted: [entry("interrupted", "Upgrade Tailwind to v4", "antigravity", "landing")],
  idle: [
    entry("idle", "Explain the sync protocol", "claude", "irgatos"),
    entry("idle", "Draft the onboarding email", "codex", "Chat", { chat: true }),
  ],
  waitingTasks: [],
  appearance: { preference: "dark", hue: 220, saturation: 0, darkLightness: 10, accent: null },
  owner: "Ekin",
  at: now,
};

const RESULTS: Record<string, unknown> = {
  overview,
  services: {
    services: [
      { id: "remote:m1", host: "me@mini", label: "Mac mini", state: "online", latencyMs: 42, detail: null },
      { id: "embed", host: "127.0.0.1", state: "online", latencyMs: 8, detail: null },
    ],
  },
  usage: {
    showRemaining: false,
    at: now,
    accounts: [
      { provider: "claude", title: "Claude Code", tone: "ready", status: "Max plan", windows: [{ title: "5-hour", usedPercent: 46, resetsAt: now + 134 * MIN }, { title: "Weekly", usedPercent: 83, resetsAt: now + 3 * 1440 * MIN }] },
      { provider: "vibe", title: "Mistral Vibe", tone: "ready", status: "Pro", windows: [{ title: "Monthly", usedPercent: 21, resetsAt: now + 12 * 1440 * MIN }] },
    ],
  },
  projects: {
    projects: [
      { path: "", label: "Chat", choice: { harness: "claude", model: "opus", title: "Claude", modelName: "Opus" } },
      { path: "/Users/me/irgatos", label: "irgatos", look: { mascot: "cat", color: "hsl(280 55% 62%)" }, choice: { harness: "claude", model: "opus", title: "Claude", modelName: "Opus" } },
      { path: "remote://env1/home/me/billing-api", label: "billing-api", look: { color: "hsl(142 55% 50%)" }, machine: "Mac mini", choice: { harness: "claude", model: "opus", title: "Claude", modelName: "Opus" } },
    ],
    harnesses: [],
    mode: "supervised",
  },
  inbox: { items: [], sources: [], at: now },
  irgats: {
    enabled: true,
    irgats: [
      { id: "i1", name: "Atlas", mascot: { name: "fox", color: "orange" }, projects: ["irgatos", "billing-api"], status: "working", activity: "Checking the nightly build", mainChat: { sessionId: "s1", title: "Atlas", status: "working" }, chats: [{ sessionId: "s2", title: "Release checklist", status: "idle" }] },
      { id: "i2", name: "Mira", mascot: { name: "owl", color: "violet" }, projects: ["landing"], status: "needs-you", mainChat: { sessionId: "s3", title: "Mira", status: "needs-you" }, chats: [] },
      { id: "i3", name: "Bolt", mascot: { name: "cat", color: "blue" }, projects: [], status: "idle", paused: true, chats: [] },
    ],
  },
  session: {
    id: "s1",
    title: "Write the release notes for 2.26",
    harness: "claude",
    model: "Opus",
    modelId: "opus",
    cwd: "/Users/me/irgatos",
    projectLabel: "irgatos",
    branch: "irgatos",
    busy: false,
    requests: [],
    omitted: 0,
    deletable: true,
    runtimeMode: "supervised",
    effort: { id: "effort", value: "high", options: [{ value: "low", label: "Low" }, { value: "medium", label: "Medium" }, { value: "high", label: "High" }] },
    blocks: [
      { id: "b1", role: "user", text: "Write the release notes for 2.26 from the changelog.", at: now - 9 * MIN },
      { id: "b2", role: "reasoning", text: "Read the changelog first.", durationMs: 4000 },
      { id: "b3", role: "tool", text: "", tool: { label: "Read CHANGELOG.md", kind: "read", status: "completed" } },
      { id: "b4", role: "tool", text: "", tool: { label: "git log --oneline -20", kind: "execute", status: "completed", output: "75ad4c6a release: v2.26.1" } },
      { id: "b5", role: "assistant", text: "Here are the notes for **2.26**:\n\n## Vigil interface\n\n- A new light look for the phone and iPad page, with a tab bar and a sidebar.\n- Overview shows what needs you, what is running and your usage.\n\n## Fixes\n\n- An open chat stays at the end when the agent finishes.\n\n```bash\nnpm run version:bump -- minor\n```", at: now - 6 * MIN, durationMs: 42000 },
      { id: "b6", role: "user", text: "Shorter please, three bullets.", at: now - 4 * MIN },
      { id: "b8", role: "assistant", text: "All done. Web tests: 8328 passed.\n\n<criteria_check>\n- [met] It's clear which sessions get the modes — `remoteTurnCommand.test.ts`\n- [met] The missing cases are fixed — the tests for each case pass\n- [unverified] Works on the real Mac — not tried yet\n</criteria_check>\n\n<known_limitations>\n- A wrong `/i-have-adhd` argument in a remote chat still goes to the remote agent.\n- If a remote message fails to send, its notice is lost.\n</known_limitations>", at: now - 2 * MIN, durationMs: 30000 },
      { id: "b7", role: "assistant", text: "- New Vigil look for phone and iPad\n- Overview of what needs you\n- Chats stay scrolled to the end", at: now - 3 * MIN, durationMs: 8000 },
    ],
  },
  models: {
    harnesses: [
      { harness: "claude", title: "Claude Code", models: [{ id: "opus", name: "Opus", effort: { default: "high", options: ["low", "medium", "high"] } }, { id: "sonnet", name: "Sonnet" }] },
      { harness: "vibe", title: "Mistral Vibe", models: [{ id: "devstral", name: "Devstral" }] },
    ],
  },
  worktrees: {
    worktrees: [
      { path: "/Users/me/irgatos", branch: "main", isMain: true },
      { path: "/Users/me/.irgatos/worktrees/irgatos-vigil", branch: "vigil-projects", isMain: false, dirty: true, unpushed: 2, sessionIds: ["s3"] },
    ],
  },
  irgat: {
    id: "i1", name: "Atlas", defaultName: "Atlas", mascot: { name: "fox", color: "orange" },
    projects: [{ path: "/Users/me/irgatos", label: "irgatos" }], sessionId: "s1", harness: "claude", model: "opus", modelName: "Opus",
    runtimeMode: "supervised", busy: false, showSessions: true, groupInFolder: false, paused: false, soul: "Keep the release train moving.",
    memory: [{ index: 0, text: "Releases go out on Tuesdays.", struck: false }], agents: [],
    habits: [{ id: "h1", name: "Morning digest", schedule: "Weekdays at 9:00 AM", state: "scheduled", nextRunAt: now + 600 * MIN, last: { at: now - 900 * MIN, outcome: "posted", detail: "3 PRs need review" } }],
    tasks: [], state: "Nightly build: green\nOpen PRs: 3",
  },
  irgatOptions: { mascots: ["fox"], colors: ["orange"], projects: [], harnesses: [], modes: [] },
  voice: { enabled: false },
  history: { chats: [] },
  branches: { current: "main", branches: ["main", "irgatos"] },
  ideas: { boards: [], activeBoardId: null },
};

window.fetch = async (input: RequestInfo | URL) => {
  const url = new URL(String(input), location.href);
  const action = url.pathname.replace(/^\/api\//, "");
  const result = RESULTS[action];
  return new Response(
    JSON.stringify(result === undefined ? { ok: false, error: `No preview data for ${action}` } : { ok: true, result }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
};
// No change stream in the preview: the views poll.
(window as { EventSource?: unknown }).EventSource = undefined;

applyLook();
restoreAppearance();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <ToastHost>
      <WebApp triedToken={false} />
    </ToastHost>
  </StrictMode>,
);
