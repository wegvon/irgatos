import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { HostEngine } from "./engine";
import { gitSyncStatus } from "./project-sync";
import {
  deployFinished,
  deployResultMessage,
  isDeployStatus,
  isDeployTarget,
  MAX_DEPLOY_OUTPUT,
  type DeployRequest,
} from "../src/features/connections/model/deployRequest";

const MAX_KEPT = 20;
const MAX_PENDING = 3;
const MAX_BODY = 8 * 1024;

const isLoopback = (address: string | undefined) =>
  address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";

/**
 * The bridge between a remote agent and the Mac that deploys. An agent on
 * this host asks for a named target (never a command) on 127.0.0.1; the Mac
 * sees the request in the session, asks the user, runs its own configured
 * command and reports back through `deploy.resolve`.
 */
export class DeployBridge {
  private readonly secret: Buffer;

  constructor(private readonly engine: HostEngine) {
    const db = engine.store.db;
    db.prepare("INSERT OR IGNORE INTO metadata VALUES ('deploySecret', ?)").run(
      randomBytes(32).toString("hex"),
    );
    const row = db.prepare("SELECT value FROM metadata WHERE key='deploySecret'").get();
    this.secret = Buffer.from(String(row!.value), "hex");
  }

  /** A per-session credential for the local endpoint; stable across restarts. */
  token(sessionId: string): string {
    const mac = createHmac("sha256", this.secret).update(sessionId).digest("hex").slice(0, 40);
    return `${sessionId}.${mac}`;
  }

  private sessionFor(token: string | undefined): string | undefined {
    if (!token) return undefined;
    const dot = token.lastIndexOf(".");
    if (dot <= 0) return undefined;
    const sessionId = token.slice(0, dot);
    const expected = Buffer.from(this.token(sessionId));
    const given = Buffer.from(token);
    return expected.length === given.length && timingSafeEqual(expected, given)
      ? sessionId
      : undefined;
  }

  /** What a remote agent is told when its project deploys from the Mac. */
  instructions(sessionId: string, port: number): string {
    const base = `http://127.0.0.1:${port}/deploy`;
    const auth = `-H 'Authorization: Bearer ${this.token(sessionId)}'`;
    return [
      "Deploys for this project run on the user's Mac, never here. Commit and push your work first, then request one:",
      `curl -s -X POST ${auth} ${base}/request -d '{"target":"prod","note":"why"}'  (target: "prod" or "staging"; the user approves it on the Mac)`,
      `Check it with: curl -s ${auth} '${base}/status?id=<requestId>' — the result also arrives in this chat when it finishes.`,
    ].join("\n");
  }

  async request(sessionId: string, input: Record<string, unknown>): Promise<DeployRequest> {
    if (!isDeployTarget(input.target)) throw new Error('target must be "prod", "staging" or "status"');
    if (input.note !== undefined && (typeof input.note !== "string" || input.note.length > 500))
      throw new Error("note must be text up to 500 characters");
    const value = this.engine.store.session(sessionId);
    const git = await gitSyncStatus(value.session.cwd).catch(() => undefined);
    const now = Date.now();
    const request: DeployRequest = {
      id: randomUUID().slice(0, 8),
      target: input.target,
      ...(typeof input.note === "string" && input.note.trim() ? { note: input.note.trim() } : {}),
      branch: git?.branch ?? null,
      commit: git?.head ?? null,
      dirty: git?.dirty ?? false,
      status: "pending_approval",
      requestedAt: now,
      updatedAt: now,
    };
    this.engine.mutate(
      sessionId,
      (current) => {
        const list = current.session.deployRequests ?? [];
        if (list.filter((entry) => entry.status === "pending_approval").length >= MAX_PENDING)
          throw new Error("Too many deploy requests are waiting for the user already");
        return {
          ...current,
          session: { ...current.session, deployRequests: [...list, request].slice(-MAX_KEPT) },
        };
      },
      { type: "deploy.request", requestId: request.id },
    );
    return request;
  }

  status(sessionId: string, id: unknown): DeployRequest {
    const found = this.engine.store
      .session(sessionId)
      .session.deployRequests?.find((entry) => entry.id === id);
    if (!found) throw new Error("Deploy request not found");
    return found;
  }

  /** `deploy.resolve`: the Mac reports progress or the result. */
  resolve(params: Record<string, unknown>): DeployRequest {
    const sessionId = String(params.sessionId ?? "");
    const id = String(params.requestId ?? "");
    if (!isDeployStatus(params.status) || params.status === "pending_approval")
      throw new Error("Invalid deploy status");
    const status = params.status;
    const urls = Array.isArray(params.urls)
      ? params.urls
          .filter((url): url is string => typeof url === "string" && /^https:\/\/\S{1,500}$/.test(url))
          .slice(0, 10)
      : undefined;
    let updated: DeployRequest | undefined;
    let changed = false;
    this.engine.mutate(
      sessionId,
      (current) => {
        const list = current.session.deployRequests ?? [];
        const index = list.findIndex((entry) => entry.id === id);
        if (index < 0) throw new Error("Deploy request not found");
        // A finished request stays finished; a repeated report is a no-op.
        if (deployFinished(list[index].status)) {
          updated = list[index];
          return undefined;
        }
        updated = {
          ...list[index],
          status,
          updatedAt: Date.now(),
          ...(typeof params.exitCode === "number" ? { exitCode: params.exitCode } : {}),
          ...(urls ? { urls } : {}),
          ...(typeof params.output === "string"
            ? { output: params.output.slice(-MAX_DEPLOY_OUTPUT) }
            : {}),
        };
        changed = true;
        const next = [...list];
        next[index] = updated;
        return { ...current, session: { ...current.session, deployRequests: next } };
      },
      { type: "deploy.resolve", requestId: id, status },
    );
    // Only the report that finished the request tells the agent; a retry does not.
    if (changed && updated && deployFinished(updated.status) && params.notify !== false) {
      // Delivered as a follow-up: right away when idle, after the turn otherwise.
      // The result is already saved: a full queue must not fail the report, and
      // the agent can still read it from /deploy/status.
      try {
        this.engine.command({
          type: "queue",
          commandId: `deploy:${id}:${updated.status}`,
          sessionId,
          text: deployResultMessage(updated),
        });
      } catch (error) {
        console.warn(
          "Could not tell the agent about its deploy result:",
          error instanceof Error ? error.message : error,
        );
      }
    }
    return updated!;
  }

  /** `POST /deploy/request` and `GET /deploy/status?id=` from agents on this host. */
  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const reply = (code: number, value: unknown): void => {
      response
        .writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" })
        .end(JSON.stringify(value));
    };
    try {
      if (!isLoopback(request.socket.remoteAddress) || request.headers.origin)
        return reply(403, { error: "Only local agents may ask for a deploy" });
      const header = request.headers.authorization;
      const sessionId = this.sessionFor(header?.startsWith("Bearer ") ? header.slice(7) : undefined);
      if (!sessionId) return reply(401, { error: "Invalid deploy token" });
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method === "POST" && url.pathname === "/deploy/request") {
        const input = await readJson(request);
        const created = await this.request(sessionId, input);
        return reply(200, { requestId: created.id, status: created.status });
      }
      if (request.method === "GET" && url.pathname === "/deploy/status")
        return reply(200, this.status(sessionId, url.searchParams.get("id")));
      return reply(404, { error: "Unknown deploy route" });
    } catch (error) {
      return reply(400, { error: error instanceof Error ? error.message : String(error) });
    }
  }
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("Request body is too large");
    chunks.push(chunk as Buffer);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Send a JSON object");
  return value as Record<string, unknown>;
}

