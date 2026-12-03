/** Runs the Worker under `wrangler dev` (local workerd) and signs requests as Codync's tests do. */

import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { b64url } from '../src/codec.ts'
import { sigHeader, signBytes } from './sign.ts'

export const TOKEN = 'test-relay-token-1'

export const vectors = JSON.parse(
  readFileSync(new URL('../../docs/reference/fixtures/remote-relay-vectors.json', import.meta.url), 'utf8'),
) as {
  keys: { hostSignSeed: string; hostSignPub: string; hostBoxPub: string; deviceSignSeed: string; deviceSignPub: string; computerId: string }
  mailbox: { blob: string; clientNonce: string }
  pairing: { offerId: string }
}

export interface Relay {
  url: string
  stop: () => Promise<void>
}

/** A fresh relay (its own storage) on a free port. */
export async function startRelay(): Promise<Relay> {
  const port = 20000 + Math.floor(Math.random() * 20000)
  const persist = mkdtempSync(join(tmpdir(), 'irgatos-relay-'))
  const child: ChildProcess = spawn(
    'npx',
    ['wrangler', 'dev', '--port', String(port), '--ip', '127.0.0.1', '--persist-to', persist, '--var', `RELAY_TOKEN:${TOKEN}`, '--show-interactive-dev-session=false'],
    { cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'], detached: true, env: { ...process.env, NO_PROXY: '127.0.0.1,localhost', WRANGLER_SEND_METRICS: 'false' } },
  )
  let log = ''
  child.stdout?.on('data', (d) => (log += d))
  child.stderr?.on('data', (d) => (log += d))
  const url = `http://127.0.0.1:${port}`
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${url}/health`)).ok) break
    } catch {
      // Not up yet.
    }
    if (i > 120) {
      child.kill('SIGKILL')
      throw new Error(`wrangler dev did not start:\n${log}`)
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  return {
    url,
    // wrangler starts workerd beneath it: the whole process group goes.
    stop: () =>
      new Promise((resolve) => {
        const group = (signal: NodeJS.Signals) => {
          try {
            process.kill(-(child.pid as number), signal)
          } catch {
            // Already gone.
          }
        }
        child.once('exit', () => {
          child.stdout?.destroy()
          child.stderr?.destroy()
          resolve()
        })
        group('SIGTERM')
        setTimeout(() => group('SIGKILL'), 3000).unref()
      }),
  }
}

export const authorityOf = (url: string) => new URL(url).host

export async function registerAs(relay: Relay, seed: string, pub: string, token?: string): Promise<Response> {
  const body = JSON.stringify({ boxKey: vectors.keys.hostBoxPub, name: 'Mac', platform: 'macos', device: 'laptop', version: '2.47.0' })
  const path = '/v1/host/register'
  const header = await sigHeader(seed, pub, 'POST', authorityOf(relay.url), path, new TextEncoder().encode(body))
  const headers: Record<string, string> = { 'content-type': 'application/json', 'Codync-Sig': header }
  if (token !== undefined) headers['Codync-Relay-Token'] = token
  return fetch(`${relay.url}${path}`, { method: 'POST', headers, body })
}

export const register = (relay: Relay) => registerAs(relay, vectors.keys.hostSignSeed, vectors.keys.hostSignPub, TOKEN)

type Taking = WebSocket & { take(): Promise<string>; closed: Promise<number> }

/** Messages that arrive before the test asks stay queued. Rejects with the HTTP status of a refused upgrade. */
export function openSocket(url: string, header: string): Promise<Taking> {
  const ws = new WebSocket(url, { headers: { 'Codync-Sig': header } }) as Taking
  const queued: string[] = []
  const waiters: ((text: string) => void)[] = []
  ws.on('message', (data) => {
    const text = data.toString()
    const waiter = waiters.shift()
    if (waiter) waiter(text)
    else queued.push(text)
  })
  ws.closed = new Promise((resolve) => ws.once('close', (code) => resolve(code)))
  ws.take = () =>
    new Promise((resolve, reject) => {
      const text = queued.shift()
      if (text !== undefined) return resolve(text)
      const timer = setTimeout(() => reject(new Error('no message in time')), 5000)
      waiters.push((t) => {
        clearTimeout(timer)
        resolve(t)
      })
    })
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve(ws))
    ws.once('unexpected-response', (_req, res) => reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode })))
    ws.once('error', reject)
  })
}

export async function hostSocket(relay: Relay): Promise<Taking> {
  const path = '/v1/relay/host?v=1'
  const header = await sigHeader(vectors.keys.hostSignSeed, vectors.keys.hostSignPub, 'GET', authorityOf(relay.url), path, new Uint8Array())
  return openSocket(`${relay.url.replace('http', 'ws')}${path}`, header)
}

export async function deviceSocket(relay: Relay, pair = '', key = { seed: vectors.keys.deviceSignSeed, pub: vectors.keys.deviceSignPub }): Promise<Taking> {
  const path = `/v1/relay/device/${vectors.keys.computerId}?v=1${pair ? `&pair=${pair}` : ''}`
  const header = await sigHeader(key.seed, key.pub, 'GET', authorityOf(relay.url), path, new Uint8Array())
  return openSocket(`${relay.url.replace('http', 'ws')}${path}`, header)
}

export function signedAcl(ver: number, devices: { dk: string; grant: null }[], offers: { id: string; exp: number }[] = []): string {
  const json = JSON.stringify({ v: 1, computerId: vectors.keys.computerId, ver, devices, offers })
  const bytes = new TextEncoder().encode(json)
  return JSON.stringify({ t: 'acl', d: b64url(bytes), sig: signBytes(vectors.keys.hostSignSeed, bytes) })
}
