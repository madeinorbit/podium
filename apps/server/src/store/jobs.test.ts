/**
 * The background job table and its runner (POD-7291), over a real store on both engines: the
 * schedule upsert, the one guarded claim, holds by the database's clock, renewals and the late
 * finish, the atomic finish, retries and parking, the idle cost of a poll, and that none of it
 * writes a change-log row or takes a workspace's write lock.
 */
import { addSink, createRingBufferSink } from '@podium/logger'
import { asWorkspaceId, type WorkspaceId } from '@podium/model'
import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createJobKinds, type JobKinds, NO_PAYLOAD } from '../modules/jobs/kinds'
import { JobRunner, type JobRunResult } from '../modules/jobs/runner'
import { scheduleJob, wakeJobKind } from '../modules/jobs/schedule'
import { currentReaction, type ReactionScope, runInsideReaction } from '../modules/reactions/depth'
import type { SessionStore, StoreDatabase } from '../store'
import { crashBetweenEffectAndFinish, runJobNow, runJobTwice } from '../test-support/jobs'
import { openTestStore } from '../test-support/open-test-store'
import { testStoreEngine } from '../test-support/pg-test-database'
import {
  countStatements,
  expectArmed,
  expectConstantStatements,
  type StatementPin,
} from '../test-support/statement-count'
import { openWorkspaceStores } from '../test-support/workspace-stores'
import { probeStatements, type StatementProbeHolder } from './executor/statement-probe'
import { storeTables } from './executor/sync-drizzle'
import { GLOBAL_CONTEXT } from './executor/transaction-context'
import type { JobHold, ScheduleJobRow } from './jobs'

let store: SessionStore
let database: StoreDatabase
let kinds: JobKinds

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** A marker row the handlers write: an install-level job row of its own kind. */
const MARKER = 'test.marker'
const markerOf = (key: string) => database.jobs.get('', MARKER, key)
const writeMarker = (key: string) =>
  database.jobs.schedule({
    workspace: '',
    kind: MARKER,
    key,
    lane: 'worker',
    delayMs: 3_600_000,
    payloadJson: null,
  })

beforeEach(async () => {
  store = await openTestStore(':memory:')
  database = store.database
  kinds = createJobKinds()
  // This registry tests synthetic kinds only. Postpone every row boot already made due,
  // including install-scoped secrets.seal as well as the workspace's retention and usage jobs.
  for (const { workspaceId, kind, key } of await database.jobs.due('worker', 100)) {
    const row = await database.jobs.claim({
      workspace: workspaceId,
      kind,
      key,
      lane: 'worker',
      holder: 'fixture',
      holdMs: 1_000,
    })
    if (row)
      await database.jobs.finish(
        { workspaceId, kind, key, holder: 'fixture', attempt: row.attempt },
        { kind: 'again', delayMs: 86_400_000 },
      )
  }
})

afterEach(async () => {
  vi.restoreAllMocks()
  await store.close()
})

describe('scheduling', () => {
  for (const finish of ['return', 'commit'] as const) {
    it(`parks a waiting handler via ${finish} until an explicit wake`, async () => {
      const kind = kinds.define({
        kind: 'test.waiting',
        payload: NO_PAYLOAD,
        maxItems: 1,
        run: async (ctx) => {
          const outcome = { park: 'waiting for a prerequisite' }
          if (finish === 'commit') return await ctx.commit(() => writeMarker('waiting'), outcome)
          return outcome
        },
      })
      await scheduleJob(database, kind, { workspaceId: store.workspaceId, payload: undefined })
      const runner = new JobRunner({ database, kinds, lane: 'worker' })
      try {
        expect(await runner.runNow(kind.kind, store.workspaceId, '')).toMatchObject({
          outcome: 'parked',
          attempt: 1,
        })
        expect(await database.jobs.get(store.workspaceId, kind.kind, '')).toMatchObject({
          dueAt: null,
          parkedAt: expect.any(Number),
          lastError: 'waiting for a prerequisite',
        })
        expect(await runner.runNow(kind.kind, store.workspaceId, '')).toBeUndefined()
        await wakeJobKind(database, store.workspaceId, kind)
        expect(await database.jobs.get(store.workspaceId, kind.kind, '')).toMatchObject({
          dueAt: expect.any(Number),
          parkedAt: null,
          attempt: 0,
        })
        if (finish === 'commit') expect(await markerOf('waiting')).toBeDefined()
      } finally {
        await runner.close(0)
      }
    })
  }

  it('keeps a recurring kind at its cadence when its handler asks to park', async () => {
    const kind = kinds.define({
      kind: 'test.recurring-wait',
      payload: NO_PAYLOAD,
      maxItems: 1,
      recurring: { everyMs: 60_000 },
      run: async () => ({ park: 'waiting' }),
    })
    expect(await runJobNow(database, kinds, { kind: kind.kind })).toMatchObject({
      outcome: 'again',
    })
    const row = await database.jobs.get('', kind.kind, '')
    expect(row).toMatchObject({ parkedAt: null, lastError: 'waiting' })
    expect((row?.dueAt ?? 0) - (row?.updatedAt ?? 0)).toBe(60_000)
  })

  it('wakes only the named workspace and kind, without replacing saved payloads', async () => {
    const rows = [
      { workspace: store.workspaceId, kind: 'test.waiting', key: 'target' },
      { workspace: asWorkspaceId('other-workspace'), kind: 'test.waiting', key: 'other-workspace' },
      { workspace: store.workspaceId, kind: 'test.unrelated', key: 'other-kind' },
    ]
    for (const row of rows) {
      await database.jobs.schedule({ ...row, lane: 'worker', dueAt: 0, payloadJson: '{"saved":1}' })
      const claim = await database.jobs.claim({
        ...row,
        lane: 'worker',
        holder: 'test',
        holdMs: 60_000,
      })
      if (!claim) throw new Error('the fixture job was not claimed')
      await database.jobs.finish(
        {
          workspaceId: row.workspace,
          kind: row.kind,
          key: row.key,
          holder: 'test',
          attempt: claim.attempt,
        },
        { kind: 'park', lastError: 'waiting' },
      )
    }
    expect(await database.jobs.wake(store.workspaceId, 'test.waiting')).toBe(1)
    expect(await database.jobs.get(store.workspaceId, 'test.waiting', 'target')).toMatchObject({
      dueAt: expect.any(Number),
      parkedAt: null,
      payloadJson: '{"saved":1}',
    })
    for (const row of rows.slice(1)) {
      expect(await database.jobs.get(row.workspace, row.kind, row.key)).toMatchObject({
        dueAt: null,
        parkedAt: expect.any(Number),
        payloadJson: '{"saved":1}',
      })
    }
  })

  it('wakes any number of parked jobs in one indexed statement', async () => {
    await expectConstantStatements(
      {
        name: 'wake a workspace job kind',
        async setup(size) {
          const kind = `test.wake-${size}`
          for (let i = 0; i < size; i++) {
            const row = { workspace: store.workspaceId, kind, key: String(i) }
            await database.jobs.schedule({ ...row, lane: 'worker', dueAt: 0, payloadJson: null })
            const claim = await database.jobs.claim({
              ...row,
              lane: 'worker',
              holder: 'test',
              holdMs: 60_000,
            })
            if (!claim) throw new Error('the fixture job was not claimed')
            await database.jobs.finish(
              {
                workspaceId: row.workspace,
                kind,
                key: row.key,
                holder: 'test',
                attempt: claim.attempt,
              },
              { kind: 'park', lastError: 'waiting' },
            )
          }
          return kind
        },
        target: () => store,
        run: async (kind) => await database.jobs.wake(store.workspaceId, kind),
        check: async (woken, _kind, size) => {
          expect(woken).toBe(size)
        },
      },
      1,
    )
  })

  it('inserts, then keeps the earlier due time and replaces the payload', async () => {
    const kind = kinds.define({
      kind: 'test.upsert',
      payload: z.object({ n: z.number() }),
      maxItems: 1,
      run: async () => 'done',
    })
    await scheduleJob(database, kind, { payload: { n: 1 }, due: { at: 5_000 } })
    expect(await database.jobs.get('', 'test.upsert', '')).toMatchObject({
      dueAt: 5_000,
      payloadJson: '{"n":1}',
      revision: 1,
      lane: 'worker',
    })
    await scheduleJob(database, kind, { payload: { n: 2 }, due: { at: 9_000 } })
    await scheduleJob(database, kind, { payload: { n: 3 }, due: { at: 7_000 } })
    expect(await database.jobs.get('', 'test.upsert', '')).toMatchObject({
      dueAt: 5_000,
      payloadJson: '{"n":3}',
      revision: 3,
    })
    await scheduleJob(database, kind, { payload: { n: 4 }, due: { at: 1_000 } })
    expect(await database.jobs.get('', 'test.upsert', '')).toMatchObject({ dueAt: 1_000 })
  })

  it('refuses a payload that does not match the schema, or one too large', async () => {
    const kind = kinds.define({
      kind: 'test.payload',
      payload: z.object({ text: z.string() }),
      maxItems: 1,
      run: async () => 'done',
    })
    await expect(scheduleJob(database, kind, { payload: { text: 7 } as never })).rejects.toThrow(
      /schema/,
    )
    await expect(
      scheduleJob(database, kind, { payload: { text: 'x'.repeat(20_000) } }),
    ).rejects.toThrow(/bytes/)
  })

  it('joins the caller transaction: a rollback leaves no job', async () => {
    const kind = kinds.define({
      kind: 'test.rollback',
      payload: NO_PAYLOAD,
      maxItems: 1,
      run: async () => 'done',
    })
    await expect(
      store.transact(async () => {
        await scheduleJob(database, kind, { workspaceId: store.workspaceId, payload: undefined })
        throw new Error('the reason was not stored')
      }),
    ).rejects.toThrow(/not stored/)
    expect(await database.jobs.get(store.workspaceId, 'test.rollback', '')).toBeUndefined()
  })

  it('writes no change-log row and takes no workspace write lock to schedule, claim or renew', async () => {
    const kind = kinds.define({
      kind: 'test.quiet',
      payload: NO_PAYLOAD,
      maxItems: 1,
      run: async () => 'done',
    })
    const tally = await countStatements(store, async () => {
      await scheduleJob(database, kind, { workspaceId: store.workspaceId, payload: undefined })
      const claimed = await database.jobs.claim({
        workspace: store.workspaceId,
        kind: kind.kind,
        key: '',
        lane: 'worker',
        holder: 'a',
        holdMs: 60_000,
      })
      expect(claimed).toBeDefined()
      expect(
        await database.jobs.renew(
          {
            workspaceId: store.workspaceId,
            kind: kind.kind,
            key: '',
            holder: 'a',
            attempt: claimed?.attempt ?? 0,
          },
          60_000,
        ),
      ).toBeGreaterThan(0)
    })
    expect(tally.statements).toBe(3)
    for (const query of tally.byQuery.keys()) {
      expect(query).not.toMatch(/sync_feed|"changes"|`changes`|\bchanges\b/)
    }
  })
})

describe('the claim', () => {
  const define = (holdMs = 60_000) =>
    kinds.define({
      kind: 'test.claim',
      payload: NO_PAYLOAD,
      maxItems: 1,
      holdMs,
      run: async () => 'done',
    })

  it('lets exactly one of many concurrent claimers take a due row', async () => {
    const kind = define()
    for (let round = 0; round < 10; round++) {
      await scheduleJob(database, kind, { key: `k${round}`, payload: undefined })
      const winners = (
        await Promise.all(
          Array.from({ length: 6 }, (_, i) =>
            database.jobs.claim({
              workspace: '',
              kind: kind.kind,
              key: `k${round}`,
              lane: 'worker',
              holder: `runner-${i}`,
              holdMs: kind.holdMs,
            }),
          ),
        )
      ).filter((row) => row !== undefined)
      expect(winners).toHaveLength(1)
      expect(winners[0]?.attempt).toBe(1)
    }
  })

  it('takes no row before it is due, nor one another runner holds', async () => {
    const kind = define()
    await scheduleJob(database, kind, {
      key: 'later',
      payload: undefined,
      due: { delayMs: 60_000 },
    })
    const claim = (key: string, holder: string) =>
      database.jobs.claim({
        workspace: '',
        kind: kind.kind,
        key,
        lane: 'worker',
        holder,
        holdMs: kind.holdMs,
      })
    expect(await claim('later', 'a')).toBeUndefined()
    await scheduleJob(database, kind, { key: 'now', payload: undefined })
    expect(await claim('now', 'a')).toBeDefined()
    expect(await claim('now', 'b')).toBeUndefined()
  })

  it('times holds by the database clock: a skewed process clock neither takes over early nor keeps a hold', async () => {
    const kind = define(400)
    await scheduleJob(database, kind, { payload: undefined })
    const claim = (holder: string) =>
      database.jobs.claim({
        workspace: '',
        kind: kind.kind,
        key: '',
        lane: 'worker',
        holder,
        holdMs: kind.holdMs,
      })
    const realNow = Date.now.bind(Date)
    // The holder's clock runs 10 minutes behind: its hold still ends 400 ms from the database's now.
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() - 600_000)
    expect(await claim('behind')).toBeDefined()
    // Another process 10 minutes ahead: no early takeover.
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 600_000)
    expect(await claim('ahead')).toBeUndefined()
    await sleep(500)
    // ... and no stuck hold: once 400 ms passed on the database's clock, it takes over.
    expect(await claim('ahead')).toMatchObject({ attempt: 2 })
  })
})

describe('a run', () => {
  it('finishes in the handler transaction: a failing write leaves neither its rows nor a finish', async () => {
    kinds.define({
      kind: 'test.atomic',
      payload: NO_PAYLOAD,
      maxItems: 1,
      retry: { limit: 5, baseMs: 60_000 },
      run: async (ctx) =>
        await ctx.commit(async () => {
          await writeMarker('atomic')
          throw new Error('the write failed')
        }, 'done'),
    })
    const result = await runJobNow(database, kinds, { kind: 'test.atomic' })
    expect(result).toMatchObject({
      outcome: 'failed',
      error: expect.stringMatching(/write failed/),
    })
    expect(await markerOf('atomic')).toBeUndefined()
    // The finish did not happen: the row is still there, backing off with the error stored.
    const row = await database.jobs.get('', 'test.atomic', '')
    expect(row).toMatchObject({
      attempt: 1,
      holder: null,
      lastError: expect.stringMatching(/write failed/),
    })
  })

  it('runs again after a crash between the outside effect and the finish', async () => {
    const effects: number[] = []
    kinds.define({
      kind: 'test.crash',
      payload: NO_PAYLOAD,
      maxItems: 1,
      holdMs: 300,
      run: async (ctx) => {
        // The outside effect, then the write and finish.
        effects.push(ctx.attempt)
        return await ctx.commit(() => writeMarker(`crash-${ctx.attempt}`), 'done')
      },
    })
    const rerun = await crashBetweenEffectAndFinish(database, kinds, { kind: 'test.crash' })
    expect(rerun).toMatchObject({ outcome: 'done' })
    // The effect happened twice; only the second run's write and finish committed.
    expect(effects).toEqual([1, 2])
    expect(await markerOf('crash-1')).toBeUndefined()
    expect(await markerOf('crash-2')).toBeDefined()
    expect(await database.jobs.get('', 'test.crash', '')).toBeUndefined()
  })

  it('commits the write and the finish together', async () => {
    kinds.define({
      kind: 'test.together',
      payload: NO_PAYLOAD,
      maxItems: 1,
      run: async (ctx) => await ctx.commit(() => writeMarker('together'), 'done'),
    })
    expect(await runJobNow(database, kinds, { kind: 'test.together' })).toMatchObject({
      outcome: 'done',
    })
    expect(await markerOf('together')).toBeDefined()
    expect(await database.jobs.get('', 'test.together', '')).toBeUndefined()
  })

  it('keeps a reason scheduled during the run: done releases the row to it', async () => {
    kinds.define({
      kind: 'test.pending',
      payload: NO_PAYLOAD,
      maxItems: 1,
      run: async () => {
        await database.jobs.schedule({
          workspace: '',
          kind: 'test.pending',
          key: '',
          lane: 'worker',
          delayMs: 0,
          payloadJson: null,
        })
        return 'done'
      },
    })
    expect(await runJobNow(database, kinds, { kind: 'test.pending' })).toMatchObject({
      outcome: 'done',
    })
    const row = await database.jobs.get('', 'test.pending', '')
    expect(row).toMatchObject({ holder: null, pendingDueAt: null, attempt: 0 })
    expect(row?.dueAt).not.toBeNull()
  })

  it('may run twice', async () => {
    let runs = 0
    kinds.define({
      kind: 'test.twice',
      payload: NO_PAYLOAD,
      maxItems: 1,
      run: async () => {
        runs++
        return 'done'
      },
    })
    const [first, second] = await runJobTwice(database, kinds, { kind: 'test.twice' })
    expect(first?.outcome).toBe('done')
    expect(second?.outcome).toBe('done')
    expect(runs).toBe(2)
  })

  it('replays a completed job with its required payload, workspace and key', async () => {
    const payload = { reason: 'repeat the saved work', ids: ['one', 'two'] }
    const seen: unknown[] = []
    const kind = kinds.define({
      kind: 'test.twice-required',
      payload: z.object({ reason: z.string(), ids: z.array(z.string()) }),
      maxItems: 1,
      run: async (ctx) => {
        seen.push(ctx.payload)
        return 'done'
      },
    })
    const key = 'saved-reason'
    await scheduleJob(database, kind, { workspaceId: store.workspaceId, key, payload })
    const results = await runJobTwice(database, kinds, {
      kind: kind.kind,
      workspace: store.workspaceId,
      key,
    })
    expect(results.map((result) => result?.outcome)).toEqual(['done', 'done'])
    expect(seen).toEqual([payload, payload])
    expect(await database.jobs.get(store.workspaceId, kind.kind, key)).toBeUndefined()
  })

  it('leaves a job held by another runner unchanged when replaying', async () => {
    const kind = kinds.define({
      kind: 'test.twice-held',
      payload: z.object({ reason: z.string() }),
      maxItems: 1,
      run: async () => {
        throw new Error('the other runner holds the job')
      },
    })
    await scheduleJob(database, kind, { payload: { reason: 'held work' } })
    await database.jobs.claim({
      workspace: '',
      kind: kind.kind,
      key: '',
      lane: kind.lane,
      holder: 'other-runner',
      holdMs: 60_000,
    })
    const held = await database.jobs.get('', kind.kind, '')
    expect(held?.holder).toBe('other-runner')
    expect(await runJobTwice(database, kinds, { kind: kind.kind })).toEqual([undefined, undefined])
    expect(await database.jobs.get('', kind.kind, '')).toEqual(held)
  })

  it('backs off, then parks at its limit with the last error, which the diagnostics show', async () => {
    kinds.define({
      kind: 'test.failing',
      payload: NO_PAYLOAD,
      maxItems: 1,
      retry: { limit: 3, baseMs: 50, maxMs: 1_000 },
      run: async (ctx) => {
        throw new Error(`failure ${ctx.attempt}`)
      },
    })
    const first = await runJobNow(database, kinds, { kind: 'test.failing' })
    expect(first).toMatchObject({ outcome: 'failed', attempt: 1 })
    const backingOff = await database.jobs.get('', 'test.failing', '')
    expect(backingOff).toMatchObject({ attempt: 1, lastError: 'failure 1' })
    // Doubling from 50 ms, up to a fifth less: due 40-50 ms after the failure.
    expect((backingOff?.dueAt ?? 0) - (backingOff?.updatedAt ?? 0)).toBeGreaterThanOrEqual(40)
    expect(await runJobNow(database, kinds, { kind: 'test.failing' })).toMatchObject({
      outcome: 'failed',
      attempt: 2,
    })
    const last = await runJobNow(database, kinds, { kind: 'test.failing' })
    expect(last).toMatchObject({ outcome: 'parked', attempt: 3 })
    expect(await database.jobs.get('', 'test.failing', '')).toMatchObject({
      dueAt: null,
      holder: null,
      lastError: 'failure 3',
    })
    const runner = new JobRunner({ database, kinds, lane: 'worker' })
    expect(await runner.parked()).toEqual([
      { kind: 'test.failing', parked: 1, lastError: 'failure 3' },
    ])
    // A parked row is not due: the scan does not return it.
    expect(await database.jobs.due('worker', 10)).toEqual([])
  })

  it.each([1, 2])('keeps bound values out of job errors with retry limit %s', async (limit) => {
    const marker = 'private-job-body-marker'
    const db = database.queries.rootDb
    const table = storeTables(db).meta
    await db.insert(table).values({ key: 'test.database-error', value: 'kept' }).prepare().run()
    const kind = kinds.define({
      kind: 'test.database-error',
      payload: NO_PAYLOAD,
      maxItems: 1,
      retry: { limit },
      run: async () => {
        await db
          .insert(table)
          .values({ key: 'test.database-error', value: marker })
          .returning()
          .prepare()
          .all()
        return 'done'
      },
    })
    const logs = createRingBufferSink()
    const remove = addSink(logs)
    try {
      const result = await runJobNow(database, kinds, { kind: kind.kind })
      expect(result?.outcome).toBe(limit === 1 ? 'parked' : 'failed')
      const row = await database.jobs.get('', kind.kind, '')
      expect(row?.lastError).toMatch(/UNIQUE|duplicate key/i)
      expect(row?.lastError).not.toContain(marker)
      expect(JSON.stringify(result)).not.toContain(marker)
      if (limit === 1) {
        const stopped = logs.snapshot().find((record) => record.kind === kind.kind)
        expect(stopped?.msg).toContain('a job stopped at its retry limit')
        expect(stopped?.error).toMatch(/UNIQUE|duplicate key/i)
        expect(JSON.stringify(stopped)).not.toContain(marker)
      }
    } finally {
      remove()
    }
  })

  for (const finish of ['return', 'commit'] as const) {
    it(`drops a refused one-shot job via ${finish} without retrying`, async () => {
      const kind = kinds.define({
        kind: 'test.refused',
        payload: NO_PAYLOAD,
        maxItems: 1,
        run: async (ctx) => {
          if (finish === 'commit') return await ctx.commit(() => writeMarker('refused'), 'drop')
          return 'drop'
        },
      })
      expect(await runJobNow(database, kinds, { kind: kind.kind })).toMatchObject({
        outcome: 'dropped',
        attempt: 1,
      })
      expect(await database.jobs.get('', kind.kind, '')).toBeUndefined()
      if (finish === 'commit') expect(await markerOf('refused')).toBeDefined()
      else expect(await markerOf('refused')).toBeUndefined()
    })

    it(`keeps a recurring job at its cadence after a refusal via ${finish}`, async () => {
      const kind = kinds.define({
        kind: 'test.refused-recurring',
        payload: NO_PAYLOAD,
        maxItems: 1,
        recurring: { everyMs: 60_000 },
        run: async (ctx) => {
          if (finish === 'commit') return await ctx.commit(async () => undefined, 'drop')
          return 'drop'
        },
      })
      expect(await runJobNow(database, kinds, { kind: kind.kind })).toMatchObject({
        outcome: 'again',
      })
      const row = await database.jobs.get('', kind.kind, '')
      expect(row).toMatchObject({ holder: null, attempt: 0, parkedAt: null, lastError: null })
      expect((row?.dueAt ?? 0) - (row?.updatedAt ?? 0)).toBe(60_000)
    })
  }

  it('drops at its limit when the kind says so', async () => {
    kinds.define({
      kind: 'test.dropping',
      payload: NO_PAYLOAD,
      maxItems: 1,
      retry: { limit: 1 },
      atLimit: 'drop',
      run: async () => {
        throw new Error('no')
      },
    })
    expect(await runJobNow(database, kinds, { kind: 'test.dropping' })).toMatchObject({
      outcome: 'dropped',
    })
    expect(await database.jobs.get('', 'test.dropping', '')).toBeUndefined()
  })

  it('goes on at its cadence when a recurring kind fails past its limit', async () => {
    kinds.define({
      kind: 'test.recurring',
      payload: NO_PAYLOAD,
      maxItems: 1,
      retry: { limit: 1 },
      recurring: { everyMs: 60_000 },
      run: async () => {
        throw new Error('still failing')
      },
    })
    expect(await runJobNow(database, kinds, { kind: 'test.recurring' })).toMatchObject({
      outcome: 'failed',
    })
    const row = await database.jobs.get('', 'test.recurring', '')
    expect(row).toMatchObject({ parkedAt: null, lastError: 'still failing' })
    expect((row?.dueAt ?? 0) - (row?.updatedAt ?? 0)).toBe(60_000)
  })
})

describe('a held kind', () => {
  it('does not start held work when a delayed claim response consumed its safe hold', async () => {
    const holdMs = 180
    const run = vi.fn(async () => 'done' as const)
    const kind = kinds.define({
      kind: 'test.delayed-claim',
      payload: NO_PAYLOAD,
      maxItems: 1,
      held: true,
      holdMs,
      run,
    })
    await scheduleJob(database, kind, { payload: undefined })
    const claim = database.jobs.claim.bind(database.jobs)
    vi.spyOn(database.jobs, 'claim').mockImplementation(async (input) => {
      const claimed = await claim(input)
      await sleep(holdMs)
      return claimed
    })
    const runner = new JobRunner({ database, kinds, lane: 'worker' })
    expect((await runner.runNow(kind.kind))?.outcome).toBe('released')
    expect(run).not.toHaveBeenCalled()
    await runner.close()
  })

  it.each([
    'fails',
    'stalls',
  ] as const)('aborts held work by its deadline when renewal %s', async (failure) => {
    const holdMs = 180
    let aborted = false
    const kind = kinds.define({
      kind: 'test.renewal-deadline',
      payload: NO_PAYLOAD,
      maxItems: 1,
      held: true,
      holdMs,
      run: async (ctx) => {
        await new Promise<void>((resolve) =>
          ctx.signal.addEventListener(
            'abort',
            () => {
              aborted = true
              resolve()
            },
            { once: true },
          ),
        )
        return 'done'
      },
    })
    await scheduleJob(database, kind, { payload: undefined })
    const renew = vi.spyOn(database.jobs, 'renewMany').mockImplementation(async () => {
      if (failure === 'fails') throw new Error('connection unavailable')
      return await new Promise<Set<string>>(() => {})
    })
    const runner = new JobRunner({ database, kinds, lane: 'worker' })
    const at = performance.now()
    const result = await runner.runNow(kind.kind)
    expect(renew).toHaveBeenCalled()
    expect(aborted).toBe(true)
    expect(performance.now() - at).toBeLessThan(holdMs + 500)
    expect(result?.outcome).toBe('released')
    await runner.close()
  })

  it('rolls a held checkpoint back when its hold was removed', async () => {
    const kind = kinds.define({
      kind: 'test.checkpoint-fence',
      payload: NO_PAYLOAD,
      maxItems: 1,
      held: true,
      run: async (ctx) => {
        await database.jobs.cancel('', ctx.kind)
        await ctx.checkpoint(async () => await writeMarker('stale-checkpoint'))
        return 'done'
      },
    })
    await scheduleJob(database, kind, { payload: undefined })
    const runner = new JobRunner({ database, kinds, lane: 'worker' })
    expect((await runner.runNow(kind.kind))?.outcome).toBe('lost')
    expect(await markerOf('stale-checkpoint')).toBeUndefined()
    await runner.close()
  })

  it('renews while it runs; when renewals stop another takes over within one hold, the abort fires and the late finish changes nothing', async () => {
    const holdMs = 600
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let aborted = false
    kinds.define({
      kind: 'test.held',
      payload: NO_PAYLOAD,
      maxItems: 1,
      holdMs,
      held: true,
      run: async (ctx) => {
        ctx.signal.addEventListener('abort', () => {
          aborted = true
        })
        await gate
        // The late finish: its write must not survive.
        return await ctx.commit(() => writeMarker('late'), 'done')
      },
    })
    await database.jobs.schedule({
      workspace: '',
      kind: 'test.held',
      key: '',
      lane: 'worker',
      delayMs: 0,
      payloadJson: null,
    })
    const a = new JobRunner({ database, kinds, lane: 'worker', holder: 'a' })
    const b = new JobRunner({ database, kinds, lane: 'worker', holder: 'b' })
    const running = a.runNow('test.held')
    await sleep(50)
    // Renewed: three hold lengths later nobody has taken it.
    for (let i = 0; i < 6; i++) {
      await sleep(holdMs / 2)
      expect(await b.runNow('test.held')).toBeUndefined()
    }
    // A's renewals stop (its loop or its connection stalls) for longer than the hold.
    const renew = database.jobs.renewMany.bind(database.jobs)
    let stalled = true
    vi.spyOn(database.jobs, 'renewMany').mockImplementation(async (holder, holds, ms) => {
      while (stalled) await sleep(20)
      return await renew(holder, holds, ms)
    })
    const stoppedAt = performance.now()
    const bTook = (async () => {
      for (;;) {
        // B's own run of the kind waits at the gate too; it is the holder now.
        const claimed = await database.jobs.claim({
          workspace: '',
          kind: 'test.held',
          key: '',
          lane: 'worker',
          holder: 'b',
          holdMs: 60_000,
        })
        if (claimed) return claimed
        await sleep(25)
      }
    })()
    const claimed = await bTook
    expect(performance.now() - stoppedAt).toBeLessThan(holdMs + 400)
    expect(claimed.attempt).toBe(2)
    stalled = false
    await sleep(holdMs)
    expect(aborted).toBe(true)
    release()
    const takeover = await running
    expect(takeover).toMatchObject({ outcome: 'lost' })
    expect(await markerOf('late')).toBeUndefined()
    expect(await database.jobs.get('', 'test.held', '')).toMatchObject({ holder: 'b', attempt: 2 })
    await a.close(0)
    await b.close(0)
  })
})

describe('two consecutive builds on one jobs table (POD-8484)', () => {
  it("an old-build runner and a new-build runner each run their own kinds and skip the other's", async () => {
    const ran: string[] = []
    const define = (registry: JobKinds, kind: string, build: string) =>
      registry.define({
        kind,
        payload: NO_PAYLOAD,
        maxItems: 1,
        run: async (ctx) => {
          ran.push(`${build}:${kind}:${ctx.key}`)
          return 'done'
        },
      })
    // Build N knows `test.both` and `test.retired` (N+1 removed it); N+1 knows `test.both` and
    // `test.added` (N has never heard of it).
    const oldKinds = createJobKinds()
    const newKinds = createJobKinds()
    define(oldKinds, 'test.both', 'old')
    define(oldKinds, 'test.retired', 'old')
    define(newKinds, 'test.both', 'new')
    define(newKinds, 'test.added', 'new')
    const row = (kind: string, key: string, dueAt: number): ScheduleJobRow => ({
      workspace: '',
      kind,
      key,
      lane: 'worker',
      dueAt,
      payloadJson: null,
    })
    // Three rows of the new kind first in due order, more than the old runner's scan bound.
    await database.jobs.scheduleMany([
      row('test.added', 'a0', 1),
      row('test.added', 'a1', 1),
      row('test.added', 'a2', 1),
      row('test.retired', 'r0', 1_000),
      row('test.both', 'b0', 2_000),
    ])
    const old = new JobRunner({
      database,
      kinds: oldKinds,
      lane: 'worker',
      holder: 'old',
      pollMs: 60_000,
      scanLimit: 2,
    })
    const next = new JobRunner({
      database,
      kinds: newKinds,
      lane: 'worker',
      holder: 'new',
      pollMs: 60_000,
      scanLimit: 2,
    })
    const due = vi.spyOn(database.jobs, 'due')

    // The old runner's first scan reads only rows it does not know; it learns the kind, and
    // the next scans pass them over in the statement and reach its own rows. (A bounded loop:
    // the fixture's own seeded rows may take a scan of their own.)
    await old.pollOnce()
    await old.settled()
    expect(ran).toEqual([])
    expect(old.diagnostics().unknownKinds).toContain('test.added')
    for (let i = 0; i < 6 && ran.length < 2; i++) {
      await old.pollOnce()
      await old.settled()
    }
    expect(due.mock.lastCall?.[3]).toContain('test.added')
    expect(ran.sort()).toEqual(['old:test.both:b0', 'old:test.retired:r0'])
    expect(await database.jobs.get('', 'test.added', 'a0')).toMatchObject({ holder: null })

    // The new runner runs its own kind and leaves the old build's alone.
    ran.length = 0
    await database.jobs.schedule(row('test.retired', 'r1', 1))
    for (let i = 0; i < 4; i++) {
      await next.pollOnce()
      await next.settled()
    }
    expect(ran.sort()).toEqual(['new:test.added:a0', 'new:test.added:a1', 'new:test.added:a2'])
    expect(next.diagnostics().unknownKinds).toContain('test.retired')
    expect(await database.jobs.get('', 'test.retired', 'r1')).toMatchObject({ holder: null })
    await old.close(500)
    await next.close(500)
  })
})

describe('held runs have their own pool (POD-7905)', () => {
  /** A held kind whose runs wait for their signal, as a long poll does. */
  const defineHeldPoll = (kind: string, holdMs = 60_000) =>
    kinds.define({
      kind,
      payload: NO_PAYLOAD,
      maxItems: 1,
      held: true,
      holdMs,
      run: async (ctx) => {
        await new Promise<void>((resolve) =>
          ctx.signal.addEventListener('abort', () => resolve(), { once: true }),
        )
        return 'done'
      },
    })
  const scheduleHeld = async (kind: string, keys: readonly string[], dueAt = 1) => {
    await database.jobs.scheduleMany(
      keys.map((key) => ({ workspace: '', kind, key, lane: 'worker', dueAt, payloadJson: null })),
    )
  }
  const keys = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`)
  /** Scan until `n` held runs are running (a scan claims at most its bound). */
  const fillHeld = async (runner: JobRunner, n: number) => {
    for (let i = 0; i < 20 && runner.diagnostics().runningHeld < n; i++) await runner.pollOnce()
    expect(runner.diagnostics().runningHeld).toBe(n)
  }

  it('ten held polls take none of the four slots: an ordinary job runs on the next scan', async () => {
    defineHeldPoll('test.poll')
    let ran = false
    const ordinary = kinds.define({
      kind: 'test.ordinary',
      payload: NO_PAYLOAD,
      maxItems: 1,
      run: async () => {
        ran = true
        return 'done'
      },
    })
    await scheduleHeld('test.poll', keys('bot-', 10))
    const runner = new JobRunner({ database, kinds, lane: 'worker', pollMs: 60_000 })
    await fillHeld(runner, 10)
    expect(runner.diagnostics().running).toBe(10)
    await scheduleJob(database, ordinary, { payload: undefined })
    await runner.pollOnce()
    for (let i = 0; i < 100 && !ran; i++) await sleep(10)
    expect(ran).toBe(true)
    expect(runner.diagnostics().runningHeld).toBe(10)
    await runner.close(500)
  })

  it('with the held pool full, the scan skips held kinds: due polls hide no ordinary row', async () => {
    defineHeldPoll('test.poll')
    let ran = false
    kinds.define({
      kind: 'test.ordinary',
      payload: NO_PAYLOAD,
      maxItems: 1,
      run: async () => {
        ran = true
        return 'done'
      },
    })
    // Five due polls ahead of the ordinary row in due order, a pool of two and a bound of two:
    // without the skip every scan would read only polls it cannot take.
    await scheduleHeld('test.poll', keys('bot-', 5), 1)
    await database.jobs.schedule({
      workspace: '',
      kind: 'test.ordinary',
      key: '',
      lane: 'worker',
      dueAt: 1_000,
      payloadJson: null,
    })
    const runner = new JobRunner({
      database,
      kinds,
      lane: 'worker',
      pollMs: 60_000,
      scanLimit: 2,
      heldConcurrency: 2,
    })
    await runner.pollOnce()
    expect(runner.diagnostics().runningHeld).toBe(2)
    expect(ran).toBe(false)
    const due = vi.spyOn(database.jobs, 'due')
    await runner.pollOnce()
    expect(due).toHaveBeenLastCalledWith('worker', 2, undefined, ['test.poll'], [])
    for (let i = 0; i < 100 && !ran; i++) await sleep(10)
    expect(ran).toBe(true)
    expect(runner.diagnostics().runningHeld).toBe(2)
    await runner.close(500)
  })

  it('a full ordinary pool does not stop held runs from starting', async () => {
    defineHeldPoll('test.poll')
    kinds.define({
      kind: 'test.stuck',
      payload: NO_PAYLOAD,
      maxItems: 1,
      run: () => new Promise(() => {}),
    })
    await database.jobs.scheduleMany(
      keys('s-', 6).map((key) => ({
        workspace: '',
        kind: 'test.stuck',
        key,
        lane: 'worker' as const,
        dueAt: 1,
        payloadJson: null,
      })),
    )
    await scheduleHeld('test.poll', keys('bot-', 3), 1_000)
    const runner = new JobRunner({ database, kinds, lane: 'worker', pollMs: 60_000 })
    await runner.pollOnce()
    await runner.pollOnce()
    expect(runner.diagnostics().running - runner.diagnostics().runningHeld).toBe(4)
    expect(runner.diagnostics().runningHeld).toBe(3)
    await runner.close(200)
  })

  it('renews 1 and 100 held runs in ONE statement per tick', async () => {
    defineHeldPoll('test.poll')
    await expectConstantStatements(
      {
        name: 'a renewal tick',
        sizes: [1, 100],
        async setup(size) {
          const kind = `test.poll`
          await scheduleHeld(kind, keys(`s${size}-`, size))
          const runner = new JobRunner({ database, kinds, lane: 'worker', pollMs: 60_000 })
          await fillHeld(runner, size)
          return runner
        },
        target: () => store,
        run: async (runner) => await runner.renewOnce(),
        check: async (_result, runner, size) => {
          expect(runner.diagnostics().renewals).toBe(1)
          expect(runner.diagnostics().runningHeld).toBe(size)
          await runner.close(500)
          // Closing hands the rows back, due now: remove them so the next size's runner
          // takes only its own.
          for (const key of keys(`s${size}-`, size))
            await database.jobs.cancel('', 'test.poll', key)
        },
      },
      1,
    )
  })

  it('a held run whose row was taken over (another attempt) aborts within one tick; the others keep their holds', async () => {
    const holdMs = 600
    defineHeldPoll('test.poll', holdMs)
    await scheduleHeld('test.poll', ['kept', 'taken'])
    const results: string[] = []
    const runner = new JobRunner({
      database,
      kinds,
      lane: 'worker',
      holder: 'a',
      pollMs: 60_000,
      onRun: (r) => results.push(`${r.key}:${r.outcome}`),
    })
    await fillHeld(runner, 2)
    const before = await database.jobs.get('', 'test.poll', 'taken')
    expect(before).toMatchObject({ holder: 'a', attempt: 1 })
    // The row is handed back and claimed again under the same holder name: only the attempt
    // tells the old run from the new hold.
    expect(
      await database.jobs.release({
        workspaceId: '',
        kind: 'test.poll',
        key: 'taken',
        holder: 'a',
        attempt: 1,
      }),
    ).toBe(true)
    const again = await database.jobs.claim({
      workspace: '',
      kind: 'test.poll',
      key: 'taken',
      lane: 'worker',
      holder: 'a',
      holdMs: 60_000,
    })
    expect(again?.attempt).toBe(2)
    const takenAt = performance.now()
    while (!results.includes('taken:lost') && performance.now() - takenAt < 2_000) await sleep(10)
    // One tick is a third of the hold.
    expect(performance.now() - takenAt).toBeLessThan(holdMs / 3 + 250)
    expect(results).toEqual(['taken:lost'])
    expect(runner.diagnostics().runningHeld).toBe(1)
    expect(await database.jobs.get('', 'test.poll', 'taken')).toMatchObject({
      holder: 'a',
      attempt: 2,
      holdUntil: again?.holdUntil,
    })
    // The kept run is still renewed: two hold lengths later it is still this runner's.
    await sleep(holdMs * 2)
    expect(await database.jobs.get('', 'test.poll', 'kept')).toMatchObject({
      holder: 'a',
      attempt: 1,
    })
    expect(runner.diagnostics().runningHeld).toBe(1)
    await runner.close(500)
  })

  it('a long held run that pages through work for many hold lengths keeps its row and finishes (POD-7916)', async () => {
    const holdMs = 300
    let pages = 0
    let aborted = false
    kinds.define({
      kind: 'test.paged',
      payload: NO_PAYLOAD,
      maxItems: 1,
      held: true,
      holdMs,
      run: async (ctx) => {
        ctx.signal.addEventListener('abort', () => {
          aborted = true
        })
        // Busy for five hold lengths, a page at a time, as a keyset-paged retry run is.
        const until = performance.now() + holdMs * 5
        while (performance.now() < until) {
          if (ctx.signal.aborted) return undefined
          await ctx.checkpoint(async () => await writeMarker(`page-${pages}`))
          pages += 1
          await sleep(40)
        }
        return 'done'
      },
    })
    await scheduleHeld('test.paged', [''])
    const runner = new JobRunner({ database, kinds, lane: 'worker', holder: 'a', pollMs: 60_000 })
    const other = new JobRunner({ database, kinds, lane: 'worker', holder: 'b', pollMs: 60_000 })
    const results: string[] = []
    const running = runner.runNow('test.paged').then((r) => results.push(r?.outcome ?? 'none'))
    // Nobody else takes it while it runs.
    for (let i = 0; i < 6; i++) {
      await sleep(holdMs / 2)
      if (results.length === 0) expect(await other.runNow('test.paged')).toBeUndefined()
    }
    await running
    expect(results).toEqual(['done'])
    expect(aborted).toBe(false)
    expect(pages).toBeGreaterThan(10)
    expect(runner.diagnostics().renewals).toBeGreaterThan(3)
    expect(await database.jobs.get('', 'test.paged', '')).toBeUndefined()
    await runner.close(0)
    await other.close(0)
  })

  it('reads its held cap from the environment', async () => {
    const { jobHeldConcurrencyFromEnvironment } = await import('../modules/jobs/runner')
    expect(jobHeldConcurrencyFromEnvironment({})).toBeUndefined()
    expect(jobHeldConcurrencyFromEnvironment({ PODIUM_JOB_HELD_CONCURRENCY: '32' })).toBe(32)
    expect(() => jobHeldConcurrencyFromEnvironment({ PODIUM_JOB_HELD_CONCURRENCY: '0' })).toThrow()
  })
})

describe('the runner', () => {
  it.each([
    'wake-up',
    'poll',
    'runNow',
  ] as const)('clears the triggering reaction scope for a job started via %s', async (entry) => {
    const seen: (ReactionScope | undefined)[] = []
    const results: JobRunResult[] = []
    const trigger: ReactionScope = { reaction: 'reaction.test.trigger', depth: 8, braked: 0 }
    const kind = kinds.define({
      kind: 'test.scope',
      payload: NO_PAYLOAD,
      maxItems: 1,
      run: async (ctx) => {
        seen.push(currentReaction())
        await sleep(0)
        seen.push(currentReaction())
        return await ctx.commit(async () => {
          seen.push(currentReaction())
        }, 'done')
      },
    })
    let scanned = false
    const runner = new JobRunner({
      database,
      kinds,
      lane: 'worker',
      pollMs: 60_000,
      afterScan: () => {
        scanned = true
      },
      onRun: (result) => {
        seen.push(currentReaction())
        results.push(result)
      },
    })
    try {
      if (entry === 'wake-up') {
        runner.start()
        await vi.waitFor(() => expect(scanned).toBe(true))
      }
      await runInsideReaction(trigger, async () => {
        await database.jobs.schedule({
          workspace: store.workspaceId,
          kind: kind.kind,
          key: '',
          lane: kind.lane,
          dueAt: 0,
          payloadJson: null,
        })
        if (entry === 'wake-up') {
          // Deliver locally under the trigger on both engines, without a transport hop
          // that could lose its async context before the runner sees the wake-up.
          database.wakeUps.receive(store.workspaceId, 'job')
        } else if (entry === 'poll') {
          await runner.pollOnce()
        } else {
          await runner.runNow(kind.kind, store.workspaceId)
        }
        await vi.waitFor(() => expect(results).toHaveLength(1))
        expect(currentReaction()).toBe(trigger)
      })
      expect(seen).toEqual([undefined, undefined, undefined, undefined])
      expect(results[0]?.outcome).toBe('done')
      expect(trigger.braked).toBe(0)
      expect(currentReaction()).toBeUndefined()
    } finally {
      await runner.close(0)
    }
  })

  it('opens a reaction job scope of its own and clears it before reporting the run', async () => {
    const seen: (ReactionScope | undefined)[] = []
    const kind = kinds.define({
      kind: 'reaction.test.own-scope',
      payload: z.object({ depth: z.number() }),
      maxItems: 1,
      run: async () => {
        seen.push(currentReaction())
        await sleep(0)
        seen.push(currentReaction())
        return 'done'
      },
    })
    const runner = new JobRunner({
      database,
      kinds,
      lane: 'worker',
      onRun: () => seen.push(currentReaction()),
    })
    const trigger: ReactionScope = { reaction: 'reaction.test.trigger', depth: 8, braked: 0 }
    try {
      await runInsideReaction(trigger, async () => {
        await scheduleJob(database, kind, { payload: { depth: 3 } })
        expect((await runner.runNow(kind.kind))?.outcome).toBe('done')
        expect(currentReaction()).toBe(trigger)
      })
      expect(seen).toEqual([
        { reaction: kind.kind, depth: 3, braked: 0 },
        { reaction: kind.kind, depth: 3, braked: 0 },
        undefined,
      ])
      expect(currentReaction()).toBeUndefined()
    } finally {
      await runner.close(0)
    }
  })

  it('runs a job scheduled now within the wake-up, and the poll when the wake-up is lost', async () => {
    const ran: number[] = []
    const kind = kinds.define({
      kind: 'test.wake',
      payload: NO_PAYLOAD,
      maxItems: 1,
      run: async () => {
        ran.push(performance.now())
        return 'done'
      },
    })
    const runner = new JobRunner({ database, kinds, lane: 'worker', pollMs: 60_000 })
    runner.start()
    await sleep(50)
    const at = performance.now()
    await scheduleJob(database, kind, { key: 'woken', payload: undefined })
    while (ran.length === 0 && performance.now() - at < 5_000) await sleep(10)
    expect(ran.length).toBe(1)
    expect((ran[0] ?? 0) - at).toBeLessThan(1_000)
    await runner.close()

    // The wake-up lost: the poll finds it.
    const polling = new JobRunner({ database, kinds, lane: 'worker', pollMs: 300 })
    vi.spyOn(database.wakeUps, 'publishJob').mockImplementation(() => {})
    polling.start()
    await sleep(50)
    const lostAt = performance.now()
    await scheduleJob(database, kind, { key: 'polled', payload: undefined })
    while (ran.length === 1 && performance.now() - lostAt < 5_000) await sleep(10)
    expect(ran.length).toBe(2)
    expect((ran[1] ?? 0) - lostAt).toBeLessThan(300 * 1.2 + 500)
    await polling.close()
  })

  it('issues one due scan and one lag aggregate per poll with nothing due, naming no workspace', async () => {
    kinds.define({ kind: 'test.idle', payload: NO_PAYLOAD, maxItems: 1, run: async () => 'done' })
    await expectConstantStatements(
      {
        name: 'an idle poll',
        async setup(size) {
          for (let i = 0; i < size; i++) {
            await database.jobs.schedule({
              workspace: `ws-idle-${size}-${i}` as ScheduleJobRow['workspace'],
              kind: 'test.idle',
              key: '',
              lane: 'worker',
              delayMs: 3_600_000,
              payloadJson: null,
            })
          }
          return new JobRunner({ database, kinds, lane: 'worker' })
        },
        target: () => store,
        run: async (runner) => await runner.pollOnce(),
        check: async (_result, runner) => {
          expect(runner.diagnostics().scans).toBe(1)
          expect(runner.diagnostics().running).toBe(0)
        },
      },
      2,
    )
    const runner = new JobRunner({ database, kinds, lane: 'worker' })
    const tally = await countStatements(store, () => runner.pollOnce())
    for (const query of tally.byQuery.keys()) expect(query).not.toMatch(/ws-idle/)
  })

  it('heals a sleeping identity lane with one additional bounded read per worker scan', async () => {
    const kind = kinds.define({
      kind: 'test.identity-heal',
      needsIdentity: true,
      payload: NO_PAYLOAD,
      maxItems: 1,
      run: async () => 'done',
    })
    const pin: StatementPin<{ runner: JobRunner; identity: JobRunner }> = {
      name: 'a worker scan healing the identity lane',
      sizes: [1, 200],
      async setup(size) {
        for (let i = 0; i < size; i++) {
          await database.jobs.schedule({
            workspace: `ws-heal-${size}-${i}` as ScheduleJobRow['workspace'],
            kind: kind.kind,
            key: '',
            lane: 'identity',
            delayMs: 3_600_000,
            payloadJson: null,
          })
        }
        const identity = new JobRunner({
          database,
          kinds,
          lane: 'identity',
          sleepUntilDue: true,
          identityOf: async () => {
            throw new Error('an idle heal must not open an identity binding')
          },
        })
        const runner = new JobRunner({
          database,
          kinds,
          lane: 'worker',
          afterScan: () => identity.wakeIfDue(),
        })
        return { runner, identity }
      },
      target: () => store,
      run: async ({ runner }) => await runner.pollOnce(),
      check: (_result, { runner, identity }) => {
        expect(runner.diagnostics().scans).toBe(1)
        expect(identity.diagnostics().scans).toBe(0)
      },
      teardown: async ({ runner, identity }) => {
        await runner.close(0)
        await identity.close(0)
      },
    }
    // The existing worker poll is two reads; the heal adds exactly one at either fleet size.
    await expectConstantStatements(pin, 3)
    await expectArmed(pin, 3, (_fixture, size) => {
      const read = database.jobs.due.bind(database.jobs)
      const spy = vi.spyOn(database.jobs, 'due').mockImplementation(async (...args) => {
        if (args[0] === 'identity') {
          for (let i = 0; i < size; i++)
            await database.jobs.get(`ws-heal-${size}-${i}`, kind.kind, '')
        }
        return await read(...args)
      })
      return () => spy.mockRestore()
    })
  })

  it('a due check wakes the normal runner only when work is due, and never after close', async () => {
    const kind = kinds.define({
      kind: 'test.heal-due',
      payload: NO_PAYLOAD,
      maxItems: 1,
      run: async () => 'done',
    })
    const runner = new JobRunner({ database, kinds, lane: 'worker' })
    const kick = vi.spyOn(runner, 'kick').mockImplementation(() => {})
    const due = vi.spyOn(database.jobs, 'due')
    await runner.wakeIfDue()
    expect(due).toHaveBeenLastCalledWith('worker', 1, undefined, [], [])
    expect(kick).not.toHaveBeenCalled()
    await scheduleJob(database, kind, { payload: undefined })
    await runner.wakeIfDue()
    expect(kick).toHaveBeenCalledOnce()
    await runner.close(0)
    due.mockClear()
    await runner.wakeIfDue()
    expect(due).not.toHaveBeenCalled()
    expect(kick).toHaveBeenCalledOnce()
  })

  it('the after-scan heal still runs when both worker pools are full', async () => {
    const afterScan = vi.fn(async () => {})
    const runner = new JobRunner({
      database,
      kinds,
      lane: 'worker',
      concurrency: 1,
      heldConcurrency: 1,
      afterScan,
    })
    try {
      for (const held of [false, true]) {
        const kind = kinds.define({
          kind: `test.full-heal-${held}`,
          payload: NO_PAYLOAD,
          maxItems: 1,
          held,
          run: async (ctx) => {
            await new Promise<void>((resolve) =>
              ctx.signal.addEventListener('abort', () => resolve(), { once: true }),
            )
            return 'done'
          },
        })
        await scheduleJob(database, kind, { payload: undefined })
      }
      await runner.pollOnce()
      expect(runner.diagnostics()).toMatchObject({ running: 2, runningHeld: 1 })
      afterScan.mockClear()
      await runner.pollOnce()
      expect(afterScan).toHaveBeenCalledOnce()
    } finally {
      await runner.close(0)
    }
  })

  it('hands a running job back at close within its bound, due again at once', async () => {
    kinds.define({
      kind: 'test.slow',
      payload: NO_PAYLOAD,
      maxItems: 1,
      run: () => new Promise(() => {}),
    })
    await database.jobs.schedule({
      workspace: '',
      kind: 'test.slow',
      key: '',
      lane: 'worker',
      delayMs: 0,
      payloadJson: null,
    })
    const runner = new JobRunner({ database, kinds, lane: 'worker' })
    await runner.pollOnce()
    expect(runner.diagnostics().running).toBe(1)
    const at = performance.now()
    await runner.close(200)
    expect(performance.now() - at).toBeLessThan(1_000)
    const row = await database.jobs.get('', 'test.slow', '')
    expect(row).toMatchObject({ holder: null })
    expect(await database.jobs.due('worker', 10)).toHaveLength(1)
  })

  it('lets a run finish within its grace at close, then hands the rest back in ONE statement, each due at once (POD-8483)', async () => {
    kinds.define({
      kind: 'test.quick',
      payload: NO_PAYLOAD,
      maxItems: 1,
      run: async (ctx) => {
        await sleep(100)
        return await ctx.commit(() => writeMarker('quick-finished'), 'done')
      },
    })
    kinds.define({
      kind: 'test.stuck',
      payload: NO_PAYLOAD,
      maxItems: 1,
      // Ignores its signal: only the stop's hand-back frees its row.
      run: () => new Promise(() => {}),
    })
    for (const [kind, key] of [
      ['test.quick', ''],
      ['test.stuck', 'a'],
      ['test.stuck', 'b'],
      ['test.stuck', 'c'],
    ] as const) {
      await database.jobs.schedule({
        workspace: '',
        kind,
        key,
        lane: 'worker',
        delayMs: 0,
        payloadJson: null,
      })
    }
    const runner = new JobRunner({ database, kinds, lane: 'worker', holder: 'stopping' })
    await runner.pollOnce()
    expect(runner.diagnostics().running).toBe(4)
    const releaseMany = vi.spyOn(database.jobs, 'releaseMany')
    const release = vi.spyOn(database.jobs, 'release')
    const at = performance.now()
    await runner.close(500)
    const took = performance.now() - at
    // The grace, then the settle bound of the aborted runs that never end.
    expect(took).toBeGreaterThanOrEqual(450)
    expect(took).toBeLessThan(2_000)
    // The quick run finished inside the grace: its row is gone and its write landed.
    expect(await database.jobs.get('', 'test.quick', '')).toBeUndefined()
    expect(await markerOf('quick-finished')).toBeDefined()
    // The three stuck runs: one statement handed every row back, each due now.
    expect(releaseMany).toHaveBeenCalledTimes(1)
    expect(releaseMany.mock.calls[0]?.[1].map((hold) => hold.key).sort()).toEqual(['a', 'b', 'c'])
    expect(release).not.toHaveBeenCalled()
    for (const key of ['a', 'b', 'c']) {
      expect(await database.jobs.get('', 'test.stuck', key)).toMatchObject({ holder: null })
    }
    expect(
      (await database.jobs.due('worker', 10)).filter((row) => row.kind === 'test.stuck'),
    ).toHaveLength(3)
  })

  it('keeps an aborted held run its row until it stops at its page, then hands it back (POD-8483)', async () => {
    const events: string[] = []
    kinds.define({
      kind: 'test.paged',
      payload: NO_PAYLOAD,
      maxItems: 1,
      held: true,
      // As messages.deliver: the page in progress ends, the signal is read between pages.
      run: async (ctx) => {
        await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve))
        await sleep(100)
        events.push('page committed')
        return 'more'
      },
    })
    await database.jobs.schedule({
      workspace: '',
      kind: 'test.paged',
      key: 'target',
      lane: 'worker',
      delayMs: 0,
      payloadJson: null,
    })
    const runner = new JobRunner({ database, kinds, lane: 'worker', holder: 'stopping' })
    await runner.pollOnce()
    expect(runner.diagnostics().running).toBe(1)
    const realReleaseMany = database.jobs.releaseMany.bind(database.jobs)
    const releaseMany = vi
      .spyOn(database.jobs, 'releaseMany')
      .mockImplementation(async (holder, holds) => {
        events.push('handed back')
        return await realReleaseMany(holder, holds)
      })
    await runner.close(0, 1_000)
    expect(events).toEqual(['page committed', 'handed back'])
    expect(releaseMany).toHaveBeenCalledTimes(1)
    expect(await database.jobs.get('', 'test.paged', 'target')).toMatchObject({ holder: null })
  })

  it('hands back in one statement only the holds still its own (POD-8483)', async () => {
    for (const key of ['mine', 'taken']) {
      await database.jobs.schedule({
        workspace: '',
        kind: 'test.stuck',
        key,
        lane: 'worker',
        delayMs: 0,
        payloadJson: null,
      })
    }
    const holds: JobHold[] = []
    for (const key of ['mine', 'taken']) {
      const claimed = await database.jobs.claim({
        workspace: '',
        kind: 'test.stuck',
        key,
        lane: 'worker',
        holder: 'me',
        holdMs: 60_000,
      })
      if (!claimed) throw new Error(`no claim of ${key}`)
      holds.push({
        workspaceId: '',
        kind: 'test.stuck',
        key,
        holder: 'me',
        attempt: claimed.attempt,
      })
    }
    // Another attempt took `taken` over: the guard leaves it alone.
    const stale = { ...(holds[1] as JobHold), attempt: 99 }
    const released = await countStatements(store, async () =>
      database.jobs.releaseMany('me', [holds[0] as JobHold, stale]),
    )
    expect(released.statements).toBe(1)
    expect([...released.result]).toHaveLength(1)
    expect(await database.jobs.get('', 'test.stuck', 'mine')).toMatchObject({ holder: null })
    expect(await database.jobs.get('', 'test.stuck', 'taken')).toMatchObject({ holder: 'me' })
    expect(await database.jobs.releaseMany('me', [])).toEqual(new Set())
  })

  it('keeps the hold of a keepHoldAtStop run still going at close: the row waits out its hold, as after a crash (POD-8106)', async () => {
    kinds.define({
      kind: 'test.effect',
      payload: NO_PAYLOAD,
      maxItems: 1,
      held: true,
      keepHoldAtStop: true,
      run: () => new Promise(() => {}),
    })
    await database.jobs.schedule({
      workspace: '',
      kind: 'test.effect',
      key: '',
      lane: 'worker',
      delayMs: 0,
      payloadJson: null,
    })
    const runner = new JobRunner({ database, kinds, lane: 'worker', holder: 'stopping' })
    await runner.pollOnce()
    expect(runner.diagnostics().runningHeld).toBe(1)
    const at = performance.now()
    await runner.close(200)
    expect(performance.now() - at).toBeLessThan(1_000)
    expect(await database.jobs.get('', 'test.effect', '')).toMatchObject({
      holder: 'stopping',
      attempt: 1,
    })
    expect(await database.jobs.due('worker', 10)).toHaveLength(0)
  })

  it('runs install-level work in the global context', async () => {
    let inside = false
    kinds.define({
      kind: 'test.install',
      payload: NO_PAYLOAD,
      maxItems: 1,
      run: async (ctx) => {
        expect(ctx.store).toBeUndefined()
        return await ctx.commit(async () => {
          inside = true
          await database.transactFor(GLOBAL_CONTEXT, () => writeMarker('install'))
        }, 'done')
      },
    })
    expect(await runJobNow(database, kinds, { kind: 'test.install' })).toMatchObject({
      outcome: 'done',
    })
    expect(inside).toBe(true)
    expect(await markerOf('install')).toBeDefined()
  })
})

describe('a restricted runner serves the set of workspaces it is given (POD-8092)', () => {
  // Fresh workspaces per test: the test database outlives one test.
  let n = 0
  let A: WorkspaceId
  let B: WorkspaceId
  let a: SessionStore
  let shared: StoreDatabase
  let runs: { job: string | undefined; store: string | undefined; key: string }[]
  let set: WorkspaceId[]
  const scopedRunner = (extra: Partial<ConstructorParameters<typeof JobRunner>[0]> = {}) =>
    new JobRunner({ database: shared, kinds, lane: 'worker', workspaces: () => set, ...extra })

  beforeEach(async () => {
    n += 1
    A = asWorkspaceId(`ws-link-a-${n}`)
    B = asWorkspaceId(`ws-link-b-${n}`)
    ;[a] = await openWorkspaceStores([A, B])
    shared = a.database
    runs = []
    set = [A]
    kinds.define({
      kind: 'test.scoped',
      payload: NO_PAYLOAD,
      maxItems: 1,
      run: async (ctx) => {
        runs.push({
          job: ctx.workspaceId,
          store: ctx.store?.workspaceId,
          key: ctx.key,
        })
        return 'done'
      },
    })
  })

  afterEach(async () => {
    await a.close()
  })

  const scoped = (workspace: ScheduleJobRow['workspace'], key: string, dueAt = 0) =>
    shared.jobs.schedule({
      workspace,
      kind: 'test.scoped',
      key,
      lane: 'worker',
      dueAt,
      payloadJson: null,
    })

  it("runs each workspace's jobs with that workspace's store; a workspace outside the set waits", async () => {
    await scoped(A, 'mine')
    await scoped(B, 'theirs')
    const runner = scopedRunner()
    await runner.pollOnce()
    await runner.settled()
    await runner.pollOnce()
    await runner.settled()
    expect(runs).toEqual([{ job: A, store: A, key: 'mine' }])
    expect(await shared.jobs.get(A, 'test.scoped', 'mine')).toBeUndefined()
    expect(await shared.jobs.get(B, 'test.scoped', 'theirs')).toMatchObject({
      holder: null,
      attempt: 0,
    })
    expect(runner.diagnostics()).toMatchObject({ workspaces: 1 })
    // B joins the set and the runner takes its row with B's store.
    set = [A, B]
    await runner.pollOnce()
    await runner.settled()
    expect(runs).toEqual([
      { job: A, store: A, key: 'mine' },
      { job: B, store: B, key: 'theirs' },
    ])
  })

  it('is not starved by due rows of workspaces outside the set that fill a scan', async () => {
    // Put these rows before the worker jobs seeded at epoch zero during provisioning.
    // Without the workspace restriction, B alone would fill the first page.
    await scoped(B, 'b1', -4)
    await scoped(B, 'b2', -3)
    await scoped(B, 'b3', -2)
    await scoped(A, 'mine', -1)
    const runner = scopedRunner({ scanLimit: 2 })
    await runner.pollOnce()
    await runner.settled()
    expect(runs).toEqual([{ job: A, store: A, key: 'mine' }])
  })

  it('with an empty set issues no statement at all', async () => {
    await scoped(A, 'mine')
    set = []
    const runner = scopedRunner()
    const tally = await countStatements(a, () => runner.pollOnce())
    expect(tally.statements).toBe(0)
    expect(runner.diagnostics().scans).toBe(0)
    expect(runs).toEqual([])
  })

  it('one scan and one lag aggregate for the set, naming no workspace outside it', async () => {
    await scoped(B, 'theirs')
    const runner = scopedRunner()
    const scan = vi.spyOn(shared.jobs, 'due')
    const tally = await countStatements(a, () => runner.pollOnce())
    expect(tally.statements).toBe(2)
    // The statement's one bound list names A only.
    expect(scan.mock.calls.map((call) => call[2])).toEqual([[A]])
  })

  it('a wake-up of a workspace outside the set causes no scan; the reconnect wake-up does', async () => {
    let wake: ((workspace: string | undefined) => void) | undefined
    vi.spyOn(shared.wakeUps, 'subscribeJobs').mockImplementation((listener) => {
      wake = listener
      return () => {}
    })
    const runner = scopedRunner({ pollMs: 3_600_000 })
    runner.start()
    await vi.waitFor(() => expect(runner.diagnostics().scans).toBe(1))
    await sleep(50)
    if (!wake) throw new Error('the runner did not subscribe')
    const outside = await countStatements(a, async () => {
      wake?.(B)
      await sleep(100)
    })
    expect(outside.statements).toBe(0)
    expect(runner.diagnostics().scans).toBe(1)
    wake(A)
    await vi.waitFor(() => expect(runner.diagnostics().scans).toBe(2))
    wake(undefined)
    await vi.waitFor(() => expect(runner.diagnostics().scans).toBe(3))
    await runner.close()
  })

  it('hands back a row whose workspace left the set before its turn, without running it', async () => {
    await scoped(A, 'mine')
    const results: string[] = []
    const runner = scopedRunner({ onRun: (result) => results.push(result.outcome) })
    // The scan saw A in the set; A left the set before the run began.
    const due = shared.jobs.due.bind(shared.jobs)
    vi.spyOn(shared.jobs, 'due').mockImplementationOnce(async (...args) => {
      const rows = await due(...args)
      set = []
      return rows
    })
    await runner.pollOnce()
    await runner.settled()
    expect(results).toEqual(['refused'])
    expect(runs).toEqual([])
    expect(await shared.jobs.get(A, 'test.scoped', 'mine')).toMatchObject({ holder: null })
    // When A returns it runs.
    set = [A]
    await runner.pollOnce()
    await runner.settled()
    expect(runs).toEqual([{ job: A, store: A, key: 'mine' }])
  })

  it('sleeps until the next due row of its set, reading nothing while the set is empty', async () => {
    set = []
    const runner = scopedRunner({ sleepUntilDue: true, pollMs: 60_000 })
    const next = vi.spyOn(shared.jobs, 'nextDue')
    runner.start()
    await sleep(100)
    expect(next).not.toHaveBeenCalled()
    await runner.close()
    set = [A]
    const sleeping = scopedRunner({ sleepUntilDue: true, pollMs: 60_000 })
    sleeping.start()
    await vi.waitFor(() => expect(next).toHaveBeenCalledWith('worker', [A], []))
    await sleeping.close()
  })
})

describe('the due scan of a set plans on idx_jobs_due_workspace (POD-8092)', () => {
  /** Each plan line that reads `jobs`. SQLite: `EXPLAIN QUERY PLAN`; Postgres: the generic plan. */
  async function jobReads(statement: string): Promise<string[]> {
    const { rootDb } = database.queries
    if (testStoreEngine() !== 'pg') {
      const rows = (await rootDb.all(sql.raw(`EXPLAIN QUERY PLAN ${statement}`))) as {
        detail: string
      }[]
      return rows.map((row) => row.detail).filter((detail) => /\bjobs\b/.test(detail))
    }
    const [row] = (await rootDb.all(
      sql.raw(`EXPLAIN (GENERIC_PLAN, FORMAT JSON) ${statement}`),
    )) as { 'QUERY PLAN': unknown }[]
    const raw = row?.['QUERY PLAN']
    const plan = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { Plan: PgPlanNode }[]
    const reads: string[] = []
    const walk = (node: PgPlanNode): void => {
      if (node['Relation Name'] === 'jobs') {
        reads.push(`${node['Node Type']} ${node['Index Name'] ?? ''} ${node['Index Cond'] ?? ''}`)
      }
      for (const child of node.Plans ?? []) walk(child)
    }
    for (const top of plan) walk(top.Plan)
    return reads
  }

  it('500 ids: scan and lag use the served index; 10,000 waiting rows outside the set are not read', async () => {
    kinds.define({
      kind: 'test.scoped',
      payload: NO_PAYLOAD,
      maxItems: 1,
      run: async () => 'done',
    })
    // 10,000 due rows of 1,000 workspaces this process does not serve: they wait for their own.
    await database.transactFor(GLOBAL_CONTEXT, async () => {
      await database.queries.rootDb.run(sql`
        WITH RECURSIVE n(g) AS (SELECT 1 UNION ALL SELECT g + 1 FROM n WHERE g < 10000)
        INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, revision, attempt, created_at, updated_at)
        SELECT 'ws-waiting-' || (g % 1000), 'test.scoped', 'k' || g, 'worker', 0, 0, 0, 0, 0
        FROM n`)
      await database.queries.rootDb.run(sql`ANALYZE jobs`)
    })
    const set = Array.from({ length: 500 }, (_, i) => asWorkspaceId(`ws-served-${i}`))
    const runner = new JobRunner({
      database,
      kinds,
      lane: 'worker',
      workspaces: () => set,
    })
    const statements: string[] = []
    const detach = probeStatements(store as unknown as StatementProbeHolder, (observation) => {
      statements.push(observation.sql)
    })
    try {
      await runner.pollOnce()
    } finally {
      detach()
    }
    expect(statements).toHaveLength(2)
    const reads = (await Promise.all(statements.map(jobReads))).flat()
    expect(reads.length, reads.join(' | ')).toBeGreaterThan(0)
    for (const read of reads) {
      if (testStoreEngine() === 'pg') {
        // One seek per served workspace (the LATERAL subquery), on the new index.
        expect(read).toMatch(/^(Index|Index Only|Bitmap Index) Scan idx_jobs_due_workspace /)
        expect(read).toMatch(/workspace_id = \(served\.id\)/)
      } else {
        expect(read).toMatch(
          /^SEARCH jobs USING INDEX idx_jobs_due_workspace \(lane=\? AND workspace_id=\? AND due_at<\?\)/,
        )
      }
    }
    // Nothing of the 10,000 waiting rows was claimed.
    expect(runner.diagnostics().kinds['test.scoped']).toBeUndefined()
  })
})

interface PgPlanNode {
  'Node Type': string
  'Relation Name'?: string
  'Index Name'?: string
  'Index Cond'?: string
  Plans?: PgPlanNode[]
}
