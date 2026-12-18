import type { Session } from "../../../features/sessions/model/session";
import { rememberAppCliPath } from "../../../features/irgats/model/shellSteps";
import { orchestrator, shellPath } from "../../../features/orchestration/model/orchestration";
import { invoke } from "@tauri-apps/api/core";
import { VOICE_MODE_CONTEXT } from "../../../features/voice/model/spokenReply";
import { outsideActionsContextFor } from "../../../features/irgats/model/outsideActions";
import {
  browserPageContext,
  browserToolsContext,
  claimBrowserPage,
  claimBrowserToolsHint,
  PAGE_EXCERPT_CHARS,
} from "../../../features/browser/model/browserAgent";
import { browserPageExcerpt } from "../../../platform/tauri/browser";
import {
  claimCodeSearchHint,
  codeSearchContext,
} from "../../../features/settings/model/semanticSearch";
import {
  claimCodeGraphHint,
  codeGraphContext,
} from "../../../features/code-graph/model/codeGraph";
import {
  claimSecretsHint,
  secretsContext,
} from "../../../features/secrets/model/secrets";
import { waitingOnUserContext } from "../../../features/voice/model/waitingDesk";
import { planGoalContext } from "../../../features/goals/model/goalContext";
import { siblingThreadsContext } from "../../../features/irgats/model/irgatThreads";
import {
  adhdEnabledFor,
  planAdhdContext,
} from "../../../features/adhd/model/adhdMode";
import {
  planPonytailContext,
  ponytailAppliesToSession,
  ponytailEnabledFor,
  ponytailLevelFor,
} from "../../../features/ponytail/model/ponytailMode";
import {
  planStandingPrompt,
} from "../../../features/sessions/model/standingPrompt";
import { rehandRulesAfterCompaction } from "../../../features/sessions/model/handedRules";
import {
  findIrgat,
  listIrgats,
  irgatForSession,
  irgatLook,
} from "../../../features/irgats/model/irgat";
import {
  loadIrgatFiles,
  IRGAT_PROMPT_VERSION,
  planAgentContext,
  irgatContext,
  irgatTurn,
} from "../../../features/irgats/model/irgatFiles";
import { recallForIrgatTurn } from "../../../features/irgats/model/memoryBear";
import { staffTurnContext } from "../../../features/team-portal/model/staffSecurity";
import {
  groupMemoryConversation,
  groupSeatOf,
} from "../../../features/irgats/model/irgatGroupSeats";
import { placeGroupTurnContext } from "../../../features/irgats/model/irgatGroupContext";
import { contextRatio } from "../../../features/sessions/model/contextUsage";
import {
  claimMacToolsHint,
  installedMacTools,
  macToolsContext,
} from "../../../features/macTools/model/macTools";
import {
  habitPostsContext,
  isHiddenRun,
  unseenHabitPosts,
} from "../../../features/irgats/model/irgatHabits";
import {
  liveTurnsContext,
  unseenLiveTurns,
} from "../../../features/voice/live/liveTranscript";
import {
  type planRotation,
} from "../../../features/irgats/model/irgatRotation";
import { mailContext, peekMailHint } from "../../../features/mail/model/mail";
import { irgatToolsAccess } from "../../../features/irgats/model/mainIrgat";
import { isFreeChatSession } from "../../../features/freechat/model/freeChat";
import {
  irgatContextScope,
  owningIrgatId,
} from "../../../features/irgats/model/irgatContextScope";
import type { SubmitOptions } from "./sessionHelpers";
import type { SessionTurnContext } from "./sessionTurnContext";

/** What decides the context the app adds to a local turn's prompt. */
export type TurnAppContextInput = {
  sessionId: string;
  current: Session;
  options?: SubmitOptions;
  irgat: boolean;
  rawCommand: boolean;
  /** An orchestration proposal is being planned this turn. */
  proposing: boolean;
  promptText: string;
  irgatFirstTurn: boolean;
  goalFirstTurn: boolean;
  irgatRotation?: ReturnType<typeof planRotation>;
  editedResend: boolean;
  operatorMatched: boolean;
  workCwd: string;
  /** The prompt so far; the app's context is placed around it. */
  sendText: string;
};

/**
 * Puts together what the app adds to the user's message for a local turn:
 * an Irgat's soul and memory, MemoryBear recall, ADHD/Ponytail/standing and
 * goal prompts, and one-time hints for app tools, code search, secrets, the
 * Browser, Mac tools and Mail. Returns the final prompt and what to record
 * once the provider has it.
 */
export async function buildTurnAppContext(
  ctx: Pick<SessionTurnContext, "sessionsRef" | "activeSessionIdRef">,
  turn: TurnAppContextInput,
) {
  const { sessionsRef, activeSessionIdRef } = ctx;
  const {
    sessionId,
    current,
    options,
    irgat,
    rawCommand,
    proposing: proposalDraft,
    promptText,
    irgatFirstTurn,
    goalFirstTurn,
    irgatRotation,
    editedResend,
    operatorMatched,
    workCwd,
  } = turn;
  let sendText = turn.sendText;
  // Before any plan below reads its receipt.
  rehandRulesAfterCompaction(current);
  // The Irgat whose MemoryBear memory this turn is written into once it settles.
  let memoryBearIrgat:
    | { id: string; name: string; conversationId: string; userText: string }
    | undefined;
  // The agent's soul and memory live in its folder. A native session
  // is handed them once, and memory again only when it changes.
  const irgatRecord = irgat ? irgatForSession(sessionId) : undefined;
  const agentLook = irgatRecord ? irgatLook(irgatRecord) : undefined;
  // A group seat speaks as its Irgat, so it recalls and remembers too:
  // for the room's own words, not the wrapped prompt the seat is sent.
  const groupSeat = groupSeatOf(sessionId);
  const memoryOwner =
    irgatRecord ?? (groupSeat ? findIrgat(groupSeat.irgatId) : undefined);
  const memoryQuery = groupSeat ? (groupSeat.query ?? "") : promptText;
  // Long-term recall runs while the turn is put together; a slow or
  // offline MemoryBear costs at most its short timeout and adds nothing.
  const recallsMemory =
    !!memoryOwner &&
    !rawCommand &&
    !proposalDraft &&
    !options?.internal &&
    !options?.irgatSessionCompletion;
  const memoryRecall =
    recallsMemory && memoryOwner
      ? recallForIrgatTurn({
          irgatId: memoryOwner.id,
          irgatName: irgatLook(memoryOwner).name,
          query: memoryQuery,
        })
      : Promise.resolve(null);
  if (recallsMemory && memoryOwner)
    memoryBearIrgat = {
      id: memoryOwner.id,
      name: irgatLook(memoryOwner).name,
      conversationId: groupSeat
        ? groupMemoryConversation(groupSeat.groupId)
        : sessionId,
      // Another Irgat's irgats.send is not the user speaking.
      userText: options?.fromIrgat
        ? `[Message from Irgat ${options.fromIrgat.name}]: ${memoryQuery}`
        : memoryQuery,
    };
  const agentFiles = irgatRecord
    ? await loadIrgatFiles(irgatRecord.id).catch(() => undefined)
    : undefined;
  // Who it is counts as part of its soul: a rename or a change to its
  // projects is handed over too, and so is a change to the fixed rules.
  const otherIrgats = irgatRecord
    ? listIrgats()
        .filter((other) => other.id !== irgatRecord.id)
        .map((other) => irgatLook(other).name)
    : [];
  const handedFiles = agentFiles &&
    agentLook && {
      ...agentFiles,
      soulHash: `${agentFiles.soulHash}:${agentLook.name}:${agentLook.projects
        .map((project) => project.path)
        .join(
          "|",
        )}:${otherIrgats.join("|")}:${IRGAT_PROMPT_VERSION}:${JSON.stringify(
        [
          agentLook.mailAccess ?? null,
          agentLook.abilities ?? [],
          irgatRecord ? irgatToolsAccess(irgatRecord) : null,
        ],
      )}`,
    };
  let agentPlan = handedFiles
    ? planAgentContext(sessionId, current.providerSessionId, handedFiles, {
        contextRatio: contextRatio(current.context),
      })
    : undefined;
  const handAgent = agentPlan ? agentPlan.soul : irgatFirstTurn;
  // What the app adds to the user's message rather than them.
  const appContext: string[] = [];
  let agentContextAt = -1;
  if (options?.resumeContext) appContext.push(options.resumeContext);
  if (irgatRotation) {
    appContext.push(irgatRotation.brief(sessionId));
  }
  // Habit posts land in the chat outside any turn, so the Irgat's
  // session has not seen them; the next message carries them once.
  const habitPosts = irgat ? unseenHabitPosts(current.blocks) : [];
  if (habitPosts.length) {
    appContext.push(habitPostsContext(habitPosts));
  }
  // Likewise what was said in a Live voice call since the last turn.
  const liveTurns = unseenLiveTurns(current.blocks);
  if (liveTurns.length) appContext.push(liveTurnsContext(liveTurns));
  if (options?.readAloud) appContext.push(VOICE_MODE_CONTEXT);
  // What other agents already asked the user, so this one does not ask again.
  if (
    irgat &&
    !options?.internal &&
    !options?.irgatSessionCompletion &&
    !options?.fromIrgat
  ) {
    // A specialist hears only about its own chats and projects.
    const scope = irgatRecord ? irgatContextScope(irgatRecord) : undefined;
    const waiting = waitingOnUserContext(
      sessionId,
      undefined,
      scope &&
        ((session) => scope({ sessionId: session.id, cwd: session.cwd })),
    );
    if (waiting) appContext.push(waiting);
    const outside = outsideActionsContextFor(sessionId, undefined, scope);
    if (outside) appContext.push(outside);
  }
  // What its other chats just did, so it is never a blind clone of them.
  if (irgatRecord && !rawCommand && !proposalDraft && !options?.internal) {
    const threads = siblingThreadsContext(
      irgatRecord,
      sessionId,
      sessionsRef.current,
      Date.now(),
    );
    if (threads) appContext.push(threads);
  }
  if (
    agentFiles &&
    agentLook &&
    agentPlan &&
    (agentPlan.soul || agentPlan.memory || agentPlan.state)
  ) {
    const context = irgatContext(
      agentLook,
      agentFiles,
      agentPlan,
      otherIrgats,
    );
    if (context) {
      agentContextAt = appContext.length;
      appContext.push(context);
    }
  }
  const recalled = await memoryRecall;
  if (recalled) appContext.push(recalled);
  // A command owns its arguments, and a plan proposal has a fixed shape.
  const adhdPlan =
    rawCommand || proposalDraft
      ? {}
      : planAdhdContext(
          sessionId,
          current.providerSessionId,
          adhdEnabledFor(sessionId),
          { force: !!editedResend },
        );
  if (adhdPlan.context) appContext.push(adhdPlan.context);
  const ponytailPlan =
    rawCommand ||
    proposalDraft ||
    !ponytailAppliesToSession(current, { isIrgat: irgat })
      ? {}
      : planPonytailContext(
          sessionId,
          current.providerSessionId,
          ponytailEnabledFor(sessionId),
          ponytailLevelFor(sessionId),
          { force: !!editedResend },
        );
  if (ponytailPlan.context) appContext.push(ponytailPlan.context);
  // The user's standing prompt from Settings > Chat, once per conversation.
  const standingPlan =
    rawCommand || proposalDraft
      ? {}
      : planStandingPrompt(sessionId, current.providerSessionId, {
          force: !!editedResend,
        });
  if (standingPlan.context) appContext.push(standingPlan.context);
  // The goal this chat works on: what done means, and how to report it.
  const goalPlan =
    rawCommand ||
    proposalDraft ||
    irgat ||
    current.ephemeral ||
    current.inboxAsk ||
    isFreeChatSession(current) ||
    orchestrator.forSession(sessionId)
      ? {}
      : planGoalContext(sessionId, goalFirstTurn);
  if (goalPlan.context) appContext.push(goalPlan.context);
  if (operatorMatched || handAgent) {
    const cli = `${shellPath(await appCliPath())} app`;
    appContext.push(
      `<irgat_app>\n${handAgent ? "App access is always enabled in this thread." : "The user's Operator command enables app access in this thread, including later turns without the command."} You can start session tabs or split session panes right or down, list and create project worktrees, choose a new session's checkout, read, continue, stop, archive or delete other project sessions, save unsent drafts, organize session folders, and read or write saved notes through its local CLI. Run \`${cli} --help\` when you need the exact commands and JSON fields. When reading another session, start with its latest two or three user/assistant exchanges. Request older exchanges with nextBefore or a larger excerpt only if needed. The CLI uses a session credential already in your environment; never print it. New sessions inherit this session's permission mode unless runtimeMode is set explicitly. For a new session with a draft, call sessions.start with its prompt and draft:true; do not submit a seed prompt. The returned ID can be used as besideSessionId to split its pane again or moved into a folder immediately. A normal sessions.start submits its prompt but returns after acceptance, so do not wait for that agent to finish before organizing it.\n</irgat_app>`,
    );
  }
  // Orchestration sessions carry no app credential, so only ordinary
  // sessions hear about code search, once each, in indexed projects.
  if (
    !rawCommand &&
    !orchestrator.forSession(sessionId) &&
    (await claimCodeSearchHint(sessionId, workCwd))
  ) {
    const cli = `${shellPath(await appCliPath())} app`;
    appContext.push(codeSearchContext(cli));
  }
  // Sessions launched with the project's `graphify` MCP server hear about it once.
  const graphSummary = rawCommand
    ? null
    : await claimCodeGraphHint(sessionId, workCwd, current.harness);
  if (graphSummary !== null) appContext.push(codeGraphContext(graphSummary));
  // Any chat can ask for a secret without seeing it; it hears how once.
  if (
    !rawCommand &&
    !orchestrator.forSession(sessionId) &&
    claimSecretsHint(sessionId)
  ) {
    const cli = `${shellPath(await appCliPath())} app`;
    appContext.push(secretsContext(cli));
  }
  // Any chat can see and use the Browser; it hears how once, and
  // hears about the page beside it whenever that page changes.
  if (!rawCommand && !orchestrator.forSession(sessionId)) {
    if (claimBrowserToolsHint(sessionId)) {
      const cli = `${shellPath(await appCliPath())} app`;
      appContext.push(browserToolsContext(cli));
    }
    // Only the chat on screen is beside the page; a hidden run never is.
    const browserPage =
      !current.ephemeral &&
      !isHiddenRun(sessionId) &&
      sessionId === activeSessionIdRef.current
        ? claimBrowserPage(sessionId)
        : null;
    if (browserPage) {
      // A slow page only costs the excerpt, never the message.
      const excerpt = await Promise.race([
        browserPageExcerpt(PAGE_EXCERPT_CHARS).catch(() => null),
        new Promise<null>((resolve) => setTimeout(resolve, 1500, null)),
      ]);
      appContext.push(browserPageContext(browserPage, excerpt));
    }
  }
  // Any chat can read with the user's own command-line tools; it
  // hears which are installed, once.
  // An Irgat (its runs, seats and the chats it starts too) hears of
  // them only with Tools access.
  const toolsOwner =
    irgatRecord ?? findIrgat(owningIrgatId(sessionId) ?? "");
  if (
    !rawCommand &&
    !orchestrator.forSession(sessionId) &&
    (!toolsOwner || irgatToolsAccess(toolsOwner) === "all") &&
    claimMacToolsHint(sessionId)
  ) {
    const tools = macToolsContext(
      `${shellPath(await appCliPath())} app`,
      await installedMacTools(),
    );
    if (tools) appContext.push(tools);
  }
  // A chat started from the Mail page hears about its thread once per
  // provider conversation, and only once this turn was dispatched.
  const mailHintProvider = current.providerSessionId;
  const mailLink =
    rawCommand || orchestrator.forSession(sessionId)
      ? null
      : await peekMailHint(sessionId, mailHintProvider);
  if (mailLink) {
    const cli = `${shellPath(await appCliPath())} app`;
    appContext.push(mailContext(cli, mailLink));
  }
  // A Team Portal staff chat: who writes, PERSONNEL.md, and the limits; last, so it wins.
  const staff = staffTurnContext(sessionId, agentFiles?.personnel);
  if (staff) appContext.push(staff);
  // A Irgat reads who it is ahead of the message, so it never takes it
  // for something the user pasted. A command must stay first.
  const baseText = sendText;
  if (irgat && !rawCommand) sendText = irgatTurn(sendText, appContext);
  // A group seat's turn ends on what it is asked; the context goes before.
  else if (groupSeat)
    sendText = placeGroupTurnContext(sendText, appContext);
  else if (appContext.length) sendText += `\n\n${appContext.join("\n\n")}`;

  return {
    sendText,
    baseText,
    appContext,
    agentContextAt,
    agentFiles,
    agentLook,
    agentPlan,
    handedFiles,
    otherIrgats,
    irgatRecord,
    groupSeat,
    memoryBearIrgat,
    adhdPlan,
    ponytailPlan,
    standingPlan,
    goalPlan,
    mailLink,
    mailHintProvider,
  };
}

export type TurnAppContext = Awaited<ReturnType<typeof buildTurnAppContext>>;

/** The app CLI's path; remembered so habit checks know the real binary. */
async function appCliPath(): Promise<string> {
  const path = await invoke<string>("app_cli_path");
  rememberAppCliPath(path);
  return path;
}
