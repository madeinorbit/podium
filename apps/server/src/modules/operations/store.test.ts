import { openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { describe, expect, it, vi } from 'vitest'
import { runDrizzleMigrations } from '../../migrations'
import { DRIZZLE_MIGRATIONS } from '../../migrations/drizzle-manifest.generated'
import { selfHostedQueriesOver } from '../../test-support/self-hosted-queries'
import { createJobKinds, type JobRunContext } from '../jobs/kinds'
import { OPERATION_CLEANUP_RETRY_MS } from './cleanup'
import { defineOperationCleanupJob } from './cleanup-job'
import { OperationStore, type PersistedOperation } from './store'

/** A real database over the real migration chain — the operations table has to
 *  come from the committed migration, not from DDL a test invented. */
function store(): OperationStore {
  return storeWithHandle()[0]
}

/**
 * The same store, with the handle beside it.
 *
 * SETUP CHANGE (POD-3415): the two tests that need to write a payload this
 * binary cannot parse used to reach through the store for its handle. A
 * converted repository holds a drizzle instance and no handle at all, so the
 * test opens the database it already owns and keeps it, rather than digging one
 * out of the object under test. It is the same database either way — the store
 * is built over this exact handle.
 */
function storeWithHandle(): [OperationStore, SqlDatabase] {
  const db = openDatabase(':memory:')
  runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)
  return [new OperationStore(selfHostedQueriesOver(db)), db]
}

const op = (over: Partial<PersistedOperation> = {}): PersistedOperation => ({
  id: 'op_1',
  kind: 'test',
  exclusionGroup: 'lifecycle',
  state: 'running',
  createdAt: 1000,
  updatedAt: 1000,
  steps: [{ id: 'first', state: 'running' }],
  ...over,
})

describe('OperationStore round-trip', () => {
  it('returns what it was given, parsed', async () => {
    const s = store()
    await s.insert(op())
    const row = await s.get('op_1')
    expect(row?.state).toBe('running')
    expect(row?.operation?.steps?.[0]?.id).toBe('first')
    expect(row?.finishedAt).toBeNull()
  })

  it('keeps a field it does not know across a write it did not originate', async () => {
    // The successor-server case: this binary re-persists an operation carrying
    // a field only a newer one understands. Dropping it here would corrupt the
    // newer server's state the moment an older one touched the row.
    const s = store()
    await s.insert({ ...op(), aFieldAddedNextYear: 'keep me' } as PersistedOperation)
    const read = (await s.get('op_1'))?.operation as Record<string, unknown>
    await s.update({ ...(read as unknown as PersistedOperation), updatedAt: 2000 })
    expect(((await s.get('op_1'))?.operation as Record<string, unknown>).aFieldAddedNextYear).toBe(
      'keep me',
    )
  })

  it('preserves unknown fields across two writes from snapshots without them', async () => {
    const s = store()
    await s.insert({
      ...op(),
      future: { value: ['keep', null] },
      steps: [
        {
          id: 'first',
          state: 'running',
          futureStep: 42,
          detail: 'clear me',
          progress: { done: 0, total: 3, futureProgress: true },
        },
      ],
    })
    for (const done of [1, 2]) {
      await s.update(
        op({
          updatedAt: 1000 + done,
          steps: [{ id: 'first', state: 'running', progress: { done, total: 3 } }],
        }),
      )
      const payload = JSON.parse((await s.get('op_1'))!.payload)
      expect(payload.future).toEqual({ value: ['keep', null] })
      expect(payload.steps[0]).toEqual({
        id: 'first',
        state: 'running',
        futureStep: 42,
        progress: { done, total: 3, futureProgress: true },
      })
    }
  })

  it('matches nested unknown fields by id while removing known array members', async () => {
    const s = store()
    await s.insert(
      op({
        steps: [
          { id: 'first', state: 'running', future: 'first' },
          { id: 'second', state: 'pending', future: 'second' },
        ],
      }),
    )
    await s.update(op({ steps: [{ id: 'second', state: 'running' }] }))
    expect(JSON.parse((await s.get('op_1'))!.payload).steps).toEqual([
      { id: 'second', state: 'running', future: 'second' },
    ])
  })

  it.each([
    'not JSON',
    '{ "id":"op_1", "kind":"test", "state":"future" }',
  ])('updates columns without touching an unreadable payload: %s', async (payload) => {
    const [s, db] = storeWithHandle()
    await s.insert(op())
    db.prepare('UPDATE operations SET payload = ? WHERE id = ?').run(payload, 'op_1')
    await s.update(op({ state: 'done', finishedAt: 2000, updatedAt: 2000 }))
    expect(await s.get('op_1')).toMatchObject({ payload, state: 'done', finishedAt: 2000 })
  })

  it('serializes competing payload additions without losing either', async () => {
    const s = store()
    await s.insert(op())
    await Promise.all([s.update({ ...op(), futureA: 'a' }), s.update({ ...op(), futureB: 'b' })])
    expect(JSON.parse((await s.get('op_1'))!.payload)).toMatchObject({ futureA: 'a', futureB: 'b' })
  })

  it('joins an enclosing transaction and rolls back its payload and columns', async () => {
    const [, db] = storeWithHandle()
    const queries = selfHostedQueriesOver(db)
    const s = new OperationStore(queries)
    await s.insert({ ...op(), future: 'keep' })
    const before = await s.get('op_1')
    await expect(
      queries.createOrJoinTransaction(async () => {
        await s.update(op({ updatedAt: 2000 }))
        expect(JSON.parse((await s.get('op_1'))!.payload).future).toBe('keep')
        await s.update(op({ state: 'done', finishedAt: 3000 }))
        throw new Error('rollback')
      }),
    ).rejects.toThrow('rollback')
    expect(await s.get('op_1')).toEqual(before)
  })

  it('serves the stored bytes verbatim alongside the parse', async () => {
    const s = store()
    await s.insert(op())
    expect(JSON.parse((await s.get('op_1'))?.payload ?? '{}').kind).toBe('test')
  })

  it('mirrors the terminal stamp into its column', async () => {
    const s = store()
    await s.insert(op())
    await s.update({ ...op(), state: 'done', updatedAt: 5000, finishedAt: 5000 })
    expect(await s.get('op_1')).toMatchObject({ state: 'done', finishedAt: 5000, updatedAt: 5000 })
  })

  it('stays readable through its columns when the payload is not parseable here', async () => {
    // A state from a server newer than this binary. Single-flight must still
    // hold, which is the reason `state` is a column at all.
    const [s, db] = storeWithHandle()
    await s.insert(op())
    db.prepare('UPDATE operations SET payload = ? WHERE id = ?').run(
      '{"id":"op_1","kind":"test","state":"quiescing"}',
      'op_1',
    )
    const row = await s.get('op_1')
    expect(row?.operation).toBeNull()
    expect(row?.state).toBe('running')
    expect((await s.activeByGroup('lifecycle'))?.id).toBe('op_1')
  })
})

describe('claimGroup is single-flight itself', () => {
  /**
   * WHY EVERY RACE HERE IS TWO CALLS IN ONE TICK, never `await` then `await`.
   * The defect this method exists for (POD-3524) was invisible to a sequential
   * test: run one claim to completion and the second one sees the row and
   * refuses, on the broken code and the fixed code alike. Only two claims in
   * flight at once can tell them apart, so `Promise.all` here never holds an
   * `await` inside the array literal (spec rule 59).
   */
  it('writes the row and hands the group to the caller', async () => {
    const s = store()
    expect(await s.claimGroup(op())).toEqual({ claimed: true })
    expect((await s.get('op_1'))?.state).toBe('running')
  })

  it('writes exactly what an unconditional insert would have written', async () => {
    // The values travel as eight bound parameters rather than through the
    // builder's `values()`, so this pins them to `rowFor` — a column dropped or
    // reordered in the claim would otherwise only show up as a missing field
    // somewhere downstream.
    const claimed = store()
    const inserted = store()
    const subject = { ...op(), aFieldAddedNextYear: 'keep me' } as PersistedOperation
    await claimed.claimGroup(subject)
    await inserted.insert(subject)
    expect(await claimed.get('op_1')).toEqual(await inserted.get('op_1'))
  })

  it('gives the group to exactly one of two claims racing in the same tick', async () => {
    const s = store()
    const [first, second] = await Promise.all([
      s.claimGroup(op()),
      s.claimGroup(op({ id: 'op_2' })),
    ])
    expect([first.claimed, second.claimed].filter(Boolean)).toHaveLength(1)
    expect(await s.history('test')).toHaveLength(1)
  })

  it('names the operation that took the group', async () => {
    const s = store()
    const [, loser] = await Promise.all([s.claimGroup(op()), s.claimGroup(op({ id: 'op_2' }))])
    expect(loser).toEqual({ claimed: false, heldBy: await s.get('op_1') })
  })

  it('refuses while any non-terminal state holds the group', async () => {
    for (const live of ['pending', 'running', 'waiting'] as const) {
      const s = store()
      await s.insert(op({ state: live }))
      expect(await s.claimGroup(op({ id: 'op_2' }))).toMatchObject({ claimed: false })
    }
  })

  it('lets the next operation in once the group reaches an outcome', async () => {
    for (const terminal of ['done', 'failed', 'canceled'] as const) {
      const s = store()
      await s.insert(op({ state: terminal, finishedAt: 2000 }))
      expect(await s.claimGroup(op({ id: 'op_2' }))).toEqual({ claimed: true })
    }
  })

  it('treats a state it has never heard of as holding the group', async () => {
    // The downgrade case, and the direction it has to fail in: a successor
    // server wrote `quiescing`, this binary cannot say whether that is over, so
    // it refuses to start a second operation rather than running one alongside.
    const [s, db] = storeWithHandle()
    await s.insert(op())
    // SETUP EDIT: the state COLUMN is what the predicate reads, and no value of
    // `PersistedOperation.state` can spell a state this binary does not know —
    // that is the point of the case. The same seam the payload test above uses.
    db.prepare('UPDATE operations SET state = ? WHERE id = ?').run('quiescing', 'op_1')
    expect(await s.claimGroup(op({ id: 'op_2' }))).toMatchObject({
      claimed: false,
      heldBy: { id: 'op_1', state: 'quiescing' },
    })
  })

  it('does not let one group refuse another racing beside it', async () => {
    const s = store()
    const [lifecycle, reindex] = await Promise.all([
      s.claimGroup(op()),
      s.claimGroup(op({ id: 'op_2', exclusionGroup: 'reindex' })),
    ])
    expect([lifecycle, reindex]).toEqual([{ claimed: true }, { claimed: true }])
  })
})

describe('activeByGroup is single-flight’s question', () => {
  it('finds the live operation in the group', async () => {
    const s = store()
    await s.insert(op())
    expect((await s.activeByGroup('lifecycle'))?.id).toBe('op_1')
  })

  it('answers nothing once the operation reaches an outcome', async () => {
    for (const terminal of ['done', 'failed', 'canceled'] as const) {
      const s = store()
      await s.insert(op({ state: terminal }))
      expect(await s.activeByGroup('lifecycle')).toBeUndefined()
    }
  })

  it('holds for every non-terminal state, waiting included', async () => {
    for (const live of ['pending', 'running', 'waiting'] as const) {
      const s = store()
      await s.insert(op({ state: live }))
      expect((await s.activeByGroup('lifecycle'))?.state).toBe(live)
    }
  })

  it('does not let one group block another', async () => {
    const s = store()
    await s.insert(op())
    await s.insert(op({ id: 'op_2', exclusionGroup: 'reindex' }))
    expect((await s.activeByGroup('reindex'))?.id).toBe('op_2')
  })

  it('prefers the newest when history and a live operation share a group', async () => {
    const s = store()
    await s.insert(op({ id: 'old', state: 'done', createdAt: 1, updatedAt: 1, finishedAt: 1 }))
    await s.insert(op({ id: 'new', createdAt: 9, updatedAt: 9 }))
    expect((await s.activeByGroup('lifecycle'))?.id).toBe('new')
  })
})

describe('history and retention', () => {
  const many = async (s: OperationStore, count: number, kind = 'test') => {
    for (let i = 0; i < count; i++) {
      const id = kind === 'test' ? `op_${i}` : `${kind}_${i}`
      await s.insert(op({ id, kind, state: 'done', createdAt: i, updatedAt: i, finishedAt: i }))
    }
  }

  it('lists newest first, capped', async () => {
    const s = store()
    await many(s, 5)
    expect((await s.history('test', 3)).map((r) => r.id)).toEqual(['op_4', 'op_3', 'op_2'])
  })

  it('scopes to a kind, and lists across kinds when asked for none', async () => {
    const s = store()
    await many(s, 2)
    await s.insert(
      op({ id: 'move', kind: 'server-move', state: 'done', createdAt: 7, updatedAt: 7 }),
    )
    expect((await s.history('server-move')).map((r) => r.id)).toEqual(['move'])
    expect((await s.history()).length).toBe(3)
  })

  it('defaults to twenty, the retention the spec fixes', async () => {
    const s = store()
    await many(s, 25)
    expect((await s.history('test')).length).toBe(20)
  })

  it('sweeps down to the newest twenty and says how many went', async () => {
    const s = store()
    await many(s, 25)
    expect(await s.sweepRetention('test')).toBe(5)
    expect((await s.history('test', 100)).map((r) => r.id)).toContain('op_24')
    expect(await s.get('op_0')).toBeUndefined()
    expect((await s.history('test', 100)).length).toBe(20)
  })

  it('never sweeps a live operation, however old', async () => {
    const s = store()
    await s.insert(op({ id: 'ancient', state: 'running', createdAt: -1, updatedAt: -1 }))
    await many(s, 25)
    await s.sweepRetention('test')
    expect(await s.get('ancient')).toBeDefined()
    expect((await s.activeByGroup('lifecycle'))?.id).toBe('ancient')
  })

  it('leaves the history of another kind alone', async () => {
    const s = store()
    await many(s, 25)
    await many(s, 3, 'server-move')
    await s.sweepRetention('test')
    expect((await s.history('server-move', 100)).length).toBe(3)
  })
})

/**
 * GOLDEN, written against the unconverted synchronous code before its
 * conversion [POD-3415, spec §6 rule 10 of the Stage A checklist].
 *
 * `markTerminal` is the one member of this class the coverage census (POD-3244)
 * records as EXECUTED BUT NEVER NAMED: `engine.test.ts` walks it on the way to
 * something else, so nothing pinned what it does. What it does is the whole
 * reason it exists apart from {@link OperationStore.update} — it stamps the
 * COLUMNS and leaves the payload byte-for-byte as found, because the row it was
 * written for is one this binary could not parse and must not rewrite.
 */
describe('markTerminal stamps the columns and never the payload', () => {
  it('leaves an unparseable payload byte-for-byte as found', async () => {
    // The downgrade case the method exists for: a successor server wrote a
    // state this binary has never heard of. Something must release the
    // exclusion group; rewriting the bytes would destroy the newer server's
    // record of what actually happened.
    const [s, db] = storeWithHandle()
    await s.insert(op())
    const foreign = '{"id":"op_1","kind":"test","state":"quiescing","aFieldFromNextYear":1}'
    db.prepare('UPDATE operations SET payload = ? WHERE id = ?').run(foreign, 'op_1')

    await s.markTerminal('op_1', 'failed', 7000)

    const row = await s.get('op_1')
    expect(row?.payload).toBe(foreign)
    expect(row?.operation).toBeNull()
    expect(row?.state).toBe('failed')
  })

  it('writes the one timestamp into BOTH updated_at and finished_at', async () => {
    // The signature takes `at` once and the statement binds it twice. A
    // conversion that bound it to only one of the two would leave the operation
    // ageable forever, or unfinished forever, and nothing else here would say so.
    const s = store()
    await s.insert(op())
    await s.markTerminal('op_1', 'canceled', 4242)
    expect(await s.get('op_1')).toMatchObject({
      state: 'canceled',
      updatedAt: 4242,
      finishedAt: 4242,
    })
  })

  it('leaves the columns it does not name alone', async () => {
    // kind, exclusion_group and created_at are not in the statement. A
    // conversion that named every column of the table would bind them anyway.
    const s = store()
    await s.insert(op({ kind: 'server-move', exclusionGroup: 'lifecycle', createdAt: 1234 }))
    await s.markTerminal('op_1', 'done', 9999)
    expect(await s.get('op_1')).toMatchObject({
      kind: 'server-move',
      exclusionGroup: 'lifecycle',
      createdAt: 1234,
    })
  })

  it('releases the group to single-flight', async () => {
    // Why the caller reaches for it at all.
    const s = store()
    await s.insert(op())
    expect(await s.activeByGroup('lifecycle')).toBeDefined()
    await s.markTerminal('op_1', 'failed', 3)
    expect(await s.activeByGroup('lifecycle')).toBeUndefined()
  })

  it('stamps only the row it names', async () => {
    const s = store()
    await s.insert(op())
    await s.insert(op({ id: 'op_2', exclusionGroup: 'reindex' }))
    await s.markTerminal('op_1', 'failed', 3)
    expect((await s.get('op_2'))?.state).toBe('running')
    expect((await s.get('op_2'))?.finishedAt).toBeNull()
  })
})

/**
 * ORDERING, pinned because nothing pinned it [POD-3415, spec §6 rule 14].
 *
 * Both reads below carry `ORDER BY created_at DESC` and both survived a
 * mutation to ASC with the whole 104-test lane green. The reason is the same in
 * each case: every existing test seeds rows the terminal filter alone can
 * separate, so the sort never decides an answer. These two seed rows it must.
 */
describe('newest-first is a contract, not an accident', () => {
  it('activeByGroup answers the NEWEST when a group holds more than one live operation', async () => {
    // Single-flight (P6) says a group holds at most one non-terminal operation,
    // so the sort only decides anything once that invariant is already broken —
    // which is exactly when adoption has to pick, and it picks the newest. A
    // test that seeds one live row cannot tell DESC from ASC.
    const s = store()
    await s.insert(op({ id: 'older', state: 'running', createdAt: 1, updatedAt: 1 }))
    await s.insert(op({ id: 'newer', state: 'running', createdAt: 9, updatedAt: 9 }))
    expect((await s.activeByGroup('lifecycle'))?.id).toBe('newer')
  })

  it('active lists every live operation newest first', async () => {
    // Two groups, so both rows survive the terminal filter and the order is the
    // only thing under test.
    const s = store()
    await s.insert(op({ id: 'oldest', createdAt: 1, updatedAt: 1 }))
    await s.insert(op({ id: 'middle', exclusionGroup: 'reindex', createdAt: 5, updatedAt: 5 }))
    await s.insert(op({ id: 'newest', exclusionGroup: 'server-move', createdAt: 9, updatedAt: 9 }))
    expect((await s.active()).map((r) => r.id)).toEqual(['newest', 'middle', 'oldest'])
  })
})

describe('durable update approvals', () => {
  it('retains the prior approval through cancellation and history retention', async () => {
    const db = openDatabase(':memory:')
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)
    try {
      const s = new OperationStore(selfHostedQueriesOver(db))
      const approval = (
        id: string,
        version: string,
        createdAt: number,
        state: PersistedOperation['state'] = 'done',
      ) =>
        op({
          id,
          kind: 'update',
          createdBy: 'user',
          createdAt,
          state,
          details: { channel: 'dev', target: { version, critical: false, artifacts: {} } },
        })
      expect(await s.approvedTarget('dev')).toBeUndefined()
      await s.insert(approval('a', 'A', 1))
      await s.insert(approval('b', 'B', 2, 'running'))
      await s.sweepRetention('update', 0)
      expect(
        (await new OperationStore(selfHostedQueriesOver(db)).approvedTarget('dev'))?.version,
      ).toBe('B')
      await s.update(approval('b', 'B', 2, 'canceled'))
      await s.sweepRetention('update', 0)
      expect(
        (await new OperationStore(selfHostedQueriesOver(db)).approvedTarget('dev'))?.version,
      ).toBe('A')
      expect(await s.approvedTarget('edge')).toBeUndefined()
      await s.insert({ ...approval('system', 'C', 3), createdBy: 'system' })
      expect((await s.approvedTarget('dev'))?.version).toBe('A')
      await s.insert(approval('d', 'D', 4))
      await s.sweepRetention('update', 0)
      expect((await s.approvedTarget('dev'))?.version).toBe('D')
      expect(await s.get('a')).toBeUndefined()
    } finally {
      db.close()
    }
  })
})

/**
 * THE CLEANUP RETRY IS A JOB (POD-8127, `cleanup.ts`): the store schedules it in the write that
 * first marks a terminal row's cleanup pending, and its run answers `again` while one is left.
 */
describe('operations.cleanup', () => {
  const pending = {
    status: 'pending',
    pending: [{ what: 'operation cleanup', retryable: true }],
  }
  const canceled = (updatedAt: number, cleanup: unknown) =>
    op({ state: 'canceled', finishedAt: 2000, updatedAt, details: { cleanup } })

  it('is scheduled once, by the write that first marks a terminal row cleanup-pending', async () => {
    const db = openDatabase(':memory:')
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)
    let scheduled = 0
    const s = new OperationStore(selfHostedQueriesOver(db), async () => {
      scheduled++
    })
    await s.insert(op())
    // A live row's details say nothing yet: no job.
    await s.update(op({ updatedAt: 1500, details: { cleanup: pending } }))
    expect(scheduled).toBe(0)
    await s.update(canceled(2000, pending))
    expect(scheduled).toBe(1)
    expect((await s.pendingCleanup()).map((row) => row.id)).toEqual(['op_1'])
    // A retry that leaves it pending schedules nothing: the run answers its own `again`.
    await s.update(canceled(2100, pending))
    expect(scheduled).toBe(1)
    await s.update(canceled(2200, { status: 'complete' }))
    expect(scheduled).toBe(1)
    expect(await s.pendingCleanup()).toEqual([])
  })

  it('retries through the engine, again after a minute while one is pending, then ends', async () => {
    const job = defineOperationCleanupJob(createJobKinds())
    expect(job.lane).toBe('machine-link')
    expect(job.recurring).toBeUndefined()
    let left = 1
    const retryPendingCleanup = vi.fn(async () => 0)
    const ctx = {
      kind: job.kind,
      store: { operations: { pendingCleanup: async () => Array.from({ length: left }) } },
      machine: { live: { operations: { engine: { retryPendingCleanup } } } },
    } as unknown as JobRunContext<undefined>
    expect(await job.run(ctx)).toEqual({ again: { delayMs: OPERATION_CLEANUP_RETRY_MS } })
    left = 0
    expect(await job.run(ctx)).toBe('done')
    expect(retryPendingCleanup).toHaveBeenCalledTimes(2)
    await expect(
      job.run({ ...ctx, machine: undefined } as JobRunContext<undefined>),
    ).rejects.toThrow('needs its workspace')
  })
})
