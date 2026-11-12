import type { ControlOutcome } from "../../orchestration/model/orchestration";
import type {
  Attachment,
  HarnessId,
  Session,
} from "../../sessions/model/session";
import {
  createProgressTracker,
  deliveryBlock,
  isDeliveryStalled,
  toolInFlight,
  type DeliveryBlock,
  type ProgressTracker,
} from "../../sessions/model/deliveryGuards";
import { adhdEnabledFor } from "../../adhd/model/adhdMode";
import { adhdRulesContext } from "../../adhd/model/adhdRules";
import { findIrgat, irgatLook } from "./irgat";
import type { IrgatFiles } from "./irgatFiles";
import {
  cleanGroupReply,
  groupTurnPrompt,
  soulRole,
  type GroupRosterEntry,
  type GroupTurnReason,
} from "./irgatGroupContext";
import {
  handoffTargets,
  mentionedMembers,
  resolveGroupSpeakers,
} from "./irgatGroupMentions";
import { irgatPass, routeGroupMessage } from "./irgatGroupRouting";
import {
  appendIrgatGroupMessage,
  findIrgatGroup,
  groupMembers,
  irgatGroupName,
  irgatGroupViewKey,
  loadIrgatGroupMessages,
  speakerFields,
  type IrgatGroupMessage,
} from "./irgatGroups";
import { irgatReaction } from "./irgatReaction";

/** A seat's reply: its last words since the prompt, streaming or final. */
export function seatReply(seat: Pick<Session, "blocks"> | undefined): string {
  if (!seat) return "";
  for (let i = seat.blocks.length - 1; i >= 0; i--) {
    const block = seat.blocks[i];
    if (block.role === "user") break;
    if (block.role === "assistant" && !block.tool && block.text.trim())
      return block.text;
  }
  return "";
}

/** The hidden session one member's turn runs in. */
export type GroupSeat = { seatId: string; harness: HarnessId; model: string };

/**
 * What the app does for a room. Each turn runs in a hidden session of its
 * own with the member's model, like a habit run, so the member's own chat is
 * never touched and a room survives restarts with nothing to rebind.
 */
export type IrgatGroupHost = {
  /** A hidden session for one turn, with the member's provider and model. */
  openSeat(irgatId: string, title: string): Promise<GroupSeat | undefined>;
  files(irgatId: string): Promise<IrgatFiles>;
  /** Sends the turn and resolves once it settles. */
  run(
    seatId: string,
    prompt: string,
    attachments: Attachment[],
  ): Promise<ControlOutcome>;
  /** The seat's final reply text. */
  reply(seatId: string): string;
  stop(seatId: string): Promise<void>;
  /** Stops the seat if it is still busy, then deletes it. */
  close(seatId: string): Promise<void>;
  /** A member finished a reply. */
  onReply?(groupId: string, message: IrgatGroupMessage): void;
};

type Turn = {
  irgatId: string;
  reason: GroupTurnReason;
  attachments: Attachment[];
  /** Follow-ups a reply hands out are one hop deep, so a room never loops. */
  depth: number;
  /** Nobody named this member: it may stay quiet with <pass>. */
  mayPass?: boolean;
  /** The room's stop count when queued; a stop since then cancels the turn. */
  generation: number;
};

/**
 * Why the room is not moving: the speaker's seat waits on the user (a tool
 * approval or a question), or it has shown no progress for too long. Every
 * member after it waits too, since replies run one at a time.
 */
export type GroupHold =
  | { kind: "blocked"; reason: DeliveryBlock; irgatId: string; seatId: string }
  | { kind: "stalled"; irgatId: string; seatId: string; since: number };

export type GroupRunState = {
  /** The member replying now, and its seat once it has one. */
  speaking?: { irgatId: string; seatId?: string };
  /** Members still to reply, in order. */
  queue: string[];
  hold?: GroupHold;
};

type Room = {
  queue: Turn[];
  speaking?: { irgatId: string; seatId?: string };
  /** When the speaker's prompt went to its seat. */
  dispatchedAt?: number;
  hold?: GroupHold;
  /** The turn being run again after a stall; its cut reply is not posted. */
  retrying?: Turn;
  current?: Turn;
  /** Bumped by each stop. */
  generation: number;
  loop?: Promise<void>;
  /** Follow-ups handed out per round, by the user message that started it. */
  followUps: Map<string, number>;
};

const IDLE: GroupRunState = { queue: [] };

/** Follow-ups one round may hand out, whatever the replies mention. */
export const MAX_FOLLOW_UPS_PER_ROUND = 3;

function roundOf(turn: Turn, messages: readonly IrgatGroupMessage[]): string {
  if (turn.reason.kind === "round") return turn.reason.messageId;
  const index = messages.findIndex((m) => m.id === turn.reason.messageId);
  for (let i = index; i >= 0; i--)
    if (messages[i].role === "user") return messages[i].id;
  return turn.reason.messageId;
}

/** A member already answered (not passed) the round that starts at `round`. */
export function repliedInRound(
  messages: readonly IrgatGroupMessage[],
  round: string,
): boolean {
  const start = messages.findIndex((message) => message.id === round);
  if (start < 0) return false;
  for (const message of messages.slice(start + 1)) {
    if (message.role === "user") return false;
    if (message.role === "irgat" && !message.passed) return true;
  }
  return false;
}

/**
 * Runs a room's turns one member at a time, so each reads the replies before
 * it. A message the user sends mid-round waits for the round to finish.
 */
export class IrgatGroupRunner {
  private rooms = new Map<string, Room>();
  private states = new Map<string, GroupRunState>();
  private listeners = new Set<() => void>();
  private version = 0;
  private progress: ProgressTracker = createProgressTracker();

  constructor(
    private host: () => IrgatGroupHost,
    private now: () => number = Date.now,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Changes whenever any room's run state does. */
  snapshot = (): number => this.version;

  state(groupId: string): GroupRunState {
    return this.states.get(groupId) ?? IDLE;
  }

  /** Every room with a turn running or waiting. */
  activeGroups(): string[] {
    return [...this.states.keys()];
  }

  /** Resolves once the room has nothing left to run. */
  idle(groupId: string): Promise<void> {
    return this.rooms.get(groupId)?.loop ?? Promise.resolve();
  }

  /**
   * Posts the user's message and queues the members who reply to it. Returns
   * the posted message, or undefined when the room is gone.
   */
  send(
    groupId: string,
    text: string,
    attachments: Attachment[],
    picked: readonly string[],
  ): IrgatGroupMessage | undefined {
    const group = findIrgatGroup(groupId);
    if (!group) return undefined;
    const irgats = groupMembers(group);
    const members = irgats.map((irgat) => ({
      id: irgat.id,
      name: irgatLook(irgat).name,
    }));
    const named = mentionedMembers(text, members).length > 0;
    let speakers = resolveGroupSpeakers({ text, members, picked });
    let mayPass = false;
    let route: string | undefined;
    if (!named && group.mode === "auto" && !picked.length) {
      const routed = routeGroupMessage(
        text,
        irgats.map((irgat) => ({
          id: irgat.id,
          name: irgatLook(irgat).name,
          abilities: irgat.abilities,
          projects: irgat.projects,
        })),
      );
      speakers = routed.speakers;
      mayPass = routed.everyone;
      route = routed.reason || undefined;
    } else if (!named && group.mode === "round") {
      mayPass = speakers.length > 1;
    }
    const message = appendIrgatGroupMessage(groupId, {
      role: "user",
      text,
      ...(attachments.length ? { attachments } : {}),
      ...(route ? { route } : {}),
    });
    this.enqueue(
      groupId,
      speakers.map((irgatId) => ({
        irgatId,
        reason: { kind: "round", messageId: message.id },
        attachments,
        depth: 0,
        ...(mayPass ? { mayPass } : {}),
      })),
    );
    return message;
  }

  /** One member answers a message: an @mention it was handed, or a review. */
  ask(
    groupId: string,
    irgatId: string,
    messageId: string,
    kind: "handoff" | "review",
  ): void {
    this.enqueue(groupId, [
      { irgatId, reason: { kind, messageId }, attachments: [], depth: 1 },
    ]);
  }

  /** Stops the reply in progress and drops the members still waiting. */
  async stop(groupId: string): Promise<void> {
    const room = this.rooms.get(groupId);
    if (!room) return;
    room.generation++;
    room.queue = [];
    this.publish(groupId);
    const seat = room.speaking?.seatId;
    if (seat) await this.host().stop(seat).catch(() => undefined);
  }

  /**
   * Looks at the speakers' seats: a seat waiting on an approval or a question
   * holds the room as `blocked`, and one with no progress in time as
   * `stalled`. The app calls this on every session change and on a timer.
   */
  observe(sessions: readonly Session[]): void {
    const now = this.now();
    this.progress.observe(sessions, now);
    for (const [groupId, room] of this.rooms) {
      const hold = this.holdFor(room, sessions, now);
      if (sameHold(room.hold, hold)) continue;
      room.hold = hold;
      this.publish(groupId);
    }
  }

  private holdFor(
    room: Room,
    sessions: readonly Session[],
    now: number,
  ): GroupHold | undefined {
    const speaking = room.speaking;
    if (!speaking?.seatId || room.dispatchedAt == null) return undefined;
    const seat = sessions.find((session) => session.id === speaking.seatId);
    if (!seat) return undefined;
    const base = { irgatId: speaking.irgatId, seatId: speaking.seatId };
    const reason = deliveryBlock(seat);
    if (reason) return { kind: "blocked", reason, ...base };
    if (
      isDeliveryStalled({
        dispatchedAt: room.dispatchedAt,
        busy: !!seat.busy,
        toolRunning: toolInFlight(seat),
        lastProgressAt: this.progress.lastProgressAt(seat.id),
        now,
      })
    ) {
      return {
        kind: "stalled",
        ...base,
        since:
          room.hold?.kind === "stalled" && room.hold.seatId === base.seatId
            ? room.hold.since
            : now,
      };
    }
    return undefined;
  }

  /** Rooms whose speaker should be looked at again even without changes. */
  watching(): boolean {
    return [...this.rooms.values()].some((room) => room.dispatchedAt != null);
  }

  /** Stops a stalled reply and runs the same member's turn again. */
  async retry(groupId: string): Promise<void> {
    const room = this.rooms.get(groupId);
    const seat = room?.speaking?.seatId;
    if (!room || !seat || !room.current) return;
    room.retrying = room.current;
    room.hold = undefined;
    this.publish(groupId);
    await this.host().stop(seat).catch(() => undefined);
  }

  /** Stops the reply in progress and lets the next member speak. */
  async skip(groupId: string): Promise<void> {
    const room = this.rooms.get(groupId);
    const seat = room?.speaking?.seatId;
    if (!room || !seat) return;
    room.hold = undefined;
    this.publish(groupId);
    await this.host().stop(seat).catch(() => undefined);
  }

  private room(groupId: string): Room {
    let room = this.rooms.get(groupId);
    if (!room) {
      room = { queue: [], generation: 0, followUps: new Map() };
      this.rooms.set(groupId, room);
    }
    return room;
  }

  private enqueue(
    groupId: string,
    turns: Omit<Turn, "generation">[],
  ): void {
    if (!turns.length) return;
    const room = this.room(groupId);
    room.queue.push(
      ...turns.map((turn) => ({ ...turn, generation: room.generation })),
    );
    this.publish(groupId);
    if (!room.loop) this.start(groupId, room);
  }

  private start(groupId: string, room: Room): void {
    room.loop = this.drain(groupId, room).finally(() => {
      room.loop = undefined;
      room.speaking = undefined;
      if (room.queue.length) this.start(groupId, room);
      else this.rooms.delete(groupId);
      this.publish(groupId);
    });
  }

  private async drain(groupId: string, room: Room): Promise<void> {
    for (;;) {
      const turn = room.queue.shift();
      if (!turn) return;
      room.speaking = { irgatId: turn.irgatId };
      room.current = turn;
      room.dispatchedAt = undefined;
      room.hold = undefined;
      this.publish(groupId);
      try {
        await this.runTurn(groupId, room, turn);
      } catch (error) {
        appendIrgatGroupMessage(groupId, {
          role: "notice",
          ...speakerFields(turn.irgatId),
          text: "",
          error: error instanceof Error ? error.message : String(error),
        });
      }
      room.speaking = undefined;
      room.current = undefined;
      room.dispatchedAt = undefined;
      room.hold = undefined;
    }
  }

  private async runTurn(groupId: string, room: Room, turn: Turn) {
    const group = findIrgatGroup(groupId);
    const irgat = findIrgat(turn.irgatId);
    if (!group || !irgat || !group.memberIds.includes(irgat.id)) return;
    const host = this.host();
    const members = groupMembers(group);
    const files = await Promise.all(
      members.map((member) => host.files(member.id).catch(() => undefined)),
    );
    const roster: GroupRosterEntry[] = members.map((member, index) => ({
      id: member.id,
      name: irgatLook(member).name,
      role: soulRole(files[index]?.soul),
    }));
    const selfIndex = members.findIndex((member) => member.id === irgat.id);
    const self = roster[selfIndex];
    const selfFiles = files[selfIndex];
    const look = irgatLook(irgat);
    if (!selfFiles)
      throw new Error(`${look.name} could not read its SOUL.md and MEMORY.md.`);
    const messages = loadIrgatGroupMessages(groupId);
    const round = roundOf(turn, messages);
    const nameOf = new Map(roster.map((entry) => [entry.id, entry.name]));
    const after = room.queue
      .filter((next) => roundOf(next, messages) === round && next.depth === 0)
      .flatMap((next) => nameOf.get(next.irgatId) ?? []);
    const roomName = irgatGroupName(group);
    const stopped = () => turn.generation !== room.generation;
    // The last member of a round where nobody has answered yet must answer,
    // so a room never leaves the user with silence.
    const answeredThisRound = repliedInRound(messages, round);
    const handedByMember =
      turn.reason.kind === "handoff" &&
      messages.find((message) => message.id === turn.reason.messageId)?.role === "irgat";
    const mayPass =
      handedByMember ||
      (!!turn.mayPass && (after.length > 0 || answeredThisRound));
    const turnPrompt = groupTurnPrompt({
      room: roomName,
      self,
      look,
      files: selfFiles,
      roster,
      messages,
      reason: turn.reason,
      after,
      mayPass,
    });
    // Every turn opens a fresh seat, so the rules go with each one.
    const prompt = adhdEnabledFor(irgatGroupViewKey(groupId))
      ? `${turnPrompt}\n\n${adhdRulesContext()}`
      : turnPrompt;
    if (stopped()) return;
    const seat = await host.openSeat(irgat.id, `${roomName} · ${look.name}`);
    if (!seat) throw new Error(`${look.name} could not start a reply.`);
    let outcome: ControlOutcome = { status: "cancelled", text: "" };
    let reply = "";
    try {
      if (stopped()) return;
      room.speaking = { irgatId: irgat.id, seatId: seat.seatId };
      room.dispatchedAt = this.now();
      this.publish(groupId);
      // /operator gives the turn the app access the Irgat has in its own chat.
      outcome = await host.run(seat.seatId, `/operator ${prompt}`, turn.attachments);
      reply = cleanGroupReply(host.reply(seat.seatId) || outcome.text, look.name);
    } finally {
      await host.close(seat.seatId).catch(() => undefined);
    }
    if (room.retrying === turn) {
      room.retrying = undefined;
      if (!stopped()) room.queue.unshift(turn);
      return;
    }
    const cut = stopped() || outcome.status === "cancelled";
    if (outcome.status === "failed" && !cut) {
      appendIrgatGroupMessage(groupId, {
        role: "notice",
        ...speakerFields(irgat.id),
        text: reply,
        error: outcome.error ?? "The reply did not finish.",
      });
      return;
    }
    if (!reply) return;
    const passed = mayPass && !cut ? irgatPass(reply) : undefined;
    if (passed) {
      const quiet = appendIrgatGroupMessage(groupId, {
        role: "irgat",
        ...speakerFields(irgat.id),
        harness: seat.harness,
        model: seat.model,
        text: "",
        passed,
        ...(turn.reason.kind === "round" ? {} : { trigger: turn.reason }),
      });
      host.onReply?.(groupId, quiet);
      return;
    }
    const reaction = irgatReaction(reply);
    const handoffs = reaction
      ? []
      : handoffTargets(
          reply,
          irgat.id,
          roster.map((entry) => ({ id: entry.id, name: entry.name })),
        );
    const message = appendIrgatGroupMessage(groupId, {
      role: "irgat",
      ...speakerFields(irgat.id),
      harness: seat.harness,
      model: seat.model,
      text: reaction ? "" : reply,
      ...(reaction ? { reaction } : {}),
      ...(turn.reason.kind === "round" ? {} : { trigger: turn.reason }),
      ...(handoffs.length ? { handoffs } : {}),
      ...(cut ? { error: "Stopped before it finished." } : {}),
    });
    host.onReply?.(groupId, message);
    if (cut || !group.autoHandoff || turn.depth > 0) return;
    const used = room.followUps.get(round) ?? 0;
    // A member still to speak this round reads the mention when it does.
    const waiting = new Set(
      room.queue
        .filter((next) => roundOf(next, messages) === round)
        .map((next) => next.irgatId),
    );
    const followUps = handoffs
      .filter((id) => !waiting.has(id))
      .slice(0, Math.max(0, MAX_FOLLOW_UPS_PER_ROUND - used))
      .map<Turn>((irgatId) => ({
        irgatId,
        reason: { kind: "handoff", messageId: message.id },
        attachments: [],
        depth: 1,
        generation: turn.generation,
      }));
    if (!followUps.length) return;
    room.followUps.set(round, used + followUps.length);
    room.queue.unshift(...followUps);
    this.publish(groupId);
  }

  private publish(groupId: string): void {
    const room = this.rooms.get(groupId);
    if (room && (room.speaking || room.queue.length))
      this.states.set(groupId, {
        ...(room.speaking ? { speaking: { ...room.speaking } } : {}),
        queue: room.queue.map((turn) => turn.irgatId),
        ...(room.hold ? { hold: { ...room.hold } } : {}),
      });
    else this.states.delete(groupId);
    this.version++;
    for (const listener of this.listeners) listener();
  }
}

function sameHold(a: GroupHold | undefined, b: GroupHold | undefined): boolean {
  if (!a || !b) return a === b;
  if (a.kind !== b.kind || a.seatId !== b.seatId || a.irgatId !== b.irgatId) return false;
  if (a.kind === "blocked" && b.kind === "blocked") return a.reason === b.reason;
  return a.kind === "stalled" && b.kind === "stalled" && a.since === b.since;
}
