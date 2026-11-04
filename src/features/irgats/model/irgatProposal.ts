import { pathKey, projectName } from "../../../shared/lib/paths";
import type { Block, Session } from "../../sessions/model/session";
import {
  createIrgat,
  findIrgat,
  irgatForSession,
  irgatLook,
  listIrgats,
  normalizeAbilities,
  updateIrgat,
  type Irgat,
} from "./irgat";

/**
 * A new Irgat another one asks the user to set up, for a kind of job none of
 * the existing ones covers. Nothing exists until the user approves it in the
 * proposing Irgat's chat; the CLI can ask, never create.
 */
export type IrgatProposal = {
  /** The Irgat that asked, whose chat holds the approval. */
  proposerId: string;
  name: string;
  abilities: string[];
  /** Its soul: who it is and how it works. */
  instructions: string;
  /** Registered project folders it starts with. */
  projects: string[];
  /** The user's request it was asked during, so a stale yes does not resume. */
  userTurnId?: string;
};

export type IrgatProposalInput = Omit<IrgatProposal, "proposerId" | "userTurnId">;

export const IRGAT_PROPOSAL_NAME_MAX = 40;
export const IRGAT_PROPOSAL_SOUL_MAX = 8_000;

function text(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new Error(`${name} must be text under ${max} characters`);
  return value.trim();
}

/**
 * The proposal from the CLI's input, checked: a name no Irgat has yet, at
 * least one ability, a soul, and only registered projects.
 */
export function parseIrgatProposal(
  input: Record<string, unknown>,
  registered: readonly { path: string; name: string }[],
  existingNames: readonly string[],
): IrgatProposalInput {
  const name = text(input.name, "name", IRGAT_PROPOSAL_NAME_MAX).replace(/\s+/g, " ");
  if (existingNames.some((other) => other.trim().toLowerCase() === name.toLowerCase()))
    throw new Error(`A Irgat named ${name} already exists: message it with irgats.send instead`);
  if (!Array.isArray(input.abilities))
    throw new Error("abilities must be a list of short phrases");
  const abilities = normalizeAbilities(input.abilities);
  if (!abilities.length) throw new Error("Give at least one ability");
  const instructions = text(input.instructions, "instructions", IRGAT_PROPOSAL_SOUL_MAX);
  if (input.projects !== undefined && !Array.isArray(input.projects))
    throw new Error("projects must be a list of registered project paths or names");
  const projects: string[] = [];
  for (const value of (input.projects as unknown[] | undefined) ?? []) {
    const named = text(value, "each project", 4096);
    const byPath = registered.find((project) => pathKey(project.path) === pathKey(named));
    const byName = registered.filter(
      (project) => project.name.toLowerCase() === named.toLowerCase(),
    );
    const project = byPath ?? (byName.length === 1 ? byName[0] : undefined);
    if (!project) throw new Error(`${named} is not a registered project: see projects.list`);
    if (!projects.some((path) => pathKey(path) === pathKey(project.path)))
      projects.push(project.path);
  }
  return { name, abilities, instructions, projects };
}

/** What the user is asked, in the words the approval shows and voice reads. */
export function irgatProposalQuestion(
  proposer: string,
  proposal: Pick<IrgatProposal, "name" | "abilities" | "projects">,
): string {
  const projects = proposal.projects.length
    ? ` Projeleri: ${proposal.projects.map(projectName).join(", ")}.`
    : "";
  return `${proposer}, "${proposal.name}" adında yeni bir Irgat kurmak istiyor. Yapabilecekleri: ${proposal.abilities.join(", ")}.${projects} Kurayım mı?`;
}

/** The approval in the proposer's chat; an unanswered one for the same name is reused. */
export function irgatProposalBlock(
  session: Session,
  proposerId: string,
  proposal: IrgatProposalInput,
): Block {
  const pending = session.blocks.find(
    (block) =>
      block.irgatProposal?.proposerId === proposerId &&
      block.irgatProposal.name.toLowerCase() === proposal.name.toLowerCase() &&
      block.approval &&
      !block.approval.decided,
  );
  if (pending) return pending;
  const proposer = findIrgat(proposerId);
  return {
    id: crypto.randomUUID(),
    role: "approval",
    text: irgatProposalQuestion(proposer ? irgatLook(proposer).name : "Bir Irgat", proposal),
    approval: {
      requestId: session.blocks.reduce(
        (id, block) => Math.min(id, (block.approval?.requestId ?? 0) - 1),
        -Date.now(),
      ),
    },
    irgatProposal: {
      proposerId,
      ...proposal,
      userTurnId: session.blocks
        .slice()
        .reverse()
        .find((block) => block.role === "user")?.id,
    },
  };
}

/**
 * Only the user's approval handler calls this. Creates the Irgat with its
 * name, soul, abilities and projects, or returns undefined when the request
 * no longer stands (decided, or the proposer is gone or was replaced).
 */
export function approveIrgatProposal(
  session: Session,
  block: Block,
): Irgat | undefined {
  const request = block.irgatProposal;
  if (
    !request ||
    block.approval?.decided ||
    irgatForSession(session.id)?.id !== request.proposerId
  )
    return undefined;
  const taken = listIrgats().some(
    (irgat) => irgatLook(irgat).name.trim().toLowerCase() === request.name.toLowerCase(),
  );
  if (taken) return undefined;
  const { id } = createIrgat(request.projects);
  return updateIrgat(id, (irgat) => ({
    ...irgat,
    name: request.name,
    instructions: request.instructions,
    ...(request.abilities.length ? { abilities: [...request.abilities] } : {}),
  }));
}

/** What the proposer is told once the user answered. */
export function irgatProposalOutcome(
  request: Pick<IrgatProposal, "name">,
  created: boolean,
): string {
  return created
    ? `Irgatos: The user approved; the Irgat ${JSON.stringify(request.name)} now exists with the soul and abilities you proposed. Continue the user's pending request: hand it the job with app irgats.send {"irgat":${JSON.stringify(request.name)},"message":"<the whole job, self-contained>"}, tell the user in one line, and end your turn.`
    : `Irgatos: The user did not approve creating the Irgat ${JSON.stringify(request.name)}. Do not propose it again for this request. Continue the user's pending request another way (do it yourself, use an existing Irgat or start a project session), or tell the user plainly what you cannot do.`;
}
