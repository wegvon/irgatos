import { redactSecrets } from "../../irgats/model/irgatMemory";
import { displayPath } from "../../../shared/lib/paths";
import { HARNESS_TITLE, type Block, type HarnessId, type Session } from "./session";

/**
 * The whole earlier conversation, written to a temp file when a chat moves to
 * another agent or account. The recap stays short; this is what the new agent
 * reads when it needs a detail the recap left out. Plain text in, plain text
 * out: the file itself is written by `handoffTranscriptFile`.
 */

/** Long enough for any real message, short enough that one paste cannot dominate. */
const ENTRY_LIMIT = 20_000;
const PLAN_ENTRY_LIMIT = 6_000;
const TOOL_OUTPUT_LIMIT = 400;
/** Characters; well under the 4 MB the writer accepts even in UTF-8. */
const TRANSCRIPT_LIMIT = 1_000_000;

const FAILED_LIMIT = 5;
const QUESTION_LIMIT = 3;
const INSIGHT_LINE_LIMIT = 180;

/**
 * Blocks of the conversation being handed off: everything before the handoff
 * now under way (a divider still preparing, or ready and not yet delivered),
 * or before a fork's divider while the fork has only its first message.
 * Earlier, finished handoffs stay in as dividers.
 */
export function handoffTranscriptBlocks(blocks: Block[]): Block[] {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block.role === "handoff" && block.handoff) {
      const live = block.handoff.status === "preparing" || block.handoff.pending;
      return live ? blocks.slice(0, i) : blocks;
    }
    if (block.forkPoint) {
      const freshFork = blocks.slice(i + 1).every((later) => later.role === "user");
      return freshFork ? blocks.slice(0, i) : blocks;
    }
  }
  return blocks;
}

/** True when there is a conversation worth writing down. */
export function hasHandoffTranscript(blocks: Block[]): boolean {
  return handoffTranscriptBlocks(blocks).some(
    (block) =>
      (block.role === "user" || block.role === "assistant") &&
      block.text.trim().length > 0,
  );
}

export function renderHandoffTranscript(input: {
  session: Session;
  from: HarnessId;
  to: HarnessId;
  now?: Date;
}): string {
  const { session, from, to } = input;
  const blocks = handoffTranscriptBlocks(session.blocks);
  let speaker = firstSpeaker(blocks, from);
  const entries: string[] = [];
  for (const block of blocks) {
    if (block.role === "handoff" && block.handoff) {
      entries.push(
        `--- Handed off from ${HARNESS_TITLE[block.handoff.from]} to ${HARNESS_TITLE[block.handoff.to]} ---`,
      );
      speaker = block.handoff.to;
      continue;
    }
    const entry = transcriptEntry(block, speaker, session.cwd);
    if (entry) entries.push(entry);
  }

  const title = session.title?.trim();
  const header = [
    `# Earlier conversation, handed off from ${HARNESS_TITLE[from]} to ${HARNESS_TITLE[to]}`,
    "",
    [
      title ? `Chat: ${oneLine(title)}` : "",
      session.cwd ? `Project: ${session.cwd}` : "",
      `Written: ${(input.now ?? new Date()).toISOString()}`,
    ]
      .filter(Boolean)
      .join(" · "),
    "",
    "Everything said before the handoff, oldest first. Tool calls are one-line summaries; read the files themselves for their current contents. Secrets are redacted.",
  ].join("\n");

  return redactSecrets(fitEntries(header, entries));
}

/** Oldest entries go first when the whole thing would not fit. */
function fitEntries(header: string, entries: string[]): string {
  let total = header.length;
  let start = entries.length;
  while (start > 0) {
    const next = entries[start - 1].length + 2;
    if (total + next > TRANSCRIPT_LIMIT) break;
    total += next;
    start -= 1;
  }
  const omitted =
    start > 0 ? [`(${start} earlier entries omitted to keep this file readable)`] : [];
  return `${[header, ...omitted, ...entries.slice(start)].join("\n\n")}\n`;
}

function firstSpeaker(blocks: Block[], fallback: HarnessId): HarnessId {
  const first = blocks.find((block) => block.role === "handoff" && block.handoff);
  return first?.handoff?.from ?? fallback;
}

function transcriptEntry(
  block: Block,
  speaker: HarnessId,
  cwd: string,
): string | undefined {
  const text = block.text.trim();
  switch (block.role) {
    case "user": {
      if (block.internal && !block.fromIrgat) return undefined;
      const who = block.fromIrgat
        ? `Message from Irgat ${block.fromIrgat.name}`
        : "User";
      const files = (block.attachments ?? [])
        .map((file) => file.name)
        .filter(Boolean);
      const attached = files.length > 0 ? `\n\n(Attached: ${files.join(", ")})` : "";
      if (!text && !attached) return undefined;
      return `## ${who}\n\n${limit(block.ciContext ? `${text}\n\n${block.ciContext}` : text, ENTRY_LIMIT)}${attached}`;
    }
    case "assistant":
      return text
        ? `## Assistant (${HARNESS_TITLE[speaker]})\n\n${limit(text, ENTRY_LIMIT)}`
        : undefined;
    case "plan":
      return text ? `## Plan\n\n${limit(text, PLAN_ENTRY_LIMIT)}` : undefined;
    case "tasks":
      return text ? `## Tasks\n\n${limit(text, PLAN_ENTRY_LIMIT)}` : undefined;
    case "tool":
      return toolEntry(block, cwd);
    case "approval": {
      const label = toolLabel(block, cwd);
      if (!label) return undefined;
      const decided = block.approval?.decided;
      const outcome =
        decided === "allow"
          ? "allowed"
          : decided === "deny"
            ? "denied by the user"
            : decided === "cancelled"
              ? "cancelled"
              : "waiting for the user";
      return `- Approval asked: \`${label}\` (${outcome})`;
    }
    case "system":
      if (block.forkPoint) {
        return `--- Forked from "${oneLine(block.forkPoint.fromTitle)}" ---`;
      }
      if (block.notice === "error" && text) {
        return `> Error: ${limit(oneLine(text), 1_000)}`;
      }
      if (block.notice === "interrupt" && text) {
        return `> Interrupted: ${limit(oneLine(text), 400)}`;
      }
      return undefined;
    case "image":
      return "- (an image was generated)";
    default:
      return undefined;
  }
}

function toolEntry(block: Block, cwd: string): string | undefined {
  const label = toolLabel(block, cwd);
  if (!label) return undefined;
  const status = block.tool?.status;
  if (isFailed(block)) {
    const reason = toolOutput(block);
    return `- Tool failed: \`${label}\`${reason ? `\n  ${limit(oneLine(reason), TOOL_OUTPUT_LIMIT)}` : ""}`;
  }
  return `- Tool: \`${label}\`${status && status !== "completed" ? ` (${status})` : ""}`;
}

function toolLabel(block: Block, cwd: string): string {
  const title = oneLine(block.text || block.tool?.title || "");
  const preview = block.tool?.preview;
  const path = preview?.path ? displayPath(preview.path, cwd) : preview?.fileName;
  const label =
    path && title && !title.toLowerCase().includes(path.toLowerCase())
      ? `${title} ${path}`
      : title || path || "";
  return limit(label.replace(/`/g, "'"), 300);
}

function toolOutput(block: Block): string {
  return (block.tool?.preview?.output || block.tool?.detail || "").trim();
}

function isFailed(block: Block): boolean {
  const status = block.tool?.status?.toLowerCase();
  return status === "failed" || status === "error";
}

/* ------------------------------------------------------------------------ */
/* Recap sections the conversation itself can back up                       */
/* ------------------------------------------------------------------------ */

export type HandoffInsights = {
  /** Tool calls that failed and were not later retried successfully, or that the user denied. */
  failed: string[];
  /** Questions the previous agent asked that nothing after them answered. */
  open: string[];
};

/**
 * Only what the transcript shows: a failed or denied call, or a question the
 * agent ended on. Nothing is inferred, so most chats have neither.
 */
export function handoffInsights(session: Session): HandoffInsights {
  const blocks = handoffTranscriptBlocks(session.blocks);
  return {
    failed: failedAttempts(blocks, session.cwd),
    open: openQuestions(blocks, session),
  };
}

export function formatHandoffInsights(insights: HandoffInsights): string {
  const sections: string[] = [];
  if (insights.failed.length > 0) {
    sections.push(
      `## Tried and did not work\n${insights.failed.map((line) => `- ${line}`).join("\n")}`,
    );
  }
  if (insights.open.length > 0) {
    sections.push(
      `## Open questions\n${insights.open.map((line) => `- ${line}`).join("\n")}`,
    );
  }
  return sections.join("\n\n");
}

function failedAttempts(blocks: Block[], cwd: string): string[] {
  const out = new Map<string, string>();
  for (const block of blocks) {
    if (block.role === "tool") {
      const label = toolLabel(block, cwd);
      if (!label) continue;
      const key = label.toLowerCase();
      if (isFailed(block)) {
        const reason = firstLine(toolOutput(block));
        out.delete(key);
        out.set(
          key,
          limit(`\`${label}\`${reason ? ` — ${reason}` : ""}`, INSIGHT_LINE_LIMIT),
        );
      } else if (block.tool?.status === "completed") {
        // A retry that worked means the attempt is not a dead end.
        out.delete(key);
      }
      continue;
    }
    if (block.role === "approval" && block.approval?.decided === "deny") {
      const label = toolLabel(block, cwd);
      if (!label) continue;
      const key = label.toLowerCase();
      out.delete(key);
      out.set(key, limit(`\`${label}\` — denied by the user`, INSIGHT_LINE_LIMIT));
    }
  }
  return [...out.values()].slice(-FAILED_LIMIT);
}

function openQuestions(blocks: Block[], session: Session): string[] {
  const questions: string[] = [];
  for (const question of session.pendingQuestion?.questions ?? []) {
    const prompt = oneLine(question.prompt);
    if (prompt) questions.push(limit(prompt, INSIGHT_LINE_LIMIT));
  }
  let lastUser = -1;
  let lastAssistant = -1;
  blocks.forEach((block, index) => {
    if (block.role === "user" && !block.internal && block.text.trim()) lastUser = index;
    if (block.role === "assistant" && block.text.trim()) lastAssistant = index;
  });
  // A reply after the question means the user already took it up.
  if (lastAssistant > lastUser) {
    for (const line of questionLines(blocks[lastAssistant].text)) {
      questions.push(limit(line, INSIGHT_LINE_LIMIT));
    }
  }
  const unique = [...new Map(questions.map((q) => [q.toLowerCase(), q])).values()];
  return unique.slice(0, QUESTION_LIMIT);
}

/** Lines that end in a question mark, outside code. */
function questionLines(markdown: string): string[] {
  const prose = markdown.replace(/```[\s\S]*?(?:```|$)/g, "");
  return prose
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+|>\s*)/, "")
        .replace(/\*\*|__/g, "")
        .trim(),
    )
    .filter((line) => line.length >= 8 && /[?？]$/.test(line));
}

/* ------------------------------------------------------------------------ */

/** The line at the end of the recap pointing at the file. */
export function handoffTranscriptNote(path: string): string {
  return `Full transcript of the earlier conversation, if you need more detail: ${path}\nRead it only when the recap above is not enough.`;
}

/**
 * Claude Code asks before reading outside the project. These rules let it read
 * the transcript folder (and nothing else outside the project) without a
 * prompt. macOS reports temp folders both as /var/… and /private/var/….
 */
export function handoffTranscriptReadRules(dir: string): string[] {
  const clean = dir.replace(/[\\/]+$/, "");
  if (!clean.startsWith("/")) return [];
  const paths = [clean];
  if (clean.startsWith("/var/") || clean.startsWith("/tmp/")) {
    paths.push(`/private${clean}`);
  } else if (clean.startsWith("/private/var/") || clean.startsWith("/private/tmp/")) {
    paths.push(clean.slice("/private".length));
  }
  return paths.map((path) => `Read(/${path}/**)`);
}

function limit(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}… [truncated]`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function firstLine(text: string): string {
  const line = text.split("\n").find((part) => part.trim()) ?? "";
  return limit(line.trim(), 100);
}
