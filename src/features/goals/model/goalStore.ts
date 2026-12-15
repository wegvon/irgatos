import { useSyncExternalStore } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { HARNESSES, type HarnessId } from "../../sessions/model/session";
import { GOAL_TITLE_MAX, type Goal, type GoalLink, type GoalLinkRole } from "./goals";
import { MAX_CRITERIA, type CriterionVerdict, type GoalCriterion } from "./criteria";

const VERDICTS: readonly CriterionVerdict[] = ["met", "unmet", "unverified"];

function parseCriteria(value: unknown): GoalCriterion[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items: GoalCriterion[] = [];
  for (const item of value.slice(0, MAX_CRITERIA)) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const text = typeof raw.text === "string" ? raw.text.trim() : "";
    if (!text) continue;
    const verdict = VERDICTS.includes(raw.verdict as CriterionVerdict)
      ? (raw.verdict as CriterionVerdict)
      : undefined;
    const evidence = typeof raw.evidence === "string" ? raw.evidence : undefined;
    items.push({
      text,
      ...(verdict ? { verdict } : {}),
      ...(evidence ? { evidence } : {}),
    });
  }
  return items.length ? items : undefined;
}

/**
 * Goals, one list for every window. Writes go through here so every view
 * (Fleet, the chat's goal line) sees the same list. In the app they live in
 * `goals.json` on disk; browser previews and tests keep them in localStorage,
 * where the app also kept them before (WebKit's 5 MB quota ran out).
 */

const KEY = "irgatos.goals.v1";
const CHANGED = "irgat:goals-changed";
/** Finished goals beyond this many are forgotten, oldest first. */
const KEEP_DONE = 200;
const ROLES: readonly GoalLinkRole[] = ["main", "worker", "fork", "launched", "chat"];

type Listener = () => void;
const listeners = new Set<Listener>();
let cache: readonly Goal[] | null = null;
/** "local" in browsers, and in the app when the disk file cannot be read. */
let mode: "local" | "hydrating" | "disk" | null = null;
/** Saved before the disk copy arrived; merged into it. */
let editedEarly = false;
/** Ids of the localStorage list the early edits started from. */
let legacyIds = new Set<string>();
/** The newest list not yet on disk; older unsaved ones are skipped. */
let unsaved: string | null = null;
let writes: Promise<boolean> = Promise.resolve(true);
let hydration: Promise<void> | null = null;
/** Tags this window's writes, so it ignores its own change events. */
const ORIGIN = Math.random().toString(36).slice(2);

const notify = () => {
  for (const listener of listeners) listener();
};

function readLegacy(): Goal[] {
  try {
    return parseGoals(JSON.parse(localStorage.getItem(KEY) ?? "[]"));
  } catch {
    return [];
  }
}

function dropLegacy(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* nothing to free */
  }
}

/**
 * Writes the newest list to disk, one write at a time; resolves true once
 * this list (or a newer one) is saved. The old localStorage copy is removed
 * only after a write succeeds.
 */
function persist(goals: readonly Goal[]): Promise<boolean> {
  unsaved = JSON.stringify(goals);
  writes = writes.then(async () => {
    const json = unsaved;
    if (json === null) return true;
    unsaved = null;
    try {
      await invoke("goals_save", { json, origin: ORIGIN });
    } catch (error) {
      unsaved ??= json;
      console.warn("[goals] could not save goals", error);
      return false;
    }
    dropLegacy();
    return true;
  });
  return writes;
}

/** Another window saved: take its list unless this one has a newer save queued. */
async function reloadFromDisk(): Promise<void> {
  if (unsaved !== null) return;
  const raw = await invoke<string | null>("goals_load");
  if (raw == null || unsaved !== null) return;
  cache = pruneGoals(parseGoals(JSON.parse(raw)));
  notify();
}

async function hydrate(): Promise<void> {
  void listen<string | null>(CHANGED, (event) => {
    if (mode === "disk" && event.payload !== ORIGIN) void reloadFromDisk().catch(() => {});
  }).catch(() => {});
  let raw: string | null;
  try {
    raw = await invoke<string | null>("goals_load");
  } catch (error) {
    // Never overwrite a file we could not read; keep localStorage for this run.
    console.warn("[goals] could not read goals; using local storage", error);
    mode = "local";
    if (editedEarly) writeLocal(cache ?? []);
    return;
  }
  const local = cache ?? [];
  if (raw != null) {
    const disk = parseGoals(JSON.parse(raw));
    mode = "disk";
    if (!editedEarly) {
      cache = pruneGoals(disk);
      dropLegacy();
    } else {
      // Keep this run's edits, add what only the disk had, and do not bring
      // back goals deleted here.
      const have = new Set(local.map((goal) => goal.id));
      cache = pruneGoals([
        ...local,
        ...disk.filter((goal) => !have.has(goal.id) && !legacyIds.has(goal.id)),
      ]);
      void persist(cache);
    }
    notify();
    return;
  }
  mode = "disk";
  if (local.length || editedEarly) await persist(local);
}

/** The app's goals come from disk; start reading them once. */
function startHydration(): void {
  if (mode !== null) return;
  if (!isTauri()) {
    mode = "local";
    return;
  }
  mode = "hydrating";
  legacyIds = new Set((cache ?? []).map((goal) => goal.id));
  hydration = hydrate().catch((error: unknown) => {
    console.warn("[goals] could not load goals", error);
    mode = "local";
  });
}

function writeLocal(goals: readonly Goal[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(goals));
  } catch {
    // Storage full or unavailable: goals still work for this run.
  }
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseLink(value: unknown): GoalLink | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const sessionId = str(raw.sessionId);
  const harness = str(raw.harness) as HarnessId | undefined;
  if (!sessionId || !harness || !HARNESSES.includes(harness)) return null;
  const role = ROLES.includes(raw.role as GoalLinkRole)
    ? (raw.role as GoalLinkRole)
    : "chat";
  const branch = str(raw.branch);
  const lastStatus = str(raw.lastStatus);
  return {
    sessionId,
    role,
    addedAt: num(raw.addedAt) ?? 0,
    title: str(raw.title) ?? "",
    harness,
    workCwd: str(raw.workCwd) ?? "",
    ...(branch ? { branch } : {}),
    ...(lastStatus
      ? { lastStatus: lastStatus as GoalLink["lastStatus"] }
      : {}),
  };
}

export function parseGoals(value: unknown): Goal[] {
  if (!Array.isArray(value)) return [];
  const goals: Goal[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const id = str(raw.id);
    const cwd = str(raw.cwd);
    if (!id || !cwd || seen.has(id)) continue;
    seen.add(id);
    const links = Array.isArray(raw.links)
      ? raw.links.map(parseLink).filter((link): link is GoalLink => !!link)
      : [];
    const scope = str(raw.scope);
    const doneAt = num(raw.doneAt);
    const criteria = parseCriteria(raw.criteria);
    const criteriaAt = num(raw.criteriaAt);
    const criteriaFrom = str(raw.criteriaFrom);
    const checkedAt = num(raw.checkedAt);
    goals.push({
      id,
      title: (str(raw.title) ?? "").slice(0, GOAL_TITLE_MAX) || "Untitled goal",
      ...(raw.autoTitle === true ? { autoTitle: true } : {}),
      request: str(raw.request) ?? "",
      ...(scope ? { scope } : {}),
      cwd,
      createdAt: num(raw.createdAt) ?? 0,
      updatedAt: num(raw.updatedAt) ?? 0,
      ...(doneAt ? { doneAt } : {}),
      ...(criteria ? { criteria } : {}),
      ...(criteria && criteriaAt ? { criteriaAt } : {}),
      ...(criteria && criteriaFrom ? { criteriaFrom } : {}),
      ...(criteria && raw.criteriaEdited === true ? { criteriaEdited: true } : {}),
      ...(criteria && checkedAt ? { checkedAt } : {}),
      links,
    });
  }
  return goals;
}

/** Keep every open goal; drop the oldest finished ones past the cap. */
export function pruneGoals(goals: readonly Goal[]): readonly Goal[] {
  const done = goals.filter((goal) => goal.doneAt);
  if (done.length <= KEEP_DONE) return goals;
  const drop = new Set(
    [...done]
      .sort((a, b) => (a.doneAt ?? 0) - (b.doneAt ?? 0))
      .slice(0, done.length - KEEP_DONE)
      .map((goal) => goal.id),
  );
  return goals.filter((goal) => !drop.has(goal.id));
}

export function loadGoals(): readonly Goal[] {
  if (cache) return cache;
  // First paint shows the old localStorage list while the disk copy loads.
  cache = mode === "disk" ? [] : readLegacy();
  startHydration();
  return cache;
}

export function saveGoals(goals: readonly Goal[]): void {
  const next = pruneGoals(goals);
  if (next === cache) return;
  if (cache === null) loadGoals();
  cache = next;
  if (mode === "disk") void persist(next);
  else if (mode === "hydrating") editedEarly = true;
  else writeLocal(next);
  notify();
}

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  // Another window wrote the list.
  const onStorage = (event: StorageEvent) => {
    if (event.key !== KEY || mode !== "local") return;
    cache = null;
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function useGoals(): readonly Goal[] {
  return useSyncExternalStore(subscribe, loadGoals, loadGoals);
}

/** Change one goal; `undefined` from `change` removes it. */
export function updateGoal(
  goalId: string,
  change: (goal: Goal) => Goal | undefined,
): void {
  const goals = loadGoals();
  const index = goals.findIndex((goal) => goal.id === goalId);
  if (index < 0) return;
  const next = change(goals[index]);
  saveGoals(
    next
      ? goals.map((goal, at) =>
          at === index ? { ...next, updatedAt: Date.now() } : goal,
        )
      : goals.filter((_, at) => at !== index),
  );
}

export function renameGoal(goalId: string, title: string): void {
  const clean = title.replace(/\s+/g, " ").trim().slice(0, GOAL_TITLE_MAX);
  if (!clean) return;
  updateGoal(goalId, ({ autoTitle: _auto, ...goal }) => ({ ...goal, title: clean }));
}

export function setGoalScope(goalId: string, scope: string): void {
  const clean = scope.trim().slice(0, 2_000);
  updateGoal(goalId, (goal) => {
    const { scope: _old, ...rest } = goal;
    return clean ? { ...rest, scope: clean } : rest;
  });
}

export function setGoalDone(goalId: string, done: boolean): void {
  updateGoal(goalId, (goal) => {
    const { doneAt: _old, ...rest } = goal;
    return done ? { ...rest, doneAt: Date.now() } : rest;
  });
}

/**
 * The user's own criteria, one per line. They replace the agent's, clear old
 * verdicts, and reach the goal's chats on their next message.
 */
export function setGoalCriteria(goalId: string, lines: readonly string[]): void {
  const criteria = lines
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").trim())
    .filter(Boolean)
    .slice(0, MAX_CRITERIA)
    .map((text) => ({ text: text.slice(0, 300) }));
  updateGoal(goalId, (goal) => {
    const {
      criteria: _criteria,
      criteriaAt: _at,
      criteriaFrom: _from,
      criteriaEdited: _edited,
      checkedAt: _checked,
      ...rest
    } = goal;
    return criteria.length
      ? { ...rest, criteria, criteriaAt: Date.now(), criteriaEdited: true }
      : rest;
  });
}

/** Forget the goal; its conversations stay where they are. */
export function removeGoal(goalId: string): void {
  updateGoal(goalId, () => undefined);
}

/**
 * Put a conversation under a goal before its first message, so it joins that
 * goal instead of starting its own. Moves it out of any other goal.
 */
export function linkSessionToGoal(
  goalId: string,
  link: Omit<GoalLink, "addedAt"> & { addedAt?: number },
): void {
  const goals = loadGoals();
  if (!goals.some((goal) => goal.id === goalId)) return;
  const now = Date.now();
  saveGoals(
    goals
      .map((goal) => {
        const rest = goal.links.filter(
          (entry) => entry.sessionId !== link.sessionId,
        );
        if (goal.id !== goalId) {
          return rest.length === goal.links.length
            ? goal
            : { ...goal, links: rest, updatedAt: now };
        }
        return {
          ...goal,
          links: [...rest, { ...link, addedAt: link.addedAt ?? now }],
          updatedAt: now,
          ...(goal.doneAt ? { doneAt: undefined } : {}),
        };
      })
      // A goal left with no conversations was only ever this one's.
      .filter((goal) => goal.id === goalId || goal.links.length > 0),
  );
}

/** Resolves once the app's goals are read from disk and any migration is saved. */
export async function goalStoreReady(): Promise<void> {
  loadGoals();
  await hydration;
  await writes;
}

/** Test seam: forget the in-memory copy and how it was loaded. */
export function resetGoalCache(): void {
  cache = null;
  mode = null;
  editedEarly = false;
  legacyIds = new Set();
  unsaved = null;
  writes = Promise.resolve(true);
  hydration = null;
}
