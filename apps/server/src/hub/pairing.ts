import { randomBytes } from 'node:crypto'
import type { CountedLimits } from '@podium/identity'
import type { WorkspaceId } from '@podium/model'
import { TRPCError } from '@trpc/server'
import type { PairingGrant, PreparedPairingMint } from '../modules/machines/service'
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
 * workspace's `machine_pairing_codes` holds an HMAC-SHA256 under its fingerprint key with the
 * code's grant and expiry,
 * so a code minted by one server process is redeemed, once, by any other, and survives a
 * restart. The mint and code-check budgets also count in the database (POD-7831, POD-8731).
 */
export const PAIR_CODE_TTL_MS = 10 * 60_000
export const PAIR_MINTS_PER_MINUTE = 5
/** Shared by pre-admission checks, peeks and redeems, including unknown codes. */
export const PAIR_REDEMPTIONS_PER_MINUTE = 120

/** What the manager needs of a workspace store. */
export interface PairingCodeStore {
  readonly machinePairingCodes: MachinePairingCodesRepository
  readonly workspaceId: WorkspaceId
  readonly database: { readonly countedLimits: Pick<CountedLimits, 'count'> }
}

/** Count before looking up a code, across every process and caller of this workspace. */
export async function countPairingAttempt(
  store: Pick<PairingCodeStore, 'workspaceId' | 'database'>,
  nowMs: number,
): Promise<boolean> {
  const [budget] = await store.database.countedLimits.count(
    [
      {
        scope: 'pairing.redeem',
        key: JSON.stringify([store.workspaceId]),
        max: PAIR_REDEMPTIONS_PER_MINUTE,
        windowMs: 60_000,
        lockMs: 0,
      },
    ],
    nowMs,
  )
  if (!budget) throw new Error('pairing attempt budget returned no row')
  return budget.count <= PAIR_REDEMPTIONS_PER_MINUTE
}

export class PairingManager {
  private readonly store: PairingCodeStore
  private readonly randomCode: () => string
  private readonly ttlMs: number
  private readonly installationId?: string | (() => Promise<string | undefined>)
  private readonly now: () => number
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
    return await this.mintPrepared(await this.prepareMint(), grant, nowMs)
  }
  /** Resolve the workspace key and two collision candidates before opening a caller's writer. */
  async prepareMint(): Promise<PreparedPairingMint> {
    return {
      workspaceId: this.store.workspaceId,
      candidates: await this.store.machinePairingCodes.prepareCodes([
        this.randomCode(),
        this.randomCode(),
      ]),
    }
  }
  /** Only database work: the grant decision, code and expiry can join one enrollment unit. */
  async mintPrepared(
    prepared: PreparedPairingMint,
    grant: PairingGrant = {},
    nowMs = this.now(),
  ): Promise<string> {
    if (prepared.workspaceId !== this.store.workspaceId)
      throw new Error('pairing mint belongs to another workspace')
    const [budget] = await this.store.database.countedLimits.count(
      [
        {
          scope: 'pairing.mint',
          key: JSON.stringify([this.store.workspaceId, grant.ownerUserId ?? '']),
          max: PAIR_MINTS_PER_MINUTE,
          windowMs: 60_000,
          lockMs: 0,
        },
      ],
      nowMs,
    )
    if (!budget) throw new Error('pairing mint budget returned no row')
    if (budget.count > PAIR_MINTS_PER_MINUTE) {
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
    for (const { code, codeHash } of prepared.candidates.slice(0, 2)) {
      if (
        await this.store.machinePairingCodes.issueHashed(
          codeHash,
          grantJson,
          nowMs,
          nowMs + this.ttlMs,
        )
      )
        return code
    }
    throw new Error('pairing code collision')
  }
  /** The grant of a live code, without using it. */
  async peek(code: string, nowMs = this.now()): Promise<PairingGrant | undefined> {
    if (!(await countPairingAttempt(this.store, nowMs))) return undefined
    const grantJson = await this.store.machinePairingCodes.peek(code, nowMs)
    return grantJson === undefined ? undefined : (JSON.parse(grantJson) as PairingGrant)
  }
  /**
   * Use a code: it is deleted whatever follows ("single-use regardless of outcome"), and its
   * grant is answered only when it has not expired. Of two redeems at once, in any processes,
   * exactly one gets the grant.
   */
  async redeem(code: string, nowMs = this.now()): Promise<PairingGrant | undefined> {
    if (!(await countPairingAttempt(this.store, nowMs))) return undefined
    const row = await this.store.machinePairingCodes.redeem(code)
    if (row === undefined || nowMs >= row.expiresAt) return undefined
    return JSON.parse(row.grantJson) as PairingGrant
  }
}
