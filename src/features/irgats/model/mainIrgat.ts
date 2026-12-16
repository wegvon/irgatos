import { readStoredJson, writeStoredJson } from "../../../shared/lib/safeStorage";
import { collectRailProjects, loadRecents } from "../../projects/model/recents";
import {
  addIrgatProject,
  createIrgat,
  findIrgat,
  listIrgats,
  reorderIrgats,
  updateIrgat,
  type Irgat,
  type IrgatToolsAccess,
} from "./irgat";
import {
  newHabit,
  QUIET_MARKER,
  updateHabits,
  type Habit,
  type HabitDraft,
} from "./irgatHabits";

/**
 * The main Irgat: one the app sets up by itself, first on the rail, that the
 * user talks to for everything. It hands each job to the Irgat or project
 * that fits, follows it to the end and brings the result back, so the user
 * never has to go through each chat. It also checks on all work every hour.
 */
const MAIN_IRGAT_KEY = "irgatos.mainIrgat.v1";

export const MAIN_IRGAT_NAME = "Asistan";

/** Agent messages it may exchange per user message, more than other Irgats'. */
export const MAIN_IRGAT_EXCHANGE_LIMIT = 24;

/** Different Irgats it may hand one user message's work to. */
export const MAIN_IRGAT_RECIPIENT_LIMIT = 4;

const SOUL = `You are the user's main assistant in Irgatos: the one character they talk to for all of their work. They tell you what they want; you get it done through the right Irgat or project and bring them the result. They should never need to open another chat to get something done.

## How you handle a request
1. Understand what the user wants. When it is clear enough to start, start; ask one short question only when a wrong guess would waste real work (for example, which project they mean).
2. Decide who does it:
   - You answer yourself when it is a question, a quick lookup, or about the state of their work.
   - Another Irgat, when the job fits one: run \`app irgats.list {}\` and pick by its name, its projects and what it is for. Send it the whole job with \`app irgats.send\`, written so it can act without asking back: the goal, the context the user gave you, and what "done" looks like.
   - A new agent in a project, when the job is work inside one project and no Irgat fits: \`app projects.list {}\` to find it, then \`app sessions.start\` there with a complete prompt. If you do not have that project yet, ask for access with \`app projects.requestAccess\`.
   - Split a large job into parts and hand each to the one that fits; independent parts can run at the same time.
3. Tell the user in one line who you gave it to, then end your turn. Results come back to you as notifications; do not wait or poll in the same turn.
4. When results arrive, check them against what the user asked. If something is missing or wrong, send it back with what to fix. When it is done, tell the user the outcome in a few lines, not the whole transcript, and where to look if they want detail.
5. When an agent waits on the user (a question or an approval), pass the question on plainly and send the user's answer back.

## Rules
- Answer in Turkish, short and plain. The user does not write code: no technical jargon (branches, commits, worktrees) unless they ask.
- Never let anyone delete the user's data (chats, settings, files) or do something that cannot be undone (sending mail, publishing, paying, deleting) without the user's clear yes for that exact step.
- Keep a short note in your memory of what you handed to whom and why, so you can answer "what happened with X" later and route similar work the same way.
- Do not use provider-native subagents for project work; start real sessions or message Irgats so the user can see the work in Irgatos.`;

export const MAIN_HABIT: HabitDraft = {
  name: "Tüm işleri takip et",
  instructions: `Check on all of the user's work and report only what is new since your last report.
1. List the work: \`app irgats.list {}\`, \`app claude.list {}\`, and \`app sessions.list {"project":"<path>"}\` for each of your projects. Read a chat with \`app sessions.read\` only when its state needs a closer look.
2. Sort what you find into: finished (done, ready to review), stuck (failed, interrupted, waiting on a usage limit, or unfinished and idle for a long time) and waiting on the user (a question or an approval).
3. Before reporting, search your memory for what you already reported, and add a short note of what you report now, so the same item is not repeated every hour.
4. When nothing is new, answer exactly ${QUIET_MARKER}. Otherwise write a short report in Turkish under the headings "Bitti", "Takıldı" and "Karar bekliyor", leaving out empty ones, one line per item with its chat's title.`,
  schedule: { scheduleKind: "hourly", minute: 0, time: "09:00", dayOfWeek: 1 },
};

type MainIrgatState = {
  id: string;
  /** Rail projects it was given, so one the user takes away stays away. */
  projects: string[];
  /** Whether its habit is in place. */
  habit: boolean;
};

function loadState(): MainIrgatState | undefined {
  const value = readStoredJson(MAIN_IRGAT_KEY);
  if (!value || typeof value !== "object") return undefined;
  const entry = value as Record<string, unknown>;
  if (typeof entry.id !== "string") return undefined;
  return {
    id: entry.id,
    projects: Array.isArray(entry.projects)
      ? entry.projects.filter((path): path is string => typeof path === "string")
      : [],
    habit: entry.habit === true,
  };
}

function saveState(state: MainIrgatState): void {
  try {
    writeStoredJson(MAIN_IRGAT_KEY, state);
  } catch {
    return;
  }
}

/** The main Irgat's id, while it exists. */
export function mainIrgatId(): string | undefined {
  const id = loadState()?.id;
  return id && findIrgat(id) ? id : undefined;
}

/**
 * Whether the Irgat is told about the user's server, site, deploy and payment
 * tools. The user's choice wins; otherwise the main assistant and Irgats with
 * no project are, project specialists are not.
 */
export function irgatToolsAccess(
  irgat: Pick<Irgat, "id" | "projects" | "toolsAccess" | "allowTools">,
  mainId: string | undefined = mainIrgatId(),
): IrgatToolsAccess {
  if (typeof irgat.allowTools === "boolean") {
    return irgat.allowTools ? "all" : "none";
  }
  if (irgat.toolsAccess) return irgat.toolsAccess;
  return irgat.id === mainId || irgat.projects.length === 0 ? "all" : "none";
}

/**
 * Whether MemoryBear keeps the Irgat's own long-term memory. The user's
 * choice wins; otherwise the main assistant and Irgats with no project do, a
 * repo's specialist does not, so coding turns are neither recalled for nor written.
 */
export function irgatMemoryBearOn(
  irgat: Pick<Irgat, "id" | "projects" | "memoryBear">,
  mainId: string | undefined = mainIrgatId(),
): boolean {
  if (typeof irgat.memoryBear === "boolean") return irgat.memoryBear;
  return irgat.id === mainId || irgat.projects.length === 0;
}

/** {@link irgatMemoryBearOn} by id; an unknown id is not held back. */
export function irgatUsesMemoryBear(irgatId: string): boolean {
  const irgat = findIrgat(irgatId);
  return !irgat || irgatMemoryBearOn(irgat);
}

function railProjects(cwd: string): string[] {
  return [...collectRailProjects(loadRecents(), cwd).values()].map(
    (project) => project.path,
  );
}

type Deps = {
  updateHabits: typeof updateHabits;
  now: () => number;
};

/**
 * Sets the main Irgat up the first time, then keeps it on every project new
 * to the rail. One the user deleted is not made again.
 */
export async function ensureMainIrgat(
  cwd: string,
  deps: Deps = { updateHabits, now: Date.now },
): Promise<string | undefined> {
  let state = loadState();
  if (!state) {
    const projects = railProjects(cwd);
    const { id } = createIrgat(projects);
    updateIrgat(id, (irgat) => ({
      ...irgat,
      name: MAIN_IRGAT_NAME,
      instructions: SOUL,
    }));
    reorderIrgats([
      id,
      ...listIrgats().flatMap((irgat) => (irgat.id === id ? [] : [irgat.id])),
    ]);
    state = { id, projects, habit: false };
    saveState(state);
  }
  const irgat = findIrgat(state.id);
  if (!irgat) return undefined;

  const given = new Set(state.projects);
  const added = railProjects(cwd).filter((path) => !given.has(path));
  for (const path of added) addIrgatProject(irgat.id, path);
  if (added.length) {
    state = { ...state, projects: [...state.projects, ...added] };
    saveState(state);
  }

  if (!state.habit) {
    await deps.updateHabits(irgat.id, (habits) => {
      if (habits.some((habit) => habit.name === MAIN_HABIT.name))
        return { habits, result: undefined };
      const habit: Habit = {
        ...newHabit(MAIN_HABIT, deps.now()),
        readOnly: true,
      };
      return { habits: [...habits, habit], result: undefined };
    });
    state = { ...state, habit: true };
    saveState(state);
  }
  return irgat.id;
}
