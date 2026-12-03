/**
 * Group rooms for the iPhone app: what each room shows, and sending into one, through
 * the app's one group runner (the same one the room view uses on the Mac).
 */
import { findIrgat, irgatLook } from "../../irgats/model/irgat";
import type { GroupRunState } from "../../irgats/model/irgatGroupRunner";
import {
  createIrgatGroup,
  findIrgatGroup,
  groupMembers,
  irgatGroupName,
  listIrgatGroups,
  loadIrgatGroupMessages,
  MIN_GROUP_MEMBERS,
  updateIrgatGroup,
  type IrgatGroupMessage,
} from "../../irgats/model/irgatGroups";
import type { Attachment } from "../../sessions/model/session";
import type { RoomView } from "./codync";

/** The parts of `IrgatGroupRunner` the phone uses. */
export type RoomRunner = {
  state(groupId: string): GroupRunState;
  send(
    groupId: string,
    text: string,
    attachments: Attachment[],
    picked: readonly string[],
  ): IrgatGroupMessage | undefined;
  stop(groupId: string): Promise<void>;
};

export type PhoneRooms = {
  rooms(): RoomView[];
  send(roomId: string, text: string, attachments?: Attachment[]): void;
  stop(roomId: string): Promise<void>;
  /** A new room of these Irgats; its id. */
  create(irgatIds: string[], name?: string): string;
  /** Renames a room and sets its members; either may be left out. */
  update(roomId: string, change: { name?: string; memberIds?: string[] }): void;
};

function activity(state: GroupRunState): string | undefined {
  const speaking = state.speaking && findIrgat(state.speaking.irgatId);
  return speaking ? `${irgatLook(speaking).name} is replying` : undefined;
}

export function phoneRooms(runner: RoomRunner): PhoneRooms {
  return {
    rooms: () =>
      listIrgatGroups().map((group) => {
        const state = runner.state(group.id);
        const busy = !!state.speaking || state.queue.length > 0;
        const doing = activity(state);
        return {
          id: group.id,
          name: irgatGroupName(group),
          memberIds: groupMembers(group).map((irgat) => irgat.id),
          busy,
          ...(doing ? { activity: doing } : {}),
          messages: loadIrgatGroupMessages(group.id),
        };
      }),
    send: (roomId, text, attachments = []) => {
      const group = findIrgatGroup(roomId);
      if (!group) throw new Error("That room no longer exists.");
      // The phone has no member picker: a room that waits for one hears everyone.
      const picked = group.mode === "auto" ? [] : groupMembers(group).map((irgat) => irgat.id);
      if (!runner.send(roomId, text, attachments, picked))
        throw new Error("Irgatos could not post this message in the room.");
    },
    stop: (roomId) => runner.stop(roomId),
    create: (irgatIds, name) => createIrgatGroup(irgatIds, name).id,
    update: (roomId, change) => {
      if (change.memberIds && change.memberIds.length < MIN_GROUP_MEMBERS)
        throw new Error("A room needs at least two Irgats.");
      const updated = updateIrgatGroup(roomId, (group) => ({
        ...group,
        ...(change.name !== undefined ? { name: change.name } : {}),
        ...(change.memberIds ? { memberIds: change.memberIds } : {}),
      }));
      if (!updated) throw new Error("That room no longer exists.");
    },
  };
}
