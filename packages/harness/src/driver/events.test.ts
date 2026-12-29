import type { TranscriptItem } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { createRuntimeEventStream, type RuntimeEvent, type RuntimeEventLogEntry } from './events.js'

/** A driver's log as every family keeps it: push, trim the oldest over the limit, wake. */
function trimmedLog(limit: number) {
  const log: RuntimeEventLogEntry[] = []
  const wakers = new Set<() => void>()
  let seq = 0
  let disposed = false
  const wake = () => {
    for (const waker of [...wakers]) waker()
  }
  return {
    source: { log, wakers, currentSeq: () => seq, isDisposed: () => disposed },
    push(id: string) {
      seq += 1
      const item: TranscriptItem = { id, role: 'assistant', text: id }
      log.push({
        seq,
        event: {
          t: 'item',
          item: { kind: 'complete', item },
          at: '2026-12-29T09:42:03.000Z',
          provenance: 'live',
          cursor: { segmentId: 'p', components: { seq } },
          observerGeneration: 1,
          turnEpoch: 1,
        },
      })
      if (log.length > limit) log.splice(0, log.length - limit)
      wake()
    },
    dispose() {
      disposed = true
      wake()
    },
  }
}

const idOf = (event: RuntimeEvent): string =>
  event.t === 'item' && event.item.kind === 'complete' ? event.item.item.id : event.t

describe('the event stream over a log that is trimmed while it is read (POD-9401)', () => {
  it('hands over every event when the full log is trimmed between two of them', async () => {
    const w = trimmedLog(4)
    for (const id of ['a', 'b', 'c', 'thought', 'answer']) w.push(id)
    const seen: string[] = []
    for await (const event of createRuntimeEventStream('bootstrap', w.source)) {
      const id = idOf(event)
      seen.push(id)
      // The turn ends while the reader still holds the thought: the log drops its oldest entry.
      if (id === 'thought') w.push('turn end')
      if (id === 'turn end') w.dispose()
    }
    expect(seen).toEqual(['b', 'c', 'thought', 'answer', 'turn end'])
  })

  it('still hands over events the log dropped after the reader had reached them', async () => {
    const w = trimmedLog(3)
    for (const id of ['a', 'b', 'c']) w.push(id)
    const seen: string[] = []
    for await (const event of createRuntimeEventStream('bootstrap', w.source)) {
      const id = idOf(event)
      seen.push(id)
      if (id === 'a') for (const next of ['d', 'e', 'f']) w.push(next)
      if (id === 'f') w.dispose()
    }
    expect(seen).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
  })
})
