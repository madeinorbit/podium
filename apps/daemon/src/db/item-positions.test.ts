/**
 * EACH SESSION'S LAST FINISHED ITEM (POD-9055), on a real daemon database.
 *
 * - No row reads as "start at the end"; a session the daemon started reads "from the start",
 *   and a stored position is kept when the session is marked started again.
 * - A live finished item moves the position in the transaction that stores its outbox row; a
 *   replayed item, a repeat of the same delivery and every other event do not.
 * - The position only moves forward: within one file by cursor, across files by the item's time.
 * - It survives a reopen of the database, as the outbox row does.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { itemFingerprint } from '@podium/harness/driver/host'
import { encodeCursor } from '@podium/harness/store'
import type { SessionId, TranscriptItem } from '@podium/model'
import type { RuntimeEvent } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it } from 'vitest'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from '../fixtures/report-store'
import { createRuntimeEventOutbox, type DurableRuntimeEvent } from '../runtime-event-outbox'
import { isAfter, openItemPositionStore } from './item-positions'

const dirs: string[] = []
afterEach(() => {
  releaseTestReportStores()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const session = 'session-1' as SessionId

function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'item-positions-'))
  dirs.push(dir)
  return dir
}

function item(fileId: string, offset: number, ts?: string): TranscriptItem {
  return {
    id: `${fileId}-${offset}`,
    cursor: encodeCursor({ fileId, offset, uuid: null, sub: 0 }),
    role: 'assistant',
    text: 'x',
    ...(ts ? { ts } : {}),
  } as TranscriptItem
}

let seq = 0
function itemEvent(
  next: TranscriptItem,
  provenance: RuntimeEvent['provenance'] = 'live',
): DurableRuntimeEvent {
  seq += 1
  return {
    type: 'runtimeEvent',
    deliveryId: `delivery-${seq}`,
    sessionId: session,
    event: {
      t: 'item',
      item: { kind: 'complete', item: next },
      at: '2026-12-18T00:00:00.000Z',
      provenance,
      observerGeneration: 1,
      turnEpoch: 1,
      cursor: { segmentId: 'test', components: { seq } },
    },
  } as DurableRuntimeEvent
}

describe('item positions (POD-9055)', () => {
  it('reads no row as the end, and a started session as the start', () => {
    const store = testReportStore(freshDir())
    const positions = openItemPositionStore(store.db)
    expect(positions.startFor(session)).toEqual({ kind: 'end' })
    positions.markStarted(session)
    expect(positions.startFor(session)).toEqual({ kind: 'start' })
    positions.advance(session, item('a', 10))
    positions.markStarted(session)
    expect(positions.startFor(session)).toMatchObject({ kind: 'after', key: 'a-10' })
  })

  it('moves with the outbox row of a live finished item, and only then', () => {
    const dir = freshDir()
    const store = testReportStore(dir)
    const positions = openItemPositionStore(store.db)
    const outbox = createRuntimeEventOutbox(store, { itemPositions: positions })
    const first = itemEvent(item('a', 10))
    outbox.enqueue(first)
    expect(positions.startFor(session)).toEqual({
      kind: 'after',
      key: 'a-10',
      cursor: item('a', 10).cursor,
      fingerprint: itemFingerprint(item('a', 10)),
    })
    // A replayed item is history, not the live path.
    outbox.enqueue(itemEvent(item('a', 20), 'bootstrap'))
    expect(positions.startFor(session)).toMatchObject({ key: 'a-10' })
    outbox.enqueue(itemEvent(item('a', 40)))
    expect(positions.startFor(session)).toMatchObject({ key: 'a-40' })
    // Acknowledging the row leaves the position where it is.
    outbox.acknowledge(`delivery-${seq}`)
    closeTestReportStore(store)
    const reopened = openItemPositionStore(testReportStore(dir).db)
    expect(reopened.startFor(session)).toMatchObject({ kind: 'after', key: 'a-40' })
  })

  it('counts as checked with the server only once told, or for a session it started (POD-9567)', () => {
    const dir = freshDir()
    const store = testReportStore(dir)
    const positions = openItemPositionStore(store.db)
    expect(positions.checked(session)).toBe(false)
    // Without a position there is nothing to vouch for.
    positions.markChecked(session)
    expect(positions.startFor(session)).toEqual({ kind: 'end' })
    positions.advance(session, item('a', 10))
    expect(positions.checked(session)).toBe(false)
    positions.markChecked(session)
    positions.advance(session, item('a', 20))
    const begun = 'session-2' as SessionId
    positions.markStarted(begun)
    closeTestReportStore(store)
    const reopened = openItemPositionStore(testReportStore(dir).db)
    expect(reopened.checked(session)).toBe(true)
    expect(reopened.startFor(session)).toMatchObject({ key: 'a-20' })
    expect(reopened.checked(begun)).toBe(true)
  })

  it('keeps the fingerprint and time of an item its source may name differently (codex)', () => {
    const store = testReportStore(freshDir())
    const positions = openItemPositionStore(store.db)
    const ts = '2026-12-18T10:00:05.000Z'
    // A live codex tool item: the app-server's id, no cursor, the output carried on the item.
    const live = {
      id: 'call_a',
      role: 'tool',
      text: '',
      toolUseId: 'call_a',
      toolResult: 'ok',
      ts,
    } as TranscriptItem
    positions.advance(session, live)
    expect(positions.startFor(session)).toEqual({
      kind: 'after',
      key: 'call_a',
      fingerprint: 'tool:done:call_a',
      ts,
    })
  })

  it('never moves back', () => {
    const store = testReportStore(freshDir())
    const positions = openItemPositionStore(store.db)
    positions.advance(session, item('a', 40, '2026-12-18T10:00:05.000Z'))
    // An older record of the same file: a changed tool call coming again.
    positions.advance(session, item('a', 20, '2026-12-18T10:00:09.000Z'))
    expect(positions.startFor(session)).toMatchObject({ key: 'a-40' })
    // Another file, older by its own time.
    positions.advance(session, item('b', 0, '2026-12-18T10:00:01.000Z'))
    expect(positions.startFor(session)).toMatchObject({ key: 'a-40' })
    // Another file, newer.
    positions.advance(session, item('b', 5, '2026-12-18T10:00:06.000Z'))
    expect(positions.startFor(session)).toMatchObject({ key: 'b-5' })
  })

  it('orders cursors within one file and times across files', () => {
    const at = (offset: number) => item('a', offset).cursor!
    expect(isAfter({ cursor: at(10), ts: null }, item('a', 11))).toBe(true)
    expect(isAfter({ cursor: at(10), ts: null }, item('a', 9))).toBe(false)
    expect(isAfter({ cursor: at(10), ts: '2026-12-18T10:00:00Z' }, item('b', 0))).toBe(true)
    expect(
      isAfter({ cursor: at(10), ts: '2026-12-18T10:00:00Z' }, item('b', 0, '2026-12-18T09:00:00Z')),
    ).toBe(false)
  })
})
