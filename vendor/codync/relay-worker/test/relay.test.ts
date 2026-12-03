import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { sigHeader, freshKey } from './sign.ts'
import { authorityOf, deviceSocket, hostSocket, openSocket, register, registerAs, signedAcl, startRelay, TOKEN, vectors, type Relay } from './harness.ts'

let relay: Relay
before(async () => {
  relay = await startRelay()
})
after(async () => {
  await relay?.stop()
})

const dk = vectors.keys.deviceSignPub
const next = async (ws: { take(): Promise<string> }) => JSON.parse(await ws.take()) as Record<string, unknown>
/** The next message that isn't a phone leaving (`close`), which can come first. */
const nextBut = async (ws: { take(): Promise<string> }, skip = 'close') => {
  for (;;) {
    const m = await next(ws)
    if (m.t !== skip) return m
  }
}

test('a computer enrolls only with the token, then refreshes without it', async () => {
  const stranger = freshKey()
  assert.equal((await registerAs(relay, stranger.seed, stranger.pub)).status, 403)
  assert.equal((await registerAs(relay, stranger.seed, stranger.pub, 'wrong')).status, 403)
  const res = await register(relay)
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { computerId: vectors.keys.computerId, owned: false })
  assert.equal((await registerAs(relay, vectors.keys.hostSignSeed, vectors.keys.hostSignPub)).status, 200)
  const path = '/v1/host/state'
  const header = await sigHeader(vectors.keys.hostSignSeed, vectors.keys.hostSignPub, 'GET', authorityOf(relay.url), path, new Uint8Array())
  const state = await fetch(`${relay.url}${path}`, { headers: { 'Codync-Sig': header } })
  assert.deepEqual(await state.json(), { owner: null, grants: [], requests: [] })
  // The same signature twice is a replay.
  assert.equal((await fetch(`${relay.url}${path}`, { headers: { 'Codync-Sig': header } })).status, 401)
  assert.equal((await fetch(`${relay.url}/v1/hooks/x/y`, { method: 'POST' })).status, 404)
  const back = await fetch(`${relay.url}/v1/oauth/callback?code=1`, { redirect: 'manual' })
  assert.equal(back.headers.get('location'), 'irgatos://oauth?code=1')
})

test('phones in the ACL reach the host; frames pass both ways; a revoked phone is closed', async () => {
  await register(relay)
  await assert.rejects(deviceSocket(relay), (e: { status?: number }) => e.status === 404 || e.status === 403)
  const host = await hostSocket(relay)
  host.send(signedAcl(1, [{ dk, grant: null }]))
  assert.deepEqual(await next(host), { t: 'acl.ok', ver: 1 })
  host.send(signedAcl(1, [{ dk, grant: null }]))
  assert.deepEqual(await next(host), { t: 'error', code: 'staleVersion', ver: 1 })
  const stranger = freshKey()
  await assert.rejects(deviceSocket(relay, '', stranger), (e: { status?: number }) => e.status === 403)
  const phone = await deviceSocket(relay)
  assert.deepEqual(await next(phone), { t: 'presence', online: false, lastSeenAt: null })
  host.send(JSON.stringify({ t: 'ready' }))
  const online = await next(phone)
  assert.equal(online.online, true)
  const open = await next(host)
  assert.equal(open.t, 'open')
  assert.equal(open.dk, dk)
  phone.send(JSON.stringify({ t: 'hello', v: 1 }))
  assert.deepEqual(await next(host), { t: 'data', link: open.link, m: { t: 'hello', v: 1 } })
  host.send(JSON.stringify({ t: 'data', link: open.link, m: { t: 'welcome', v: 1 } }))
  assert.deepEqual(await next(phone), { t: 'welcome', v: 1 })
  phone.send('{"t":"ping"}')
  assert.deepEqual(await next(phone), { t: 'pong' })
  host.send(signedAcl(2, []))
  assert.deepEqual(await nextBut(host), { t: 'acl.ok', ver: 2 })
  assert.equal(await phone.closed, 4003)
  host.close()
})

test('a pairing socket needs a live offer', async () => {
  await register(relay)
  const host = await hostSocket(relay)
  const offer = vectors.pairing.offerId
  await assert.rejects(deviceSocket(relay, offer, freshKey()), (e: { status?: number }) => e.status === 403)
  host.send(signedAcl(10, [], [{ id: offer, exp: Date.now() + 60_000 }]))
  assert.equal((await next(host)).t, 'acl.ok')
  host.send(JSON.stringify({ t: 'ready' }))
  const phone = await deviceSocket(relay, offer, freshKey())
  assert.equal((await next(phone)).online, true)
  const open = await next(host)
  assert.equal(open.pair, true)
  phone.send(JSON.stringify({ t: 'mbox.list' }))
  assert.equal((await next(phone)).code, 'pairing')
  host.send(signedAcl(11, []))
  assert.equal((await nextBut(host)).t, 'acl.ok')
  assert.equal(await phone.closed, 4410)
  host.close()
})

test('mail waits while the computer is away and is delivered when it is back', async () => {
  await register(relay)
  let host = await hostSocket(relay)
  host.send(signedAcl(20, [{ dk, grant: null }]))
  assert.equal((await next(host)).t, 'acl.ok')
  host.close()
  await new Promise((r) => setTimeout(r, 300))
  const phone = await deviceSocket(relay)
  assert.equal((await next(phone)).online, false)
  const put = { t: 'mbox.put', nonce: vectors.mailbox.clientNonce, d: vectors.mailbox.blob }
  phone.send(JSON.stringify(put))
  assert.deepEqual(await next(phone), { t: 'mbox.ok', nonce: vectors.mailbox.clientNonce, state: 'queued' })
  phone.send(JSON.stringify(put))
  assert.deepEqual(await next(phone), { t: 'mbox.ok', nonce: vectors.mailbox.clientNonce, state: 'queued' })
  host = await hostSocket(relay)
  host.send(JSON.stringify({ t: 'ready' }))
  const seen: Record<string, unknown>[] = [await next(host), await next(host)]
  const item = seen.find((m) => m.t === 'mbox.item')!
  assert.equal(item.from, dk)
  assert.equal(item.d, vectors.mailbox.blob)
  host.send(JSON.stringify({ t: 'mbox.ack', seq: item.seq, ok: true }))
  const notes: Record<string, unknown>[] = []
  for (let i = 0; i < 2; i++) notes.push(await next(phone))
  assert.ok(notes.some((n) => n.t === 'mbox.delivered' && n.nonce === vectors.mailbox.clientNonce))
  phone.send(JSON.stringify({ t: 'mbox.put', nonce: 'other', d: vectors.mailbox.blob }))
  assert.equal((await next(phone)).code, 'hostOnline')
  host.close()
})

test('a second host replaces the first', async () => {
  await register(relay)
  const first = await hostSocket(relay)
  const second = await hostSocket(relay)
  assert.equal(await first.closed, 4009)
  second.close()
})

test('old protocol versions and bad paths are refused', async () => {
  const path = '/v1/relay/host?v=2'
  const header = await sigHeader(vectors.keys.hostSignSeed, vectors.keys.hostSignPub, 'GET', authorityOf(relay.url), path, new Uint8Array())
  await assert.rejects(openSocket(`${relay.url.replace('http', 'ws')}${path}`, header), (e: { status?: number }) => e.status === 426)
  const bad = '/v1/relay/device/short?v=1'
  const h2 = await sigHeader(vectors.keys.deviceSignSeed, vectors.keys.deviceSignPub, 'GET', authorityOf(relay.url), bad, new Uint8Array())
  await assert.rejects(openSocket(`${relay.url.replace('http', 'ws')}${bad}`, h2), (e: { status?: number }) => e.status === 400)
  void TOKEN
})
