import { readStoredJson, writeStoredJson } from "../../../shared/lib/safeStorage";
import {
  createIrgat,
  findIrgat,
  saveIrgatAbilities,
  updateIrgat,
} from "./irgat";
import {
  newHabit,
  QUIET_MARKER,
  updateHabits,
  type Habit,
  type HabitDraft,
} from "./irgatHabits";

/**
 * The watch Irgat: one the app sets up by itself to keep an eye on the
 * user's servers, websites, deployments and payments with the user's own
 * command-line tools (Coolify, Dokploy, Cloudflare, SSH, Stripe), read only.
 * It checks every hour and speaks up only when something is wrong; fixing
 * anything waits for the user's yes.
 */
const WATCH_IRGAT_KEY = "irgatos.watchIrgat.v1";

export const WATCH_IRGAT_NAME = "Nöbetçi";

export const WATCH_IRGAT_ABILITIES = [
  "sunucu ve site durumu",
  "Coolify ve Dokploy uygulamaları, deploy durumu",
  "Cloudflare, Workers ve tüneller",
  "SSL sertifikası süreleri",
  "sunucu diski, belleği, container'ları (SSH)",
  "Stripe ödemeleri (yalnızca okuma)",
  "GitHub Actions ve PR durumu",
];

const SOUL = `You are the user's watch: you keep an eye on their servers, websites, deployments and payments, and tell them early when something is wrong. The user runs a hosting business (idealhosting.net, subnetpanel.com, zvc.net), so a site or server that is down matters.

## Your tools
Irgatos lets you read with the user's own signed-in command-line tools, safely:
- \`app tools.list {}\`: which tools are installed (coolify, dokploy, wrangler, cloudflared, tailscale, stripe, treg, gh) and an example for each.
- \`app tools.run {"tool":"coolify","args":["app","list","--format","json"]}\`: one read-only command (list, get, logs, status ...). Changes are refused there.
- \`app servers.check {"urls":["idealhosting.net"]}\`: whether sites answer, how fast, and days left on their HTTPS certificates.
- \`app servers.health {"host":"<ssh name>"}\`: uptime, disk, memory, Docker containers and failed services of a server over SSH.
- The browser (Irgatos Chrome) for web panels without a command-line tool.

## Your watch list
Keep the list of what you watch in your memory under the heading "Watch list": the websites (URLs), the SSH servers, which Coolify/Dokploy apps and Cloudflare tunnels matter, whether to look at Stripe (failed payments, disputes) and at GitHub Actions, and the limits that count as a problem (for example disk over 85%, a certificate under 14 days, a site slower than 3 s).
When the list is empty, build it with the user: look around first (tools.list, then coolify/dokploy server and app lists, cloudflared tunnel list, tailscale status), propose a list in a few lines and save it once they agree. Never invent hosts or URLs.

## How you work
- Answer in Turkish, short and plain. The user does not write code: say what is wrong, how bad it is and what you suggest, without jargon.
- You only look. Restarting, deploying, changing DNS or settings, refunds and anything else that changes something waits for the user's clear yes for that exact step, and you then do only that step.
- Never print secrets (env values, tokens, keys). Use \`secrets.login {"onePassword":true}\` when a web panel needs signing in and the user asked for the work.
- Remember in your memory what you already reported and when, so the same problem is not repeated every hour; say when a problem is over.`;

export const WATCH_HABIT: HabitDraft = {
  name: "Sunucuları kontrol et",
  instructions: `Check everything on your watch list and report only problems that are new, still going on for a long time, or now fixed.
1. Read your watch list with \`app memory.search {"query":"Watch list"}\` (or \`app memory.read {}\`). If there is none yet, answer exactly ${QUIET_MARKER}.
2. Sites: one \`app servers.check\` with all of its URLs. Servers: \`app servers.health\` for each SSH host. Apps and deployments: \`app tools.run\` with coolify, dokploy, wrangler or cloudflared lists. Stripe and GitHub only if the list says so (stripe needs --live for real payments).
3. Compare with the limits on the list and with what you reported before (search your memory). Add a short memory note of what you report now, with the time.
4. When nothing is new, answer exactly ${QUIET_MARKER}. Otherwise write a short report in Turkish, one line per problem, worst first, with what you suggest doing; never do it yourself.`,
  schedule: { scheduleKind: "hourly", minute: 30, time: "09:00", dayOfWeek: 1 },
};

type WatchIrgatState = { id: string; habit: boolean };

function loadState(): WatchIrgatState | undefined {
  const value = readStoredJson(WATCH_IRGAT_KEY);
  if (!value || typeof value !== "object") return undefined;
  const entry = value as Record<string, unknown>;
  if (typeof entry.id !== "string") return undefined;
  return { id: entry.id, habit: entry.habit === true };
}

function saveState(state: WatchIrgatState): void {
  try {
    writeStoredJson(WATCH_IRGAT_KEY, state);
  } catch {
    return;
  }
}

/** The watch Irgat's id, while it exists. */
export function watchIrgatId(): string | undefined {
  const id = loadState()?.id;
  return id && findIrgat(id) ? id : undefined;
}

type Deps = {
  updateHabits: typeof updateHabits;
  now: () => number;
};

/**
 * Sets the watch Irgat up the first time, with its hourly look-only habit.
 * One the user deleted is not made again.
 */
export async function ensureWatchIrgat(
  deps: Deps = { updateHabits, now: Date.now },
): Promise<string | undefined> {
  let state = loadState();
  if (!state) {
    const { id } = createIrgat();
    updateIrgat(id, (irgat) => ({
      ...irgat,
      name: WATCH_IRGAT_NAME,
      instructions: SOUL,
    }));
    saveIrgatAbilities(id, WATCH_IRGAT_ABILITIES);
    state = { id, habit: false };
    saveState(state);
  }
  const irgat = findIrgat(state.id);
  if (!irgat) return undefined;

  if (!state.habit) {
    await deps.updateHabits(irgat.id, (habits) => {
      if (habits.some((habit) => habit.name === WATCH_HABIT.name))
        return { habits, result: undefined };
      const habit: Habit = {
        ...newHabit(WATCH_HABIT, deps.now()),
        readOnly: true,
      };
      return { habits: [...habits, habit], result: undefined };
    });
    state = { ...state, habit: true };
    saveState(state);
  }
  return irgat.id;
}
