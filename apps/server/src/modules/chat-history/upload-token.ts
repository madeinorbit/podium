/**
 * THE MACHINE UPLOAD TOKEN (POD-9060): what a daemon sends the upload route as its bearer.
 *
 *     mu1.<base64url of {"w":workspace,"m":machine,"e":expiry ms}>.<base64url HMAC-SHA256>
 *
 * The HMAC is over `podium.machine-upload-token.v1`, a zero byte and the payload part, under the
 * workspace's `machineUploads.tokenKey` secret (`workspace_secrets`). The machine role mints one
 * when the daemon asks over its link; the api role checks it on every request and keeps nothing:
 * the token names its workspace and machine, and expires {@link MACHINE_UPLOAD_TOKEN_TTL_MS}
 * after it was minted at the latest. The route also checks, on every request, that the machine
 * is not revoked: a token outlives no revocation.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { MachineId } from '@podium/model'
import { MACHINE_UPLOAD_TOKEN_TTL_MS } from '@podium/protocol/daemon'

const DOMAIN = 'podium.machine-upload-token.v1'
const PREFIX = 'mu1'

export interface MachineUploadClaims {
  readonly workspaceId: string
  readonly machineId: MachineId
  /** Epoch ms after which the token is refused. */
  readonly expiresAt: number
}

function sign(key: Buffer, payload: string): string {
  return createHmac('sha256', key).update(`${DOMAIN}\0${payload}`, 'utf8').digest('base64url')
}

/** A token for `machineId` of `workspaceId`, good until `now + ttl` (at most 15 minutes). */
export function mintMachineUploadToken(
  key: Buffer,
  claims: { workspaceId: string; machineId: MachineId },
  now: number,
  ttlMs: number = MACHINE_UPLOAD_TOKEN_TTL_MS,
): { token: string; expiresAt: number } {
  const expiresAt = now + Math.min(ttlMs, MACHINE_UPLOAD_TOKEN_TTL_MS)
  const payload = Buffer.from(
    JSON.stringify({ w: claims.workspaceId, m: claims.machineId, e: expiresAt }),
    'utf8',
  ).toString('base64url')
  return { token: `${PREFIX}.${payload}.${sign(key, payload)}`, expiresAt }
}

/** What a token says without checking it: its workspace, to find the key to check it with. */
export function machineUploadTokenWorkspace(token: string): string | undefined {
  return claimsOf(token)?.workspaceId
}

function claimsOf(
  token: string,
): (MachineUploadClaims & { payload: string; sig: string }) | undefined {
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== PREFIX) return undefined
  const [, payload = '', sig = ''] = parts
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      w?: unknown
      m?: unknown
      e?: unknown
    }
    if (typeof claims.w !== 'string' || typeof claims.m !== 'string') return undefined
    if (typeof claims.e !== 'number' || !Number.isSafeInteger(claims.e)) return undefined
    return {
      workspaceId: claims.w,
      machineId: claims.m as MachineId,
      expiresAt: claims.e,
      payload,
      sig,
    }
  } catch {
    return undefined
  }
}

/** Why a token is refused. */
export type MachineUploadTokenRefusal =
  | 'malformed'
  | 'bad-signature'
  | 'expired'
  | 'other-workspace'

/**
 * Check a token for `workspaceId` with that workspace's key at `now`: its claims, or why it is
 * refused. A token whose expiry lies further ahead than a mint could set is refused as well.
 */
export function verifyMachineUploadToken(
  key: Buffer,
  token: string,
  workspaceId: string,
  now: number,
): { ok: true; claims: MachineUploadClaims } | { ok: false; reason: MachineUploadTokenRefusal } {
  const claims = claimsOf(token)
  if (!claims) return { ok: false, reason: 'malformed' }
  const expected = Buffer.from(sign(key, claims.payload), 'utf8')
  const given = Buffer.from(claims.sig, 'utf8')
  if (expected.length !== given.length || !timingSafeEqual(expected, given))
    return { ok: false, reason: 'bad-signature' }
  if (claims.workspaceId !== workspaceId) return { ok: false, reason: 'other-workspace' }
  if (claims.expiresAt <= now || claims.expiresAt - now > MACHINE_UPLOAD_TOKEN_TTL_MS)
    return { ok: false, reason: 'expired' }
  return {
    ok: true,
    claims: {
      workspaceId: claims.workspaceId,
      machineId: claims.machineId,
      expiresAt: claims.expiresAt,
    },
  }
}
