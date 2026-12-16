/**
 * What the browser page and the app's relay handler exchange. The page is a
 * thin client of the running app, so these are read-only snapshots of the
 * live state plus the few actions a phone or tablet needs.
 */
import type {
  AgentRole,
  AgentStatus,
  AgentSummary,
} from "../../agent-tree/model/agentTree";
import type { AgentTreeWindow } from "../../agent-tree/model/agentTreeStore";
import type { AutomationRunStatus } from "../../automations/model/automations";
import type {
  FleetEntry,
  FleetRequest,
  FleetSecretRequest,
} from "../../fleet/model/fleet";
import type { DeployRequest } from "../../connections/model/deployRequest";
import type { IdeasState } from "../../ideas/model/ideas";
import type { InboxKind, InboxProvider } from "../../inbox/model/githubTasks";
import type { AccountStatusTone } from "../../providers/model/accountUsage";
import type { RateLimitProvider } from "../../providers/model/rateLimits";
import type { IrgatStatus } from "../../irgats/model/irgat";
import type { IrgatTask } from "../../irgats/model/irgatTasks";
import type { ServiceStatus } from "../../service-status/model/serviceStatus";
import type {
  BlockRole,
  HarnessId,
  RuntimeMode,
} from "../../sessions/model/session";
import type { ThemePalette } from "../../settings/model/appearance";
import type {
  WebAutoReviewInfoWire,
  WebAutoReviewStatusWire,
  WebModelsWire,
  WebOverviewWire,
  WebIrgatsWire,
  WebProjectsWire,
  WebSessionWire,
} from "../../../contracts/webAccess";

export type WebAppearance = {
  preference: "system" | "dark" | "light";
  hue: number;
  saturation: number;
  darkLightness: number;
  accent: string | null;
  /** Missing in appearances cached by an older page. */
  palette?: ThemePalette;
};

export type WebWaitingTask = {
  irgatId: string;
  irgatName: string;
  color: string;
  /** The chat where the task started, or the Irgat's main chat. */
  sessionId?: string;
  task: IrgatTask;
};

export type WebOverviewEntry = FleetEntry & {
  autoReview?: WebAutoReviewStatusWire;
};

export type WebOverview = {
  needsYou: WebOverviewEntry[];
  /** Irgat tasks explicitly waiting on a user decision. */
  waitingTasks?: WebWaitingTask[];
  running: WebOverviewEntry[];
  review: WebOverviewEntry[];
  interrupted: WebOverviewEntry[];
  idle: WebOverviewEntry[];
  appearance: WebAppearance;
  /** The Mac user's first name, for the greeting; empty when unknown. */
  owner: string;
  /** The Mac's clock, so ages read right on a device whose clock is off. */
  at: number;
};

export type WebBlock = {
  id: string;
  role: BlockRole;
  text: string;
  streaming?: boolean;
  tool?: {
    label: string;
    status?: string;
    kind?: string;
    detail?: string;
    /** What the step printed or found, e.g. a command's output. */
    output?: string;
  };
  approval?: { requestId: number; decided?: "allow" | "deny" | "cancelled" };
  /** An agent wants a vault value set to "ask"; answered with `secretApproval`. */
  secretApproval?: {
    name: string;
    label: string;
    target: string;
    /** "tools.run" when it asks before a Cloudflare command; target is the command. */
    action?: string;
    /** Set when it asks to hand the value to this program; target is the command. */
    program?: string;
    state: "pending" | "once" | "chat" | "always" | "deny";
  };
  /** Attachments on a user turn, by name only. */
  files?: string[];
  /** Images on this block, loaded one by one with the `image` read. */
  images?: WebImage[];
  at?: number;
  durationMs?: number;
};

export type WebSession = {
  id: string;
  title: string;
  harness: HarnessId;
  model: string;
  irgat?: string;
  /** The Irgat's mascot, for its own chats. */
  mascot?: WebMascot;
  cwd: string;
  projectLabel: string;
  branch?: string;
  busy: boolean;
  activity?: string;
  requests: FleetRequest[];
  /** Open vault cards: the turn ended and waits on them. */
  secrets?: FleetSecretRequest[];
  /** Deploys a remote agent asked this Mac to run. */
  deploys?: DeployRequest[];
  /** The linked worktree the chat works in, when not the project folder. */
  workCwd?: string;
  /** Older messages left on the Mac. */
  omitted: number;
  blocks: WebBlock[];
  /** An Irgat's own chat goes with the Irgat, so only the Mac deletes it. */
  deletable: boolean;
  /** The model's own id, for the model picker. */
  modelId: string;
  /** Missing on a provider without access modes. */
  runtimeMode?: RuntimeMode;
  /** The model's reasoning effort, when it has one. */
  effort?: WebEffort;
  /** Per-chat Auto Review configuration and live status, if available. */
  autoReview?: WebAutoReviewInfoWire;
};

/** `index` counts the block's images in the order the page got them. */
export type WebImage = { index: number; name: string };

export type WebImageData = { mimeType: string; data: string };

export type WebEffort = {
  id: string;
  value: string;
  options: { value: string; label: string }[];
};

export type WebModels = {
  harnesses: {
    harness: HarnessId;
    title: string;
    models: {
      id: string;
      name: string;
      /** Thinking levels the model takes, with the one it starts at. */
      effort?: { default: string; options: string[] };
    }[];
  }[];
};

/** A chat that is not open on the Mac, from its saved history. */
export type WebHistoryEntry = {
  sessionId: string;
  title: string;
  harness: HarnessId;
  projectLabel: string;
  branch?: string;
  updatedAt: number;
};

export type WebHistory = { chats: WebHistoryEntry[] };

export type WebBranches = {
  /** Empty when the folder is not a git repository. */
  current: string;
  branches: string[];
};

export type WebHarnessChoice = {
  harness: HarnessId;
  title: string;
  model: string;
  modelName: string;
};

export type WebProject = {
  /** Empty for a free chat, which the Mac places in its scratch folder. */
  path: string;
  label: string;
  /** The provider and model a new chat here starts with. */
  choice: WebHarnessChoice;
  /** Whether Auto Review is enabled by default for chats in this project. */
  autoReview?: boolean;
  /** Set for a project on a connected machine: that machine's name. */
  machine?: string;
  /** Its mascot and color from the Mac's sidebar; missing from an older Mac. */
  look?: { mascot?: string; color: string };
};

export type WebProjects = {
  projects: WebProject[];
  /** The access a new chat gets on the Mac. */
  mode?: RuntimeMode;
  harnesses: WebHarnessChoice[];
};

export type WebIdeas = IdeasState;

export type WebServices = { services: (ServiceStatus & { label: string })[] };

export type WebMascot = { name: string; color: string };

/** One of an Irgat's extra chats; the Irgat itself opens its main one. */
export type WebIrgatChat = {
  sessionId: string;
  title: string;
  /** Unknown until the chat is loaded on the Mac. */
  status: IrgatStatus;
};

export type WebIrgat = {
  id: string;
  name: string;
  mascot: WebMascot;
  /** The projects it works on, by their sidebar names. */
  projects: string[];
  /** Its most pressing chat: waiting on you, then working, then the main one. */
  status: IrgatStatus;
  activity?: string;
  /** Set only when the Irgat is paused. */
  paused?: boolean;
  /** Its main chat, when it has one. */
  mainChat?: WebIrgatChat;
  /** Its topic chats. */
  chats: WebIrgatChat[];
};

export type WebIrgats = {
  /** Irgats can be turned off in the Mac's settings. */
  enabled: boolean;
  irgats: WebIrgat[];
};

/** One card of an Agent Tree, flattened in drawing order with its depth. */
export type WebAgent = {
  id: string;
  /** 0 for the top card: the app itself, or the Irgat. */
  depth: number;
  name: string;
  role: AgentRole;
  harness?: HarnessId;
  model: string;
  task: string;
  status: AgentStatus;
  activity?: string;
  error?: string;
  costUsd?: number;
  tokens?: number;
  /** Work time when the Mac answered. */
  durationMs?: number;
  startedAt?: number;
  /** The chat it opens; a subagent opens its parent's. */
  sessionId?: string;
};

/** A Claude Code session running on the Mac outside Irgatos. */
export type WebOutsideSession = {
  id: string;
  name: string;
  folder: string;
  /** "busy", "waiting" or "idle", as Claude Code reports it. */
  status: string;
  startedAt?: number;
  statusUpdatedAt?: number;
};

export type WebAgents = {
  window: AgentTreeWindow;
  agents: WebAgent[];
  summary: AgentSummary;
  outside: WebOutsideSession[];
};

export type WebAutomation = {
  id: string;
  name: string;
  prompt: string;
  /** Where its runs start: a project's name, or "Chat". */
  place: string;
  harness: HarnessId;
  modelName: string;
  /** "Daily at 9:00 AM", or the first event it reacts to. */
  trigger: string;
  enabled: boolean;
  /** 0 when only events start it. */
  nextRunAt: number;
  lastRunAt?: number;
  lastRunStatus?: AutomationRunStatus;
  lastRunError?: string;
  lastSessionId?: string;
};

export type WebAutomations = { automations: WebAutomation[] };

export type WebAutomationRun = {
  id: string;
  trigger: "scheduled" | "manual" | "event";
  status: AutomationRunStatus;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  sessionId?: string;
  error?: string;
};

export type WebLabeled = { id: string; label: string };

/** An Irgat as its settings and Agents tabs show it on the Mac. */
export type WebIrgatDetail = {
  id: string;
  name: string;
  /** The name it goes by when the user gives it none. */
  defaultName: string;
  mascot: WebMascot;
  projects: { path: string; label: string }[];
  /** Its own chat, which carries its model and permissions. */
  sessionId: string;
  harness: HarnessId;
  model: string;
  modelName: string;
  runtimeMode: RuntimeMode;
  busy: boolean;
  showSessions: boolean;
  groupInFolder: boolean;
  /** Its habits wait until it is resumed. */
  paused: boolean;
  soul: string;
  memory: { index: number; text: string; date?: string; struck: boolean }[];
  agents: WebAgent[];
  /** What it does on its own, as its Habits tab on the Mac lists it. */
  habits: WebIrgatHabit[];
  /** Open and recent tasks in its ledger (tasks.json). */
  tasks?: IrgatTask[];
  /** Live inventory and status (STATE.md). */
  state?: string;
  /** Standard operating procedures and safety rules (PLAYBOOK.md). */
  playbook?: string;
};

/** One of an Irgat's habits, with what the phone can do to it. */
export type WebIrgatHabit = {
  id: string;
  name: string;
  /** "Weekdays at 9:00 AM", "Once · Tue, Oct 28 at 2:30 PM". */
  schedule: string;
  state: "running" | "approval" | "scheduled" | "paused" | "finished";
  /** Epoch ms of the next run, while one is scheduled. */
  nextRunAt?: number;
  /** When a one-off ran. */
  finishedAt?: number;
  last?: {
    at: number;
    outcome: "posted" | "quiet" | "failed" | "skipped";
    /** What it told the user, or why it failed or was skipped. */
    detail?: string;
  };
};

/** What an Irgat's settings can pick from. */
export type WebIrgatOptions = {
  mascots: string[];
  colors: string[];
  projects: { path: string; label: string }[];
  harnesses: (WebLabeled & { models: WebLabeled[] })[];
  modes: (WebLabeled & { hint: string })[];
};

/** The Mac's voice settings the page follows. */
export type WebVoice = {
  dictation: boolean;
  /** Read a short summary rather than the whole reply. */
  summary: boolean;
  locale: string;
  /** The Mac has a Gemini key, so the phone can hold a Live call. */
  live?: boolean;
};

export type WebSpokenReply = {
  /** The words to read, in the pieces the Mac makes audio for. */
  parts: string[];
  /** A Gemini summary, not an excerpt of the reply. */
  summarized: boolean;
};

/**
 * A Live voice call the phone opens itself. The Mac writes the instruction
 * (SOUL.md, memory, the chat so far) and hands over a one-use Gemini token,
 * never the key; the call's turns and tool calls come back as `live` writes.
 */
export type WebLiveCall = {
  token: string;
  model: string;
  voice: string;
  localBargeIn: boolean;
  saveTranscript: boolean;
  instruction: string;
  /** An Irgat's chat: the call may add to its memory. */
  memoryTool: boolean;
};

/** How work handed off during a call ended, once it has. */
export type WebLiveDelegation =
  | { done: false }
  | { done: true; outcome: string | null };

/** The message the user will likely type next, grey in the phone's composer. */
export type WebNextPrompt = {
  /** The finished reply it follows, or null while the chat is working. */
  replyId: string | null;
  text: string | null;
};

/** One chat found by the page's search; the Mac opens closed ones on demand. */
export type WebSearchHit = {
  sessionId: string;
  /** By title, by a message's words, or by meaning when no word matched. */
  kind: "chat" | "message" | "meaning";
  title: string;
  place: string;
  harness: HarnessId;
  updatedAt: number;
  preview?: string;
};

export type WebSearch = {
  query: string;
  hits: WebSearchHit[];
  /** How meaning search stands, when it is not simply on. */
  note: string | null;
};

export type WebInboxItem = {
  key: string;
  provider: InboxProvider;
  kind: InboxKind;
  /** "#12" or a tracker id like "APP-7". */
  ref: string;
  title: string;
  /** The repository, or the tracker team. */
  source: string;
  place: string;
  url: string;
  status: string;
  updatedAt: number;
  labels: { name: string; color: string }[];
  /** Updated since it was last opened, on the Mac or here. */
  unseen: boolean;
  needsAction: boolean;
  snoozedUntil?: number;
  /** Why GitLab or Azure DevOps put it on the user's to-do list. */
  attention?: string;
  agentChats: number;
};

export type WebInbox = {
  items: WebInboxItem[];
  /** Per-source fetch problems, e.g. a GitHub rate limit. */
  errors: string[];
  at: number;
};

export type WebInboxDetail = {
  item: WebInboxItem;
  body: string;
  author?: string;
};

export type WebUsageWindow = {
  title: string;
  usedPercent: number;
  resetsAt: number | null;
};

export type WebUsageAccount = {
  provider: RateLimitProvider;
  title: string;
  /** Set only when the provider has more than one account. */
  account?: string;
  tone: AccountStatusTone;
  status: string;
  detail?: string;
  windows: WebUsageWindow[];
  /** Devin's extra usage balance in dollars. */
  extra?: number;
};

export type WebUsage = {
  accounts: WebUsageAccount[];
  /** The Mac's "show remaining" setting, so both read the same way. */
  showRemaining: boolean;
  at: number;
};

// ---- Feed, Notes, Board and Artifacts, as the desktop rail shows them ----

export type WebFeedTab = "feed" | "filtered" | "saved";

export type WebFeedInterest = {
  id: string;
  title: string;
  description: string;
  enabled: boolean;
};

export type WebFeedItem = {
  id: string;
  source: string;
  url: string;
  author: string;
  authorName: string;
  text: string;
  summary: string;
  at: number;
  /** "1.2K likes · 30 reposts". */
  metrics: string;
  /** Pictures stay on the post: the page loads nothing from other sites. */
  media: number;
  interest: string;
  /** Match with the interest, in percent. */
  score: number | null;
  read: boolean;
  saved: boolean;
  similar: number;
};

export type WebFeed = {
  interests: WebFeedInterest[];
  counts: { unread: number; filtered: number; saved: number };
  /** Smart Search is on, so posts are matched by meaning. */
  scoring: boolean;
  /** An Irgat collects the feed, so Collect now can run it. */
  collector: string | null;
  lastCollected: number | null;
  items: WebFeedItem[];
  total: number;
};

export type WebTrendingRepo = {
  fullName: string;
  url: string;
  description: string;
  language: string;
  languageColor: string;
  stars: number;
  forks: number;
  periodStars: number;
};

export type WebTrending = { repos: WebTrendingRepo[]; fetchedAt: number };

export type WebNoteRow = {
  id: string;
  title: string;
  preview: string;
  tags: string[];
  /** The project it was saved from, when there is one. */
  project: string | null;
  updatedAt: number;
};

export type WebNotes = { notes: WebNoteRow[] };

export type WebNote = WebNoteRow & { body: string };

export type WebBoardProject = { path: string; label: string };

export type WebBoardSession = {
  sessionId: string;
  /** "Running", "Need approval", "Finished"… */
  label: string;
  tone: "amber" | "accent" | "emerald" | "rose" | "muted";
  /** Open in this window, so the chat opens right away. */
  live: boolean;
  /** Stored on the Mac, so it can still be opened. */
  saved: boolean;
};

export type WebBoardCard = {
  id: string;
  title: string;
  notes: string;
  labels: string[];
  updatedAt: number;
  session: WebBoardSession | null;
};

export type WebBoardColumn = {
  id: string;
  title: string;
  cards: WebBoardCard[];
};

export type WebBoard = {
  project: string;
  label: string;
  projects: WebBoardProject[];
  columns: WebBoardColumn[];
};

export type WebArtifactFormat =
  "html" | "svg" | "mermaid" | "markdown" | "code" | "image";

export type WebArtifactRow = {
  id: string;
  title: string;
  format: WebArtifactFormat;
  /** "HTML", "Doc", "TypeScript"… */
  kind: string;
  /** "Files", "Docs"… as the desktop's filter chips. */
  filters: string[];
  path?: string;
  sessionId?: string;
  sessionTitle?: string;
  pinned: boolean;
  createdAt: number;
};

export type WebArtifacts = {
  project: string;
  label: string;
  projects: WebBoardProject[];
  artifacts: WebArtifactRow[];
  /** Saved chats that could not be read. */
  failed: number;
};

export type WebArtifact = WebArtifactRow & {
  /** Text for documents, code and sources; empty for images. */
  text: string;
  /** Markdown that shows it: the document itself, or the code in a fence. */
  markdown: string;
  /** A data URL for an image. */
  image?: string;
  /** The file is gone, so this is what the chat last showed of it. */
  stale?: string;
};

/** One Gmail account on the Mac; `id` is its address (or, on an older
 *  Executor connection, that connection's name). */
export type WebMailAccount = { id: string; email: string };

export type WebMailRow = {
  account: string;
  id: string;
  subject: string;
  from: string;
  /** The sender's name, or the address when it has none. */
  sender: string;
  snippet: string;
  date: number;
  unread: boolean;
  messageCount: number;
};

export type WebMail = {
  /** False until Mail is set up in the Mac's settings. */
  configured: boolean;
  accounts: WebMailAccount[];
  /** Newest first across the accounts asked for. */
  threads: WebMailRow[];
  /** Hand back as `more` to load the next page; empty at the end. */
  more: string;
  errors: { account: string; message: string }[];
};

export type WebMailMessage = {
  id: string;
  from: string;
  sender: string;
  to: string;
  cc: string;
  date: number;
  body: string;
  quoted: string;
  attachments: string[];
  /** Sent by the account itself, or another of the user's accounts. */
  mine: boolean;
  /** Why some of the sender's text is not shown; the text stays on the Mac. */
  hidden?: { warning: boolean; text: string };
};

/** A thread to read; replying and sending stay on the Mac. */
export type WebMailThread = {
  account: string;
  id: string;
  subject: string;
  unread: boolean;
  messages: WebMailMessage[];
  /** The latest reply draft, e.g. one an agent saved. */
  draft?: string;
};

/** One line of a goal's progress: a step, a worker's task or a stuck chat. */
export type WebGoalItem = {
  text: string;
  detail?: string;
  sessionId?: string;
  active?: boolean;
};

/** The desktop's Goals view, one goal with what its card and Review show. */
export type WebGoal = {
  id: string;
  title: string;
  /** The goal's state, as `GoalState`. */
  state:
    | "needsYou"
    | "interrupted"
    | "failed"
    | "working"
    | "review"
    | "idle"
    | "done";
  stateLabel: string;
  request: string;
  project: string;
  branch?: string;
  /** "2 done · 1 left", or the agents' or steps' count. */
  progress?: string;
  activity?: string;
  chats: number;
  agents: number;
  files: number;
  /** The chat a tap on the card opens. */
  sessionId?: string;
  at: number;
  requests: { sessionId: string; sessionTitle: string; request: FleetRequest }[];
  done: WebGoalItem[];
  remaining: WebGoalItem[];
  blocked: WebGoalItem[];
  criteria: { text: string; verdict?: "met" | "unmet" | "unverified" }[];
  result?: {
    sessionId: string;
    summary?: string;
    checks: { label: string; state: "passed" | "failed" | "running"; gate?: boolean }[];
    limitations: string[];
    links: { title: string; url: string }[];
    /** Saved artifacts, by title; they open on the Mac. */
    artifacts: string[];
  };
  recovery?: {
    sessionId: string;
    cause: "interrupted" | "limit";
    done: string[];
    kept: string[];
    left: string[];
    next: string;
    resetsAt?: number;
  };
  /** The user marked it done. */
  finished: boolean;
};

export type WebGoals = { goals: WebGoal[]; at: number };

/** One Irgat group chat room, as `irgatGroups` lists it. */
export type WebGroup = {
  id: string;
  name: string;
  memberIds: string[];
  memberNames: string[];
  mode: "round" | "pick" | "auto";
  /** A member is replying or waits to. */
  running: boolean;
  /** The member replying now. */
  speaking?: string;
  /** Members still to reply, in order. */
  queue: string[];
  hold?: "blocked" | "stalled";
  messageCount: number;
  createdAt: number;
  updatedAt: number;
};

export type WebGroupMessage = {
  id: string;
  role: "user" | "irgat" | "notice";
  text: string;
  at: number;
  irgatId?: string;
  name?: string;
  model?: string;
  passed?: string;
  error?: string;
  /** How many files came with it. */
  attachments?: number;
};

/** One room with its latest messages, as `irgatGroup` reads it. */
export type WebGroupDetail = WebGroup & { messages: WebGroupMessage[] };

type Expect<T extends true> = T;
type Fits<Full, Wire> = Full extends Wire ? true : false;
/** Outside clients (the MCP server) read these shapes through the wire types. */
export type WebWireCompatibility = [
  Expect<Fits<WebOverview, WebOverviewWire>>,
  Expect<Fits<WebSession, WebSessionWire>>,
  Expect<Fits<WebModels, WebModelsWire>>,
  Expect<Fits<WebProjects, WebProjectsWire>>,
  Expect<Fits<WebIrgats, WebIrgatsWire>>,
];
