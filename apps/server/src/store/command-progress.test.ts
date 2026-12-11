/**
 * The steps of a running machine command on its effect record (POD-8017), on both engines,
 * through the real store and ledger: each new step of a running record moves its `stage` with
 * one change-log row; a step of a record that does not run, of another machine, or the step it
 * is at changes nothing; a command no record asked for is not looked up. The kind is a test
 * kind with declared steps; no real kind declares steps yet.
 */
import { firstAdminMemberId } from '@podium/model'
import { type AnyCommandStatus, worktreeFreeStatus } from '@podium/protocol/command-status'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  announceEnded,
  commandEndedContext,
  createMachineCommand,
  createMachineCommandKinds,
  effectIdOfCommand,
  type MachineCommandKinds,
  type MachineCommandView,
} from '../modules/machine-commands'
import { commandProgressed, commandStarted } from '../modules/machine-commands/command-status'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import {
  type TestRecordWritingStores,
  testRecordWritingStores,
} from '../test-support/record-writing-stores'
import { countStatements } from '../test-support/statement-count'

const ISSUE = { kind: 'issue', id: 'iss_steps' } as const
const T0 = Date.parse('2026-12-11T12:00:00.000Z')

/** A test kind's status, with three declared steps. */
const steppedStatus: AnyCommandStatus = {
  ...worktreeFreeStatus,
  stages: {
    downloading: 'Downloading the installer',
    installing: 'Installing',
    verifying: 'Checking the installed version',
  },
}

let store: SessionStore
let writing: TestRecordWritingStores
let kinds: MachineCommandKinds

beforeEach(async () => {
  store = await openTestStore(':memory:')
  const owner = await firstAdminMemberId(store)
  await store.machines.upsertMachine({
    id: store.hostMachine!.id,
    name: 'build-box',
    hostname: 'build-box',
    tokenHash: 'test',
    ownerUserId: owner,
    assignment: { server: false, agentExecution: true },
  })
  writing = testRecordWritingStores(store.database, {
    now: () => T0 + 1_000,
    effectExecutors: { get: () => undefined },
  })
  await writing.store(store.workspaceId)
  kinds = createMachineCommandKinds()
  kinds.define({
    kind: 'worktree.free',
    schema: z.object({ issueId: z.string() }),
    status: { view: steppedStatus, about: () => ISSUE },
  })
})

afterEach(async () => {
  await writing.close()
  await store.close()
})

const effectChanges = async (after: number, effectId: string) =>
  (await store.sync.changesSince(after)).filter(
    (row) => row.entity === 'effect' && row.entityId === effectId,
  )

async function created(): Promise<MachineCommandView> {
  const { command } = await createMachineCommand(
    store,
    {
      kind: 'worktree.free',
      partition: `issue:${ISSUE.id}`,
      machineId: store.hostMachine!.id,
      body: { issueId: ISSUE.id },
    },
    { kinds, now: T0 },
  )
  return command
}

/** Handed over, and started as the machine's start report does. */
async function running(): Promise<{ command: MachineCommandView; effectId: string }> {
  const command = await created()
  await store.machineCommands.handOver({
    id: command.id,
    afterSeq: command.seq - 1,
    epoch: 0,
    bodyJson: JSON.stringify(command.body),
    now: T0 + 1,
  })
  const row = await store.machineCommands.startReported(command.id, command.machineId, T0 + 2)
  await commandStarted(store, kinds.get('worktree.free'), row!)
  const effectId = effectIdOfCommand(command.id)!
  expect((await store.effects.get(effectId))?.status).toBe('running')
  return { command, effectId }
}

describe('the step of a running command (POD-8017)', () => {
  it('three steps move the record three times, one change-log row each', async () => {
    const { command, effectId } = await running()
    const before = await store.sync.maxChangeSeq()
    for (const stage of ['downloading', 'installing', 'verifying']) {
      await commandProgressed(store, command.machineId, command.id, stage)
      expect((await store.effects.get(effectId))?.stage).toBe(stage)
    }
    expect(await effectChanges(before, effectId)).toHaveLength(3)
  })

  it('the step it is at already changes nothing', async () => {
    const { command, effectId } = await running()
    await commandProgressed(store, command.machineId, command.id, 'downloading')
    const revision = (await store.effects.get(effectId))?.revision
    const before = await store.sync.maxChangeSeq()
    await commandProgressed(store, command.machineId, command.id, 'downloading')
    expect((await store.effects.get(effectId))?.revision).toBe(revision)
    expect(await effectChanges(before, effectId)).toEqual([])
  })

  it('a step of a record that waits, has ended, or is another machine’s changes nothing', async () => {
    const waiting = await created()
    const waitingId = effectIdOfCommand(waiting.id)!
    const before = await store.sync.maxChangeSeq()
    await commandProgressed(store, waiting.machineId, waiting.id, 'downloading')
    expect((await store.effects.get(waitingId))?.stage).toBeUndefined()
    expect(await effectChanges(before, waitingId)).toEqual([])

    const { command, effectId } = await running()
    const other = 'machine-other' as typeof command.machineId
    const atOther = await store.sync.maxChangeSeq()
    await commandProgressed(store, other, command.id, 'downloading')
    expect((await store.effects.get(effectId))?.stage).toBeUndefined()
    expect(await effectChanges(atOther, effectId)).toEqual([])

    await store.transact(async () => {
      const ended = await store.machineCommands.endReported(command.id, command.machineId, {
        state: 'succeeded',
        reason: null,
        resultJson: null,
        now: T0 + 3,
      })
      await announceEnded(commandEndedContext(store), [ended!], kinds)
    })
    expect((await store.effects.get(effectId))?.status).toBe('succeeded')
    const afterEnd = await store.sync.maxChangeSeq()
    // A step that arrives after the result.
    await commandProgressed(store, command.machineId, command.id, 'verifying')
    expect((await store.effects.get(effectId))?.stage).toBeUndefined()
    expect(await effectChanges(afterEnd, effectId)).toEqual([])
  })

  it('a step of a command no record asked for runs no statement', async () => {
    const probe = await countStatements(store, () =>
      commandProgressed(store, store.hostMachine!.id, 'park:ses_one:1', 'downloading'),
    )
    expect(probe.statements).toBe(0)
  })
})
