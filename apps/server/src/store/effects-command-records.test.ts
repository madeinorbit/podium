/**
 * The effect records of machine commands, in the repository (POD-8015), on both engines: the
 * machine they are handed to, their start, a cancel flag that never ends them, the removal of a
 * kind's older ended records on a target, and the lists the command line app reads. The effect
 * runner's reads skip them.
 */
import { asMachineId, type EffectStatus } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import { countStatements } from '../test-support/statement-count'

const M1 = asMachineId('machine-one')
const M2 = asMachineId('machine-two')
const ISSUE = { kind: 'issue', id: 'iss_one' } as const
const T0 = Date.parse('2026-12-09T08:00:00.000Z')

let store: SessionStore
beforeEach(async () => {
  store = await openTestStore(':memory:')
})
afterEach(async () => {
  await store.close()
})

const scope = fixtureWriteScope()

const insert = async (
  id: string,
  opts: { machineId?: typeof M1; target?: typeof ISSUE; at?: number; kind?: string } = {},
) =>
  await store.effects.insert(
    scope,
    {
      id,
      kind: opts.kind ?? 'worktree.free',
      target: opts.target ?? ISSUE,
      input: { issueId: ISSUE.id },
      deadlineAt: undefined,
      createdBy: null,
      ...(opts.machineId === undefined ? {} : { machineId: opts.machineId }),
    },
    opts.at ?? T0,
  )

const end = async (id: string, to: EffectStatus, at: number) =>
  await store.effects.settle(scope, id, to, {}, at)

describe('a machine command’s record', () => {
  it('shows how far a clone is, writes nothing for the same reading, and leaves other results alone', async () => {
    await insert('clone', { machineId: M1, kind: 'repo.clone' })
    await insert('free', { machineId: M1 })
    for (const id of ['clone', 'free']) await store.effects.claimCommand(scope, id, T0)
    const stage = async (id: string, percent?: number) =>
      await store.effects.stageCommand(scope, id, M1, 'fetching', T0 + 1, percent)
    expect(JSON.parse((await stage('clone', 10))?.resultJson ?? 'null')).toEqual({ percent: 10 })
    expect(await stage('clone', 10)).toBeUndefined()
    expect(JSON.parse((await stage('clone', 45))?.resultJson ?? 'null')).toEqual({ percent: 45 })
    expect((await stage('clone'))?.resultJson).toBeNull()
    expect(await stage('free', 10)).toMatchObject({ stage: 'fetching', resultJson: null })
  })

  it('inserts a trouble record already ended in one statement, without a pending move', async () => {
    const inserted = await countStatements(store, () =>
      store.effects.insertEndedCommand(
        scope,
        {
          id: 'trouble',
          kind: 'session.park',
          target: { kind: 'session', id: 'ses_one' },
          input: {},
          deadlineAt: undefined,
          createdBy: null,
          machineId: M1,
        },
        {
          status: 'failed',
          settlement: {
            error: { code: 'machine-deleted', message: 'The machine was removed.' },
            result: { wasRunning: true },
          },
        },
        T0,
      ),
    )
    expect(inserted.statements).toBe(1)
    expect(inserted.result).toMatchObject({
      status: 'failed',
      revision: 1,
      startedAt: undefined,
      finishedAt: T0,
      machineId: M1,
      error: { code: 'machine-deleted', message: 'The machine was removed.' },
      result: { wasRunning: true },
    })
  })

  it('keeps its machine, and starts only when it is a command’s record', async () => {
    expect((await insert('cmd', { machineId: M1 })).machineId).toBe(M1)
    expect((await insert('server')).machineId).toBeUndefined()
    expect((await store.effects.claimCommand(scope, 'cmd', T0 + 1))?.status).toBe('running')
    expect(await store.effects.claimCommand(scope, 'cmd', T0 + 2)).toBeUndefined()
    expect(await store.effects.claimCommand(scope, 'server', T0 + 2)).toBeUndefined()
    expect((await store.effects.get('server'))?.status).toBe('pending')
  })

  it('a cancel flags it once and leaves its status to its command', async () => {
    await insert('cmd', { machineId: M1 })
    const flagged = await store.effects.flagCancelCommand(scope, 'cmd', T0 + 1)
    expect(flagged).toMatchObject({ status: 'pending', cancelRequested: true })
    expect(await store.effects.flagCancelCommand(scope, 'cmd', T0 + 2)).toBeUndefined()
    await end('cmd', 'cancelled', T0 + 3)
    expect(await store.effects.flagCancelCommand(scope, 'cmd', T0 + 4)).toBeUndefined()
  })

  it('a new record removes the ended records of its kind on the target, and no other', async () => {
    await insert('old-ended', { machineId: M1, at: T0 })
    await end('old-ended', 'failed', T0 + 1)
    await insert('old-open', { machineId: M1, at: T0 + 2 })
    await insert('other-kind', { machineId: M1, at: T0 + 3, kind: 'session.park' })
    await end('other-kind', 'succeeded', T0 + 4)
    await insert('new', { machineId: M1, at: T0 + 5 })
    const removed = await store.effects.supersedeEnded(scope, 'worktree.free', ISSUE, 'new', T0 + 6)
    expect(removed.map((row) => row.id)).toEqual(['old-ended'])
    expect((await store.effects.get('old-ended'))?.deletedAt).toBeDefined()
    expect((await store.effects.get('old-open'))?.deletedAt).toBeUndefined()
    expect((await store.effects.get('other-kind'))?.deletedAt).toBeUndefined()
  })

  it('lists the command records on a target and of a machine, newest first, without the server’s own', async () => {
    await insert('a', { machineId: M1, at: T0 })
    await insert('b', { machineId: M2, at: T0 + 1 })
    await insert('c', { machineId: M1, at: T0 + 2 })
    await insert('server', { at: T0 + 3 })
    const onIssue = await store.effects.listCommandRecords({ target: ISSUE }, 10)
    expect(onIssue.map((row) => row.id)).toEqual(['c', 'b', 'a'])
    const ofM1 = await store.effects.listCommandRecords({ machineId: M1 }, 10)
    expect(ofM1.map((row) => row.id)).toEqual(['c', 'a'])
    expect(await store.effects.listCommandRecords({ machineId: M1 }, 1)).toHaveLength(1)
  })

  it('the effect runner neither lists nor expires it', async () => {
    await store.effects.insert(
      scope,
      {
        id: 'cmd',
        kind: 'worktree.free',
        target: ISSUE,
        input: {},
        deadlineAt: T0 + 10,
        createdBy: null,
        machineId: M1,
      },
      T0,
    )
    await store.effects.insert(
      scope,
      {
        id: 'server',
        kind: 'test.echo',
        target: ISSUE,
        input: {},
        deadlineAt: T0 + 10,
        createdBy: null,
      },
      T0,
    )
    expect((await store.effects.listInStatus('pending', 10)).map((row) => row.id)).toEqual([
      'server',
    ])
    const expired = await store.effects.expireDue(scope, T0 + 20, 10)
    expect(expired.map((row) => row.id)).toEqual(['server'])
    expect((await store.effects.get('cmd'))?.status).toBe('pending')
  })
})
