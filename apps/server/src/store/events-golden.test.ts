/**
 * Golden tests for the events aggregate, written BEFORE its drizzle conversion
 * [POD-3397, execution method §3 Stage A item 10].
 *
 * WHAT THESE ARE FOR. The coverage census (docs/internal/pod-3244) found one
 * method of `EventsRepository` that no test executes at all
 * (`listKindSubjectSinceWithPrior`) and five that are executed only as a side
 * effect of something else, never named by an assertion:
 * `saveRuntimeEventCheckpoint`, `listRuntimeEventsAfter`,
 * `saveRuntimeEventProjectionCursor` and
 * `activateBackgroundSteward`. A method in either group has no oracle, so a
 * conversion could change its behaviour and the suite would stay green. These
 * pin today's behaviour against today's synchronous implementation, so the
 * conversion has something to be judged against.
 *
 * WHAT IS PINNED IS THE PART A CONVERSION CAN LOSE, not the happy path alone:
 * the SQL-level guard on the projection cursor's upsert, the ordering and
 * tie-breakers the two "with prior" reads depend on, and the subject narrowing.
 * (The two announcement paths POD-3331 found were deleted with the append
 * listener nothing installed, POD-7843.)
 */

import { asSessionId } from '@podium/model'
import type { ProviderCursor } from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import { captureLogs } from '../test-support/capture-logs'
import { openEventStoreSlice } from '../test-support/event-store-slice'
import { RUNTIME_EVENT_LOG_KIND } from './events'
import type { Subscription } from './types'

// Instants for the timestamp columns (`timestamptz` on Postgres); `ts` is the agent's
// own clock, a plain text column.
const T1 = '2026-09-01T01:00:00.000Z'
const T2 = '2026-09-01T02:00:00.000Z'

const CURSOR: ProviderCursor = { segmentId: 'seg-1', components: { seq: 7 } }

describe('EventsRepository: listKindSubjectSinceWithPrior (no test executes this today)', () => {
  it('returns the last row before the window followed by the window, for one subject only', async () => {
    const store = await openEventStoreSlice()
    // Two subjects with interleaved timestamps, so a read that forgets the
    // subject predicate returns rows in the same ORDER and is caught only by
    // which subjects come back.
    await store.events.appendEvent({ ts: '2026-01-01T00:00:00Z', kind: 'phase', subject: 'a' })
    await store.events.appendEvent({ ts: '2026-01-02T00:00:00Z', kind: 'phase', subject: 'b' })
    await store.events.appendEvent({ ts: '2026-01-03T00:00:00Z', kind: 'phase', subject: 'a' })
    await store.events.appendEvent({ ts: '2026-01-05T00:00:00Z', kind: 'phase', subject: 'b' })
    await store.events.appendEvent({ ts: '2026-01-06T00:00:00Z', kind: 'phase', subject: 'a' })
    await store.events.appendEvent({ ts: '2026-01-07T00:00:00Z', kind: 'phase', subject: 'a' })

    const rows = await store.events.listKindSubjectSinceWithPrior(
      'phase',
      'a',
      '2026-01-05T00:00:00Z',
    )

    expect(rows.map((r) => r.ts)).toEqual([
      // the carried-in value: subject a's newest row STRICTLY BEFORE the window
      '2026-01-03T00:00:00Z',
      '2026-01-06T00:00:00Z',
      '2026-01-07T00:00:00Z',
    ])
    expect(new Set(rows.map((r) => r.subject))).toEqual(new Set(['a']))
    await store.close()
  })

  it('breaks a prior-row timestamp tie by the highest id', async () => {
    const store = await openEventStoreSlice()
    // Same ts, so only the id tie-breaker decides which row is "the value
    // carried into the window". Both rows are the same subject and kind.
    const first = await store.events.appendEvent({
      ts: '2026-01-01T00:00:00Z',
      kind: 'phase',
      subject: 'a',
      payload: { which: 'first' },
    })
    const second = await store.events.appendEvent({
      ts: '2026-01-01T00:00:00Z',
      kind: 'phase',
      subject: 'a',
      payload: { which: 'second' },
    })
    expect(second).toBeGreaterThan(first)

    const rows = await store.events.listKindSubjectSinceWithPrior(
      'phase',
      'a',
      '2026-01-02T00:00:00Z',
    )

    expect(rows).toHaveLength(1)
    expect(rows[0]?.id).toBe(second)
    await store.close()
  })

  it('returns only the window when the subject has no row before it', async () => {
    const store = await openEventStoreSlice()
    // The prior lookup is a separate statement whose miss must not remove the
    // window rows, and must not fall back to another subject's prior row.
    await store.events.appendEvent({ ts: '2026-01-01T00:00:00Z', kind: 'phase', subject: 'other' })
    await store.events.appendEvent({ ts: '2026-01-04T00:00:00Z', kind: 'phase', subject: 'a' })

    const rows = await store.events.listKindSubjectSinceWithPrior(
      'phase',
      'a',
      '2026-01-02T00:00:00Z',
    )

    expect(rows.map((r) => r.subject)).toEqual(['a'])
    await store.close()
  })

  it('narrows by kind as well as subject', async () => {
    const store = await openEventStoreSlice()
    await store.events.appendEvent({ ts: '2026-01-03T00:00:00Z', kind: 'other', subject: 'a' })
    await store.events.appendEvent({ ts: '2026-01-04T00:00:00Z', kind: 'phase', subject: 'a' })

    const rows = await store.events.listKindSubjectSinceWithPrior(
      'phase',
      'a',
      '2026-01-02T00:00:00Z',
    )

    expect(rows.map((r) => r.kind)).toEqual(['phase'])
    await store.close()
  })
})

describe('EventsRepository: saveRuntimeEventProjectionCursor (executed, never named)', () => {
  it('advances the cursor forward', async () => {
    const store = await openEventStoreSlice()
    await store.events.saveRuntimeEventProjectionCursor('runtime.board.v1', 10, T1)
    expect(await store.events.runtimeEventProjectionCursor('runtime.board.v1')).toBe(10)
    await store.events.saveRuntimeEventProjectionCursor('runtime.board.v1', 25, T2)
    expect(await store.events.runtimeEventProjectionCursor('runtime.board.v1')).toBe(25)
    await store.close()
  })

  it('REFUSES to move the cursor backwards — the guard is in the upsert, not the caller', async () => {
    const store = await openEventStoreSlice()
    await store.events.saveRuntimeEventProjectionCursor('runtime.board.v1', 25, T1)
    // A projector that replays, or two projectors racing, must not rewind the
    // cursor: `pruneEventBatch` refuses to delete runtime events above it, so a
    // rewind would make already-projected rows undeletable rather than merely
    // re-projected. The condition lives in the ON CONFLICT clause, so a
    // conversion that keeps the upsert and drops its WHERE is silent here.
    await store.events.saveRuntimeEventProjectionCursor('runtime.board.v1', 5, T2)
    expect(await store.events.runtimeEventProjectionCursor('runtime.board.v1')).toBe(25)
    await store.close()
  })

  it('keeps projectors independent', async () => {
    const store = await openEventStoreSlice()
    // The equal case is deliberately NOT asserted here: writing 25 over 25
    // leaves 25 whether or not the guard fires, and the only column that would
    // tell them apart (`updated_at`) has no reader. A test of it would pass
    // against a dropped guard, which is worse than not having one.
    await store.events.saveRuntimeEventProjectionCursor('runtime.board.v1', 25, T1)
    expect(await store.events.runtimeEventProjectionCursor('runtime.board.v1')).toBe(25)
    expect(await store.events.runtimeEventProjectionCursor('other.projector')).toBe(0)
    await store.close()
  })

  it('reads an unknown projector as 0 rather than refusing', async () => {
    const store = await openEventStoreSlice()
    expect(await store.events.runtimeEventProjectionCursor('never-written')).toBe(0)
    await store.close()
  })
})

describe('EventsRepository: saveRuntimeEventCheckpoint (executed, never named)', () => {
  it('inserts, then overwrites every column of the same session on conflict', async () => {
    const store = await openEventStoreSlice()
    const sessionId = asSessionId('ses_1')
    await store.events.saveRuntimeEventCheckpoint({
      sessionId,
      observerGeneration: 1,
      cursor: CURSOR,
      turnEpoch: 4,
      closedTurnEpoch: null,
      updatedAt: T1,
    })
    await store.events.saveRuntimeEventCheckpoint({
      sessionId,
      observerGeneration: 2,
      cursor: { segmentId: 'seg-2', components: { seq: 9 } },
      turnEpoch: 5,
      closedTurnEpoch: 4,
      updatedAt: T2,
    })

    expect(await store.events.runtimeEventCheckpoint(sessionId)).toEqual({
      sessionId,
      observerGeneration: 2,
      cursor: { segmentId: 'seg-2', components: { seq: 9 } },
      turnEpoch: 5,
      closedTurnEpoch: 4,
      updatedAt: T2,
    })
    await store.close()
  })

  it('keeps a null closedTurnEpoch null rather than reading it as 0', async () => {
    const store = await openEventStoreSlice()
    const sessionId = asSessionId('ses_2')
    await store.events.saveRuntimeEventCheckpoint({
      sessionId,
      observerGeneration: 1,
      cursor: CURSOR,
      turnEpoch: 1,
      closedTurnEpoch: null,
      updatedAt: T1,
    })
    // `Number(null)` is 0, so the mapper's explicit null check is the only thing
    // standing between "no turn has closed" and "turn 0 closed".
    expect((await store.events.runtimeEventCheckpoint(sessionId))?.closedTurnEpoch).toBeNull()
    await store.close()
  })

  it('keeps one checkpoint per session', async () => {
    const store = await openEventStoreSlice()
    await store.events.saveRuntimeEventCheckpoint({
      sessionId: asSessionId('ses_a'),
      observerGeneration: 1,
      cursor: CURSOR,
      turnEpoch: 1,
      closedTurnEpoch: null,
      updatedAt: T1,
    })
    await store.events.saveRuntimeEventCheckpoint({
      sessionId: asSessionId('ses_b'),
      observerGeneration: 9,
      cursor: CURSOR,
      turnEpoch: 2,
      closedTurnEpoch: null,
      updatedAt: T2,
    })
    expect(
      (await store.events.runtimeEventCheckpoint(asSessionId('ses_a')))?.observerGeneration,
    ).toBe(1)
    expect(
      (await store.events.runtimeEventCheckpoint(asSessionId('ses_b')))?.observerGeneration,
    ).toBe(9)
    expect(await store.events.runtimeEventCheckpoint(asSessionId('ses_missing'))).toBeNull()
    await store.close()
  })
})

describe('EventsRepository: listRuntimeEventsAfter (executed, never named)', () => {
  it('returns runtime rows strictly above the id, ascending, bounded by the limit', async () => {
    const store = await openEventStoreSlice()
    const sessionId = asSessionId('ses_1')
    const ids: number[] = []
    for (let seq = 0; seq < 4; seq += 1) {
      ids.push(
        await store.events.appendEvent({
          ts: `2026-01-0${seq + 1}T00:00:00Z`,
          kind: RUNTIME_EVENT_LOG_KIND,
          subject: sessionId,
          payload: runtimeStateEvent(seq),
        }),
      )
    }

    const after = await store.events.listRuntimeEventsAfter(ids[0] as number, 2)

    expect(after.map((r) => r.id)).toEqual([ids[1], ids[2]])
    expect(after.every((r) => r.sessionId === sessionId)).toBe(true)
    await store.close()
  })

  it('ignores rows of any other kind, whatever their id', async () => {
    const store = await openEventStoreSlice()
    // The projection reads the log by id across all sessions, so the kind
    // predicate is the only thing keeping non-runtime rows out of a parse that
    // would throw on them.
    await store.events.appendEvent({ ts: 't', kind: 'issue.created', subject: 'iss_1' })
    const runtimeId = await store.events.appendEvent({
      ts: 't',
      kind: RUNTIME_EVENT_LOG_KIND,
      subject: asSessionId('ses_1'),
      payload: runtimeStateEvent(0),
    })
    await store.events.appendEvent({ ts: 't', kind: 'issue.updated', subject: 'iss_1' })

    const after = await store.events.listRuntimeEventsAfter(0, 128)

    expect(after.map((r) => r.id)).toEqual([runtimeId])
    await store.close()
  })
})

describe('EventsRepository: a stored runtime event that no longer parses (POD-8004)', () => {
  const deleted = {
    // POD-8004 deleted the `workspace` / `cwd-changed` arm.
    cwd: { ...runtimeStateEvent(0), t: 'workspace', ev: { ev: 'cwd-changed', cwd: '/repo/wt' } },
    // POD-8002 deleted the metadata title, model and colour arms.
    title: {
      ...runtimeStateEvent(0),
      t: 'metadata',
      change: { kind: 'title', source: 'osc', title: 'Old title' },
    },
  }

  it('is skipped with one warning naming its id and type, and later rows are read', async () => {
    const store = await openEventStoreSlice()
    const logs = captureLogs()
    try {
      const append = (payload: unknown) =>
        store.events.appendEvent({
          ts: 't',
          kind: RUNTIME_EVENT_LOG_KIND,
          subject: asSessionId('ses_1'),
          payload,
        })
      const first = await append(runtimeStateEvent(0))
      const cwd = await append(deleted.cwd)
      const title = await append(deleted.title)
      const later = await append(runtimeStateEvent(1))

      expect((await store.events.listRuntimeEventsAfter(0, 128)).map((r) => r.id)).toEqual([
        first,
        later,
      ])
      // A batch made only of skipped rows reads on instead of ending the drain.
      expect((await store.events.listRuntimeEventsAfter(first, 2)).map((r) => r.id)).toEqual([
        later,
      ])
      const warnings = logs
        .at('warn')
        .filter((r) => r.msg === 'runtime event skipped: it no longer parses')
      expect(warnings.map((r) => [r.seq, r.type])).toEqual([
        [cwd, 'workspace/cwd-changed'],
        [title, 'metadata/title'],
      ])
    } finally {
      logs.restore()
      await store.close()
    }
  })
})

describe('EventsRepository: the mode: boolean columns (spec rule 28)', () => {
  // `deliver_nudge`, `deliver_notify` and `enabled` are
  // integer({ mode: 'boolean' }) in schema.ts. A mapper that read them with
  // `Number(x) !== 0` would report every subscription as disabled after the
  // conversion, so each is asserted in BOTH states rather than at its default.
  function subscription(over: Partial<Subscription>): Subscription {
    return {
      id: 'sub_1',
      subscriberKind: 'session',
      subscriberId: 'ses_1',
      event: 'issue.updated',
      sourceKind: 'issue',
      sourceRef: 'iss_1',
      deliverNudge: false,
      deliverNotify: false,
      origin: 'custom',
      enabled: false,
      createdAt: T1,
      ...over,
    }
  }

  it('round-trips all three flags set', async () => {
    const store = await openEventStoreSlice()
    await store.events.addSubscription(
      subscription({ deliverNudge: true, deliverNotify: true, enabled: true }),
    )
    expect(await store.events.getSubscription('sub_1')).toMatchObject({
      deliverNudge: true,
      deliverNotify: true,
      enabled: true,
    })
    await store.close()
  })

  it('round-trips all three flags clear', async () => {
    const store = await openEventStoreSlice()
    await store.events.addSubscription(subscription({}))
    expect(await store.events.getSubscription('sub_1')).toMatchObject({
      deliverNudge: false,
      deliverNotify: false,
      enabled: false,
    })
    await store.close()
  })

  it('filters on enabled in SQL, not on a mapped value', async () => {
    const store = await openEventStoreSlice()
    await store.events.addSubscription(subscription({ id: 'sub_on', enabled: true }))
    await store.events.addSubscription(subscription({ id: 'sub_off', enabled: false }))
    // `listMatchingSubscriptions` compares the column in the WHERE clause, so
    // it is a second place the declared mode has to be honoured.
    expect(
      (
        await store.events.listMatchingSubscriptions({
          events: ['issue.updated'],
          sources: ['iss_1'],
          anchorIssueIds: [],
        })
      ).map((s) => s.id),
    ).toEqual(['sub_on'])
    await store.close()
  })

  it('setSubscriptionEnabled flips the stored flag both ways', async () => {
    const store = await openEventStoreSlice()
    await store.events.addSubscription(subscription({ enabled: false }))
    expect(await store.events.setSubscriptionEnabled('sub_1', true)).toBe(true)
    expect((await store.events.getSubscription('sub_1'))?.enabled).toBe(true)
    expect(await store.events.setSubscriptionEnabled('sub_1', false)).toBe(true)
    expect((await store.events.getSubscription('sub_1'))?.enabled).toBe(false)
    // No row: no update.
    expect(await store.events.setSubscriptionEnabled('sub_missing', true)).toBe(false)
    await store.close()
  })

  it('listSubscriptions carries the flags too', async () => {
    const store = await openEventStoreSlice()
    await store.events.addSubscription(
      subscription({ deliverNudge: true, deliverNotify: false, enabled: true }),
    )
    expect(await store.events.listSubscriptions({ subscriberId: 'ses_1' })).toMatchObject([
      { deliverNudge: true, deliverNotify: false, enabled: true },
    ])
    await store.close()
  })
})

describe('EventsRepository: activateBackgroundSteward (executed, never named)', () => {
  it('claims once, seeding both the cursor and its ownership watermark at the log head', async () => {
    const store = await openEventStoreSlice()
    await store.events.appendEvent({ ts: 't', kind: 'issue.created', subject: 'iss_1' })
    const head = await store.events.maxEventId()

    const claimed = await store.events.activateBackgroundSteward()

    expect(claimed).toBe(head)
    expect(await store.events.getStewardState('cursor')).toBe(String(head))
    expect(await store.events.getStewardState('background-worker-ownership-v1')).toBe(String(head))
    await store.close()
  })

  it('a second activation returns undefined and does not rewind the cursor', async () => {
    const store = await openEventStoreSlice()
    await store.events.appendEvent({ ts: 't', kind: 'issue.created', subject: 'iss_1' })
    await store.events.activateBackgroundSteward()
    // The steward has since advanced its own cursor. A second activation must
    // not reseed it at the (now much higher) head, or the events between are
    // skipped; and must not reseed at the old head either.
    await store.events.setStewardState('cursor', '1')
    await store.events.appendEvent({ ts: 't', kind: 'issue.created', subject: 'iss_2' })

    expect(await store.events.activateBackgroundSteward()).toBeUndefined()
    expect(await store.events.getStewardState('cursor')).toBe('1')
    await store.close()
  })

  it('seeds at 0 on an empty log', async () => {
    const store = await openEventStoreSlice()
    expect(await store.events.activateBackgroundSteward()).toBe(0)
    expect(await store.events.getStewardState('cursor')).toBe('0')
    await store.close()
  })
})

/** A minimal well-formed `RuntimeEvent`, so the log rows parse on read. */
function runtimeStateEvent(seq: number) {
  return {
    t: 'state' as const,
    change: { kind: 'activity' as const },
    at: '2026-01-01T00:00:00Z',
    provenance: 'live' as const,
    cursor: { segmentId: 'runtime-segment', components: { seq } },
    observerGeneration: 1,
    turnEpoch: 1,
  }
}
