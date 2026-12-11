import { randomBytes } from 'node:crypto'
import { TRPCError } from '@trpc/server'
import type { PairingGrant } from '../modules/machines/service'
import type { MachinePairingCodesRepository } from '../store/machine-pairing-codes'

export type { PairingGrant } from '../modules/machines/service'

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // no I/O/0/1
function defaultCode(): string {
  const bytes = randomBytes(8)
  let out = ''
  for (let i = 0; i < 8; i++) {
    out += ALPHABET[(bytes[i] as number) % ALPHABET.length]
    if (i === 3) out += '-'
  }
  return out
}

/**
 * Short-lived, single-use machine pairing codes, saved as database rows (POD-7998): the
 * workspace's `machine_pairing_codes` holds the SHA-256 of each code with its grant and expiry,
 * so a code minted by one server process is redeemed, once, by any other, and survives a
 * restart. No code lives in this process's memory. The two rate limits below still count per
 * process (POD-7831).
 */
export const PAIR_CODE_TTL_MS = 10 * 60_000
export const PAIR_MINTS_PER_MINUTE = 5
export const PAIR_REDEMPTIONS_PER_MINUTE = 120

/** What the manager needs of a workspace store. */
export interface PairingCodeStore {
  readonly machinePairingCodes: MachinePairingCodesRepository
}

export class PairingManager {
  private readonly store: PairingCodeStore
  private readonly randomCode: () => string
  private readonly ttlMs: number
  private readonly installationId?: string | (() => Promise<string | undefined>)
  private readonly now: () => number
  private readonly minted = new Map<string, { start: number; count: number }>()
  private attempts = { start: 0, count: 0 }
  private admit(bucket: { start: number; count: number }, limit: number, now: number): boolean {
    if (now < bucket.start || now - bucket.start >= 60_000) {
      bucket.start = now
      bucket.count = 0
    }
    return ++bucket.count <= limit
  }
  constructor(opts: {
    store: PairingCodeStore
    randomCode?: () => string
    ttlMs?: number
    /** The installation a code names; read at each mint when given as a function. */
    installationId?: string | (() => Promise<string | undefined>)
    now?: () => number
  }) {
    this.store = opts.store
    this.randomCode = opts.randomCode ?? defaultCode
    this.ttlMs = opts.ttlMs ?? PAIR_CODE_TTL_MS
    this.installationId = opts.installationId
    this.now = opts.now ?? Date.now
  }
  /** Save a new code with its grant and schedule its expiry, in one transaction. */
  async mint(grant: PairingGrant = {}, nowMs = this.now()): Promise<string> {
    for (const [owner, bucket] of this.minted)
      if (nowMs - bucket.start >= 60_000) this.minted.delete(owner)
    const owner = grant.ownerUserId ?? ''
    const bucket = this.minted.get(owner) ?? { start: nowMs, count: 0 }
    this.minted.set(owner, bucket)
    if (!this.admit(bucket, PAIR_MINTS_PER_MINUTE, nowMs)) {
      throw new TRPCError({
        code: 'TOO_MANY_REQUESTS',
        message: 'pairing code rate limit exceeded',
      })
    }
    const installationId =
      typeof this.installationId === 'function' ? await this.installationId() : this.installationId
    const grantJson = JSON.stringify({
      ...grant,
      ...(installationId === undefined ? {} : { installationId }),
    })
    // A collision with a saved code (40 bits, ten minutes) gets one more code.
    for (let attempt = 0; attempt < 2; attempt++) {
      const code = this.randomCode()
      if (await this.store.machinePairingCodes.issue(code, grantJson, nowMs, nowMs + this.ttlMs))
        return code
    }
    throw new Error('pairing code collision')
  }
  /** The grant of a live code, without using it. */
  async peek(code: string, nowMs = this.now()): Promise<PairingGrant | undefined> {
    const grantJson = await this.store.machinePairingCodes.peek(code, nowMs)
    return grantJson === undefined ? undefined : (JSON.parse(grantJson) as PairingGrant)
  }
  /**
   * Use a code: it is deleted whatever follows ("single-use regardless of outcome"), and its
   * grant is answered only when it has not expired. Of two redeems at once, in any processes,
   * exactly one gets the grant.
   */
  async redeem(code: string, nowMs = this.now()): Promise<PairingGrant | undefined> {
    // Installation-wide bound cannot be reset by opening a new connection or inventing a machine id.
    if (!this.admit(this.attempts, PAIR_REDEMPTIONS_PER_MINUTE, nowMs)) return undefined
    const row = await this.store.machinePairingCodes.redeem(code)
    if (row === undefined || nowMs >= row.expiresAt) return undefined
    return JSON.parse(row.grantJson) as PairingGrant
  }
}
