/**
 * One computer's room: its registration, signed ACL, offline mailbox, the host socket and
 * the phones' sockets. Ported from Codync's private relay (`room.ts`, `mailbox.ts`,
 * `store.ts`) onto a Durable Object with hibernatable sockets: what a socket is lives in its
 * attachment, so the room can sleep between messages.
 */

import { DurableObject } from 'cloudflare:workers'
import { parseAcl, type Acl } from './acl.ts'
import { b64url, fromB64url, randomId, verifyEd25519 } from './codec.ts'
import type { Env } from './index.ts'
import { NONCE_TTL_MS } from './sig.ts'

const MAX_DEVICE_SOCKETS = 16
const MAX_PAIRING_SOCKETS = 2
const PAIRING_TTL_MS = 120_000
const PAIRING_MAX_MESSAGES = 16
const RATE_WINDOW_MS = 10_000
const RATE_MAX_MESSAGES = 200
const RATE_MAX_BYTES = 8 * 1024 * 1024
const SILENT_TIMEOUT_MS = 90_000
const SWEEP_MS = 60_000

const MBOX_MAX_BLOB = 64 * 1024
const MBOX_PER_DEVICE = 50
const MBOX_PER_COMPUTER = 500
const MBOX_MAX_BYTES = 8 * 1024 * 1024
const MBOX_TTL_MS = 24 * 3600_000
const MBOX_MIN_BLOB = 32 + 64 + 16
const FAIL_CODES = new Set(['unauthorized', 'unknownBot', 'invalid'])

export const PING = '{"t":"ping"}'
export const PONG = '{"t":"pong"}'

type HostTag = { role: 'host'; kid: string; ready: boolean; left?: boolean }
type DeviceTag = { role: 'device'; dk: string; link: string; pair: boolean; offer?: string; until: number; msgs: number; left?: boolean }
type Tag = HostTag | DeviceTag
type Msg = Record<string, unknown> & { t?: unknown }

function readMessage(raw: string): Msg | null {
  try {
    const value: unknown = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Msg) : null
  } catch {
    return null
  }
}

const validClose = (c: unknown): c is number => typeof c === 'number' && Number.isInteger(c) && (c === 1000 || (c >= 3000 && c <= 4999))

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status })
}

function jsonError(status: number, code: string, message?: string): Response {
  return json({ error: { code, ...(message ? { message } : {}) } }, status)
}

export class ComputerRelay extends DurableObject<Env> {
  private readonly sql: SqlStorage
  /** Per socket, in memory: when it last spoke and its rate window. A wake starts them over. */
  private readonly heard = new Map<WebSocket, number>()
  private readonly rate = new Map<WebSocket, { start: number; msgs: number; bytes: number }>()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS computer (id TEXT PRIMARY KEY, sign_pub TEXT NOT NULL, box_pub TEXT NOT NULL, name TEXT NOT NULL,
        platform TEXT NOT NULL, device TEXT, version TEXT NOT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS acl (id INTEGER PRIMARY KEY CHECK (id = 1), ver INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS nonces (kid TEXT NOT NULL, nonce TEXT NOT NULL, exp INTEGER NOT NULL, PRIMARY KEY (kid, nonce));
      CREATE TABLE IF NOT EXISTS mailbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, dk TEXT NOT NULL, nonce TEXT NOT NULL, blob BLOB NOT NULL,
        exp INTEGER NOT NULL, state TEXT NOT NULL, UNIQUE (dk, nonce));
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `)
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG))
  }

  // MARK: requests from the Worker

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('x-internal') !== '1') return jsonError(404, 'notFound')
    const path = new URL(request.url).pathname
    if (path === '/register') return this.register(await request.json())
    if (path === '/state') return this.state(await request.json())
    if (path === '/relay') return this.relay(request)
    return jsonError(404, 'notFound')
  }

  private computer(): { id: string; sign_pub: string; status: string } | null {
    return (this.sql.exec('SELECT id, sign_pub, status FROM computer').toArray()[0] as never) ?? null
  }

  /** Spends `(kid, nonce)` once: false for a replay. */
  private rememberNonce(kid: string, nonce: string): boolean {
    const now = Date.now()
    this.sql.exec('DELETE FROM nonces WHERE exp <= ?', now)
    if (this.sql.exec('SELECT 1 FROM nonces WHERE kid = ? AND nonce = ?', kid, nonce).toArray().length) return false
    this.sql.exec('INSERT INTO nonces (kid, nonce, exp) VALUES (?, ?, ?)', kid, nonce, now + NONCE_TTL_MS)
    return true
  }

  private register(b: Record<string, unknown>): Response {
    const existing = this.computer()
    if (existing && existing.status !== 'active') return jsonError(403, 'forbidden')
    if (!existing && !b.tokenOk) return jsonError(403, 'forbidden', 'This relay needs its relay token to add a new computer.')
    if (!this.rememberNonce(String(b.kid), String(b.nonce))) return jsonError(401, 'badSignature')
    this.sql.exec(
      `INSERT INTO computer (id, sign_pub, box_pub, name, platform, device, version, status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)
       ON CONFLICT (id) DO UPDATE SET box_pub = excluded.box_pub, name = excluded.name, platform = excluded.platform,
         device = excluded.device, version = excluded.version, updated_at = excluded.updated_at`,
      String(b.computerId), String(b.kid), String(b.boxPub), String(b.name), String(b.platform), (b.device as string | null) ?? null,
      String(b.version), Date.now(),
    )
    return json({ computerId: b.computerId, owned: false })
  }

  private state(b: Record<string, unknown>): Response {
    const computer = this.computer()
    if (!computer || computer.status !== 'active' || computer.sign_pub !== b.kid) return jsonError(404, 'unknownComputer')
    if (!this.rememberNonce(String(b.kid), String(b.nonce))) return jsonError(401, 'badSignature')
    return json({ owner: null, grants: [], requests: [] })
  }

  private readAcl(): Acl | null {
    const row = this.sql.exec('SELECT body FROM acl WHERE id = 1').toArray()[0] as { body: string } | undefined
    const bytes = row ? fromB64url(row.body) : null
    return bytes ? parseAcl(bytes) : null
  }

  private aclVer(): number {
    const row = this.sql.exec('SELECT ver FROM acl WHERE id = 1').toArray()[0] as { ver: number } | undefined
    return row?.ver ?? 0
  }

  // MARK: sockets

  private sockets(role?: 'host' | 'device'): WebSocket[] {
    return this.ctx.getWebSockets(role)
  }

  private tag(ws: WebSocket): Tag | null {
    try {
      return ws.deserializeAttachment() as Tag
    } catch {
      return null
    }
  }

  private host(): { ws: WebSocket; tag: HostTag } | null {
    for (const ws of this.sockets('host')) {
      const tag = this.tag(ws)
      if (tag?.role === 'host' && !tag.left) return { ws, tag }
    }
    return null
  }

  private devices(): { ws: WebSocket; tag: DeviceTag }[] {
    return this.sockets('device').flatMap((ws) => {
      const tag = this.tag(ws)
      return tag?.role === 'device' && !tag.left ? [{ ws, tag }] : []
    })
  }

  private hostReady(): boolean {
    return this.host()?.tag.ready === true
  }

  private lastSeen(): number | null {
    const row = this.sql.exec("SELECT value FROM meta WHERE key = 'lastSeenAt'").toArray()[0] as { value: string } | undefined
    return row ? Number(row.value) : null
  }

  private setLastSeen(at: number): void {
    this.sql.exec("INSERT INTO meta (key, value) VALUES ('lastSeenAt', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", String(at))
  }

  private presence(): string {
    return JSON.stringify({ t: 'presence', online: this.hostReady(), lastSeenAt: this.lastSeen() })
  }

  private send(ws: WebSocket | undefined, text: string): void {
    if (!ws) return
    try {
      ws.send(text)
    } catch {
      // Gone underneath us; its close does the bookkeeping.
    }
  }

  private close(ws: WebSocket, code: number, reason: string): void {
    this.heard.delete(ws)
    this.rate.delete(ws)
    try {
      ws.close(code, reason)
    } catch {
      // Already closed.
    }
  }

  private async relay(request: Request): Promise<Response> {
    const role = request.headers.get('x-role')
    const kid = request.headers.get('x-key') ?? ''
    const nonce = request.headers.get('x-nonce') ?? ''
    const computer = this.computer()
    if (role === 'host') {
      if (!computer) return jsonError(404, 'unknownComputer')
      if (computer.status !== 'active' || computer.sign_pub !== kid) return jsonError(403, 'forbidden')
      if (!this.rememberNonce(kid, nonce)) return jsonError(401, 'badSignature')
      return this.acceptHost(kid)
    }
    if (role !== 'device') return jsonError(404, 'notFound')
    if (!computer || computer.status !== 'active') return jsonError(404, 'unknownComputer')
    const acl = this.readAcl()
    if (!acl) return jsonError(404, 'unknownComputer')
    const devices = this.devices()
    if (devices.length >= MAX_DEVICE_SOCKETS) return jsonError(429, 'rateLimited')
    const now = Date.now()
    const pair = request.headers.get('x-pair') ?? ''
    if (pair) {
      const offer = acl.offers.find((o) => o.id === pair && o.exp > now)
      if (!offer) return jsonError(403, 'forbidden')
      if (devices.filter((d) => d.tag.pair).length >= MAX_PAIRING_SOCKETS) return jsonError(429, 'rateLimited')
    } else if (!acl.devices.some((d) => d.dk === kid)) {
      return jsonError(403, 'forbidden')
    }
    if (!this.rememberNonce(kid, nonce)) return jsonError(401, 'badSignature')
    return this.acceptDevice(kid, pair, acl, now)
  }

  private acceptHost(kid: string): Response {
    const previous = this.host()
    if (previous) this.dropHost(previous.ws, previous.tag, 4009, 'replaced')
    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.acceptWebSocket(server, ['host'])
    server.serializeAttachment({ role: 'host', kid, ready: false } satisfies HostTag)
    this.heard.set(server, Date.now())
    void this.schedule()
    return new Response(null, { status: 101, webSocket: client })
  }

  private acceptDevice(dk: string, pair: string, acl: Acl, now: number): Response {
    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.acceptWebSocket(server, ['device'])
    const exp = pair ? (acl.offers.find((o) => o.id === pair)?.exp ?? now) : 0
    const tag: DeviceTag = {
      role: 'device',
      dk,
      link: randomId(12),
      pair: !!pair,
      ...(pair ? { offer: pair } : {}),
      until: pair ? Math.min(now + PAIRING_TTL_MS, exp) : Number.MAX_SAFE_INTEGER,
      msgs: 0,
    }
    server.serializeAttachment(tag)
    this.heard.set(server, now)
    this.send(server, this.presence())
    const host = this.host()
    if (host?.tag.ready) this.send(host.ws, JSON.stringify({ t: 'open', link: tag.link, dk, pair: tag.pair }))
    void this.schedule()
    return new Response(null, { status: 101, webSocket: client })
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    const tag = this.tag(ws)
    if (!tag) return this.close(ws, 1011, 'unknown')
    if (tag.left) return
    this.heard.set(ws, Date.now())
    if (tag.role === 'host') {
      if (typeof data !== 'string') return
      await this.onHost(ws, tag, data).catch(() => this.dropHost(ws, tag, 4002, 'protocolError'))
      return
    }
    if (typeof data !== 'string') return this.dropDevice(ws, tag, 4002, 'protocolError')
    try {
      this.onDevice(ws, tag, data)
    } catch {
      this.dropDevice(ws, tag, 4002, 'protocolError')
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const tag = this.tag(ws)
    if (tag?.role === 'host') this.dropHost(ws, tag, 1000, '')
    else if (tag?.role === 'device') this.dropDevice(ws, tag, 1000, '')
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws)
  }

  // MARK: host messages

  private async onHost(ws: WebSocket, tag: HostTag, raw: string): Promise<void> {
    const msg = readMessage(raw)
    if (!msg) return
    if (msg.t === 'ping') return this.send(ws, PONG)
    if (msg.t === 'acl') return this.onAcl(ws, tag, msg)
    if (msg.t === 'ready') return this.onReady(ws, tag)
    if (!tag.ready) return
    if (msg.t === 'data') {
      if (!msg.m || typeof msg.m !== 'object') return
      const device = this.devices().find((d) => d.tag.link === msg.link)
      return this.send(device?.ws, JSON.stringify(msg.m))
    }
    if (msg.t === 'close') {
      const device = this.devices().find((d) => d.tag.link === msg.link)
      if (!device) return
      const code = validClose(msg.code) ? msg.code : 1000
      return this.dropDevice(device.ws, device.tag, code, typeof msg.reason === 'string' ? msg.reason.slice(0, 120) : '')
    }
    if (msg.t === 'mbox.ack') return this.onAck(ws, msg)
    if (msg.t === 'hooks') return this.send(ws, JSON.stringify({ t: 'hooks.ok', n: 0 }))
  }

  private async onAcl(ws: WebSocket, tag: HostTag, msg: Msg): Promise<void> {
    const d = fromB64url(msg.d)
    const sig = fromB64url(msg.sig, 64)
    const pub = fromB64url(tag.kid, 32)
    const acl = d && sig && pub && (await verifyEd25519(pub, sig, d)) ? parseAcl(d) : null
    const current = this.aclVer()
    if (!acl || acl.computerId !== this.computer()?.id || typeof msg.d !== 'string') {
      return this.send(ws, JSON.stringify({ t: 'error', code: 'badAcl', ver: current }))
    }
    if (acl.ver <= current) return this.send(ws, JSON.stringify({ t: 'error', code: 'staleVersion', ver: current }))
    this.sql.exec('INSERT INTO acl (id, ver, body) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET ver = excluded.ver, body = excluded.body', acl.ver, msg.d)
    const now = Date.now()
    for (const device of this.devices()) {
      if (device.tag.pair) {
        if (!acl.offers.some((o) => o.id === device.tag.offer && o.exp > now)) this.dropDevice(device.ws, device.tag, 4410, 'pairingExpired')
      } else if (!acl.devices.some((x) => x.dk === device.tag.dk)) {
        this.dropDevice(device.ws, device.tag, 4003, 'revoked')
      }
    }
    this.send(ws, JSON.stringify({ t: 'acl.ok', ver: acl.ver }))
  }

  private onReady(ws: WebSocket, tag: HostTag): void {
    if (tag.ready) return
    if (!this.readAcl()) return this.send(ws, JSON.stringify({ t: 'error', code: 'badAcl', ver: 0 }))
    tag.ready = true
    ws.serializeAttachment(tag)
    this.setLastSeen(Date.now())
    const presence = this.presence()
    for (const device of this.devices()) {
      this.send(device.ws, presence)
      this.send(ws, JSON.stringify({ t: 'open', link: device.tag.link, dk: device.tag.dk, pair: device.tag.pair }))
    }
    this.deliver(ws)
  }

  private dropHost(ws: WebSocket, tag: HostTag, code: number, reason: string): void {
    if (tag.left) return
    const wasReady = tag.ready
    tag.ready = false
    tag.left = true
    try {
      ws.serializeAttachment(tag)
    } catch {
      // Closed already.
    }
    this.close(ws, code, reason)
    if (wasReady) {
      this.setLastSeen(Date.now())
      this.sql.exec("UPDATE mailbox SET state = 'queued' WHERE state = 'delivering'")
      const presence = this.presence()
      for (const device of this.devices()) this.send(device.ws, presence)
    }
  }

  // MARK: device messages

  private onDevice(ws: WebSocket, tag: DeviceTag, raw: string): void {
    const now = Date.now()
    if (tag.pair && now >= tag.until) return this.dropDevice(ws, tag, 4410, 'pairingExpired')
    if (!this.charge(ws, raw.length, now)) return this.dropDevice(ws, tag, 4008, 'rateLimited')
    if (tag.pair) {
      tag.msgs += 1
      ws.serializeAttachment(tag)
      if (tag.msgs > PAIRING_MAX_MESSAGES) return this.dropDevice(ws, tag, 4008, 'rateLimited')
    }
    const msg = readMessage(raw)
    if (!msg) return this.dropDevice(ws, tag, 4002, 'protocolError')
    if (msg.t === 'ping') return this.send(ws, PONG)
    if (msg.t === 'hello' || msg.t === 'f') {
      const host = this.host()
      if (host?.tag.ready) this.send(host.ws, JSON.stringify({ t: 'data', link: tag.link, m: msg }))
      else this.send(ws, this.presence())
      return
    }
    if (msg.t === 'mbox.put' || msg.t === 'mbox.cancel' || msg.t === 'mbox.list') {
      if (tag.pair) return this.send(ws, JSON.stringify({ t: 'mbox.err', nonce: msg.nonce ?? null, code: 'pairing' }))
      if (msg.t === 'mbox.put') return this.send(ws, this.put(tag.dk, msg, now))
      if (msg.t === 'mbox.cancel') return this.send(ws, this.cancel(tag.dk, msg))
      return this.send(ws, JSON.stringify({ t: 'mbox.items', items: this.list(tag.dk) }))
    }
    this.dropDevice(ws, tag, 4002, 'protocolError')
  }

  private charge(ws: WebSocket, bytes: number, now: number): boolean {
    let rate = this.rate.get(ws)
    if (!rate || now - rate.start >= RATE_WINDOW_MS) this.rate.set(ws, (rate = { start: now, msgs: 0, bytes: 0 }))
    rate.msgs += 1
    rate.bytes += bytes
    return rate.msgs <= RATE_MAX_MESSAGES && rate.bytes <= RATE_MAX_BYTES
  }

  private dropDevice(ws: WebSocket, tag: DeviceTag, code: number, reason: string): void {
    if (tag.left) return
    tag.left = true
    try {
      ws.serializeAttachment(tag)
    } catch {
      // Closed already.
    }
    const host = this.host()
    if (host?.tag.ready) this.send(host.ws, JSON.stringify({ t: 'close', link: tag.link }))
    this.close(ws, code, reason)
  }

  // MARK: mailbox (§7.7)

  private put(dk: string, msg: Msg, now: number): string {
    const nonce = msg.nonce
    const err = (code: string) => JSON.stringify({ t: 'mbox.err', nonce: typeof nonce === 'string' ? nonce : null, code })
    if (typeof nonce !== 'string' || !nonce || nonce.length > 128) return err('invalid')
    const existing = this.sql.exec('SELECT state FROM mailbox WHERE dk = ? AND nonce = ?', dk, nonce).toArray()[0] as { state: string } | undefined
    if (existing) return JSON.stringify({ t: 'mbox.ok', nonce, state: existing.state })
    if (this.hostReady()) return err('hostOnline')
    if (typeof msg.d === 'string' && msg.d.length > Math.ceil((MBOX_MAX_BLOB * 4) / 3) + 8) return err('tooLarge')
    const blob = fromB64url(msg.d)
    if (!blob || blob.length < MBOX_MIN_BLOB) return err('invalid')
    if (blob.length > MBOX_MAX_BLOB) return err('tooLarge')
    const exp = msg.exp === undefined ? now + MBOX_TTL_MS : msg.exp
    if (typeof exp !== 'number' || !Number.isSafeInteger(exp) || exp <= now || exp > now + MBOX_TTL_MS) return err('invalid')
    const counts = this.sql
      .exec('SELECT COUNT(*) AS all_n, COALESCE(SUM(LENGTH(blob)), 0) AS bytes, SUM(CASE WHEN dk = ? THEN 1 ELSE 0 END) AS mine FROM mailbox', dk)
      .toArray()[0] as { all_n: number; bytes: number; mine: number | null }
    if ((counts.mine ?? 0) >= MBOX_PER_DEVICE || counts.all_n >= MBOX_PER_COMPUTER || counts.bytes + blob.length > MBOX_MAX_BYTES) return err('full')
    this.sql.exec("INSERT INTO mailbox (dk, nonce, blob, exp, state) VALUES (?, ?, ?, ?, 'queued')", dk, nonce, blob, exp)
    void this.schedule()
    return JSON.stringify({ t: 'mbox.ok', nonce, state: 'queued' })
  }

  private cancel(dk: string, msg: Msg): string {
    const nonce = typeof msg.nonce === 'string' ? msg.nonce : ''
    const queued = this.sql.exec("SELECT seq FROM mailbox WHERE dk = ? AND nonce = ? AND state = 'queued'", dk, nonce).toArray()
    if (queued.length) {
      this.sql.exec("DELETE FROM mailbox WHERE dk = ? AND nonce = ? AND state = 'queued'", dk, nonce)
      return JSON.stringify({ t: 'mbox.cancelled', nonce })
    }
    const row = this.sql.exec('SELECT state FROM mailbox WHERE dk = ? AND nonce = ?', dk, nonce).toArray()[0] as { state: string } | undefined
    return JSON.stringify({ t: 'mbox.gone', nonce, state: row?.state === 'delivering' ? 'delivering' : 'unknown' })
  }

  private list(dk: string): { nonce: string; exp: number; state: string }[] {
    return this.sql.exec('SELECT nonce, exp, state FROM mailbox WHERE dk = ? ORDER BY seq', dk).toArray() as never
  }

  /** The next queued item to the host; one in flight at a time. */
  private deliver(hostWs: WebSocket): void {
    if (this.sql.exec("SELECT 1 FROM mailbox WHERE state = 'delivering'").toArray().length) return
    const row = this.sql
      .exec("SELECT seq, dk, nonce, blob, exp FROM mailbox WHERE state = 'queued' AND exp > ? ORDER BY seq LIMIT 1", Date.now())
      .toArray()[0] as { seq: number; dk: string; nonce: string; blob: ArrayBuffer; exp: number } | undefined
    if (!row) return
    this.sql.exec("UPDATE mailbox SET state = 'delivering' WHERE seq = ?", row.seq)
    this.send(hostWs, JSON.stringify({ t: 'mbox.item', seq: row.seq, from: row.dk, nonce: row.nonce, d: b64url(new Uint8Array(row.blob)), exp: row.exp }))
  }

  private onAck(hostWs: WebSocket, msg: Msg): void {
    const seq = typeof msg.seq === 'number' ? msg.seq : Number(msg.seq)
    if (!Number.isSafeInteger(seq)) return
    const row = this.sql.exec("SELECT dk, nonce FROM mailbox WHERE seq = ? AND state = 'delivering'", seq).toArray()[0] as
      | { dk: string; nonce: string }
      | undefined
    if (row) {
      this.sql.exec('DELETE FROM mailbox WHERE seq = ?', seq)
      const note =
        msg.ok === true
          ? { t: 'mbox.delivered', nonce: row.nonce }
          : { t: 'mbox.failed', nonce: row.nonce, code: FAIL_CODES.has(msg.code as string) ? msg.code : 'invalid' }
      for (const device of this.devices()) if (device.tag.dk === row.dk && !device.tag.pair) this.send(device.ws, JSON.stringify(note))
    }
    this.deliver(hostWs)
  }

  // MARK: sweep

  private async schedule(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + SWEEP_MS)
  }

  /** Closes silent and expired sockets and drops expired mail; runs while anything is left. */
  async alarm(): Promise<void> {
    const now = Date.now()
    const heard = (ws: WebSocket) => Math.max(this.heard.get(ws) ?? now, this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0)
    const host = this.host()
    if (host && now - heard(host.ws) > SILENT_TIMEOUT_MS) this.dropHost(host.ws, host.tag, 1011, 'timeout')
    for (const device of this.devices()) {
      if (device.tag.pair && now >= device.tag.until) this.dropDevice(device.ws, device.tag, 4410, 'pairingExpired')
      else if (now - heard(device.ws) > SILENT_TIMEOUT_MS) this.dropDevice(device.ws, device.tag, 1011, 'timeout')
    }
    const expired = this.sql.exec("SELECT dk, nonce FROM mailbox WHERE exp <= ? AND state = 'queued'", now).toArray() as { dk: string; nonce: string }[]
    this.sql.exec("DELETE FROM mailbox WHERE exp <= ? AND state = 'queued'", now)
    for (const row of expired)
      for (const device of this.devices()) if (device.tag.dk === row.dk && !device.tag.pair) this.send(device.ws, JSON.stringify({ t: 'mbox.expired', nonce: row.nonce }))
    const left = this.sockets().length > 0 || this.sql.exec('SELECT 1 FROM mailbox LIMIT 1').toArray().length > 0
    if (left) await this.ctx.storage.setAlarm(now + SWEEP_MS)
  }
}
