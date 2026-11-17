import { projectName } from "../../../shared/lib/paths";
import type { HabitDraft } from "./irgatHabits";

/**
 * Fresh-eyes review, after the Elephant-Goldfish Model (github.com/google/
 * elephant-goldfish-model): the agent that wrote something carries the whole
 * conversation, so it reads its own work with the same blind spots. A
 * reviewer that has never seen that conversation, only the document and the
 * code, trips over the assumptions nobody wrote down. Irgatos uses it in
 * three places: the Plan tab's Fresh eyes button, a habit that checks cards
 * as they reach Done, and a weekly habit that compares docs with the code.
 */

export type FreshEyesLens = {
  id: "design" | "newcomer" | "codebase" | "readiness";
  title: string;
  brief: string;
};

export const FRESH_EYES_LENSES: readonly FreshEyesLens[] = [
  {
    id: "design",
    title: "Skeptical architect",
    brief:
      "Is this the right design? Look for wrong assumptions, a simpler way to get the same result, failure cases it ignores (errors, retries, duplicates, two things at once, lost or corrupted data) and trade-offs it makes without saying so.",
  },
  {
    id: "newcomer",
    title: "New teammate",
    brief:
      "Read it as someone who joined today. Mark every place you could not follow: terms never defined, steps with no reason given, requirements that can be read two ways, and anything that only makes sense if you were in the earlier discussion.",
  },
  {
    id: "codebase",
    title: "Codebase fit",
    brief:
      "Check it against the actual code. Open the files, functions and settings it names or should touch. Report names that do not exist, things the code already does, places the change would break something, and files or callers it forgot.",
  },
  {
    id: "readiness",
    title: "Ready to build",
    brief:
      "Could an engineer build and test this without asking anyone? Look for missing steps, an unclear order, no way to tell it works (tests, checks), risks to existing data or settings, and no way back if it goes wrong.",
  },
];

export const FRESH_EYES_SEVERITIES = ["Blocker", "Major", "Nit"] as const;
export type FreshEyesSeverity = (typeof FRESH_EYES_SEVERITIES)[number];

/** How many findings end up on the plan, after merging. */
export const FRESH_EYES_MAX_NOTES = 12;

/** The rules every reviewer gets, whatever its lens. */
export function freshEyesReviewerRules(): string {
  return [
    "You are a fresh reviewer: you have not seen the conversation that produced this work, and that is the point. Judge only what is written and what the code shows.",
    "Read only. Do not edit files, run anything that changes something, or contact anyone.",
    `Return at most 6 findings, most important first, one per line as: severity (${FRESH_EYES_SEVERITIES.join(", ")}) | a short exact quote from the document, or "whole document" | the problem and what to do instead, in one or two sentences.`,
    'Report only real problems you can point to; no praise, no style nits unless they cause confusion. If you find nothing, reply exactly "no findings".',
  ].join("\n");
}

function lensLines(): string {
  return FRESH_EYES_LENSES.map(
    (lens) => `- ${lens.title}: ${lens.brief}`,
  ).join("\n");
}

/** A plan's label in the review tray; the Plan tab uses the same one. */
export function planReviewTarget(title: string): string {
  return `Plan “${title.replace(/[\r\n]+/g, " ").trim() || "Untitled"}”`;
}

/**
 * The message the Plan tab's Fresh eyes button sends the main Irgat: it runs
 * the reviewers, merges what they found and leaves it on the plan as review
 * notes for the user to pick from.
 */
export function freshEyesPlanRequest(input: {
  title: string;
  project: string;
  planPath: string;
}): string {
  const target = planReviewTarget(input.title);
  const call = JSON.stringify({
    project: input.project,
    target,
    notes: [
      {
        kind: "change",
        severity: "Major",
        quote: "<short exact quote>",
        note: "<problem and what to do instead>",
      },
    ],
  });
  return `Fresh eyes: please review the plan “${input.title.trim() || "Untitled"}” in ${projectName(input.project)}.

<fresh_eyes_review>
The user pressed Fresh eyes on a plan before building it. They want it read by reviewers who never saw the conversation that wrote it.

Project folder: ${input.project}
Plan file (a read-only copy): ${input.planPath}

1. Start one reviewer per lens below, all at once, with your subagent tool (Task/Agent), so each starts with an empty context. Give each one only: its lens, the plan file path, the project folder and the reviewer rules below. Pass on nothing from your memory, your soul, this chat or other chats. If you have no subagent tool, start one session per lens in the project with sessions.start (runtimeMode "supervised") and wait for their reports.

Lenses:
${lensLines()}

Reviewer rules:
${freshEyesReviewerRules()}

2. When they are done, merge duplicates, drop findings that are vague or that the code proves wrong, and keep at most ${FRESH_EYES_MAX_NOTES}. A reviewer that failed or returned nothing did not review: say so, do not count it as "no findings".
3. Put the findings on the plan with one call (kind: change = the plan should change, question = something it must answer, comment = worth knowing):
app redline.add --json '${call}'
4. Reply in two or three plain sentences: how many reviewers ran, the most serious finding, and that the notes are waiting on the plan for them to choose which to send. Do not edit or rebuild the plan yourself.
</fresh_eyes_review>`;
}

/** Instructions of the habit that checks cards as they reach Done. */
export const CARD_CHECK_INSTRUCTIONS = `Check each card that just reached Done with fresh eyes, so finished work is not taken on the word of the agent that did it.

For each card in the event:
1. Read it with kanban.list for its project: title, notes, brief and linked session. Skip cards that are not code or document work (errands, reminders), and cards whose notes already say "Fresh eyes:".
2. Start one reviewer with your subagent tool (Task/Agent) so it begins with an empty context. Give it only the card's goal (title, notes, brief goal), the project folder, and these rules. Pass on nothing from your memory, your soul or any chat.
${freshEyesReviewerRules()}
The reviewer should find what changed for this card (git log and git diff in the project, the files the goal names) and check the work actually meets the goal: does it do what the card asked, is anything left half-done, would it break something, is there a test or check.
3. If it finds a Blocker or Major you agree with after looking yourself: add one line starting "Fresh eyes:" with the problem to the card's notes (kanban.update), move the card back to In progress (kanban.move), and tell the user in one or two plain sentences which card and why.
4. If it finds nothing serious, change nothing.

If no card needed a word to the user, reply exactly NOTHING_TO_REPORT.`;

/** Instructions of the weekly habit that compares docs with the code. */
export const DRIFT_CHECK_INSTRUCTIONS = `Look for drift between what the docs say and what the code does, in the projects that were worked on most this week (at most three; use kanban.list and sessions.list to see which).

In each, read the documents that describe how things work: README, docs/ and design or plan files, AGENTS.md or CLAUDE.md. For each concrete claim (a command, a setting, a file, a behaviour, a limit), check the code with search and reading. Report only real mismatches: the doc says X, the code does Y, file and line. Do not say which one is right; the user decides whether to fix the doc or the code.

Keep it short: per project, at most five mismatches, most misleading first. If everything matches, reply exactly NOTHING_TO_REPORT.`;

export type HabitTemplate = {
  id: "card-check" | "drift-check";
  label: string;
  draft: HabitDraft;
};

/** Ready-made habits for the fresh-eyes checks, offered on New habit. */
export const FRESH_EYES_HABIT_TEMPLATES: readonly HabitTemplate[] = [
  {
    id: "card-check",
    label: "Fresh eyes on finished cards",
    draft: {
      name: "Fresh eyes on finished cards",
      instructions: CARD_CHECK_INSTRUCTIONS,
      schedule: {
        scheduleKind: "event",
        events: ["card_done"],
        minute: 0,
        time: "09:00",
        dayOfWeek: 1,
      },
    },
  },
  {
    id: "drift-check",
    label: "Weekly docs vs code check",
    draft: {
      name: "Weekly docs vs code check",
      instructions: DRIFT_CHECK_INSTRUCTIONS,
      schedule: {
        scheduleKind: "weekly",
        minute: 0,
        time: "10:00",
        dayOfWeek: 1,
      },
      readOnly: true,
    },
  },
];
