import { sendsMessage } from "../../sessions/model/outboundSend";
import type { Block, Session } from "../../sessions/model/session";
import {
  findIrgat,
  irgatForSession,
  irgatThatStarted,
  listIrgats,
  updateIrgat,
  type Irgat,
} from "./irgat";
import { groupSeatOf } from "./irgatGroupSeats";
import {
  cachedIrgatWorkspaceDir,
  expandHome,
  stepOutsideScope,
  type IrgatPathScope,
} from "./irgatScope";
import {
  appCliChain,
  chainsCommands,
  heredocAppCall,
  HARMLESS_REDIRECT,
  shellStepText,
  unquoted,
} from "./shellSteps";
import { loadTeamRules } from "./teamRules";

/**
 * What an Irgat may do when its agent asks before a step, per kind of step:
 * go ahead, go ahead only for what the user listed, ask (the default), or
 * leave it to the user. The app answers for the user, so a rule holds
 * whatever the agent's prompt says.
 */
export type IrgatRuleLevel = "allow" | "preapproved" | "ask" | "handoff";

export const RULE_LEVELS: readonly IrgatRuleLevel[] = [
  "allow",
  "preapproved",
  "ask",
  "handoff",
];

export const RULE_LEVEL_LABEL: Record<IrgatRuleLevel, string> = {
  allow: "Do it",
  preapproved: "Only if listed",
  ask: "Ask me",
  handoff: "Leave it to me",
};

export type IrgatRuleCategory = "execute" | "edit" | "read" | "other";

export const RULE_CATEGORIES: readonly {
  id: IrgatRuleCategory;
  label: string;
  description: string;
}[] = [
  { id: "execute", label: "Commands", description: "Running commands and scripts." },
  { id: "edit", label: "File changes", description: "Writing, editing and deleting files." },
  { id: "read", label: "Reading", description: "Reading and searching files." },
  { id: "other", label: "Everything else", description: "Web, tools from connections, and subagents." },
];

export type IrgatRules = Partial<Record<IrgatRuleCategory, IrgatRuleLevel>> & {
  /**
   * What "Only if listed" lets through: a command it starts with, or part of
   * a file path, one per entry.
   */
  preapproved?: string[];
};

/** Entries kept in the list, and the longest one. */
export const PREAPPROVED_MAX = 50;
const PREAPPROVED_ENTRY_MAX = 200;

const isLevel = (value: unknown): value is IrgatRuleLevel =>
  (RULE_LEVELS as readonly unknown[]).includes(value);

/** Rules as stored; anything unknown is left out, and "ask" is the default. */
export function parseIrgatRules(value: unknown): IrgatRules | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const entry = value as Record<string, unknown>;
  const rules: IrgatRules = {};
  for (const { id } of RULE_CATEGORIES) {
    const level = entry[id];
    if (isLevel(level) && level !== "ask") rules[id] = level;
  }
  const list = normalizePreapproved(
    Array.isArray(entry.preapproved) ? entry.preapproved : [],
  );
  if (list.length) rules.preapproved = list;
  return Object.keys(rules).length ? rules : undefined;
}

/** Trimmed, lowercase, without blanks or repeats. */
export function normalizePreapproved(values: readonly unknown[]): string[] {
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string") continue;
    const entry = value.trim().toLowerCase().slice(0, PREAPPROVED_ENTRY_MAX);
    if (entry) seen.add(entry);
  }
  return [...seen].slice(0, PREAPPROVED_MAX);
}

/** A search that goes to the web rather than through local files. */
function webStep(block: Block | undefined): boolean {
  if (!block) return false;
  return /\bweb|https?:\/\//i.test(`${block.tool?.title ?? ""} ${block.text}`);
}

/** Which rule a step falls under, from the kind its agent gave it. */
export function ruleCategory(
  kind: string | undefined,
  block?: Block,
): IrgatRuleCategory {
  switch (kind) {
    case "execute":
    // OpenCode's bash tool.
    case "shell":
      return "execute";
    case "edit":
    case "delete":
    case "move":
      return "edit";
    case "read":
      return "read";
    case "search":
      return webStep(block) ? "other" : "read";
    default:
      return "other";
  }
}

/**
 * The command itself, not a readable label some agents show instead, nor
 * the "Bash: " the desktop puts before it. Case as written: the app CLI's
 * path is matched exactly.
 */
function rawCommand(block: Block): string {
  const preview = block.tool?.preview;
  const raw = preview?.kind === "shell" && preview.title ? preview.title : "";
  return shellStepText(raw || block.tool?.title || block.text);
}

/** A listed entry, and the same with `~` as the home folder. */
function entryForms(entry: string): string[] {
  const expanded = expandHome(entry).toLowerCase();
  return expanded === entry ? [entry] : [entry, expanded];
}

/**
 * Whether a step is one the user listed: a whole command or its start
 * (never one chained to another), or files that all sit under a listed path.
 */
export function preapprovedStep(block: Block, list: readonly string[]): boolean {
  if (!list.length) return false;
  if (ruleCategory(block.tool?.kind, block) === "execute") {
    const raw = rawCommand(block);
    if (chainsCommands(raw)) return false;
    const command = raw.replace(HARMLESS_REDIRECT, "").trim().toLowerCase();
    return list.some((entry) =>
      entryForms(entry).some((form) => command === form || command.startsWith(`${form} `)),
    );
  }
  const paths = block.tool?.paths?.length
    ? block.tool.paths
    : block.tool?.preview?.path
      ? [block.tool.preview.path]
      : [];
  if (paths.length)
    return paths.every((path) => {
      const key = expandHome(path).toLowerCase();
      return list.some((entry) => entryForms(entry).some((form) => key.includes(form)));
    });
  const title = (block.tool?.title || block.text).trim().toLowerCase();
  return list.some((entry) => title === entry || title.startsWith(`${entry} `));
}

/**
 * The answer a rule gives to a step waiting on approval, or "ask" to leave
 * it with the user. "handoff" is a refusal the user sees as theirs to do.
 */
export function ruleDecision(
  rules: IrgatRules | undefined,
  block: Block,
  scope?: IrgatPathScope,
  sharedPreapproved: readonly string[] = loadTeamRules().preapproved,
): "allow" | "handoff" | "ask" {
  if (!rules && !sharedPreapproved.length) return "ask";
  // No rule sends a message to other people on the user's behalf. An app
  // CLI call's JSON is data: a note that says "send" sends nothing.
  const command = rawCommand(block);
  const appCall = appCliChain(command) && (heredocAppCall(command) ?? command);
  if (sendsMessage(appCall ? unquoted(appCall) : command)) return "ask";
  // Nor lets a project specialist into files outside its projects.
  if (stepOutsideScope(block, scope)) return "ask";
  const level = rules?.[ruleCategory(block.tool?.kind, block)] ?? "ask";
  if (level === "allow") return "allow";
  if (level === "handoff") return "handoff";
  if (sharedPreapproved.length && preapprovedStep(block, sharedPreapproved)) {
    return "allow";
  }
  if (level === "preapproved")
    return preapprovedStep(block, rules?.preapproved ?? []) ? "allow" : "ask";
  return "ask";
}

/**
 * The Irgat whose rules cover a session: its own chats, and sessions it
 * started, and the seats it speaks from in a group room. Anything else
 * follows the user's own approvals.
 */
export function irgatRulesFor(
  session: Pick<Session, "id">,
  irgats?: readonly Irgat[],
): IrgatRules | undefined {
  return ruledIrgat(session, irgats)?.rules;
}

function ruledIrgat(
  session: Pick<Session, "id">,
  irgats?: readonly Irgat[],
): Irgat | undefined {
  const seat = groupSeatOf(session.id);
  return seat
    ? (irgats ?? listIrgats()).find((entry) => entry.id === seat.irgatId)
    : (irgatForSession(session.id) ?? irgatThatStarted(session.id, irgats));
}

/** The projects the Irgat whose rules cover a session was given. */
export function irgatPathScopeFor(
  session: Pick<Session, "id">,
  chiefId: string | undefined,
  irgats?: readonly Irgat[],
): IrgatPathScope | undefined {
  const irgat = ruledIrgat(session, irgats);
  const ownWorkspace = irgat && cachedIrgatWorkspaceDir(irgat.id);
  return (
    irgat && {
      assignedProjects: irgat.projects,
      ...(ownWorkspace ? { ownWorkspace } : {}),
      isChief: !!chiefId && irgat.id === chiefId,
    }
  );
}

/**
 * The approvals in a session a rule answers, with the answer. Approvals the
 * app asks for itself (project access, a habit's relayed step) are the
 * user's alone.
 */
export function ruledApprovals(
  session: Session,
  rules: IrgatRules | undefined,
  scope?: IrgatPathScope,
  sharedPreapproved: readonly string[] = loadTeamRules().preapproved,
): { block: Block; decision: "allow" | "handoff" }[] {
  if (!rules && !sharedPreapproved.length) return [];
  const ruled: { block: Block; decision: "allow" | "handoff" }[] = [];
  for (const block of session.blocks) {
    if (!block.approval || block.approval.decided) continue;
    if (block.irgatProjectAccess || block.irgatProposal || block.irgatHabit) continue;
    const decision = ruleDecision(rules, block, scope, sharedPreapproved);
    if (decision !== "ask") ruled.push({ block, decision });
  }
  return ruled;
}

export function saveIrgatRules(irgatId: string, rules: IrgatRules): void {
  const parsed = parseIrgatRules(rules);
  updateIrgat(irgatId, ({ rules: _, ...irgat }) =>
    parsed ? { ...irgat, rules: parsed } : irgat,
  );
}

export function loadIrgatRules(irgatId: string): IrgatRules {
  return findIrgat(irgatId)?.rules ?? {};
}
