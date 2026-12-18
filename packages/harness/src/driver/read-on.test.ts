import type { TranscriptItem } from '@podium/model'
import type { RuntimeHistoryPage, RuntimeHistoryRange } from '@podium/protocol/daemon'
import { describe, expect, it } from 'vitest'
import { encodeCursor } from '../transcript-types'
import {
  itemKey,
  READ_ON_SCAN_LIMIT,
  ReadOnGate,
  type ReadOnStart,
  readOnOnce,
  runReadOn,
} from './read-on'

/** One item of file `fileId` at record `offset`. */
function item(fileId: string, offset: number, text = `${fileId}@${offset}`): TranscriptItem {
  const cursor = encodeCursor({ fileId, offset, uuid: `${fileId}-${offset}`, sub: 0 })
  return { id: `${fileId}-${offset}`, cursor, role: 'assistant', text } as TranscriptItem
}

/** A source over a fixed chain of items, oldest first, paged as a driver's history pages it. */
function source(items: TranscriptItem[]) {
  const reads: RuntimeHistoryRange[] = []
  const history = async (
    range: Omit<RuntimeHistoryRange, 'direction'> & {
      direction?: RuntimeHistoryRange['direction']
    },
  ): Promise<RuntimeHistoryPage> => {
    reads.push({ direction: 'before', ...range } as RuntimeHistoryRange)
    if (range.direction === 'after') throw new Error('a read-on pages back only')
    const end = range.from
      ? items.findIndex((candidate) => candidate.cursor === range.from!.pathHint)
      : items.length
    const start = Math.max(0, end - range.limit)
    const page = items.slice(start, end)
    const cursor = (at: string) => ({ segmentId: 'history:test', pathHint: at, components: {} })
    return {
      items: page,
      ...(page[0]?.cursor ? { head: cursor(page[0].cursor) } : {}),
      ...(page.at(-1)?.cursor ? { tail: cursor(page.at(-1)!.cursor!) } : {}),
      hasMore: start > 0,
    }
  }
  return { history, reads }
}

async function run(
  items: TranscriptItem[],
  start: ReadOnStart,
  opts: { pageLimit?: number; scanLimit?: number; live?: (gate: ReadOnGate) => void } = {},
) {
  const { history } = source(items)
  const emitted: TranscriptItem[] = []
  const gate = new ReadOnGate()
  gate.open()
  opts.live?.(gate)
  const outcome = await runReadOn({
    start,
    gate,
    history,
    emit: (next) => emitted.push(next),
    current: () => true,
    yieldTurn: async () => {},
    ...(opts.pageLimit ? { pageLimit: opts.pageLimit } : {}),
    ...(opts.scanLimit ? { scanLimit: opts.scanLimit } : {}),
  })
  return { outcome, emitted: emitted.map((next) => next.id), gate }
}

const fromStored = (stored: TranscriptItem): ReadOnStart => ({
  kind: 'after',
  key: itemKey(stored),
  cursor: stored.cursor!,
})

describe('read on from the stored item (POD-9055)', () => {
  const chain = [item('a', 0), item('a', 10), item('a', 20), item('b', 0), item('b', 10)]

  it('emits what follows the stored item, in source order, across pages and files', async () => {
    const { outcome, emitted } = await run(chain, fromStored(chain[1]!), { pageLimit: 2 })
    expect(emitted).toEqual(['a-20', 'b-0', 'b-10'])
    expect(outcome).toMatchObject({ kind: 'read', from: 'item', items: 3 })
  })

  it('emits nothing when the stored item is the newest', async () => {
    const { outcome, emitted } = await run(chain, fromStored(chain[4]!))
    expect(emitted).toEqual([])
    expect(outcome).toMatchObject({ kind: 'read', from: 'item', items: 0 })
  })

  it('continues from the next file when the stored item left its replaced file', async () => {
    // File `a` was rewritten: the stored record is gone, its file is still in the chain.
    const replaced = [item('a', 0, 'rewritten'), item('a', 15), item('b', 0), item('b', 10)]
    const { outcome, emitted } = await run(replaced, fromStored(item('a', 20)))
    expect(emitted).toEqual(['b-0', 'b-10'])
    expect(outcome).toMatchObject({ kind: 'read', from: 'next-file', items: 2 })
  })

  it('starts at the end, sending nothing, when the replaced file is the newest', async () => {
    const replaced = [item('a', 0), item('a', 5), item('a', 30)]
    const { outcome, emitted } = await run(replaced, fromStored(item('a', 20)))
    expect(emitted).toEqual([])
    expect(outcome).toMatchObject({ kind: 'gap', reason: 'not-found', scanned: 3 })
    expect(outcome.kind === 'gap' && outcome.newest?.id).toBe('a-30')
  })

  it('starts at the end, sending nothing, when the stored item’s file left the chain', async () => {
    const gone = [item('b', 0), item('b', 10), item('c', 0)]
    const { outcome, emitted } = await run(gone, fromStored(item('a', 20)))
    expect(emitted).toEqual([])
    expect(outcome).toMatchObject({ kind: 'gap', reason: 'not-found' })
  })

  it('stops at the scan limit rather than reading a whole long conversation', async () => {
    const long = Array.from({ length: 50 }, (_, at) => item('z', at))
    const { outcome, emitted } = await run(
      long,
      { kind: 'after', key: 'missing' },
      {
        pageLimit: 10,
        scanLimit: 20,
      },
    )
    expect(emitted).toEqual([])
    expect(outcome).toMatchObject({ kind: 'gap', reason: 'too-far', scanned: 20 })
    expect(READ_ON_SCAN_LIMIT).toBeGreaterThan(1000)
  })

  it('reads a fresh session from the start, and an adopted one from the end', async () => {
    const fromStart = await run(chain, { kind: 'start' }, { pageLimit: 2 })
    expect(fromStart.emitted).toEqual(chain.map((next) => next.id))
    expect(fromStart.outcome).toMatchObject({ kind: 'read', from: 'start', items: 5 })
    const fromEnd = await run(chain, { kind: 'end' })
    expect(fromEnd.emitted).toEqual([])
    expect(fromEnd.outcome).toMatchObject({ kind: 'end', newest: { id: 'b-10' } })
  })

  it('holds live items until its own are out, without repeating one by key and content', async () => {
    const changed = { ...chain[4]!, text: 'got its result' }
    const { emitted, gate } = await run(chain, fromStored(chain[2]!), {
      live: (open) => {
        // The tail saw the newest item, then a changed copy, then a new one.
        expect(open.hold(chain[4]!)).toBe(true)
        open.hold(changed)
        open.hold(item('b', 20))
      },
    })
    expect(emitted).toEqual(['b-0', 'b-10', 'b-10', 'b-20'])
    expect(gate.holding).toBe(false)
    expect(gate.hold(item('b', 30))).toBe(false)
  })

  it('lets the held items go when the read fails, and drops them for a replaced session', async () => {
    const gate = new ReadOnGate()
    gate.open()
    gate.hold(item('b', 20))
    const emitted: string[] = []
    await expect(
      runReadOn({
        start: { kind: 'start' },
        gate,
        history: async () => {
          throw new Error('unreadable')
        },
        emit: (next) => emitted.push(next.id),
        current: () => true,
      }),
    ).rejects.toThrow('unreadable')
    expect(emitted).toEqual(['b-20'])

    gate.open()
    gate.hold(item('b', 30))
    const outcome = await runReadOn({
      start: fromStored(chain[0]!),
      gate,
      history: source(chain).history,
      emit: (next) => emitted.push(next.id),
      current: () => false,
    })
    expect(outcome).toEqual({ kind: 'stale' })
    expect(emitted).toEqual(['b-20'])
  })

  it('passes its own emits through a driver whose emit checks the gate', async () => {
    const holder: { readOnGate: ReadOnGate; readingOn?: Promise<unknown> } = {
      readOnGate: new ReadOnGate(),
    }
    const sent: string[] = []
    // The server families check the gate inside their one emit path.
    const emit = (next: TranscriptItem) => {
      if (holder.readOnGate.hold(next)) return
      sent.push(next.id)
    }
    const running = readOnOnce(holder as never, {
      start: fromStored(chain[2]!),
      history: source(chain).history,
      emit,
      current: () => true,
    })
    emit(item('b', 20))
    await running
    expect(sent).toEqual(['b-0', 'b-10', 'b-20'])
  })

  it('answers a second call with the running read-on', async () => {
    const holder: { readOnGate: ReadOnGate; readingOn?: Promise<unknown> } = {
      readOnGate: new ReadOnGate(),
    }
    const input = {
      start: { kind: 'end' } as const,
      history: source(chain).history,
      emit: () => {},
      current: () => true,
    }
    const first = readOnOnce(holder as never, input)
    expect(holder.readOnGate.holding).toBe(true)
    expect(readOnOnce(holder as never, input)).toBe(first)
    await first
    expect(holder.readingOn).toBeUndefined()
  })
})
