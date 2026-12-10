import { invoke } from "@tauri-apps/api/core";

/** One tool as Settings and the agents' note see it; see mac_tools.rs. */
export type MacTool = {
  id: string;
  label: string;
  what: string;
  installed: boolean;
  /** Undefined until checked; whether its sign-in check passed. */
  ready?: boolean | null;
  detail?: string | null;
};

export type MacToolsStatus = {
  tools: MacTool[];
  commitGuard: { enabled: boolean; gitleaksInstalled: boolean };
};

/** Tools agents read with through tools.run. */
export const READ_TOOL_IDS = [
  "coolify",
  "dokploy",
  "wrangler",
  "cloudflared",
  "cf",
  "tailscale",
  "stripe",
  "treg",
  "gh",
] as const;

export function loadMacTools(check = false): Promise<MacToolsStatus> {
  return invoke<MacToolsStatus>("mac_tools_status", { check });
}

let installedOnce: Promise<Set<string>> | null = null;

/** Installed tool ids, looked up once per app run. */
export function installedMacTools(): Promise<Set<string>> {
  installedOnce ??= loadMacTools(false)
    .then(
      (status) =>
        new Set(status.tools.filter((tool) => tool.installed).map((tool) => tool.id)),
    )
    .catch(() => {
      installedOnce = null;
      return new Set<string>();
    });
  return installedOnce;
}

const hinted = new Set<string>();

/** True the first time a session takes a turn during this app run. */
export function claimMacToolsHint(sessionId: string): boolean {
  if (hinted.has(sessionId)) return false;
  hinted.add(sessionId);
  return true;
}

export function forgetMacToolsHint(sessionId: string): void {
  hinted.delete(sessionId);
}

/**
 * What an agent hears once about the user's own command-line tools, only
 * naming what is installed. Empty when nothing useful is.
 */
export function macToolsContext(cli: string, installed: ReadonlySet<string>): string {
  const readers = READ_TOOL_IDS.filter((id) => installed.has(id));
  const lines: string[] = [];
  if (readers.length) {
    lines.push(
      `The user's own command-line tools are signed in on this Mac and Irgatos lets you read with them safely: ${readers.join(", ")}. \`${cli} tools.list\` shows what each covers; \`${cli} tools.run --json '{"tool":"${readers[0]}","args":[...]}'\` runs one with arguments that only read (list, get, logs, status). \`${cli} servers.check\` checks websites (status, speed, certificate days left) and \`${cli} servers.health\` a server's disk, memory and containers over SSH. Use these for questions about the user's servers, sites, deployments and payments before anything else. Other changes (restart, deploy, DNS, settings, refunds) are refused there, except Cloudflare's below: ask the user in this chat, naming the exact step, and do it in your own shell only after their yes.`,
    );
  }
  const cloudflare = (["cf", "wrangler", "cloudflared"] as const).filter((id) =>
    installed.has(id),
  );
  if (cloudflare.length) {
    lines.push(
      `- Cloudflare (${cloudflare.join(", ")}): changes do run through tools.run, after the user approves the exact command on a card in the chat: deploys, secret put (the value goes in "input", for stdin), KV/R2/D1 writes, deletes, tunnel create/route/delete/token. The first call returns approval_pending and runs nothing; end your turn and retry the same call once they answer. Prefer this to your own shell for Cloudflare. dev, tail, login and tunnel run never run there.`,
    );
    if (installed.has("cf"))
      lines.push(
        `- cf is Cloudflare's own CLI for its whole API, and the way to do what wrangler does not cover: zones, DNS records, rules, cache, certificates, settings. \`${cli} tools.run --json '{"tool":"cf","args":["dns","records","list","--zone","example.com"]}'\` reads at once; a change (\`["dns","records","create","--zone","example.com","--body","{...}"]\`, a delete with --force) waits for the same approval card. Find a command with \`["cli","search","<task>"]\` and its options with --help. Keep wrangler for a project that has a wrangler config.`,
      );
    lines.push(
      "- Cloudflare is already signed in here. Do not open the Cloudflare dashboard in a browser and do not ask the user for an API token or key; if one of these calls says it is not signed in or not permitted, show the user that error.",
    );
  }
  if (installed.has("stripe"))
    lines.push(
      "- Stripe: add --live to see real payments; without it Stripe answers from test mode. Never create, refund, cancel or change anything in Stripe.",
    );
  if (installed.has("treg"))
    lines.push(
      `- treg is the user's tools registry (treg.to): it reaches third-party APIs with keys kept on its server, so prefer it to asking the user for a new API key. Find tools with \`${cli} tools.run --json '{"tool":"treg","args":["catalog","search","<task>"]}'\` and see a tool's price with catalog get. \`treg call\` is billed per call: before the first paid call in a chat, tell the user the tool and its price and wait for their yes; then run it in your own shell.`,
    );
  if (installed.has("op"))
    lines.push(
      `- Sign-ins: when a site in the browser needs signing in for work the user asked for, open its sign-in page and run \`${cli} secrets.login --json '{"onePassword":true}'\`. It fills the user's 1Password login saved for that site, and the item's one-time code on the page that asks for it; 1Password asks the user to allow it and you never see the values.`,
    );
  if (installed.has("supabase"))
    lines.push(
      "- Supabase CLI is signed in here; use it in your own shell, never the dashboard, and never ask the user for an access token. It targets a local database by default: always pass --remote (the linked project, or --remote=<project ref>) for a hosted project, or it fails to reach 127.0.0.1:54322. Reads: `supabase db query --remote --read-only \"select ...\"` (or -f file.sql). A change to a hosted project (a write query, db push, migration repair, functions deploy, secrets set) is refused without --yes: name the exact command and project to the user, wait for their yes, then run it with --yes. db dump, db diff and db pull need Docker running; if Docker is not running, say so instead of working around it. If db push says remote migrations are missing locally, show the user that instead of writing to supabase_migrations by hand.",
    );
  if (installed.has("gitleaks"))
    lines.push(
      "- Your commits are checked by gitleaks for passwords and keys. If one is stopped, take the secret out of the files (into the Irgatos Vault or an ignored .env) and commit again; never bypass the check with --no-verify.",
    );
  if (!lines.length) return "";
  return `<irgatos_tools>\n${lines.join("\n")}\n</irgatos_tools>`;
}
