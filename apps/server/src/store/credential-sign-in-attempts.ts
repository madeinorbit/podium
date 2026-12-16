// workspace-scoped (POD-6959)
/**
 * SIGN-INS TO AN AGENT PROGRAM ON A MACHINE, AS ROWS (POD-8117; credential management §6 way 2).
 *
 * One attempt: whose it is, which credential it signs in, on which machine, the home its
 * `home.ensure` made or found, the terminal that runs the vendor's sign-in, and where it stands.
 * Any server process over this database moves it on: the request that starts it, the end of its
 * `home.ensure`, the machine's exit and inventory reports, and the background worker's
 * `credentials.sign-in-expire` job (`modules/credentials/sign-in-attempts.ts`).
 *
 * - **Its own id** (`signin_<uuid>`): a sign-in again of the same credential is a new row.
 * - **One open attempt per credential**: the partial unique index over the open states. A start
 *   inserts with `ON CONFLICT DO NOTHING` and then reads the open attempt, so two starts at once
 *   both answer the one that won (on Postgres a failed statement would end the transaction).
 * - **Every move is one guarded statement** on the state it moves from: a second call for the same
 *   move, or a move of a row that already moved on, changes nothing and answers so.
 * - **No secret.** The login stays in the machine's home; the row holds who signed in once the
 *   machine reported it (`outcome_json`: the credential, its label, the account's address).
 *
 * Server-only: not a record source, never synced, no change-log row.
 */

import type { CredentialId, MachineId, SessionId, UserId } from '@podium/model'
import { eq, lte, sql } from 'drizzle-orm'
import {
  inWorkspace,
  param,
  prepared,
  type StoreTables,
  type TransactionRunner,
  WORKSPACE,
  type WorkspaceQueries,
} from './executor/sync-drizzle'

/** The states of an attempt that has not ended. */
export const OPEN_SIGN_IN_STATES = [
  'ensuring-home',
  'waiting-for-person',
  'waiting-for-login-report',
] as const
export type OpenSignInState = (typeof OPEN_SIGN_IN_STATES)[number]

/** The states an attempt ends in. */
export const ENDED_SIGN_IN_STATES = ['succeeded', 'failed', 'expired', 'cancelled'] as const
export type EndedSignInState = (typeof ENDED_SIGN_IN_STATES)[number]

export type SignInAttemptState = OpenSignInState | EndedSignInState

export const isOpenSignInState = (state: SignInAttemptState): state is OpenSignInState =>
  (OPEN_SIGN_IN_STATES as readonly string[]).includes(state)

/** An attempt as saved. */
export interface SignInAttemptRow {
  readonly id: string
  readonly credentialId: CredentialId
  readonly renews: boolean
  readonly userId: UserId
  readonly machineId: MachineId
  readonly credentialType: string
  readonly harness: string
  readonly label: string | null
  readonly homeId: string | null
  readonly homeCreated: boolean | null
  readonly sessionId: SessionId | null
  readonly exitCode: number | null
  readonly state: SignInAttemptState
  readonly reason: string | null
  readonly outcomeJson: string | null
  readonly expiresAt: number
  readonly createdAt: number
  readonly updatedAt: number
  readonly endedAt: number | null
}

/** What a new attempt saves. */
export interface NewSignInAttempt {
  readonly id: string
  readonly credentialId: CredentialId
  readonly renews: boolean
  readonly userId: UserId
  readonly machineId: MachineId
  readonly credentialType: string
  readonly harness: string
  readonly label: string | null
  readonly expiresAt: number
  readonly now: number
}

const a = (t: StoreTables) => t.credentialSignInAttempts

const columns = (t: StoreTables) => ({
  id: a(t).id,
  credentialId: a(t).credentialId,
  renews: a(t).renews,
  userId: a(t).userId,
  machineId: a(t).machineId,
  credentialType: a(t).credentialType,
  harness: a(t).harness,
  label: a(t).label,
  homeId: a(t).homeId,
  homeCreated: a(t).homeCreated,
  sessionId: a(t).sessionId,
  exitCode: a(t).exitCode,
  state: a(t).state,
  reason: a(t).reason,
  outcomeJson: a(t).outcomeJson,
  expiresAt: a(t).expiresAt,
  createdAt: a(t).createdAt,
  updatedAt: a(t).updatedAt,
  endedAt: a(t).endedAt,
})

/**
 * The open states as literals, the predicate of the partial index `credential_sign_in_attempts_open`
 * word for word: bound as parameters, neither SQLite nor Postgres can prove the index's predicate,
 * and a credential's open attempt was a scan of the whole table (POD-8313).
 */
// Literal predicate text must match OPEN_SIGN_IN_STATES (the states are fixed by
// the schema partial index; the schema test catches drift).
const OPEN_STATES_SQL = sql.raw("'ensuring-home', 'waiting-for-person', 'waiting-for-login-report'")
const isOpen = (t: StoreTables) => sql`${a(t).state} IN (${OPEN_STATES_SQL})`
const byId = (t: StoreTables) => eq(a(t).id, param(a(t).id, 'id'))

// The partial unique index refuses a second open attempt of one credential; DO NOTHING keeps the
// transaction usable on Postgres, and the caller reads the open one.
const insertAttempt = prepared((db, t) =>
  db
    .insert(a(t))
    .values({
      workspaceId: WORKSPACE,
      id: sql.placeholder('id'),
      credentialId: sql.placeholder('credentialId'),
      renews: sql.placeholder('renews'),
      userId: sql.placeholder('userId'),
      machineId: sql.placeholder('machineId'),
      credentialType: sql.placeholder('credentialType'),
      harness: sql.placeholder('harness'),
      label: sql.placeholder('label'),
      state: 'ensuring-home',
      expiresAt: sql.placeholder('expiresAt'),
      createdAt: sql.placeholder('now'),
      updatedAt: sql.placeholder('now'),
    })
    .onConflictDoNothing()
    .returning({ id: a(t).id })
    .prepare(),
)

const attemptById = prepared((db, t) =>
  db
    .select(columns(t))
    .from(a(t))
    .where(inWorkspace(a(t), byId(t)))
    .prepare(),
)

const openOfCredential = prepared((db, t) =>
  db
    .select(columns(t))
    .from(a(t))
    .where(
      inWorkspace(a(t), eq(a(t).credentialId, param(a(t).credentialId, 'credentialId')), isOpen(t)),
    )
    .prepare(),
)

const openOfSession = prepared((db, t) =>
  db
    .select(columns(t))
    .from(a(t))
    .where(inWorkspace(a(t), eq(a(t).sessionId, param(a(t).sessionId, 'sessionId')), isOpen(t)))
    .prepare(),
)

const openInHome = prepared((db, t) =>
  db
    .select(columns(t))
    .from(a(t))
    .where(
      inWorkspace(
        a(t),
        eq(a(t).machineId, param(a(t).machineId, 'machineId')),
        eq(a(t).homeId, param(a(t).homeId, 'homeId')),
        isOpen(t),
      ),
    )
    .prepare(),
)

const openOfMachine = prepared((db, t) =>
  db
    .select(columns(t))
    .from(a(t))
    .where(inWorkspace(a(t), eq(a(t).machineId, param(a(t).machineId, 'machineId')), isOpen(t)))
    .prepare(),
)

const waitingForReport = prepared((db, t) =>
  db
    .select(columns(t))
    .from(a(t))
    .where(
      inWorkspace(
        a(t),
        eq(a(t).machineId, param(a(t).machineId, 'machineId')),
        eq(a(t).state, 'waiting-for-login-report'),
      ),
    )
    .prepare(),
)

// The home exists: the attempt waits for the person. Only from `ensuring-home`.
const homeReady = prepared((db, t) =>
  db
    .update(a(t))
    .set({
      homeId: sql.placeholder('homeId'),
      homeCreated: sql.placeholder('homeCreated'),
      state: 'waiting-for-person',
      updatedAt: sql.placeholder('now'),
    })
    .where(inWorkspace(a(t), byId(t), eq(a(t).state, 'ensuring-home')))
    .returning(columns(t))
    .prepare(),
)

const sessionStarted = prepared((db, t) =>
  db
    .update(a(t))
    .set({ sessionId: sql.placeholder('sessionId'), updatedAt: sql.placeholder('now') })
    .where(inWorkspace(a(t), byId(t), eq(a(t).state, 'waiting-for-person')))
    .returning({ id: a(t).id })
    .prepare(),
)

const exitRecorded = prepared((db, t) =>
  db
    .update(a(t))
    .set({ exitCode: sql.placeholder('exitCode'), updatedAt: sql.placeholder('now') })
    .where(inWorkspace(a(t), byId(t), isOpen(t)))
    .returning({ id: a(t).id })
    .prepare(),
)

// The terminal exited 0: the machine's next report decides, by `expires_at` at the latest.
const awaitReport = prepared((db, t) =>
  db
    .update(a(t))
    .set({
      state: 'waiting-for-login-report',
      reason: sql.placeholder('reason'),
      expiresAt: sql.placeholder('expiresAt'),
      updatedAt: sql.placeholder('now'),
    })
    .where(inWorkspace(a(t), byId(t), eq(a(t).state, 'waiting-for-person')))
    .returning({ id: a(t).id })
    .prepare(),
)

// Every end: only an open attempt ends, once.
const endAttempt = prepared((db, t) =>
  db
    .update(a(t))
    .set({
      state: sql.placeholder('state'),
      reason: sql.placeholder('reason'),
      outcomeJson: sql.placeholder('outcomeJson'),
      endedAt: sql.placeholder('now'),
      updatedAt: sql.placeholder('now'),
    })
    .where(inWorkspace(a(t), byId(t), isOpen(t)))
    .returning(columns(t))
    .prepare(),
)

const deleteEnded = prepared((db, t) =>
  db
    .delete(a(t))
    .where(
      inWorkspace(
        a(t),
        byId(t),
        sql`${a(t).endedAt} IS NOT NULL`,
        lte(a(t).endedAt, param(a(t).endedAt, 'cutoff')),
      ),
    )
    .returning({ id: a(t).id })
    .prepare(),
)

type Read = SignInAttemptRow

export class CredentialSignInAttemptsRepository {
  private readonly createOrJoinTransaction: TransactionRunner

  constructor(private readonly queries: WorkspaceQueries) {
    this.createOrJoinTransaction = queries.createOrJoinTransaction
  }

  private get db() {
    return this.queries.db
  }

  /**
   * Save a new attempt, `ensuring-home`, unless the credential has an open one. Answers the open
   * attempt of the credential after the statement: the new one, or the one that was there.
   */
  async insertOrOpen(
    attempt: NewSignInAttempt,
  ): Promise<{ readonly attempt: SignInAttemptRow; readonly inserted: boolean } | undefined> {
    return await this.createOrJoinTransaction(async () => {
      const inserted =
        (
          await insertAttempt(this.db).all({
            id: attempt.id,
            credentialId: attempt.credentialId,
            renews: attempt.renews,
            userId: attempt.userId,
            machineId: attempt.machineId,
            credentialType: attempt.credentialType,
            harness: attempt.harness,
            label: attempt.label,
            expiresAt: attempt.expiresAt,
            now: attempt.now,
          })
        ).length > 0
      const open = await this.openOf(attempt.credentialId)
      return open ? { attempt: open, inserted } : undefined
    })
  }

  /** The attempt as saved, whatever its state. One read. */
  async get(id: string): Promise<SignInAttemptRow | undefined> {
    return (await attemptById(this.db).get({ id })) as Read | undefined
  }

  /** The credential's open attempt. One read. */
  async openOf(credentialId: CredentialId): Promise<SignInAttemptRow | undefined> {
    return (await openOfCredential(this.db).get({ credentialId })) as Read | undefined
  }

  /** The open attempt whose sign-in terminal is `sessionId`. One read. */
  async openOfSession(sessionId: SessionId): Promise<SignInAttemptRow | undefined> {
    return (await openOfSession(this.db).get({ sessionId })) as Read | undefined
  }

  /** The open attempts that wait for a login in this home of this machine. One read. */
  async openInHome(machineId: MachineId, homeId: string): Promise<SignInAttemptRow[]> {
    return (await openInHome(this.db).all({ machineId, homeId })) as Read[]
  }

  /** The open attempts of a machine. One read. */
  async openOfMachine(machineId: MachineId): Promise<SignInAttemptRow[]> {
    return (await openOfMachine(this.db).all({ machineId })) as Read[]
  }

  /** The attempts of a machine whose terminal exited 0 and that wait for its report. One read. */
  async waitingForReport(machineId: MachineId): Promise<SignInAttemptRow[]> {
    return (await waitingForReport(this.db).all({ machineId })) as Read[]
  }

  /** The home exists: `ensuring-home` → `waiting-for-person`. Undefined when it had moved on. */
  async homeReady(
    id: string,
    homeId: string,
    homeCreated: boolean,
    now: number,
  ): Promise<SignInAttemptRow | undefined> {
    const [row] = (await homeReady(this.db).all({ id, homeId, homeCreated, now })) as Read[]
    return row
  }

  /** The sign-in terminal was started. `false` when the attempt no longer waits for the person. */
  async sessionStarted(id: string, sessionId: SessionId, now: number): Promise<boolean> {
    return (await sessionStarted(this.db).all({ id, sessionId, now })).length > 0
  }

  /** The terminal exited with `exitCode`. `false` when the attempt had ended. */
  async exitRecorded(id: string, exitCode: number, now: number): Promise<boolean> {
    return (await exitRecorded(this.db).all({ id, exitCode, now })).length > 0
  }

  /**
   * The terminal exited 0: `waiting-for-person` → `waiting-for-login-report`, ending with
   * `reason` at `expiresAt` unless the report arrives first. `false` when it had moved on.
   */
  async awaitReport(id: string, reason: string, expiresAt: number, now: number): Promise<boolean> {
    return (await awaitReport(this.db).all({ id, reason, expiresAt, now })).length > 0
  }

  /** End an open attempt. Answers the ended row; undefined when it was not open (a no-op). */
  async end(
    id: string,
    end: {
      readonly state: EndedSignInState
      readonly reason: string | null
      readonly outcomeJson: string | null
    },
    now: number,
  ): Promise<SignInAttemptRow | undefined> {
    const [row] = (await endAttempt(this.db).all({ id, ...end, now })) as Read[]
    return row
  }

  /** Delete an attempt that ended at or before `cutoff`. `false` when there was none. */
  async deleteEnded(id: string, cutoff: number): Promise<boolean> {
    return (await deleteEnded(this.db).all({ id, cutoff })).length > 0
  }
}
