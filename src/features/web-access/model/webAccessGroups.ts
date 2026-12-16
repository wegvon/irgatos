import type { WebReadAction, WebWriteAction } from "../../../contracts/actions";
import { findIrgat, irgatLook } from "../../irgats/model/irgat";
import type { GroupRunState } from "../../irgats/model/irgatGroupRunner";
import {
  createIrgatGroup,
  ensureIrgatGroupsLoaded,
  findIrgatGroup,
  groupMembers,
  irgatGroupName,
  listIrgatGroups,
  loadIrgatGroupMessages,
  removeIrgatGroup,
  type IrgatGroup,
  type IrgatGroupMessage,
} from "../../irgats/model/irgatGroups";
import type { Attachment } from "../../sessions/model/session";
import type { WebGroup, WebGroupDetail, WebGroupMessage } from "./protocol";

/**
 * Irgat group chats over web access (and so the MCP server): list and read
 * rooms, create and delete them, and post into one through the app's own
 * group runner, the same one the room view uses.
 */

export const WEB_GROUPS_READS = [
  "irgatGroups",
  "irgatGroup",
] as const satisfies readonly WebReadAction[];
export const WEB_GROUPS_WRITES = [
  "irgatGroupCreate",
  "irgatGroupSend",
  "irgatGroupStop",
  "irgatGroupDelete",
] as const satisfies readonly WebWriteAction[];
const ACTIONS = new Set<string>([...WEB_GROUPS_READS, ...WEB_GROUPS_WRITES]);

export function isWebGroupsAction(action: string): boolean {
  return ACTIONS.has(action);
}

/** The app's group runner; `forget` stops a room that is being deleted. */
export type WebGroupsRunner = {
  state(groupId: string): GroupRunState;
  send(
    groupId: string,
    text: string,
    attachments: Attachment[],
    picked: readonly string[],
  ): IrgatGroupMessage | undefined;
  stop(groupId: string): Promise<void>;
  forget(groupId: string): Promise<void>;
};

export type WebGroupsDeps = {
  irgatsEnabled: () => boolean;
  /** Missing where no window runs the rooms: reads still work. */
  groupRunner?: WebGroupsRunner;
};

type Input = Record<string, unknown>;

const DEFAULT_LIMIT = 40;
const MAX_LIMIT = 500;
const IDLE: GroupRunState = { queue: [] };

function id(input: Input): string {
  const value = typeof input.id === "string" ? input.id.trim() : "";
  if (!value) throw new Error('"id" is required.');
  return value;
}

function runner(deps: WebGroupsDeps): WebGroupsRunner {
  if (!deps.groupRunner) throw new Error("Group chats cannot run from here.");
  return deps.groupRunner;
}

async function room(groupId: string): Promise<IrgatGroup> {
  await ensureIrgatGroupsLoaded(groupId);
  const group = findIrgatGroup(groupId);
  if (!group) throw new Error("That group chat no longer exists.");
  return group;
}

function nameOf(irgatId: string): string {
  const irgat = findIrgat(irgatId);
  return irgat ? irgatLook(irgat).name : irgatId;
}

function summary(deps: WebGroupsDeps, group: IrgatGroup): WebGroup {
  const state = deps.groupRunner?.state(group.id) ?? IDLE;
  const messages = loadIrgatGroupMessages(group.id);
  const members = groupMembers(group);
  return {
    id: group.id,
    name: irgatGroupName(group),
    memberIds: members.map((irgat) => irgat.id),
    memberNames: members.map((irgat) => irgatLook(irgat).name),
    mode: group.mode,
    running: !!state.speaking || state.queue.length > 0,
    ...(state.speaking ? { speaking: nameOf(state.speaking.irgatId) } : {}),
    queue: state.queue.map(nameOf),
    ...(state.hold ? { hold: state.hold.kind } : {}),
    messageCount: messages.length,
    createdAt: group.createdAt,
    updatedAt: messages[messages.length - 1]?.at ?? group.createdAt,
  };
}

function message(entry: IrgatGroupMessage): WebGroupMessage {
  return {
    id: entry.id,
    role: entry.role,
    text: entry.text,
    at: entry.at,
    ...(entry.irgatId ? { irgatId: entry.irgatId } : {}),
    ...(entry.name ? { name: entry.name } : {}),
    ...(entry.model ? { model: entry.model } : {}),
    ...(entry.passed ? { passed: entry.passed } : {}),
    ...(entry.error ? { error: entry.error } : {}),
    ...(entry.attachments?.length
      ? { attachments: entry.attachments.length }
      : {}),
  };
}

function limitOf(value: unknown): number {
  const asked = Number(value);
  return Number.isFinite(asked) && asked > 0
    ? Math.min(Math.trunc(asked), MAX_LIMIT)
    : DEFAULT_LIMIT;
}

function memberIds(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('"memberIds" must be a list of Irgat ids.');
  const ids = value.filter((entry): entry is string => typeof entry === "string");
  const unknown = ids.filter((entry) => !findIrgat(entry));
  if (unknown.length) throw new Error(`No Irgat with id ${unknown.join(", ")}.`);
  return ids;
}

export async function handleWebGroups(
  deps: WebGroupsDeps,
  action: string,
  input: Input,
): Promise<unknown> {
  if (!deps.irgatsEnabled()) throw new Error("Irgats are turned off on this Mac.");
  switch (action) {
    case "irgatGroups": {
      await ensureIrgatGroupsLoaded();
      const groups = listIrgatGroups();
      await Promise.all(groups.map((group) => ensureIrgatGroupsLoaded(group.id)));
      return { groups: groups.map((group) => summary(deps, group)) };
    }
    case "irgatGroup": {
      const group = await room(id(input));
      const messages = loadIrgatGroupMessages(group.id);
      const detail: WebGroupDetail = {
        ...summary(deps, group),
        messages: messages.slice(-limitOf(input.limit)).map(message),
      };
      return detail;
    }
    case "irgatGroupCreate": {
      await ensureIrgatGroupsLoaded();
      const name = typeof input.name === "string" ? input.name : undefined;
      const group = createIrgatGroup(memberIds(input.memberIds), name);
      return summary(deps, group);
    }
    case "irgatGroupSend": {
      const group = await room(id(input));
      const text = typeof input.text === "string" ? input.text.trim() : "";
      if (!text) throw new Error('"text" is required.');
      // No member picker here: a room without "auto" hears everyone.
      const picked = group.mode === "auto" ? [] : groupMembers(group).map((irgat) => irgat.id);
      if (!runner(deps).send(group.id, text.slice(0, 100_000), [], picked))
        throw new Error("Irgatos could not post this message in the room.");
      return summary(deps, group);
    }
    case "irgatGroupStop": {
      const group = await room(id(input));
      await runner(deps).stop(group.id);
      return { stopped: true };
    }
    case "irgatGroupDelete": {
      const group = await room(id(input));
      // No runner means nothing runs here to stop; the room is still deleted.
      await deps.groupRunner?.forget(group.id);
      removeIrgatGroup(group.id);
      return { deleted: true };
    }
    default:
      throw new Error("Unknown action");
  }
}
