/** Codync-Sig (spec §5), as Codync's private relay checks it. The authority is this relay's public host. */

import { b64url, fromB64url, sha256, utf8, verifyEd25519 } from './codec.ts'

export const SIG_WINDOW_MS = 300_000
export const NONCE_TTL_MS = 600_000

export interface SignedRequest {
  kid: string
  ts: number
  nonce: string
}

export async function sigCanonical(
  method: string,
  authority: string,
  pathAndQuery: string,
  ts: number,
  nonce: string,
  body: Uint8Array,
): Promise<string> {
  return ['codync-sig-v1', method.toUpperCase(), authority.toLowerCase(), pathAndQuery, String(ts), nonce, b64url(await sha256(body))].join('\n')
}

/** The header's signature and time window. Replay of `(kid, nonce)` is the room's job. */
export async function verifyCodyncSig(
  header: string | null,
  method: string,
  authority: string,
  pathAndQuery: string,
  body: Uint8Array,
  now: number,
): Promise<SignedRequest | null> {
  if (!header) return null
  const fields = new Map<string, string>()
  for (const part of header.split(',')) {
    const i = part.indexOf('=')
    if (i <= 0) return null
    fields.set(part.slice(0, i).trim(), part.slice(i + 1).trim())
  }
  const kid = fields.get('kid')
  const pub = fromB64url(kid, 32)
  const sig = fromB64url(fields.get('sig'), 64)
  const nonce = fields.get('nonce') ?? ''
  const tsText = fields.get('ts') ?? ''
  if (fields.get('v') !== '1' || !pub || !sig || !kid || !fromB64url(nonce, 16) || !/^\d{1,16}$/.test(tsText)) return null
  const ts = Number(tsText)
  if (Math.abs(now - ts) > SIG_WINDOW_MS) return null
  const canonical = await sigCanonical(method, authority, pathAndQuery, ts, nonce, body)
  if (!(await verifyEd25519(pub, sig, utf8(canonical)))) return null
  return { kid, ts, nonce }
}
