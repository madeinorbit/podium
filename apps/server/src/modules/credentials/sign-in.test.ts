/**
 * ADDING A SUBSCRIPTION BY SIGNING IN ON A MACHINE, AS A SAVED ATTEMPT (credential management §6
 * way 2; epic plan Task 9; POD-8117).
 *
 * The attempt is a row moved on by the machine command `home.ensure`, the sign-in terminal's
 * exit, the machine's inventory report and the background worker's job. Most cases run on a store
 * with its ledger composed and nothing else: what an api process and the background worker build
 * (no SessionRegistry, no machine link, no resident session). The machine's answers are written as
 * the machine would report them (`endCommandAsMachine`, the report handlers called in their own
 * transaction). (A) runs the machine's side in a second process over the same database file.
 * Identities are obviously fake.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asMachineId,
  asUserId,
  type CredentialId,
  type Inventory,
  type MachineId,
  type SessionId,
} from '@podium/model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { composeWorkspaceLedger } from '../../ledger-composition'
import { SessionRegistry } from '../../live/relay'
import type { SessionStore } from '../../store'
import { memberFacts } from '../../store/fixtures/test-support'
import { endCommandAsMachine } from '../../test-support/machine-command-end'
import { reportBatchToServer } from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'
import { testRecordWritingStores } from '../../test-support/record-writing-stores'
import { commandEndedContext, expireDueCommands, getMachineCommand } from '../machine-commands'
import { runCommandId } from '../sessions/run-command'
import { recordFoundLogins } from './found-logins'
import { HOME_REMOVE_KIND } from './removal-commands'
import { SignInRefused } from './sign-in'
import {
  cancelSignIn,
  HOME_ENSURE_KIND,
  HOME_ENSURE_START_BY_MS,
  homeEnsureCommandId,
  homeEnsureEnded,
  SIGN_IN_EXPIRE_JOB,
  SIGN_IN_KEEP_MS,
  SIGN_IN_REPORT_NUDGE,
  SIGN_IN_REPORT_WAIT_MS,
  SIGN_IN_SENTENCES,
  SIGN_IN_TTL_MS,
  signInAttemptDue,
  signInInventoryReported,
  signInStatus,
  signInTerminalExited,
  startSignIn,
} from './sign-in-attempts'

const OWNER = asUserId('user:signin-owner')
const OTHER = asUserId('user:signin-other')
const MINE = asMachineId('machine:signin-mine')
const THEIRS = asMachineId('machine:signin-theirs')
const FP_A = 'fp-FAKE-account-a'
const FP_B = 'fp-FAKE-account-b'
const A = 'a@example.invalid'
const B = 'b@example.invalid'

async function prepare(store: SessionStore): Promise<void> {
  for (const id of [OWNER, OTHER]) {
    await memberFacts(store).create(
      {
        id,
        displayName: id,
        role: 'member',
        createdAt: new Date().toISOString(),
        disabledAt: null,
      },
      'not-a-real-hash',
    )
  }
  for (const [id, owner, name] of [
    [MINE, OWNER, 'Laptop'],
    [THEIRS, OTHER, 'Desk'],
  ] as const) {
    await store.machines.upsertMachine({
      id,
      name,
      hostname: `${id}.invalid`,
      tokenHash: `hash-${id}`,
      ownerUserId: owner,
    })
  }
}

/** What the machine reports: one home of `harness`, signed in as `identity` when given. */
function reporting(
  harness: 'claude-code' | 'codex',
  homeId: string,
  identity?: { fingerprint: string; email?: string },
): Inventory {
  return {
    os: 'linux',
    arch: 'x64',
    tools: [],
    agents: [
      {
        kind: harness,
        installed: true,
        login: { state: 'out' },
        logins: [
          { homeId: 'default', state: 'out' },
          identity ? { homeId, state: 'in', identity } : { homeId, state: 'out' },
        ],
      },
    ],
  } as Inventory
}

async function refusalOf(call: Promise<unknown>): Promise<SignInRefused> {
  try {
    await call
  } catch (error) {
    if (error instanceof SignInRefused) return error
    throw error
  }
  throw new Error('expected a refusal')
}

const homeOf = (credentialId: CredentialId, harness = 'claude-code') => `${credentialId}:${harness}`

describe('with the ledger composed and no registry (an api process, the background worker)', () => {
  let store: SessionStore
  let now: number

  beforeEach(async () => {
    store = await openTestStore(':memory:')
    await prepare(store)
    await store.attachChangeLog()
    composeWorkspaceLedger(store, { now: () => now })
    now = Date.now()
  })

  afterEach(async () => {
    await store.close()
  })

  const start = async (i: Partial<Parameters<typeof startSignIn>[1]> = {}) =>
    await startSignIn(
      store,
      { ownerUserId: OWNER, type: 'anthropic.claude-login', machineId: MINE, ...i },
      { now },
    )

  /** The machine made (or found) the home: the sign-in terminal starts from the command's end. */
  const homeMade = async (attemptId: string, homeId: string, created = true) => {
    await endCommandAsMachine(
      store,
      homeEnsureCommandId(attemptId),
      { state: 'succeeded', result: { homeId, created } },
      now,
    )
    return (await store.credentialSignInAttempts.get(attemptId))?.sessionId as SessionId
  }

  const inTransaction = async <T>(fn: () => Promise<T>) => await store.transact(fn)
  const reported = async (inventory: Inventory, machineId: MachineId = MINE) =>
    await inTransaction(
      async () =>
        await signInInventoryReported(commandEndedContext(store), machineId, inventory, now),
    )
  const exited = async (sessionId: SessionId, code: number) =>
    await signInTerminalExited(commandEndedContext(store), sessionId, code, now)
  const due = async (attemptId: string) =>
    await inTransaction(
      async () => await signInAttemptDue(commandEndedContext(store), attemptId, now),
    )
  const job = async (attemptId: string) =>
    await store.database.jobs.get(store.workspaceId, SIGN_IN_EXPIRE_JOB.kind, attemptId)
  const removals = async () => await store.machineCommands.openOfKind(MINE, HOME_REMOVE_KIND)
  const ends = async () => await store.machineCommands.openOfKind(MINE, 'session.remove')

  describe('the start (acceptance 1)', () => {
    it('saves one attempt, one home.ensure and its deadline, and starts nothing on the machine yet', async () => {
      const started = await start({ label: 'Second Max' })
      expect(started.attemptId).toMatch(/^signin_/)
      const attempt = await store.credentialSignInAttempts.get(started.attemptId)
      expect(attempt).toMatchObject({
        credentialId: started.credentialId,
        renews: false,
        userId: OWNER,
        machineId: MINE,
        harness: 'claude-code',
        label: 'Second Max',
        state: 'ensuring-home',
        sessionId: null,
        homeId: null,
        expiresAt: now + SIGN_IN_TTL_MS,
      })
      const command = await store.machineCommands.get(homeEnsureCommandId(started.attemptId))
      expect(command).toMatchObject({
        kind: HOME_ENSURE_KIND,
        machineId: MINE,
        partition: `home:${MINE}:${homeOf(started.credentialId)}`,
        onBehalfOf: OWNER,
        startBy: now + HOME_ENSURE_START_BY_MS,
      })
      expect(JSON.parse(command?.bodyJson ?? 'null')).toEqual({
        attemptId: started.attemptId,
        homeId: homeOf(started.credentialId),
        harness: 'claude-code',
      })
      expect((await job(started.attemptId))?.dueAt).toBe(now + SIGN_IN_TTL_MS)
      expect(await signInStatus(store, started.attemptId, OWNER)).toEqual({
        state: 'waiting',
        machineId: MINE,
      })
      // Nothing exists while the person signs in.
      expect(await store.credentials.get(started.credentialId)).toBeUndefined()
    })

    it('the end of home.ensure starts the sign-in terminal from rows: its row and its run', async () => {
      const started = await start()
      const sessionId = await homeMade(started.attemptId, homeOf(started.credentialId))
      expect(sessionId).toBeTruthy()
      expect(await store.credentialSignInAttempts.get(started.attemptId)).toMatchObject({
        state: 'waiting-for-person',
        homeId: homeOf(started.credentialId),
        homeCreated: true,
      })
      const row = await store.sessions.getSession(sessionId)
      expect(row).toMatchObject({ agentKind: 'shell', machineId: MINE, ownerUserId: OWNER })
      const run = await store.machineCommands.get(runCommandId.forFirstStart(sessionId))
      expect(run?.kind).toBe('session.run')
      expect(JSON.parse(run?.bodyJson ?? 'null').wish.firstStart).toMatchObject({
        loginHarness: 'claude-code',
        loginHome: { credentialId: started.credentialId, homeId: homeOf(started.credentialId) },
      })
      expect(await signInStatus(store, started.attemptId, OWNER)).toEqual({
        state: 'waiting',
        machineId: MINE,
        terminalSessionId: sessionId,
      })
      // Another person cannot read the attempt.
      expect((await signInStatus(store, started.attemptId, OTHER)).state).toBe('failed')
    })

    it('a Codex login gets a Codex home, a Grok login a Grok home', async () => {
      const codex = await start({ type: 'openai.chatgpt-login' })
      const grok = await start({ type: 'xai.grok-login' })
      for (const [started, harness] of [
        [codex, 'codex'],
        [grok, 'grok'],
      ] as const) {
        const body = (await store.machineCommands.get(homeEnsureCommandId(started.attemptId)))
          ?.bodyJson
        expect(JSON.parse(body ?? 'null')).toMatchObject({
          harness,
          homeId: homeOf(started.credentialId, harness),
        })
      }
    })

    it('refuses a machine the credential was not sent to, a wrong type and another person’s credential, and saves nothing', async () => {
      const notAllowed = await refusalOf(start({ machineId: THEIRS }))
      expect(notAllowed.refusal).toBe('machine-not-allowed')
      expect(notAllowed.message).toBe("This credential's owner has not sent it to this machine.")
      expect((await refusalOf(start({ type: 'anthropic.api-key' }))).message).toMatch(
        /not added by signing in/,
      )
      const theirs = await store.credentials.insert({
        ownerUserId: OTHER,
        label: 'x',
        type: 'anthropic.claude-login',
      })
      expect((await refusalOf(start({ credentialId: theirs.id }))).code).toBe('not-found')
      expect(await store.machineCommands.openOfKind(MINE, HOME_ENSURE_KIND)).toEqual([])
      expect(await store.machineCommands.openOfKind(THEIRS, HOME_ENSURE_KIND)).toEqual([])
    })

    it('signs an existing credential in on a machine its owner sent it to', async () => {
      const existing = await store.credentials.insert({
        ownerUserId: OWNER,
        label: 'Max',
        type: 'anthropic.claude-login',
        identity: { fingerprint: FP_A, email: A },
      })
      await refusalOf(start({ machineId: THEIRS, credentialId: existing.id }))
      await store.credentials.allowMachine(existing.id, THEIRS, OWNER)
      const started = await start({ machineId: THEIRS, credentialId: existing.id })
      expect(started.credentialId).toBe(existing.id)
      expect(await store.credentialSignInAttempts.get(started.attemptId)).toMatchObject({
        renews: true,
        machineId: THEIRS,
      })
    })

    it('a machine that refuses commands refuses the start, and nothing is saved', async () => {
      await store.machines.revokeMachine(MINE)
      expect((await refusalOf(start())).code).toBe('not-found')
      expect(await store.credentialSignInAttempts.openOfMachine(MINE)).toEqual([])
    })
  })

  describe('one open attempt per credential (acceptance 5a)', () => {
    it('a second start while it is open answers it; on another machine it is refused; after its end a new attempt and a new home.ensure run', async () => {
      const existing = await store.credentials.insert({
        ownerUserId: OWNER,
        label: 'Max',
        type: 'anthropic.claude-login',
      })
      const first = await start({ credentialId: existing.id })
      expect(await start({ credentialId: existing.id })).toEqual(first)
      await store.credentials.allowMachine(existing.id, THEIRS, OWNER)
      expect(
        (await refusalOf(start({ machineId: THEIRS, credentialId: existing.id }))).message,
      ).toMatch(/already open on Laptop/)
      await cancelSignIn(store, first.attemptId, OWNER, { now })
      const second = await start({ credentialId: existing.id })
      expect(second.attemptId).not.toBe(first.attemptId)
      const command = await getMachineCommand(store, homeEnsureCommandId(second.attemptId))
      expect(command?.state).toBe('waiting')
      expect(await store.machineCommands.openOfKind(MINE, HOME_ENSURE_KIND)).toHaveLength(1)
    })

    it('two starts at once for one credential: one open attempt, both answers name it', async () => {
      const existing = await store.credentials.insert({
        ownerUserId: OWNER,
        label: 'Max',
        type: 'anthropic.claude-login',
      })
      const [one, two] = await Promise.all([
        start({ credentialId: existing.id }),
        start({ credentialId: existing.id }),
      ])
      expect(one).toEqual(two)
      expect(await store.credentialSignInAttempts.openOfMachine(MINE)).toHaveLength(1)
      expect(await store.machineCommands.openOfKind(MINE, HOME_ENSURE_KIND)).toHaveLength(1)
    })
  })

  describe('the home reports a login (acceptance 2, 5c)', () => {
    it('binds the credential in the report’s transaction and ends the terminal by its saved stop', async () => {
      const started = await start({ label: 'Second Max' })
      const home = homeOf(started.credentialId)
      const sessionId = await homeMade(started.attemptId, home)
      // A report without the login changes nothing.
      await reported(reporting('claude-code', home))
      expect((await signInStatus(store, started.attemptId, OWNER)).state).toBe('waiting')
      await reported(reporting('claude-code', home, { fingerprint: FP_A, email: A }))
      expect(await signInStatus(store, started.attemptId, OWNER)).toEqual({
        state: 'signed-in',
        credentialId: started.credentialId,
        label: 'Second Max',
        email: A,
        outcome: 'new',
      })
      expect(await store.credentials.get(started.credentialId)).toMatchObject({
        ownerUserId: OWNER,
        status: 'ok',
        identity: { fingerprint: FP_A, email: A },
      })
      expect(await store.credentials.listPlacements(started.credentialId)).toEqual([
        expect.objectContaining({ machineId: MINE, kind: 'home', homeId: home, state: 'present' }),
      ])
      // The terminal still ran: its row is tombstoned and the machine is told to end it.
      expect((await store.sessions.getSession(sessionId))?.deletedAt).toBeTruthy()
      expect(await ends()).toHaveLength(1)
      expect(JSON.parse((await ends())[0]?.bodyJson ?? 'null')).toMatchObject({
        sessionId,
        retire: { retiredAt: new Date(now).toISOString() },
      })
      // A success never removes the home.
      expect(await removals()).toEqual([])
      // The row is kept for 15 minutes, then the job deletes it.
      expect((await job(started.attemptId))?.dueAt).toBe(now + SIGN_IN_KEEP_MS)
    })

    it('a terminal that exited 0 waits for the report, pulled forward to 30 s, and asks for it', async () => {
      const started = await start()
      const home = homeOf(started.credentialId)
      const sessionId = await homeMade(started.attemptId, home)
      await exited(sessionId, 0)
      expect(await store.credentialSignInAttempts.get(started.attemptId)).toMatchObject({
        state: 'waiting-for-login-report',
        exitCode: 0,
        reason: SIGN_IN_SENTENCES.noReport,
        expiresAt: now + SIGN_IN_REPORT_WAIT_MS,
      })
      expect((await job(started.attemptId))?.dueAt).toBe(now + SIGN_IN_REPORT_WAIT_MS)
      expect(
        (await store.machineNudges.ofMachines([MINE])).some(
          (n) => n.topic === SIGN_IN_REPORT_NUDGE,
        ),
      ).toBe(true)
      await reported(reporting('claude-code', home, { fingerprint: FP_A, email: A }))
      expect((await signInStatus(store, started.attemptId, OWNER)).state).toBe('signed-in')
      // The terminal had exited: nothing to end.
      expect(await ends()).toEqual([])
    })

    it('exit 0 and no login within 30 s: the job fails it with the sentence and removes the home', async () => {
      const started = await start()
      const sessionId = await homeMade(started.attemptId, homeOf(started.credentialId))
      await exited(sessionId, 0)
      now += SIGN_IN_REPORT_WAIT_MS - 1
      expect(await due(started.attemptId)).toBe(now + 1)
      now += 1
      expect(await due(started.attemptId)).toBe(now + SIGN_IN_KEEP_MS)
      expect(await signInStatus(store, started.attemptId, OWNER)).toEqual({
        state: 'failed',
        reason: SIGN_IN_SENTENCES.noReport,
      })
      expect(await removals()).toHaveLength(1)
    })

    it('exit not 0: failed with the exit sentence, the home it made removed, the exited terminal left alone', async () => {
      const started = await start()
      const sessionId = await homeMade(started.attemptId, homeOf(started.credentialId))
      await exited(sessionId, 1)
      expect(await signInStatus(store, started.attemptId, OWNER)).toEqual({
        state: 'failed',
        reason: SIGN_IN_SENTENCES.exited(1),
      })
      const [removal] = await removals()
      expect(JSON.parse(removal?.bodyJson ?? 'null')).toEqual({
        homeId: homeOf(started.credentialId),
      })
      expect(removal?.partition).toBe(`home:${MINE}:${homeOf(started.credentialId)}`)
      expect(await ends()).toEqual([])
      expect(await store.credentials.listVisibleTo(OWNER)).toEqual([])
    })

    it('names the credential after the account when the person gave no name', async () => {
      const started = await start({ type: 'openai.chatgpt-login' })
      const home = homeOf(started.credentialId, 'codex')
      await homeMade(started.attemptId, home)
      await reported(reporting('codex', home, { fingerprint: FP_B, email: B }))
      expect((await store.credentials.get(started.credentialId))?.label).toBe(B)
    })
  })

  describe('signed in as another account (acceptance 3, review focus 5)', () => {
    it('attaches the home to the credential that account already has, and names it', async () => {
      const a = await store.credentials.insert({
        ownerUserId: OWNER,
        label: 'Account A',
        type: 'anthropic.claude-login',
        identity: { fingerprint: FP_A, email: A },
      })
      const b = await store.credentials.insert({
        ownerUserId: OWNER,
        label: 'Account B',
        type: 'anthropic.claude-login',
        identity: { fingerprint: FP_B, email: B },
      })
      const started = await start({ credentialId: a.id })
      await homeMade(started.attemptId, homeOf(a.id), false)
      await reported(reporting('claude-code', homeOf(a.id), { fingerprint: FP_B, email: B }))
      expect(await signInStatus(store, started.attemptId, OWNER)).toEqual({
        state: 'signed-in',
        credentialId: b.id,
        label: 'Account B',
        email: B,
        outcome: 'attached',
      })
      expect((await store.credentials.get(a.id))?.identity).toEqual({ fingerprint: FP_A, email: A })
    })

    it('gives the credential the account that signed in when none holds it, and says what it was', async () => {
      const a = await store.credentials.insert({
        ownerUserId: OWNER,
        label: 'Account A',
        type: 'anthropic.claude-login',
        identity: { fingerprint: FP_A, email: A },
      })
      const started = await start({ credentialId: a.id })
      await homeMade(started.attemptId, homeOf(a.id), false)
      await reported(reporting('claude-code', homeOf(a.id), { fingerprint: FP_B, email: B }))
      expect(await signInStatus(store, started.attemptId, OWNER)).toEqual({
        state: 'signed-in',
        credentialId: a.id,
        label: 'Account A',
        email: B,
        outcome: 'identity-changed',
        previousEmail: A,
      })
    })

    it('a new home that signed in as an account with a home there replaces it', async () => {
      const b = await store.credentials.insert({
        ownerUserId: OWNER,
        label: 'Account B',
        type: 'anthropic.claude-login',
        identity: { fingerprint: FP_B, email: B },
      })
      await store.credentials.recordPlacement({ credentialId: b.id, machineId: MINE, kind: 'home' })
      const started = await start()
      const home = homeOf(started.credentialId)
      await homeMade(started.attemptId, home)
      await reported(reporting('claude-code', home, { fingerprint: FP_B, email: B }))
      const [removal] = await removals()
      expect(removal?.id).toBe(`effect:sign-in-home-remove:${started.attemptId}-replaced:${MINE}`)
      expect(JSON.parse(removal?.bodyJson ?? 'null')).toEqual({ homeId: homeOf(b.id) })
    })
  })

  describe('cancelled, expired or abandoned (acceptance 4, 5)', () => {
    it('cancel ends it once: the terminal by its saved stop, the home it made removed, no credential', async () => {
      const started = await start()
      const home = homeOf(started.credentialId)
      const sessionId = await homeMade(started.attemptId, home)
      await cancelSignIn(store, started.attemptId, OWNER, { now })
      await cancelSignIn(store, started.attemptId, OWNER, { now: now + 1 })
      expect(await signInStatus(store, started.attemptId, OWNER)).toEqual({
        state: 'failed',
        reason: SIGN_IN_SENTENCES.cancelled,
      })
      expect(await removals()).toHaveLength(1)
      expect(await ends()).toHaveLength(1)
      expect((await store.sessions.getSession(sessionId))?.deletedAt).toBeTruthy()
      // A late report and a late exit change nothing.
      await reported(reporting('claude-code', home, { fingerprint: FP_A, email: A }))
      await exited(sessionId, 1)
      expect(await store.credentials.listVisibleTo(OWNER)).toEqual([])
      expect((await store.credentialSignInAttempts.get(started.attemptId))?.state).toBe('cancelled')
      // Another person's cancel is a refusal.
      expect((await refusalOf(cancelSignIn(store, started.attemptId, OTHER))).code).toBe(
        'not-found',
      )
    })

    it('never removes a home that already existed', async () => {
      const a = await store.credentials.insert({
        ownerUserId: OWNER,
        label: 'Account A',
        type: 'anthropic.claude-login',
        identity: { fingerprint: FP_A, email: A },
      })
      const started = await start({ credentialId: a.id })
      await homeMade(started.attemptId, homeOf(a.id), false)
      await cancelSignIn(store, started.attemptId, OWNER, { now })
      expect(await removals()).toEqual([])
    })

    it('a machine that is not connected: the attempt fails within 30 s with the sentence', async () => {
      const started = await start()
      await expireDueCommands(store, 10, { now: () => now + HOME_ENSURE_START_BY_MS - 1 })
      expect((await signInStatus(store, started.attemptId, OWNER)).state).toBe('waiting')
      await expireDueCommands(store, 10, { now: () => now + HOME_ENSURE_START_BY_MS + 1 })
      expect(await signInStatus(store, started.attemptId, OWNER)).toEqual({
        state: 'failed',
        reason: 'Laptop is not connected.',
      })
      expect(await removals()).toEqual([])
    })

    it('cancelled while the home is made: its command stops; a home made anyway is removed when the machine reports it', async () => {
      const started = await start()
      const id = homeEnsureCommandId(started.attemptId)
      // Handed over, then the machine is lost.
      await store.transact(async () => {
        const row = await store.machineCommands.get(id)
        await store.machineCommands.handOver({
          id,
          afterSeq: (row?.seq ?? 1) - 1,
          epoch: 1,
          bodyJson: row?.bodyJson ?? 'null',
          now,
        })
      })
      await cancelSignIn(store, started.attemptId, OWNER, { now })
      expect((await store.machineCommands.get(id))?.cancelRequested).toBe(true)
      // The machine comes back and reports it made the home before it heard the cancel.
      const ended = await store.transact(async () => {
        const row = await store.machineCommands.endReported(id, MINE, {
          state: 'succeeded',
          reason: null,
          resultJson: JSON.stringify({ homeId: homeOf(started.credentialId), created: true }),
          now,
        })
        if (!row) throw new Error('not ended')
        return row
      })
      const view = await getMachineCommand(store, ended.id)
      if (!view) throw new Error('no view')
      await store.transact(async () => await homeEnsureEnded(view, commandEndedContext(store), now))
      const [removal] = await removals()
      expect(removal?.id).toBe(`effect:sign-in-home-remove:${started.attemptId}:${MINE}`)
      // No terminal was started for a cancelled attempt.
      expect((await store.credentialSignInAttempts.get(started.attemptId))?.sessionId).toBeNull()
    })

    it('the job: early runs reschedule, the deadline expires it once, then the row is deleted', async () => {
      const started = await start()
      const sessionId = await homeMade(started.attemptId, homeOf(started.credentialId))
      expect(await due(started.attemptId)).toBe(now + SIGN_IN_TTL_MS)
      now += SIGN_IN_TTL_MS
      expect(await due(started.attemptId)).toBe(now + SIGN_IN_KEEP_MS)
      // The job running twice changes nothing.
      expect(await due(started.attemptId)).toBe(now + SIGN_IN_KEEP_MS)
      expect(await signInStatus(store, started.attemptId, OWNER)).toEqual({
        state: 'failed',
        reason: SIGN_IN_SENTENCES.notFinished,
      })
      expect((await store.credentialSignInAttempts.get(started.attemptId))?.state).toBe('expired')
      expect(await removals()).toHaveLength(1)
      expect(await ends()).toHaveLength(1)
      expect((await store.sessions.getSession(sessionId))?.deletedAt).toBeTruthy()
      // Readable for 15 minutes, then deleted by the job's later run.
      now += SIGN_IN_KEEP_MS - 1
      expect(await due(started.attemptId)).toBe(now + 1)
      expect(await store.credentialSignInAttempts.get(started.attemptId)).toBeDefined()
      now += 1
      expect(await due(started.attemptId)).toBeUndefined()
      expect(await store.credentialSignInAttempts.get(started.attemptId)).toBeUndefined()
      expect(await due(started.attemptId)).toBeUndefined()
    })
  })

  describe('B: the end handler with what it can expect', () => {
    it('the attempt row missing, and the same end twice, change nothing and throw nothing', async () => {
      const started = await start()
      const home = homeOf(started.credentialId)
      const sessionId = await homeMade(started.attemptId, home)
      await reported(reporting('claude-code', home, { fingerprint: FP_A, email: A }))
      const view = await getMachineCommand(store, homeEnsureCommandId(started.attemptId))
      if (!view) throw new Error('no view')
      // The same end again after the attempt succeeded: its home stays, no second terminal.
      await store.transact(async () => await homeEnsureEnded(view, commandEndedContext(store), now))
      expect(await removals()).toEqual([])
      expect((await store.credentialSignInAttempts.get(started.attemptId))?.sessionId).toBe(
        sessionId,
      )
      // The row deleted: a late end of a home it made removes it, once.
      now += SIGN_IN_KEEP_MS
      await due(started.attemptId)
      expect(await store.credentialSignInAttempts.get(started.attemptId)).toBeUndefined()
      await store.transact(async () => await homeEnsureEnded(view, commandEndedContext(store), now))
      await store.transact(async () => await homeEnsureEnded(view, commandEndedContext(store), now))
      expect(await removals()).toHaveLength(1)
    })

    it('a refused terminal start fails the attempt and leaves no session row; a refused removal is noted', async () => {
      const started = await start()
      await store.machines.revokeMachine(MINE)
      await endCommandAsMachine(
        store,
        homeEnsureCommandId(started.attemptId),
        { state: 'succeeded', result: { homeId: homeOf(started.credentialId), created: true } },
        now,
      )
      const status = await signInStatus(store, started.attemptId, OWNER)
      expect(status.state).toBe('failed')
      expect(status.state === 'failed' && status.reason).toMatch(
        /^The sign-in terminal could not be started/,
      )
      expect(status.state === 'failed' && status.reason).toMatch(
        /A home folder may remain on Laptop\.$/,
      )
      expect((await store.credentialSignInAttempts.get(started.attemptId))?.sessionId).toBeNull()
      expect(await store.sessions.sessionsOnMachine(MINE)).toEqual([])
    })

    it('a failed home.ensure fails the attempt with the machine’s words', async () => {
      const started = await start()
      await endCommandAsMachine(
        store,
        homeEnsureCommandId(started.attemptId),
        { state: 'failed', reason: 'ensure-failed', result: { error: 'disk full' } },
        now,
      )
      expect(await signInStatus(store, started.attemptId, OWNER)).toEqual({
        state: 'failed',
        reason: 'Laptop could not make a home for the login: disk full',
      })
      expect(await removals()).toEqual([])
    })
  })

  describe('5f: a login found in a home an open attempt owns', () => {
    it('is the attempt’s to bind, not a found login', async () => {
      const started = await start()
      const home = homeOf(started.credentialId)
      await homeMade(started.attemptId, home)
      const created = await recordFoundLogins(
        { store, now: () => now },
        MINE,
        reporting('claude-code', home, { fingerprint: FP_A, email: A }),
      )
      expect(created).toEqual([])
      expect(await store.credentials.listVisibleTo(OWNER)).toEqual([])
    })
  })

  it('6: no attempt row or command body or result holds a token, a code or a key', async () => {
    const started = await start({ label: 'Second Max' })
    const home = homeOf(started.credentialId)
    const sessionId = await homeMade(started.attemptId, home)
    await exited(sessionId, 0)
    await reported(reporting('claude-code', home, { fingerprint: FP_A, email: A }))
    const attempt = await store.credentialSignInAttempts.get(started.attemptId)
    const command = await store.machineCommands.get(homeEnsureCommandId(started.attemptId))
    const texts = [JSON.stringify(attempt), command?.bodyJson, command?.resultJson]
    for (const text of texts) {
      expect(text).toBeTruthy()
      expect(text).not.toMatch(/token|secret|password|api[_-]?key|refresh|bearer|sk-/i)
    }
    expect(Object.keys(JSON.parse(command?.bodyJson ?? '{}')).sort()).toEqual([
      'attemptId',
      'harness',
      'homeId',
    ])
    expect(Object.keys(JSON.parse(command?.resultJson ?? '{}')).sort()).toEqual([
      'created',
      'homeId',
    ])
  })
})

describe('A: started in an api process, finished in the machine process', () => {
  const registries: SessionRegistry[] = []
  const stores: SessionStore[] = []
  afterEach(async () => {
    for (const reg of registries.splice(0)) await reg.dispose()
    for (const store of stores.splice(0)) await store.close()
  })

  it('the machine process ends home.ensure and applies the inventory; the api process reads the row', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'sign-in-two-processes-')), 'podium.db')
    // THE API PROCESS: the data composition only (a ledger; no registry, no link, no runner).
    const api = await openTestStore(file)
    stores.push(api)
    await prepare(api)
    await testRecordWritingStores(api.database, {
      now: Date.now,
      effectExecutors: { get: () => undefined },
    }).store(api.workspaceId)
    const started = await startSignIn(api, {
      ownerUserId: OWNER,
      type: 'anthropic.claude-login',
      machineId: MINE,
    })
    const home = homeOf(started.credentialId)
    const id = homeEnsureCommandId(started.attemptId)

    // THE MACHINE PROCESS, started after the attempt was saved (a restart between).
    const machineStore = await openTestStore(file)
    stores.push(machineStore)
    const machine = await SessionRegistry.create(machineStore, undefined, { instanceId: 'default' })
    registries.push(machine)
    const { epoch } = await machineStore.machineCommands.heads(MINE, Date.now())
    await machineStore.transact(async () => {
      const row = await machineStore.machineCommands.get(id)
      await machineStore.machineCommands.handOver({
        id,
        afterSeq: (row?.seq ?? 1) - 1,
        epoch,
        bodyJson: row?.bodyJson ?? 'null',
        now: Date.now(),
      })
    })
    const result = { state: 'succeeded' as const, result: { homeId: home, created: true } }
    await reportBatchToServer(machine, MINE, [
      { kind: 'machineCommandResult', body: { epoch, id, ...result } },
    ])
    // The sign-in terminal was started by the end, in the machine process's transaction.
    const waiting = await signInStatus(api, started.attemptId, OWNER)
    expect(waiting).toMatchObject({ state: 'waiting', terminalSessionId: expect.any(String) })
    // A found-login pass in the machine process leaves the attempt's home to the attempt.
    expect(
      await recordFoundLogins(
        { store: machineStore, now: Date.now },
        MINE,
        reporting('claude-code', home, { fingerprint: FP_A, email: A }),
      ),
    ).toEqual([])
    await reportBatchToServer(machine, MINE, [
      {
        kind: 'machineInventory',
        body: reporting('claude-code', home, { fingerprint: FP_A, email: A }),
      },
    ])
    expect(await machine.machineReports.parked()).toEqual([])
    expect(await signInStatus(api, started.attemptId, OWNER)).toMatchObject({
      state: 'signed-in',
      credentialId: started.credentialId,
      outcome: 'new',
    })
  })
})
