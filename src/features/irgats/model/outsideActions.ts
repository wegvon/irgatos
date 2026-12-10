import type { Block } from "../../sessions/model/session";
import { isFailedStatus } from "../../sessions/model/transcriptActivity";

/**
 * What agents did outside this Mac: pushes, pull requests and issues, deploys,
 * requests that send data, mail. Kept for 30 days so an Irgat about to act
 * sees that someone already wrote to that person, opened that PR or deployed
 * that site, and does not do it twice without a reason.
 */
export type OutsideAction = {
  at: number;
  /** The Irgat, or the chat's title, that did it. */
  who: string;
  sessionId: string;
  /** The command, cut short. */
  what: string;
  /** What it touched: e-mail addresses, URLs, repository references, a push target. */
  targets: string[];
  /** The Irgat whose chat or run did it, and the folder it ran in. */
  irgatId?: string;
  cwd?: string;
};

const KEY = "irgat:outside-actions";
export const OUTSIDE_ACTION_DAYS = 30;
const KEEP = 300;
const DAY = 86_400_000;

const OUTSIDE = new RegExp(
  [
    String.raw`\bgit\s+push\b`,
    String.raw`\bgh\s+(pr|issue)\s+(create|merge|close|comment|edit|review|reopen)\b`,
    String.raw`\bgh\s+release\s+create\b`,
    String.raw`\b(npm|pnpm|yarn)\s+publish\b`,
    String.raw`\b(curl|wget|http)\b[^|;&]*(-X\s*(POST|PUT|PATCH|DELETE)|--data\b|\s-d\s|--form\b|-F\s)`,
    String.raw`\b(wrangler|vercel|netlify|flyctl|fly|railway|coolify|dokploy)\s+(deploy|publish|up)\b`,
    String.raw`\bdocker\s+push\b`,
    String.raw`\bgog\b[^|;&]*\bsend\b`,
    String.raw`\bapp\s+mail\.send\b`,
  ].join("|"),
  "i",
);

function commandOf(block: Block): string {
  const preview = block.tool?.preview;
  return (
    (preview?.kind === "shell" && preview.title) ||
    block.tool?.title ||
    block.text ||
    ""
  ).trim();
}

/** Identifiers in a command, never its free text's meaning. */
export function actionTargets(command: string, cwd?: string): string[] {
  const found = new Set<string>();
  for (const email of command.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g) ?? [])
    found.add(email.toLowerCase());
  for (const url of command.match(/https?:\/\/[^\s'"`)]+/g) ?? []) {
    try {
      const parsed = new URL(url);
      found.add(`${parsed.host}${parsed.pathname.replace(/\/$/, "")}`.toLowerCase());
    } catch {
      // Not a URL after all.
    }
  }
  for (const ref of command.match(/\b[\w.-]+\/[\w.-]+#\d+\b/g) ?? []) found.add(ref);
  const repo = cwd?.replace(/\/+$/, "").split("/").pop();
  const push = /\bgit\s+push\b(.*)$/i.exec(command);
  if (push && repo) {
    const args = push[1].split(/\s+/).filter((arg) => arg && !arg.startsWith("-"));
    found.add(`push ${repo}${args[1] ? `:${args[1]}` : ""}`);
  }
  if (/\bgh\s+(pr|issue)\s+create\b/i.test(command) && repo)
    found.add(`new ${/\bpr\b/i.test(command) ? "PR" : "issue"} in ${repo}`);
  const deploy = /\b(wrangler|vercel|netlify|flyctl|fly|railway|coolify|dokploy)\s+(deploy|publish|up)\b/i.exec(command);
  if (deploy && repo) found.add(`deploy ${repo}`);
  return [...found].slice(0, 10);
}

/** The outside actions among one turn's finished tool calls. */
export function outsideActionsIn(
  blocks: readonly Block[],
  who: string,
  sessionId: string,
  cwd: string | undefined,
  now = Date.now(),
  irgatId?: string,
): OutsideAction[] {
  const actions: OutsideAction[] = [];
  for (const block of blocks) {
    if (!block.tool || isFailedStatus(block.tool.status)) continue;
    if (block.approval && block.approval.decided && block.approval.decided !== "allow") continue;
    const command = commandOf(block);
    if (!OUTSIDE.test(command)) continue;
    actions.push({
      at: now,
      who,
      sessionId,
      what: command.replace(/\s+/g, " ").slice(0, 200),
      targets: actionTargets(command, cwd),
      ...(irgatId ? { irgatId } : {}),
      ...(cwd ? { cwd } : {}),
    });
  }
  return actions;
}

export function loadOutsideActions(now = Date.now()): OutsideAction[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter(
          (entry): entry is OutsideAction =>
            !!entry &&
            typeof entry.at === "number" &&
            typeof entry.what === "string" &&
            now - entry.at < OUTSIDE_ACTION_DAYS * DAY,
        )
      : [];
  } catch {
    return [];
  }
}

export function recordOutsideActions(actions: readonly OutsideAction[]): void {
  if (!actions.length) return;
  const seen = new Set<string>();
  const kept = [...loadOutsideActions(), ...actions].filter((entry) => {
    const key = `${entry.sessionId}|${entry.what}|${Math.floor(entry.at / 60_000)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  try {
    localStorage.setItem(KEY, JSON.stringify(kept.slice(-KEEP)));
  } catch {
    // The log is a help, never required.
  }
}

/** The last month's outside actions, newest last, for an Irgat about to act. */
export function outsideActionsContext(
  now = Date.now(),
  limit = 12,
  include?: (action: OutsideAction) => boolean,
): string {
  const recent = loadOutsideActions(now)
    .filter((action) => !include || include(action))
    .slice(-limit);
  if (!recent.length) return "";
  const lines = recent.map((entry) => {
    const day = new Date(entry.at).toISOString().slice(0, 10);
    const targets = entry.targets.length ? ` → ${entry.targets.join(", ")}` : "";
    return `- ${day} ${entry.who}: ${entry.what.slice(0, 120)}${targets}`;
  });
  return `<recent_outside_actions>\nWhat agents did outside this Mac in the last ${OUTSIDE_ACTION_DAYS} days (pushes, PRs, deploys, requests that send data, mail). Before you do the same to the same person, repository or site, check this list; if it was already done, say so and do it again only with a reason.\n${lines.join("\n")}\n</recent_outside_actions>`;
}

const handed = new Map<string, string>();

/** The context for one chat, only when the list changed since that chat last saw it. */
export function outsideActionsContextFor(
  sessionId: string,
  now = Date.now(),
  /** A specialist Irgat hears only about its own chats and projects. */
  include?: (action: OutsideAction) => boolean,
): string {
  const context = outsideActionsContext(now, 12, include);
  if (!context || handed.get(sessionId) === context) return "";
  handed.set(sessionId, context);
  return context;
}

/** Forget what a deleted or finished chat was handed. */
export function forgetOutsideActionsSession(sessionId: string): void {
  handed.delete(sessionId);
}
