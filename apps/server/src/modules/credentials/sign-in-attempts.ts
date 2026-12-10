/**
 * A SIGN-IN TO AN AGENT PROGRAM ON A MACHINE, MOVED ON FROM ITS ROW (POD-8117; credential
 * management §6 way 2, §10 "Homes").
 *
 * The attempt is a row (`store/credential-sign-in-attempts.ts`); nothing about it is held in a
 * server process's memory and no process keeps a timer for it. Each step runs in the
 * transaction that has the fact it needs:
 *
 * 1. THE START (a request, any process, `sign-in.ts`): the row `ensuring-home`, the machine
 *    command `home.ensure` (id `home-ensure:<attempt id>`, partition `home:<machine>:<home id>`,
 *    the same as a `home.remove` of that home, start-by 30 s) and the attempt's
 *    `credentials.sign-in-expire` job, due at `expires_at` (30 minutes).
 * 2. THE END OF `home.ensure` ({@link homeEnsureEnded}, wherever it ended): succeeded → the home
 *    and whether this attempt made it are written, the state is `waiting-for-person`, and the
 *    sign-in terminal is started from rows ({@link spawnServerShell}: its row and its first
 *    `session.run`, in this transaction). Any other end fails the attempt with a sentence.
 * 3. THE TERMINAL EXITS ({@link signInTerminalExited}, the machine process): its exit code is
 *    written; not 0 fails the attempt; 0 moves it to `waiting-for-login-report`, pulls its job
 *    forward to 30 s from now with the sentence it ends with, and nudges the machine's link
 *    holder to ask for the inventory ({@link SIGN_IN_REPORT_NUDGE}).
 * 4. THE MACHINE REPORTS ITS INVENTORY ({@link signInInventoryReported}, the report's
 *    transaction): a login in an open attempt's home binds the credential and the attempt
 *    succeeds.
 * 5. EVERY END goes through {@link endAttempt}: the state, once; a home this attempt made is
 *    removed on a failure, a cancel or an expiry (`home.remove`); the sign-in terminal, while it
 *    has not exited, is ended from rows (its row tombstoned and a `session.remove` for its
 *    machine); and the job is scheduled again 15 minutes on, when it deletes the row.
 *
 * The job ({@link signInAttemptDue}) re-reads the row every run and decides from it: an open
 * attempt past `expires_at` ends (`expired`, or `failed` with the stored sentence after an exit
 * 0); an ended one 15 minutes after its end is deleted. A run too early schedules itself again.
 *
 * THIS MODULE IS LOADED BY THE LEDGER COMPOSITION (`ledger-composition.ts`), which every role
 * builds: the kind and its end handler are defined wherever a `home.ensure` can be created or
 * ended. Every end handler here is database only and answers what it can expect as a value.
 */
import { randomUUID } from 'node:crypto'
import { createLogger } from '@podium/logger'
import {
  CREDENTIAL_TYPES,
  type CredentialId,
  type Inventory,
  isCredentialTypeId,
  type MachineId,
  type SessionId,
} from '@podium/model'
import { HomeHarness, homeIdFor } from '@podium/protocol'
import {
  HomeEnsureCommandBody,
  HomeEnsureCommandResult,
  type MachineCommandKind,
} from '@podium/protocol/daemon'
import { z } from 'zod'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionStore } from '../../store'
import {
  type EndedSignInState,
  isOpenSignInState,
  type SignInAttemptRow,
} from '../../store/credential-sign-in-attempts'
import { type CredentialRecord, newCredentialId } from '../../store/credentials'
import type { JobKindRef } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'
import {
  type CommandEndedContext,
  cancelMachineCommand,
  commandEndedContext,
  createMachineCommand,
  defineCommandKind,
  MachineCommandRefusedError,
  type MachineCommandView,
  onCommandEnded,
} from '../machine-commands'
import { nudgeMachine } from '../machine-nudges'
import { spawnServerShell } from '../sessions/server-spawn'
import {
  cancelWaitingSessionCommands,
  removeSessionRows,
  SessionMovingError,
} from '../sessions/session-remove-command'
import { homeHarnessFor } from './home-removers'
import { homePartition, requestSignInHomeRemoval } from './removal-commands'
import { bindHomeLogin, refused, reportedLogin, SignInRefused, type SignInStatus } from './sign-in'

const log = createLogger('server:sign-in-attempts')

/** How long a sign-in may wait for the person (Codex's device code lasts 15 minutes). */
export const SIGN_IN_TTL_MS = 30 * 60_000
/** After the sign-in terminal exited 0, how long to wait for the machine to report the login. */
export const SIGN_IN_REPORT_WAIT_MS = 30_000
/** How long a finished sign-in can still be asked about before its row is deleted. */
export const SIGN_IN_KEEP_MS = 15 * 60_000
/** How long a `home.ensure` waits for its machine before it expires (a person is in a dialog). */
export const HOME_ENSURE_START_BY_MS = 30_000

export const HOME_ENSURE_KIND = 'home.ensure' as const satisfies MachineCommandKind

/** The nudge topic that asks the machine's link holder for an inventory after an exit 0. */
export const SIGN_IN_REPORT_NUDGE = 'sign-in-report'

/** The sentences the person reads. */
export const SIGN_IN_SENTENCES = {
  notFinished: 'The sign-in was not finished in time.',
  cancelled: 'The sign-in was cancelled.',
  noReport: 'The sign-in ended, but the machine reports no login in its home.',
  exited: (code: number) => `The sign-in ended without signing in (exit ${code}).`,
} as const

/**
 * THE ATTEMPT'S SAVED DEADLINE (the jobs table's due time, run by the background worker): one row
 * per attempt (key: the attempt's id), scheduled by the start, pulled forward by an exit 0, and
 * scheduled again by the end for the row's deletion.
 */
export const SIGN_IN_EXPIRE_JOB: JobKindRef<{ readonly attemptId: string }> = Object.freeze({
  kind: 'credentials.sign-in-expire',
  lane: 'worker',
  payload: z.object({ attemptId: z.string().min(1).max(128) }),
})

/** The command id of an attempt's `home.ensure`: one per attempt. */
export const homeEnsureCommandId = (attemptId: string): string => `home-ensure:${attemptId}`

/** Schedule the attempt's job at `at` (the earlier due time wins). */
export async function scheduleSignInAttemptJob(
  store: SessionStore,
  attemptId: string,
  at: number,
): Promise<void> {
  await scheduleJob(store.database, SIGN_IN_EXPIRE_JOB, {
    workspaceId: store.workspaceId,
    key: attemptId,
    payload: { attemptId },
    due: { at },
  })
}

// The person's own machine use is checked again at hand-over: a member who lost the machine
// meanwhile makes no home on it. The attempt row is what the person sees, so no status record.
defineCommandKind<HomeEnsureCommandBody>({
  kind: HOME_ENSURE_KIND,
  schema: HomeEnsureCommandBody,
  recheck: 'use',
})

/** The machine's name for a sentence. */
async function machineName(store: SessionStore, machineId: MachineId): Promise<string> {
  return (await store.machines.getMachine(machineId))?.name ?? 'The machine'
}

/** Why a `home.ensure` that did not succeed ended the attempt, in the person's words. */
async function ensureFailure(store: SessionStore, command: MachineCommandView): Promise<string> {
  const name = await machineName(store, command.machineId)
  if (command.state === 'expired') return `${name} is not connected.`
  if (command.state === 'unknown')
    return `${name} did not say whether it made the home for the login.`
  if (command.state === 'cancelled') return SIGN_IN_SENTENCES.cancelled
  switch (command.reason) {
    case 'access-ended':
      return `You may no longer use ${name}.`
    case 'machine-deleted':
      return `${name} was removed from the workspace.`
    case 'timed-out':
      return `${name} did not make the home for the login in time.`
  }
  const result = HomeEnsureCommandResult.safeParse(command.result)
  const error = result.success ? result.data.error : undefined
  return error
    ? `${name} could not make a home for the login: ${error}`
    : `${name} could not make a home for the login.`
}

/**
 * The end of an attempt's `home.ensure`, in the transaction that ended it, wherever that is. Never
 * a throw for what it can expect: the attempt missing, already moved on, a second call for the
 * same end, and a refused start of the sign-in terminal are values.
 */
export async function homeEnsureEnded(
  command: MachineCommandView,
  ctx: CommandEndedContext,
  now: number = Date.now(),
): Promise<void> {
  const body = HomeEnsureCommandBody.safeParse(command.body)
  if (!body.success) return
  const { store } = ctx
  const attempt = await store.credentialSignInAttempts.get(body.data.attemptId)
  const read = HomeEnsureCommandResult.safeParse(command.result)
  const made = command.state === 'succeeded' && read.success && read.data.created === true
  if (attempt?.state !== 'ensuring-home') {
    // The attempt ended without its home (a cancel, its deadline, its machine lost) while the home
    // was being made: a home this attempt made goes again, also after the attempt's row was
    // deleted. A second call for an end already applied finds the attempt moved on and keeps it.
    const endedWithoutHome =
      attempt === undefined ||
      ((attempt.state === 'failed' ||
        attempt.state === 'expired' ||
        attempt.state === 'cancelled') &&
        attempt.homeId === null)
    if (made && endedWithoutHome) {
      await removeAttemptHome(store, {
        key: body.data.attemptId,
        homeId: body.data.homeId,
        machineId: command.machineId,
        ownerUserId: command.onBehalfOf,
        now,
      })
    }
    return
  }
  if (command.state !== 'succeeded') {
    await endAttempt(
      ctx,
      attempt.id,
      {
        state: 'failed',
        reason: await ensureFailure(store, command),
      },
      now,
    )
    return
  }
  const homeId = (read.success ? read.data.homeId : undefined) ?? body.data.homeId
  const ready = await store.credentialSignInAttempts.homeReady(attempt.id, homeId, made, now)
  if (!ready) return
  await startSignInTerminal(ctx, ready, now)
}

/**
 * Start the vendor's sign-in in a terminal on the machine, with the harness's directory variable
 * on the attempt's home: its row and its first `session.run`, in the current transaction. A start
 * the spawn refuses (the person left, the machine refuses commands) fails the attempt.
 */
async function startSignInTerminal(
  ctx: CommandEndedContext,
  attempt: SignInAttemptRow,
  now: number,
): Promise<void> {
  const { store } = ctx
  const parsed = HomeHarness.safeParse(attempt.harness)
  if (!parsed.success || attempt.homeId === null) {
    await endAttempt(ctx, attempt.id, { state: 'failed', reason: 'The sign-in has no home.' }, now)
    return
  }
  const harness = parsed.data
  const homeId = attempt.homeId
  const cwd = (await store.repos.listRepoPaths(attempt.machineId))[0] ?? '/'
  let sessionId: SessionId
  try {
    // Its own savepoint: a refusal after the row was written (the `session.run` refused by a
    // full backlog) takes the row back with it, and the attempt's end is written instead.
    sessionId = (
      await store.transact(
        async () =>
          await spawnServerShell(store, ctx.ledger, {
            ownerUserId: attempt.userId,
            machineId: attempt.machineId,
            cwd,
            title: `${harness} sign-in`,
            name: `${harness} sign-in`,
            nameSource: 'agent',
            origin: { kind: 'spawn' },
            loginHarness: harness,
            loginHome: { credentialId: attempt.credentialId, homeId },
          }),
      )
    ).sessionId
  } catch (error) {
    // A refused start (an owner who left, a machine that refuses commands) fails the attempt.
    log.info('a sign-in terminal was not started', { attemptId: attempt.id, err: error })
    await endAttempt(
      ctx,
      attempt.id,
      {
        state: 'failed',
        reason: `The sign-in terminal could not be started: ${error instanceof Error ? error.message : String(error)}`,
      },
      now,
    )
    return
  }
  await store.credentialSignInAttempts.sessionStarted(attempt.id, sessionId, now)
}

onCommandEnded(HOME_ENSURE_KIND, async (command, ctx) => {
  await homeEnsureEnded(command, ctx)
})

/** What {@link endAttempt} writes. */
export interface AttemptEnd {
  readonly state: EndedSignInState
  readonly reason?: string
  /** The signed-in status, for `succeeded`. */
  readonly outcome?: Extract<SignInStatus, { state: 'signed-in' }>
}

/**
 * END AN ATTEMPT, ONCE, in the current transaction (or one of its own). A no-op for an attempt
 * that is missing or already ended. Database only: any process calls it.
 */
export async function endAttempt(
  ctx: Pick<CommandEndedContext, 'store' | 'ledger'>,
  attemptId: string,
  end: AttemptEnd,
  now: number = Date.now(),
): Promise<SignInAttemptRow | undefined> {
  const { store } = ctx
  return await store.transact(async () => {
    const before = await store.credentialSignInAttempts.get(attemptId)
    if (!before || !isOpenSignInState(before.state)) return undefined
    let reason = end.reason ?? null
    // A home this attempt made is removed by every end but a success; one that was there
    // before is never touched.
    if (end.state !== 'succeeded' && before.homeCreated === true && before.homeId !== null) {
      const asked = await removeAttemptHome(store, {
        key: before.id,
        homeId: before.homeId,
        machineId: before.machineId,
        ownerUserId: before.userId,
        now,
      })
      if (!asked)
        reason =
          `${reason ?? ''} A home folder may remain on ${await machineName(store, before.machineId)}.`.trim()
    }
    const ended = await store.credentialSignInAttempts.end(
      attemptId,
      {
        state: end.state,
        reason,
        outcomeJson: end.outcome ? JSON.stringify(end.outcome) : null,
      },
      now,
    )
    if (!ended) return undefined
    // A home still being made: its command stops waiting (one never handed over ends now; its
    // end finds the attempt ended and removes a home it made).
    if (before.state === 'ensuring-home') {
      await cancelMachineCommand(store, homeEnsureCommandId(before.id), { now })
    }
    // The sign-in terminal, while it has not exited, ends as a delete from rows: its row is
    // tombstoned and the machine is told to end its process (`session.remove`).
    if (ended.sessionId !== null && ended.exitCode === null) {
      await endSignInTerminal(ctx, ended.sessionId, now)
    }
    await scheduleSignInAttemptJob(store, ended.id, now + SIGN_IN_KEEP_MS)
    return ended
  })
}

/** Remove a home a sign-in made, by `home.remove`; `false` when it could not be asked for. */
async function removeAttemptHome(
  store: SessionStore,
  i: {
    readonly key: string
    readonly homeId: string
    readonly machineId: MachineId
    readonly ownerUserId: SignInAttemptRow['userId'] | null
    readonly now: number
  },
): Promise<boolean> {
  if (i.ownerUserId === null) return false
  return await requestSignInHomeRemoval(store, {
    key: i.key,
    homeId: i.homeId,
    machineId: i.machineId,
    ownerUserId: i.ownerUserId,
    now: i.now,
  })
}

/**
 * End the sign-in terminal from rows, as a standalone delete (POD-8066): its waiting commands
 * cancelled, its row tombstoned with its queued input, and one `session.remove` stored for its
 * machine, which ends the process and retires its binding when it is handed over. The machine
 * process's session follower tears its resident copy down on the tombstone. A terminal under an
 * open move cannot be one (a sign-in terminal never moves); its delete would be refused and the
 * attempt still ends.
 */
async function endSignInTerminal(
  ctx: Pick<CommandEndedContext, 'store' | 'ledger'>,
  sessionId: SessionId,
  now: number,
): Promise<void> {
  const { store } = ctx
  const row = await store.sessions.getSession(sessionId)
  if (!row || row.deletedAt) return
  const writer = ctx.ledger.writes.system('sessions.lifecycle')
  try {
    await asSystemWrite(
      async () =>
        await writer.commit({
          write: async (scope) => {
            await cancelWaitingSessionCommands(store, sessionId)
            await removeSessionRows(store, scope, {
              sessionIds: [sessionId],
              deletedAt: new Date(now).toISOString(),
              source: 'standalone',
              retire: true,
            })
            await store.sync.deleteQueuedMessagesForSession(sessionId)
          },
        }),
    )
  } catch (err) {
    // Our own refusal, thrown after the statements succeeded: the commit's savepoint rolled
    // back and the attempt's end goes on (never thrown on, rule 3b).
    if (!(err instanceof SessionMovingError)) throw err
    log.warn('a sign-in terminal under a move was not deleted', { sessionId })
  }
}

/**
 * THE SIGN-IN TERMINAL EXITED (the machine process, on its session's exit). In one transaction:
 * the exit code on the attempt; not 0 fails it; 0 waits for the machine's report, by 30 s at the
 * latest (the job pulled forward, the sentence stored), and asks the link holder to ask the
 * machine for its inventory. An exit of a session that is no open attempt's changes nothing.
 */
export async function signInTerminalExited(
  ctx: Pick<CommandEndedContext, 'store' | 'ledger'>,
  sessionId: SessionId,
  code: number,
  now: number = Date.now(),
): Promise<void> {
  const { store } = ctx
  await store.transact(async () => {
    const attempt = await store.credentialSignInAttempts.openOfSession(sessionId)
    if (!attempt) return
    if (!(await store.credentialSignInAttempts.exitRecorded(attempt.id, code, now))) return
    if (code !== 0) {
      await endAttempt(
        ctx,
        attempt.id,
        { state: 'failed', reason: SIGN_IN_SENTENCES.exited(code) },
        now,
      )
      return
    }
    const due = Math.min(attempt.expiresAt, now + SIGN_IN_REPORT_WAIT_MS)
    if (
      !(await store.credentialSignInAttempts.awaitReport(
        attempt.id,
        SIGN_IN_SENTENCES.noReport,
        due,
        now,
      ))
    )
      return
    await scheduleSignInAttemptJob(store, attempt.id, due)
    await nudgeMachine(store, attempt.machineId, SIGN_IN_REPORT_NUDGE, now)
  })
}

/**
 * THE MACHINE REPORTED ITS INVENTORY, in the report's transaction: every open attempt of the
 * machine whose home the report shows signed in binds its credential (`bindHomeLogin`) and
 * succeeds. A home another credential held before (`replacedHomeId`) is removed.
 */
export async function signInInventoryReported(
  ctx: Pick<CommandEndedContext, 'store' | 'ledger'>,
  machineId: MachineId,
  inventory: Inventory,
  now: number = Date.now(),
): Promise<void> {
  const { store } = ctx
  const attempts = await store.credentialSignInAttempts.openOfMachine(machineId)
  for (const attempt of attempts) {
    const harness = HomeHarness.safeParse(attempt.harness)
    if (attempt.homeId === null || !harness.success) continue
    if (!isCredentialTypeId(attempt.credentialType)) continue
    const login = reportedLogin(inventory, harness.data, attempt.homeId)
    if (!login) continue
    const bound = await bindHomeLogin(
      { store, now: () => now },
      {
        ownerUserId: attempt.userId,
        actorUserId: attempt.userId,
        type: attempt.credentialType,
        machineId,
        login,
        newId: attempt.credentialId,
        ...(attempt.renews ? { existing: attempt.credentialId } : {}),
        ...(attempt.label ? { label: attempt.label } : {}),
      },
    )
    const { replacedHomeId, ...outcome } = bound
    await endAttempt(ctx, attempt.id, { state: 'succeeded', outcome }, now)
    if (replacedHomeId) {
      await removeAttemptHome(store, {
        key: `${attempt.id}-replaced`,
        homeId: replacedHomeId,
        machineId,
        ownerUserId: attempt.userId,
        now,
      })
    }
  }
}

/**
 * THE ATTEMPT'S JOB RAN (the background worker): decide from the row. Answers when it is due
 * next, or `undefined` when the row is gone and the job is done.
 */
export async function signInAttemptDue(
  ctx: Pick<CommandEndedContext, 'store' | 'ledger'>,
  attemptId: string,
  now: number = Date.now(),
): Promise<number | undefined> {
  const { store } = ctx
  const attempt = await store.credentialSignInAttempts.get(attemptId)
  if (!attempt) return undefined
  if (isOpenSignInState(attempt.state)) {
    if (now < attempt.expiresAt) return attempt.expiresAt
    const ended = await endAttempt(
      ctx,
      attempt.id,
      attempt.state === 'waiting-for-login-report'
        ? { state: 'failed', reason: attempt.reason ?? SIGN_IN_SENTENCES.noReport }
        : { state: 'expired', reason: SIGN_IN_SENTENCES.notFinished },
      now,
    )
    return (ended?.endedAt ?? now) + SIGN_IN_KEEP_MS
  }
  const deleteAt = (attempt.endedAt ?? attempt.updatedAt) + SIGN_IN_KEEP_MS
  if (now < deleteAt) return deleteAt
  await store.credentialSignInAttempts.deleteEnded(attempt.id, now - SIGN_IN_KEEP_MS)
  return undefined
}

/**
 * START A SIGN-IN (a request; any process, an api process included: rows only). The checks of
 * today's start, then in ONE transaction: the attempt row (or the credential's open attempt on
 * the same machine, which a second start answers), its `home.ensure` and its job. A machine that
 * is not connected is no refusal: the command's start-by ends the attempt with "<machine> is not
 * connected." after 30 s.
 */
export async function startSignIn(
  store: SessionStore,
  i: {
    readonly ownerUserId: SignInAttemptRow['userId']
    readonly type: string
    readonly machineId: MachineId
    readonly label?: string
    readonly credentialId?: CredentialId
  },
  opts: { readonly now?: number } = {},
): Promise<{ readonly attemptId: string; readonly credentialId: CredentialId }> {
  const now = opts.now ?? Date.now()
  if (!isCredentialTypeId(i.type)) throw new SignInRefused(`Unknown credential type ${i.type}.`)
  const type = i.type
  const spec = CREDENTIAL_TYPES[type]
  const harness = homeHarnessFor(type)
  if (spec.store !== 'home' || !spec.obtain.includes('harness-sign-in') || !harness) {
    throw new SignInRefused(`${spec.title} is not added by signing in on a machine.`)
  }
  let existing: CredentialRecord | undefined
  if (i.credentialId) {
    existing = await store.credentials.get(i.credentialId)
    // Signing in again changes which account it is: the owner's own act.
    if (!existing || existing.status === 'revoked' || existing.ownerUserId !== i.ownerUserId) {
      throw new SignInRefused('no such credential', undefined, 'not-found')
    }
    if (existing.type !== type) throw refused('wrong-type')
  }
  const machine = await store.machines.getMachine(i.machineId)
  if (!machine || machine.revokedAt) {
    throw new SignInRefused('unknown machine', undefined, 'not-found')
  }
  // §8: only where the owner holds custody, or sent this credential.
  const custodian = await store.machines.custodian(i.machineId)
  const allowed =
    custodian === i.ownerUserId ||
    (existing !== undefined && (await store.credentials.isMachineAllowed(existing.id, i.machineId)))
  if (!allowed) throw refused('machine-not-allowed')
  const agent = machine.inventory?.agents.find((a) => a.kind === harness)
  if (agent && agent.installed === false) {
    throw new SignInRefused(
      `${spec.title} needs ${harness} on ${machine.name}; it is not installed there.`,
    )
  }
  const credentialId = existing?.id ?? newCredentialId()
  const homeId = homeIdFor(credentialId, harness)
  return await store.transact(async () => {
    const saved = await store.credentialSignInAttempts.insertOrOpen({
      id: `signin_${randomUUID()}`,
      credentialId,
      renews: existing !== undefined,
      userId: i.ownerUserId,
      machineId: i.machineId,
      credentialType: type,
      harness,
      label: i.label?.trim() || null,
      expiresAt: now + SIGN_IN_TTL_MS,
      now,
    })
    if (!saved) throw new Error('a sign-in attempt was neither saved nor found open')
    const attempt = saved.attempt
    if (!saved.inserted) {
      if (attempt.machineId !== i.machineId) {
        throw new SignInRefused(
          `A sign-in for this credential is already open on ${await machineName(store, attempt.machineId)}; finish or cancel it first.`,
        )
      }
      return { attemptId: attempt.id, credentialId: attempt.credentialId }
    }
    try {
      const made = await createMachineCommand(
        store,
        {
          id: homeEnsureCommandId(attempt.id),
          kind: HOME_ENSURE_KIND,
          machineId: i.machineId,
          partition: homePartition(i.machineId, homeId),
          body: { attemptId: attempt.id, homeId, harness } satisfies HomeEnsureCommandBody,
          onBehalfOf: i.ownerUserId,
          startBy: now + HOME_ENSURE_START_BY_MS,
        },
        { now },
      )
      // The attempt's id is new in this transaction, so its command cannot exist yet.
      if (!made.created) throw new Error(`the home.ensure of ${attempt.id} existed already`)
    } catch (error) {
      if (!(error instanceof MachineCommandRefusedError)) throw error
      // Refused at the start: nothing is saved, and the person reads why.
      throw new SignInRefused(
        `${machine.name} cannot make a home for the login now (${error.refusal}).`,
      )
    }
    await scheduleSignInAttemptJob(store, attempt.id, attempt.expiresAt)
    return { attemptId: attempt.id, credentialId }
  })
}

/** Where the caller's sign-in stands, from its row. Another person's answers as unknown. */
export async function signInStatus(
  store: SessionStore,
  attemptId: string,
  userId: SignInAttemptRow['userId'],
): Promise<SignInStatus> {
  const attempt = await store.credentialSignInAttempts.get(attemptId)
  if (!attempt || attempt.userId !== userId) {
    return { state: 'failed', reason: 'There is no such sign-in.' }
  }
  if (isOpenSignInState(attempt.state)) {
    return {
      state: 'waiting',
      machineId: attempt.machineId,
      ...(attempt.sessionId ? { terminalSessionId: attempt.sessionId } : {}),
    }
  }
  if (attempt.state === 'succeeded' && attempt.outcomeJson) {
    return JSON.parse(attempt.outcomeJson) as Extract<SignInStatus, { state: 'signed-in' }>
  }
  return { state: 'failed', reason: attempt.reason ?? 'The sign-in did not finish.' }
}

/** The person gave up: the attempt ends `cancelled` (its terminal and the home it made go). */
export async function cancelSignIn(
  store: SessionStore,
  attemptId: string,
  userId: SignInAttemptRow['userId'],
  opts: { readonly now?: number } = {},
): Promise<void> {
  const attempt = await store.credentialSignInAttempts.get(attemptId)
  if (!attempt || attempt.userId !== userId) {
    throw new SignInRefused('There is no such sign-in.', undefined, 'not-found')
  }
  await endAttempt(
    commandEndedContext(store),
    attempt.id,
    { state: 'cancelled', reason: SIGN_IN_SENTENCES.cancelled },
    opts.now,
  )
}
