// workspace-scoped (POD-6959)
/**
 * MACHINE PAIRING CODES, AS ROWS (POD-7998; design POD-7997 sections 2.2 to 2.4).
 *
 * A code a member minted for a new machine's join command. The row holds the HMAC-SHA256 of the
 * code under the workspace's sealed fingerprint key (never the code), its grant and expiry,
 * so a database reader cannot guess the short code offline and any server process over this
 * database accepts the code, exactly once, and it outlives a restart.
 *
 * - **Single use** is one statement: the redeem deletes the row and returns it. Of two redeems
 *   at once exactly one gets the row (Postgres: the second waits for the first's row lock, then
 *   finds nothing; SQLite: one writer at a time). The loser gets no row, the same answer as an
 *   unknown or expired code.
 * - **Expiry is checked on read** with the caller's clock: an expired row is never honoured,
 *   whether or not the background worker has deleted it yet. The worker deletes expired rows in
 *   bounded batches (`machines.pairing-code-expiry`), scheduled by the insert's transaction.
 * - Unkeyed hashes from an older build are never accepted; they expire normally. Mint a new
 *   code after upgrading rather than retaining an offline-guessable redemption path.
 *
 * Server-only: not a record source, never synced, no change-log row.
 */

import { createHmac } from 'node:crypto'
import type { WorkspaceId } from '@podium/model'
import { asc, eq, gt, lte, sql } from 'drizzle-orm'
import { scheduleJob } from '../modules/jobs/schedule'
import { MACHINE_PAIRING_CODE_EXPIRY } from '../modules/machines/pairing-code-expiry-refs'
import type { StoreDatabase } from '../store'
import {
  inListOf,
  inListSize,
  inListValues,
  inWorkspace,
  param,
  prepared,
  preparedFamily,
  type TransactionRunner,
  WORKSPACE,
  type WorkspaceQueries,
} from './executor/sync-drizzle'
import type { ServerSecretsRepository } from './server-secrets'

/** The stored form: HMAC-SHA256 hex under the workspace's private fingerprint key. */
export function pairingCodeHash(code: string, key: Uint8Array): string {
  return createHmac('sha256', key).update(code).digest('hex')
}

/** The most rows one expiry batch deletes. */
export const PAIRING_CODE_EXPIRY_BATCH = 100

const insertCode = prepared((db, t) =>
  db
    .insert(t.machinePairingCodes)
    .values({
      workspaceId: WORKSPACE,
      codeHash: sql.placeholder('codeHash'),
      grantJson: sql.placeholder('grantJson'),
      createdAt: sql.placeholder('createdAt'),
      expiresAt: sql.placeholder('expiresAt'),
    })
    // A primary key conflict is a code collision: no row comes back, and the caller mints another.
    .onConflictDoNothing({
      target: [t.machinePairingCodes.workspaceId, t.machinePairingCodes.codeHash],
    })
    .returning({ codeHash: t.machinePairingCodes.codeHash })
    .prepare(),
)

const peekCode = prepared((db, t) =>
  db
    .select({ grantJson: t.machinePairingCodes.grantJson })
    .from(t.machinePairingCodes)
    .where(
      inWorkspace(
        t.machinePairingCodes,
        eq(t.machinePairingCodes.codeHash, param(t.machinePairingCodes.codeHash, 'codeHash')),
        gt(t.machinePairingCodes.expiresAt, param(t.machinePairingCodes.expiresAt, 'now')),
      ),
    )
    .prepare(),
)

// Burns the code whatever follows; the caller honours it only when it has not expired.
const redeemCode = prepared((db, t) =>
  db
    .delete(t.machinePairingCodes)
    .where(
      inWorkspace(
        t.machinePairingCodes,
        eq(t.machinePairingCodes.codeHash, param(t.machinePairingCodes.codeHash, 'codeHash')),
      ),
    )
    .returning({
      grantJson: t.machinePairingCodes.grantJson,
      expiresAt: t.machinePairingCodes.expiresAt,
    })
    .prepare(),
)

const expiredKeys = prepared((db, t) =>
  db
    .select({ codeHash: t.machinePairingCodes.codeHash })
    .from(t.machinePairingCodes)
    .where(
      inWorkspace(
        t.machinePairingCodes,
        lte(t.machinePairingCodes.expiresAt, param(t.machinePairingCodes.expiresAt, 'now')),
      ),
    )
    .orderBy(asc(t.machinePairingCodes.expiresAt))
    .limit(sql.placeholder('limit'))
    .prepare(),
)

// Select bounded keys, then delete those exact keys under the same workspace write lock
// using a padded point-key list with a known, small cardinality.
const deleteKeys = preparedFamily((db, t, size: number) =>
  db
    .delete(t.machinePairingCodes)
    .where(inWorkspace(t.machinePairingCodes, inListOf(t.machinePairingCodes.codeHash, size)))
    .prepare(),
)

const earliestExpiry = prepared((db, t) =>
  db
    .select({ at: t.machinePairingCodes.expiresAt })
    .from(t.machinePairingCodes)
    .where(inWorkspace(t.machinePairingCodes))
    .orderBy(asc(t.machinePairingCodes.expiresAt))
    .limit(1)
    .prepare(),
)

/** Every saved code: ten minutes of mints, five a minute and member at most. */
const savedCodes = prepared((db, t) =>
  db
    .select({
      codeHash: t.machinePairingCodes.codeHash,
      grantJson: t.machinePairingCodes.grantJson,
    })
    .from(t.machinePairingCodes)
    .where(inWorkspace(t.machinePairingCodes))
    .orderBy(asc(t.machinePairingCodes.expiresAt))
    .prepare(),
)

/** A redeemed row: the grant as saved and when it stopped being valid. */
export interface RedeemedPairingCode {
  readonly grantJson: string
  readonly expiresAt: number
}

export class MachinePairingCodesRepository {
  private readonly createOrJoinTransaction: TransactionRunner

  constructor(
    private readonly queries: WorkspaceQueries,
    private readonly secrets: Pick<ServerSecretsRepository, 'fingerprintKey'>,
    /** Full stores schedule the expiry job; isolated repository slices omit the install queue. */
    private readonly jobScope?: {
      readonly database: StoreDatabase
      readonly workspaceId: WorkspaceId
    },
  ) {
    this.createOrJoinTransaction = queries.createOrJoinTransaction
  }

  private get db() {
    return this.queries.db
  }

  /** Prepare bounded mint candidates before a caller opens its enrollment transaction. */
  async prepareCodes(codes: readonly string[]): Promise<{ code: string; codeHash: string }[]> {
    const key = await this.secrets.fingerprintKey()
    return codes.map((code) => ({ code, codeHash: pairingCodeHash(code, key) }))
  }

  /**
   * Save a minted code and schedule its expiry in one transaction. `false` when the code's hash
   * is already saved in this workspace (a collision): nothing was written.
   */
  async issue(
    code: string,
    grantJson: string,
    createdAt: number,
    expiresAt: number,
  ): Promise<boolean> {
    // Resolve the sealed key before opening the writer: a first use may have to seal it.
    const codeHash = pairingCodeHash(code, await this.secrets.fingerprintKey())
    return await this.issueHashed(codeHash, grantJson, createdAt, expiresAt)
  }

  /** Insert a prepared HMAC and its expiry job in the caller's transaction; no vault access. */
  async issueHashed(
    codeHash: string,
    grantJson: string,
    createdAt: number,
    expiresAt: number,
  ): Promise<boolean> {
    return await this.createOrJoinTransaction(async () => {
      const inserted = await insertCode(this.db).all({
        codeHash,
        grantJson,
        createdAt,
        expiresAt,
      })
      if (inserted.length === 0) return false
      if (this.jobScope) {
        await scheduleJob(this.jobScope.database, MACHINE_PAIRING_CODE_EXPIRY, {
          workspaceId: this.jobScope.workspaceId,
          payload: undefined,
          due: { at: expiresAt },
        })
      }
      return true
    })
  }

  /** The saved grant of a live code, without using it. Reads the key and then the code. */
  async peek(code: string, now: number): Promise<string | undefined> {
    const key = await this.secrets.fingerprintKey({ create: false })
    if (!key) return undefined
    const codeHash = pairingCodeHash(code, key)
    return (await peekCode(this.db).get({ codeHash, now }))?.grantJson
  }

  /**
   * Read the key, then delete the code and return what it held in one statement. The caller
   * honours the grant only when `expiresAt > now`; `undefined` is an unknown code or one another
   * redeem already took.
   */
  async redeem(code: string): Promise<RedeemedPairingCode | undefined> {
    const key = await this.secrets.fingerprintKey({ create: false })
    if (!key) return undefined
    const codeHash = pairingCodeHash(code, key)
    const [row] = await redeemCode(this.db).all({ codeHash })
    return row
  }

  /**
   * Delete up to `limit` codes that expired at or before `now`, oldest first. The caller commits
   * this bounded batch with its job's finish. Returns how many it deleted.
   */
  async removeExpired(now: number, limit: number): Promise<number> {
    if (!Number.isInteger(limit) || limit <= 0 || limit > PAIRING_CODE_EXPIRY_BATCH)
      throw new RangeError(`limit must be an integer from 1 to ${PAIRING_CODE_EXPIRY_BATCH}`)
    return await this.createOrJoinTransaction(async () => {
      const keys = await expiredKeys(this.db).all({ now, limit })
      if (keys.length === 0) return 0
      const size = inListSize(keys.length)
      const values = inListValues(
        keys.map((key) => key.codeHash),
        size,
      )
      return Number((await deleteKeys(this.db, size).run(values)).changes)
    })
  }

  /**
   * Delete the unused codes that enroll the cloud machine `machineId`, so that only the newest one
   * works. The enroll route calls it in the transaction that saves the new code.
   */
  async removeEnrollmentCodes(machineId: string): Promise<number> {
    return await this.createOrJoinTransaction(async () => {
      const keys = (await savedCodes(this.db).all())
        .filter(
          ({ grantJson }) =>
            (JSON.parse(grantJson) as { enrollMachineId?: unknown }).enrollMachineId === machineId,
        )
        .map(({ codeHash }) => codeHash)
      let removed = 0
      for (let at = 0; at < keys.length; at += PAIRING_CODE_EXPIRY_BATCH) {
        const chunk = keys.slice(at, at + PAIRING_CODE_EXPIRY_BATCH)
        const size = inListSize(chunk.length)
        removed += Number((await deleteKeys(this.db, size).run(inListValues(chunk, size))).changes)
      }
      return removed
    })
  }

  /** The earliest expiry of any code still saved, expired or not. */
  async earliestExpiry(): Promise<number | undefined> {
    return (await earliestExpiry(this.db).get())?.at
  }
}
