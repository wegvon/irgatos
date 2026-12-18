/**
 * Answers the Team Portal's staff calls (`team-portal:request`) from the
 * window's live state. Rust has already checked the session, the member,
 * the Irgat and chat ownership; this checks again what only the page knows
 * (the chat's Irgat now) and never hands staff Boss's main Irgat chat,
 * hidden context, approvals or secrets.
 */
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import {
  findIrgat,
  irgatForSession,
  irgatLook,
  listIrgats,
  type Irgat,
} from "../../irgats/model/irgat";
import { storedIrgatSessionTitle } from "../../irgats/model/irgatStoredTitles";
import { irgatReplyText } from "../../irgats/model/irgatReaction";
import { attachmentsFromPaths } from "../../sessions/model/attachments";
import {
  sessionDisplayTitle,
  type Attachment,
  type Block,
  type Session,
} from "../../sessions/model/session";
import { handleWebAccess, type WebAccessDeps } from "../../web-access/model/webAccess";
import {
  bindStaffScope,
  READ_ONLY_RUNTIME_MODE,
  staffVisibleText,
} from "./staffSecurity";
import {
  recordStaffChat,
  staffAutoDenies,
  staffChat,
  type StaffChat,
} from "./teamPortalSessionStore";

type Input = Record<string, unknown>;

export type TeamChatSummary = {
  id: string;
  irgatId: string;
  irgatName: string;
  title: string;
  updatedAt: number;
  busy: boolean;
  waitingForApproval: boolean;
};

export type TeamMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt?: number;
  attachments?: Array<{ name: string; mime?: string }>;
};

const MESSAGES_MAX = 200;
const TITLE_MAX = 80;
/** One notify per member at most this often while a reply streams. */
export const NOTIFY_INTERVAL_MS = 500;

const str = (input: Input, key: string) =>
  typeof input[key] === "string" ? (input[key] as string) : "";
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

function irgatName(irgat: Irgat | undefined, fallback = "Irgat"): string {
  return irgat ? irgatLook(irgat).name : fallback;
}

function lastAt(session: Session): number {
  for (let index = session.blocks.length - 1; index >= 0; index--) {
    const block = session.blocks[index]!;
    const at = block.sentAt ?? block.startedAt;
    if (at) return at;
  }
  return 0;
}

/** An undecided approval or question: staff only ever see that it waits. */
function waitsForBoss(session: Session): boolean {
  return (
    !!session.pendingQuestion ||
    session.blocks.some((block) => !!block.approval && !block.approval.decided)
  );
}

/**
 * The chat's Irgat, only when it is one this member may use, and never
 * that Irgat's main chat, which is Boss's own.
 */
function allowedIrgat(sessionId: string, allowed: readonly string[]): Irgat {
  const irgat = irgatForSession(sessionId);
  if (!irgat || !allowed.includes(irgat.id) || irgat.sessionId === sessionId)
    throw new Error("You no longer have access to this chat.");
  return irgat;
}

async function openSession(deps: WebAccessDeps, sessionId: string): Promise<Session> {
  const open = deps.sessions().find((entry) => entry.id === sessionId);
  const session = open ?? (await deps.irgatHost.load(sessionId));
  if (!session) throw new Error("Irgatos could not open this chat right now.");
  return session;
}

function summary(session: Session, irgat: Irgat): TeamChatSummary {
  return {
    id: session.id,
    irgatId: irgat.id,
    irgatName: irgatName(irgat),
    title: staffVisibleText(sessionDisplayTitle(session.title, session.harness)) || "Chat",
    updatedAt: lastAt(session) || staffChat(session.id)?.createdAt || 0,
    busy: !!session.busy,
    waitingForApproval: waitsForBoss(session),
  };
}

function shown(block: Block): boolean {
  return (
    (block.role === "user" || block.role === "assistant") &&
    !block.internal &&
    !block.draft &&
    !block.irgatSessionCompletion &&
    !block.irgatHabit &&
    !block.fromIrgat
  );
}

/** The transcript as staff may see it: their words and the Irgat's replies. */
export function staffMessages(blocks: readonly Block[]): TeamMessage[] {
  const out: TeamMessage[] = [];
  for (const block of blocks) {
    if (!shown(block)) continue;
    const raw = block.role === "assistant" ? irgatReplyText(block.text ?? "") : block.text ?? "";
    const text = staffVisibleText(raw);
    const files = (block.attachments ?? []).map((file) => ({
      name: staffVisibleText(file.name) || "file",
      ...(file.mimeType ? { mime: file.mimeType } : {}),
    }));
    if (!text && !files.length) continue;
    const at = block.sentAt ?? block.startedAt;
    out.push({
      id: block.id,
      role: block.role as TeamMessage["role"],
      text,
      ...(at ? { createdAt: at } : {}),
      ...(files.length ? { attachments: files } : {}),
    });
  }
  return out.slice(-MESSAGES_MAX);
}

/** The member's uploads as attachments; each one must be theirs (Rust checks). */
async function uploads(memberId: string, files: unknown): Promise<Attachment[]> {
  const ids = strings(files);
  if (!ids.length) return [];
  const paths = await Promise.all(
    ids.map((uploadId) => invoke<string>("team_portal_read_upload", { memberId, uploadId })),
  );
  return attachmentsFromPaths(paths);
}

function terms(input: Input, irgatId: string): StaffChat {
  return {
    memberId: str(input, "memberId"),
    memberName: str(input, "memberName"),
    irgatId,
    accessLevel: input.accessLevel === "standard" ? "standard" : "read_only",
    approvalPolicy: input.approvalPolicy === "auto_deny" ? "auto_deny" : "ask_boss",
    createdAt: Date.now(),
  };
}

/** Records the member's current terms on the chat, binds its scope, then sends. */
async function sendStaffTurn(
  deps: WebAccessDeps,
  sessionId: string,
  chat: StaffChat,
  text: string,
  attachments: Attachment[],
): Promise<void> {
  if (!chat.memberId) throw new Error("Missing member");
  recordStaffChat(sessionId, chat);
  // Fails closed: no turn runs unless Rust holds it as a staff chat.
  await bindStaffScope(sessionId, chat);
  if (chat.accessLevel === "read_only") deps.setRuntimeMode(sessionId, READ_ONLY_RUNTIME_MODE);
  if (!deps.submit(sessionId, text, attachments))
    throw new Error("Irgatos could not send this message right now.");
}

function firstLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}…` : line;
}

export async function handleTeamPortal(
  deps: WebAccessDeps,
  action: string,
  input: Input,
): Promise<unknown> {
  switch (action) {
    case "team.me": {
      const member = (input.member ?? {}) as Input;
      const allowed = new Set(strings(member.allowedIrgatIds));
      const irgats = deps.irgatsEnabled()
        ? listIrgats().filter((irgat) => allowed.has(irgat.id))
        : [];
      return {
        irgats: irgats.map((irgat) => {
          const look = irgatLook(irgat);
          return {
            id: irgat.id,
            name: look.name,
            description: look.abilities?.join(", ") || look.projects.map((p) => p.name).join(", "),
            ...(look.mascot ? { avatar: look.mascot } : {}),
            ...(look.color ? { color: look.color } : {}),
          };
        }),
      };
    }
    case "team.chats": {
      const allowed = strings(input.allowedIrgatIds);
      const open = new Map(deps.sessions().map((entry) => [entry.id, entry]));
      const chats: TeamChatSummary[] = [];
      for (const id of strings(input.ownedSessionIds)) {
        const irgat = irgatForSession(id);
        if (!irgat || !allowed.includes(irgat.id) || irgat.sessionId === id) continue;
        const session = open.get(id);
        chats.push(
          session
            ? summary(session, irgat)
            : {
                id,
                irgatId: irgat.id,
                irgatName: irgatName(irgat),
                title: staffVisibleText(storedIrgatSessionTitle(id) ?? "") || "Chat",
                updatedAt: staffChat(id)?.createdAt ?? 0,
                busy: false,
                waitingForApproval: false,
              },
        );
      }
      return { chats: chats.sort((a, b) => b.updatedAt - a.updatedAt) };
    }
    case "team.createChat": {
      const irgatId = str(input, "irgatId");
      if (!findIrgat(irgatId)) throw new Error("That Irgat no longer exists.");
      const text = str(input, "text").trim();
      if (!text) throw new Error("Write a message first.");
      const attachments = await uploads(str(input, "memberId"), input.files);
      // A new child chat under the Irgat, as the browser page makes one.
      const created = (await handleWebAccess(deps, "irgatNewChat", {
        irgatId,
        title: str(input, "title").trim() || firstLine(text),
      })) as { sessionId: string };
      const sessionId = created.sessionId;
      await sendStaffTurn(deps, sessionId, terms(input, irgatId), text, attachments);
      const irgat = allowedIrgat(sessionId, [irgatId]);
      return { sessionId, chat: summary(await openSession(deps, sessionId), irgat) };
    }
    case "team.chat": {
      const sessionId = str(input, "sessionId");
      const irgat = allowedIrgat(sessionId, strings(input.allowedIrgatIds));
      const session = await openSession(deps, sessionId);
      return { chat: { ...summary(session, irgat), messages: staffMessages(session.blocks) } };
    }
    case "team.send": {
      const sessionId = str(input, "sessionId");
      const irgat = allowedIrgat(sessionId, strings(input.allowedIrgatIds));
      const text = str(input, "text").trim();
      if (!text) throw new Error("Write a message first.");
      const attachments = await uploads(str(input, "memberId"), input.files);
      await openSession(deps, sessionId);
      await sendStaffTurn(deps, sessionId, terms(input, irgat.id), text, attachments);
      return { sent: true };
    }
    default:
      throw new Error("Unknown request");
  }
}

let connectedDeps: (() => WebAccessDeps) | undefined;
const signatures = new Map<string, string>();
const denied = new Set<string>();
const dirtyMembers = new Set<string>();
let notifyTimer: ReturnType<typeof setTimeout> | undefined;

function flushNotify(send: (memberIds: string[]) => Promise<unknown>) {
  notifyTimer = undefined;
  const memberIds = [...dirtyMembers];
  dirtyMembers.clear();
  if (memberIds.length) void send(memberIds).catch(() => {});
}

const sendNotify = (memberIds: string[]) =>
  invoke("team_portal_notify", { memberIds, kind: "chat" });

/**
 * Watches staff chats as the window's sessions change: tells only each
 * changed chat's owner (throttled, so a streaming reply is one call per
 * interval), and denies at once what an `auto_deny` or read-only chat asks.
 */
export function noteTeamPortalSessions(
  sessions: readonly Session[],
  send: (memberIds: string[]) => Promise<unknown> = sendNotify,
): void {
  // Forgets chats no longer open here, so the bookkeeping stays bounded.
  const open = new Set(sessions.map((session) => session.id));
  for (const id of signatures.keys()) if (!open.has(id)) signatures.delete(id);
  for (const key of denied) if (!open.has(key.slice(0, key.lastIndexOf(":")))) denied.delete(key);
  for (const session of sessions) {
    const chat = staffChat(session.id);
    if (!chat) continue;
    const last = session.blocks[session.blocks.length - 1];
    const signature = [
      session.busy ? 1 : 0,
      session.blocks.length,
      last?.id,
      last?.text?.length ?? 0,
      waitsForBoss(session) ? 1 : 0,
      session.title,
    ].join("|");
    if (signatures.get(session.id) !== signature) {
      signatures.set(session.id, signature);
      dirtyMembers.add(chat.memberId);
    }
    if (!staffAutoDenies(session.id) || !connectedDeps) continue;
    for (const block of session.blocks) {
      if (!block.approval || block.approval.decided) continue;
      const key = `${session.id}:${block.approval.requestId}`;
      if (denied.has(key)) continue;
      denied.add(key);
      connectedDeps().approve(session.id, block.approval.requestId, "deny");
    }
  }
  if (dirtyMembers.size && !notifyTimer)
    notifyTimer = setTimeout(() => flushNotify(send), NOTIFY_INTERVAL_MS);
}

/** Answers the portal's calls while this is the main window. */
export function connectTeamPortal(deps: () => WebAccessDeps): () => void {
  const window = getCurrentWebviewWindow();
  if (window.label !== "main") return () => {};
  connectedDeps = deps;
  const unlisten = window.listen<{ id: string; action: string; input?: Input }>(
    "team-portal:request",
    async ({ payload }) => {
      let response: { ok: boolean; result?: unknown; error?: string };
      try {
        response = { ok: true, result: await handleTeamPortal(deps(), payload.action, payload.input ?? {}) };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        response = { ok: false, error: staffVisibleText(message).slice(0, 300) || "Request failed" };
      }
      void invoke("team_portal_reply", { id: payload.id, response }).catch(console.error);
    },
  );
  return () => {
    connectedDeps = undefined;
    void unlisten.then((stop) => stop());
  };
}

export const teamPortalBookkeepingForTest = () => ({
  signatures: signatures.size,
  denied: denied.size,
});

export function resetTeamPortalBridgeForTest(deps?: () => WebAccessDeps): void {
  connectedDeps = deps;
  signatures.clear();
  denied.clear();
  dirtyMembers.clear();
  if (notifyTimer) clearTimeout(notifyTimer);
  notifyTimer = undefined;
}
