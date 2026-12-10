/**
 * A LOGIN SWITCH IS SAVED ON THE SESSION AND PLACED BY ITS NEXT START (POD-8118).
 *
 * The roles are played apart, over one workspace store:
 * - THE API ROLE: the store with its data composition's ledger (`composeWorkspaceLedger`, what
 *   `composeData` composes) and the switch request (`switchSessionCredential`): no registry, no
 *   session object, no machine link, no machine command service. The machine is never asked.
 * - THE RUN'S END: `endSessionRun` in the transaction that ended the command, as every role
 *   calls it (`onCommandEnded('session.run')`, registered at module load).
 * - THE BACKGROUND WORKER: the expiry job, with no machine command service.
 * - THE MACHINE ROLE'S TURN END: `CredentialHealth.onTurnBoundary`, which reads the saved switch
 *   from the row (a switch an api process saved restarts the session there).
 *
 * The hand-over that reads the column and the daemon's placement are driven end to end in
 * `session-credential-switch.test.ts`.
 */
import {
  asMachineId,
  asSessionId,
  type CredentialId,
  firstAdminMemberId,
  type SessionId,
  type UserId,
} from '@podium/model'
import type { SessionRunCommandBody } from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { composeWorkspaceLedger, type LedgerComposition } from '../../ledger-composition'
import type { SessionStore } from '../../store'
import { runJobNow } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { CredentialHealth, type CredentialSessionPort } from '../credentials/health'
import { sealCredentialSecret } from '../credentials/vault'
import { createJobKinds } from '../jobs/kinds'
import {
  commandEndedContext,
  MACHINE_COMMAND_EXPIRE_JOB,
  type MachineCommandView,
  machineCommandKinds,
  viewOfRow,
} from '../machine-commands'
import { defineMachineCommandSweepJobs } from '../machine-commands/sweep-job-kinds'
import { conversationMoveJson, parseConversationMove } from './conversation-move'
import { SESSION_RUN_KIND, sessionPartition } from './run-command'
import { endSessionRun } from './run-end'
import { switchSessionCredential } from './switch-credential'

const M = asMachineId('m-8118')
const S = asSessionId('ses-8118')
const PLAN_PROVIDER = 'podium_chatgpt_plan'

interface Harness {
  store: SessionStore
  ledger: LedgerComposition
  admin: UserId
  keyA: CredentialId
  keyB: CredentialId
  plan: CredentialId
}

let h: Harness

async function credential(
  store: SessionStore,
  admin: UserId,
  type: 'openai.api-key' | 'openai.chatgpt-plan',
  label: string,
): Promise<CredentialId> {
  const record = await store.credentials.insert({ ownerUserId: admin, label, type })
  expect(await sealCredentialSecret(store, record, 'sk-FAKE-8118', 0)).toBe(1)
  return record.id
}

async function seedSession(
  store: SessionStore,
  admin: UserId,
  credentialId: CredentialId,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await store.sessions.insertSession(fixtureWriteScope(), {
    id: S,
    ownerUserId: admin,
    agentKind: 'codex',
    requestedDriverId: 'codex-app-server',
    credentialId,
    cwd: '/work',
    title: 'Work',
    name: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: 'codex-thread',
    resumeValue: 'thread-8118',
    status: 'hibernated',
    exitCode: null,
    durableLabel: 'ses-8118-label',
    createdAt: '2026-12-10T00:00:00.000Z',
    lastActiveAt: '2026-12-10T00:00:00.000Z',
    lastResumedAt: null,
    machineId: M,
    archived: false,
    workState: null,
    ...extra,
  } as never)
}

beforeEach(async () => {
  const store = await openTestStore(':memory:')
  const admin = firstAdminMemberId()
  await store.machines.upsertMachine({
    id: M,
    name: 'build-box',
    hostname: 'build-box',
    tokenHash: 'token-8118',
    ownerUserId: admin,
    assignment: { server: false, agentExecution: true },
  })
  await store.attachChangeLog()
  const { ledger } = composeWorkspaceLedger(store, { now: Date.now })
  const keyA = await credential(store, admin, 'openai.api-key', 'Key A')
  const keyB = await credential(store, admin, 'openai.api-key', 'Key B')
  const plan = await credential(store, admin, 'openai.chatgpt-plan', 'Plan')
  await seedSession(store, admin, keyA)
  h = { store, ledger, admin, keyA, keyB, plan }
})

afterEach(async () => {
  await h.store.close()
})

/** The switch as an api process serves it: rows and a writer, nothing else. */
const switchTo = async (
  credentialId: CredentialId | null,
  whenBusy: 'wait' | 'interrupt' = 'wait',
) =>
  await switchSessionCredential(
    { store: h.store, writer: h.ledger.writes.system('sessions.lifecycle') },
    { sessionId: S, credentialId, whenBusy },
    h.admin,
  )

const row = async () => (await h.store.sessions.getSession(S))!
const moveText = async () => (await row()).pendingConversationMoveJson
const commandsOf = async (kind: string) =>
  (await h.store.machineCommands.waitingAbove(M, 0, 64)).filter((r) => r.kind === kind)
const nothingParked = async () => expect(await h.store.machineReports.parkedAll(10)).toEqual([])

/** Make the row live, between turns or in one, as the machine's reports leave it. */
async function running(phase: 'idle' | 'working'): Promise<void> {
  await h.ledger.writes.system('sessions.daemon').commit({
    write: async (scope) =>
      await h.store.sessions.updateColumns(scope, S, {
        status: 'live',
        agentStateJson: JSON.stringify({
          phase,
          since: '2026-12-10T00:00:01.000Z',
          workingMsTotal: 0,
          nativeSubagentCount: 0,
        }),
      }),
  })
}

/** A run of the session, ended `state`, whose plan carried `move` (as the hand-over made it). */
function endedRun(
  state: MachineCommandView['state'],
  move: { fromAccount: string; modelProvider?: string } | undefined,
  sessionId: SessionId = S,
): MachineCommandView {
  const body: SessionRunCommandBody = {
    sessionId,
    wish: { origin: 'request' },
    setup: {
      spawn: {
        sessionId,
        durableLabel: 'ses-8118-label',
        agentKind: 'codex',
        cwd: '/work',
        geometry: { cols: 80, rows: 24 },
        resume: { kind: 'codex-thread', value: 'thread-8118' },
      },
      credential: { credentialId: h.plan, delivery: 'env', homeId: 'default' },
      conversation: {
        sessionId,
        agentKind: 'codex',
        resume: { kind: 'codex-thread', value: 'thread-8118' },
        toHomeId: 'default',
        toDelivery: 'env',
        account: h.plan,
        ...(move ? { fromAccount: move.fromAccount } : {}),
        ...(move?.modelProvider ? { modelProvider: move.modelProvider } : {}),
      },
      priorStatus: 'hibernated',
    },
  }
  return {
    id: `session-run:${sessionId}:ended`,
    machineId: M,
    seq: 1,
    kind: SESSION_RUN_KIND,
    partition: sessionPartition(sessionId),
    body,
    onBehalfOf: null,
    state,
    reason: state === 'succeeded' ? null : state,
    result: state === 'succeeded' ? { cwd: '/work' } : {},
    cancelRequested: false,
    handedOver: state !== 'expired',
    createdAt: 0,
    endedAt: 1,
  } as unknown as MachineCommandView
}

const end = async (view: MachineCommandView) =>
  await h.store.transact(async () => await endSessionRun(view, commandEndedContext(h.store)))

describe('the switch (api role, rows only)', () => {
  it('1, 2, 5: a stopped session: the credential and the move on the row, in one change; no command, no machine', async () => {
    // No machine link, no service, no session object: the machine is "offline" by construction.
    expect(await switchTo(h.plan)).toEqual({ continuedAs: 'next-wake' })
    const saved = await row()
    expect(saved.credentialId).toBe(h.plan)
    // One spelling: the text the run's end compares.
    expect(saved.pendingConversationMoveJson).toBe(
      conversationMoveJson({
        fromAccount: h.keyA,
        toAccount: h.plan,
        modelProvider: PLAN_PROVIDER,
      }),
    )
    expect(await h.store.machineCommands.waitingAbove(M, 0, 64)).toEqual([])
    const events = (await h.store.settingsAudit.list(10)).filter(
      (e) => e.command === 'credentials.switch',
    )
    expect(events).toHaveLength(1)
    expect(JSON.stringify(events[0])).toContain(`from ${h.keyA} to ${h.plan} (next-wake)`)
  })

  it('3: two switches before a start keep the first account; the provider is from it to the last login', async () => {
    // A key → another key: the same provider, nothing to record.
    await switchTo(h.keyB)
    expect(parseConversationMove(await moveText())).toEqual({
      fromAccount: h.keyA,
      toAccount: h.keyB,
    })
    // → the plan: still from the first key, and now the plan's provider.
    await switchTo(h.plan)
    expect(await moveText()).toBe(
      conversationMoveJson({
        fromAccount: h.keyA,
        toAccount: h.plan,
        modelProvider: PLAN_PROVIDER,
      }),
    )
    // → the second key: still from the first key; key to key needs no provider.
    await switchTo(h.keyB)
    expect(await moveText()).toBe(conversationMoveJson({ fromAccount: h.keyA, toAccount: h.keyB }))
    expect((await row()).credentialId).toBe(h.keyB)
  })

  it('4: a switch back to the first login clears the move: nothing to move', async () => {
    await switchTo(h.plan)
    await switchTo(h.keyB)
    expect(await moveText()).toBeDefined()
    await switchTo(h.keyA)
    expect(await moveText()).toBeUndefined()
    expect((await row()).credentialId).toBe(h.keyA)
  })

  it('the credential it already runs on: nothing written, nothing recorded', async () => {
    expect(await switchTo(h.keyA)).toEqual({ continuedAs: 'next-wake' })
    expect(await moveText()).toBeUndefined()
    expect(
      (await h.store.settingsAudit.list(10)).filter((e) => e.command === 'credentials.switch'),
    ).toEqual([])
  })

  it('a harness with no conversation in a home, or a session with nothing to resume, saves no move', async () => {
    await h.ledger.writes.system('sessions.daemon').commit({
      write: async (scope) =>
        await h.store.sessions.updateColumns(scope, S, { resumeKind: null, resumeValue: null }),
    })
    await switchTo(h.plan)
    expect((await row()).credentialId).toBe(h.plan)
    expect(await moveText()).toBeUndefined()
  })

  it('1a: between turns: the restart is created in the same transaction, an ordinary run', async () => {
    await running('idle')
    expect(await switchTo(h.plan)).toEqual({ continuedAs: 'resume' })
    const [restart] = await commandsOf(SESSION_RUN_KIND)
    expect(restart).toBeDefined()
    expect((viewOfRow(restart!).body as SessionRunCommandBody).wish).toEqual({
      origin: 'request',
      replace: true,
    })
    expect(await moveText()).toBeDefined()
  })

  it('4a: in a turn: no restart of its own (the turn end restarts it from the row); interrupt stops the turn', async () => {
    await running('working')
    expect(await switchTo(h.plan)).toEqual({ continuedAs: 'resume', waitingForTurnEnd: true })
    expect(await commandsOf(SESSION_RUN_KIND)).toEqual([])
    expect(await commandsOf('session.interrupt')).toEqual([])
    await switchTo(h.keyB, 'interrupt')
    expect(await commandsOf('session.interrupt')).toHaveLength(1)
    expect(await commandsOf(SESSION_RUN_KIND)).toEqual([])
  })

  it('4a: the machine role’s turn end reads the switch an api process saved, and restarts', async () => {
    await running('working')
    await switchTo(h.plan)
    const restarts: string[] = []
    const sessions: CredentialSessionPort = {
      liveSessionIds: async () => [S],
      standing: async () => 'between-turns',
      restartWithResume: async (sessionId) => {
        restarts.push(sessionId)
        return { ok: true }
      },
      conversationMovePending: async (sessionId) =>
        (await h.store.sessions.getSession(sessionId))?.pendingConversationMoveJson !== undefined,
      accessOf: async () => ({ ok: true }),
      inputReleased: () => {},
    }
    // A new process: nothing in memory but its store.
    const health = new CredentialHealth({ store: h.store, sessions, now: Date.now } as never)
    await health.onTurnBoundary(S, h.plan)
    expect(restarts).toEqual([S])
    // No switch saved: the turn end restarts nothing.
    await h.ledger.writes.system('sessions.lifecycle').commit({
      write: async (scope) =>
        await h.store.sessions.updateColumns(scope, S, { pendingConversationMoveJson: null }),
    })
    await health.onTurnBoundary(S, h.plan)
    expect(restarts).toEqual([S])
  })
})

describe('the run’s end clears what it placed (3 of the design)', () => {
  it('1: a succeeded run that carried the saved move clears it', async () => {
    await switchTo(h.plan)
    await end(endedRun('succeeded', { fromAccount: h.keyA, modelProvider: PLAN_PROVIDER }))
    expect(await moveText()).toBeUndefined()
    await nothingParked()
  })

  it('4: a failed, unknown, cancelled or expired run keeps the switch; one that carried none leaves it', async () => {
    await switchTo(h.plan)
    const saved = await moveText()
    for (const state of ['failed', 'unknown', 'cancelled', 'expired'] as const) {
      await end(endedRun(state, { fromAccount: h.keyA, modelProvider: PLAN_PROVIDER }))
      expect(await moveText()).toBe(saved)
    }
    // A run that carried no move (the column was empty at its hand-over) clears nothing.
    await end(endedRun('succeeded', undefined))
    expect(await moveText()).toBe(saved)
    await nothingParked()
  })

  it('4: a switch saved during the run stays, moved on to the account the run placed the conversation for', async () => {
    // The run carried Key A → the plan; Key B was chosen while it ran.
    await switchTo(h.plan)
    await switchTo(h.keyB)
    expect(await moveText()).toBe(conversationMoveJson({ fromAccount: h.keyA, toAccount: h.keyB }))
    await end(endedRun('succeeded', { fromAccount: h.keyA, modelProvider: PLAN_PROVIDER }))
    // The conversation is under the plan now: from there to Key B, back to the OpenAI provider.
    expect(await moveText()).toBe(
      conversationMoveJson({ fromAccount: h.plan, toAccount: h.keyB, modelProvider: 'openai' }),
    )
    // Back to the plan: nothing to move.
    await switchTo(h.plan)
    expect(await moveText()).toBeUndefined()
    await nothingParked()
  })

  it('B: the row it serves is missing, or deleted meanwhile; the same end twice: nothing thrown', async () => {
    await expect(
      end(endedRun('succeeded', { fromAccount: h.keyA }, asSessionId('ses-gone'))),
    ).resolves.toBeUndefined()
    await switchTo(h.plan)
    const view = endedRun('succeeded', { fromAccount: h.keyA, modelProvider: PLAN_PROVIDER })
    await end(view)
    await expect(end(view)).resolves.toBeUndefined()
    expect(await moveText()).toBeUndefined()
    await h.ledger.writes.system('sessions.lifecycle').commit({
      write: async (scope) =>
        await h.store.sessions.softDeleteSessions(
          scope,
          [S],
          '2026-12-10T01:00:00.000Z',
          'standalone',
        ),
    })
    await expect(end(view)).resolves.toBeUndefined()
    await nothingParked()
  })

  it('B, C: the background worker’s expiry leaves a restart waiting for its machine, and the move with it', async () => {
    await running('idle')
    await switchTo(h.plan)
    const [restart] = await commandsOf(SESSION_RUN_KIND)
    // A run has no latest start: before the hand-over it waits for its machine, however long.
    const jobs = createJobKinds()
    defineMachineCommandSweepJobs(jobs, { now: () => Date.now() + 30 * 24 * 3_600_000 })
    await runJobNow(h.store.database, jobs, {
      kind: MACHINE_COMMAND_EXPIRE_JOB.kind,
      workspace: h.store.workspaceId,
    })
    expect((await h.store.machineCommands.get(restart!.id))?.state).toBe('waiting')
    expect(await moveText()).toBeDefined()
    await nothingParked()
  })
})

describe('every role knows the run (A)', () => {
  it('session.run is defined with its end handler wherever the ledger composition is loaded', () => {
    expect(machineCommandKinds.get(SESSION_RUN_KIND)).toBeDefined()
    expect(machineCommandKinds.endedHandlers(SESSION_RUN_KIND).length).toBeGreaterThan(0)
  })
})
