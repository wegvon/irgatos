import { acpSharedMcpServers } from "../../core/sharedMcp";
import { TurnNotReadyError } from "../../core/types";
import { nativeModelId } from "../../../../features/sessions/model/models";
import type { RuntimeMode } from "../../../../features/sessions/model/session";
import { AcpClient, type AcpHandlers } from "../../core/acp";
import { AcpSubagents } from "../../core/acpSubagents";
import { readPermissionOptions } from "../../core/acpPermissionOptions";
import {
  killChild,
  resolveVibeBinary,
  spawnChild,
  unwatchChild,
  watchChild,
} from "../../core/child";
import {
  vibeAutomaticOption,
  vibeAvailableModes,
  vibeConfigValue,
  vibeCurrentMode,
  vibeDecisionOption,
  vibeModeId,
  vibePromptBlocks,
  vibeSessionId,
  vibeStartupError,
  vibeStderrAuthError,
  vibeTurnError,
  asRecord,
} from "./vibeProtocol";
import {
  eventsFromAcpUpdate,
  permissionRequestFromAcp,
} from "../grok/grokProtocol";
import type {
  ApprovalDecision,
  HarnessEvent,
  HarnessSessionInput,
  SendTurnInput,
  SteerTurnInput,
} from "../../core/types";
import type { ToolPreview } from "../../../../features/sessions/model/session";

type ToolInfo = { title?: string; kind?: string; preview?: ToolPreview };

type PendingApproval = {
  /** What vibeAutomaticOption needs to settle it under a new mode. */
  ask: Omit<Parameters<typeof vibeAutomaticOption>[0], "runtimeMode">;
  answer: (decision: ApprovalDecision, always?: boolean) => void;
};

type Live = {
  subagents: AcpSubagents;
  acp: AcpClient;
  acpSessionId: string;
  cwd: string;
  modelId: string;
  modeId: string;
  modes: string[];
  muteUpdates: boolean;
  cancelled: boolean;
  runtimeMode: RuntimeMode;
  planning: boolean;
  onEvent: (event: HarnessEvent) => void;
  approvals: Map<number, PendingApproval>;
  /** Kind and title from each tool_call update, by call id. */
  tools: Map<string, ToolInfo>;
  turns: Promise<void>;
};

type Resume = { acpSessionId: string; cwd: string };

const INIT_TIMEOUT_MS = 30_000;
const SESSION_TIMEOUT_MS = 60_000;
const CONTROL_TIMEOUT_MS = 20_000;
const PROMPT_TIMEOUT_MS = 30 * 60_000;
const TOOL_MEMORY = 200;

const CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
};

const liveByThread = new Map<string, Live>();
const resumeByThread = new Map<string, Resume>();
const cancelledThreads = new Set<string>();

/** Live Mistral Vibe adapter. Spawns `vibe-acp` over standard ACP. */
export async function sendVibeTurn(input: SendTurnInput): Promise<void> {
  let live: Live;
  try {
    live = await ensureLive(input);
  } catch (error) {
    cancelledThreads.delete(input.sessionId);
    throw error;
  }
  if (cancelledThreads.delete(input.sessionId)) return;

  live.onEvent = input.onEvent;
  live.runtimeMode = input.runtimeMode;
  live.planning = input.intent === "plan";
  live.turns = live.turns
    .catch(() => undefined)
    .then(async () => {
      live.cancelled = false;
      live.muteUpdates = false;
      try {
        await applyModelSelection(live, input);
        if (live.cancelled) return;
        await applyRuntimeMode(live);
        if (live.cancelled) return;
        await prompt(live, input);
      } catch (error) {
        if (live.cancelled) return;
        throw error;
      }
    });

  try {
    await live.turns;
  } catch (error) {
    if (liveByThread.get(input.sessionId) === live) {
      await stopVibeSession(input.sessionId);
    }
    throw error;
  }
}

/** Vibe runs one prompt at a time, so a message sent mid-turn waits for the reply. */
export async function steerVibeTurn(input: SteerTurnInput): Promise<void> {
  throw new TurnNotReadyError(
    liveByThread.has(input.sessionId)
      ? "Mistral Vibe takes the next message when this reply ends"
      : "No active Mistral Vibe session",
  );
}

export function respondVibeApproval(
  sessionId: string,
  requestId: number,
  decision: ApprovalDecision,
  always?: boolean,
): void {
  liveByThread.get(sessionId)?.approvals.get(requestId)?.answer(decision, always);
}

/** A new access mode for the running session, applied now. */
export function setVibeRuntimeMode(sessionId: string, mode: RuntimeMode): void {
  const live = liveByThread.get(sessionId);
  if (!live || live.runtimeMode === mode) return;
  live.runtimeMode = mode;
  live.onEvent({ type: "session.configChanged", runtimeMode: mode });
  void applyRuntimeMode(live).catch(() => undefined);
  // A plan turn keeps its own rules; the new mode applies when it ends.
  if (live.planning) return;
  for (const pending of live.approvals.values())
    if (vibeAutomaticOption({ ...pending.ask, runtimeMode: mode }))
      pending.answer("allow");
}

export async function cancelVibeTurn(sessionId: string): Promise<void> {
  const live = liveByThread.get(sessionId);
  if (!live) {
    cancelledThreads.add(sessionId);
    return;
  }
  live.cancelled = true;
  live.muteUpdates = true;
  resolveApprovals(live);
  await live.acp
    .notify("session/cancel", { sessionId: live.acpSessionId })
    .catch(() => undefined);
  live.acp.rejectPending(new Error("cancelled"));
}

export async function stopVibeSession(sessionId: string): Promise<void> {
  cancelledThreads.delete(sessionId);
  const live = liveByThread.get(sessionId);
  liveByThread.delete(sessionId);
  if (live) {
    live.muteUpdates = true;
    live.cancelled = true;
    resolveApprovals(live);
  }
  live?.acp.close();
  unwatchChild(sessionId);
  await killChild(sessionId).catch(() => undefined);
}

export async function forgetVibeSession(sessionId: string): Promise<void> {
  resumeByThread.delete(sessionId);
  await stopVibeSession(sessionId);
}

export function bindVibeSession(
  threadId: string,
  acpSessionId: string,
  cwd: string,
): void {
  const sessionId = acpSessionId.trim();
  if (!threadId || !sessionId || !cwd.trim()) return;
  resumeByThread.set(threadId, { acpSessionId: sessionId, cwd });
}

async function ensureLive(input: HarnessSessionInput): Promise<Live> {
  const existing = liveByThread.get(input.sessionId);
  if (existing && existing.cwd === input.cwd) {
    existing.onEvent = input.onEvent;
    existing.runtimeMode = input.runtimeMode;
    existing.planning = input.intent === "plan";
    return existing;
  }
  if (existing) {
    resumeByThread.delete(input.sessionId);
    await stopVibeSession(input.sessionId);
  }

  const resume = resumeByThread.get(input.sessionId);
  const canLoad = resume != null && resume.cwd === input.cwd;
  if (resume && resume.cwd !== input.cwd)
    resumeByThread.delete(input.sessionId);

  const { path } = await resolveVibeBinary();
  const handlers: AcpHandlers = {};
  const acp = new AcpClient(input.sessionId, handlers);
  const liveRef: { current: Live | null } = { current: null };
  const muteGate = { current: false };

  handlers.onNotification = (method, params) => {
    if (muteGate.current) return;
    const live = liveRef.current;
    if (!live || live.muteUpdates) return;
    handleNotification(live, method, params);
  };
  handlers.onRequest = (id, method, params) => {
    const live = liveRef.current;
    if (!live) {
      void acp
        .respondError(id, {
          code: -32601,
          message: `Method not found: ${method}`,
        })
        .catch(() => undefined);
      return;
    }
    void handleRequest(live, id, method, params);
  };

  const emit = (event: HarnessEvent) => {
    (liveRef.current?.onEvent ?? input.onEvent)(event);
  };
  watchChild(
    input.sessionId,
    (line) => acp.pushLine(line),
    (code) => {
      const live = liveRef.current;
      if (live) live.cancelled = true;
      acp.close(new Error("Mistral Vibe exited"));
      liveByThread.delete(input.sessionId);
      emit({ type: "session.ended", code });
    },
    (line) => {
      console.debug("[irgat] vibe stderr", line);
      const message = vibeStderrAuthError(line);
      if (message) emit({ type: "session.error", message });
    },
  );

  await spawnChild(input.sessionId, path, [], input.cwd, undefined, "vibe");

  try {
    try {
      await acp.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: CLIENT_CAPABILITIES,
          clientInfo: { name: "irgat", version: "0.1.0" },
        },
        INIT_TIMEOUT_MS,
      );
    } catch (error) {
      throw vibeStartupError(error);
    }

    const mcpServers = await acpSharedMcpServers(input.cwd, input.sessionId);
    let setup: unknown;
    let acpSessionId: string | undefined;
    let didLoad = false;
    if (canLoad && resume) {
      // session/load replays the whole conversation as updates; Irgatos
      // already shows it, so keep those quiet.
      muteGate.current = true;
      try {
        setup = await acp.request(
          "session/load",
          { sessionId: resume.acpSessionId, cwd: input.cwd, mcpServers },
          SESSION_TIMEOUT_MS,
        );
        acpSessionId = vibeSessionId(setup) ?? resume.acpSessionId;
        didLoad = true;
      } catch {
        setup = undefined;
        acpSessionId = undefined;
      } finally {
        muteGate.current = false;
      }
    }

    if (!acpSessionId) {
      try {
        setup = await acp.request(
          "session/new",
          { cwd: input.cwd, mcpServers },
          SESSION_TIMEOUT_MS,
        );
      } catch (error) {
        throw vibeStartupError(error);
      }
      acpSessionId = vibeSessionId(setup);
    }
    if (!acpSessionId)
      throw new Error("Mistral Vibe did not return a session id");

    const live: Live = {
      subagents: new AcpSubagents(),
      acp,
      acpSessionId,
      cwd: input.cwd,
      modelId: vibeConfigValue(setup, "model") ?? "",
      modeId: vibeCurrentMode(setup) ?? "",
      modes: vibeAvailableModes(setup),
      muteUpdates: didLoad,
      cancelled: false,
      runtimeMode: input.runtimeMode,
      planning: input.intent === "plan",
      onEvent: input.onEvent,
      approvals: new Map(),
      tools: new Map(),
      turns: Promise.resolve(),
    };
    liveRef.current = live;
    liveByThread.set(input.sessionId, live);
    resumeByThread.set(input.sessionId, { acpSessionId, cwd: input.cwd });
    live.onEvent({
      type: "session.providerBound",
      providerSessionId: acpSessionId,
    });
    live.onEvent({ type: "session.started" });
    return live;
  } catch (error) {
    acp.close(error instanceof Error ? error : new Error(String(error)));
    await stopVibeSession(input.sessionId);
    throw error;
  }
}

async function applyModelSelection(
  live: Live,
  input: HarnessSessionInput,
): Promise<void> {
  const modelId = nativeModelId(input.model).trim();
  if (!modelId || modelId === "default" || modelId === live.modelId) return;
  await live.acp.request(
    "session/set_config_option",
    { sessionId: live.acpSessionId, configId: "model", value: modelId },
    CONTROL_TIMEOUT_MS,
  );
  live.modelId = modelId;
}

async function applyRuntimeMode(live: Live): Promise<void> {
  const modeId = vibeModeId(live.runtimeMode, live.planning);
  if (modeId === live.modeId) return;
  // A Vibe without this agent keeps its own mode; the permission policy in
  // handlePermission still applies Irgatos's access level.
  if (live.modes.length > 0 && !live.modes.includes(modeId)) return;
  await live.acp.request(
    "session/set_mode",
    { sessionId: live.acpSessionId, modeId },
    CONTROL_TIMEOUT_MS,
  );
  live.modeId = modeId;
}

async function prompt(live: Live, input: SendTurnInput): Promise<void> {
  try {
    const blocks = vibePromptBlocks(input.text, input.attachments);
    if (blocks.length === 0) return;
    const pending = live.acp.request(
      "session/prompt",
      { sessionId: live.acpSessionId, prompt: blocks },
      PROMPT_TIMEOUT_MS,
    );
    input.onAccepted?.();
    await pending;
  } catch (error) {
    if (live.cancelled) return;
    const detail = error instanceof Error ? error.message : String(error);
    live.onEvent({ type: "session.error", message: vibeTurnError(detail) });
    throw error;
  }
}

function handleNotification(live: Live, method: string, params: unknown): void {
  if (method !== "session/update") return;
  const events = eventsFromAcpUpdate(params);
  for (const event of events) rememberTool(live, event);
  for (const event of live.subagents.route(params, events)) {
    live.onEvent(event);
  }
}

function rememberTool(live: Live, event: HarnessEvent): void {
  if (event.type !== "tool.started" && event.type !== "tool.updated") return;
  const known = live.tools.get(event.callId) ?? {};
  live.tools.delete(event.callId);
  live.tools.set(event.callId, {
    title: event.title || known.title,
    kind: event.kind || known.kind,
    preview: event.preview ?? known.preview,
  });
  if (live.tools.size > TOOL_MEMORY) {
    const oldest = live.tools.keys().next().value;
    if (oldest !== undefined) live.tools.delete(oldest);
  }
}

async function handleRequest(
  live: Live,
  id: number,
  method: string,
  params: unknown,
): Promise<void> {
  if (method === "session/request_permission") {
    await handlePermission(live, id, params);
    return;
  }
  if (method === "elicitation/create") {
    // Vibe's ask-user tool. Irgatos has no ACP form UI yet; declining makes
    // Vibe ask in its reply instead, where the user can answer normally.
    await live.acp.respond(id, { action: "decline" }).catch(() => undefined);
    return;
  }
  await live.acp
    .respondError(id, { code: -32601, message: `Method not found: ${method}` })
    .catch(() => undefined);
}

async function handlePermission(
  live: Live,
  id: number,
  params: unknown,
): Promise<void> {
  const request = permissionRequestFromAcp(params);
  const known = request.callId ? live.tools.get(request.callId) : undefined;
  const kind = request.kind || known?.kind;
  const title =
    known?.title && (!request.title || request.title === "Permission")
      ? known.title
      : request.title;
  const preview = request.preview ?? known?.preview;

  const options = readPermissionOptions(asRecord(params)?.options);
  const ask = {
    planning: live.planning,
    kind,
    // What the call would run; a send is never answered without the user.
    command: [title, preview?.title].filter(Boolean).join("\n"),
    optionIds: options.ids.length > 0 ? options.ids : request.optionIds,
    optionKinds: options.kinds,
  };
  const automatic = vibeAutomaticOption({ ...ask, runtimeMode: live.runtimeMode });
  if (automatic) {
    await respondPermission(live, id, automatic.optionId);
    return;
  }

  live.onEvent({
    type: "approval.requested",
    requestId: id,
    title,
    kind,
    callId: request.callId,
    preview,
  });
  let always = false;
  const decision = await new Promise<ApprovalDecision>((resolve) => {
    live.approvals.set(id, {
      ask,
      answer: (answer, allowAlways) => {
        always = allowAlways === true && answer === "allow";
        resolve(answer);
      },
    });
  });
  live.approvals.delete(id);
  live.onEvent({ type: "approval.resolved", requestId: id, decision });
  await respondPermission(
    live,
    id,
    vibeDecisionOption(decision, ask.optionIds, ask.optionKinds, always),
  );
}

async function respondPermission(
  live: Live,
  id: number,
  optionId: string,
): Promise<void> {
  await live.acp.respond(id, {
    outcome: { outcome: "selected", optionId },
  });
}

function resolveApprovals(live: Live): void {
  for (const pending of live.approvals.values()) pending.answer("deny");
  live.approvals.clear();
}
