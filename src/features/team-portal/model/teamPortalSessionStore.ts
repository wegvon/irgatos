/**
 * Which chats belong to Team Portal staff, and on whose terms they run.
 * Rust keeps ownership (a member's `sessionIds`); this keeps what the page
 * needs on every turn and approval: the member's name, access level and
 * approval policy. Saved in localStorage, read once at start.
 */

export type TeamAccessLevel = "read_only" | "standard";
export type TeamApprovalPolicy = "ask_boss" | "auto_deny";

export type StaffChat = {
  memberId: string;
  memberName: string;
  irgatId: string;
  accessLevel: TeamAccessLevel;
  approvalPolicy: TeamApprovalPolicy;
  createdAt: number;
};

const KEY = "irgatos.teamPortal.chats.v1";
/** Chats kept; past it the oldest go. A member's own list in Rust decides access. */
const MAX_CHATS = 2_000;

let chats: Map<string, StaffChat> | undefined;
let version = 0;
const listeners = new Set<() => void>();

const accessLevel = (value: unknown): TeamAccessLevel =>
  value === "standard" ? "standard" : "read_only";
const approvalPolicy = (value: unknown): TeamApprovalPolicy =>
  value === "auto_deny" ? "auto_deny" : "ask_boss";

function parse(value: unknown): StaffChat | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.memberId !== "string" || typeof raw.irgatId !== "string")
    return undefined;
  return {
    memberId: raw.memberId,
    memberName: typeof raw.memberName === "string" ? raw.memberName : "",
    irgatId: raw.irgatId,
    accessLevel: accessLevel(raw.accessLevel),
    approvalPolicy: approvalPolicy(raw.approvalPolicy),
    createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0,
  };
}

function load(): Map<string, StaffChat> {
  if (chats) return chats;
  chats = new Map();
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as unknown;
    if (raw && typeof raw === "object")
      for (const [id, value] of Object.entries(raw)) {
        const chat = parse(value);
        if (chat) chats.set(id, chat);
      }
  } catch {
    // An unreadable entry starts empty; Rust still holds who owns what.
  }
  return chats;
}

function save() {
  const all = load();
  if (all.size > MAX_CHATS) {
    const oldest = [...all.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt);
    for (const [id] of oldest.slice(0, all.size - MAX_CHATS)) all.delete(id);
  }
  try {
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(all)));
  } catch {
    // Storage full or off: the in-memory copy still answers this run.
  }
  version++;
  for (const listener of listeners) listener();
}

export function staffChat(sessionId: string): StaffChat | undefined {
  return load().get(sessionId);
}

export function isStaffChat(sessionId: string): boolean {
  return load().has(sessionId);
}

export function staffChatIds(): string[] {
  return [...load().keys()];
}

/** Records a chat or refreshes its member's terms; saves only on a change. */
export function recordStaffChat(sessionId: string, chat: StaffChat): void {
  const known = load().get(sessionId);
  const next = known ? { ...chat, createdAt: known.createdAt } : chat;
  if (known && JSON.stringify(known) === JSON.stringify(next)) return;
  load().set(sessionId, next);
  save();
}

export type StaffMemberTerms = {
  id: string;
  name: string;
  accessLevel: TeamAccessLevel;
  approvalPolicy: TeamApprovalPolicy;
};

/** Applies Boss's edits to a member to every chat that member owns. */
export function syncStaffMembers(members: readonly StaffMemberTerms[]): void {
  const byId = new Map(members.map((member) => [member.id, member]));
  let changed = false;
  for (const [id, chat] of load()) {
    const member = byId.get(chat.memberId);
    if (!member) continue;
    const next: StaffChat = {
      ...chat,
      memberName: member.name,
      accessLevel: accessLevel(member.accessLevel),
      approvalPolicy: approvalPolicy(member.approvalPolicy),
    };
    if (JSON.stringify(next) !== JSON.stringify(chat)) {
      load().set(id, next);
      changed = true;
    }
  }
  if (changed) save();
}

/** A read-only chat asks nothing: every approval is denied, whatever the policy. */
export function staffAutoDenies(sessionId: string): boolean {
  const chat = staffChat(sessionId);
  return !!chat && (chat.accessLevel === "read_only" || chat.approvalPolicy === "auto_deny");
}

/** "Personel: Ahmet · Server Hop", for Fleet; undefined for Boss's own chats. */
export function staffFleetLabel(
  sessionId: string,
  irgatName: string | undefined,
): string | undefined {
  const chat = staffChat(sessionId);
  if (!chat) return irgatName;
  const who = `Personel: ${chat.memberName || "staff"}`;
  return irgatName ? `${who} · ${irgatName}` : who;
}

export function subscribeStaffChats(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const staffChatsVersion = () => version;

export function resetStaffChatsForTest(): void {
  chats = undefined;
  version = 0;
  localStorage.removeItem(KEY);
}
