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
      { path: "/Users/me/irgatos", label: "irgatos", choice: { harness: "claude", model: "opus", title: "Claude", modelName: "Opus" } },
      { path: "remote://env1/home/me/billing-api", label: "billing-api", machine: "Mac mini", choice: { harness: "claude", model: "opus", title: "Claude", modelName: "Opus" } },
    ],
    harnesses: [],
    mode: "supervised",
  },
  inbox: { items: [], sources: [], at: now },
  irgats: { irgats: [], enabled: true },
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
