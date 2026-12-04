import { NO_PAYLOAD } from '../jobs/kinds'

/** A credential's two deadlines: a warning two weeks ahead, then expiry itself. */
export const EXPIRY_NOTICE_MS = 14 * 24 * 60 * 60_000
export const CREDENTIAL_EXPIRY = {
  kind: 'credentials.expiry',
  lane: 'worker',
  payload: NO_PAYLOAD,
} as const

export function credentialExpiryDue(expiresAt: string | null): number | undefined {
  const at = expiresAt === null ? Number.NaN : Date.parse(expiresAt)
  return Number.isFinite(at) ? at - EXPIRY_NOTICE_MS : undefined
}
