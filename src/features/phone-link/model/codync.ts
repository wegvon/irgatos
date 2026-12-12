/**
 * The iPhone app's model (Codync's bots and entries) built from what browser access
 * already shows: Irgats and Fleet chats become bots, a chat's blocks become entries.
 * Pure functions; `projection.ts` gives them revisions and `phoneLink.ts` serves them.
 *
 * Field names follow Codync's wire format (`apps/ios/Kit/Sources/CodyncKit/Models`),
 * which decodes leniently: anything left out takes the app's default.
 */
import { allowAllChoice } from "../../irgats/model/irgatHabits";
import type { FleetEntry, FleetRequest } from "../../fleet/model/fleet";
import type { IrgatStatus } from "../../irgats/model/irgat";
import type { IrgatGroupMessage } from "../../irgats/model/irgatGroups";
import type {
  WebBlock,
  WebIrgat,
  WebSession,
} from "../../web-access/model/protocol";

export type CodyncBot = {
  id: string;
  kind: "agent" | "group";
  /** A group's member bots, in reply order. */
  members?: string[];
  name: string;
  description: string;
  avatarColor: string;
  avatarShape: string;
  backend: string;
  cwd: string;
  permission: "ask" | "auto";
  model?: string;
  /** The chat's access mode (Irgatos' runtime mode), for the bot editor. */
  mode?: string;
  section?: string;
  pinned: boolean;
  hidden: boolean;
  status: "idle" | "working" | "needsInput";
  activity: string;
  unread: number;
  lastMessage?: string;
  lastAt: number;
  createdAt: number;
};

export type CodyncEntryKind =
  | "user"
  | "agent"
  | "thought"
  | "tool"
  | "plan"
  | "permission"
  | "notice";

export type CodyncEntry = {
  id: string;
  seq: number;
  botId: string;
  kind: CodyncEntryKind;
  turn: number;
  data: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
};

/** A bot and the chat behind it. */
export type BotSource = {
  bot: CodyncBot;
  sessionId: string;
};

export const IRGAT_SECTION = "Irgats";

/** Bot ids say where they come from, so a call can find the chat again. */
export const irgatBotId = (irgatId: string) => `i-${irgatId}`;
export const sessionBotId = (sessionId: string) => `s-${sessionId}`;
export const groupBotId = (groupId: string) => `g-${groupId}`;
/** A chat started from the phone that has no first message yet. */
export const newChatBotId = (id: string) => `n-${id}`;

export const GROUP_SECTION = "Rooms";

/** Entry ids carry their bot and block: `<botId>/<blockId>`. */
export function entryId(botId: string, blockId: string): string {
  return `${botId}/${blockId}`;
}

export function splitEntryId(
  id: string,
): { botId: string; blockId: string } | null {
  const at = id.indexOf("/");
  if (at <= 0 || at === id.length - 1) return null;
  return { botId: id.slice(0, at), blockId: id.slice(at + 1) };
}

/** A question card's block id: it has no block of its own. */
export const questionBlockId = (requestId: number) => `question-${requestId}`;

const SWATCHES: [number, string][] = [
  [20, "red"],
  [38, "orange"],
  [62, "yellow"],
  [165, "green"],
  [195, "cyan"],
  [245, "blue"],
  [290, "violet"],
  [345, "magenta"],
  [361, "red"],
];

/** The app's nearest avatar swatch for a CSS `hsl(h s% l%)` color. */
export function swatch(color: string): string {
  const match = /hsl\(\s*([\d.]+)[\s,]+([\d.]+)%/.exec(color);
  if (!match) return "blue";
  const hue = Number(match[1]) % 360;
  if (Number(match[2]) < 15) return "gray";
  return SWATCHES.find(([limit]) => hue < limit)?.[1] ?? "red";
}

function botStatus(status: IrgatStatus | FleetEntry["bucket"]): CodyncBot["status"] {
  if (status === "needs-you" || status === "needsYou") return "needsInput";
  if (status === "working" || status === "running") return "working";
  return "idle";
}

const BASE = {
  kind: "agent",
  description: "",
  avatarShape: "blob",
  permission: "ask",
  pinned: false,
  hidden: false,
  unread: 0,
  createdAt: 0,
} as const;

export function irgatBot(
  irgat: WebIrgat,
  session: WebSession | null,
): CodyncBot {
  const last = session ? lastMessage(session.blocks) : undefined;
  return {
    ...BASE,
    id: irgatBotId(irgat.id),
    name: irgat.name,
    description: irgat.projects.join(", "),
    avatarColor: swatch(irgat.mascot.color),
    backend: session?.harness ?? "claude",
    cwd: session?.cwd ?? "",
    ...(session?.modelId ? { model: session.modelId } : {}),
    ...(session?.runtimeMode ? { mode: session.runtimeMode } : {}),
    section: IRGAT_SECTION,
    pinned: true,
    status: botStatus(irgat.status),
    activity: irgat.activity ?? "",
    ...(last ? { lastMessage: last.text } : {}),
    lastAt: last?.at ?? 0,
  };
}

export function sessionBot(
  entry: FleetEntry,
  session: WebSession | null,
): CodyncBot {
  const last = session ? lastMessage(session.blocks) : undefined;
  return {
    ...BASE,
    id: sessionBotId(entry.sessionId),
    name: entry.title,
    description: entry.projectLabel,
    avatarColor: "gray",
    avatarShape: "squircle",
    backend: entry.harness,
    cwd: entry.workCwd,
    ...(session?.modelId ? { model: session.modelId } : {}),
    ...(session?.runtimeMode ? { mode: session.runtimeMode } : {}),
    section: entry.projectLabel || "Chats",
    status: botStatus(entry.bucket),
    activity: session?.activity ?? "",
    ...(last ? { lastMessage: last.text } : {}),
    // Fleet knows when a chat last moved even while its transcript is not read.
    lastAt: last?.at || entry.at || 0,
  };
}

/**
 * When each block happened. Only a turn's first block carries a time; the ones after it
 * (the reply, its tools) take the time the turn has reached, so none reads as 1970.
 */
export function blockTimes(blocks: WebBlock[]): number[] {
  let at = 0;
  return blocks.map((block) => {
    if (block.at) at = Math.max(at, block.at);
    const time = at;
    if (block.at && block.durationMs) at = Math.max(at, block.at + block.durationMs);
    return block.role === "user" ? time : at;
  });
}

function lastMessage(blocks: WebBlock[]): { text: string; at: number } | undefined {
  const times = blockTimes(blocks);
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if ((block.role === "user" || block.role === "assistant") && block.text.trim())
      return { text: block.text.trim().slice(0, 200), at: times[i] };
  }
  return undefined;
}

const TOOL_STATUS: Record<string, string> = {
  completed: "completed",
  success: "completed",
  done: "completed",
  failed: "failed",
  error: "failed",
  cancelled: "failed",
  canceled: "failed",
  pending: "pending",
};

function toolStatus(status: string | undefined): string {
  return TOOL_STATUS[status?.toLowerCase() ?? ""] ?? "in_progress";
}

/** What an approval card offers: the same three choices as browser access. */
const APPROVAL_OPTIONS = [
  { optionId: "allow", name: "Allow", kind: "allow_once" },
  { optionId: "allowAll", name: "Allow all in this chat", kind: "allow_always" },
  { optionId: "deny", name: "Deny", kind: "reject_once" },
];

function approvalData(
  block: WebBlock,
  requests: FleetRequest[],
): Record<string, unknown> {
  const requestId = block.approval!.requestId;
  const open = requests.find(
    (r) => r.kind === "approval" && r.requestId === requestId,
  );
  const decided = block.approval!.decided;
  const title =
    open?.kind === "approval" ? open.label : block.text.trim() || "Approval";
  return {
    // Irgatos' own: which request `respondPermission` answers.
    requestId,
    title,
    toolKind: block.tool?.kind ?? "other",
    ...(open?.kind === "approval" && open.detail ? { detail: open.detail } : {}),
    options:
      open?.kind === "approval" && open.irgatHabit
        ? APPROVAL_OPTIONS.map((option) =>
            option.optionId === "allowAll"
              ? { ...option, name: allowAllChoice(open.irgatHabit!.id).label }
              : option,
          )
        : APPROVAL_OPTIONS,
    status: decided ? (decided === "cancelled" ? "expired" : "answered") : open ? "pending" : "expired",
    selected: decided && decided !== "cancelled" ? decided : null,
  };
}

/** One block as an entry; null for blocks the phone doesn't show. */
export function blockEntry(
  botId: string,
  block: WebBlock,
  seq: number,
  turn: number,
  requests: FleetRequest[],
  time?: number,
): CodyncEntry | null {
  const at = block.at ?? time ?? 0;
  const base = { id: entryId(botId, block.id), seq, botId, turn, createdAt: at, updatedAt: at };
  if (block.approval) return { ...base, kind: "permission", data: approvalData(block, requests) };
  switch (block.role) {
    case "user":
      return {
        ...base,
        kind: "user",
        data: { text: block.text, ...(block.files?.length ? { attachments: block.files.map((name) => ({ name })) } : {}) },
      };
    case "assistant":
      return { ...base, kind: "agent", data: { text: block.text, final: !block.streaming } };
    case "reasoning":
      return { ...base, kind: "thought", data: { text: block.text } };
    case "tool":
      return {
        ...base,
        kind: "tool",
        data: {
          title: block.tool?.label ?? block.text,
          toolKind: block.tool?.kind ?? "other",
          status: toolStatus(block.tool?.status),
          ...(block.tool?.detail ? { detail: block.tool.detail } : {}),
          ...(block.tool?.output ? { output: block.tool.output } : {}),
        },
      };
    case "system":
    case "handoff":
      return block.text.trim() ? { ...base, kind: "notice", data: { text: block.text } } : null;
    default:
      return null;
  }
}

/**
 * A waiting question as a decision card. The app answers one choice, so only a single
 * question with choices becomes a card; anything else asks the user to answer on the Mac.
 */
export function questionEntry(
  botId: string,
  request: Extract<FleetRequest, { kind: "question" }>,
  seq: number,
  turn: number,
  at: number,
): CodyncEntry {
  const { questions } = request.prompt;
  const base = {
    id: entryId(botId, questionBlockId(request.requestId)),
    seq,
    botId,
    turn,
    createdAt: at,
    updatedAt: at,
  };
  const only = questions.length === 1 ? questions[0] : undefined;
  if (only && only.options.length > 0 && !only.multiSelect) {
    const choices = only.options.map((o) => o.label);
    const recommended = only.options.findIndex((o) => o.recommended);
    return {
      ...base,
      kind: "notice",
      data: {
        decision: true,
        question: only.prompt,
        text: only.prompt,
        choices,
        recommended: recommended >= 0 ? recommended : null,
        status: "pending",
        selected: null,
        // Irgatos' own: what `respondDecision` answers with.
        requestId: request.requestId,
        questionId: only.id,
        optionIds: only.options.map((o) => o.id),
      },
    };
  }
  const prompts = questions.map((q) => q.prompt).join("\n");
  return {
    ...base,
    kind: "notice",
    data: { text: `${prompts}\n\nAnswer this on the Mac.` },
  };
}

/** A chat's entries, oldest first. `seq` counts from the chat's first block. */
export function sessionEntries(botId: string, session: WebSession): CodyncEntry[] {
  const entries: CodyncEntry[] = [];
  let turn = 0;
  let lastAt = 0;
  const times = blockTimes(session.blocks);
  session.blocks.forEach((block, index) => {
    if (block.role === "user") turn++;
    lastAt = times[index] || lastAt;
    const entry = blockEntry(botId, block, session.omitted + index, turn, session.requests, times[index]);
    if (entry) entries.push(entry);
  });
  let seq = session.omitted + session.blocks.length;
  for (const request of session.requests) {
    if (request.kind === "question")
      entries.push(questionEntry(botId, request, seq++, turn, lastAt));
  }
  return entries;
}

/** A room as the app's group chat: its members are the Irgats' own bots. */
export type RoomView = {
  id: string;
  name: string;
  memberIds: string[];
  /** Someone is replying or still to reply. */
  busy: boolean;
  activity?: string;
  messages: IrgatGroupMessage[];
};

export function groupBot(room: RoomView): CodyncBot {
  const last = [...room.messages].reverse().find((m) => m.role !== "notice" && !m.passed && m.text.trim());
  return {
    ...BASE,
    id: groupBotId(room.id),
    kind: "group",
    members: room.memberIds.map(irgatBotId),
    name: room.name,
    description: "",
    avatarColor: "violet",
    backend: "custom",
    cwd: "",
    section: GROUP_SECTION,
    status: room.busy ? "working" : "idle",
    activity: room.activity ?? "",
    ...(last ? { lastMessage: last.text.trim().slice(0, 200) } : {}),
    lastAt: last?.at ?? 0,
  };
}

/** A room's transcript: the user's lines, each member's reply under its own bot, and notices. */
export function groupEntries(room: RoomView): CodyncEntry[] {
  const botId = groupBotId(room.id);
  const entries: CodyncEntry[] = [];
  let turn = 0;
  room.messages.forEach((message, seq) => {
    const base = { id: entryId(botId, message.id), seq, botId, createdAt: message.at, updatedAt: message.at };
    if (message.role === "user") {
      turn++;
      entries.push({
        ...base,
        turn,
        kind: "user",
        data: {
          text: message.text,
          ...(message.attachments?.length ? { attachments: message.attachments.map((a) => ({ name: a.name })) } : {}),
        },
      });
    } else if (message.role === "irgat" && !message.passed && !message.reaction) {
      entries.push({
        ...base,
        turn,
        kind: "agent",
        data: { text: message.text, final: true, ...(message.irgatId ? { author: irgatBotId(message.irgatId) } : {}) },
      });
    } else if (message.role === "notice" || message.error) {
      entries.push({ ...base, turn, kind: "notice", data: { text: message.error ?? message.text } });
    }
  });
  return entries;
}
