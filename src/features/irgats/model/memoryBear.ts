import { invoke } from "@tauri-apps/api/core";
import { isProviderFailureText } from "../../sessions/model/plan";
import { redactSecrets } from "./irgatMemory";
import { irgatUsesMemoryBear } from "./mainIrgat";

/**
 * MemoryBear, the self-hosted long-term memory behind every Irgat (see
 * `src-tauri/src/memory_bear.rs`). Before a turn the Irgat's message is
 * recalled against its own memory only (the team's is read just when asked,
 * through `memory.search {"team":true}`); after it, the exchange is
 * written in the background. Neither ever holds up or fails a turn: a slow,
 * offline or switched-off server just means nothing is added.
 */

export const MEMORY_BEAR_STRATEGIES = [
  "express",
  "quick",
  "normal",
  "deep",
] as const;
export type MemoryBearStrategy = (typeof MEMORY_BEAR_STRATEGIES)[number];

export type MemoryBearSettings = {
  enabled: boolean;
  endpoint: string;
  hasKey: boolean;
  autoRecall: boolean;
  autoIngest: boolean;
  recallStrategy: MemoryBearStrategy;
  enableRerank: boolean;
};

export type MemoryBearTestResult = {
  ok: boolean;
  latencyMs: number;
  status: string;
};

export type MemoryBearRecallItem = { source: "irgat" | "team"; value: unknown };

export type MemoryBearRecall = {
  answer: string | null;
  teamAnswer: string | null;
  items: MemoryBearRecallItem[];
  latencyMs: number;
};

/** How long a turn waits for recall before it goes without. */
export const AUTO_RECALL_TIMEOUT_MS = 3_000;
const SEARCH_TIMEOUT_MS = 10_000;
/** What one recall may add to a turn. */
export const RECALL_MAX_CHARS = 4_000;
const MESSAGE_MAX_CHARS = 10_000;
const QUERY_MAX_CHARS = 2_000;

/** Emitted to every window by `memory_bear_save_settings`. */
const SETTINGS_EVENT = "memory-bear:settings";

/** undefined until loaded; null when the backend could not say. */
let cached: MemoryBearSettings | null | undefined;
let loading: Promise<MemoryBearSettings | null> | undefined;
let listening = false;

/** Follow saves made in any window, so none keeps a stale copy. */
function followSaves(): void {
  if (listening) return;
  listening = true;
  void import("@tauri-apps/api/event")
    .then(({ listen }) =>
      listen<MemoryBearSettings>(SETTINGS_EVENT, (event) => {
        cached = event.payload;
      }),
    )
    .catch(() => {
      // Without events (tests, a plain browser) the cache follows this window's saves.
    });
}

/** The settings, read once per window and kept current by saves in any window. */
export function memoryBearSettingsCached(): Promise<MemoryBearSettings | null> {
  followSaves();
  if (cached !== undefined) return Promise.resolve(cached);
  loading ??= invoke<MemoryBearSettings>("memory_bear_settings")
    .then(
      (settings) => (cached = settings),
      () => (cached = null),
    )
    .finally(() => {
      loading = undefined;
    });
  return loading;
}

/** For tests: forget the cached settings. */
export function resetMemoryBearCache(): void {
  cached = undefined;
  loading = undefined;
}

export async function loadMemoryBearSettings(): Promise<MemoryBearSettings> {
  const settings = await invoke<MemoryBearSettings>("memory_bear_settings");
  cached = settings;
  return settings;
}

/** `key`: undefined keeps the stored key, "" removes it. */
export async function saveMemoryBearSettings(
  settings: Omit<MemoryBearSettings, "hasKey"> & { key?: string },
): Promise<MemoryBearSettings> {
  const saved = await invoke<MemoryBearSettings>("memory_bear_save_settings", {
    enabled: settings.enabled,
    endpoint: settings.endpoint,
    key: settings.key ?? null,
    autoRecall: settings.autoRecall,
    autoIngest: settings.autoIngest,
    recallStrategy: settings.recallStrategy,
    enableRerank: settings.enableRerank,
  });
  cached = saved;
  return saved;
}

export function testMemoryBear(): Promise<MemoryBearTestResult> {
  return invoke<MemoryBearTestResult>("memory_bear_test");
}

export function recallMemoryBear(args: {
  irgatId: string;
  irgatName: string;
  query: string;
  includeTeam: boolean;
  strategy?: MemoryBearStrategy;
  timeoutMs?: number;
  /** A turn's automatic recall, which the backend refuses while it is off. */
  auto?: boolean;
  /** Only the team's memory: the Irgat's own is not read at all. */
  teamOnly?: boolean;
}): Promise<MemoryBearRecall> {
  return invoke<MemoryBearRecall>("memory_bear_recall", {
    irgatId: args.irgatId,
    irgatName: args.irgatName,
    query: clip(args.query.trim(), QUERY_MAX_CHARS),
    includeTeam: args.includeTeam,
    strategy: args.strategy ?? null,
    timeoutMs: args.timeoutMs ?? null,
    auto: args.auto ?? null,
    teamOnly: args.teamOnly ?? null,
  });
}

export type MemoryBearMessage = {
  role: "user" | "assistant";
  content: string;
  dialogAt?: string;
};

export function ingestMemoryBear(args: {
  irgatId: string;
  irgatName: string;
  conversationId: string;
  messages: MemoryBearMessage[];
  team?: boolean;
}): Promise<void> {
  return invoke<void>("memory_bear_ingest", {
    irgatId: args.irgatId,
    irgatName: args.irgatName,
    conversationId: args.conversationId,
    messages: args.messages.map((message) => ({
      role: message.role,
      // The backend scrubs again; this is defense in depth.
      content: clip(scrubForMemory(message.content), MESSAGE_MAX_CHARS),
      dialogAt: message.dialogAt ?? new Date().toISOString(),
    })),
    team: args.team ?? null,
  });
}

/**
 * Credentials written out in prose, quoted ones whole, straight or curly
 * ("password: “correct horse”"), Turkish labels too, then the usual secret shapes.
 */
const LABELLED_CREDENTIAL =
  /(?<![\p{L}\p{N}_])(passwords?|passwd|passphrase|pwd|parola(?:s[ıi])?|[şs]ifre(?:si)?|tokens?|api[ _-]?keys?|secrets?|access[ _-]?keys?|private[ _-]?keys?|client[ _-]?secret)(\s*(?:[:=]|\bis\b|\bwas\b)\s*)("[^"\n]*"|'[^'\n]*'|“[^”\n]*”|‘[^’\n]*’|«[^»\n]*»|[^\s,;]+)/giu;

export function scrubForMemory(text: string): string {
  // Whole private keys and known shapes first: a label in front of a key
  // must not take its opening marker and leave the body behind.
  return redactSecrets(text).replace(LABELLED_CREDENTIAL, "$1$2[REDACTED]");
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** Text that came from outside cannot close or open the block it sits in. */
function quoted(text: string): string {
  return redactSecrets(text).replace(/<\/?memory_recall[^>]*>/gi, "[tag removed]");
}

/**
 * The recall as the turn carries it, or null when nothing came back. The
 * Irgat's own answer gets most of the room; the team's what is left.
 */
export function formatMemoryRecall(
  recall: Pick<MemoryBearRecall, "answer" | "teamAnswer">,
  maxChars = RECALL_MAX_CHARS,
): string | null {
  const own = recall.answer?.trim() ? quoted(recall.answer.trim()) : "";
  const team = recall.teamAnswer?.trim() ? quoted(recall.teamAnswer.trim()) : "";
  if (!own && !team) return null;
  const room = maxChars - 400;
  const ownRoom = team ? Math.max(Math.floor(room * 0.6), room - team.length) : room;
  const ownText = clip(own, ownRoom);
  const teamText = clip(team, Math.max(0, room - ownText.length));
  const parts = [
    "<memory_recall>",
    "What your long-term memory (MemoryBear) recalls about this message. It can be incomplete or out of date: STATE.md and what the user says now win over it. Use it quietly; do not mention this block.",
    ...(ownText ? [`Your memory:\n${ownText}`] : []),
    ...(teamText
      ? [`Shared team rules (not your own history):\n${teamText}`]
      : []),
    "</memory_recall>",
  ];
  return parts.join("\n");
}

/**
 * Acknowledgements and go-aheads that carry nothing to look up, folded
 * (lower case, Turkish letters to ASCII, punctuation and emoji dropped).
 */
const NOISE = new Set([
  "ok",
  "okay",
  "okey",
  "oki",
  "k",
  "yes",
  "no",
  "yep",
  "yup",
  "nope",
  "sure",
  "done",
  "go",
  "go on",
  "go ahead",
  "continue",
  "next",
  "thanks",
  "thank you",
  "thx",
  "ty",
  "cool",
  "nice",
  "great",
  "good",
  "fine",
  "right",
  "got it",
  "evet",
  "hayir",
  "yok",
  "var",
  "tamam",
  "tamamdir",
  "tmm",
  "tm",
  "olur",
  "peki",
  "onay",
  "onayla",
  "onayliyorum",
  "onaylandi",
  "devam",
  "devam et",
  "devam edelim",
  "basla",
  "baslat",
  "basla bakalim",
  "tesekkurler",
  "tesekkur ederim",
  "sag ol",
  "sagol",
  "sag olun",
  "eyvallah",
  "super",
  "harika",
  "guzel",
  "anladim",
  "aynen",
  "olsun",
  "hadi",
  "yap",
  "yapalim",
]);

function fold(text: string): string {
  return text
    .toLocaleLowerCase("tr")
    .replace(/[çğıöşü]/g, (letter) => "cgiosu"["çğıöşü".indexOf(letter)])
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}#]+/gu, " ")
    .trim();
}

/**
 * Whether a message is worth a recall: not empty, not a raw slash command
 * (it owns its arguments) and not a bare acknowledgement like "ok",
 * "tamam" or "👍", which would only pull in unrelated memory.
 */
export function recallable(query: string): boolean {
  const text = query.trim();
  if (!text || text.startsWith("/")) return false;
  const folded = fold(text);
  if (!folded || NOISE.has(folded)) return false;
  // Under 3 meaningful characters is never a question ("PR #130" is 6).
  return folded.replace(/\s/g, "").length >= 3;
}

/**
 * The `<memory_recall>` block for an Irgat's turn, or null when MemoryBear is
 * off, has nothing, is slow or fails. Never throws.
 */
export async function recallForIrgatTurn(args: {
  irgatId: string;
  irgatName: string;
  query: string;
}): Promise<string | null> {
  try {
    if (!recallable(args.query) || !irgatUsesMemoryBear(args.irgatId))
      return null;
    const settings = await memoryBearSettingsCached();
    if (!settings?.enabled || !settings.autoRecall) return null;
    const recall = await withTimeout(
      recallMemoryBear({
        ...args,
        // Each Irgat recalls only its own memory; the team's rules already
        // reach every turn through <team_memory>.
        includeTeam: false,
        timeoutMs: AUTO_RECALL_TIMEOUT_MS,
        auto: true,
      }),
      AUTO_RECALL_TIMEOUT_MS + 500,
    );
    return recall ? formatMemoryRecall(recall) : null;
  } catch {
    return null;
  }
}

/** `memory.search`'s MemoryBear part: null when it is off, an error when unreachable. */
export async function searchMemoryBear(args: {
  irgatId: string;
  irgatName: string;
  query: string;
  deep: boolean;
  /** The shared team memory instead of the Irgat's own. */
  team?: boolean;
}): Promise<
  | { answer: string | null; teamAnswer: string | null; items: MemoryBearRecallItem[] }
  | { error: string }
  | null
> {
  const settings = await memoryBearSettingsCached();
  if (!settings?.enabled || !args.query.trim()) return null;
  // The team's memory is everyone's; a repo specialist has none of its own.
  if (!args.team && !irgatUsesMemoryBear(args.irgatId)) return null;
  try {
    const recall = await recallMemoryBear({
      irgatId: args.irgatId,
      irgatName: args.irgatName,
      query: args.query,
      includeTeam: args.team === true,
      teamOnly: args.team === true,
      strategy: args.deep ? "deep" : "normal",
      timeoutMs: SEARCH_TIMEOUT_MS,
    });
    // A team search reports only the team's memory, never the Irgat's own.
    return args.team
      ? {
          answer: null,
          teamAnswer: recall.teamAnswer,
          items: recall.items.filter((item) => item.source === "team"),
        }
      : { answer: recall.answer, teamAnswer: null, items: recall.items };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

const REACTION_ONLY = /^\s*<reaction>[^<]{1,16}<\/reaction>\s*$/;

/** Whether a reply says anything worth remembering. */
export function worthIngesting(reply: string): boolean {
  const text = reply.trim();
  return !!text && !REACTION_ONLY.test(text) && !isProviderFailureText(text);
}

/**
 * Writes a settled Irgat turn into its MemoryBear memory in the background.
 * Skips empty, reaction-only and failed replies; never throws.
 */
export async function ingestIrgatTurn(args: {
  irgatId: string;
  irgatName: string;
  sessionId: string;
  userText: string;
  assistantText: string;
  toolSummary?: string;
}): Promise<void> {
  try {
    if (!worthIngesting(args.assistantText)) return;
    if (!irgatUsesMemoryBear(args.irgatId)) return;
    const user = args.userText.trim();
    // A bare "tamam" or "devam" turn is not worth a write, which costs far
    // more on the server than a recall; reports with no user text still go.
    if (user && !user.startsWith("/") && !recallable(user)) return;
    const settings = await memoryBearSettingsCached();
    if (!settings?.enabled || !settings.autoIngest) return;
    const now = new Date().toISOString();
    const reply = args.toolSummary?.trim()
      ? `${args.assistantText.trim()}\n\n(Tools used: ${args.toolSummary.trim()})`
      : args.assistantText.trim();
    // MemoryBear only queues extraction tasks for `user` messages, so a
    // standalone habit or wake-up report goes as a `user` entry instead of
    // being dropped with 0 queued tasks.
    const hasUser = !!user && !user.startsWith("/");
    await ingestMemoryBear({
      irgatId: args.irgatId,
      irgatName: args.irgatName,
      conversationId: args.sessionId,
      messages: hasUser
        ? [
            { role: "user", content: user, dialogAt: now },
            { role: "assistant", content: reply, dialogAt: now },
          ]
        : [{ role: "user", content: reply, dialogAt: now }],
    });
  } catch {
    // Memory is best effort; the chat already has the turn.
  }
}

/**
 * A team memory change (`memory.add/replace/remove {"team":true}`), already
 * worded as a rule, mirrored into MemoryBear's shared `irgat:team` so the two
 * never drift apart. Never throws.
 */
export async function rememberTeamFact(args: {
  irgatId: string;
  irgatName: string;
  fact: string;
}): Promise<void> {
  try {
    const fact = args.fact.trim();
    if (!fact) return;
    const settings = await memoryBearSettingsCached();
    if (!settings?.enabled || !settings.autoIngest) return;
    await ingestMemoryBear({
      irgatId: args.irgatId,
      irgatName: args.irgatName,
      conversationId: "team-memory",
      messages: [{ role: "user", content: fact }],
      team: true,
    });
  } catch {
    // Local team memory already has it.
  }
}

/**
 * A habit's posted report, remembered in its own conversation so it never
 * mixes into the Irgat's chat history.
 */
export function ingestHabitReport(args: {
  irgatId: string;
  irgatName: string;
  habitId: string;
  habitName: string;
  report: string;
}): Promise<void> {
  return ingestIrgatTurn({
    irgatId: args.irgatId,
    irgatName: args.irgatName,
    sessionId: `habit:${args.habitId}`,
    userText: "",
    assistantText: `Report from my habit "${args.habitName}":\n${args.report}`,
  });
}
