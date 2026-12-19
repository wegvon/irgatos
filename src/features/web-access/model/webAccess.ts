import { pendingDeploys } from "../../connections/model/deployRequest";
import { decideRemoteDeploy, remoteDeployContext } from "../../connections/model/remoteDeploy";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { ApprovalAnswer } from "../../../integrations/harness";
import { homeDir } from "../../../platform/tauri/fs";
import { projectName } from "../../../shared/lib/paths";
import {
  webApiError,
  webApiOk,
  type WebApiEnvelope,
  type WebAutoReviewOverviewWire,
  type WebPipelineRunWire,
} from "../../../contracts/webAccess";
import {
  autoReviewSessionInfo,
  autoReviewStatus,
  clearAutoReview,
  listAutoReviewStatuses,
  loadProjectAutoReview,
  loadSessionAutoReview,
  saveProjectAutoReview,
  saveSessionAutoReview,
  stopAutoReview,
  subscribeAutoReviewStatus,
  type SessionAutoReviewMode,
} from "../../code-pipeline/model/autoReview";
import { loadCodePipelineSettings } from "../../code-pipeline/model/pipelineSettings";
import {
  loadPipelineRuns,
  subscribePipelineRuns,
  type PipelineRun,
} from "../../code-pipeline/model/pipelineStore";
import {
  buildFleet,
  fleetActivity,
  fleetRequests,
  fleetSecretRequests,
} from "../../fleet/model/fleet";
import {
  isFreeChatCwd,
  resolveFreeChatDir,
} from "../../freechat/model/freeChat";
import {
  createCard,
  deleteCard,
  loadIdeas,
  moveCard,
  parseQuickIdea,
  updateCard,
  type IdeaCardInput,
  type IdeasState,
  type IdeaTask,
} from "../../ideas/model/ideas";
import {
  findIrgat,
  irgatActiveSessionIds,
  irgatForSession,
  irgatLook,
  irgatSessionIds,
  irgatState,
  listIrgats,
  updateIrgat,
  type Irgat,
  type IrgatState,
} from "../../irgats/model/irgat";
import {
  createIrgatChildSession,
  deleteIrgatChildSession,
  ensureIrgatSession,
} from "../../irgats/model/irgatWorkspace";
import {
  irgatStoredTitleMissing,
  markIrgatStoredLookupTried,
  rememberIrgatStoredSessions,
  rememberIrgatStoredTitle,
  storedIrgatSessionTitle,
} from "../../irgats/model/irgatStoredTitles";
import { loadTasks, type IrgatTask } from "../../irgats/model/irgatTasks";
import {
  textQuestion,
  textQuestionAnswer,
} from "../../sessions/model/interactiveQuestion";
import {
  carryModelSettings,
  findRemoteModel,
} from "../../connections/model/remoteModels";
import { hiddenTextNotice } from "../../mail/model/hiddenText";
import {
  MAIL_FOLDERS,
  isFromMe,
  listMail,
  loadMailAccounts,
  loadMailSettings,
  mailConnected,
  loadMailThread,
  mailQuery,
  modifyMailThread,
  senderName,
  type MailAccount,
  type MailFolderId,
  type MailPage,
  type MailThread,
} from "../../mail/model/mail";
import { loadRecents } from "../../projects/model/recents";
import { projectLook, type WebProjectLook } from "./webProjectLook";
import type { QuickLaunch } from "../../quick-composer/model/quickComposer";
import { remoteMachineServices } from "../../connections/model/remoteMachineServices";
import { remoteMachineFor } from "../../connections/model/connections";
import { parseRemotePath } from "../../connections/model/remoteProjects";
import {
  checkServices,
  serviceIds,
  serviceLabel,
  type ServiceStatus,
} from "../../service-status/model/serviceStatus";
import {
  listRecentSessions,
  upsertSession,
  wholeSessionBlocks,
  type SessionSummary,
} from "../../sessions/data/sessionStore";
import { gitBranches, type GitBranches } from "../../../platform/tauri/fs";
import {
  MAX_ATTACHMENTS,
  MAX_EMBED_BYTES,
  attachmentsFromFiles,
} from "../../sessions/model/attachments";
import { loadIrgatsEnabled } from "../../settings/model/settings";
import {
  loadAccentColor,
  loadThemeDarkLightness,
  loadThemeHue,
  loadThemePreference,
  loadThemeSaturation,
  loadThemePalette,
} from "../../settings/model/appearance";
import {
  hasProbedHarnessAvailability,
  isHarnessAvailable,
} from "../../../integrations/harness/core/availabilityState";
import {
  defaultSessionChoice,
  modelEffortSetting,
  preferredModelSettings,
  modelsFor,
  resolveModel,
  showProviderInModelPicker,
  type AgentModel,
} from "../../sessions/model/models";
import {
  HARNESSES,
  HARNESS_TITLE,
  DEFAULT_RUNTIME_MODE,
  RUNTIME_MODES,
  sessionDisplayTitle,
  sessionWorkCwd,
  type Attachment,
  type Block,
  type HarnessId,
  type RuntimeMode,
  type Session,
} from "../../sessions/model/session";
import {
  groupTurns,
  toolCallLabel,
} from "../../sessions/model/transcriptActivity";
import {
  buildQuestionReply,
  type UserQuestionReply,
} from "../../sessions/model/userQuestion";
import { loadVoiceSettings } from "../../voice/model/voiceSettings";
import {
  handleWebAgents,
  isWebAgentsAction,
  type WebAgentsDeps,
} from "./webAccessAgents";
import {
  handleWebGoals,
  isWebGoalsAction,
  type WebGoalsDeps,
} from "./webAccessGoals";
import {
  handleWebGroups,
  isWebGroupsAction,
  type WebGroupsRunner,
} from "./webAccessGroups";
import {
  handleWebProjects,
  isWebProjectsAction,
  webProjectsHost,
} from "./webAccessProjects";
import {
  handleWorkspaceAction,
  type WorkspaceDeps,
} from "./webAccessWorkspace";
import type {
  WebAppearance,
  WebBlock,
  WebBranches,
  WebEffort,
  WebHarnessChoice,
  WebHistory,
  WebImageData,
  WebModels,
  WebIrgat,
  WebIrgatChat,
  WebIrgats,
  WebMail,
  WebMailThread,
  WebOverview,
  WebWaitingTask,
  WebProjects,
  WebServices,
  WebSession,
} from "./protocol";
import {
  inboxChatPrompt,
  webInbox,
  webInboxDetail,
  webLookupDefaults,
  webSearch,
  webUsage,
  type WebLookupDeps,
} from "./webLookups";
import { settleSecretApproval, type SecretApproval } from "../../secrets/model/secrets";
import { markReview, reviewMarks } from "../../fleet/model/reviewMarks";
import { orchestrator } from "../../orchestration/model/orchestration";
import { webChanges, type ChangeFeed, type WebChange } from "./changes";

/**
 * Browser access: the Rust side serves a small page to the user's other
 * devices and relays each API call here, so the browser always reads and
 * acts on this window's live sessions.
 */
export type WebWorktree = {
  path: string;
  branch: string | null;
  isMain: boolean;
  missing?: boolean;
  locked?: boolean;
  dirty?: boolean | null;
  unpushed?: number | null;
  /** Chats on this Mac that work in it; empty is not known for a remote one. */
  sessionIds?: string[];
};

export type WebAccessDeps = {
  sessions: () => readonly Session[];
  /** What the desktop Fleet lists: open chats plus runs on other machines. */
  fleetSessions?: () => readonly Session[];
  /** A chat in a project on another machine, read from its host: the tab's
   * own state only fills in while its pane is polling. */
  remoteSession?: (session: Session) => Promise<Session | undefined>;
  /** Deletes a remote chat's conversation on its host; false when it has none. */
  removeRemote?: (session: Session) => Promise<boolean>;
  /** Settings, titles and catalogs of chats and projects on another machine:
   * they change on its host, which reports its own errors. */
  remote?: WebRemoteDeps;
  /** Settings > Worktrees: new chats in a git project start in a worktree. */
  newChatWorktree?: () => boolean;
  /** The project's git worktrees, on this Mac or on its machine. */
  worktrees?: (cwd: string) => Promise<WebWorktree[]>;
  /** Deletes a linked worktree with the desktop's own checks; keeps its branch. */
  removeWorktree?: (cwd: string, path: string, force: boolean) => Promise<void>;
  /** A `plan` turn asks the agent for a plan first, as the composer's Plan does. */
  submit: (
    sessionId: string,
    text: string,
    attachments: Attachment[],
    options?: { intent?: "plan" },
  ) => boolean;
  /** Loads a saved chat into this window without showing it on the Mac. */
  openStored: (sessionId: string) => Promise<Session | null>;
  /** The composer's model picker, effort and access pickers. */
  setModel: (sessionId: string, harness: HarnessId, model: string) => void;
  setModelSettings: (
    sessionId: string,
    settings: Record<string, string>,
  ) => void;
  setRuntimeMode: (sessionId: string, mode: RuntimeMode) => void;
  /** The access a new chat gets on the Mac, so the phone starts the same. */
  defaultMode?: () => RuntimeMode;
  /** Saved chats across every project, newest first. */
  history: () => Promise<SessionSummary[]>;
  /** One saved chat by id, found even when old or archived. */
  historyById: (sessionId: string) => Promise<SessionSummary[]>;
  models: (harness: HarnessId) => AgentModel[];
  branches: (cwd: string) => Promise<GitBranches>;
  /** A file on the Mac as base64, for an image a chat shows. */
  readFile: (path: string) => Promise<string>;
  /** Turns a file the page uploaded into an attachment, as a paste does. */
  attach: (file: File) => Promise<Attachment | null>;
  approve: (
    sessionId: string,
    requestId: number,
    decision: ApprovalAnswer,
  ) => void;
  /** Answers a vault approval card as the card on the Mac would. */
  answerSecretApproval: (
    blockId: string,
    approval: SecretApproval,
    answer: "once" | "chat" | "always" | "deny",
  ) => Promise<void>;
  answer: (
    sessionId: string,
    requestId: number,
    reply: UserQuestionReply,
  ) => void;
  stop: (sessionId: string) => void;
  /** Starts a new chat the way the floating composer does. */
  launch: (launch: QuickLaunch, sessionId: string) => Promise<void>;
  /** Loads an Irgat's chats into this window without showing them on the Mac. */
  irgatHost: IrgatHost;
  irgatsEnabled: () => boolean;
  /** Optional override for tests; defaults to reading tasks.json on the Mac. */
  irgatTasks?: (irgatId: string) => Promise<IrgatTask[]>;
  /** Stores a new chat before it is shown, as the desktop's own does. */
  saveSession: (session: Session) => Promise<unknown>;
  /** Renames a chat the way the sidebar does. */
  rename: (sessionId: string, title: string) => Promise<void>;
  /** The new chat's id, or undefined when this chat cannot be forked. */
  fork: (sessionId: string, turn?: Block[]) => Promise<string | undefined>;
  /** Deletes a chat without the Mac's confirmation: the page asked. */
  remove: (sessionId: string) => Promise<boolean>;
  /** Recent project folders, newest first. */
  projects: () => readonly string[];
  /** The name of the connected machine a `remote://` project lives on. */
  machineName?: (cwd: string) => Promise<string | undefined>;
  /** A project's mascot and color, as its sidebar group shows them. */
  projectLook?: (cwd: string) => WebProjectLook;
  freeChatDir: () => Promise<string>;
  choice: (cwd?: string) => { harness: HarnessId; model: string };
  harnesses: () => HarnessId[];
  modelName: (harness: HarnessId, model: string) => string;
  appearance: () => WebAppearance;
  /** The Mac user's first name, for the page's greeting. */
  owner: () => Promise<string>;
  ideas: {
    load: () => Promise<IdeasState>;
    create: (
      listId: string,
      card: IdeaCardInput,
      index?: number,
    ) => Promise<unknown>;
    update: (card: IdeaCardInput) => Promise<unknown>;
    move: (id: string, listId: string, index: number) => Promise<unknown>;
    remove: (id: string) => Promise<unknown>;
  };
  services: () => Promise<ServiceStatus[]>;
  /** Gmail through the Mac (gog), read only: nothing here sends or deletes. */
  mail: {
    configured: () => Promise<boolean>;
    accounts: () => Promise<MailAccount[]>;
    list: (
      query: string,
      accounts: string[],
      pageTokens: Record<string, string> | null,
    ) => Promise<MailPage>;
    thread: (account: string, threadId: string) => Promise<MailThread>;
    markRead: (account: string, threadId: string) => Promise<void>;
  };
  newId: () => string;
  /** Fleet agents, automations, Irgat settings and voice. */
  agents?: WebAgentsDeps;
  /** Search, Inbox and usage limits; missing where a test leaves them out. */
  lookups?: WebLookupDeps;
  /** Feed, Notes, Board and Artifacts; the app's own stores when left out. */
  workspace?: WorkspaceDeps;
  /** Goals: orchestration runs, gate results and Resume, from the app. */
  goals?: Omit<WebGoalsDeps, "sessions">;
  /** The app's group runner, for posting into Irgat group chats. */
  groupRunner?: WebGroupsRunner;
};

/** The providers and models a machine offers, as its host lists them. */
export type WebRemoteCatalog = {
  harnesses: HarnessId[];
  models: Partial<Record<HarnessId, AgentModel[]>>;
};

export type WebRemoteConfig = {
  model: string;
  modelSettings: Record<string, string>;
  runtimeMode: RuntimeMode;
};

export type WebRemoteDeps = {
  /** The catalog of the machine behind a `remote://` project path. */
  catalog: (cwd: string) => Promise<WebRemoteCatalog>;
  /** The host's `configure` command; throws what the host refuses. */
  configure: (session: Session, config: WebRemoteConfig) => Promise<void>;
  /** The host's `sessions.update` with a new title. */
  rename: (session: Session, title: string) => Promise<void>;
  /** Starts a new chat on its host and resolves once its first turn is there. */
  start?: (launch: QuickLaunch, sessionId: string) => Promise<void>;
  /** A follow-up straight to a started chat's host, when its pane refuses it. */
  send?: (
    session: Session,
    text: string,
    attachments: Attachment[],
    intent: "default" | "plan",
  ) => Promise<void>;
};

type IrgatHost = Parameters<typeof ensureIrgatSession>[1];

let owner: Promise<string> | undefined;

/** "/Users/turel" → "Turel": the home folder is named after the account. */
export function ownerName(home: string): string {
  const name =
    home
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop() ?? "";
  return name ? name[0]!.toUpperCase() + name.slice(1) : "";
}

/** The parts that read the app's own settings and stores, not live React state. */
export const webAccessDefaults: Omit<
  WebAccessDeps,
  | "sessions"
  | "submit"
  | "fork"
  | "approve"
  | "answer"
  | "stop"
  | "launch"
  | "irgatHost"
  | "rename"
  | "remove"
  | "openStored"
  | "setModel"
  | "setModelSettings"
  | "setRuntimeMode"
> = {
  attach: async (file) => (await attachmentsFromFiles([file]))[0] ?? null,
  answerSecretApproval: settleSecretApproval,
  projects: () => loadRecents().map((project) => project.path),
  machineName: async (cwd) => {
    const environmentId = parseRemotePath(cwd)?.environmentId;
    return environmentId
      ? (await remoteMachineFor(environmentId).catch(() => undefined))?.name
      : undefined;
  },
  freeChatDir: resolveFreeChatDir,
  choice: (cwd) => defaultSessionChoice(cwd),
  harnesses: () =>
    HARNESSES.filter((id) =>
      showProviderInModelPicker(
        id,
        isHarnessAvailable(id),
        hasProbedHarnessAvailability(),
      ),
    ),
  modelName: (harness, model) => resolveModel(harness, model).name,
  appearance: () => ({
    preference: loadThemePreference(),
    hue: loadThemeHue(),
    saturation: loadThemeSaturation(),
    darkLightness: loadThemeDarkLightness(),
    accent: loadAccentColor(),
    palette: loadThemePalette(),
  }),
  owner: () => (owner ??= homeDir().then(ownerName, () => "")),
  ideas: {
    load: loadIdeas,
    create: createCard,
    update: updateCard,
    move: moveCard,
    remove: deleteCard,
  },
  services: async () => {
    const [local, machines] = await Promise.all([
      checkServices(serviceIds(loadVoiceSettings())),
      remoteMachineServices().catch(() => []),
    ]);
    return [...local, ...machines];
  },
  mail: {
    configured: () => loadMailSettings().then(mailConnected),
    accounts: () => loadMailAccounts(),
    list: listMail,
    thread: loadMailThread,
    markRead: (account, threadId) =>
      modifyMailThread(account, threadId, "read"),
  },
  irgatsEnabled: loadIrgatsEnabled,
  saveSession: upsertSession,
  newId: () => crypto.randomUUID(),
  history: () => listRecentSessions(HISTORY_LIMIT),
  historyById: (sessionId) => listRecentSessions(1, sessionId),
  models: modelsFor,
  branches: gitBranches,
  readFile: (path) => invoke<string>("read_file_base64", { path }),
  lookups: webLookupDefaults,
};

export type WebAccessStatus = {
  enabled: boolean;
  running: boolean;
  port: number;
  token: string;
  error: string | null;
  urls: string[];
  tailscale: boolean;
};

/** Newest blocks a browser gets per session; older ones stay on the Mac. */
export const WEB_TRANSCRIPT_LIMIT = 80;
/** How far "Show earlier messages" can reach back in one read. */
export const WEB_TRANSCRIPT_MAX = 2_000;
const TEXT_MAX = 20_000;
const STEP_TEXT_MAX = 4_000;
/** Saved chats the history list offers; search reaches the rest. */
const HISTORY_LIMIT = 200;
const PROJECTS_LIMIT = 200;
/** Base64 of an 8 MB image; bigger ones stay on the Mac. */
const IMAGE_MAX = 11_200_000;
/** The Fx provider has no access modes; its composer hides the picker. */
const NO_ACCESS_MODES: readonly HarnessId[] = ["fx"];

type Input = Record<string, unknown>;

function text(input: Input, key: string, max = 100_000): string {
  const value = input[key];
  if (typeof value !== "string") throw new Error(`Missing ${key}`);
  if (value.length > max) throw new Error(`${key} is too long`);
  return value;
}

/**
 * Files the page sends in pieces, each under the relay's body limit, then
 * names in its next message. Kept in memory for an hour; a message takes
 * the ones it names.
 */
type Upload = {
  name: string;
  type: string;
  parts: string[];
  length: number;
  at: number;
  file?: Attachment;
};
const uploads = new Map<string, Upload>();
const UPLOAD_TTL = 60 * 60 * 1000;
/** Base64 of the largest file a chat embeds. */
const MAX_UPLOAD_CHARS = Math.ceil(MAX_EMBED_BYTES / 3) * 4;

async function receiveUpload(deps: WebAccessDeps, input: Input) {
  if (input.release === true) {
    const ids = Array.isArray(input.files)
      ? input.files.filter((id): id is string => typeof id === "string")
      : [];
    for (const id of ids) uploads.delete(id);
    return { released: ids.length };
  }
  const now = Date.now();
  for (const [id, upload] of uploads)
    if (now - upload.at > UPLOAD_TTL) uploads.delete(id);
  const chunk = text(input, "chunk", 400_000);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(chunk))
    throw new Error("The file arrived damaged. Try again.");
  let id = typeof input.uploadId === "string" ? input.uploadId : "";
  let upload = id ? uploads.get(id) : undefined;
  if (id && !upload) throw new Error("The upload expired. Attach it again.");
  if (!upload) {
    if (uploads.size >= 50) throw new Error("Too many files at once.");
    id = crypto.randomUUID();
    upload = {
      name: text(input, "name", 200).trim() || "file",
      type: typeof input.type === "string" ? input.type.slice(0, 100) : "",
      parts: [],
      length: 0,
      at: now,
    };
    uploads.set(id, upload);
  }
  upload.parts.push(chunk);
  upload.length += chunk.length;
  upload.at = now;
  if (upload.length > MAX_UPLOAD_CHARS) {
    uploads.delete(id);
    throw new Error(
      `Files up to ${MAX_EMBED_BYTES / 1024 / 1024} MB can be attached.`,
    );
  }
  if (input.last !== true) return { uploadId: id };
  const data = upload.parts.join("");
  upload.parts = [];
  const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
  const file = await deps.attach(
    new File([bytes], upload.name, { type: upload.type }),
  );
  if (!file) {
    uploads.delete(id);
    throw new Error(`Irgatos could not attach ${upload.name}.`);
  }
  upload.file = file;
  return { uploadId: id, name: file.name, size: file.size, kind: file.kind };
}

/** The finished uploads a message names, taken out of the store. */
function takeUploads(input: Input): Attachment[] {
  const ids = Array.isArray(input.files)
    ? input.files.filter((id): id is string => typeof id === "string")
    : [];
  if (ids.length > MAX_ATTACHMENTS)
    throw new Error(`Attach up to ${MAX_ATTACHMENTS} files at a time.`);
  const files = ids.map((id) => {
    const file = uploads.get(id)?.file;
    if (!file) throw new Error("A file is missing. Attach it again.");
    return file;
  });
  for (const id of ids) uploads.delete(id);
  return files;
}

function requestId(input: Input): number {
  const value = Number(input.requestId);
  if (!Number.isSafeInteger(value)) throw new Error("Missing requestId");
  return value;
}

function irgatName(sessionId: string): string | undefined {
  const irgat = irgatForSession(sessionId);
  return irgat ? irgatLook(irgat).name : undefined;
}

/**
 * A chat open in this window. An Irgat's chats load on demand, as the Mac
 * itself only loads them when they are opened there.
 */
async function findSession(
  deps: WebAccessDeps,
  input: Input,
): Promise<Session> {
  const id = text(input, "sessionId" in input ? "sessionId" : "id", 200);
  const session =
    deps.sessions().find((entry) => entry.id === id) ??
    // A Fleet row for a run on another machine that has no tab here.
    deps.fleetSessions?.().find((entry) => entry.id === id);
  if (session) {
    if (!deps.remoteSession) return session;
    // The host has the transcript; an unreachable host falls back to the tab.
    return (await deps.remoteSession(session).catch(() => undefined)) ?? session;
  }
  if (deps.irgatsEnabled() && irgatForSession(id)) {
    const loaded = await deps.irgatHost.load(id);
    if (loaded) return loaded;
  }
  // A chat from the history opens on the page the way it opens on the Mac.
  const stored = await deps.openStored(id);
  if (stored) return stored;
  throw new Error("This chat is not open in Irgatos.");
}

function requestedIrgat(deps: WebAccessDeps, input: Input): Irgat {
  if (!deps.irgatsEnabled())
    throw new Error("Irgats are turned off on your Mac.");
  const irgat = findIrgat(text(input, "irgatId", 200));
  if (!irgat) throw new Error("That Irgat no longer exists.");
  return irgat;
}

const IDLE: IrgatState = { status: "idle" };

/**
 * The Irgat as the desktop rail shows it: its look, and the state of the
 * chat that matters most. Chats not loaded on the Mac read as idle.
 */
function webIrgat(irgat: Irgat, open: ReadonlyMap<string, Session>): WebIrgat {
  const look = irgatLook(irgat);
  const states = irgatSessionIds(irgat).flatMap((id) => {
    const session = open.get(id);
    return session ? [irgatState(session)] : [];
  });
  const state =
    states.find((entry) => entry.status === "needs-you") ??
    states.find((entry) => entry.status === "working") ??
    states[0] ??
    IDLE;
  return {
    id: irgat.id,
    name: look.name,
    mascot: { name: look.mascot, color: look.color },
    projects: look.projects.map((project) => project.name),
    status: state.status,
    ...(state.activity ? { activity: state.activity } : {}),
    ...(irgat.paused ? { paused: true } : {}),
    ...(irgat.sessionId
      ? { mainChat: webIrgatChat(irgat.sessionId, open, look.name) }
      : {}),
    chats: (irgat.childSessionIds ?? []).map((sessionId, index) =>
      webIrgatChat(sessionId, open, `Chat ${index + 1}`),
    ),
  };
}

/** One Irgat chat; one not loaded on the Mac reads its saved title. */
function webIrgatChat(
  sessionId: string,
  open: ReadonlyMap<string, Session>,
  fallback: string,
): WebIrgatChat {
  const session = open.get(sessionId);
  return {
    sessionId,
    title:
      (session
        ? sessionDisplayTitle(session.title, session.harness)
        : storedIrgatSessionTitle(sessionId)) || fallback,
    status: session ? irgatState(session).status : "idle",
  };
}

/**
 * Saved titles for Irgat chats not loaded on the Mac: recent history first,
 * then one lookup per chat older than that. Each id is read at most once.
 */
async function warmStoredIrgatTitles(
  deps: WebAccessDeps,
  ids: readonly string[],
): Promise<void> {
  let missing = ids.filter(irgatStoredTitleMissing);
  if (!missing.length) return;
  const remember = (rows: SessionSummary[]) =>
    rememberIrgatStoredSessions(
      rows.map((row) => ({
        id: row.id,
        title: sessionDisplayTitle(row.title, row.harness),
        updatedAt: row.updatedAt,
      })),
    );
  remember(await deps.history().catch(() => []));
  missing = missing.filter(irgatStoredTitleMissing);
  const found = await Promise.all(
    missing.map((id) =>
      deps
        .historyById(id)
        .then((rows) => rows.filter((row) => row.id === id))
        .catch(() => null),
    ),
  );
  remember(found.flatMap((rows) => rows ?? []));
  // A failed read is tried again on the next poll; an empty one is not.
  markIrgatStoredLookupTried(missing.filter((_, index) => found[index]));
}

function clip(value: string, max = TEXT_MAX): string {
  return value.length > max
    ? `${value.slice(0, max)}\n\n… (open on the Mac for the rest)`
    : value;
}

function shownBlock(block: Block): boolean {
  return !block.internal && !block.draft && !block.irgatSessionCompletion;
}

function toolDetail(block: Block): string | undefined {
  const preview = block.tool?.preview;
  const raw =
    (preview?.kind === "shell" ? preview.query : undefined) ??
    block.tool?.detail ??
    "";
  const detail = raw.trim();
  return detail ? clip(detail, STEP_TEXT_MAX) : undefined;
}

function toolOutput(block: Block): string | undefined {
  const output = block.tool?.preview?.output?.trim();
  return output ? clip(output, STEP_TEXT_MAX) : undefined;
}

type ImageSource = {
  name: string;
  mimeType: string;
  path?: string;
  data?: string;
};

/** The block's images in a fixed order, so `index` names one across reads. */
function imageSources(block: Block): ImageSource[] {
  return [
    ...(block.image ? [block.image] : []),
    ...(block.attachments ?? []).filter(
      (file) => file.kind === "image" && (file.data || file.path),
    ),
  ];
}

/**
 * The wire block with the vault cards in full: what an HTTP or program
 * approval does, and a value an agent asked the user to type in.
 */
export type WebSecretBlock = WebBlock & {
  secretApproval?: NonNullable<WebBlock["secretApproval"]> & {
    method?: string;
    kind?: string;
    interpreter?: boolean;
  };
  secretRequest?: {
    requestId: string;
    name: string;
    label: string;
    description: string;
    hosts: string[];
    purpose?: string;
    once: boolean;
    state: "pending" | "saved" | "declined";
  };
};

export function webBlock(block: Block, cwd: string): WebSecretBlock {
  const detail = block.tool ? toolDetail(block) : undefined;
  const output = block.tool ? toolOutput(block) : undefined;
  const images = imageSources(block);
  const files = (block.attachments ?? []).filter(
    (file) => !images.includes(file),
  );
  const at = block.sentAt ?? block.startedAt;
  return {
    id: block.id,
    role: block.role,
    text: block.role === "tool" ? "" : clip(block.text ?? ""),
    ...(block.streaming ? { streaming: true } : {}),
    ...(block.tool
      ? {
          tool: {
            label: toolCallLabel(block, cwd),
            ...(block.tool.status ? { status: block.tool.status } : {}),
            ...(block.tool.kind ? { kind: block.tool.kind } : {}),
            ...(detail ? { detail } : {}),
            ...(output ? { output } : {}),
          },
        }
      : {}),
    ...(block.approval
      ? {
          approval: {
            requestId: block.approval.requestId,
            ...(block.approval.decided
              ? { decided: block.approval.decided }
              : {}),
          },
        }
      : {}),
    ...(block.secretApproval
      ? {
          secretApproval: {
            name: block.secretApproval.name,
            label: block.secretApproval.label,
            target: block.secretApproval.target,
            action: block.secretApproval.action,
            ...(block.secretApproval.method ? { method: block.secretApproval.method } : {}),
            ...(block.secretApproval.kind ? { kind: block.secretApproval.kind } : {}),
            ...(block.secretApproval.program ? { program: block.secretApproval.program } : {}),
            ...(block.secretApproval.interpreter ? { interpreter: true } : {}),
            state: block.secretApproval.state,
          },
        }
      : {}),
    ...(block.secretRequest
      ? {
          secretRequest: {
            requestId: block.secretRequest.requestId,
            name: block.secretRequest.name,
            label: block.secretRequest.label,
            description: block.secretRequest.description,
            hosts: block.secretRequest.hosts,
            ...(block.secretRequest.purpose ? { purpose: block.secretRequest.purpose } : {}),
            once: block.secretRequest.once,
            state: block.secretRequest.state,
          },
        }
      : {}),
    ...(files.length ? { files: files.map((file) => file.name) } : {}),
    ...(images.length
      ? { images: images.map((image, index) => ({ index, name: image.name })) }
      : {}),
    ...(at ? { at } : {}),
    ...(block.durationMs ? { durationMs: block.durationMs } : {}),
  };
}

/** Vault cards and deploys a chat waits on, which `requests` leaves out. */
function waitsOutsideRequests(session: Session) {
  if (session.worktreeRemoved) return {};
  const secrets = fleetSecretRequests(session);
  const deploys = pendingDeploys(session.deployRequests);
  return {
    ...(secrets.length ? { secrets } : {}),
    ...(deploys.length ? { deploys } : {}),
  };
}

function placeLabel(session: Session): string {
  if (isFreeChatCwd(session.cwd)) return "Chat";
  return irgatName(session.id) ?? projectName(session.cwd);
}

function harnessChoice(
  deps: WebAccessDeps,
  harness: HarnessId,
  model: string,
): WebHarnessChoice {
  return {
    harness,
    title: HARNESS_TITLE[harness] ?? harness,
    model,
    modelName: deps.modelName(harness, model),
  };
}

const SERVICES_TTL_MS = 60_000;
let servicesCache: { at: number; value: Promise<ServiceStatus[]> } | null =
  null;

/** One check a minute is plenty; the page asks every time it refreshes. */
function cachedServices(deps: WebAccessDeps, fresh: boolean) {
  const now = Date.now();
  if (fresh || !servicesCache || now - servicesCache.at > SERVICES_TTL_MS) {
    const value = deps.services();
    servicesCache = { at: now, value };
    value.catch(() => {
      if (servicesCache?.value === value) servicesCache = null;
    });
  }
  return servicesCache.value;
}

export function resetWebAccessCacheForTest() {
  servicesCache = null;
}

async function boardOfList(deps: WebAccessDeps, listId: string) {
  const state = await deps.ideas.load();
  for (const board of state.boards)
    if (board.lists.some((list) => list.id === listId)) return board;
  throw new Error("That idea list no longer exists.");
}

async function findCard(deps: WebAccessDeps, id: string) {
  const state = await deps.ideas.load();
  for (const board of state.boards)
    for (const list of board.lists) {
      const card = list.cards.find((entry) => entry.id === id);
      if (card) return card;
    }
  throw new Error("That idea no longer exists.");
}

function tasks(value: unknown): IdeaTask[] {
  if (!Array.isArray(value)) throw new Error("Missing tasks");
  return value.slice(0, 200).map((task) => {
    const entry = (task ?? {}) as Record<string, unknown>;
    if (typeof entry.id !== "string" || typeof entry.text !== "string")
      throw new Error("Invalid task");
    return {
      id: entry.id,
      text: entry.text.slice(0, 2_000),
      done: !!entry.done,
    };
  });
}

/** Answers one relayed call. Throws with a message the browser shows. */
export async function handleWebAccess(
  deps: WebAccessDeps,
  action: string,
  input: Input,
): Promise<unknown> {
  switch (action) {
    case "overview": {
      // Same review marks and teams as the desktop Fleet.
      const listed = (deps.fleetSessions ?? deps.sessions)();
      const remoteSession = deps.remoteSession;
      // A remote tab's own busy flag can be stale; its host knows whether the
      // run still goes on or waits on the user.
      const fresh = remoteSession
        ? await Promise.all(
            listed.map(async (session) =>
              session.busy && session.cwd.startsWith("remote://")
                ? ((await remoteSession(session).catch(() => undefined)) ??
                  session)
                : session,
            ),
          )
        : listed;
      const fleet = buildFleet(fresh, {
        irgatName,
        reviews: reviewMarks(),
        runs: orchestrator.snapshot(),
      });
      let waitingTasks: WebWaitingTask[] = [];
      if (deps.irgatsEnabled()) {
        const readTasks = deps.irgatTasks ?? loadTasks;
        const lists = await Promise.all(
          listIrgats().map(async (irgat) => {
            const look = irgatLook(irgat);
            const items = await readTasks(irgat.id).catch(() => [] as IrgatTask[]);
            return items
              .filter((task) => task.status === "waiting_user")
              .map((task): WebWaitingTask => ({
                irgatId: irgat.id,
                irgatName: look.name,
                color: irgat.color,
                ...((task.sourceSessionId ?? irgat.sessionId)
                  ? { sessionId: task.sourceSessionId ?? irgat.sessionId }
                  : {}),
                task,
              }));
          }),
        );
        waitingTasks = lists
          .flat()
          .sort(
            (a, b) =>
              Date.parse(a.task.updatedAt) - Date.parse(b.task.updatedAt),
          );
      }
      const attachReview = <T extends { sessionId: string }>(entries: T[]) =>
        entries.map((entry) => {
          const review = autoReviewStatus(entry.sessionId);
          return review ? { ...entry, autoReview: review } : entry;
        });
      const overview: WebOverview = {
        needsYou: attachReview(fleet.needsYou),
        ...(waitingTasks.length ? { waitingTasks } : {}),
        running: attachReview(fleet.running),
        review: attachReview(fleet.review),
        interrupted: attachReview(fleet.interrupted),
        idle: attachReview(fleet.idle),
        appearance: deps.appearance(),
        owner: await deps.owner(),
        at: Date.now(),
      };
      return overview;
    }
    case "session": {
      const session = await findSession(deps, input);
      const cwd = sessionWorkCwd(session);
      const irgat = irgatForSession(session.id);
      const look = irgat ? irgatLook(irgat) : undefined;
      const blocks = session.blocks.filter(shownBlock);
      const limit = transcriptLimit(input.limit);
      const view: WebSession = {
        id: session.id,
        title: sessionDisplayTitle(session.title, session.harness),
        harness: session.harness,
        model: deps.modelName(session.harness, session.model),
        ...(look
          ? {
              irgat: look.name,
              mascot: { name: look.mascot, color: look.color },
            }
          : {}),
        cwd: session.cwd,
        projectLabel: placeLabel(session),
        ...(session.branch && !isFreeChatCwd(session.cwd)
          ? { branch: session.branch }
          : {}),
        busy: !!session.busy,
        ...(session.busy ? { activity: fleetActivity(session) } : {}),
        requests: fleetRequests(session),
        ...waitsOutsideRequests(session),
        ...(cwd !== session.cwd ? { workCwd: cwd } : {}),
        omitted: Math.max(0, blocks.length - limit),
        blocks: blocks.slice(-limit).map((block) => webBlock(block, cwd)),
        deletable: irgat?.sessionId !== session.id,
        modelId: session.model,
        ...(NO_ACCESS_MODES.includes(session.harness)
          ? {}
          : { runtimeMode: session.runtimeMode }),
        ...effortOf(deps, session),
        autoReview: autoReviewSessionInfo(
          session.id,
          isFreeChatCwd(session.cwd) ? "" : session.cwd,
        ),
      };
      return view;
    }
    case "image": {
      const session = await findSession(deps, input);
      const block = session.blocks.find(
        (entry) => entry.id === text(input, "blockId", 200),
      );
      const image = block
        ? imageSources(block)[Number(input.index)]
        : undefined;
      if (!image) throw new Error("That image is no longer in the chat.");
      const data = image.data ?? (await deps.readFile(image.path!));
      if (data.length > IMAGE_MAX)
        throw new Error("This image is too large to show here.");
      const result: WebImageData = { mimeType: image.mimeType, data };
      return result;
    }
    case "history": {
      const open = new Set(deps.sessions().map((entry) => entry.id));
      const rows = await deps.history();
      const result: WebHistory = {
        chats: rows
          .filter(
            (row) =>
              !open.has(row.id) &&
              !row.archived &&
              !row.draft &&
              !row.sidebarHidden &&
              !row.orchestrationLeadId &&
              !irgatForSession(row.id),
          )
          .map((row) => ({
            sessionId: row.id,
            title: sessionDisplayTitle(row.title, row.harness),
            harness: row.harness,
            projectLabel: isFreeChatCwd(row.cwd)
              ? "Chat"
              : projectName(row.cwd),
            ...(row.branch && !isFreeChatCwd(row.cwd)
              ? { branch: row.branch }
              : {}),
            updatedAt: row.updatedAt,
          })),
      };
      return result;
    }
    case "models": {
      // A project on another machine lists what its host can run.
      const cwd = typeof input.cwd === "string" ? input.cwd : "";
      const catalog = isRemotePath(cwd)
        ? await remoteCatalog(deps, cwd)
        : undefined;
      const result: WebModels = {
        harnesses: (catalog?.harnesses ?? deps.harnesses()).map((harness) => ({
          harness,
          title: HARNESS_TITLE[harness] ?? harness,
          models: (catalog
            ? (catalog.models[harness] ?? [])
            : deps.models(harness)
          ).map((model) => {
            const effort = modelEffortSetting(model);
            return {
              id: model.id,
              name: model.name,
              ...(effort
                ? {
                    effort: {
                      default: effort.value,
                      options: effort.options.map((option) => option.value),
                    },
                  }
                : {}),
            };
          }),
        })),
      };
      return result;
    }
    case "branches": {
      const cwd = typeof input.cwd === "string" ? input.cwd : "";
      if (!deps.projects().includes(cwd))
        throw new Error("Pick one of your projects.");
      const found = await deps.branches(cwd).catch(() => null);
      const result: WebBranches = {
        current: found?.current ?? "",
        branches: (found?.branches ?? [])
          .filter((branch) => !branch.remote)
          .map((branch) => branch.name),
      };
      return result;
    }
    case "worktrees": {
      const cwd = typeof input.cwd === "string" ? input.cwd : "";
      if (!deps.projects().includes(cwd))
        throw new Error("Pick one of your projects.");
      if (!deps.worktrees) throw new Error("Worktrees are not available here.");
      return { worktrees: await deps.worktrees(cwd) };
    }
    case "removeWorktree": {
      const cwd = typeof input.cwd === "string" ? input.cwd : "";
      if (!deps.projects().includes(cwd))
        throw new Error("Pick one of your projects.");
      if (!deps.removeWorktree)
        throw new Error("Worktrees are not available here.");
      const path = text(input, "path", 4096).trim();
      if (!path) throw new Error("Choose a worktree to delete.");
      await deps.removeWorktree(cwd, path, input.force === true);
      return { removed: true };
    }
    case "setModel": {
      const session = await findSession(deps, input);
      const harness = text(input, "harness", 100) as HarnessId;
      const asked = text(input, "model", 300);
      const remote = isRemotePath(session.cwd);
      const catalog = remote ? await remoteCatalog(deps, session.cwd) : undefined;
      // A chat on another machine keeps its provider: its host only
      // switches models within it.
      if (remote && harness !== session.harness)
        throw new Error(
          `A chat on another machine keeps its provider (${session.harness}).`,
        );
      if (!(catalog?.harnesses ?? deps.harnesses()).includes(harness))
        throw new Error(
          remote
            ? "That provider is not available on this chat's machine."
            : "That provider is not available on your Mac.",
        );
      const known = catalog ? (catalog.models[harness] ?? []) : deps.models(harness);
      const listed = remote
        ? findRemoteModel(known, asked)
        : known.find((entry) => entry.id === asked);
      if (known.length && !listed)
        throw new Error(
          remote
            ? "That model is not available on this chat's machine."
            : "That model is not available on your Mac.",
        );
      const model = listed?.id ?? asked;
      // An effort given with the model is checked against the new model and
      // applied with it, so the switch and the level land as one change.
      const effort = typeof input.effort === "string" ? input.effort.trim() : "";
      const picked = listed ?? resolveModel(harness, model);
      const setting = effort ? modelEffortSetting(picked) : undefined;
      if (effort && !setting)
        throw new Error("This model has no effort levels to choose from.");
      if (setting && !setting.options.some((option) => option.value === effort))
        throw new Error(
          `No effort "${effort}". Use one of: ${setting.options.map((option) => option.value).join(", ")}.`,
        );
      if (remote) {
        // The chat's own values carry over where the new model takes them;
        // what the Mac used last has no say on another machine.
        const saved = session.modelSettings ?? {};
        const modelSettings = listed
          ? carryModelSettings(listed.settings ?? [], saved)
          : saved;
        await configureRemote(deps, session, {
          model,
          modelSettings: setting
            ? { ...modelSettings, [setting.id]: effort }
            : modelSettings,
        });
        return setting ? { model, effort } : { model };
      }
      deps.setModel(session.id, harness, model);
      if (setting)
        deps.setModelSettings(session.id, {
          ...preferredModelSettings(picked, session.modelSettings),
          [setting.id]: effort,
        });
      return setting ? { model, effort } : { model };
    }
    case "setEffort": {
      const session = await findSession(deps, input);
      const remote = isRemotePath(session.cwd);
      const effort = remote
        ? effortOf(
            deps,
            session,
            (await remoteCatalog(deps, session.cwd)).models[session.harness] ??
              [],
          ).effort
        : effortOf(deps, session).effort;
      const value = text(input, "value", 100);
      if (!effort || !effort.options.some((option) => option.value === value))
        throw new Error("This model has no such effort level.");
      const modelSettings = { ...session.modelSettings, [effort.id]: value };
      if (remote) await configureRemote(deps, session, { modelSettings });
      else deps.setModelSettings(session.id, modelSettings);
      return { effort: value };
    }
    case "setMode": {
      const session = await findSession(deps, input);
      const mode = runtimeMode(input.mode);
      if (!mode || NO_ACCESS_MODES.includes(session.harness))
        throw new Error("Pick one of the access modes.");
      if (isRemotePath(session.cwd))
        await configureRemote(deps, session, { runtimeMode: mode });
      else deps.setRuntimeMode(session.id, mode);
      return { mode };
    }
    case "reviewMark": {
      const session = await findSession(deps, input);
      const state = input.state;
      if (state !== "reviewed" && state !== "later" && state !== null)
        throw new Error("Choose reviewed, later or null.");
      if (typeof input.turnAt !== "number")
        throw new Error("Missing turnAt.");
      markReview(session.id, input.turnAt, state);
      return { marked: state };
    }
    case "renameChat": {
      const session = await findSession(deps, input);
      const title = text(input, "title", 200).trim();
      if (!title) throw new Error("Give the chat a name.");
      if (isRemotePath(session.cwd)) await remoteDeps(deps).rename(session, title);
      else await deps.rename(session.id, title);
      return { renamed: true };
    }
    case "forkChat": {
      const session = await findSession(deps, input);
      const blockId =
        typeof input.blockId === "string" ? input.blockId.slice(0, 200) : "";
      // An Irgat chat holds only its latest page; the message may be older.
      const blocks =
        blockId && session.irgatTranscript
          ? await wholeSessionBlocks(session)
          : session.blocks;
      const turn = blockId
        ? groupTurns(blocks).find((entry) =>
            entry.some((block) => block.id === blockId),
          )
        : undefined;
      if (blockId && !turn)
        throw new Error("That message is not in this chat anymore.");
      const sessionId = await deps.fork(session.id, turn);
      if (!sessionId) throw new Error("This chat cannot be forked right now.");
      return { sessionId };
    }
    case "deleteChat": {
      const session = await findSession(deps, input);
      const irgat = irgatForSession(session.id);
      if (irgat?.sessionId === session.id)
        throw new Error(
          "This is the Irgat's own chat. Delete the Irgat on your Mac.",
        );
      // A chat on another machine goes from its host first, so a failure
      // leaves the tab to try again rather than an orphan on the host.
      const remote =
        session.cwd.startsWith("remote://") && deps.removeRemote
          ? await deps.removeRemote(session)
          : false;
      const tabless =
        !deps.sessions().some((entry) => entry.id === session.id) &&
        !!deps.fleetSessions?.().some((entry) => entry.id === session.id);
      if (tabless) {
        if (!remote)
          throw new Error("Irgatos could not delete this chat right now.");
        return { deleted: true };
      }
      // An Irgat's chat leaves its list only once storage lets it go.
      const removed = irgat
        ? await deleteIrgatChildSession(irgat.id, session.id, () =>
            deps.remove(session.id),
          )
        : await deps.remove(session.id);
      if (!removed)
        throw new Error("Irgatos could not delete this chat right now.");
      return { deleted: true };
    }
    case "upload":
      return receiveUpload(deps, input);
    case "send": {
      const session = await findSession(deps, input);
      const message = text(input, "text").trim();
      const hasFiles = Array.isArray(input.files) && input.files.length > 0;
      if (!message && !hasFiles) throw new Error("Write a message first.");
      const attachments = takeUploads(input);
      const sent = await (input.plan === true
        ? deps.submit(session.id, message, attachments, { intent: "plan" })
        : deps.submit(session.id, message, attachments));
      if (sent) return { sent: true };
      // A remote chat's pane may be missing, loading or stuck; its host can
      // still take the turn, or say why not.
      const remoteSend = isRemotePath(session.cwd) ? deps.remote?.send : undefined;
      if (!remoteSend)
        throw new Error("Irgatos could not send this message right now.");
      await remoteSend(
        session,
        message,
        attachments,
        input.plan === true ? "plan" : "default",
      );
      return { sent: true };
    }
    case "approval": {
      const session = await findSession(deps, input);
      const id = requestId(input);
      const decision = input.decision;
      if (decision !== "allow" && decision !== "deny" && decision !== "allowAll")
        throw new Error("Decision must be allow or deny");
      const open = fleetRequests(session).flatMap((request) =>
        request.kind === "approval" ? [request.requestId] : [],
      );
      if (!open.includes(id))
        throw new Error("This request was already answered.");
      if (decision !== "allowAll") {
        deps.approve(session.id, id, decision);
        return { decided: decision };
      }
      // A habit's or task's hidden run asks through its Irgat's chat: trust
      // that run (and the habit), not the chat, which already has full access.
      const relayed = session.blocks.find(
        (block) =>
          block.irgatHabit && block.approval?.requestId === id && !block.approval.decided,
      );
      if (relayed) {
        deps.approve(session.id, id, "allowAll");
        return { decided: "allow" };
      }
      // A host changes a chat's access only between turns, and a request
      // waits inside one: allowing all cannot be honored there.
      if (isRemotePath(session.cwd))
        throw new Error(
          "A chat on another machine cannot switch to full access while it runs. Allow this request, then change its access when the turn ends.",
        );
      // Full access stops the asking for the rest of this chat, as the
      // composer's access picker does; what already waits is allowed too.
      if (!NO_ACCESS_MODES.includes(session.harness))
        deps.setRuntimeMode(session.id, "full-access");
      for (const requestId of open) deps.approve(session.id, requestId, "allow");
      return { decided: "allow", allowed: open.length };
    }
    case "secretApproval": {
      const session = await findSession(deps, input);
      const blockId = typeof input.blockId === "string" ? input.blockId : "";
      const answer = input.answer;
      if (answer !== "once" && answer !== "chat" && answer !== "always" && answer !== "deny")
        throw new Error("Answer must be once, chat, always or deny");
      const approval = session.blocks.find((block) => block.id === blockId)?.secretApproval;
      if (!approval || approval.state !== "pending")
        throw new Error("This approval was already answered.");
      // "Always" lists a program for the value; a shell runs any script, so never.
      if (answer === "always" && (!approval.program || approval.interpreter))
        throw new Error(
          "Always only answers a card giving a value to a program that is not a shell (use once, chat or deny).",
        );
      await deps.answerSecretApproval(blockId, approval, answer);
      return { answered: answer };
    }
    case "deploy": {
      const session = await findSession(deps, input);
      const decision = input.decision;
      if (decision !== "deploy" && decision !== "deny")
        throw new Error("Decision must be deploy or deny");
      const request = pendingDeploys(session.deployRequests).find(
        (entry) => entry.id === input.requestId,
      );
      if (!request) throw new Error("This deploy request was already answered.");
      if (!remoteDeployContext(session.id))
        throw new Error("Open this chat on the Mac to answer its deploy request.");
      if (decision === "deny") {
        await decideRemoteDeploy(session.id, request, "deny");
        return { decided: "deny" };
      }
      // A deploy can take minutes; its progress and result show in the chat.
      void decideRemoteDeploy(session.id, request, "deploy").catch((error: unknown) =>
        console.warn("[irgat] Mac deploy from the phone failed", error),
      );
      return { decided: "deploy" };
    }
    case "answer": {
      const session = await findSession(deps, input);
      const prompt = session.pendingQuestion ?? textQuestion(session);
      if (!prompt || prompt.requestId !== requestId(input))
        throw new Error("This question was already answered.");
      const answers = stringLists(input.answers);
      const custom = strings(input.custom);
      const reply =
        input.skip === true
          ? ({ kind: "skipped" } as const)
          : buildQuestionReply(prompt.questions, answers, custom);
      // Answers that match no question would reach the agent as a skip.
      if (input.skip !== true && reply.kind === "skipped")
        throw new Error(
          "These answers match none of the questions. Answer with their ids, or skip.",
        );
      // A question parsed from the reply has no live tool call: answer it as a turn.
      if (!session.pendingQuestion) {
        const answer = textQuestionAnswer(prompt, reply);
        if (await deps.submit(session.id, answer, [])) return { answered: reply.kind };
        const remoteSend = isRemotePath(session.cwd) ? deps.remote?.send : undefined;
        if (!remoteSend) throw new Error("Irgatos could not send this answer right now.");
        await remoteSend(session, answer, [], "default");
        return { answered: reply.kind };
      }
      deps.answer(session.id, prompt.requestId, reply);
      return { answered: reply.kind };
    }
    case "stop": {
      const session = await findSession(deps, input);
      const reviewActive = autoReviewStatus(session.id)?.state === "reviewing";
      if (reviewActive) stopAutoReview(session.id);
      if (session.busy) deps.stop(session.id);
      return { stopped: !!session.busy || reviewActive };
    }
    case "autoReview": {
      const settings = loadCodePipelineSettings();
      const filterId = typeof input.id === "string" ? input.id.trim() : "";
      const filterCwd = typeof input.cwd === "string" ? input.cwd.trim() : "";
      const open = (deps.fleetSessions ?? deps.sessions)();
      const byId = new Map(open.map((entry) => [entry.id, entry]));
      const statusMap = listAutoReviewStatuses();
      const seen = new Set<string>();
      const sessions: NonNullable<WebAutoReviewOverviewWire["sessions"]> = [];
      const addSession = (sessionId: string) => {
        if (seen.has(sessionId)) return;
        seen.add(sessionId);
        const session = byId.get(sessionId);
        const project =
          session && !isFreeChatCwd(session.cwd) ? session.cwd : "";
        if (filterCwd && project !== filterCwd) return;
        const info = autoReviewSessionInfo(sessionId, project);
        if (!filterId && !info.status && info.mode === "inherit") return;
        sessions.push({
          sessionId,
          ...(session
            ? {
                title: sessionDisplayTitle(session.title, session.harness),
                ...(project ? { project } : {}),
                projectLabel: placeLabel(session),
                ...(session.branch && !isFreeChatCwd(session.cwd)
                  ? { branch: session.branch }
                  : {}),
              }
            : {}),
          mode: info.mode,
          enabled: info.enabled,
          ...(info.status ? { status: info.status } : {}),
        });
      };
      if (filterId) {
        addSession(filterId);
      } else {
        for (const id of Object.keys(statusMap)) addSession(id);
        for (const session of open) {
          if (loadSessionAutoReview(session.id) !== "inherit") {
            addSession(session.id);
          }
        }
      }
      const shapePipeline = (run: PipelineRun): WebPipelineRunWire => ({
        id: run.id,
        title: run.title,
        mode: run.mode,
        projectCwd: run.projectCwd,
        ...(run.worktreeCwd ? { worktreeCwd: run.worktreeCwd } : {}),
        ...(run.branch ? { branch: run.branch } : {}),
        ...(run.baseBranch ? { baseBranch: run.baseBranch } : {}),
        status: run.status,
        ...(run.statusDetail ? { statusDetail: run.statusDetail } : {}),
        round: run.round,
        maxRounds: run.maxRounds,
        ...(run.builderSessionId
          ? { builderSessionId: run.builderSessionId }
          : {}),
        ...(run.reviewerSessionId
          ? { reviewerSessionId: run.reviewerSessionId }
          : {}),
        reviews: run.reviews.map((review) => ({
          round: review.round,
          verdict: review.verdict,
          summary: review.summary,
          findingsCount: review.findings.length,
          findings: review.findings,
          ...(review.score !== undefined ? { score: review.score } : {}),
          ...(review.dqReasons?.length ? { dqReasons: review.dqReasons } : {}),
          at: review.at,
        })),
        ...(run.pr
          ? {
              pr: {
                repo: run.pr.repo,
                number: run.pr.number,
                url: run.pr.url,
                title: run.pr.title,
                state: run.pr.state,
              },
            }
          : {}),
        ...(run.error ? { error: run.error } : {}),
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
        ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
      });
      const pipelines = loadPipelineRuns()
        .filter((run) => !filterCwd || run.projectCwd === filterCwd)
        .filter(
          (run) =>
            !filterId ||
            run.builderSessionId === filterId ||
            run.reviewerSessionId === filterId,
        )
        .slice(0, 20)
        .map(shapePipeline);
      const result: WebAutoReviewOverviewWire = {
        settings: {
          enabled: settings.enabled,
          reviewerHarness: settings.reviewer.harness,
          reviewerModel: settings.reviewer.model,
          maxPatchRounds: settings.maxPatchRounds,
          targetScore: settings.targetScore,
        },
        projects: deps
          .projects()
          .slice(0, PROJECTS_LIMIT)
          .filter((path) => !filterCwd || path === filterCwd)
          .map((path) => ({
            path,
            label: projectName(path),
            autoReview: loadProjectAutoReview(path),
          })),
        sessions,
        pipelines,
      };
      return result;
    }
    case "setAutoReview": {
      const cwd = typeof input.cwd === "string" ? input.cwd.trim() : "";
      if (cwd && typeof input.enabled === "boolean") {
        if (!deps.projects().includes(cwd))
          throw new Error("Pick one of your projects.");
        saveProjectAutoReview(cwd, input.enabled);
        webChanges.note({ type: "overview" });
        return { project: cwd, autoReview: input.enabled };
      }
      const session = await findSession(deps, input);
      const project = isFreeChatCwd(session.cwd) ? "" : session.cwd;
      const action =
        typeof input.action === "string" ? input.action.trim() : "";
      if (action === "stop") {
        stopAutoReview(session.id);
        webChanges.note({ type: "session", sessionId: session.id });
        webChanges.note({ type: "overview" });
        return {
          sessionId: session.id,
          stopped: true,
          autoReview: autoReviewSessionInfo(session.id, project),
        };
      }
      if (action === "clear") {
        clearAutoReview(session.id);
        webChanges.note({ type: "session", sessionId: session.id });
        webChanges.note({ type: "overview" });
        return {
          sessionId: session.id,
          cleared: true,
          autoReview: autoReviewSessionInfo(session.id, project),
        };
      }
      const mode = typeof input.mode === "string" ? input.mode.trim() : "";
      if (mode !== "inherit" && mode !== "on" && mode !== "off") {
        throw new Error(
          'Pass mode ("inherit", "on" or "off"), action ("stop" or "clear"), or project cwd with enabled.',
        );
      }
      saveSessionAutoReview(session.id, mode as SessionAutoReviewMode);
      webChanges.note({ type: "session", sessionId: session.id });
      webChanges.note({ type: "overview" });
      return {
        sessionId: session.id,
        autoReview: autoReviewSessionInfo(session.id, project),
      };
    }
    case "projects": {
      const chat = deps.choice();
      const result: WebProjects = {
        projects: [
          {
            path: "",
            label: "Chat",
            choice: harnessChoice(deps, chat.harness, chat.model),
          },
          ...(await Promise.all(
            deps
              .projects()
              .slice(0, PROJECTS_LIMIT)
              .map(async (path) => {
                const choice = deps.choice(path);
                const machine = isRemotePath(path)
                  ? await deps.machineName?.(path)
                  : undefined;
                return {
                  path,
                  label: projectName(path),
                  choice: harnessChoice(deps, choice.harness, choice.model),
                  autoReview: loadProjectAutoReview(path),
                  look: (deps.projectLook ?? projectLook)(path),
                  ...(isRemotePath(path) ? { machine: machine ?? "Remote" } : {}),
                };
              }),
          )),
        ],
        mode: deps.defaultMode?.() ?? DEFAULT_RUNTIME_MODE,
        harnesses: deps
          .harnesses()
          .map((harness) =>
            harnessChoice(
              deps,
              harness,
              deps.choice().harness === harness
                ? deps.choice().model
                : resolveModel(harness).id,
            ),
          ),
      };
      return result;
    }
    case "newChat": {
      const prompt = text(input, "text").trim();
      const hasFiles = Array.isArray(input.files) && input.files.length > 0;
      if (!prompt && !hasFiles)
        throw new Error("Write what the chat should do.");
      const path = typeof input.cwd === "string" ? input.cwd : "";
      if (path && !deps.projects().includes(path))
        throw new Error("Pick one of your projects.");
      const cwd = path || (await deps.freeChatDir());
      const fallback = deps.choice(path || undefined);
      // A project on another machine runs what its host offers, not this Mac.
      const remote = isRemotePath(path);
      const catalog = remote ? await remoteCatalog(deps, path) : undefined;
      const harnesses = catalog?.harnesses ?? deps.harnesses();
      const askedHarness =
        typeof input.harness === "string" ? input.harness.trim() : "";
      if (askedHarness && !harnesses.includes(askedHarness as HarnessId))
        throw new Error(
          `No provider "${askedHarness}"${remote ? " on this project's machine" : ""}. Use one of: ${harnesses.join(", ")}.`,
        );
      // Left unasked, the project's default provider stays where its host
      // has it; otherwise the host's own first provider takes the chat.
      const harness =
        (askedHarness as HarnessId) ||
        (harnesses.includes(fallback.harness) || !harnesses.length
          ? fallback.harness
          : (harnesses.find((entry) => catalog?.models[entry]?.length) ??
            harnesses[0]));
      const picked = typeof input.model === "string" ? input.model.trim() : "";
      const known = catalog ? (catalog.models[harness] ?? []) : deps.models(harness);
      const find = (id: string) =>
        remote
          ? findRemoteModel(known, id)
          : known.find((entry) => entry.id === id);
      const preferred =
        harness === fallback.harness ? fallback.model : resolveModel(harness).id;
      // A model asked for by name must exist: falling back quietly would
      // run the work on a model nobody chose.
      if (picked && known.length && !find(picked))
        throw new Error(
          `No model "${picked}" for ${harness}${remote ? " on this project's machine" : ""}. Use one of: ${known.map((entry) => entry.id).join(", ")}.`,
        );
      const model = picked
        ? (find(picked)?.id ?? picked)
        : remote && known.length && !find(preferred)
          ? known[0].id
          : (find(preferred)?.id ?? preferred);
      const askedEffort =
        typeof input.effort === "string" ? input.effort.trim() : "";
      let modelSettings: Record<string, string> | undefined;
      if (askedEffort) {
        const setting = modelEffortSetting(
          find(model) ?? resolveModel(harness, model),
        );
        if (!setting)
          throw new Error("This model has no effort levels to choose from.");
        if (!setting.options.some((option) => option.value === askedEffort))
          throw new Error(
            `No effort "${askedEffort}". Use one of: ${setting.options.map((option) => option.value).join(", ")}.`,
          );
        modelSettings = { [setting.id]: askedEffort };
      }
      const mode = runtimeMode(input.mode);
      // `worktree`: a branch to start a new worktree from, "HEAD" for the
      // project's current branch, "current" for its current checkout, or
      // "auto" for a worktree whenever the project uses git. Left out, the
      // Settings default decides.
      const asked = typeof input.worktree === "string" ? input.worktree.trim() : "";
      const inCheckout = asked === "current";
      const auto = asked === "auto";
      let base = inCheckout || auto ? "" : asked;
      if (base && !path) throw new Error("A worktree needs a project.");
      const wantsDefault =
        !!path && (auto || (!asked && !!deps.newChatWorktree?.()));
      if (base || wantsDefault) {
        const found = await deps.branches(path).catch(() => null);
        if (base === "HEAD" || wantsDefault) {
          // A project with no git branch has no worktrees: the default
          // quietly keeps its checkout; an explicit request is refused.
          if (!found?.current && base === "HEAD")
            throw new Error("This project has no git branch to start a worktree from.");
          base = found?.current ?? "";
        } else if (!found?.branches.some((branch) => branch.name === base))
          throw new Error("That branch is no longer in the project.");
      }
      const attachments = takeUploads(input);
      const sessionId = deps.newId();
      const askedAutoReview =
        typeof input.autoReview === "string" ? input.autoReview.trim() : "";
      if (
        askedAutoReview === "on" ||
        askedAutoReview === "off" ||
        askedAutoReview === "inherit"
      ) {
        saveSessionAutoReview(sessionId, askedAutoReview);
      }
      // A remote chat starts on its host before this returns, so a failure
      // comes back here and no empty tab is left behind.
      const start = (remote && deps.remote?.start) || deps.launch;
      await start(
        {
          prompt,
          ...(attachments.length ? { attachments } : {}),
          cwd,
          harness,
          model,
          ...(modelSettings ? { modelSettings } : {}),
          reveal: false,
          ...(mode && !NO_ACCESS_MODES.includes(harness)
            ? { runtimeMode: mode }
            : {}),
          ...(input.plan === true ? { intent: "plan" as const } : {}),
          ...(base
            ? { workspaceMode: "worktree" as const, worktreeBase: base }
            : path && !inCheckout
              ? {}
              : { workspaceMode: "current" as const }),
        },
        sessionId,
      );
      return { sessionId };
    }
    case "irgats": {
      const enabled = deps.irgatsEnabled();
      const open = new Map(deps.sessions().map((entry) => [entry.id, entry]));
      const roster = enabled ? listIrgats() : [];
      await warmStoredIrgatTitles(
        deps,
        roster.flatMap((irgat) =>
          irgatActiveSessionIds(irgat).filter((id) => !open.has(id)),
        ),
      );
      const result: WebIrgats = {
        enabled,
        irgats: roster.map((irgat) => webIrgat(irgat, open)),
      };
      return result;
    }
    case "irgatOpen": {
      const irgat = requestedIrgat(deps, input);
      const chat = typeof input.sessionId === "string" ? input.sessionId : "";
      if (chat && !irgatSessionIds(irgat).includes(chat))
        throw new Error("That chat no longer belongs to this Irgat.");
      // The main chat goes through the Irgat, which starts it again if lost.
      const session =
        chat && chat !== irgat.sessionId
          ? await deps.irgatHost.load(chat)
          : await ensureIrgatSession(irgat.id, deps.irgatHost);
      if (!session) throw new Error("Irgatos could not open this chat.");
      return { sessionId: session.id };
    }
    case "irgatNewChat": {
      const irgat = requestedIrgat(deps, input);
      const parent = await ensureIrgatSession(irgat.id, deps.irgatHost);
      if (!parent) throw new Error("Irgatos could not open this Irgat.");
      const titleOf = (id: string) =>
        deps.sessions().find((entry) => entry.id === id)?.title ??
        storedIrgatSessionTitle(id);
      // Unloaded chats still hold their "Chat N" names.
      const loaded = new Set(deps.sessions().map((entry) => entry.id));
      await warmStoredIrgatTitles(
        deps,
        irgatSessionIds(irgat).filter((id) => !loaded.has(id)),
      );
      const title =
        typeof input.title === "string"
          ? input.title.replace(/\s+/g, " ").trim().slice(0, 120).trim()
          : "";
      const child = createIrgatChildSession(irgat.id, parent, titleOf, {
        title,
      });
      try {
        // A row with nothing stored behind it could not be opened later.
        if (!(await deps.saveSession(child)))
          throw new Error("Irgatos could not save the new chat.");
      } catch (error) {
        updateIrgat(irgat.id, (current) => ({
          ...current,
          childSessionIds: current.childSessionIds?.filter(
            (id) => id !== child.id,
          ),
        }));
        throw error;
      }
      rememberIrgatStoredTitle(child.id, child.title, Date.now());
      deps.irgatHost.add(child);
      return { sessionId: child.id, title: child.title };
    }
    case "ideas":
      return deps.ideas.load();
    case "ideaAdd": {
      const listId = text(input, "listId", 200);
      const board = await boardOfList(deps, listId);
      const parsed = parseQuickIdea(text(input, "text", 2_000), board.labels);
      if (!parsed.title) throw new Error("Write the idea first.");
      const card: IdeaCardInput = {
        id: deps.newId(),
        title: parsed.title,
        description: "",
        labelIds: parsed.labelIds,
        project: null,
        tasks: [],
        dueAt: null,
      };
      await deps.ideas.create(listId, card, 0);
      return { id: card.id };
    }
    case "ideaUpdate": {
      const current = await findCard(deps, text(input, "id", 200));
      const title =
        "title" in input ? text(input, "title", 2_000).trim() : current.title;
      if (!title) throw new Error("An idea needs a title.");
      await deps.ideas.update({
        id: current.id,
        title,
        description:
          "description" in input
            ? text(input, "description", 50_000)
            : current.description,
        labelIds: current.labelIds,
        project: current.project,
        tasks: "tasks" in input ? tasks(input.tasks) : current.tasks,
        dueAt: current.dueAt,
      });
      return { updated: true };
    }
    case "ideaMove": {
      const card = await findCard(deps, text(input, "id", 200));
      const listId = text(input, "listId", 200);
      await boardOfList(deps, listId);
      const index = Number.isSafeInteger(input.index) ? Number(input.index) : 0;
      await deps.ideas.move(card.id, listId, Math.max(0, index));
      return { moved: true };
    }
    case "ideaDelete": {
      const card = await findCard(deps, text(input, "id", 200));
      await deps.ideas.remove(card.id);
      return { deleted: true };
    }
    case "services": {
      const services = await cachedServices(deps, input.fresh === "1");
      const result: WebServices = {
        services: services.map((service) => ({
          ...service,
          label: service.label ?? serviceLabel(service.id),
        })),
      };
      return result;
    }
    case "search":
      return webSearch(lookups(deps), deps.sessions(), text(input, "q", 500));
    case "inbox":
      return webInbox(lookups(deps), deps.sessions(), input.fresh === "1");
    case "inboxItem":
      return webInboxDetail(
        lookups(deps),
        deps.sessions(),
        text(input, "key", 500),
      );
    case "inboxStart": {
      const { prompt, cwd: path } = await inboxChatPrompt(
        lookups(deps),
        text(input, "key", 500),
        typeof input.text === "string" ? input.text.slice(0, 100_000) : "",
      );
      const cwd = path || (await deps.freeChatDir());
      const { harness, model } = deps.choice(path || undefined);
      const sessionId = deps.newId();
      await deps.launch(
        {
          prompt,
          cwd,
          harness,
          model,
          reveal: false,
          ...(path ? {} : { workspaceMode: "current" as const }),
        },
        sessionId,
      );
      return { sessionId };
    }
    case "usage":
      return webUsage(lookups(deps), deps.harnesses(), input.fresh === "1");
    case "mail": {
      const configured = await deps.mail.configured();
      if (!configured) {
        const result: WebMail = {
          configured,
          accounts: [],
          threads: [],
          more: "",
          errors: [],
        };
        return result;
      }
      const accounts = await deps.mail.accounts();
      const folder = MAIL_FOLDERS.some((f) => f.id === input.folder)
        ? (input.folder as MailFolderId)
        : MAIL_FOLDERS[0].id;
      const search = typeof input.search === "string" ? input.search : "";
      const account = typeof input.account === "string" ? input.account : "";
      const ids = accounts.some((a) => a.id === account)
        ? [account]
        : accounts.map((a) => a.id);
      const more = typeof input.more === "string" ? input.more : "";
      const page = await deps.mail.list(
        mailQuery(folder, search.slice(0, 500)),
        ids,
        more ? strings(JSON.parse(more)) : null,
      );
      const result: WebMail = {
        configured,
        accounts: accounts.map(({ id, email }) => ({ id, email })),
        threads: page.threads.map((row) => ({
          account: row.account,
          id: row.id,
          subject: row.subject,
          from: row.from,
          sender: senderName(row.from),
          snippet: row.snippet,
          date: row.date,
          unread: row.unread,
          messageCount: row.messageCount,
        })),
        more: Object.keys(page.nextPageTokens).length
          ? JSON.stringify(page.nextPageTokens)
          : "",
        errors: page.errors,
      };
      return result;
    }
    case "mailThread": {
      const account = text(input, "account", 500);
      const id = text(input, "id", 500);
      const [thread, accounts] = await Promise.all([
        deps.mail.thread(account, id),
        deps.mail.accounts().catch(() => [] as MailAccount[]),
      ]);
      const others = accounts.map((a) => a.email).filter(Boolean);
      const result: WebMailThread = {
        account,
        id: thread.id,
        subject: thread.subject,
        unread: thread.unread,
        messages: thread.messages.map((m) => {
          const hidden = hiddenTextNotice(m.hidden);
          return {
            id: m.id,
            from: m.from,
            sender: senderName(m.from),
            to: m.to,
            cc: m.cc,
            date: m.date,
            body: m.body,
            quoted: m.quoted ?? "",
            attachments: m.attachments,
            mine: isFromMe(m.from, thread.me, others),
            ...(hidden ? { hidden } : {}),
          };
        }),
        draft: thread.drafts[thread.drafts.length - 1]?.body || undefined,
      };
      return result;
    }
    case "mailMarkRead": {
      await deps.mail.markRead(
        text(input, "account", 500),
        text(input, "id", 500),
      );
      return { read: true };
    }
    default: {
      if (isWebGoalsAction(action))
        return handleWebGoals(
          {
            interruptedIds: deps.agents?.interruptedIds,
            ...deps.goals,
            sessions: deps.sessions,
          },
          action,
          input,
        );
      if (isWebGroupsAction(action)) return handleWebGroups(deps, action, input);
      if (isWebProjectsAction(action))
        return handleWebProjects(webProjectsHost, action, input);
      if (isWebAgentsAction(action))
        return handleWebAgents(
          { ...deps, findSession: (given) => findSession(deps, given) },
          action,
          input,
        );
      const workspace = handleWorkspaceAction(
        {
          ...deps,
          open: deps.irgatHost.load,
          newChat: (next) => handleWebAccess(deps, "newChat", next),
        },
        action,
        input,
      );
      if (workspace) return workspace;
      throw new Error("Unknown action");
    }
  }
}

function lookups(deps: WebAccessDeps): WebLookupDeps {
  if (!deps.lookups) throw new Error("Not available on this Mac.");
  return deps.lookups;
}

function strings(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value || typeof value !== "object") return out;
  for (const [key, entry] of Object.entries(value))
    if (typeof entry === "string") out[key] = entry;
  return out;
}

export function transcriptLimit(value: unknown): number {
  const asked = Number(value);
  return Number.isFinite(asked) && asked > 0
    ? Math.max(1, Math.min(Math.trunc(asked), WEB_TRANSCRIPT_MAX))
    : WEB_TRANSCRIPT_LIMIT;
}

function runtimeMode(value: unknown): RuntimeMode | undefined {
  return RUNTIME_MODES.find((mode) => mode === value);
}

function isRemotePath(path: string): boolean {
  return path.startsWith("remote://");
}

function remoteDeps(deps: WebAccessDeps): WebRemoteDeps {
  if (!deps.remote)
    throw new Error("Chats on another machine cannot be changed from here.");
  return deps.remote;
}

function remoteCatalog(
  deps: WebAccessDeps,
  cwd: string,
): Promise<WebRemoteCatalog> {
  return remoteDeps(deps).catalog(cwd);
}

/** Sends the chat's whole configuration with one part changed, as the
 * host's `configure` takes it. */
function configureRemote(
  deps: WebAccessDeps,
  session: Session,
  change: Partial<WebRemoteConfig>,
): Promise<void> {
  return remoteDeps(deps).configure(session, {
    model: session.model,
    modelSettings: session.modelSettings ?? {},
    runtimeMode: session.runtimeMode,
    ...change,
  });
}

function effortOf(
  deps: WebAccessDeps,
  session: Session,
  remoteModels?: AgentModel[],
): { effort?: WebEffort } {
  const model =
    (remoteModels
      ? findRemoteModel(remoteModels, session.model)
      : deps.models(session.harness).find((entry) => entry.id === session.model)) ??
    resolveModel(session.harness, session.model);
  const setting = modelEffortSetting(model);
  if (!setting) return {};
  return {
    effort: {
      id: setting.id,
      value: session.modelSettings?.[setting.id] ?? setting.value,
      options: setting.options.map(({ value, label }) => ({ value, label })),
    },
  };
}

function stringLists(value: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!value || typeof value !== "object") return out;
  for (const [key, entry] of Object.entries(value))
    if (Array.isArray(entry))
      out[key] = entry.filter(
        (item): item is string => typeof item === "string",
      );
  return out;
}

/**
 * Hands each batch of change notes to the open event streams. With none
 * open the Mac drops the batch at once, so this costs one cheap call.
 */
export function streamWebChanges(
  feed: ChangeFeed = webChanges,
  emit: (events: WebChange[]) => Promise<unknown> = (events) =>
    invoke("web_access_emit", { events }),
): () => void {
  return feed.subscribe((events) => void emit(events).catch(() => {}));
}

/** Notes what changed in the desktop's chats; see `ChangeFeed.watch`. */
export function noteWebSessions(sessions: readonly Session[]) {
  webChanges.watch(sessions);
}

/** Answers the page's calls while this is the main window. */
export function connectWebAccess(deps: () => WebAccessDeps): () => void {
  const window = getCurrentWebviewWindow();
  if (window.label !== "main") return () => {};
  const unstream = streamWebChanges();
  const unReview = subscribeAutoReviewStatus((sessionId) => {
    if (sessionId) webChanges.note({ type: "session", sessionId });
    webChanges.note({ type: "overview" });
  });
  const unPipeline = subscribePipelineRuns(() => {
    webChanges.note({ type: "overview" });
  });
  const unlisten = window.listen<{
    id: string;
    action: string;
    input: Input;
  }>("web-access-request", async ({ payload }) => {
    let response: WebApiEnvelope;
    try {
      response = webApiOk(
        await handleWebAccess(deps(), payload.action, payload.input ?? {}),
      );
    } catch (error) {
      response = webApiError(error);
    }
    void invoke("web_access_reply", { id: payload.id, response }).catch(
      console.error,
    );
  });
  return () => {
    unstream();
    unReview();
    unPipeline();
    void unlisten.then((stop) => stop());
  };
}

export const webAccessStatus = () =>
  invoke<WebAccessStatus>("web_access_status");
export const setWebAccessEnabled = (enabled: boolean) =>
  invoke<WebAccessStatus>("web_access_set_enabled", { enabled });
export const rotateWebAccessToken = () =>
  invoke<WebAccessStatus>("web_access_rotate_token");
