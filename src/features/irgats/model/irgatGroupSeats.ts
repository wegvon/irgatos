/**
 * Group seats: the hidden, one-turn sessions a member of a group room speaks
 * from. A seat acts as its Irgat (memory, approval rules, app actions), the
 * way the Irgat's own chat does, but lives only for one turn. Kept apart from
 * habit runs, which are unattended and limited on purpose.
 */
export type GroupSeatInfo = {
  groupId: string;
  irgatId: string;
  /**
   * What the room asked this turn, in the user's words: what MemoryBear
   * recalls for, instead of the wrapped prompt the seat is sent.
   */
  query?: string;
};

const seats = new Map<string, GroupSeatInfo>();

export function markGroupSeat(sessionId: string, info: GroupSeatInfo): void {
  seats.set(sessionId, { ...info });
}

export function unmarkGroupSeat(sessionId: string): void {
  seats.delete(sessionId);
}

/** The room and member a seat speaks for, when the session is a seat. */
export function groupSeatOf(sessionId: string): GroupSeatInfo | undefined {
  return seats.get(sessionId);
}

export function isGroupSeat(sessionId: string): boolean {
  return seats.has(sessionId);
}

/** The MemoryBear conversation a room's replies are remembered under. */
export function groupMemoryConversation(groupId: string): string {
  return `group:${groupId}`;
}
