/**
 * Chats on the user's other machines (Settings › Connections), for the iPhone app. The
 * phone never reaches those machines: this Mac reads them over its own connection, as the
 * app CLI does (`remoteAgentSessions.ts`), and relays what the phone does.
 *
 * Reading another machine takes a round trip, so the list is read at most every
 * `REMOTE_EVERY_MS` and in the background; the phone sees the last good read.
 */
import { invoke } from "@tauri-apps/api/core";
import type { UserQuestionReply } from "../../../integrations/harness";
import { loadRemoteSession, remoteRequest } from "../../connections/model/connections";
import type { HostSession, RemoteMachine } from "../../connections/model/protocol";
import {
  listRemoteAgentSessions,
  remoteAgentMachine,
  remoteAgentSession,
  remoteAgentSessionProject,
  sendRemoteAgentSession,
  stopRemoteAgentSession,
} from "../../connections/model/remoteAgentSessions";
import { remoteProjectsOn } from "../../connections/model/remoteProjects";
import { fleetActivity, fleetRequests } from "../../fleet/model/fleet";
import type { Session } from "../../sessions/model/session";
import { webBlock } from "../../web-access/model/webAccess";
import type { WebSession } from "../../web-access/model/protocol";

export const REMOTE_EVERY_MS = 5_000;
/** Chats per remote project the phone shows, running ones first. */
const PER_PROJECT = 8;
const BLOCKS = 80;

/** One chat on another machine, as the phone shows it. */
export type RemoteChat = {
  sessionId: string;
  /** "boss · api" */
  section: string;
  session: WebSession;
};

/** What the phone needs of other machines; the app's own functions, or a fake in tests. */
export type RemoteHost = {
  /** Every chat to show, read now. */
  chats(): Promise<RemoteChat[]>;
  send(sessionId: string, text: string, requestId: string): Promise<void>;
  stop(sessionId: string): Promise<void>;
  approve(sessionId: string, requestId: number, decision: "allow" | "deny"): Promise<void>;
  answer(sessionId: string, requestId: number, reply: UserQuestionReply): Promise<void>;
};

function label(path: string): string {
  return path.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? path;
}

/** A remote chat in browser access's shape, so it maps like a local one. */
export function remoteWebSession(session: Session, projectLabel: string): WebSession {
  const shown = session.blocks.filter((block) => !block.internal && !block.draft);
  const blocks = shown.slice(-BLOCKS);
  return {
    id: session.id,
    title: session.title || "Chat",
    harness: session.harness,
    model: session.model,
    cwd: session.cwd,
    projectLabel,
    busy: !!session.busy,
    ...(session.busy ? { activity: fleetActivity(session) } : {}),
    requests: fleetRequests(session),
    omitted: shown.length - blocks.length,
    blocks: blocks.map((block) => webBlock(block, session.cwd)),
    deletable: false,
    modelId: session.model,
    ...(session.runtimeMode ? { runtimeMode: session.runtimeMode } : {}),
  };
}

/** The machine and the run a chat is in, for approving and answering. */
async function running(sessionId: string) {
  const cwd = remoteAgentSessionProject(sessionId);
  if (!cwd) throw new Error("That chat is no longer on its machine.");
  const { machine } = await remoteAgentMachine(cwd);
  const snapshot = await loadRemoteSession(machine.id, sessionId);
  if (!snapshot.runId) throw new Error("That chat is no longer waiting.");
  return { machine, runId: snapshot.runId };
}

/**
 * The host's own refusal (a revoked credential, a changed identity, a machine the user
 * removed), which is final. Anything else failed on the way to it, such as an unreachable
 * machine, a down SSH tunnel or a timeout, and keeps the last good read.
 */
export function hostRefused(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.startsWith("Host rejected request") ||
    message.startsWith("Host identity changed") ||
    message.startsWith("Machine is no longer connected") ||
    (/^Host returned HTTP 4\d\d\b/.test(message) && !/^Host returned HTTP (408|429)\b/.test(message))
  );
}

/**
 * The app's other machines, through its own connections. A read that fails on the way keeps
 * the last good one; a host's answer, its refusal, or the user removing the machine drops it.
 */
export function appRemoteHost(): RemoteHost {
  /** The last chats shown per remote project. */
  let shownBy = new Map<string, RemoteChat[]>();
  /** The last snapshot per chat, so a refresh only syncs what changed. */
  let known = new Map<string, HostSession>();
  return {
    async chats() {
      // Without the machine list nothing is known for sure; the phone keeps what it has.
      const machines = await invoke<RemoteMachine[]>("remote_machines");
      const nextShown = new Map<string, RemoteChat[]>();
      const nextKnown = new Map<string, HostSession>();
      const keep = (chat: RemoteChat, into: RemoteChat[]) => {
        into.push(chat);
        const snapshot = known.get(chat.sessionId);
        if (snapshot) nextKnown.set(chat.sessionId, snapshot);
      };
      for (const machine of machines) {
        for (const project of remoteProjectsOn(machine.environmentId)) {
          const previous = shownBy.get(project.key) ?? [];
          const chats: RemoteChat[] = [];
          nextShown.set(project.key, chats);
          let listed;
          try {
            listed = await listRemoteAgentSessions(project.key);
          } catch (error) {
            if (!hostRefused(error)) for (const chat of previous) keep(chat, chats);
            continue;
          }
          const shown = listed
            .filter((chat) => !chat.archived)
            .sort((a, b) => Number(b.busy) - Number(a.busy))
            .slice(0, PER_PROJECT);
          const section = `${machine.name} · ${label(project.cwd)}`;
          for (const chat of shown) {
            try {
              const snapshot = await loadRemoteSession(machine.id, chat.id, known.get(chat.id));
              nextKnown.set(chat.id, snapshot);
              const session = remoteAgentSession(project.key, snapshot);
              chats.push({ sessionId: chat.id, section, session: remoteWebSession(session, section) });
            } catch (error) {
              // Still listed but unreachable now: shown as last read until it can be read.
              const last = previous.find((entry) => entry.sessionId === chat.id);
              if (last && !hostRefused(error)) keep(last, chats);
            }
          }
        }
      }
      shownBy = nextShown;
      known = nextKnown;
      return [...nextShown.values()].flat();
    },
    async send(sessionId, text, requestId) {
      await sendRemoteAgentSession(sessionId, text, requestId);
    },
    stop: stopRemoteAgentSession,
    async approve(sessionId, requestId, decision) {
      const { machine, runId } = await running(sessionId);
      await remoteRequest(machine.id, "commands.dispatch", {
        type: "approve",
        commandId: `phone:${sessionId}:${runId}:${requestId}`,
        sessionId,
        runId,
        requestId,
        decision,
      });
    },
    async answer(sessionId, requestId, reply) {
      const { machine, runId } = await running(sessionId);
      await remoteRequest(machine.id, "commands.dispatch", {
        type: "answer",
        commandId: `phone:${sessionId}:${runId}:${requestId}:answer`,
        sessionId,
        runId,
        requestId,
        reply,
      });
    },
  };
}
