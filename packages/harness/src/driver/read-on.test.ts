import type { TranscriptItem } from '@podium/model'
import type { RuntimeHistoryPage, RuntimeHistoryRange } from '@podium/protocol/daemon'
import { describe, expect, it } from 'vitest'
import { encodeCursor } from '../transcript-types'
import {
  findByFingerprint,
  itemFingerprint,
  itemKey,
  mayMatchFingerprint,
  READ_ON_MATCH_WINDOW_MS,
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

  describe('the first window of a session that came back (POD-9259)', () => {
    const later = [item('b', 20), item('b', 30)]
    const newIn = (gate: ReadOnGate, window: TranscriptItem[]) =>
      gate.firstWindow(window).map((next) => next.id)

    it('answers what is behind the newest item the read-on saw, wherever it started', async () => {
      for (const start of [
        { kind: 'start' },
        { kind: 'end' },
        fromStored(chain[2]!),
        fromStored(chain.at(-1)!),
      ] as ReadOnStart[]) {
        const { gate } = await run(chain, start)
        expect(newIn(gate, [...chain, ...later]), start.kind).toEqual(['b-20', 'b-30'])
        expect(newIn(gate, chain), start.kind).toEqual([])
      }
    })

    it('takes a whole window for new only when the source was read from the start', async () => {
      expect(newIn((await run([], { kind: 'start' })).gate, later)).toEqual(['b-20', 'b-30'])
      expect(newIn((await run([], { kind: 'end' })).gate, later)).toEqual([])
      expect(newIn((await run([], fromStored(chain[0]!))).gate, later)).toEqual([])
      // No read-on ran: nothing says where the window stands.
      expect(newIn(new ReadOnGate(), later)).toEqual([])
    })

    it('a window that comes during the read-on goes out before the later live items, once', async () => {
      const { emitted } = await run(chain, fromStored(chain[2]!), {
        live: (open) => {
          expect(open.firstWindow([...chain, later[0]!])).toEqual([])
          open.hold(later[0]!)
          open.hold(later[1]!)
        },
      })
      expect(emitted).toEqual(['b-0', 'b-10', 'b-20', 'b-30'])
    })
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

/**
 * A CODEX-SHAPED SOURCE (POD-9055 review). The rollout records no id for a message or a thought,
 * so their history ids are their cursors, while the live stream named them by the app-server's
 * id (`msg_…`, `rs_…`). A tool call keeps its call id, and its output is a record of its own,
 * `<callId>:out`, where the live item carried the output itself.
 */
describe('read on in a source that names items differently (codex)', () => {
  const at = (second: number) => new Date(Date.UTC(2026, 11, 18, 0, 0, second)).toISOString()
  const rollout = (offset: number, fields: Partial<TranscriptItem>): TranscriptItem => {
    const cursor = encodeCursor({ fileId: 'rollout', offset, uuid: `r-${offset}`, sub: 0 })
    return { id: cursor, cursor, role: 'assistant', text: '', ...fields } as TranscriptItem
  }
  const prompt = rollout(0, { id: 'user-1', role: 'user', text: 'run it', ts: at(0) })
  const thought = rollout(10, { role: 'thinking', text: '', ts: at(1) })
  const callA = rollout(20, { id: 'call_a', role: 'tool', toolUseId: 'call_a', ts: at(2) })
  const callB = rollout(30, { id: 'call_b', role: 'tool', toolUseId: 'call_b', ts: at(2) })
  const outA = rollout(40, {
    id: 'call_a:out',
    role: 'tool',
    toolUseId: 'call_a',
    toolResult: 'a',
    ts: at(3),
  })
  const outB = rollout(50, {
    id: 'call_b:out',
    role: 'tool',
    toolUseId: 'call_b',
    toolResult: 'b',
    ts: at(4),
  })
  const answer = rollout(60, { text: 'done', ts: at(5) })
  const later = rollout(70, { role: 'user', text: 'next', ts: at(90) })
  const chain = [prompt, thought, callA, callB, outA, outB, answer, later]
  /** The live item as the daemon stored it: its app-server key, fingerprint and time. */
  const stored = (
    key: string,
    live: Partial<TranscriptItem>,
    ts: string,
  ): Extract<ReadOnStart, { kind: 'after' }> => ({
    kind: 'after',
    key,
    fingerprint: itemFingerprint({ role: 'assistant', text: '', ...live } as TranscriptItem),
    ts,
  })

  it('finds a message by its text near its time, and sends what follows', async () => {
    const { outcome, emitted } = await run(
      chain,
      stored('msg_live', { role: 'assistant', text: 'done' }, at(5)),
    )
    expect(outcome).toMatchObject({ kind: 'read', from: 'match', items: 1 })
    expect(emitted).toEqual([later.id])
  })

  it('finds a thought with no text by its time: nothing after it is lost', async () => {
    const { outcome, emitted } = await run(
      chain,
      stored('rs_live', { role: 'thinking', text: '' }, at(1)),
    )
    expect(outcome).toMatchObject({ kind: 'read', from: 'match' })
    expect(emitted).toEqual([callA.id, callB.id, outA.id, outB.id, answer.id, later.id])
  })

  it('a finished tool call: its output record is not sent again, a parallel call is', async () => {
    const { outcome, emitted } = await run(
      chain,
      stored('call_a', { role: 'tool', toolUseId: 'call_a', toolResult: 'a' }, at(3)),
    )
    // Found by key at the call; its own output record left out, call B's records kept.
    expect(outcome).toMatchObject({ kind: 'read', from: 'item' })
    expect(emitted).toEqual([callB.id, outB.id, answer.id, later.id])
  })

  it('a tool output stored by key from an earlier read-on reads on after it', async () => {
    const { emitted } = await run(chain, {
      ...stored('call_a:out', outA, at(3)),
      key: 'call_a:out',
    })
    expect(emitted).toEqual([outB.id, answer.id, later.id])
  })

  it('a tool call whose key the source lacks is found by its call id', async () => {
    const { outcome, emitted } = await run(
      chain,
      stored('item-7', { role: 'tool', toolUseId: 'call_b', toolResult: 'b' }, at(4)),
    )
    expect(outcome).toMatchObject({ kind: 'read', from: 'match' })
    expect(emitted).toEqual([outA.id, answer.id, later.id])
  })

  it('a match further than the window from the stored time is not taken: a gap', async () => {
    const tooLate = new Date(Date.parse(at(5)) + READ_ON_MATCH_WINDOW_MS + 1_000).toISOString()
    const { outcome, emitted } = await run(
      chain,
      stored('msg_live', { role: 'assistant', text: 'done' }, tooLate),
    )
    expect(outcome).toMatchObject({ kind: 'gap', reason: 'not-found' })
    expect(emitted).toEqual([])
  })

  it('of two equal messages, the one nearest the stored time', async () => {
    const twice = [...chain, rollout(80, { text: 'done', ts: at(100) })]
    const { emitted } = await run(
      twice,
      stored('msg_live', { role: 'assistant', text: 'done' }, at(5)),
    )
    expect(emitted).toEqual([later.id, twice.at(-1)!.id])
  })
})

describe('findByFingerprint (shared with the history backfill, POD-9099)', () => {
  const at = (seconds: number) => new Date(Date.UTC(2026, 11, 1) + seconds * 1000).toISOString()
  const msg = (n: number, text: string, ts?: string): TranscriptItem =>
    ({ id: '', cursor: `c:${n}`, role: 'user', text, ...(ts ? { ts } : {}) }) as TranscriptItem
  const point = (text: string, ts?: string) => ({
    fingerprint: itemFingerprint(msg(0, text)),
    ...(ts ? { ts } : {}),
  })

  it('takes the nearest same text within the window, and says when another qualifies', () => {
    const read = [msg(0, 'go', at(0)), msg(1, 'x', at(10)), msg(2, 'go', at(30))]
    expect(findByFingerprint(read, point('go', at(25)))).toEqual({ index: 2, ambiguous: true })
    expect(findByFingerprint(read, point('go', at(85)))).toEqual({ index: 2, ambiguous: false })
    expect(findByFingerprint(read, point('go', at(200)))).toBeUndefined()
    expect(findByFingerprint(read, point('go'))).toBeUndefined()
  })

  it('finds a tool by its call record, else any record of the call', () => {
    const call = { ...msg(0, 'ls'), role: 'tool', toolUseId: 'k' } as TranscriptItem
    const out = { ...msg(1, ''), role: 'tool', toolUseId: 'k', toolResult: 'r' } as TranscriptItem
    const fingerprint = itemFingerprint({ ...call, toolResult: 'r' })
    expect(findByFingerprint([call, out], { fingerprint })).toEqual({ index: 0, ambiguous: false })
    expect(findByFingerprint([out], { fingerprint })).toEqual({ index: 0, ambiguous: false })
    expect(mayMatchFingerprint(out, fingerprint)).toBe(true)
    expect(mayMatchFingerprint(msg(2, 'ls'), fingerprint)).toBe(false)
  })
})
