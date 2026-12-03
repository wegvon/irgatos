/**
 * Irgatos relay: Codync's private relay (`private-relay/` upstream) as a Cloudflare Worker,
 * one Durable Object per computer. It speaks the same wire protocol as Codync's relay
 * (docs/reference/remote-relay.md §7), so the phone app and the Mac's phone link use it
 * unchanged. It never decrypts a frame.
 *
 * No accounts: a computer enrolls with the relay token (`RELAY_TOKEN`), phones are let in
 * by the computer's own signed ACL. Push, TURN and public webhooks are not served.
 */

import { COMPUTER_ID, computerIdFor, fromB64url } from './codec.ts'
import { verifyCodyncSig } from './sig.ts'

export { ComputerRelay } from './room.ts'

export interface Env {
  RELAY: DurableObjectNamespace
  /** Required to enroll a computer this relay does not know yet. */
  RELAY_TOKEN?: string
  /** `https://relay.example.com`: the address computers sign for. Defaults to the request's own host. */
  PUBLIC_URL?: string
  /** The phone app's URL scheme, for OAuth sign-ins that come back through the relay. */
  APP_SCHEME?: string
}

const MAX_BODY = 64 * 1024
const PLATFORMS = ['macos', 'linux', 'windows']

export function jsonError(status: number, code: string, message?: string): Response {
  return Response.json({ error: { code, ...(message ? { message } : {}) } }, { status })
}

/** The host (and non-default port) phones and computers sign for. */
function authorityOf(env: Env, url: URL): string {
  return (env.PUBLIC_URL ? new URL(env.PUBLIC_URL) : url).host.toLowerCase()
}

async function body(request: Request): Promise<Uint8Array | null> {
  const declared = request.headers.get('content-length')
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY)) return null
  const bytes = new Uint8Array(await request.arrayBuffer())
  return bytes.length > MAX_BODY ? null : bytes
}

/** Same-length constant-time compare. */
function sameToken(given: string, expected: string): boolean {
  const a = new TextEncoder().encode(given)
  const b = new TextEncoder().encode(expected)
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

interface Signed {
  kid: string
  nonce: string
  computerId: string
}

async function signed(request: Request, env: Env, url: URL, bytes: Uint8Array): Promise<Signed | null> {
  const ok = await verifyCodyncSig(
    request.headers.get('codync-sig'),
    request.method,
    authorityOf(env, url),
    url.pathname + url.search,
    bytes,
    Date.now(),
  )
  if (!ok) return null
  return { kid: ok.kid, nonce: ok.nonce, computerId: await computerIdFor(fromB64url(ok.kid, 32) as Uint8Array) }
}

function room(env: Env, computerId: string): DurableObjectStub {
  return env.RELAY.get(env.RELAY.idFromName(computerId))
}

/** A request to the room, never the client's own: only these headers cross. */
function internal(path: string, headers: Record<string, string>, init: RequestInit = {}): Request {
  return new Request(`https://room${path}`, { ...init, headers: { 'x-internal': '1', ...headers, ...(init.headers as Record<string, string>) } })
}

async function register(request: Request, env: Env, url: URL): Promise<Response> {
  const bytes = await body(request)
  if (!bytes) return jsonError(400, 'badRequest', 'Body too large')
  let fields: Record<string, unknown>
  try {
    fields = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return jsonError(400, 'badRequest', 'Body is not JSON')
  }
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return jsonError(400, 'badRequest', 'Body must be an object')
  const who = await signed(request, env, url, bytes)
  if (!who) return jsonError(401, 'badSignature')
  const { boxKey, name, version, platform, device } = fields
  if (!fromB64url(boxKey, 32) || typeof name !== 'string' || !name.trim() || name.length > 100) return jsonError(400, 'badRequest', 'Invalid register')
  if (typeof version !== 'string' || !version.trim() || version.length > 32) return jsonError(400, 'badRequest', 'Invalid register')
  if (typeof platform !== 'string' || !PLATFORMS.includes(platform)) return jsonError(400, 'badRequest', 'Invalid platform')
  if (device != null && (typeof device !== 'string' || device.length > 32)) return jsonError(400, 'badRequest', 'Invalid device')
  const token = env.RELAY_TOKEN ?? ''
  const tokenOk = !!token && sameToken(request.headers.get('codync-relay-token') ?? '', token)
  return room(env, who.computerId).fetch(
    internal('/register', {}, {
      method: 'POST',
      body: JSON.stringify({ ...who, tokenOk, boxPub: boxKey, name, platform, device: device ?? null, version }),
    }),
  )
}

async function state(request: Request, env: Env, url: URL): Promise<Response> {
  const who = await signed(request, env, url, new Uint8Array())
  if (!who) return jsonError(401, 'badSignature')
  return room(env, who.computerId).fetch(internal('/state', {}, { method: 'POST', body: JSON.stringify(who) }))
}

async function upgrade(request: Request, env: Env, url: URL): Promise<Response> {
  if (url.searchParams.get('v') !== '1') return jsonError(426, 'upgradeRequired')
  if (request.method !== 'GET' || request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return jsonError(400, 'badRequest')
  const who = await signed(request, env, url, new Uint8Array())
  if (!who) return jsonError(401, 'badSignature')
  let computerId: string
  let role: 'host' | 'device'
  if (url.pathname === '/v1/relay/host') {
    computerId = who.computerId
    role = 'host'
  } else {
    const id = url.pathname.match(/^\/v1\/relay\/device\/([^/]+)$/)?.[1]
    if (!id) return jsonError(404, 'notFound')
    if (!COMPUTER_ID.test(id)) return jsonError(400, 'badRequest')
    computerId = id
    role = 'device'
  }
  const pair = url.searchParams.get('pair') ?? ''
  if (role === 'device' && pair && !fromB64url(pair, 16)) return jsonError(400, 'badRequest')
  const headers: Record<string, string> = {
    upgrade: 'websocket',
    'x-role': role,
    'x-key': who.kid,
    'x-nonce': who.nonce,
    'x-pair': role === 'device' ? pair : '',
    'x-computer': computerId,
  }
  return room(env, computerId).fetch(internal('/relay', headers))
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === '/health') return Response.json({ ok: true })
    // A connector's sign-in on the phone comes back here; the query goes on to the app.
    if (url.pathname === '/v1/oauth/callback')
      return new Response(null, { status: 302, headers: { Location: `${env.APP_SCHEME ?? 'irgatos'}://oauth${url.search}`, 'Cache-Control': 'no-store' } })
    if (url.pathname === '/v1/host/register' && request.method === 'POST') return register(request, env, url)
    if (url.pathname === '/v1/host/state' && request.method === 'GET') return state(request, env, url)
    if (url.pathname === '/v1/relay/host' || url.pathname.startsWith('/v1/relay/device/')) return upgrade(request, env, url)
    // Accounts, screen TURN and public webhooks are not served here.
    return jsonError(404, 'notFound')
  },
} satisfies ExportedHandler<Env>
