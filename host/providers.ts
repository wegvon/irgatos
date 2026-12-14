import * as codex from "../src/integrations/harness/providers/codex/codex";
import * as claude from "../src/integrations/harness/providers/claude/claude";
import * as cursor from "../src/integrations/harness/providers/cursor/cursor";
import * as grok from "../src/integrations/harness/providers/grok/grok";
import * as opencode from "../src/integrations/harness/providers/opencode/opencode";
import * as pi from "../src/integrations/harness/providers/pi/pi";
import * as omp from "../src/integrations/harness/providers/omp/omp";
import * as fx from "../src/integrations/harness/providers/fx/fx";
import * as hermes from "../src/integrations/harness/providers/hermes/hermes";
import * as vibe from "../src/integrations/harness/providers/vibe/vibe";
import * as antigravity from "../src/integrations/harness/providers/antigravity/antigravity";
import * as devin from "../src/integrations/harness/providers/devin/devin";
import type {
  SendTurnInput,
  CompactContextInput,
  ApprovalDecision,
  SteerTurnInput,
} from "../src/integrations/harness/core/types";
import type { UserQuestionReply } from "../src/features/sessions/model/userQuestion";
import type { RuntimeMode } from "../src/features/sessions/model/session";
import type { RemoteProvider } from "../src/features/connections/model/protocol";
import type { GeneratedSessionTitle } from "../src/features/sessions/model/sessionTitle";
import { generateCodexSessionTitle } from "../src/integrations/harness/providers/codex/codexTitle";
import { generateClaudeSessionTitle } from "../src/integrations/harness/providers/claude/claudeTitle";
import { generateCodexBranchName } from "../src/integrations/harness/providers/codex/codexGit";
import { generateClaudeBranchName } from "../src/integrations/harness/providers/claude/claudeGit";
import { generateCursorSessionTitle } from "../src/integrations/harness/providers/cursor/cursorTitle";
import { generateGrokSessionTitle } from "../src/integrations/harness/providers/grok/grokTitle";
import { generateOpenCodeSessionTitle } from "../src/integrations/harness/providers/opencode/opencodeTitle";
import {
  generatePiSessionTitle,
  generateOmpSessionTitle,
} from "../src/integrations/harness/providers/pi/piTitle";
import {
  PI_FLAVOR,
  OMP_FLAVOR,
} from "../src/integrations/harness/providers/pi/piFlavor";
import { respondQuestion as respondPiQuestion } from "../src/integrations/harness/providers/pi/piFamily";
import { forkClaudeTranscript } from "./claude-accounts";

export type HostForkInput = {
  providerSessionId: string;
  providerAccountId?: string;
  /** User turns the copy keeps; absent keeps the whole conversation. */
  keepTurns?: number;
  /** The first user message left out, to check the cut. */
  nextPrompt?: string;
};

export type HostRewindInput = {
  sessionId: string;
  cwd: string;
  providerSessionId?: string;
  providerAccountId?: string;
  /** User turns before the message being replaced. */
  keepTurns: number;
  /** The text of the message being replaced. */
  replacedPrompt: string;
};

export interface HostProvider {
  send(input: SendTurnInput): Promise<void>;
  compact?(input: CompactContextInput): Promise<void>;
  cancel(id: string): Promise<void>;
  stop(id: string): Promise<void>;
  bind(
    id: string,
    providerId: string,
    cwd: string,
    providerAccountId?: string,
  ): void;
  /** Adds a message to the running turn. Providers without it get the
   * message queued until the turn ends. */
  steer?(input: SteerTurnInput): Promise<void>;
  /** Copies the provider conversation; resolves the copy's id, or null when
   * it cannot be placed (the fork then starts from a recap). */
  fork?(input: HostForkInput): Promise<string | null>;
  /** Leaves the provider ready to take a replacement for the last message. */
  rewindLastTurn?(input: HostRewindInput): Promise<void>;
  approve(id: string, request: number, decision: ApprovalDecision): void;
  /** Applies a new access mode to the running turn; see HarnessAdapter. */
  setRuntimeMode?(id: string, mode: RuntimeMode): void;
  answer(id: string, request: number, reply: UserQuestionReply): void;
  generateTitle?(input: {
    sessionId: string;
    cwd: string;
    message: string;
    providerAccountId?: string;
  }): Promise<GeneratedSessionTitle | null>;
  generateBranchName?(
    cwd: string,
    message: string,
    providerAccountId?: string,
  ): Promise<string | null>;
}

export const hostProviders: Record<RemoteProvider, HostProvider> = {
  codex: {
    send: codex.sendCodexTurn,
    compact: codex.compactCodexContext,
    cancel: codex.cancelCodexTurn,
    stop: codex.forgetCodexSession,
    bind: codex.bindCodexSession,
    approve: codex.respondCodexApproval,
    answer: codex.respondCodexQuestion,
    generateTitle: generateCodexSessionTitle,
    generateBranchName: generateCodexBranchName,
  },
  claude: {
    send: claude.sendClaudeTurn,
    compact: claude.compactClaudeContext,
    cancel: claude.cancelClaudeTurn,
    stop: claude.forgetClaudeSession,
    bind: claude.bindClaudeSession,
    steer: claude.steerClaudeTurn,
    fork: forkClaudeTranscript,
    rewindLastTurn: rewindClaudeLastTurn,
    approve: claude.respondClaudeApproval,
    setRuntimeMode: claude.setClaudeRuntimeMode,
    answer: claude.respondClaudeQuestion,
    generateTitle: generateClaudeSessionTitle,
    generateBranchName: generateClaudeBranchName,
  },
  cursor: {
    send: cursor.sendCursorTurn,
    cancel: cursor.cancelCursorTurn,
    stop: cursor.forgetCursorSession,
    bind: cursor.bindCursorSession,
    approve: cursor.respondCursorApproval,
    answer: cursor.respondCursorQuestion,
    generateTitle: generateCursorSessionTitle,
  },
  grok: {
    send: grok.sendGrokTurn,
    compact: grok.compactGrokContext,
    cancel: grok.cancelGrokTurn,
    stop: grok.forgetGrokSession,
    bind: grok.bindGrokSession,
    approve: grok.respondGrokApproval,
    answer: grok.respondGrokQuestion,
    generateTitle: generateGrokSessionTitle,
  },
  opencode: {
    send: opencode.sendOpenCodeTurn,
    compact: opencode.compactOpenCodeContext,
    cancel: opencode.cancelOpenCodeTurn,
    stop: opencode.forgetOpenCodeSession,
    bind: opencode.bindOpenCodeSession,
    approve: opencode.respondOpenCodeApproval,
    answer: opencode.respondOpenCodeQuestion,
    generateTitle: generateOpenCodeSessionTitle,
  },
  pi: {
    send: pi.sendPiTurn,
    compact: pi.compactPiContext,
    cancel: pi.cancelPiTurn,
    stop: pi.forgetPiSession,
    bind: pi.bindPiSession,
    approve: pi.respondPiApproval,
    answer: (id, request, reply) =>
      respondPiQuestion(PI_FLAVOR, id, request, reply),
    generateTitle: generatePiSessionTitle,
  },
  omp: {
    send: omp.sendOmpTurn,
    compact: omp.compactOmpContext,
    cancel: omp.cancelOmpTurn,
    stop: omp.forgetOmpSession,
    bind: omp.bindOmpSession,
    approve: omp.respondOmpApproval,
    answer: (id, request, reply) =>
      respondPiQuestion(OMP_FLAVOR, id, request, reply),
    generateTitle: generateOmpSessionTitle,
  },
  fx: {
    send: fx.sendFxTurn,
    cancel: fx.cancelFxTurn,
    stop: fx.forgetFxSession,
    bind: fx.bindFxSession,
    approve: fx.respondFxApproval,
    answer: unsupportedQuestion,
  },
  vibe: {
    send: vibe.sendVibeTurn,
    cancel: vibe.cancelVibeTurn,
    stop: vibe.forgetVibeSession,
    bind: vibe.bindVibeSession,
    // Vibe takes one prompt at a time (steerVibeTurn always defers), so
    // follow-ups sent mid-turn queue on the host.
    approve: vibe.respondVibeApproval,
    setRuntimeMode: vibe.setVibeRuntimeMode,
    answer: unsupportedQuestion,
  },
  hermes: {
    send: hermes.sendHermesTurn,
    cancel: hermes.cancelHermesTurn,
    stop: hermes.forgetHermesSession,
    bind: hermes.bindHermesSession,
    approve: hermes.respondHermesApproval,
    answer: unsupportedQuestion,
  },
  antigravity: {
    send: antigravity.sendAntigravityTurn,
    cancel: antigravity.cancelAntigravityTurn,
    stop: antigravity.forgetAntigravitySession,
    bind: antigravity.bindAntigravitySession,
    approve: antigravity.respondAntigravityApproval,
    setRuntimeMode: antigravity.setAntigravityRuntimeMode,
    // Antigravity cannot take a message mid-turn (canSteer: false), so
    // follow-ups queue; its ask_question cards are answered here.
    answer: antigravity.respondAntigravityQuestion,
  },
  devin: {
    send: devin.sendDevinTurn,
    compact: devin.compactDevinContext,
    cancel: devin.cancelDevinTurn,
    stop: devin.forgetDevinSession,
    bind: devin.bindDevinSession,
    approve: devin.respondDevinApproval,
    answer: unsupportedQuestion,
    generateTitle: ({ sessionId }) =>
      devin
        .waitForDevinSessionTitle(sessionId)
        .then((title) => (title ? { title, workItem: null } : null)),
  },
};

/** Claude rewinds by resuming a copy of its transcript that ends before the
 * replaced prompt; editing the first message starts a fresh conversation. */
async function rewindClaudeLastTurn(input: HostRewindInput): Promise<void> {
  if (!input.providerSessionId || input.keepTurns === 0) {
    await claude.forgetClaudeSession(input.sessionId);
    return;
  }
  const fork = await forkClaudeTranscript({
    providerSessionId: input.providerSessionId,
    providerAccountId: input.providerAccountId,
    keepTurns: input.keepTurns,
    nextPrompt: input.replacedPrompt,
  });
  if (!fork)
    throw new Error("Claude Code could not rewind this conversation; fork it instead");
  await claude.forgetClaudeSession(input.sessionId);
  claude.bindClaudeSession(input.sessionId, fork, input.cwd, input.providerAccountId);
}

function unsupportedQuestion(): never {
  throw new Error("This provider does not support questions");
}
