/** Failure-only command records on both engines, through the real store and ledger (POD-8018). */
import { asSessionId, asUserId, firstAdminMemberId, type UserId } from '@podium/model'
import { sessionParkStatus } from '@podium/protocol/command-status'
import { SessionParkCommandBody } from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from '../command-principal'
import { effectRecordTarget } from '../modules/effects/sync-write'
import {
  announceEnded,
  commandEndedContext,
  createMachineCommand,
  createMachineCommandKinds,
  endCommandsOfDeletedMachine,
  getMachineCommand,
  type MachineCommandKinds,
  type MachineCommandView,
  machineCommandKinds,
} from '../modules/machine-commands'
import { commandStarted } from '../modules/machine-commands/command-status'
import { cancelOpenParks, orderPark } from '../modules/sessions/park-command'
import type { SessionStore } from '../store'
import { endCommandAsMachine } from '../test-support/machine-command-end'
import { openTestStore } from '../test-support/open-test-store'
import {
  type TestRecordWritingStores,
  testRecordWritingStores,
} from '../test-support/record-writing-stores'
import { seedSessionRow } from '../test-support/session-row-seed'
import { countStatements } from '../test-support/statement-count'

const SESSION = asSessionId('session-parked')
const TARGET = { kind: 'session', id: SESSION } as const
const T0 = Date.parse('2026-12-11T09:00:00.000Z')
const REASON = 'the session’s process did not confirm its end'
const BODY = { sessionId: SESSION, durableLabel: `podium-${SESSION}` }
let store: SessionStore
let writing: TestRecordWritingStores
let owner: UserId

beforeEach(async () => {
  store = await openTestStore(':memory:')
  owner = await firstAdminMemberId(store)
  await store.machines.upsertMachine({
    id: store.hostMachine!.id,
    name: 'build-box',
    hostname: 'build-box',
    tokenHash: 'test',
    ownerUserId: owner,
    assignment: { server: false, agentExecution: true },
  })
  await seedSessionRow(store, fixtureWriteScope(), {
    id: SESSION,
    ownerUserId: owner,
    agentKind: 'shell',
    cwd: '/r',
    title: 'Parked session',
    name: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: null,
    resumeValue: null,
    status: 'hibernated',
    exitCode: null,
    durableLabel: BODY.durableLabel,
    createdAt: new Date(T0).toISOString(),
    finalActivityAt: new Date(T0).toISOString(),
    lastResumedAt: null,
    archived: false,
    workState: null,
    machineId: store.hostMachine!.id,
  })
  // The composition every writing role has: no registry, session object, daemon link or runner.
  writing = testRecordWritingStores(store.database, {
    now: () => T0 + 1_000,
    effectExecutors: { get: () => undefined },
  })
  await writing.store(store.workspaceId)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await writing.close()
  await store.close()
})

const target = () => ({ ...BODY, machineId: store.hostMachine!.id })
const records = () => store.effects.listCommandRecords({ target: TARGET }, 100)
const effectChanges = async (after: number) =>
  (await store.sync.changesSince(after)).filter((row) => row.entity === 'effect')

async function park() {
  const command = await orderPark(store, target(), { now: T0 })
  if (!command) throw new Error('park refused')
  return command
}

async function handOver(command: MachineCommandView) {
  await store.machineCommands.handOver({
    id: command.id,
    afterSeq: command.seq - 1,
    epoch: 1,
    bodyJson: JSON.stringify(command.body),
    now: T0 + 1,
  })
}

async function loseHistory(command: MachineCommandView) {
  await store.transact(async () => {
    await handOver(command)
    const ended = await store.machineCommands.endSentOfMachine(
      command.machineId,
      'daemon-history-replaced',
      T0 + 2,
    )
    await announceEnded(commandEndedContext(store), ended)
  })
}

describe('the quiet path', () => {
  it('A1, A3: offline creation, hand-over and start create no record or feed row', async () => {
    const before = await store.sync.maxChangeSeq()
    const command = await park()
    expect(command.id.startsWith('park:')).toBe(true)
    expect(command.state).toBe('waiting')
    expect((await store.machineCommands.get(command.id))?.startBy).toBeNull()
    expect(await records()).toEqual([])
    await handOver(command)
    const row = (await store.machineCommands.get(command.id))!
    const start = await countStatements(store, () =>
      commandStarted(store, machineCommandKinds.get('session.park'), row),
    )
    expect(start.statements).toBe(0)
    expect(await records()).toEqual([])
    expect(await effectChanges(before)).toEqual([])
  })

  it.each([
    'succeeded',
    'skipped',
  ] as const)('A1: a %s park writes no effect row or feed row', async (state) => {
    const before = await store.sync.maxChangeSeq()
    const command = await park()
    await endCommandAsMachine(store, command.id, { state, result: { wasRunning: true } }, T0 + 2)
    expect((await getMachineCommand(store, command.id))?.state).toBe(state)
    expect(await records()).toEqual([])
    expect(await effectChanges(before)).toEqual([])
  })

  it('A1: a wake cancels the open park without an effect row or feed row', async () => {
    const before = await store.sync.maxChangeSeq()
    const command = await park()
    await cancelOpenParks(store, target())
    expect((await getMachineCommand(store, command.id))?.state).toBe('cancelled')
    expect(await records()).toEqual([])
    expect(await effectChanges(before)).toEqual([])
  })
})

describe('a park that ends in trouble', () => {
  it('A2: inserts one already-failed record, with its code, full text, machine and result', async () => {
    const command = await park()
    const before = await store.sync.maxChangeSeq()
    await endCommandAsMachine(
      store,
      command.id,
      {
        state: 'failed',
        reason: REASON,
        result: { wasRunning: true },
      },
      T0 + 2,
    )
    const [record] = await records()
    expect(record).toMatchObject({
      kind: 'session.park',
      target: TARGET,
      machineId: command.machineId,
      status: 'failed',
      revision: 1,
      startedAt: undefined,
      finishedAt: T0 + 1_000,
      result: { wasRunning: true },
      error: {
        code: 'failed',
        message: `build-box could not end the session's process: ${REASON}. It may still be running there. Resume the session and end it again, or end the process on the machine.`,
      },
    })
    const changes = await effectChanges(before)
    expect(changes).toHaveLength(1)
    expect(JSON.parse(changes[0]!.payload!)).toMatchObject({
      id: record!.id,
      effect: { status: 'failed', error: record!.error },
    })
  })

  it('A2: the command end, record and feed row roll back together', async () => {
    const command = await park()
    const before = await store.sync.maxChangeSeq()
    await expect(
      store.transact(async () => {
        await endCommandAsMachine(store, command.id, { state: 'failed', reason: REASON }, T0 + 2)
        expect(await records()).toHaveLength(1)
        expect(await effectChanges(before)).toHaveLength(1)
        throw new Error('rollback after park failure')
      }),
    ).rejects.toThrow('rollback after park failure')
    expect((await getMachineCommand(store, command.id))?.state).toBe('waiting')
    expect(await records()).toEqual([])
    expect(await effectChanges(before)).toEqual([])
  })

  it('A2: an unknown end creates one already-ended warning with its reason code', async () => {
    const command = await park()
    const before = await store.sync.maxChangeSeq()
    await loseHistory(command)
    expect(await records()).toMatchObject([
      {
        status: 'unknown',
        revision: 1,
        target: TARGET,
        machineId: command.machineId,
        error: {
          code: 'daemon-history-replaced',
          message:
            "build-box lost track of ending the session's process. It may still be running there.",
        },
      },
    ])
    expect(await effectChanges(before)).toHaveLength(1)
  })

  it('A3: a deleted machine ends a waiting park failed with machine-deleted', async () => {
    const command = await park()
    await store.transact(() => endCommandsOfDeletedMachine(store, command.machineId, T0 + 2))
    expect(await getMachineCommand(store, command.id)).toMatchObject({
      state: 'failed',
      reason: 'machine-deleted',
    })
    const [record] = await records()
    expect(record?.error?.code).toBe('machine-deleted')
    expect(record?.error?.message).toContain(
      'was removed from the workspace before it reported back',
    )
    expect(record?.error?.message).toContain('Resume the session and end it again')
  })

  it('A5: creation, cancellation and skipping keep a warning; a successful end removes it', async () => {
    const first = await park()
    await endCommandAsMachine(store, first.id, { state: 'failed', reason: REASON }, T0 + 2)
    const [warning] = await records()
    await park()
    expect(await records()).toHaveLength(1)
    await cancelOpenParks(store, target())
    expect(await records()).toHaveLength(1)
    const skipped = await park()
    await endCommandAsMachine(store, skipped.id, { state: 'skipped' }, T0 + 3)
    expect(await records()).toHaveLength(1)
    const success = await park()
    const before = await store.sync.maxChangeSeq()
    await endCommandAsMachine(store, success.id, { state: 'succeeded' }, T0 + 4)
    expect(await records()).toEqual([])
    expect((await store.effects.get(warning!.id))?.deletedAt).toBeDefined()
    expect(await effectChanges(before)).toMatchObject([{ entityId: warning!.id, op: 'remove' }])
  })

  it('A5: a later failure supersedes the older warning in its ending transaction', async () => {
    const first = await park()
    await endCommandAsMachine(store, first.id, { state: 'failed', reason: REASON }, T0 + 2)
    const [old] = await records()
    const next = await park()
    await loseHistory(next)
    const current = await records()
    expect(current).toHaveLength(1)
    expect(current[0]?.status).toBe('unknown')
    expect((await store.effects.get(old!.id))?.deletedAt).toBeDefined()
  })

  it('A2: the owner can act on the record by rows without machine access or a request declaration', async () => {
    const command = await park()
    await endCommandAsMachine(store, command.id, { state: 'failed', reason: REASON }, T0 + 2)
    const [row] = await records()
    const deps = {
      store,
      repo: store.effects,
      // A machine command's record: its kind's request decides, never an effect kind.
      effectKinds: { get: () => undefined },
      kindContext: () => {
        throw new Error('a machine command record asks no effect kind')
      },
      services: () => {
        throw new Error('a machine command record reads no service')
      },
    }
    const machineRead = vi.spyOn(store.machines, 'getMachine')
    expect(
      await effectRecordTarget(deps, row, userCommandPrincipal(store.workspaceId, owner, 'admin')),
    ).toBeDefined()
    expect(
      await effectRecordTarget(
        deps,
        row,
        userCommandPrincipal(store.workspaceId, asUserId('other-member'), 'admin'),
      ),
    ).toBeUndefined()
    expect(machineRead).not.toHaveBeenCalled()
    expect(machineCommandKinds.get('session.park')?.status?.request).toBeUndefined()
    expect(sessionParkStatus.cancel).toBe('never')
  })
})

describe('record options', () => {
  it.each([
    'succeeded',
    'failed',
    'skipped',
    'unknown',
  ] as const)('A6: an access stop ending %s creates no record and does not clear a warning', async (state) => {
    const first = await park()
    await endCommandAsMachine(store, first.id, { state: 'failed', reason: REASON }, T0 + 2)
    const [warning] = await records()
    const before = await store.sync.maxChangeSeq()
    const { command } = await createMachineCommand(store, {
      id: 'access-stop',
      kind: 'session.park',
      partition: `session:${SESSION}`,
      machineId: first.machineId,
      body: { ...BODY, stop: { for: { member: owner } } },
    })
    if (state === 'unknown') await loseHistory(command)
    else await endCommandAsMachine(store, command.id, { state, reason: REASON }, T0 + 3)
    expect((await records()).map((row) => row.id)).toEqual([warning!.id])
    expect(await effectChanges(before)).toEqual([])
  })

  it('about can suppress an always-recorded command at creation, start and end too', async () => {
    const kinds = createMachineCommandKinds()
    kinds.define({
      kind: 'session.park',
      schema: SessionParkCommandBody,
      status: {
        view: sessionParkStatus,
        about: () => undefined,
        supersede: true,
      },
    })
    const before = await store.sync.maxChangeSeq()
    const created = await createMachineCommand(
      store,
      {
        effectId: 'eff_no-target',
        kind: 'session.park',
        partition: `session:${SESSION}`,
        machineId: store.hostMachine!.id,
        body: BODY,
      },
      { kinds },
    )
    expect(created.effectId).toBeUndefined()
    await handOver(created.command)
    await commandStarted(
      store,
      kinds.get('session.park'),
      (await store.machineCommands.get(created.command.id))!,
    )
    await mappedEnd(created.command, kinds)
    expect(await records()).toEqual([])
    expect(await effectChanges(before)).toEqual([])
  })

  it.each([
    'shortfall',
    'ended',
  ] as const)('trouble is decided after the declaration’s %s mapping', async (mapping) => {
    const kinds = createMachineCommandKinds()
    kinds.define({
      kind: 'session.park',
      schema: SessionParkCommandBody,
      status: {
        record: 'on-trouble',
        view: {
          ...sessionParkStatus,
          ...(mapping === 'shortfall' ? { shortfall: () => 'machine-deleted' } : {}),
        },
        about: () => TARGET,
        ...(mapping === 'ended'
          ? {
              ended: async () => ({
                state: 'failed' as const,
                reason: 'machine-deleted',
                result: undefined,
              }),
            }
          : {}),
      },
    })
    const { command } = await createMachineCommand(
      store,
      {
        id: 'mapped',
        kind: 'session.park',
        partition: `session:${SESSION}`,
        machineId: store.hostMachine!.id,
        body: BODY,
      },
      { kinds },
    )
    await mappedEnd(command, kinds)
    expect(await records()).toMatchObject([
      { status: 'failed', error: { code: 'machine-deleted' } },
    ])
  })
})

async function mappedEnd(command: MachineCommandView, kinds: MachineCommandKinds) {
  await store.transact(async () => {
    await handOver(command)
    const row = await store.machineCommands.endReported(command.id, command.machineId, {
      state: 'succeeded',
      reason: null,
      resultJson: null,
      now: T0 + 2,
    })
    expect(row).toBeDefined()
    await announceEnded(commandEndedContext(store), [row!], kinds)
  })
}
