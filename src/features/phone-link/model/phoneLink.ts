/**
 * Serves the iPhone app from the main window. The Mac side of the link
 * (`src-tauri/src/phone_link.rs`) relays each call here as `phone-link-request`;
 * the answers reuse browser access (`handleWebAccess`), so the phone does what the
 * browser page does, in Codync's model (`codync.ts`).
 *
 * While a phone listens, a snapshot is taken soon after the desktop notes a change
 * (`webChanges`) and at least every `TICK_MS`, and what changed goes out as live
 * events (`phone_link_emit`).
 */
import { invoke } from "@tauri-apps/api/core";
import { MAX_EMBED_BYTES } from "../../sessions/model/attachments";
import type { Attachment } from "../../sessions/model/session";
import type { FleetEntry } from "../../fleet/model/fleet";
import { findIrgat } from "../../irgats/model/irgat";
import type {
  WebIrgats,
  WebModels,
  WebOverview,
  WebProjects,
  WebSession,
  WebUsage,
} from "../../web-access/model/protocol";
import {
  groupBot,
  groupEntries,
  irgatBot,
  newChatBotId,
  questionBlockId,
  sessionBot,
  sessionEntries,
  splitEntryId,
  type CodyncBot,
  type CodyncEntry,
} from "./codync";
import { Projection, type CodyncEvent } from "./projection";
import { PhoneApiError } from "./errors";
import type { PhoneRooms } from "./rooms";
import { schedulePreview, type PhoneRoutines } from "./routines";
import { usageOf, type Usage } from "./usage";
import { REMOTE_EVERY_MS, type RemoteChat, type RemoteHost } from "./remote";
import { webChanges } from "../../web-access/model/changes";

export { PhoneApiError };

/** Runs one browser-access action, as `handleWebAccess` does. */
export type RunAction = (
  action: string,
  input?: Record<string, unknown>,
) => Promise<unknown>;

export type PhoneLinkDeps = {
  run: RunAction;
  /** Live events out to every listening phone. */
  emit: (events: CodyncEvent[]) => Promise<void>;
  /** Whether any phone is listening now. */
  listening: () => Promise<boolean>;
  /** The identity fields of `hello`, from the Mac side of the link. */
  helloFields: () => Promise<Record<string, unknown>>;
  /** Asks the user whether a phone may pair; true to let it in. */
  askPairing: (question: PairQuestion) => Promise<boolean>;
  /** An Irgat's main chat, when it has one. */
  irgatSession?: (irgatId: string) => string | undefined;
  /** Group rooms; left out, the phone shows none. */
  rooms?: PhoneRooms;
  /** Irgats' habits as routines; left out, none. */
  routines?: PhoneRoutines;
  /** Turns a file into an attachment, as a paste does; rooms take these. */
  attach?: (file: File) => Promise<Attachment | null>;
  /** Chats on the user's other machines; left out, none. */
  remote?: RemoteHost;
};

/** A file the phone is sending in chunks, for a later `send`. */
type Upload = { name: string; botId: string; parts: string[]; size: number; done: boolean; at: number };

/** Bytes of one file; the same limit as a pasted file. */
const UPLOAD_MAX = MAX_EMBED_BYTES;
const UPLOAD_TTL_MS = 60 * 60 * 1000;
/** Base64 characters per browser-access upload call. */
const WEB_CHUNK = 384 * 1024;

/** A chat the phone made that has no first message yet, so no chat on the Mac either. */
type NewChat = {
  name: string;
  harness: string;
  cwd: string;
  model?: string;
  createdAt: number;
};

export type PairQuestion = {
  name: string;
  platform: string;
  checkCode: string;
};

/** A snapshot this often even with no change noted, for what the notes miss. */
export const TICK_MS = 10_000;
/** A snapshot this soon after the notes of a change arrive, which come in batches. */
export const CHANGE_TICK_MS = 0;
/** Plan limits are read again this often while a phone listens. */
export const USAGE_EVERY_MS = 60_000;
/** Blocks of each chat a snapshot reads. */
const SNAPSHOT_LIMIT = 80;
/** A chat at rest is read again at least this often, in case it changed unannounced. */
const REST_EVERY_MS = 60_000;
const VERSION = "2.47.0";

const FLEET_BUCKETS = ["needsYou", "running", "review", "interrupted", "idle"] as const;

type Source = { bot: CodyncBot; sessionId?: string };

/** A file's whole base64. The app cuts files at 384 KiB, a multiple of three bytes, so only the last piece pads. */
function base64Of(upload: Upload): string {
  return upload.parts.join("");
}

function projectLabel(cwd: string): string {
  return cwd.split("/").filter(Boolean).pop() ?? "Chats";
}

function uuid(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export class PhoneLinkServer {
  readonly projection = new Projection();
  private readonly sources = new Map<string, Source>();
  private refreshing: Promise<CodyncEvent[]> | null = null;
  /** Phone-made chats by bot id, until their first message. */
  private readonly newChats = new Map<string, NewChat>();
  /** Phone-made chats keep their bot id once they have a chat on the Mac. */
  private readonly chatBots = new Map<string, string>();
  private readonly uploads = new Map<string, Upload>();
  private remoteChats: RemoteChat[] = [];
  private remoteAt = 0;
  private remoteLoading: Promise<void> | null = null;
  private usage: Usage = { providers: [], services: [] };
  private usageJson = "";
  private usageAt = 0;

  constructor(private readonly deps: PhoneLinkDeps) {}

  private irgatSession(irgatId: string): string | undefined {
    return (this.deps.irgatSession ?? ((id) => findIrgat(id)?.sessionId))(irgatId);
  }

  private async session(sessionId: string): Promise<WebSession | null> {
    try {
      return (await this.deps.run("session", { sessionId, limit: SNAPSHOT_LIMIT })) as WebSession;
    } catch {
      return null;
    }
  }

  /** Chats as last read, with what the lists said about them then. */
  private readonly rested = new Map<string, { sign: string; session: WebSession | null; until: number }>();

  /**
   * A chat for a snapshot. Reading every chat on every tick kept the Mac busy for as
   * long as a phone listened, so a chat at rest (`live` false) whose list row (`sign`)
   * has not changed is taken from the last read; `fresh` says it was read now.
   */
  private async resting(
    sessionId: string,
    sign: string,
    live: boolean,
    now = Date.now(),
  ): Promise<{ session: WebSession | null; fresh: boolean }> {
    const kept = this.rested.get(sessionId);
    if (!live && kept && kept.sign === sign && now < kept.until)
      return { session: kept.session, fresh: false };
    const session = await this.session(sessionId);
    // Spread out, so the chats do not all come due on the same tick.
    this.rested.set(sessionId, { sign, session, until: now + REST_EVERY_MS * (1 + Math.random()) });
    return { session, fresh: true };
  }

  /** Bots and their loaded entries as Irgatos shows them now. */
  private async snapshot(): Promise<{ bots: Source[]; entries: CodyncEntry[] }> {
    const [irgats, overview] = await Promise.all([
      this.deps.run("irgats") as Promise<WebIrgats>,
      this.deps.run("overview") as Promise<WebOverview>,
    ]);
    const sources: Source[] = [];
    const entries: CodyncEntry[] = [];
    const irgatChats = new Set<string>();
    for (const irgat of irgats.enabled ? irgats.irgats : []) {
      const sessionId = this.irgatSession(irgat.id);
      if (sessionId) irgatChats.add(sessionId);
      const read = sessionId
        ? await this.resting(sessionId, JSON.stringify(irgat), irgat.status === "working" || irgat.status === "needs-you")
        : { session: null, fresh: false };
      const session = read.session;
      const bot = irgatBot(irgat, session);
      sources.push({ bot, sessionId });
      if (session && read.fresh) entries.push(...sessionEntries(bot.id, session));
    }
    for (const room of this.deps.rooms?.rooms() ?? []) {
      sources.push({ bot: groupBot(room) });
      entries.push(...groupEntries(room));
    }
    const fleet: FleetEntry[] = FLEET_BUCKETS.flatMap((bucket) => overview[bucket] ?? []);
    for (const entry of fleet) {
      if (irgatChats.has(entry.sessionId)) continue;
      const { session, fresh } = await this.resting(
        entry.sessionId,
        JSON.stringify([entry.bucket, entry.at, entry.title, entry.unseen, entry.requests?.length]),
        entry.bucket === "running" || entry.bucket === "needsYou",
      );
      const made = this.chatBots.get(entry.sessionId);
      const bot = made ? { ...sessionBot(entry, session), id: made } : sessionBot(entry, session);
      sources.push({ bot, sessionId: entry.sessionId });
      if (session && fresh) entries.push(...sessionEntries(bot.id, session));
    }
    // A chat the phone started stays its bot even before Fleet lists it.
    const listed = new Set(fleet.map((entry) => entry.sessionId));
    for (const [sessionId, botId] of this.chatBots) {
      if (listed.has(sessionId)) continue;
      const session = await this.session(sessionId);
      if (!session) continue;
      const entry = {
        sessionId,
        bucket: session.busy ? "running" : "idle",
        title: session.title,
        harness: session.harness,
        projectLabel: session.projectLabel,
        workCwd: session.cwd,
      } as unknown as FleetEntry;
      sources.push({ bot: { ...sessionBot(entry, session), id: botId }, sessionId });
      entries.push(...sessionEntries(botId, session));
    }
    this.readRemote();
    for (const chat of this.remoteChats) {
      const entry = {
        sessionId: chat.sessionId,
        bucket: chat.session.requests.length ? "needsYou" : chat.session.busy ? "running" : "idle",
        title: chat.session.title,
        harness: chat.session.harness,
        projectLabel: chat.section,
        workCwd: chat.session.cwd,
      } as unknown as FleetEntry;
      const bot = { ...sessionBot(entry, chat.session), id: `r-${chat.sessionId}` };
      sources.push({ bot, sessionId: chat.sessionId });
      entries.push(...sessionEntries(bot.id, chat.session));
    }
    for (const [id, chat] of this.newChats) sources.push({ bot: this.newChatBot(id, chat) });
    return { bots: sources, entries };
  }

  /** Takes a snapshot; the events for what changed. One at a time. */
  refresh(): Promise<CodyncEvent[]> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      try {
        const { bots, entries } = await this.snapshot();
        for (const id of this.rested.keys())
          if (!bots.some((source) => source.sessionId === id)) this.rested.delete(id);
        this.sources.clear();
        for (const source of bots) this.sources.set(source.bot.id, source);
        return this.projection.update(
          bots.map((s) => s.bot),
          entries,
        );
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  /** A tick: refresh and send what changed, while a phone listens. */
  async tick(now = Date.now()): Promise<void> {
    if (!(await this.deps.listening())) return;
    const events = await this.refresh();
    if (now - this.usageAt >= USAGE_EVERY_MS && (await this.readUsage(false, now)))
      events.push({ type: "usage", usage: this.usage });
    if (events.length) await this.deps.emit(events);
  }

  /** Reads plan limits; true when they changed. */
  private async readUsage(fresh: boolean, now = Date.now()): Promise<boolean> {
    this.usageAt = now;
    try {
      const usage = usageOf((await this.deps.run("usage", fresh ? { fresh: "1" } : {})) as WebUsage);
      const json = JSON.stringify(usage.providers);
      if (json === this.usageJson) return false;
      this.usage = usage;
      this.usageJson = json;
      return true;
    } catch {
      return false;
    }
  }

  /** Starts a background read of other machines when the last is old; the next snapshot shows it. */
  private readRemote(force = false): Promise<void> {
    const remote = this.deps.remote;
    if (!remote) return Promise.resolve();
    if (this.remoteLoading) return this.remoteLoading;
    if (!force && Date.now() - this.remoteAt < REMOTE_EVERY_MS) return Promise.resolve();
    this.remoteAt = Date.now();
    this.remoteLoading = remote
      .chats()
      .then((chats) => void (this.remoteChats = chats))
      .catch(() => {})
      .finally(() => (this.remoteLoading = null));
    return this.remoteLoading;
  }

  /**
   * Reads other machines while a phone listens; true when their chats changed. Their
   * chats bring no change notes from this Mac, so the link asks every `REMOTE_EVERY_MS`.
   */
  async pollRemote(): Promise<boolean> {
    if (!this.deps.remote || !(await this.deps.listening())) return false;
    const before = JSON.stringify(this.remoteChats);
    await this.readRemote(true);
    return JSON.stringify(this.remoteChats) !== before;
  }

  /** Waits for a fresh read of other machines, up to a few seconds. */
  private async remoteNow(): Promise<void> {
    await Promise.race([this.readRemote(true), new Promise((r) => setTimeout(r, 3000))]);
  }

  async catchUp(since: number): Promise<CodyncEvent[]> {
    if (this.deps.remote && !this.remoteAt) await this.remoteNow();
    await this.refresh();
    if (!this.usageAt) await this.readUsage(false);
    const events = this.projection.catchUp(since);
    events[0] = { ...events[0], usage: this.usage };
    return events;
  }

  private newChatBot(id: string, chat: NewChat): CodyncBot {
    return {
      ...sessionBot(
        {
          sessionId: id,
          bucket: "idle",
          title: chat.name,
          harness: chat.harness,
          projectLabel: chat.cwd ? projectLabel(chat.cwd) : "Chats",
          workCwd: chat.cwd,
        } as unknown as FleetEntry,
        null,
      ),
      id,
      ...(chat.model ? { model: chat.model } : {}),
      createdAt: chat.createdAt,
      lastAt: chat.createdAt,
    };
  }

  /** The chat behind a bot, opening an Irgat's when it has none yet. */
  private async chatOf(botId: string): Promise<string> {
    const sessionId = await this.findChat(botId);
    // The phone is about to act on it: its next snapshot reads it again.
    this.rested.delete(sessionId);
    return sessionId;
  }

  private async findChat(botId: string): Promise<string> {
    if (botId.startsWith("s-")) return botId.slice(2);
    if (botId.startsWith("n-")) {
      const known = this.sources.get(botId)?.sessionId;
      if (known) return known;
      throw new PhoneApiError(409, "Send the first message to start this chat.");
    }
    if (botId.startsWith("i-")) {
      const known = this.sources.get(botId)?.sessionId;
      if (known) return known;
      const opened = (await this.deps.run("irgatOpen", { irgatId: botId.slice(2) })) as { sessionId: string };
      return opened.sessionId;
    }
    throw new PhoneApiError(404, "That chat is no longer on this Mac.");
  }

  private entryOf(entryId: string) {
    const parts = splitEntryId(entryId);
    const entry = this.projection.entry(entryId);
    if (!parts || !entry) throw new PhoneApiError(404, "That card is no longer in the chat.");
    return { ...parts, entry };
  }

  /** One method the app calls. */
  async call(method: string, body: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "hello":
        return {
          ...(await this.deps.helloFields()),
          hostId: this.projection.hostId,
          version: VERSION,
          schema: 1,
          os: "macos",
          device: "laptop",
          backends: await this.backends(),
          rev: this.projection.currentRev,
          autoOrder: false,
          canUpdate: false,
          canJoinAccount: false,
          joinAccount: false,
        };
      case "history": {
        const botId = String(body.botId ?? "");
        const beforeSeq = Number(body.beforeSeq ?? Number.MAX_SAFE_INTEGER);
        const limit = Math.min(Number(body.limit ?? 100) || 100, 200);
        return { entries: this.projection.history(botId, beforeSeq, limit) };
      }
      case "send": {
        const botId = String(body.botId ?? "");
        const text = String(body.text ?? "").trim();
        const files = this.takeUploads(body.attachments);
        if (!text && !files.length) throw new PhoneApiError(400, "Write a message first.");
        if (botId.startsWith("r-")) {
          if (files.length) throw new PhoneApiError(400, "Files can't go to another machine from the phone yet.");
          await this.remote().send(botId.slice(2), text, uuid());
          await this.remoteNow();
        } else if (botId.startsWith("g-")) {
          this.rooms().send(botId.slice(2), text, await this.attachments(files));
        } else if (this.newChats.has(botId)) {
          await this.startChat(botId, text, await this.webUploads(files));
        } else {
          const sessionId = await this.chatOf(botId);
          await this.deps.run("send", { sessionId, text, ...(files.length ? { files: await this.webUploads(files) } : {}) });
        }
        await this.publish();
        const sent = this.projection
          .history(botId, Number.MAX_SAFE_INTEGER, 50)
          .filter((entry) => entry.kind === "user")
          .pop();
        if (!sent) throw new PhoneApiError(500, "Irgatos sent the message but could not show it.");
        return { entry: { ...sent, data: { ...sent.data, clientNonce: body.clientNonce } } };
      }
      case "stop": {
        const botId = String(body.botId ?? "");
        if (botId.startsWith("r-")) {
          await this.remote().stop(botId.slice(2));
          await this.remoteNow();
        } else if (botId.startsWith("g-")) await this.rooms().stop(botId.slice(2));
        else if (!this.newChats.has(botId)) await this.deps.run("stop", { sessionId: await this.chatOf(botId) });
        await this.publish();
        return {};
      }
      case "respondPermission": {
        const { botId, entry } = this.entryOf(String(body.entryId ?? ""));
        const optionId = typeof body.optionId === "string" ? body.optionId : "deny";
        const decision = optionId === "allow" || optionId === "allowAll" ? optionId : "deny";
        if (botId.startsWith("r-")) {
          // Another machine has no "for this chat" switch here: it allows this one.
          await this.remote().approve(botId.slice(2), Number(entry.data.requestId), decision === "deny" ? "deny" : "allow");
          await this.remoteNow();
          await this.publish();
          return {};
        }
        await this.deps.run("approval", {
          sessionId: await this.chatOf(botId),
          requestId: entry.data.requestId,
          decision,
        });
        await this.publish();
        return {};
      }
      case "respondDecision": {
        const { botId, blockId, entry } = this.entryOf(String(body.entryId ?? ""));
        const requestId = Number(entry.data.requestId);
        if (blockId !== questionBlockId(requestId)) throw new PhoneApiError(404, "That question was already answered.");
        const choices = (entry.data.choices as string[] | undefined) ?? [];
        const ids = (entry.data.optionIds as string[] | undefined) ?? [];
        const index = choices.indexOf(String(body.option ?? ""));
        const questionId = String(entry.data.questionId ?? "");
        if (botId.startsWith("r-")) {
          const reply =
            index >= 0
              ? { kind: "answered" as const, answers: { [questionId]: [ids[index]] } }
              : { kind: "answered" as const, answers: {}, custom: { [questionId]: String(body.option ?? "") } };
          await this.remote().answer(botId.slice(2), requestId, reply);
          await this.remoteNow();
          await this.publish();
          return {};
        }
        await this.deps.run("answer", {
          sessionId: await this.chatOf(botId),
          requestId,
          ...(index >= 0
            ? { answers: { [questionId]: [ids[index]] } }
            : { answers: {}, custom: { [questionId]: String(body.option ?? "") } }),
        });
        await this.publish();
        return {};
      }
      case "upload":
        return this.receive(body);
      case "createBot":
        return { bot: await this.createBot(body) };
      case "updateBot":
        return { bot: await this.updateBot(body) };
      case "deleteBot": {
        const botId = String(body.botId ?? "");
        if (!this.newChats.delete(botId)) throw new PhoneApiError(403, "Delete this on the Mac.");
        await this.publish();
        return {};
      }
      case "listDirs": {
        const projects = await this.projects();
        const folders = projects.projects.filter((p) => p.path);
        return {
          recent: folders.map((p) => ({ path: p.path, usedAt: 0 })),
          ancestors: [],
          path: typeof body.path === "string" ? body.path : "",
          parent: null,
          isGit: false,
          dirs: folders.map((p) => ({ name: p.label, path: p.path, isGit: true })),
        };
      }
      case "selectWorkspace": {
        const path = String(body.path ?? "");
        const projects = await this.projects();
        if (!projects.projects.some((p) => p.path && p.path === path))
          throw new PhoneApiError(400, "Pick one of your projects. Add new ones on the Mac.");
        return { path };
      }
      case "agentModels": {
        const harness = String(body.backend ?? "");
        const [models, projects] = await Promise.all([
          this.deps.run("models") as Promise<WebModels>,
          this.projects(),
        ]);
        const found = models.harnesses.find((h) => h.harness === harness);
        if (!found) throw new PhoneApiError(404, "That agent isn't set up on this Mac.");
        const choice = projects.harnesses.find((h) => h.harness === harness);
        const options = (await this.deps.run("irgatOptions").catch(() => null)) as {
          modes?: { id: string; label: string; hint?: string }[];
        } | null;
        return {
          models: found.models.map((m) => ({ id: m.id, name: m.name })),
          ...(choice ? { currentModelId: choice.model } : {}),
          ...(options?.modes?.length
            ? { modes: options.modes.map((m) => ({ id: m.id, name: m.label, ...(m.hint ? { description: m.hint } : {}) })) }
            : {}),
        };
      }
      case "usage": {
        if (body.refresh === true || !this.usageAt) await this.readUsage(body.refresh === true);
        return this.usage;
      }
      case "setUsageShown":
      case "setUsageOrder":
        return this.usage;
      case "routines": {
        const botId = String(body.botId ?? "");
        if (!botId.startsWith("i-") || !this.deps.routines) return { routines: [], runs: [], followUps: [] };
        return this.deps.routines.list(botId.slice(2), botId);
      }
      case "routineSchedule":
        return schedulePreview(body);
      case "saveRoutine":
        return this.habits(body).save(this.irgatOf(body), String(body.botId), body);
      case "setRoutineEnabled":
        return this.habits(body).setEnabled(this.irgatOf(body), String(body.id ?? ""), body.enabled === true);
      case "deleteRoutine":
        return this.habits(body).remove(this.irgatOf(body), String(body.id ?? ""));
      case "runRoutine":
        return this.habits(body).run(this.irgatOf(body), String(body.id ?? ""));
      case "retryRoutineRun": {
        // A run's id is its habit's id and when it ran.
        const runId = String(body.runId ?? "");
        return this.habits(body).run(this.irgatOf(body), runId.slice(0, runId.lastIndexOf("-")));
      }
      case "cancelFollowUp":
        return {};
      case "markRead":
      case "registerDevice":
      case "unregisterDevice":
      case "registerActivity":
      case "refreshBackends":
        return {};
      default:
        throw new PhoneApiError(404, `${method} isn't available on Irgatos yet.`);
    }
  }

  private habits(body: Record<string, unknown>): PhoneRoutines {
    if (!String(body.botId ?? "").startsWith("i-")) throw new PhoneApiError(400, "Only Irgats have habits.");
    if (!this.deps.routines) throw new PhoneApiError(404, "Habits aren't available on this Mac.");
    return this.deps.routines;
  }

  private irgatOf(body: Record<string, unknown>): string {
    return String(body.botId).slice(2);
  }

  private remote(): RemoteHost {
    if (!this.deps.remote) throw new PhoneApiError(404, "Other machines aren't available on this Mac.");
    return this.deps.remote;
  }

  private rooms(): PhoneRooms {
    if (!this.deps.rooms) throw new PhoneApiError(404, "Rooms aren't available on this Mac.");
    return this.deps.rooms;
  }

  private projects(): Promise<WebProjects> {
    return this.deps.run("projects") as Promise<WebProjects>;
  }

  /** The agents a new chat can use, as the app lists them. */
  private async backends(): Promise<Record<string, unknown>[]> {
    const { harnesses } = await this.projects();
    return harnesses.map((h) => ({
      id: h.harness,
      name: h.title,
      available: true,
      installed: true,
      signedIn: true,
      command: h.harness,
      installHint: "",
    }));
  }

  /** A room of Irgats, or a chat that starts with its first message. */
  private async createBot(body: Record<string, unknown>): Promise<CodyncBot> {
    if (Array.isArray(body.members)) {
      const irgatIds = (body.members as unknown[]).flatMap((m) =>
        typeof m === "string" && m.startsWith("i-") ? [m.slice(2)] : [],
      );
      if (irgatIds.length < 2) throw new PhoneApiError(400, "A room needs at least two Irgats.");
      const roomId = this.rooms().create(irgatIds, typeof body.name === "string" ? body.name : undefined);
      await this.publish();
      const bot = this.projection.bot(`g-${roomId}`);
      if (!bot) throw new PhoneApiError(500, "Irgatos made the room but could not show it.");
      return bot;
    }
    const projects = await this.projects();
    const cwd = typeof body.cwd === "string" ? body.cwd : "";
    if (cwd && !projects.projects.some((p) => p.path === cwd))
      throw new PhoneApiError(400, "Pick one of your projects. Add new ones on the Mac.");
    const place = projects.projects.find((p) => p.path === cwd)?.choice ?? projects.projects[0]?.choice;
    const wanted = typeof body.backend === "string" ? body.backend : "";
    const harness = projects.harnesses.find((h) => h.harness === wanted) ?? place;
    if (!harness) throw new PhoneApiError(400, "No agent is set up on this Mac.");
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 80) : "New chat";
    const model = typeof body.model === "string" && body.model ? body.model : undefined;
    const id = newChatBotId(uuid());
    this.newChats.set(id, { name, harness: harness.harness, cwd, ...(model ? { model } : {}), createdAt: Date.now() });
    await this.publish();
    return this.projection.bot(id) ?? this.newChatBot(id, this.newChats.get(id)!);
  }

  /** One chunk of a file the phone sends before its message (`upload`). */
  private receive(body: Record<string, unknown>): Record<string, unknown> {
    const now = Date.now();
    for (const [id, upload] of this.uploads) if (now - upload.at > UPLOAD_TTL_MS) this.uploads.delete(id);
    const id = String(body.uploadId ?? "");
    const data = String(body.data ?? "");
    if (!id || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new PhoneApiError(400, "The file arrived damaged. Try again.");
    const offset = Number(body.offset ?? 0);
    let upload = this.uploads.get(id);
    if (!upload || offset === 0) {
      if (offset !== 0) throw new PhoneApiError(400, "The upload expired. Attach it again.");
      if (this.uploads.size >= 50) throw new PhoneApiError(429, "Too many files at once.");
      upload = { name: String(body.name ?? "file").trim().slice(0, 200) || "file", botId: String(body.botId ?? ""), parts: [], size: 0, done: false, at: now };
      this.uploads.set(id, upload);
    }
    if (offset !== upload.size) throw new PhoneApiError(400, "A piece of the file went missing. Attach it again.");
    upload.parts.push(data);
    upload.size += Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
    upload.at = now;
    if (upload.size > UPLOAD_MAX) {
      this.uploads.delete(id);
      throw new PhoneApiError(400, `Files up to ${UPLOAD_MAX / 1024 / 1024} MB can be sent.`);
    }
    upload.done = body.done === true;
    return upload.done ? { attachment: { id, name: upload.name, size: upload.size } } : {};
  }

  /** The finished uploads a message names, taken out of the store. */
  private takeUploads(value: unknown): Upload[] {
    const ids = Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
    const files = ids.map((id) => {
      const upload = this.uploads.get(id);
      if (!upload?.done) throw new PhoneApiError(400, "A file is missing. Attach it again.");
      return upload;
    });
    for (const id of ids) this.uploads.delete(id);
    return files;
  }

  /** Hands files to browser access's upload, as the page does; their ids there. */
  private async webUploads(files: Upload[]): Promise<string[]> {
    const ids: string[] = [];
    for (const file of files) {
      // Re-cut at multiples of four characters, so every piece is whole base64.
      const whole = base64Of(file);
      let uploadId: string | undefined;
      for (let at = 0; at < whole.length || at === 0; at += WEB_CHUNK) {
        const chunk = whole.slice(at, at + WEB_CHUNK);
        const last = at + WEB_CHUNK >= whole.length;
        const reply = (await this.deps.run("upload", {
          ...(uploadId ? { uploadId } : {}),
          name: file.name,
          chunk,
          last,
        })) as { uploadId: string };
        uploadId = reply.uploadId;
        if (last) break;
      }
      ids.push(uploadId!);
    }
    return ids;
  }

  /** Files as attachments, for a room. */
  private async attachments(files: Upload[]): Promise<Attachment[]> {
    if (!files.length) return [];
    if (!this.deps.attach) throw new PhoneApiError(400, "Files can't go to a room from the phone.");
    const out: Attachment[] = [];
    for (const file of files) {
      const bytes = Uint8Array.from(atob(base64Of(file)), (c) => c.charCodeAt(0));
      const attached = await this.deps.attach(new File([bytes], file.name));
      if (!attached) throw new PhoneApiError(400, `Irgatos could not attach ${file.name}.`);
      out.push(attached);
    }
    return out;
  }

  /**
   * The bot editor's changes: the name, the agent and model, and the access mode. What
   * Irgatos keeps elsewhere (section, avatar, order) stays as the Mac shows it.
   */
  private async updateBot(body: Record<string, unknown>): Promise<CodyncBot> {
    const botId = String(body.id ?? body.botId ?? "");
    const current = this.projection.bot(botId) ?? this.sources.get(botId)?.bot;
    if (!current) throw new PhoneApiError(404, "That chat is no longer on this Mac.");
    const name = typeof body.name === "string" ? body.name.trim() : undefined;
    const backend = typeof body.backend === "string" ? body.backend : undefined;
    const model = typeof body.model === "string" ? body.model : undefined;
    const mode = typeof body.mode === "string" ? body.mode : undefined;
    const agentChanged = (backend && backend !== current.backend) || (model && model !== current.model);
    if (botId.startsWith("r-")) {
      throw new PhoneApiError(403, "Change this chat on the Mac.");
    } else if (botId.startsWith("g-")) {
      const members = Array.isArray(body.members)
        ? (body.members as unknown[]).flatMap((m) => (typeof m === "string" && m.startsWith("i-") ? [m.slice(2)] : []))
        : undefined;
      this.rooms().update(botId.slice(2), {
        ...(name && name !== current.name ? { name } : {}),
        ...(members ? { memberIds: members } : {}),
      });
    } else if (botId.startsWith("i-")) {
      const irgatId = botId.slice(2);
      if (name && name !== current.name) await this.deps.run("irgatUpdate", { irgatId, name });
      if (agentChanged)
        await this.deps.run("irgatUpdate", { irgatId, harness: backend ?? current.backend, ...(model ? { model } : {}) });
      if (mode && mode !== current.mode) await this.deps.run("irgatUpdate", { irgatId, mode });
    } else if (this.newChats.has(botId)) {
      const chat = this.newChats.get(botId)!;
      this.newChats.set(botId, {
        ...chat,
        ...(name ? { name } : {}),
        ...(backend ? { harness: backend } : {}),
        ...(model ? { model } : {}),
      });
    } else {
      const sessionId = await this.chatOf(botId);
      if (name && name !== current.name) await this.deps.run("renameChat", { sessionId, title: name });
      if (agentChanged)
        await this.deps.run("setModel", { sessionId, harness: backend ?? current.backend, model: model ?? current.model });
      if (mode && mode !== current.mode) await this.deps.run("setMode", { sessionId, mode });
    }
    await this.publish();
    return this.projection.bot(botId) ?? current;
  }

  /** A phone-made chat's first message starts its chat on the Mac. */
  private async startChat(botId: string, text: string, files: string[] = []): Promise<void> {
    const chat = this.newChats.get(botId)!;
    if (!text) throw new PhoneApiError(400, "Say what the chat should do.");
    const started = (await this.deps.run("newChat", {
      text,
      cwd: chat.cwd,
      harness: chat.harness,
      ...(chat.model ? { model: chat.model } : {}),
      ...(files.length ? { files } : {}),
    })) as { sessionId: string };
    this.newChats.delete(botId);
    this.chatBots.set(started.sessionId, botId);
  }

  /** Sends what a call changed right away, rather than at the next tick. */
  private async publish(): Promise<void> {
    const events = await this.refresh();
    if (events.length) await this.deps.emit(events);
  }

  async pair(body: Record<string, unknown>): Promise<{ allow: boolean }> {
    const allow = await this.deps.askPairing({
      name: String(body.name ?? "A phone"),
      platform: String(body.platform ?? ""),
      checkCode: String(body.checkCode ?? ""),
    });
    return { allow };
  }
}

type LinkRequest = {
  id: string;
  kind: "call" | "catchUp" | "pair";
  method?: string;
  body: Record<string, unknown> | null;
};

/** Answers one relayed request: `{ok, result}` or `{ok: false, status, error}`. */
export async function answer(server: PhoneLinkServer, request: LinkRequest): Promise<unknown> {
  const body = request.body ?? {};
  try {
    const result =
      request.kind === "catchUp"
        ? await server.catchUp(Number(body.since ?? 0) || 0)
        : request.kind === "pair"
          ? await server.pair(body)
          : await server.call(request.method ?? "", body);
    return { ok: true, result };
  } catch (error) {
    const status = error instanceof PhoneApiError ? error.status : 400;
    return { ok: false, status, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Runs `tick` soon after each change `subscribe` reports, and every `heartbeat` ms
 * regardless. One tick at a time; changes during a tick run one more after it.
 */
export function driveTicks(
  tick: () => Promise<void>,
  subscribe: (listener: () => void) => () => void,
  heartbeat = TICK_MS,
  settle = CHANGE_TICK_MS,
): () => void {
  let busy = false;
  let again = false;
  let stopped = false;
  let soon: ReturnType<typeof setTimeout> | null = null;
  const run = () => {
    if (soon !== null) clearTimeout(soon);
    soon = null;
    if (stopped) return;
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    void tick()
      .catch(() => {})
      .finally(() => {
        busy = false;
        if (again && !stopped) {
          again = false;
          schedule();
        }
      });
  };
  const schedule = () => {
    soon ??= setTimeout(run, settle);
  };
  const timer = setInterval(run, heartbeat);
  const unsubscribe = subscribe(schedule);
  return () => {
    stopped = true;
    clearInterval(timer);
    if (soon !== null) clearTimeout(soon);
    unsubscribe();
  };
}

/** Serves the phone link while this is the main window. */
export function connectPhoneLink(
  deps: () => Omit<PhoneLinkDeps, "emit" | "listening" | "helloFields" | "askPairing">,
  askPairing: PhoneLinkDeps["askPairing"],
): () => void {
  // Imported lazily so tests of the model never load the window API.
  let stop = () => {};
  let remote: RemoteHost | undefined;
  void import("@tauri-apps/api/webviewWindow").then(({ getCurrentWebviewWindow }) => {
    const window = getCurrentWebviewWindow();
    if (window.label !== "main") return;
    const server = new PhoneLinkServer({
      run: (action, input) => deps().run(action, input),
      irgatSession: (id) => deps().irgatSession?.(id) ?? findIrgat(id)?.sessionId,
      get rooms() {
        return deps().rooms;
      },
      get routines() {
        return deps().routines;
      },
      get attach() {
        return deps().attach;
      },
      // One host for the connection: it keeps the last good read and each chat's snapshot.
      get remote() {
        return (remote ??= deps().remote);
      },
      emit: (events) => invoke("phone_link_emit", { events }),
      listening: () => invoke<boolean>("phone_link_listening"),
      helloFields: () => invoke<Record<string, unknown>>("phone_link_hello_fields"),
      askPairing,
    });
    const unlisten = window.listen<LinkRequest>("phone-link-request", async ({ payload }) => {
      const response = await answer(server, payload);
      void invoke("phone_link_reply", { id: payload.id, response }).catch(console.error);
    });
    const stopTicks = driveTicks(
      () => server.tick(),
      (listener) => {
        const unsubscribe = webChanges.subscribe(listener);
        const remoteTimer = setInterval(() => {
          void server
            .pollRemote()
            .then((changed) => changed && listener())
            .catch(() => {});
        }, REMOTE_EVERY_MS);
        return () => {
          unsubscribe();
          clearInterval(remoteTimer);
        };
      },
    );
    stop = () => {
      stopTicks();
      void unlisten.then((off) => off());
    };
  });
  return () => stop();
}

export type PhoneDevice = {
  key: string;
  name: string;
  platform: string;
  createdAt: number;
  lastSeenAt: number | null;
};

export type PhoneLinkStatus = {
  enabled: boolean;
  running: boolean;
  port: number;
  error: string | null;
  urls: string[];
  devices: PhoneDevice[];
  computerId: string | null;
  /** The relay phones use away from Wi-Fi and Tailscale. */
  relay: {
    url: string;
    registered: boolean;
    connected: boolean;
    lastError: string | null;
  } | null;
};

export type PairingOffer = { link: string; qr: string; expiresAt: number };

export const phoneLinkStatus = () => invoke<PhoneLinkStatus>("phone_link_status");
export const setPhoneLinkEnabled = (enabled: boolean) =>
  invoke<PhoneLinkStatus>("phone_link_set_enabled", { enabled });
export const phoneLinkPairing = () => invoke<PairingOffer>("phone_link_pairing");
/** Empty `url` turns the relay off; an empty `token` keeps the saved one. */
export const setPhoneRelay = (url: string, token: string) =>
  invoke<PhoneLinkStatus>("phone_link_set_relay", { url, token });
export const removePhone = (key: string) =>
  invoke<PhoneLinkStatus>("phone_link_remove_device", { key });
