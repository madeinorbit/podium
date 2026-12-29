import { asMachineId, asSessionId, asUserId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { purgeEndedCommands } from '../modules/machine-commands/sweep-job-kinds'
import { MACHINE_COMMAND_RETENTION_MS } from '../modules/machine-commands/sweep-jobs'
import type { SessionStore } from '../store'
import { expectConstantStatements } from '../test-support/statement-count'
import { openWorkspaceStores } from '../test-support/workspace-stores'
import { MOVE_OUTCOMES, type MoveOutcome } from './machine-moves'

let a: SessionStore
let b: SessionStore

beforeEach(async () => {
  ;[a, b] = await openWorkspaceStores(['ws_moves_a', 'ws_moves_b'], { path: ':memory:' })
})

afterEach(async () => {
  await a?.close()
})

async function save(
  store: SessionStore,
  id: string,
  updatedAt: number,
  outcome: MoveOutcome | null = 'done',
) {
  const opened = await store.machineMoves.insertOrOpen({
    id,
    sessionId: asSessionId(`session-${id}`),
    sourceMachineId: asMachineId('source'),
    targetMachineId: asMachineId('target'),
    step: 'preparing',
    requestedBy: 'user:member',
    accountableMember: asUserId('member'),
    effectId: `effect-${id}`,
    sourceRepoPath: '/repo/source',
    targetRepoPath: '/repo/target',
    now: updatedAt,
  })
  if (!opened?.inserted) throw new Error(`move ${id} was not inserted`)
  if (outcome === null) return opened.move
  const ended = await store.machineMoves.writeOpen(opened.move, { outcome }, updatedAt)
  if (!ended) throw new Error(`move ${id} did not end`)
  return ended
}

describe('completed machine-move retention on both engines', () => {
  it('keeps an incoming target in use only while its move is open', async () => {
    const target = asMachineId('target')
    const move = await save(a, 'pending', 0, null)
    expect(await a.machineMoves.hasIncoming(target)).toBe(true)
    expect(await b.machineMoves.hasIncoming(target)).toBe(false)
    expect(await a.machineMoves.hasIncoming(move.sourceMachineId)).toBe(false)
    await a.machineMoves.writeOpen(move, { outcome: 'failed' }, 1)
    expect(await a.machineMoves.hasIncoming(target)).toBe(false)
  })

  it('takes at most a batch, oldest first with id ties, including the cutoff', async () => {
    // Insert out of retention order, with open and recent rows beside the victims.
    await save(a, 'b', 100, 'failed')
    await save(a, 'a', 100, 'cancelled')
    await save(a, 'oldest', 90)
    await save(a, 'recent', 101)
    await save(a, 'open', 0, null)

    expect(await a.machineMoves.purgeEnded(100, 2)).toBe(2)
    expect(await a.machineMoves.get('oldest')).toBeUndefined()
    expect(await a.machineMoves.get('a')).toBeUndefined()
    expect(await a.machineMoves.get('b')).toMatchObject({ outcome: 'failed' })
    expect(await a.machineMoves.purgeEnded(100, 2)).toBe(1)
    expect(await a.machineMoves.purgeEnded(100, 2)).toBe(0)
    expect(await a.machineMoves.get('recent')).toBeDefined()
    expect(await a.machineMoves.get('open')).toMatchObject({ outcome: null })
  })

  it('purges every ended outcome and keeps the same ids in another workspace', async () => {
    for (const outcome of MOVE_OUTCOMES) {
      await save(a, outcome, 100, outcome)
      await save(b, outcome, 100, outcome)
    }
    expect(await a.machineMoves.purgeEnded(100, 100)).toBe(MOVE_OUTCOMES.length)
    for (const outcome of MOVE_OUTCOMES) {
      expect(await a.machineMoves.get(outcome)).toBeUndefined()
      expect(await b.machineMoves.get(outcome)).toMatchObject({ outcome })
    }
  })

  it('retains a move whose late abort update is newer than the cutoff', async () => {
    const ended = await save(a, 'late-abort', 90)
    await a.machineMoves.writeEndedAborts(ended, { sourceAbort: 'ended' }, 101)
    expect(await a.machineMoves.purgeEnded(100, 100)).toBe(0)
    expect(await a.machineMoves.purgeEnded(101, 100)).toBe(1)
  })

  it('keeps the worker running for full move batches after all commands are gone', async () => {
    for (let i = 0; i < 5; i++) await save(a, `move-${i}`, 100)
    const purge = () =>
      a.transact(() => purgeEndedCommands(a, 2, { now: () => 100 + MACHINE_COMMAND_RETENTION_MS }))
    expect(await purge()).toBe('more')
    expect(await a.machineMoves.get('move-2')).toBeDefined()
    expect(await purge()).toBe('more')
    expect(await a.machineMoves.get('move-4')).toBeDefined()
    expect(await purge()).toBe('done')
    expect(await a.machineMoves.get('move-4')).toBeUndefined()
  })

  it('deletes 5 and 200 eligible moves in one statement each', async () => {
    await expectConstantStatements(
      {
        name: 'purge an ended move batch',
        setup: async (size) => {
          for (let i = 0; i < size; i++) await save(a, `batch-${size}-${i}`, 100)
          return a
        },
        target: (store) => store,
        run: (store, size) => store.machineMoves.purgeEnded(100, size),
        check: (count, _store, size) => expect(count).toBe(size),
      },
      1,
    )
  })
})
