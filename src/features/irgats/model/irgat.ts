import { projectKey, projectName } from "../../../shared/lib/paths";
import { readStoredJson, writeStoredJson } from "../../../shared/lib/safeStorage";
import { snapshotView } from "../../../shared/lib/snapshotView";
import {
  loadTabGroupColors,
  loadTabGroupCustomColors,
  loadTabGroupLabels,
  loadTabGroupMascots,
  resolveTabGroupColor,
  resolveTabGroupLabel,
  resolveTabGroupMascot,
  TAB_GROUP_COLORS,
} from "../../workspace/model/tabGroups";
import {
  hasPendingApproval,
  HARNESSES,
  RUNTIME_MODES,
  type Block,
  type HarnessId,
  type RuntimeMode,
  type Session,
} from "../../sessions/model/session";
import {
  PROJECT_MASCOTS,
  projectMascot,
} from "../../projects/model/projectMascots";
import { invoke } from "@tauri-apps/api/core";
import { removeIrgatBackground } from "./irgatBackground";
import { parseIrgatRules, type IrgatRules } from "./irgatRules";
import { loadTeamRules } from "./teamRules";
import { collectRailProjects, loadRecents } from "../../projects/model/recents";

/** The project palette's colors, plus indigo for a Irgat's ninth preset. */
export const IRGAT_COLORS = [
  ...TAB_GROUP_COLORS.slice(1),
  "hsl(245 75% 65%)",
] as const;

/**
 * A Irgat is a long-lived agent of its own: a name, a mascot and a color, its
 * conversations and the projects it works on. It is not tied to any one of
 * them; it lives on the rail beside the projects and can be given more.
 */
export type Irgat = {
  id: string;
  /** Its conversation; absent until it is first opened. */
  sessionId?: string;
  /** Independent conversations sharing this Irgat’s soul, memory and habits. */
  childSessionIds?: string[];
  /** Finished child chats, kept off its rail list but still its own. */
  archivedChildSessionIds?: string[];
  /** Model its new chats, habits, task wake-ups and group seats use. */
  defaultChoice?: IrgatChoice;
  chatsCollapsed?: boolean;
  /** Replaces the mascot's own name. */
  name?: string;
  /**
   * What it can do, in short phrases ("summarize mail", "deploy the site"):
   * its entry in the catalog other Irgats pick from when they hand work on.
   */
  abilities?: string[];
  mascot: string;
  color: string;
  /** Project folders it works on, in the order they were added. */
  projects: string[];
  /** New sessions appear in the project sidebar unless turned off. */
  showStartedSessionsInSidebar?: boolean;
  /** Files the sessions it starts into a sidebar folder named after it. */
  useSidebarFolders?: boolean;
  /**
   * Paused by the user: its habits and their triggers wait until it is
   * resumed. Its chat still answers; a habit run by hand still runs.
   */
  paused?: boolean;
  /** How it answers its agents' approvals, per kind of step. */
  rules?: IrgatRules;
  /** Which mailboxes it may read and draft in; every one until it is given a policy. */
  mailAccess?: IrgatMailAccess;
  /**
   * Whether it hears about the user's server, site, deploy and payment tools.
   * Unset: the main assistant and Irgats with no projects do, project
   * specialists do not (see `irgatToolsAccess`).
   */
  toolsAccess?: IrgatToolsAccess;
  /**
   * May use the server and account tools (tools.*, servers.*). Unset: on for
   * an Irgat with no projects (ops), off for a project specialist.
   */
  allowTools?: boolean;
  /** May read and add to the Feed (feed.*) without being its collector. */
  allowFeed?: boolean;
  /**
   * Keeps its own long-term memory in MemoryBear. Unset: the main assistant
   * and Irgats with no projects do, project specialists do not (see
   * `irgatMemoryBearOn`).
   */
  memoryBear?: boolean;
  /** May read and change the user's Apple Reminders (reminders.*); Asistan always may. */
  allowReminders?: boolean;
  /**
   * Which Vault secrets it may use: all, none, or these names (without
   * case). Unset: the whole Vault only with the server and account tools.
   */
  secretAccess?: IrgatSecretAccess;
  /** May fill the user's 1Password logins. Unset: follows the server and account tools. */
  allowOnePassword?: boolean;
  /** Says hello in its chat once it is first open; cleared once it has. */
  introduce?: boolean;
  /** Superseded by SOUL.md; only read once, to seed it. */
  instructions?: string;
  /**
   * From when each project had its own Irgat: the project whose agent folder
   * it inherits. The folder moves under its id the first time it is read.
   */
  legacyProject?: string;
};

/**
 * Which of the user's mailboxes an Irgat may reach. The app enforces it in
 * Rust, whatever any prompt says, and the Mail page reads it to offer only
 * Irgats that can open the thread at hand.
 */
export type IrgatMailAccess =
  | { mode: "all" }
  | { mode: "none" }
  | { mode: "selected"; accounts: string[] };

const ROSTER_KEY = "irgat:irgat-roster";
const IRGATS_CHANGED = "irgat:irgats-changed";
export const HANDED_KEY = "irgat:irgat-handed";

/** Storage from when each project had one Irgat, keyed by project. */
const LEGACY_AGENTS_KEY = "irgat:irgats";
const LEGACY_PROFILES_KEY = "irgat:irgat-profiles";
/** And from before Irgats had their name. */
const LEGACY_KEYS: [string, string][] = [
  ["irgat:project-agents", LEGACY_AGENTS_KEY],
  ["irgat:project-agent-profiles", LEGACY_PROFILES_KEY],
  ["irgat:project-agent-handed", HANDED_KEY],
];

function readJson(key: string): unknown {
  return readStoredJson(key);
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

let migrated = false;

/**
 * Turns each project's Irgat into one of its own that works on that project,
 * keeping its conversation, name and look. One never claimed is dropped.
 */
export function migrateLegacyIrgatStorage(): void {
  if (migrated) return;
  migrated = true;
  try {
    for (const [legacy, key] of LEGACY_KEYS) {
      const value = localStorage.getItem(legacy);
      if (value == null) continue;
      if (localStorage.getItem(key) == null) localStorage.setItem(key, value);
      localStorage.removeItem?.(legacy);
    }
    if (localStorage.getItem(ROSTER_KEY) != null) return;
    const agents = record(readJson(LEGACY_AGENTS_KEY));
    const profiles = record(readJson(LEGACY_PROFILES_KEY));
    const mascots = loadTabGroupMascots();
    const colors = loadTabGroupColors();
    const customColors = loadTabGroupCustomColors();
    const roster: Irgat[] = [];
    for (const project of new Set([
      ...Object.keys(agents),
      ...Object.keys(profiles),
    ])) {
      const sessionId = agents[project];
      const profile = record(profiles[project]);
      if (typeof sessionId !== "string" && profile.claim !== "claimed")
        continue;
      const seed = projectName(project);
      roster.push({
        id: newIrgatId(),
        ...(typeof sessionId === "string" ? { sessionId } : {}),
        ...(typeof profile.name === "string" && profile.name.trim()
          ? { name: profile.name }
          : {}),
        mascot: projectMascot(seed, resolveTabGroupMascot(project, mascots))
          .name,
        color: resolveTabGroupColor(project, colors, customColors, seed),
        projects: [project],
        ...(typeof profile.instructions === "string" &&
        profile.instructions.trim()
          ? { instructions: profile.instructions }
          : {}),
        legacyProject: project,
      });
    }
    localStorage.setItem(ROSTER_KEY, JSON.stringify(roster));
    localStorage.removeItem?.(LEGACY_AGENTS_KEY);
    localStorage.removeItem?.(LEGACY_PROFILES_KEY);
  } catch {
    // Storage unavailable: there is nothing to move either.
  }
}

function newIrgatId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function withRules(rules: IrgatRules | undefined): { rules?: IrgatRules } {
  return rules ? { rules } : {};
}

/** At most this many abilities, each a short phrase. */
export const IRGAT_ABILITIES_MAX = 12;
export const IRGAT_ABILITY_MAX_CHARS = 80;

/**
 * Abilities as they are kept: one line each, trimmed, without repeats or
 * empties, and no more than the catalog shows.
 */
export function normalizeAbilities(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const ability = item
      .replace(/\s+/g, " ")
      .replace(/^[-*•]\s*/, "")
      .trim()
      .slice(0, IRGAT_ABILITY_MAX_CHARS)
      .trim();
    const key = ability.toLowerCase();
    if (!ability || seen.has(key)) continue;
    seen.add(key);
    result.push(ability);
    if (result.length >= IRGAT_ABILITIES_MAX) break;
  }
  return result;
}

function withAbilities(value: unknown): { abilities?: string[] } {
  const abilities = normalizeAbilities(value);
  return abilities.length ? { abilities } : {};
}

/**
 * A mailbox policy as it is kept: a mode the app knows, and each allowed
 * mailbox once, trimmed. Every mailbox is the absence of a policy, so it is
 * stored as none rather than as a list that would grow stale.
 */
export function parseMailAccess(value: unknown): IrgatMailAccess | undefined {
  const entry = record(value);
  const mode =
    typeof entry.mode === "string" ? entry.mode.trim().toLowerCase() : "";
  if (mode === "none") return { mode: "none" };
  if (mode !== "selected") return undefined;
  const seen = new Set<string>();
  const accounts: string[] = [];
  for (const account of Array.isArray(entry.accounts) ? entry.accounts : []) {
    if (typeof account !== "string") continue;
    const trimmed = account.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) continue;
    seen.add(key);
    accounts.push(trimmed);
  }
  return { mode: "selected", accounts };
}

function withMailAccess(
  mailAccess: IrgatMailAccess | undefined,
): { mailAccess?: IrgatMailAccess } {
  return mailAccess ? { mailAccess } : {};
}

export type IrgatToolsAccess = "all" | "none";

export type IrgatSecretAccess = "all" | "none" | string[];

/** Vault names kept on an Irgat, and the longest one. */
const SECRET_NAMES_MAX = 100;
const SECRET_NAME_MAX = 128;

export function parseSecretAccess(value: unknown): { secretAccess?: IrgatSecretAccess } {
  if (value === "all" || value === "none") return { secretAccess: value };
  if (!Array.isArray(value)) return {};
  const seen = new Map<string, string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const name = item.trim().slice(0, SECRET_NAME_MAX);
    if (name && !seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name);
  }
  return { secretAccess: [...seen.values()].slice(0, SECRET_NAMES_MAX) };
}

function parseToolsAccess(value: unknown): { toolsAccess?: IrgatToolsAccess } {
  return value === "all" || value === "none" ? { toolsAccess: value } : {};
}

function parseIrgat(value: unknown): Irgat | undefined {
  const entry = record(value);
  if (typeof entry.id !== "string" || !/^[A-Za-z0-9-]+$/.test(entry.id))
    return undefined;
  const text = (key: string) =>
    typeof entry[key] === "string" ? (entry[key] as string) : undefined;
  const sessionId = text("sessionId");
  const name = text("name");
  const instructions = text("instructions");
  const legacyProject = text("legacyProject");
  const children = sessionIdList(entry.childSessionIds, [sessionId]);
  const archived = sessionIdList(entry.archivedChildSessionIds, [
    sessionId,
    ...(children ?? []),
  ]);
  const defaultChoice = parseIrgatChoice(entry.defaultChoice);
  return {
    id: entry.id,
    ...(sessionId ? { sessionId } : {}),
    ...(children ? { childSessionIds: children } : {}),
    ...(archived?.length ? { archivedChildSessionIds: archived } : {}),
    ...(defaultChoice ? { defaultChoice } : {}),
    ...(name ? { name } : {}),
    ...withAbilities(entry.abilities),
    ...(typeof entry.chatsCollapsed === "boolean"
      ? { chatsCollapsed: entry.chatsCollapsed }
      : {}),
    mascot: text("mascot") ?? PROJECT_MASCOTS[0].name,
    color: text("color") ?? TAB_GROUP_COLORS[1],
    projects: Array.isArray(entry.projects)
      ? entry.projects.filter(
          (path): path is string => typeof path === "string" && !!path,
        )
      : [],
    ...(typeof entry.showStartedSessionsInSidebar === "boolean"
      ? { showStartedSessionsInSidebar: entry.showStartedSessionsInSidebar }
      : {}),
    ...(entry.useSidebarFolders === true ? { useSidebarFolders: true } : {}),
    ...(entry.paused === true ? { paused: true } : {}),
    ...withRules(parseIrgatRules(entry.rules)),
    ...withMailAccess(parseMailAccess(entry.mailAccess)),
    ...parseToolsAccess(entry.toolsAccess),
    ...(typeof entry.allowTools === "boolean" ? { allowTools: entry.allowTools } : {}),
    ...(typeof entry.allowFeed === "boolean" ? { allowFeed: entry.allowFeed } : {}),
    ...(typeof entry.memoryBear === "boolean" ? { memoryBear: entry.memoryBear } : {}),
    ...(typeof entry.allowReminders === "boolean" ? { allowReminders: entry.allowReminders } : {}),
    ...parseSecretAccess(entry.secretAccess),
    ...(typeof entry.allowOnePassword === "boolean"
      ? { allowOnePassword: entry.allowOnePassword }
      : {}),
    ...(entry.introduce === true ? { introduce: true } : {}),
    ...(instructions ? { instructions } : {}),
    ...(legacyProject ? { legacyProject } : {}),
  };
}

/** Every Irgat, in the order the rail shows them. */
export function listIrgats(): Irgat[] {
  return readRoster().roster.map((irgat) => ({ ...irgat }));
}

type RosterRead = {
  raw: string | null;
  roster: Irgat[];
  /** Session id -> first Irgat (roster order) owning it; built on first use. */
  bySession?: Map<string, Irgat>;
};

let rosterRead: RosterRead | undefined;

/** The parsed roster, shared: callers must copy before handing it out. */
function readRoster(): RosterRead {
  migrateLegacyIrgatStorage();
  // Asked for on every session of every list, many times a second while a
  // chat streams: the stored text is parsed once and reused until it changes.
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(ROSTER_KEY);
  } catch {
    raw = null;
  }
  if (raw !== null && rosterRead?.raw === raw) return rosterRead;
  const parsed = readJson(ROSTER_KEY);
  const roster = Array.isArray(parsed)
    ? parsed.flatMap((entry) => parseIrgat(entry) ?? [])
    : [];
  const read: RosterRead = { raw, roster };
  rosterRead = raw === null ? undefined : read;
  return read;
}

function saveRoster(roster: readonly Irgat[]): void {
  try {
    writeStoredJson(ROSTER_KEY, roster, { backup: true });
  } catch {
    return;
  }
  window.dispatchEvent(new CustomEvent(IRGATS_CHANGED));
}

export function findIrgat(id: string): Irgat | undefined {
  return listIrgats().find((irgat) => irgat.id === id);
}

/** Pauses or resumes everything the Irgat does on its own. */
export function setIrgatPaused(id: string, paused: boolean): void {
  updateIrgat(id, ({ paused: _, ...irgat }) =>
    paused ? { ...irgat, paused: true } : irgat,
  );
}

/** The Irgat whose conversation this is. */
export function irgatForSession(sessionId: string): Irgat | undefined {
  const read = readRoster();
  if (!read.bySession) {
    const bySession = new Map<string, Irgat>();
    for (const irgat of read.roster)
      for (const id of irgatSessionIds(irgat))
        if (!bySession.has(id)) bySession.set(id, irgat);
    read.bySession = bySession;
  }
  const irgat = read.bySession.get(sessionId);
  return irgat ? { ...irgat } : undefined;
}

/** Every chat of the Irgat, archived ones included. */
export function irgatSessionIds(
  irgat: Pick<Irgat, "sessionId" | "childSessionIds" | "archivedChildSessionIds">,
): string[] {
  return [
    ...irgatActiveSessionIds(irgat),
    ...(irgat.archivedChildSessionIds ?? []),
  ];
}

/** Its main chat and the child chats still on its rail list. */
export function irgatActiveSessionIds(
  irgat: Pick<Irgat, "sessionId" | "childSessionIds">,
): string[] {
  return [
    ...(irgat.sessionId ? [irgat.sessionId] : []),
    ...(irgat.childSessionIds ?? []),
  ];
}

/**
 * The Irgat whose chat started an `app-<caller>-<request>` session, nested
 * up to 8 deep (`app-app-<caller>-<r1>-<r2>`). At each hop the longest chat
 * id wins, so `chat-1` never shadows `chat-1-x`.
 */
export function irgatThatStarted(
  sessionId: string,
  irgats: readonly Irgat[] = listIrgats(),
): Irgat | undefined {
  let cursor = sessionId.split("#")[0];
  for (let hop = 0; hop < 8 && cursor.startsWith("app-"); hop++) {
    const rest = cursor.slice("app-".length);
    let best: { irgat: Irgat; length: number } | undefined;
    for (const irgat of irgats)
      for (const owned of irgatSessionIds(irgat))
        if (
          rest.length > owned.length &&
          rest.startsWith(owned) &&
          rest[owned.length] === "-" &&
          owned.length > (best?.length ?? -1)
        )
          best = { irgat, length: owned.length };
    if (best) return best.irgat;
    cursor = rest;
  }
  return undefined;
}

/**
 * Sessions an Irgat starts stay out of the project sidebar unless it is told
 * to show them: they live under the Irgat, so the sidebar stays uncluttered.
 */
export function irgatShowsStartedSessions(
  irgat: Pick<Irgat, "showStartedSessionsInSidebar">,
): boolean {
  return irgat.showStartedSessionsInSidebar === true;
}

/**
 * A session saved as hidden stays out of the sidebar only while the Irgat
 * that started it still says so; one whose Irgat is gone keeps its flag.
 */
export function hiddenFromSidebar(
  session: { id: string; sidebarHidden?: boolean },
  irgats?: readonly Irgat[],
): boolean {
  if (!session.sidebarHidden) return false;
  const irgat = irgatThatStarted(session.id, irgats);
  return !irgat || !irgatShowsStartedSessions(irgat);
}

export function isIrgatSession(sessionId: string): boolean {
  return !!irgatForSession(sessionId);
}

/**
 * The mascot and color the next Irgat gets: ones the others are not using yet,
 * where any are left.
 */
export function nextIrgatLook(
  roster: readonly Pick<Irgat, "mascot" | "color">[] = listIrgats(),
): { mascot: string; color: string } {
  const mascots = new Set(roster.map((irgat) => irgat.mascot));
  const colors = new Set(roster.map((irgat) => irgat.color));
  const palette = IRGAT_COLORS;
  return {
    mascot: (
      PROJECT_MASCOTS.find((mascot) => !mascots.has(mascot.name)) ??
      PROJECT_MASCOTS[roster.length % PROJECT_MASCOTS.length]
    ).name,
    color:
      palette.find((color) => !colors.has(color)) ??
      palette[roster.length % palette.length],
  };
}

/** A new Irgat with the next look, starting with the projects given, if any. */
export function createIrgat(projects: readonly string[] = []): Irgat {
  const roster = listIrgats();
  const defaults = loadTeamRules().newIrgatDefaults;
  const irgat: Irgat = {
    id: newIrgatId(),
    ...nextIrgatLook(roster),
    projects: uniqueProjects(projects),
    introduce: true,
    ...(defaults.defaultPermission === "allow"
      ? {
          rules: {
            execute: "allow",
            edit: "allow",
            read: "allow",
            other: "allow",
          },
        }
      : {}),
    ...(typeof defaults.allowTools === "boolean"
      ? { allowTools: defaults.allowTools }
      : {}),
    ...(typeof defaults.allowFeed === "boolean"
      ? { allowFeed: defaults.allowFeed }
      : {}),
    ...(typeof defaults.allowReminders === "boolean"
      ? { allowReminders: defaults.allowReminders }
      : {}),
  };
  saveRoster([...roster, irgat]);
  return irgat;
}

const INTRO_DISMISSED_KEY = "irgat:irgat-intro-dismissed";

/** Whether the user passed on the intro that meets them before any Irgat. */
export function irgatIntroDismissed(): boolean {
  try {
    return localStorage.getItem(INTRO_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function dismissIrgatIntro(): void {
  try {
    localStorage.setItem(INTRO_DISMISSED_KEY, "1");
  } catch {
    // It shows again next launch; harmless.
  }
  window.dispatchEvent(new CustomEvent(IRGATS_CHANGED));
}

const OPEN_IRGAT_KEY = "irgat:open-irgat";

/** The Irgat whose conversation was open, so the next launch reopens it. */
export function loadOpenIrgat(): string | undefined {
  try {
    return localStorage.getItem(OPEN_IRGAT_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

export function saveOpenIrgat(irgatId: string | undefined): void {
  try {
    if (irgatId) localStorage.setItem(OPEN_IRGAT_KEY, irgatId);
    else localStorage.removeItem(OPEN_IRGAT_KEY);
  } catch {
    // The next launch opens the workspace instead; harmless.
  }
}

function uniqueProjects(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  return paths.filter((path) => {
    const key = projectKey(path);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Discover sidebar projects without granting access or changing assignments. */
export function irgatKnownProjects(irgat: Pick<Irgat, "projects">, currentCwd: string): string[] {
  return uniqueProjects([
    ...irgat.projects,
    ...[...collectRailProjects(loadRecents(), currentCwd).values()].map((project) => project.path),
  ]);
}

export function updateIrgat(
  id: string,
  change: (irgat: Irgat) => Irgat,
): Irgat | undefined {
  const roster = listIrgats();
  const index = roster.findIndex((irgat) => irgat.id === id);
  if (index < 0) return undefined;
  const next = change(roster[index]);
  if (!next.name?.trim()) delete next.name;
  if (!next.instructions?.trim()) delete next.instructions;
  next.projects = uniqueProjects(next.projects);
  roster[index] = next;
  saveRoster(roster);
  return next;
}

/** Forgets the Irgat and its background. Its folder of files stays on disk. */
export function removeIrgat(id: string): void {
  const target = findIrgat(id);
  const sessionIds = target ? irgatSessionIds(target) : [];
  // Its chats, and the ones they started, fail closed in Rust: no project,
  // tool or mailbox. Deleting their entries would let them run as plain
  // chats with every mailbox.
  if (sessionIds.length) {
    void Promise.resolve()
      .then(() =>
        invoke("mail_sync_access", {
          entries: Object.fromEntries(
            sessionIds.map((sessionId) => [sessionId, { mode: "none", accounts: [] }]),
          ),
        }),
      )
      .catch(() => {});
    for (const sessionId of sessionIds)
      void Promise.resolve()
        .then(() =>
          invoke("irgat_scope_set_session", {
            sessionId,
            scope: {
              irgatId: id,
              isChief: false,
              projects: [],
              allowTools: false,
              allowFeed: false,
              allowReminders: false,
              updatedAtMs: 0,
            },
          }),
        )
        .catch(() => {});
  }
  removeIrgatBackground(id);
  // Its MemoryBear end user leaves the backend's cache; memories stay on the server.
  void Promise.resolve()
    .then(() => invoke("memory_bear_forget_irgat", { irgatId: id }))
    .catch(() => {});
  saveRoster(listIrgats().filter((irgat) => irgat.id !== id));
}

export function reorderIrgats(ids: readonly string[]): void {
  const roster = listIrgats();
  const order = new Map(ids.map((id, index) => [id, index]));
  saveRoster(
    [...roster].sort(
      (a, b) =>
        (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
        (order.get(b.id) ?? Number.MAX_SAFE_INTEGER),
    ),
  );
}

export function saveIrgatSessionId(irgatId: string, sessionId: string): void {
  updateIrgat(irgatId, (irgat) => ({ ...irgat, sessionId }));
}

export function saveIrgatName(irgatId: string, name: string): void {
  updateIrgat(irgatId, (irgat) => ({ ...irgat, name }));
}

/** Replaces what the Irgat says it can do; an empty list clears it. */
export function saveIrgatAbilities(
  irgatId: string,
  abilities: readonly string[],
): Irgat | undefined {
  return updateIrgat(irgatId, ({ abilities: _, ...irgat }) => ({
    ...irgat,
    ...withAbilities(abilities),
  }));
}

export function saveIrgatMascot(irgatId: string, mascot: string): void {
  updateIrgat(irgatId, (irgat) => ({ ...irgat, mascot }));
}

/** The mailbox policy it is under; every mailbox until it is given one. */
export function irgatMailAccess(
  irgat: Pick<Irgat, "mailAccess"> | undefined,
): IrgatMailAccess {
  return irgat?.mailAccess ?? { mode: "all" };
}

/** Whether it may read and draft in `account`, by id or by address. */
export function irgatCanAccessMailbox(
  irgat: Pick<Irgat, "mailAccess"> | undefined,
  account: string,
): boolean {
  const access = irgatMailAccess(irgat);
  if (access.mode === "all") return true;
  if (access.mode === "none") return false;
  const key = account.trim().toLowerCase();
  return (
    !!key && access.accounts.some((allowed) => allowed.toLowerCase() === key)
  );
}

/** Sets which mailboxes it may reach; Rust enforces it on its next turn. */
export function saveIrgatMailAccess(
  irgatId: string,
  mailAccess: IrgatMailAccess,
): void {
  updateIrgat(irgatId, ({ mailAccess: _, ...irgat }) => ({
    ...irgat,
    ...withMailAccess(parseMailAccess(mailAccess)),
  }));
}

/** Turns its server and tool access on or off; read on its next turn. */
export function saveIrgatToolsAccess(
  irgatId: string,
  toolsAccess: IrgatToolsAccess,
): void {
  updateIrgat(irgatId, (irgat) => ({
    ...irgat,
    toolsAccess,
    allowTools: toolsAccess === "all",
  }));
}

export function addIrgatProject(irgatId: string, path: string): void {
  updateIrgat(irgatId, (irgat) => ({
    ...irgat,
    projects: [...irgat.projects, path],
  }));
}

export function removeIrgatProject(irgatId: string, path: string): void {
  const key = projectKey(path);
  updateIrgat(irgatId, (irgat) => ({
    ...irgat,
    projects: irgat.projects.filter((project) => projectKey(project) !== key),
  }));
}

/** Whether the Irgat has been given this project. */
export function irgatWorksOn(irgat: Pick<Irgat, "projects">, path: string) {
  const key = projectKey(path);
  return irgat.projects.some((project) => projectKey(project) === key);
}

export function subscribeIrgats(onChange: () => void): () => void {
  window.addEventListener(IRGATS_CHANGED, onChange);
  return () => window.removeEventListener(IRGATS_CHANGED, onChange);
}

/**
 * Snapshot for `useSyncExternalStore`; stable while storage is unchanged.
 * Project labels are part of it, since a Irgat's look names its projects.
 */
export function irgatsSnapshot(): string {
  migrateLegacyIrgatStorage();
  try {
    return `${localStorage.getItem(ROSTER_KEY) ?? ""}|${JSON.stringify(
      loadTabGroupLabels(),
    )}|${irgatIntroDismissed()}`;
  } catch {
    return "";
  }
}

/**
 * The roster as of {@link irgatsSnapshot}, for `useSyncExternalStore`. A new
 * list whenever the roster or a project label changes; never mutate it.
 */
export const irgatsView: () => readonly Irgat[] = snapshotView(
  irgatsSnapshot,
  listIrgats,
);

/** Mascots whose Irgat name is shorter than the mascot's. */
const IRGAT_NAME: Record<string, string> = { mushroom: "Shroom" };

/** The name a Irgat goes by until the user names it: "IrgatCrab", "IrgatShroom". */
export function defaultIrgatName(mascot: string): string {
  return `Irgat${IRGAT_NAME[mascot] ?? mascot.charAt(0).toUpperCase() + mascot.slice(1)}`;
}

/** One project a Irgat works on, as the rail labels it. */
export type IrgatProject = { path: string; name: string };

export type IrgatLook = {
  /** The user's name for it, or its default: "IrgatInvader", "IrgatGhost". */
  name: string;
  mascot: string;
  color: string;
  projects: IrgatProject[];
  /** What it says it can do, for the catalog the others pick from. */
  abilities?: string[];
  /** Which mailboxes it may reach; every one until it is given a policy. */
  mailAccess?: IrgatMailAccess;
  /** Set only when the user chose; see `irgatToolsAccess`. */
  toolsAccess?: IrgatToolsAccess;
};

/** How a Irgat looks, and the projects it works on by their rail labels. */
export function irgatLook(irgat: Irgat): IrgatLook {
  const labels = loadTabGroupLabels();
  return {
    name: irgat.name?.trim() || defaultIrgatName(irgat.mascot),
    mascot: irgat.mascot,
    color: irgat.color,
    projects: irgat.projects.map((path) => ({
      path,
      name: resolveTabGroupLabel(projectKey(path), labels, projectName(path)),
    })),
    ...(irgat.abilities?.length ? { abilities: [...irgat.abilities] } : {}),
    ...(irgat.mailAccess ? { mailAccess: irgat.mailAccess } : {}),
    ...(irgat.toolsAccess ? { toolsAccess: irgat.toolsAccess } : {}),
  };
}

/** Its projects as a phrase: "app", "app and site", "app, site and api". */
export function irgatProjectsPhrase(projects: readonly IrgatProject[]): string {
  const names = projects.map((project) => project.name);
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** Plain one-line take on a step's title, for the Irgat's status. */
function plainLine(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:#{1,6}|>)\s*/gm, "")
    .replace(/[`*_]/g, "")
    .replace(/^\s*[-\d.]+\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** What the agent is doing right now, as the Irgats roster shows it. */
export type IrgatStatus = "working" | "needs-you" | "idle";

export type IrgatState = {
  status: IrgatStatus;
  /** Short present-tense note while working or waiting. */
  activity?: string;
};

export const IRGAT_STATUS_LABEL: Record<IrgatStatus, string> = {
  working: "Working",
  "needs-you": "Needs you",
  idle: "Idle",
};

/** The agent's state, with the step it is on or the call it is waiting for. */
export function irgatState(
  session: Pick<
    Session,
    "blocks" | "busy" | "pendingQuestion" | "worktreeRemoved" | "usageLimit"
  >,
): IrgatState {
  const { blocks, pendingQuestion: question } = session;
  if (!session.worktreeRemoved && question) {
    return {
      status: "needs-you",
      activity: question.title?.trim() || question.questions[0]?.prompt.trim(),
    };
  }
  if (!session.worktreeRemoved && hasPendingApproval(blocks)) {
    const approval = latest(
      blocks,
      (block) => !!block.approval && !block.approval.decided,
    );
    return {
      status: "needs-you",
      activity: approval?.tool?.title
        ? `Approve ${plainLine(approval.tool.title)}`
        : "Waiting for approval",
    };
  }
  if (!session.worktreeRemoved && session.usageLimit) {
    return { status: "needs-you", activity: "Usage limit reached" };
  }
  if (!session.busy) return { status: "idle" };
  const last = blocks[blocks.length - 1];
  if (last?.role === "assistant" && !last.tool && last.streaming) {
    return { status: "working", activity: "Writing a reply" };
  }
  // Only a step from the current turn says what it is doing now.
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block.role === "user") break;
    if (block.tool?.title) {
      return { status: "working", activity: plainLine(block.tool.title) };
    }
  }
  return { status: "working", activity: "Thinking" };
}

function latest(
  blocks: readonly Block[],
  match: (block: Block) => boolean,
): Block | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (match(blocks[i])) return blocks[i];
  }
  return undefined;
}

/** It has said hello, or the user spoke first: no introduction is due. */
export function markIrgatIntroduced(id: string): void {
  updateIrgat(id, ({ introduce: _, ...irgat }) => irgat);
}

// --- Per-Irgat default model and archived child chats -----------------------

/** The provider, model and effort an Irgat's new chats and runs start with. */
export type IrgatChoice = {
  harness: HarnessId;
  model: string;
  modelSettings?: Record<string, string>;
  runtimeMode?: RuntimeMode;
  providerAccountId?: string;
};

function sessionIdList(
  value: unknown,
  exclude: readonly (string | undefined)[],
): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return [
    ...new Set(
      value.filter(
        (id): id is string =>
          typeof id === "string" &&
          /^[A-Za-z0-9_-]{1,512}$/.test(id) &&
          !exclude.includes(id),
      ),
    ),
  ];
}

export function parseIrgatChoice(value: unknown): IrgatChoice | undefined {
  const entry = record(value);
  const harness = entry.harness;
  const model = typeof entry.model === "string" ? entry.model.trim() : "";
  if (!HARNESSES.includes(harness as HarnessId) || !model) return undefined;
  const settings = Object.entries(record(entry.modelSettings)).filter(
    (pair): pair is [string, string] => typeof pair[1] === "string",
  );
  const account =
    typeof entry.providerAccountId === "string"
      ? entry.providerAccountId.trim()
      : "";
  return {
    harness: harness as HarnessId,
    model,
    ...(settings.length ? { modelSettings: Object.fromEntries(settings) } : {}),
    ...(RUNTIME_MODES.includes(entry.runtimeMode as RuntimeMode)
      ? { runtimeMode: entry.runtimeMode as RuntimeMode }
      : {}),
    ...(account ? { providerAccountId: account } : {}),
  };
}

/** Sets the Irgat's default model; undefined goes back to following its chat. */
export function saveIrgatDefaultChoice(
  irgatId: string,
  choice: IrgatChoice | undefined,
): Irgat | undefined {
  const parsed = parseIrgatChoice(choice);
  return updateIrgat(irgatId, ({ defaultChoice: _, ...irgat }) =>
    parsed ? { ...irgat, defaultChoice: parsed } : irgat,
  );
}

/**
 * Keeps the Permissions picked in its Settings for what it starts next: the
 * default it has, if any. One that follows its chat already has it there.
 */
export function saveIrgatRuntimeMode(irgatId: string, runtimeMode: RuntimeMode): Irgat | undefined {
  const choice = findIrgat(irgatId)?.defaultChoice;
  return choice ? saveIrgatDefaultChoice(irgatId, { ...choice, runtimeMode }) : undefined;
}

/**
 * What a new chat or run of this Irgat starts with: its default model when it
 * has one, else the chat it starts from. Effort and account carry over from
 * that chat only when it runs the same provider and model.
 */
export function resolveIrgatChoice(
  irgat: Pick<Irgat, "defaultChoice"> | undefined,
  fallback: Pick<
    Session,
    "harness" | "model" | "modelSettings" | "runtimeMode" | "providerAccountId"
  >,
): Required<Pick<IrgatChoice, "harness" | "model" | "runtimeMode">> &
  Pick<IrgatChoice, "modelSettings" | "providerAccountId"> {
  const choice = irgat?.defaultChoice;
  if (!choice)
    return {
      harness: fallback.harness,
      model: fallback.model,
      modelSettings: fallback.modelSettings,
      runtimeMode: fallback.runtimeMode,
      ...(fallback.providerAccountId
        ? { providerAccountId: fallback.providerAccountId }
        : {}),
    };
  const sameHarness = choice.harness === fallback.harness;
  const sameModel = sameHarness && choice.model === fallback.model;
  const account =
    choice.providerAccountId ??
    (sameHarness ? fallback.providerAccountId : undefined);
  return {
    harness: choice.harness,
    model: choice.model,
    modelSettings:
      choice.modelSettings ?? (sameModel ? fallback.modelSettings : undefined),
    runtimeMode: choice.runtimeMode ?? fallback.runtimeMode,
    ...(account ? { providerAccountId: account } : {}),
  };
}

/** Moves a finished child chat off the rail list; it stays the Irgat's. */
export function archiveIrgatChildSession(
  irgatId: string,
  sessionId: string,
): Irgat | undefined {
  if (!findIrgat(irgatId)?.childSessionIds?.includes(sessionId))
    return undefined;
  return updateIrgat(irgatId, (irgat) => ({
    ...irgat,
    childSessionIds: (irgat.childSessionIds ?? []).filter(
      (id) => id !== sessionId,
    ),
    archivedChildSessionIds: [
      ...(irgat.archivedChildSessionIds ?? []).filter((id) => id !== sessionId),
      sessionId,
    ],
  }));
}

/** Puts an archived child chat back on the rail list. */
export function unarchiveIrgatChildSession(
  irgatId: string,
  sessionId: string,
): Irgat | undefined {
  if (!findIrgat(irgatId)?.archivedChildSessionIds?.includes(sessionId))
    return undefined;
  return updateIrgat(irgatId, ({ archivedChildSessionIds, ...irgat }) => {
    const archived = (archivedChildSessionIds ?? []).filter(
      (id) => id !== sessionId,
    );
    return {
      ...irgat,
      childSessionIds: [...(irgat.childSessionIds ?? []), sessionId],
      ...(archived.length ? { archivedChildSessionIds: archived } : {}),
    };
  });
}
