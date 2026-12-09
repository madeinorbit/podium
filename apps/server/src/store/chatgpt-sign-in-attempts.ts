// workspace-scoped (POD-6959)
/**
 * CHATGPT SIGN-IN ATTEMPTS, AS ROWS (POD-7999; design POD-7997 sections 2.2 to 2.4 and 3).
 *
 * One "sign in with ChatGPT" attempt: whose it is, where the browser returns, and the attempt's
 * three random values, so any server process over this database completes it, exactly once, and
 * it outlives a restart.
 *
 * - **No clear-text secret.** `state` is only compared, so the row holds its SHA-256. The `nonce`
 *   and PKCE `verifier` are needed back, so the caller seals them with the vault (bound to the
 *   attempt id) before the insert, and the finish clears the sealed columns.
 * - **Single completion** is one statement: the claim moves the row from `waiting` to
 *   `completing` and returns it. Of two claims at once exactly one gets the row (Postgres: the
 *   second waits for the first's row lock, then finds its `WHERE` false; SQLite: one writer at a
 *   time). No row is the answer for "claimed by someone else, ended or expired".
 * - **Expiry is checked on read** with the caller's clock. The background worker deletes rows at
 *   their `delete_at` in bounded batches (`credentials.chatgpt-attempt-expiry`), scheduled by the
 *   insert's transaction.
 *
 * Server-only: not a record source, never synced, no change-log row.
 */

import { createHash } from 'node:crypto'
import type { MachineId, UserId, WorkspaceId } from '@podium/model'
import { asc, eq, gt, lte, sql } from 'drizzle-orm'
import { CHATGPT_ATTEMPT_EXPIRY } from '../modules/credentials/chatgpt-plan/attempt-expiry-refs'
import { scheduleJob } from '../modules/jobs/schedule'
import type { StoreDatabase } from '../store'
import {
  inListOf,
  inListSize,
  inListValues,
  inWorkspace,
  param,
  prepared,
  preparedFamily,
  type StoreTables,
  type TransactionRunner,
  WORKSPACE,
  type WorkspaceQueries,
} from './executor/sync-drizzle'

/** The stored form of an attempt's `state`: SHA-256 hex. */
export function signInStateHash(state: string): string {
  return createHash('sha256').update(state).digest('hex')
}

/** The most rows one expiry batch deletes. */
export const CHATGPT_ATTEMPT_EXPIRY_BATCH = 100
/** How long a finished attempt's outcome stays readable: the row's `delete_at` is its end plus this. */
export const CHATGPT_ATTEMPT_OUTCOME_KEPT_MS = 10 * 60_000

export type ChatgptAttemptPhase = 'waiting' | 'completing' | 'done'

/** A sealed `{ nonce, verifier }`, as the vault returns it. */
export interface SealedAttemptSecrets {
  readonly ciphertext: Buffer
  readonly nonce: Buffer
  readonly keyId: string
}

/** An attempt as saved. `sealed` is absent once the attempt is done. */
export interface ChatgptAttemptRow {
  readonly id: string
  readonly ownerUserId: UserId
  readonly label: string | null
  readonly stateHash: string
  readonly redirectUri: string
  readonly returningJson: string | null
  readonly sealed: SealedAttemptSecrets | null
  readonly phase: ChatgptAttemptPhase
  readonly claimedAt: number | null
  readonly outcomeJson: string | null
  readonly listenerMachineId: MachineId | null
  readonly listenerId: string | null
  readonly createdAt: number
  readonly expiresAt: number
  readonly deleteAt: number
}

/** Only the identity needed to route a machine's callback to its owner. */
export type ChatgptAttemptListener = Pick<
  ChatgptAttemptRow,
  'id' | 'ownerUserId' | 'listenerMachineId' | 'listenerId'
>

/** What a new attempt saves. */
export interface NewChatgptAttempt {
  readonly id: string
  readonly ownerUserId: UserId
  readonly label: string | undefined
  readonly state: string
  readonly redirectUri: string
  readonly returningJson: string | undefined
  readonly sealed: SealedAttemptSecrets
  readonly createdAt: number
  readonly expiresAt: number
  readonly deleteAt: number
}

const columns = (t: StoreTables) => ({
  id: t.chatgptSignInAttempts.id,
  ownerUserId: t.chatgptSignInAttempts.ownerUserId,
  label: t.chatgptSignInAttempts.label,
  stateHash: t.chatgptSignInAttempts.stateHash,
  redirectUri: t.chatgptSignInAttempts.redirectUri,
  returningJson: t.chatgptSignInAttempts.returningJson,
  sealedCiphertext: t.chatgptSignInAttempts.sealedCiphertext,
  sealedNonce: t.chatgptSignInAttempts.sealedNonce,
  sealedKeyId: t.chatgptSignInAttempts.sealedKeyId,
  phase: t.chatgptSignInAttempts.phase,
  claimedAt: t.chatgptSignInAttempts.claimedAt,
  outcomeJson: t.chatgptSignInAttempts.outcomeJson,
  listenerMachineId: t.chatgptSignInAttempts.listenerMachineId,
  listenerId: t.chatgptSignInAttempts.listenerId,
  createdAt: t.chatgptSignInAttempts.createdAt,
  expiresAt: t.chatgptSignInAttempts.expiresAt,
  deleteAt: t.chatgptSignInAttempts.deleteAt,
})

const insertAttempt = prepared((db, t) =>
  db
    .insert(t.chatgptSignInAttempts)
    .values({
      workspaceId: WORKSPACE,
      id: sql.placeholder('id'),
      ownerUserId: sql.placeholder('ownerUserId'),
      label: sql.placeholder('label'),
      stateHash: sql.placeholder('stateHash'),
      redirectUri: sql.placeholder('redirectUri'),
      returningJson: sql.placeholder('returningJson'),
      sealedCiphertext: sql.placeholder('sealedCiphertext'),
      sealedNonce: sql.placeholder('sealedNonce'),
      sealedKeyId: sql.placeholder('sealedKeyId'),
      phase: 'waiting',
      createdAt: sql.placeholder('createdAt'),
      expiresAt: sql.placeholder('expiresAt'),
      deleteAt: sql.placeholder('deleteAt'),
    })
    .prepare(),
)

const attemptById = prepared((db, t) =>
  db
    .select(columns(t))
    .from(t.chatgptSignInAttempts)
    .where(
      inWorkspace(
        t.chatgptSignInAttempts,
        eq(t.chatgptSignInAttempts.id, param(t.chatgptSignInAttempts.id, 'id')),
      ),
    )
    .prepare(),
)

const discardWaiting = prepared((db, t) =>
  db
    .delete(t.chatgptSignInAttempts)
    .where(
      inWorkspace(
        t.chatgptSignInAttempts,
        eq(t.chatgptSignInAttempts.id, param(t.chatgptSignInAttempts.id, 'id')),
        eq(t.chatgptSignInAttempts.phase, 'waiting'),
      ),
    )
    .prepare(),
)

const listenerByStateHash = prepared((db, t) =>
  db
    .select({
      id: t.chatgptSignInAttempts.id,
      ownerUserId: t.chatgptSignInAttempts.ownerUserId,
      listenerMachineId: t.chatgptSignInAttempts.listenerMachineId,
      listenerId: t.chatgptSignInAttempts.listenerId,
    })
    .from(t.chatgptSignInAttempts)
    .where(
      inWorkspace(
        t.chatgptSignInAttempts,
        eq(
          t.chatgptSignInAttempts.stateHash,
          param(t.chatgptSignInAttempts.stateHash, 'stateHash'),
        ),
      ),
    )
    .prepare(),
)

const saveWaitingListener = prepared((db, t) =>
  db
    .update(t.chatgptSignInAttempts)
    .set({
      listenerMachineId: sql.placeholder('machineId'),
      listenerId: sql.placeholder('listenerId'),
    })
    .where(
      inWorkspace(
        t.chatgptSignInAttempts,
        eq(t.chatgptSignInAttempts.id, param(t.chatgptSignInAttempts.id, 'id')),
        eq(t.chatgptSignInAttempts.phase, 'waiting'),
      ),
    )
    .returning({ id: t.chatgptSignInAttempts.id })
    .prepare(),
)

// The single completion: only a waiting, unexpired attempt moves to `completing`.
const claimWaiting = prepared((db, t) =>
  db
    .update(t.chatgptSignInAttempts)
    .set({ phase: 'completing', claimedAt: sql.placeholder('now') })
    .where(
      inWorkspace(
        t.chatgptSignInAttempts,
        eq(t.chatgptSignInAttempts.id, param(t.chatgptSignInAttempts.id, 'id')),
        eq(t.chatgptSignInAttempts.phase, 'waiting'),
        gt(t.chatgptSignInAttempts.expiresAt, param(t.chatgptSignInAttempts.expiresAt, 'now')),
      ),
    )
    .returning(columns(t))
    .prepare(),
)

const finishCompleting = prepared((db, t) =>
  db
    .update(t.chatgptSignInAttempts)
    .set({
      phase: 'done',
      outcomeJson: sql.placeholder('outcomeJson'),
      deleteAt: sql.placeholder('deleteAt'),
      sealedCiphertext: null,
      sealedNonce: null,
      sealedKeyId: null,
    })
    .where(
      inWorkspace(
        t.chatgptSignInAttempts,
        eq(t.chatgptSignInAttempts.id, param(t.chatgptSignInAttempts.id, 'id')),
        eq(t.chatgptSignInAttempts.phase, 'completing'),
      ),
    )
    .returning({ id: t.chatgptSignInAttempts.id })
    .prepare(),
)

const expiredKeys = prepared((db, t) =>
  db
    .select({ id: t.chatgptSignInAttempts.id })
    .from(t.chatgptSignInAttempts)
    .where(
      inWorkspace(
        t.chatgptSignInAttempts,
        lte(t.chatgptSignInAttempts.deleteAt, param(t.chatgptSignInAttempts.deleteAt, 'now')),
      ),
    )
    .orderBy(asc(t.chatgptSignInAttempts.deleteAt))
    .limit(sql.placeholder('limit'))
    .prepare(),
)

// Select bounded keys, then delete those exact keys under the same workspace write lock
// (`store/machine-pairing-codes.ts`): a padded point-key list has a known, small cardinality.
const deleteKeys = preparedFamily((db, t, size: number) =>
  db
    .delete(t.chatgptSignInAttempts)
    .where(inWorkspace(t.chatgptSignInAttempts, inListOf(t.chatgptSignInAttempts.id, size)))
    .prepare(),
)

const earliestDeleteAt = prepared((db, t) =>
  db
    .select({ at: t.chatgptSignInAttempts.deleteAt })
    .from(t.chatgptSignInAttempts)
    .where(inWorkspace(t.chatgptSignInAttempts))
    .orderBy(asc(t.chatgptSignInAttempts.deleteAt))
    .limit(1)
    .prepare(),
)

type SavedRow = {
  id: string
  ownerUserId: UserId
  label: string | null
  stateHash: string
  redirectUri: string
  returningJson: string | null
  sealedCiphertext: Uint8Array | null
  sealedNonce: Uint8Array | null
  sealedKeyId: string | null
  phase: ChatgptAttemptPhase
  claimedAt: number | null
  outcomeJson: string | null
  listenerMachineId: MachineId | null
  listenerId: string | null
  createdAt: number
  expiresAt: number
  deleteAt: number
}

// bun:sqlite answers a blob as a Buffer, the Postgres executor as a plain Uint8Array.
const bytes = (value: Uint8Array): Buffer =>
  Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength)

function attemptOf(row: SavedRow): ChatgptAttemptRow {
  const { sealedCiphertext, sealedNonce, sealedKeyId, ...rest } = row
  return {
    ...rest,
    sealed:
      sealedCiphertext && sealedNonce && sealedKeyId
        ? { ciphertext: bytes(sealedCiphertext), nonce: bytes(sealedNonce), keyId: sealedKeyId }
        : null,
  }
}

export class ChatgptSignInAttemptsRepository {
  private readonly createOrJoinTransaction: TransactionRunner

  constructor(
    private readonly queries: WorkspaceQueries,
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

  /**
   * Save a new attempt, `waiting`, and schedule the expiry job at its `deleteAt`, in one
   * transaction. The secrets arrive sealed: sealing happens before this transaction opens.
   */
  async insert(attempt: NewChatgptAttempt): Promise<void> {
    await this.createOrJoinTransaction(async () => {
      await insertAttempt(this.db).run({
        id: attempt.id,
        ownerUserId: attempt.ownerUserId,
        label: attempt.label ?? null,
        stateHash: signInStateHash(attempt.state),
        redirectUri: attempt.redirectUri,
        returningJson: attempt.returningJson ?? null,
        sealedCiphertext: attempt.sealed.ciphertext,
        sealedNonce: attempt.sealed.nonce,
        sealedKeyId: attempt.sealed.keyId,
        createdAt: attempt.createdAt,
        expiresAt: attempt.expiresAt,
        deleteAt: attempt.deleteAt,
      })
      if (this.jobScope) {
        await scheduleJob(this.jobScope.database, CHATGPT_ATTEMPT_EXPIRY, {
          workspaceId: this.jobScope.workspaceId,
          payload: undefined,
          due: { at: attempt.deleteAt },
        })
      }
    })
  }

  /** The attempt as saved, whatever its phase or age. One read. */
  async get(id: string): Promise<ChatgptAttemptRow | undefined> {
    const row = (await attemptById(this.db).get({ id })) as SavedRow | undefined
    return row ? attemptOf(row) : undefined
  }

  /** Resolve a relayed state through its workspace's unique hash. One read, no secrets. */
  async listenerForState(state: string): Promise<ChatgptAttemptListener | undefined> {
    return await listenerByStateHash(this.db).get({ stateHash: signInStateHash(state) })
  }

  /** Save an acknowledged listener only while its attempt waits. One guarded statement. */
  async saveListener(id: string, machineId: MachineId, listenerId: string): Promise<boolean> {
    return (await saveWaitingListener(this.db).all({ id, machineId, listenerId })).length > 0
  }

  /** Delete a waiting attempt (its listener never opened). One statement; others are kept. */
  async discard(id: string): Promise<void> {
    await discardWaiting(this.db).run({ id })
  }

  /**
   * Move a waiting attempt that has not expired at `now` to `completing` and return it, sealed
   * secrets included. One statement. `undefined`: someone else claimed it, it ended, or it expired.
   */
  async claim(id: string, now: number): Promise<ChatgptAttemptRow | undefined> {
    const [row] = (await claimWaiting(this.db).all({ id, now })) as SavedRow[]
    return row ? attemptOf(row) : undefined
  }

  /**
   * Record a claimed attempt's outcome: `done`, the sealed columns cleared, readable until
   * `now` plus {@link CHATGPT_ATTEMPT_OUTCOME_KEPT_MS}. One statement. `false` when the attempt
   * was not `completing` (nothing changed).
   */
  async finish(id: string, outcomeJson: string, now: number): Promise<boolean> {
    const rows = await finishCompleting(this.db).all({
      id,
      outcomeJson,
      deleteAt: now + CHATGPT_ATTEMPT_OUTCOME_KEPT_MS,
    })
    return rows.length > 0
  }

  /**
   * Delete up to `limit` attempts whose `delete_at` is at or before `now`, oldest first. The
   * caller commits this bounded batch with its job's finish. Returns how many it deleted.
   */
  async removeExpired(now: number, limit: number): Promise<number> {
    if (!Number.isInteger(limit) || limit <= 0 || limit > CHATGPT_ATTEMPT_EXPIRY_BATCH)
      throw new RangeError(`limit must be an integer from 1 to ${CHATGPT_ATTEMPT_EXPIRY_BATCH}`)
    return await this.createOrJoinTransaction(async () => {
      const keys = await expiredKeys(this.db).all({ now, limit })
      if (keys.length === 0) return 0
      const size = inListSize(keys.length)
      const values = inListValues(
        keys.map((key) => key.id),
        size,
      )
      return Number((await deleteKeys(this.db, size).run(values)).changes)
    })
  }

  /** The earliest `delete_at` of any attempt still saved, due or not. */
  async earliestDeleteAt(): Promise<number | undefined> {
    return (await earliestDeleteAt(this.db).get())?.at
  }
}
