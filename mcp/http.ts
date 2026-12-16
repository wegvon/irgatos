/**
 * The same tools over MCP Streamable HTTP, for an orchestrator somewhere
 * else: another machine on the tailnet, or a web client through Tailscale
 * Funnel. Stateless: each POST is one JSON-RPC message answered with JSON;
 * there is no server stream (GET answers 405), so no push notifications.
 *
 * It answers only this Mac (loopback, which is also where `tailscale serve`
 * and Funnel connect from) and Tailscale addresses, and every request needs
 * the token from `mcp-http.token`: as `Authorization: Bearer <token>`, or in
 * the path (`/mcp/<token>`) for clients that cannot set headers.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { JSON_RPC_ERRORS, readJsonRpcRequest } from '../src/contracts';
import { type Context, createContext, handleMessage } from './server';

export const DEFAULT_HTTP_PORT = 47621;
/** Room for a tool call carrying a 20 MB file as base64. */
const MAX_BODY = 32 * 1024 * 1024;

export function defaultHttpTokenFile(home = homedir(), env = process.env): string {
  return env.IRGATOS_MCP_HTTP_TOKEN_FILE ?? join(home, '.irgatos', 'mcp-http.token');
}

/** The token remote clients present; made on first use. Delete the file to revoke it. */
export function httpToken(file = defaultHttpTokenFile()): string {
  try {
    const saved = readFileSync(file, 'utf8').trim();
    if (saved.length >= 32) return saved;
  } catch {
    // Not made yet.
  }
  const token = randomBytes(32).toString('base64url');
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  return token;
}

/** Loopback, Tailscale's 100.64.0.0/10, or its fd7a:115c:a1e0::/48. */
export function allowedAddress(address: string): boolean {
  const ip = address.replace(/^::ffff:/i, '');
  if (ip === '::1' || /^127\./.test(ip)) return true;
  const v4 = /^100\.(\d+)\./.exec(ip);
  if (v4) return Number(v4[1]) >= 64 && Number(v4[1]) <= 127;
  return /^fd7a:115c:a1e0:/i.test(ip);
}

function same(given: string, token: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) {
  const text = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, {
    ...(text ? { 'Content-Type': 'application/json' } : {}),
    ...headers,
  });
  res.end(text);
}

const rpcError = (code: number, message: string) => ({ jsonrpc: '2.0', id: null, error: { code, message } });

async function readBody(req: IncomingMessage): Promise<string | null> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return null;
    parts.push(chunk as Buffer);
  }
  return Buffer.concat(parts).toString('utf8');
}

export function httpHandler(ctx: Context, token: string) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    if (!allowedAddress(req.socket.remoteAddress ?? ''))
      return send(res, 403, { error: 'Only this Mac and your Tailscale network may connect.' });
    const [root, inPath, ...rest] = new URL(req.url ?? '/', 'http://mcp').pathname.split('/').filter(Boolean);
    if (root !== 'mcp' || rest.length) return send(res, 404, { error: 'The MCP endpoint is /mcp.' });
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1]?.trim();
    // The token is required everywhere, so a DNS-rebound browser page gets nothing.
    if (!same(inPath ?? bearer ?? '', token))
      return send(res, 401, { error: 'Missing or wrong token.' }, { 'WWW-Authenticate': 'Bearer' });
    if (req.method !== 'POST') return send(res, 405, { error: 'POST JSON-RPC messages here.' }, { Allow: 'POST' });
    const body = await readBody(req);
    if (body === null) return send(res, 413, rpcError(JSON_RPC_ERRORS.invalidRequest, 'Message too large'));
    let decoded: unknown;
    try {
      decoded = JSON.parse(body);
    } catch {
      return send(res, 400, rpcError(JSON_RPC_ERRORS.parse, 'Parse error'));
    }
    const message = readJsonRpcRequest(decoded);
    if (!message) return send(res, 400, rpcError(JSON_RPC_ERRORS.invalidRequest, 'Invalid Request'));
    try {
      const response = await handleMessage(message, ctx);
      return response ? send(res, 200, response) : send(res, 202);
    } catch (error) {
      return send(res, 500, rpcError(JSON_RPC_ERRORS.internal, String(error)));
    }
  };
}

export function serveHttp({
  port = DEFAULT_HTTP_PORT,
  host = '127.0.0.1',
  ctx = createContext(),
  token = httpToken(),
}: { port?: number; host?: string; ctx?: Context; token?: string } = {}): Server {
  const server = createServer((req, res) => void httpHandler(ctx, token)(req, res));
  server.listen(port, host, () =>
    process.stderr.write(
      `Irgatos MCP over HTTP on http://${host}:${port}/mcp (token in ${defaultHttpTokenFile()})\n`,
    ),
  );
  return server;
}
