import { asMachineId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { drainedRepository } from '../../test-support/drained-repository'
import {
  expectEffectOnceAcrossRestart,
  expectEffectOnceTwice,
  TransactionFault,
} from '../../test-support/effect-once'
import { openSliceStore, type SliceStore } from '../../test-support/pg-slice-tables'
import { ConversationRegistryRepository } from './registry'
import { TranscriptIndexRepository } from './transcript-index'

const machineId = asMachineId('index-machine')
const nativeId = 'index-segment'
const window = { from: 0, to: 100 }
const rows = [{ content: 'searchable window', itemUuid: 'message-1' }]

describe('transcript index cursor guard', () => {
  let slice: SliceStore

  function instance(fault = new TransactionFault()): TranscriptIndexRepository {
    const index = new TranscriptIndexRepository({
      db: slice.queries.db,
      createOrJoinTransaction: fault.wrap(slice.queries.createOrJoinTransaction),
      ownership: slice.queries.ownership,
    })
    index.adoptFts(true)
    return index
  }

  beforeEach(async () => {
    slice = await openSliceStore()
    const registry = drainedRepository(slice, new ConversationRegistryRepository(slice.queries))
    await registry.ensure({ machineId, nativeId, providerId: 'claude-code-jsonl' })
    await instance().enableFts()
  })

  afterEach(async () => await slice?.close())

  it('two repository instances claim the same window once without throwing', async () => {
    const first = instance()
    const second = instance()
    const results = await Promise.all([
      first.append(machineId, nativeId, rows, window),
      second.append(machineId, nativeId, rows, window),
    ])

    expect(results.sort()).toEqual([false, true])
    expect(await first.rows(machineId, nativeId)).toEqual([{ ...rows[0], ts: undefined }])
    expect(await first.searchCandidates('searchable')).toHaveLength(1)
    expect(await second.indexedCursor(machineId, nativeId)).toBe(window.to)
  })

  it.each([
    'twice',
    'restart',
  ] as const)('%s keeps rows and cursor in one transaction', async (mode) => {
    const target = {
      open: async (fault: TransactionFault) => instance(fault),
      trigger: async (index: TranscriptIndexRepository) => {
        await index.append(machineId, nativeId, rows, window)
      },
      count: async (index: TranscriptIndexRepository) => {
        const saved = await index.rows(machineId, nativeId)
        expect(await index.indexedCursor(machineId, nativeId)).toBe(
          saved.length === 0 ? 0 : window.to,
        )
        return saved.length
      },
    }
    if (mode === 'twice') await expectEffectOnceTwice(target)
    else await expectEffectOnceAcrossRestart(target)
  })

  it('refuses a stale window after a truncate reset, inserting nothing', async () => {
    const first = instance()
    const stale = instance()
    expect(await first.append(machineId, nativeId, rows, window)).toBe(true)
    await first.drop(machineId, nativeId)

    expect(await stale.append(machineId, nativeId, rows, { from: 100, to: 200 })).toBe(false)
    expect(await first.rows(machineId, nativeId)).toEqual([])
    expect(await first.indexedCursor(machineId, nativeId)).toBe(0)
  })

  it('returns false while the index is unavailable and leaves the window unconsumed', async () => {
    const index = instance()
    index.disableFts()
    expect(await index.append(machineId, nativeId, rows, window)).toBe(false)
    index.adoptFts(true)
    expect(await index.rows(machineId, nativeId)).toEqual([])
    expect(await index.indexedCursor(machineId, nativeId)).toBe(0)
    expect(await index.append(machineId, nativeId, rows, window)).toBe(true)
  })

  it('advances a window without searchable rows and refuses its replay', async () => {
    const index = instance()
    expect(await index.append(machineId, nativeId, [], window)).toBe(true)
    expect(await index.append(machineId, nativeId, rows, window)).toBe(false)
    expect(await index.indexedCursor(machineId, nativeId)).toBe(window.to)
    expect(await index.rows(machineId, nativeId)).toEqual([])
  })

  it('refuses an absent segment without inserting orphan rows', async () => {
    const index = instance()
    expect(await index.append(machineId, 'absent', rows, window)).toBe(false)
    expect(await index.rows(machineId, 'absent')).toEqual([])
    expect(await index.searchCandidates('searchable')).toEqual([])
  })
})
