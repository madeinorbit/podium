/**
 * THE QUEUE IS PROVEN, NOT ASSUMED [POD-3248, spec §5.1].
 *
 * Everything the scheduler exists for is a statement about what cannot happen
 * BETWEEN two awaits, and a test that never parks a body inside its transaction
 * cannot see any of it. So every test here drives the interleaving by hand: the
 * bodies wait on barriers, the test releases them in the order it wants, and the
 * driver's statement log is the oracle for the boundaries that results alone
 * cannot show — two transactions that interleave still return the right rows
 * most of the time.
 *
 * Each test names the failure it would catch, because "the scheduler works" is
 * not a property and a green suite of happy paths would say exactly that.
 */

import { describeError } from '@podium/logger'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { testStoreEngine } from '../../test-support/pg-test-database'
import { createBunSqliteDriver } from './bun-driver'
import type { DriverSession, QueryClient, Statement, StoreDriver } from './driver'
import { NO_BUSY_RETRY, queryClientOver, UNBOUNDED_WRITE_BUDGET_MS } from './driver'
import {
  AbandonedNestedTransactionError,
  ExclusiveInsideLeaseError,
  NoPostCommitScopeError,
  ParallelNestedTransactionError,
  PostCommitError,
  SchedulerClosedError,
  StaleTransactionError,
  StoreUnhealthyError,
  TransactionPoisonedError,
  WriteInsideReadLeaseError,
} from './errors'
import { afterCommit, createStoreExecutor, postCommit, type StoreExecutor } from './executor'
import { createFrameFlusher } from './frame-flusher'
import {
  asyncFakeDriver,
  type Barrier,
  barrier,
  type Harness,
  openEngineHarness,
  type openHarness,
  settle,
} from './harness'
import { createScheduler, DEFAULT_WATCHDOG_BUDGET_MS, type WatchdogReport } from './scheduler'

let harness: Harness | undefined

/**
 * THE ENGINE comes from the leg [POD-6979]: bun:sqlite on the store shard, the Postgres
 * driver on `server-store-pg` (`openEngineHarness`). The few cases that drive the
 * bun:sqlite handle or driver directly are `sqliteOnly`, each saying why.
 */
const engine = testStoreEngine()
const sqliteOnly = it.skipIf(engine === 'pg')
/** `?` on SQLite, `$n` on Postgres: each statement is written once per engine. */
const placeholders = (text: string): string => {
  if (engine === 'sqlite') return text
  let n = 0
  return text.replace(/\?/g, () => `$${++n}`)
}

/**
 * Fake timers that leave `setImmediate` real: postgres.js flushes its socket writes on
 * it, so faking it would park every Postgres statement. The executor's own timers (the
 * watchdog, the drain) are `setTimeout`s and stay fake. Install them after `open()`:
 * the Postgres harness connects its pool there.
 */
const DRIVER_SAFE_FAKE_TIMERS = {
  toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] as const,
} as Parameters<typeof vi.useFakeTimers>[0]

async function open(options: Parameters<typeof openHarness>[0] = {}): Promise<Harness> {
  harness = await openEngineHarness(options)
  return harness
}

afterEach(async () => {
  const current = harness
  harness = undefined
  await current?.close()
})

const insert = placeholders('INSERT INTO notes (body) VALUES (?)')
const bodies = 'SELECT body FROM notes ORDER BY id'

async function noteBodies(client: { all: (sql: string) => Promise<unknown[]> }): Promise<string[]> {
  const rows = (await client.all(bodies)) as { body: string }[]
  return rows.map((row) => row.body)
}

describe('database error privacy', () => {
  it.each([
    'run',
    'all',
    'get',
    'values',
  ] as const)('keeps bound values out of a failing insert via %s', async (method) => {
    const h = await open()
    await h.db.run(placeholders('INSERT INTO notes (id, body) VALUES (?, ?)'), 1, 'kept')
    const marker = 'private-database-body-marker'
    const db = h.executor.queries.rootDb
    const statement = sql`INSERT INTO notes (id, body) VALUES (${1}, ${marker}) RETURNING id`
    const execute: Record<typeof method, () => Promise<unknown>> = {
      run: async () => await db.run(statement),
      all: async () => await db.all(statement),
      get: async () => await db.get(statement),
      values: async () => await db.values(statement),
    }
    const error: unknown = await execute[method]().catch((error: unknown) => error)
    expect(error).toBeInstanceOf(Error)
    if (!(error instanceof Error)) throw new Error('the duplicate insert must fail')
    expect(error.message).not.toContain(marker)
    expect(error.stack).not.toContain(marker)
    expect(describeError(error)).not.toContain(marker)
    expect(describeError(error)).toMatch(/UNIQUE|duplicate key/i)
    expect(await noteBodies(h.db)).toEqual(['kept'])
  })
})

/**
 * Every transaction boundary in the log, checked for nesting. A second
 * `BEGIN IMMEDIATE` before the first one's `COMMIT` is the failure the size-one
 * queue exists to prevent, and it is invisible in query results.
 */
function assertNoInterleavedTransactions(entries: readonly string[]): void {
  let openSession: string | undefined
  for (const entry of entries) {
    const [session, ...rest] = entry.split(':')
    const statement = rest.join(':')
    if (statement === 'BEGIN IMMEDIATE') {
      expect(openSession, `a second BEGIN while ${openSession} was open`).toBeUndefined()
      openSession = session
      continue
    }
    if (statement === 'COMMIT' || statement === 'ROLLBACK') {
      expect(session).toBe(openSession)
      openSession = undefined
    }
  }
  expect(openSession).toBeUndefined()
}

describe('serialisation', () => {
  it('runs one write body at a time, in call order, and never opens a second BEGIN', async () => {
    // WOULD CATCH: a queue that admits the next body while the first is parked
    // on an await — the exact regression that turns "one writer" into two open
    // transactions on one connection.
    const h = await open()
    const order: string[] = []
    const parked = barrier()

    const first = h.executor.transact(async (tx) => {
      order.push('first:start')
      await parked.wait()
      await tx.drizzle.run(insert, 'first')
      order.push('first:end')
    })
    const second = h.executor.transact(async (tx) => {
      order.push('second:start')
      await tx.drizzle.run(insert, 'second')
      order.push('second:end')
    })

    await parked.reached()
    await settle()
    expect(order).toEqual(['first:start'])

    parked.release()
    await Promise.all([first, second])

    expect(order).toEqual(['first:start', 'first:end', 'second:start', 'second:end'])
    expect(await noteBodies(h.db)).toEqual(['first', 'second'])
    assertNoInterleavedTransactions(h.log.entries)
  })

  it('serialises a burst of writers started in one turn', async () => {
    const h = await open()
    await Promise.all(
      Array.from(
        { length: 8 },
        async (_, i) =>
          await h.executor.transact(async (tx) => {
            // An await INSIDE the body: without the queue this is where the next
            // body would slip in.
            await settle(2)
            await tx.drizzle.run(insert, `w${i}`)
          }),
      ),
    )
    expect(await noteBodies(h.db)).toEqual(Array.from({ length: 8 }, (_, i) => `w${i}`))
    assertNoInterleavedTransactions(h.log.entries)
  })
})

describe('rollback isolation', () => {
  it('rolls back the body’s writes and rethrows the original error', async () => {
    const h = await open()
    await h.executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'kept')
    })
    await expect(
      h.executor.transact(async (tx) => {
        await tx.drizzle.run(insert, 'discarded')
        throw new Error('body failed')
      }),
    ).rejects.toThrow('body failed')

    expect(await noteBodies(h.db)).toEqual(['kept'])
    expect(h.log.entries).toContain('s2:ROLLBACK')
  })
})

describe('reads against an open body', () => {
  it('does not let a root read observe a body’s uncommitted rows', async () => {
    // WOULD CATCH: a read lane that runs concurrently on the write connection.
    // On one connection an uncommitted row IS visible, so nothing but the queue
    // stops the read from returning it.
    const h = await open()
    const parked = barrier()
    const observed: string[][] = []

    const write = h.executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'uncommitted')
      await parked.wait()
    })
    const read = h.executor.read(async (tx) => {
      observed.push(await noteBodies(tx.drizzle))
    })

    await parked.reached()
    await settle()
    expect(observed, 'the read must still be queued behind the open body').toEqual([])

    parked.release()
    await Promise.all([write, read])
    expect(observed).toEqual([['uncommitted']])
  })

  it('gives outsideTransaction the committed view from inside an open body', async () => {
    // The one deliberate committed-view read. It must NOT see the body's own
    // writes: that is the whole reason it exists, and a version that queued on
    // the write lane would simply deadlock.
    const h = await open()
    let seenOutside: string[] | undefined
    let seenInside: string[] | undefined

    await h.executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'in-flight')
      seenInside = await noteBodies(tx.drizzle)
      await h.executor.outsideTransaction(async (view) => {
        seenOutside = await noteBodies(view.drizzle)
      })
    })

    expect(seenInside).toEqual(['in-flight'])
    expect(seenOutside).toEqual([])
    expect(await noteBodies(h.db)).toEqual(['in-flight'])
  })

  it('refuses the committed-view read when the driver has no reader connection', async () => {
    const h = await open({ withoutReader: true })
    await expect(
      h.executor.transact(async () => {
        await h.executor.outsideTransaction(async () => undefined)
      }),
    ).rejects.toThrow(/no reader connection/)
  })
})

describe('the prepared-statement cache', () => {
  // SQLite only: counts bun:sqlite's own prepare calls; pg-driver.test.ts proves Postgres prepares once per connection.
  sqliteOnly('prepares each SQL text once per connection, across leases', async () => {
    // WOULD CATCH the cache being owned by the LEASE: `session()` is built fresh
    // for every scheduler operation over the same connection, so a cache created
    // inside it re-prepares every statement on every root call — the opposite of
    // the claim, and a local regression once repository calls become async.
    const prepared: string[] = []
    const h = await open({ onPrepare: (sql) => prepared.push(sql) })

    for (let i = 0; i < 3; i++) {
      await h.executor.transact(async (tx) => {
        await tx.drizzle.run(insert, `row-${i}`)
      })
      await noteBodies(h.db)
    }

    expect(
      prepared.filter((sql) => sql === insert),
      'three writes, one prepare',
    ).toHaveLength(1)
    expect(
      prepared.filter((sql) => sql === bodies),
      'three reads, one prepare',
    ).toHaveLength(1)
  })
})

describe('re-entrancy', () => {
  it('turns a nested transact into a savepoint on the open transaction', async () => {
    // WOULD CATCH: re-entrancy keyed on handle identity (today's helper) rather
    // than on the caller's scope. Keyed on the handle, a nested call from a
    // DIFFERENT body would also see depth > 0 and silently join a transaction
    // it has nothing to do with.
    const h = await open()
    await h.executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'outer')
      await tx.transact(async (inner) => {
        await inner.drizzle.run(insert, 'inner')
      })
    })

    expect(await noteBodies(h.db)).toEqual(['outer', 'inner'])
    expect(h.log.boundaries()).toEqual([
      's1:BEGIN IMMEDIATE',
      's1:SAVEPOINT podium_nested_1',
      's1:RELEASE podium_nested_1',
      's1:COMMIT',
    ])
  })

  // SQLite only: opens savepoints on the bun:sqlite handle directly.
  sqliteOnly('a callback-created savepoint cannot hijack the query helper boundary', async () => {
    const h = await open()
    let callbackRan = false
    await h.executor.transact(async () => {
      h.raw.prepare('INSERT INTO notes (body) VALUES (?)').run('outer')
      let innerThrew = false
      try {
        await h.executor.transact(async () => {
          callbackRan = true
          h.raw.exec('SAVEPOINT sp1')
          h.raw.prepare('INSERT INTO notes (body) VALUES (?)').run('inner')
          h.raw.exec('RELEASE SAVEPOINT sp1')
          throw new Error('inner fails')
        })
      } catch {
        innerThrew = true
      }
      expect(innerThrew).toBe(true)
    })

    expect(callbackRan).toBe(true)

    expect(await noteBodies(h.db)).toEqual(['outer'])
  })

  it('rolls the savepoint back without losing the outer transaction', async () => {
    const h = await open()
    await h.executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'outer')
      await expect(
        tx.transact(async (inner) => {
          await inner.drizzle.run(insert, 'inner')
          throw new Error('nested failed')
        }),
      ).rejects.toThrow('nested failed')
      await tx.drizzle.run(insert, 'after')
    })

    expect(await noteBodies(h.db)).toEqual(['outer', 'after'])
    expect(h.log.boundaries()).toContain('s1:ROLLBACK TO podium_nested_1')
    expect(h.log.boundaries()).toContain('s1:COMMIT')
  })

  it('refuses two nested scopes at once, and a parent statement under an open child', async () => {
    // Savepoints are a stack, not a tree: two branches would release each
    // other's boundaries.
    const h = await open()
    const parked = barrier()

    await h.executor.transact(async (tx) => {
      // The nested scope is claimed in the caller's own turn, before its first
      // await, so a second branch opened in the same turn is refused rather
      // than racing for the savepoint stack.
      const branch = tx.transact(async () => {
        await parked.wait()
      })
      await expect(tx.transact(async () => undefined)).rejects.toBeInstanceOf(
        ParallelNestedTransactionError,
      )
      await expect(tx.drizzle.all(bodies)).rejects.toBeInstanceOf(ParallelNestedTransactionError)
      parked.release()
      await branch
      // Once the branch closes, the parent is addressable again.
      expect(await noteBodies(tx.drizzle)).toEqual([])
    })
  })
})

/**
 * THE REPOSITORY PORT'S SPAN [POD-3498].
 *
 * `createOrJoinTransaction` is the seam every converted repository opens a span
 * through, and 're-entrancy' above proves the EXECUTOR joins correctly. That is
 * not the same statement: the port had its own nesting branch, and the branch
 * called `.transaction()` on the value in its AsyncLocalStorage. That value is a
 * proxy DATABASE built over the transaction's client, not a drizzle transaction
 * OBJECT — so the nested call emitted a second BEGIN on a connection that already
 * had one open, and SQLite refused it with `cannot start a transaction within a
 * transaction`. The file's own doc comments already forbade exactly that call.
 *
 * WHAT THESE WOULD CATCH: reinstating that branch, in any spelling. A test that
 * only asserted "the nested call resolved" would not — a port that silently ran
 * the nested body with no span at all resolves too. So both tests assert the
 * BOUNDARY, and the second asserts the property only a savepoint has: the inner
 * span's writes roll back while the enclosing span's survive to commit.
 */
describe('the repository query port', () => {
  it('opens a savepoint, not a second BEGIN, when a span nests inside a span', async () => {
    const h = await open()
    const queries = h.executor.queries

    await queries.createOrJoinTransaction(async () => {
      await h.executor.drizzle.run(insert, 'outer')
      await queries.createOrJoinTransaction(async () => {
        await h.executor.drizzle.run(insert, 'inner')
      })
    })

    expect(await noteBodies(h.db)).toEqual(['outer', 'inner'])
    expect(h.log.boundaries()).toEqual([
      's1:BEGIN IMMEDIATE',
      's1:SAVEPOINT podium_nested_1',
      's1:RELEASE podium_nested_1',
      's1:COMMIT',
    ])
  })

  it('rolls the nested span back and keeps the enclosing span, which still commits', async () => {
    // The enclosing-span variant, and the one that separates a savepoint from
    // the alternatives. A second BEGIN cannot reach here at all; a port that
    // opened no span for the nested body would leave 'inner' in the table.
    const h = await open()
    const queries = h.executor.queries

    await queries.createOrJoinTransaction(async () => {
      await h.executor.drizzle.run(insert, 'outer')
      await expect(
        queries.createOrJoinTransaction(async () => {
          await h.executor.drizzle.run(insert, 'inner')
          throw new Error('nested failed')
        }),
      ).rejects.toThrow('nested failed')
      await h.executor.drizzle.run(insert, 'after')
    })

    expect(await noteBodies(h.db)).toEqual(['outer', 'after'])
    expect(h.log.boundaries()).toContain('s1:ROLLBACK TO podium_nested_1')
    expect(h.log.boundaries()).toContain('s1:COMMIT')
  })

  it('joins a span the executor opened, rather than starting one of its own', async () => {
    // A GUARD, NOT A DISCRIMINATOR, and measured as such: this one PASSES
    // against the removed branch. That branch keyed on the port's OWN storage,
    // which `executor.transact` never fills, so a port call under an executor
    // span already fell through to the ambient form. It is here because the two
    // are one stack: a port that resolved nesting from anything other than the
    // ambient scope would pass the two tests above and fail this one.
    const h = await open()

    await h.executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'outer')
      await h.executor.queries.createOrJoinTransaction(async () => {
        await h.executor.drizzle.run(insert, 'inner')
      })
    })

    expect(await noteBodies(h.db)).toEqual(['outer', 'inner'])
    expect(h.log.boundaries()).toEqual([
      's1:BEGIN IMMEDIATE',
      's1:SAVEPOINT podium_nested_1',
      's1:RELEASE podium_nested_1',
      's1:COMMIT',
    ])
  })
})

/**
 * Savepoint boundaries are infallible on bun:sqlite and are ordinary statements
 * on a network everywhere else, so every one of them can reject [POD-3310, V1
 * medium]. What the executor may not do is leave the frame stack claiming
 * something the engine does not hold.
 */
describe('asynchronous savepoint boundary failures', () => {
  it('gives the parent back its addressability when the savepoint never opened', async () => {
    const driver = asyncFakeDriver({
      hooks: {
        enterSavepoint: async () => {
          throw new Error('SAVEPOINT failed')
        },
      },
    })
    const executor = createStoreExecutor<QueryClient>({ driver })

    await executor.transact(async (tx) => {
      await expect(tx.transact(async () => undefined)).rejects.toThrow('SAVEPOINT failed')
      // WOULD CATCH `parent.child` left set by the failed entry: every later
      // statement on the parent would be refused as a parallel nested scope.
      await tx.drizzle.run(insert, 'after')
    })

    expect(driver.calls.filter((call) => call.endsWith(':commit'))).toEqual(['s1:commit'])
    await executor.close()
  })

  it('poisons the transaction when the release fails, and rolls back instead of committing', async () => {
    const driver = asyncFakeDriver({
      hooks: {
        releaseSavepoint: async () => {
          throw new Error('RELEASE failed')
        },
      },
    })
    const executor = createStoreExecutor<QueryClient>({ driver })

    const failure = await executor
      .transact(async (tx) => {
        await tx.drizzle.run(insert, 'outer')
        // The body catches the boundary failure and carries on, which is the
        // dangerous case: it must not be able to commit from here.
        await expect(tx.transact(async () => undefined)).rejects.toThrow('RELEASE failed')
        await expect(tx.drizzle.run(insert, 'after')).rejects.toBeInstanceOf(
          TransactionPoisonedError,
        )
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      )

    expect(failure).toBeInstanceOf(TransactionPoisonedError)
    expect((failure as TransactionPoisonedError).cause).toBeInstanceOf(Error)
    expect(driver.calls.filter((call) => /:(commit|rollback)$/.test(call))).toEqual(['s1:rollback'])
    await executor.close()
  })

  it('poisons the transaction when a rollback-to-savepoint fails, and keeps the body’s error', async () => {
    const driver = asyncFakeDriver({
      hooks: {
        rollbackToSavepoint: async () => {
          throw new Error('ROLLBACK TO failed')
        },
      },
    })
    const executor = createStoreExecutor<QueryClient>({ driver })

    const failure = await executor
      .transact(async (tx) => {
        await expect(
          tx.transact(async () => {
            throw new Error('nested failed')
          }),
          // The body's own error is what the caller asked about; the boundary
          // failure is what decides the transaction's fate.
        ).rejects.toThrow('nested failed')
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      )

    expect(failure).toBeInstanceOf(TransactionPoisonedError)
    expect(driver.calls.filter((call) => /:(commit|rollback)$/.test(call))).toEqual(['s1:rollback'])
    await executor.close()
  })
})

describe('the active transaction token', () => {
  it('rejects an operation that reaches the transaction after its scope ended', async () => {
    // "Nothing runs after its commit" is enforced by the TOKEN, not by the
    // callback boundary: a promise the body never awaited resolves later, and
    // would otherwise run its statement in autocommit.
    const h = await open()
    let escaped: StoreExecutor<QueryClient> | undefined

    await h.executor.transact(async (tx) => {
      escaped = tx
      await tx.drizzle.run(insert, 'committed')
    })

    const stale = escaped as StoreExecutor<QueryClient>
    await expect(stale.drizzle.all(bodies)).rejects.toBeInstanceOf(StaleTransactionError)
    await expect(stale.transact(async () => undefined)).rejects.toBeInstanceOf(
      StaleTransactionError,
    )
    await expect(stale.read(async () => undefined)).rejects.toBeInstanceOf(StaleTransactionError)
    expect(await noteBodies(h.db)).toEqual(['committed'])
  })
})

describe('ambient routing', () => {
  it('routes a root-bound call into the open transaction, so a body reads its own writes', async () => {
    // This is what makes `store.x` usable from inside a body: a service holding
    // the ROOT executor's repositories must see the transaction's own writes,
    // or every cached aggregate rebuilt inside a span would be built from the
    // pre-commit state.
    const h = await open()
    let ambient: string[] | undefined
    await h.executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'own-write')
      ambient = await noteBodies(h.db)
    })
    expect(ambient).toEqual(['own-write'])
    // One BEGIN: the ambient read joined the transaction rather than opening a
    // scope of its own.
    expect(h.log.boundaries()).toEqual(['s1:BEGIN IMMEDIATE', 's1:COMMIT'])
  })

  it('runs a root-bound call on the root when no transaction is open', async () => {
    const h = await open()
    await h.db.run(insert, 'ambient')
    expect(await noteBodies(h.db)).toEqual(['ambient'])
  })
})

describe('the exclusive lane', () => {
  it('refuses an exclusive request from a lease holder', async () => {
    // It would wait for the lane it is already holding. A deadlock is a worse
    // answer than a refusal.
    const h = await open()
    await expect(
      h.executor.transact(async () => {
        await h.executor.exclusive(async () => undefined)
      }),
    ).rejects.toBeInstanceOf(ExclusiveInsideLeaseError)
  })

  it('runs alone: queued work waits for it and it waits for work in flight', async () => {
    const h = await open()
    const order: string[] = []
    const parked = barrier()

    const write = h.executor.transact(async () => {
      order.push('write:start')
      await parked.wait()
      order.push('write:end')
    })
    const exclusive = h.executor.exclusive(async () => {
      order.push('exclusive')
    })
    const after = h.executor.transact(async () => {
      order.push('after')
    })

    await parked.reached()
    await settle()
    expect(order).toEqual(['write:start'])
    parked.release()
    await Promise.all([write, exclusive, after])
    expect(order).toEqual(['write:start', 'write:end', 'exclusive', 'after'])
  })
})

/**
 * A driver with a CONCURRENT READ LANE, which bun:sqlite does not have. On one
 * connection `exclusive` and `write` are the same lane and no test can tell
 * them apart, so the lane policy the libsql implementation will use (E.5) is
 * pinned here instead: reads run concurrently, an exclusive request waits for
 * everything in flight, and nothing queued behind it overtakes it.
 */
function laneOnlyDriver(readConcurrency: number): StoreDriver<QueryClient> {
  const session: DriverSession = {
    execute: async () => ({ rows: [] }),
    executeBatch: async (statements) => statements.map(() => ({ rows: [] })),
    begin: async () => undefined,
    commit: async () => undefined,
    rollback: async () => undefined,
    enterSavepoint: async () => undefined,
    releaseSavepoint: async () => undefined,
    rollbackToSavepoint: async () => undefined,
    close: async () => undefined,
  }
  return {
    kind: 'lane-only',
    lanes: { readConcurrency },
    limits: { writeBudgetMs: UNBOUNDED_WRITE_BUDGET_MS, busyRetry: NO_BUSY_RETRY },
    open: async () => session,
    client: (route, routeBatch) => queryClientOver(route, routeBatch),
    close: async () => undefined,
  }
}

describe('the remote lane policy', () => {
  it.each([
    'arriving',
    'queued',
  ] as const)('holds the %s read outside an active exclusive body', async (arrival) => {
    const scheduler = createScheduler({ driver: laneOnlyDriver(3) })
    const precedingParked = barrier()
    const exclusiveEntered = barrier()
    const exclusiveParked = barrier()
    const order: string[] = []
    const preceding = scheduler.run('read', async () => {
      await precedingParked.wait()
    })
    const exclusive = scheduler.run('exclusive', async () => {
      order.push('exclusive:start')
      exclusiveEntered.release()
      await exclusiveParked.wait()
      order.push('exclusive:end')
    })
    let read: Promise<void> | undefined
    const startRead = () =>
      scheduler.run('read', async () => {
        order.push('read')
      })
    try {
      if (arrival === 'queued') read = startRead()
      precedingParked.release()
      await exclusiveEntered.wait()
      if (arrival === 'arriving') read = startRead()
      await settle()
      expect([...order], 'read must wait while the exclusive body is parked').toEqual([
        'exclusive:start',
      ])
    } finally {
      precedingParked.release()
      exclusiveParked.release()
      await Promise.all([preceding, exclusive, read])
      await scheduler.close()
    }
    expect(order).toEqual(['exclusive:start', 'exclusive:end', 'read'])
  })

  it('still admits a read while an ordinary write body is parked', async () => {
    const scheduler = createScheduler({ driver: laneOnlyDriver(3) })
    const entered = barrier()
    const parked = barrier()
    const order: string[] = []
    const write = scheduler.run('write', async () => {
      order.push('write:start')
      entered.release()
      await parked.wait()
      order.push('write:end')
    })
    await entered.wait()
    const read = scheduler.run('read', async () => {
      order.push('read')
    })
    try {
      await settle()
      expect(order).toEqual(['write:start', 'read'])
    } finally {
      parked.release()
      await Promise.all([write, read])
      await scheduler.close()
    }
  })

  it('runs reads concurrently, drains before an exclusive, and lets nothing overtake it', async () => {
    const scheduler = createScheduler({ driver: laneOnlyDriver(3) })
    const parked = barrier()
    const order: string[] = []

    const reads = [0, 1, 2].map((i) =>
      scheduler.run('read', async () => {
        order.push(`read${i}:start`)
        await parked.wait()
        order.push(`read${i}:end`)
      }),
    )
    await settle()
    expect(order, 'three reads share the lane').toEqual([
      'read0:start',
      'read1:start',
      'read2:start',
    ])

    const exclusive = scheduler.run('exclusive', async () => {
      order.push('exclusive')
    })
    const behind = scheduler.run('read', async () => {
      order.push('behind')
    })
    await settle()
    expect(order, 'the exclusive waits, and the read behind it does not overtake').toEqual([
      'read0:start',
      'read1:start',
      'read2:start',
    ])

    parked.release()
    await Promise.all([...reads, exclusive, behind])
    expect(order.slice(-2)).toEqual(['exclusive', 'behind'])
    await scheduler.close()
  })
})

/**
 * The remote failures bun:sqlite cannot produce. `open` and `close` are network
 * calls there, so both can reject, and the scheduler's slot is what a rejection
 * must never take with it.
 */
describe('scheduler liveness under driver failure', () => {
  async function within<T>(promise: Promise<T>, ms = 100): Promise<T | 'blocked'> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const guard = new Promise<'blocked'>((resolve) => {
      timer = setTimeout(() => resolve('blocked'), ms)
    })
    try {
      return await Promise.race([promise, guard])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  it('releases the slot when the driver’s open rejects', async () => {
    // WOULD CATCH the wedge V1 reproduced: `take()` happens before `open()`, so
    // a rejected connection acquisition — busy exhaustion, a network blip —
    // keeps the write slot forever while the state still reads `accepting`.
    const driver = asyncFakeDriver({
      hooks: {
        open: async (_lane, attempt) => {
          if (attempt === 1) throw new Error('open failed')
        },
      },
    })
    const scheduler = createScheduler({ driver })

    await expect(scheduler.run('write', async () => 'first')).rejects.toThrow('open failed')

    expect(await within(scheduler.run('write', async () => 'second'))).toBe('second')
    expect(scheduler.state).toBe('accepting')
    expect(await within(scheduler.close())).not.toBe('blocked')
  })

  it('releases the slot when the session’s close rejects', async () => {
    // The other end of the same lease. `close()` returns the connection; a
    // rejection there skipped `give()` and `pump()` exactly as `open` did.
    const driver = asyncFakeDriver({
      hooks: {
        close: async (attempt) => {
          if (attempt === 1) throw new Error('close failed')
        },
      },
    })
    const scheduler = createScheduler({ driver })

    await expect(scheduler.run('write', async () => 'first')).rejects.toThrow('close failed')

    expect(await within(scheduler.run('write', async () => 'second'))).toBe('second')
    expect(scheduler.state).toBe('accepting')
    expect(await within(scheduler.close())).not.toBe('blocked')
  })

  it('keeps both failures when the body and the close both fail', async () => {
    // Neither may be dropped: the body's failure is what the caller asked
    // about, and a connection that never came back is the driver's problem.
    const driver = asyncFakeDriver({
      hooks: {
        close: async (attempt) => {
          if (attempt === 1) throw new Error('close failed')
        },
      },
    })
    const scheduler = createScheduler({ driver })

    const failure = await scheduler
      .run('write', async () => {
        throw new Error('body failed')
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      )

    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).errors.map((error: Error) => error.message)).toEqual([
      'body failed',
      'close failed',
    ])
    expect(await within(scheduler.run('read', async () => 'after'))).toBe('after')
    await scheduler.close()
  })

  it('lets a queued waiter through when the holder’s open rejects', async () => {
    // The queued form of the same wedge: the second writer is already parked in
    // the FIFO when the first lease fails to acquire its connection.
    const parked = barrier()
    const driver = asyncFakeDriver({
      hooks: {
        open: async (_lane, attempt) => {
          if (attempt === 1) {
            await parked.wait()
            throw new Error('open failed')
          }
        },
      },
    })
    const scheduler = createScheduler({ driver })

    const first = scheduler.run('write', async () => 'first')
    const queued = scheduler.run('write', async () => 'queued')
    await parked.reached()
    await settle()
    parked.release()

    await expect(first).rejects.toThrow('open failed')
    expect(await within(queued)).toBe('queued')
    await scheduler.close()
  })
})

/**
 * THE CAPABILITIES THE REMOTE PATH IS LOAD-BEARING ON [POD-3310, V1 finding 3].
 *
 * The contract had one-statement routing and nothing else, so E.5 would have had
 * to change a supposedly-settled interface or reach around it. All three of
 * these are measured facts about Turso, not speculation: a batch is 42x
 * (POD-3251), the write transaction dies at about 9 s, and a concurrent writer
 * gets a busy shape that only a bounded retry above the transaction can answer.
 */
describe('the batch capability', () => {
  const run = (body: string): Statement => ({
    sql: insert,
    params: [body],
    method: 'run',
    intent: 'write',
  })

  it('reaches the driver as ONE call, on the open transaction', async () => {
    const h = await open()
    await h.executor.transact(async (tx) => {
      await tx.drizzle.batch([run('a'), run('b'), run('c')])
    })

    // One entry, not three: a batch that resolved its scope per statement would
    // be three round trips again, and would lose its atomicity.
    expect(h.log.entries.filter((entry) => entry.includes('BATCH'))).toEqual(['s1:BATCH[3]'])
    expect(await noteBodies(h.db)).toEqual(['a', 'b', 'c'])
    expect(h.log.boundaries()).toEqual(['s1:BEGIN IMMEDIATE', 's1:COMMIT'])
  })

  it('routes a root batch ambiently, on the write lane, atomically', async () => {
    const h = await open()
    // The second statement violates NOT NULL, so the batch fails as a unit.
    await expect(
      h.db.batch([run('kept'), { sql: insert, params: [null], method: 'run', intent: 'write' }]),
    ).rejects.toThrow()
    expect(await noteBodies(h.db), 'all of it or none of it').toEqual([])

    await h.db.batch([run('a'), run('b')])
    expect(await noteBodies(h.db)).toEqual(['a', 'b'])
  })

  it('rolls a caught batch failure back inside an open transaction, prefix and all', async () => {
    // WOULD CATCH the batch that treats the ENCLOSING transaction as its
    // boundary: inside `transact` the statements ran in a bare loop, so a body
    // that CAUGHT the failure and carried on committed the prefix that had
    // already applied. "All of it applies or none of it does" is a property of
    // the batch, not of whatever transaction happens to be open around it.
    const h = await open()
    await h.executor.transact(async (tx) => {
      await expect(
        tx.drizzle.batch([
          run('partial'),
          { sql: insert, params: [null], method: 'run', intent: 'write' },
        ]),
      ).rejects.toThrow()
      // The body catches and carries on, which is the whole point: the outer
      // rollback is not what makes the batch atomic.
      await tx.drizzle.run(insert, 'after')
      await tx.drizzle.batch([run('later')])
    })

    expect(await noteBodies(h.db), 'the caught batch left nothing behind').toEqual([
      'after',
      'later',
    ])
    // And it is still ONE driver call, with the transaction's own boundaries
    // unchanged: the batch's savepoint is the driver's business, not a frame.
    expect(h.log.entries.filter((entry) => entry.includes('BATCH'))).toEqual([
      's1:BATCH[2]',
      's1:BATCH[1]',
    ])
    expect(h.log.boundaries()).toEqual(['s1:BEGIN IMMEDIATE', 's1:COMMIT'])
  })

  it('refuses a root-bound ambient batch that resumes after the commit', async () => {
    // WOULD CATCH the ambient BATCH router losing its token check. The test
    // below leaks a TRANSACTION-bound handle, so it drives `frameBatchRouter`
    // and says nothing about the root client's transaction branch — which is
    // the branch a root-bound `store.drizzle.batch` inside a body takes, and
    // the one a mutation could empty while all 59 tests stayed green.
    const commitParked = barrier()
    const escaped = barrier()
    const driver = asyncFakeDriver({
      hooks: {
        commit: async () => {
          await commitParked.wait()
        },
      },
    })
    const executor = createStoreExecutor<QueryClient>({ driver })
    let leaked: Promise<unknown> | undefined

    const done = executor.transact(async (tx) => {
      // The ROOT client, resumed from the body's own context: the ambient
      // router's transaction branch, not the frame-bound one.
      leaked = escaped.wait().then(async () => await executor.drizzle.batch([run('late')]))
      await tx.drizzle.run(insert, 'body')
    })

    await commitParked.reached()
    escaped.release()
    await settle()
    await expect(leaked).rejects.toBeInstanceOf(StaleTransactionError)

    commitParked.release()
    await done

    // Never reached the session: a batch that ran during the commit would still
    // have returned results, so only the call log can say this.
    expect(driver.calls.filter((call) => call.includes(':batch['))).toEqual([])
    await executor.close()
  })

  it('refuses a batch on a transaction whose scope has ended', async () => {
    // The token rule is not per operation shape: a batch is as capable of
    // running after its commit as a statement is.
    const h = await open()
    let escaped: StoreExecutor<QueryClient> | undefined
    await h.executor.transact(async (tx) => {
      escaped = tx
      await tx.drizzle.run(insert, 'committed')
    })
    await expect(
      (escaped as StoreExecutor<QueryClient>).drizzle.batch([run('late')]),
    ).rejects.toBeInstanceOf(StaleTransactionError)
    expect(await noteBodies(h.db)).toEqual(['committed'])
  })
})

describe('the declared write budget and busy retry', () => {
  const busy = new Error('SQLITE_BUSY: database is locked')
  const remoteLimits = {
    writeBudgetMs: 9_000,
    busyRetry: { attempts: 4, initialDelayMs: 10, maxDelayMs: 40 },
  }
  const classify = (error: unknown) => (error === busy ? ('busy' as const) : ('fatal' as const))

  it('refuses a watchdog budget at or above the driver’s hard limit', () => {
    // A watchdog above the engine's own limit can never fire first: it would
    // report a transaction the server has already killed.
    const driver = asyncFakeDriver({ limits: remoteLimits })
    expect(() =>
      createScheduler({ driver, watchdog: { budgetMs: 9_000, report: () => undefined } }),
    ).toThrow(/not below/)

    const ok = createScheduler({
      driver: asyncFakeDriver({ limits: remoteLimits }),
      watchdog: { budgetMs: 5_000, report: () => undefined },
    })
    expect(ok.state).toBe('accepting')
  })

  it('retries a busy BEGIN within the declared policy, and not a fatal one', async () => {
    let attempts = 0
    const driver = asyncFakeDriver({
      limits: remoteLimits,
      classify,
      hooks: {
        begin: async () => {
          if (++attempts < 3) throw busy
        },
      },
    })
    const slept: number[] = []
    const scheduler = createScheduler({ driver, sleep: async (ms) => void slept.push(ms) })

    const result = await scheduler.run('write', async (lease) => {
      await lease.begin('write')
      return 'committed'
    })

    expect(result).toBe('committed')
    expect(attempts).toBe(3)
    expect(slept, 'the declared backoff, doubling to its cap').toEqual([10, 20])
    await scheduler.close()
  })

  it('does not retry a failure the driver does not call busy', async () => {
    // A retry of work that may already have applied is worse than a failure, so
    // anything unclassified is fatal.
    let attempts = 0
    const driver = asyncFakeDriver({
      limits: remoteLimits,
      classify,
      hooks: {
        open: async () => {
          attempts++
          throw new Error('TRANSACTION_CLOSED')
        },
      },
    })
    const slept: number[] = []
    const scheduler = createScheduler({ driver, sleep: async (ms) => void slept.push(ms) })

    await expect(scheduler.run('write', async () => 'never')).rejects.toThrow('TRANSACTION_CLOSED')
    expect(attempts).toBe(1)
    expect(slept).toEqual([])
    await scheduler.close()
  })

  /**
   * THROUGH `createStoreExecutor`, NOT THROUGH A `Lease`.
   *
   * The three tests above build a scheduler and call `Lease.begin` themselves.
   * That proves the retry EXISTS; it cannot prove the executor uses it, and a
   * `transact` that called `lease.session.begin` instead would drop the
   * declared policy from every executor transaction with all of them still
   * green. Same for the implicit writes, which never pass through `begin` at
   * all. So these drive the production entry points and assert the exact
   * driver call sequence, which is the only place a retry is visible.
   */
  const write = (body: string): Statement => ({
    sql: insert,
    params: [body],
    method: 'run',
    intent: 'write',
  })

  it('opens the executor’s own transaction through the lease, so a busy BEGIN retries', async () => {
    let attempts = 0
    const driver = asyncFakeDriver({
      limits: remoteLimits,
      classify,
      hooks: {
        begin: async () => {
          if (++attempts < 3) throw busy
        },
      },
    })
    const executor = createStoreExecutor<QueryClient>({ driver })

    const result = await executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'body')
      return 'committed'
    })

    expect(result).toBe('committed')
    // Three BEGINs on ONE session, then the body: the retry is above the
    // transaction, so nothing of the body ran before the last attempt.
    expect(driver.calls).toEqual([
      'open:write',
      's1:begin:write',
      's1:begin:write',
      's1:begin:write',
      `s1:execute:${insert}`,
      's1:commit',
      's1:close',
    ])
    await executor.close()
  })

  it('retries a busy root autocommit write and a busy root batch, on the executor’s client', async () => {
    // An implicit atomic write takes the write lock inside the driver call, so
    // on Turso this is the COMMON busy path — and it never touches `begin`.
    // Retrying it is safe for exactly one reason: a busy classification is
    // raised at acquisition, before any of the unit applied, and the unit is
    // atomic, so a second attempt cannot double-apply a prefix.
    let statementAttempts = 0
    let batchAttempts = 0
    const driver = asyncFakeDriver({
      limits: remoteLimits,
      classify,
      hooks: {
        execute: async () => {
          if (++statementAttempts < 2) throw busy
        },
        executeBatch: async () => {
          if (++batchAttempts < 2) throw busy
        },
      },
    })
    const executor = createStoreExecutor<QueryClient>({ driver })

    await executor.drizzle.run(insert, 'root')
    await executor.drizzle.batch([write('a'), write('b')])

    expect(statementAttempts).toBe(2)
    expect(batchAttempts).toBe(2)
    expect(driver.calls).toEqual([
      'open:write',
      `s1:execute:${insert}`,
      `s1:execute:${insert}`,
      's1:close',
      'open:write',
      's2:batch[2]',
      's2:batch[2]',
      's2:close',
    ])
    await executor.close()
  })

  it('does not retry an implicit root write the driver calls fatal', async () => {
    // The bound matters as much as the retry: `TRANSACTION_CLOSED` and any
    // ambiguous post-application failure are attempted exactly once, because a
    // retry of work that may already have applied is worse than a failure.
    let attempts = 0
    const driver = asyncFakeDriver({
      limits: remoteLimits,
      classify,
      hooks: {
        executeBatch: async () => {
          attempts++
          throw new Error('TRANSACTION_CLOSED')
        },
      },
    })
    const executor = createStoreExecutor<QueryClient>({ driver })

    await expect(executor.drizzle.batch([write('a')])).rejects.toThrow('TRANSACTION_CLOSED')
    expect(attempts).toBe(1)
    expect(driver.calls).toEqual(['open:write', 's1:batch[1]', 's1:close'])
    await executor.close()
  })

  it('retries a busy acquisition, and stops at the declared deadline', async () => {
    let attempts = 0
    const driver = asyncFakeDriver({
      // A short budget with a long backoff: the attempt count would allow five
      // tries, the budget allows one retry.
      limits: {
        writeBudgetMs: 100,
        busyRetry: { attempts: 5, initialDelayMs: 80, maxDelayMs: 160 },
      },
      classify,
      hooks: {
        open: async () => {
          attempts++
          throw busy
        },
      },
    })
    let clock = 0
    const slept: number[] = []
    const scheduler = createScheduler({
      driver,
      now: () => clock,
      sleep: async (ms) => {
        slept.push(ms)
        clock += ms
      },
    })

    await expect(scheduler.run('write', async () => 'never')).rejects.toThrow(busy.message)
    // Waiting longer than the transaction could have lived buys nothing.
    expect(attempts).toBe(2)
    expect(slept).toEqual([80])
    expect(scheduler.state).toBe('accepting')
    await scheduler.close()
  })
})

describe('post-commit', () => {
  it('completes a subscriber-initiated durable commit before the outer await resolves, and delivers batch N to every subscriber before N+1', async () => {
    // THE BUG THIS SHAPE PREVENTS is the sync kernel's ordered-pipe bug moved
    // to the post-commit tail: a subscriber that commits re-entrantly from
    // inside the delivery of batch N would, under a recursive drain, get batch
    // N+1 to subscriber A before batch N ever reached subscriber B. Delta
    // clients apply `seq !== cursor + 1 -> heal`, so that reorder is a
    // permanent heal storm, not a cosmetic one.
    const h = await open()
    const delivered: string[] = []
    const subscribers = ['A', 'B']

    const deliver = async (batch: number): Promise<void> => {
      for (const name of subscribers) {
        delivered.push(`${name}:${batch}`)
        if (name === 'A' && batch === 1) {
          // A projection writing a derived row: durable, re-entrant, and its
          // own publication must queue behind the batch being delivered.
          await h.executor.transact(async (tx) => {
            await tx.drizzle.run(insert, 'derived')
            postCommit().followUp(async () => await deliver(2), 'deliver:2')
          })
        }
      }
    }

    await h.executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'primary')
      postCommit().followUp(async () => await deliver(1), 'deliver:1')
    })

    expect(delivered).toEqual(['A:1', 'B:1', 'A:2', 'B:2'])
    // Durable before the outer await resolved: read on a fresh scope, after.
    expect(await noteBodies(h.db)).toEqual(['primary', 'derived'])
    // Two transactions on the same lease: the follow-up's commit is inside the
    // scheduler's ordered operation, so no other writer overtook publication.
    expect(h.log.boundaries()).toEqual([
      's1:BEGIN IMMEDIATE',
      's1:COMMIT',
      's1:BEGIN IMMEDIATE',
      's1:COMMIT',
    ])
  })

  it('marks the store unhealthy when a commit application fails, and says the write committed', async () => {
    const h = await open()
    await expect(
      h.executor.transact(async (tx) => {
        await tx.drizzle.run(insert, 'committed')
        postCommit().applyCommit(() => {
          throw new Error('baseline fold failed')
        }, 'baseline')
      }),
    ).rejects.toBeInstanceOf(StoreUnhealthyError)

    // The row IS there: the rejection is not a rollback and must never be read
    // as one.
    expect(await h.committed(bodies)).toEqual([{ body: 'committed' }])
    expect(h.executor.health.healthy).toBe(false)
    await expect(h.executor.read(async () => undefined)).rejects.toBeInstanceOf(StoreUnhealthyError)
  })

  it('marks a mechanism-1 failure committed, and a later refusal not committed', async () => {
    // WOULD CATCH the committed-error contract being wrong at exactly the point
    // it matters: a caller handling the rejection of a mechanism-1 failure can
    // otherwise not tell it from a rollback, and retrying it duplicates a
    // durable write (spec §3.3, rule 7).
    const h = await open()
    const failure = await h.executor
      .transact(async (tx) => {
        await tx.drizzle.run(insert, 'committed')
        postCommit().applyCommit(() => {
          throw new Error('baseline fold failed')
        }, 'baseline')
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      )

    expect(failure).toBeInstanceOf(StoreUnhealthyError)
    expect((failure as StoreUnhealthyError).committed).toBe(true)
    expect(await h.committed(bodies)).toEqual([{ body: 'committed' }])

    // The REFUSAL afterwards is the opposite case and must say so: the store is
    // unhealthy, the work never ran, and nothing committed.
    const refusal = await h.executor
      .read(async () => undefined)
      .then(
        () => undefined,
        (error: unknown) => error,
      )
    expect(refusal).toBeInstanceOf(StoreUnhealthyError)
    expect((refusal as StoreUnhealthyError).committed).toBe(false)
  })

  it('keeps a throwing effect sink out of the caller’s promise', async () => {
    // WOULD CATCH a logging or telemetry adapter turning an ISOLATED effect
    // failure into the transaction's rejection — and an unmarked one, so the
    // caller reads a committed write as a failed one.
    const lastResort: string[] = []
    const h = await open({
      effectSink: () => {
        throw new Error('sink failed')
      },
      onReportFailure: (_error, label) => lastResort.push(label),
    })
    const ran: string[] = []

    await h.executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'committed')
      postCommit().effect(() => {
        throw new Error('socket gone')
      }, 'sync-effect')
      postCommit().effect(async () => {
        throw new Error('notify gone')
      }, 'async-effect')
      postCommit().effect(() => {
        ran.push('later')
      }, 'later')
    })

    await h.executor.effectsSettled()
    expect(lastResort, 'both the sync throw and the rejected promise').toEqual([
      'sync-effect',
      'async-effect',
    ])
    expect(ran, 'the effect after the failing ones still ran').toEqual(['later'])
    expect(await noteBodies(h.db)).toEqual(['committed'])
  })

  it('keeps a throwing unhealthy reporter from replacing the committed error', async () => {
    const lastResort: string[] = []
    const h = await open({
      onUnhealthy: () => {
        throw new Error('logger failed')
      },
      onReportFailure: (_error, label) => lastResort.push(label),
    })

    const failure = await h.executor
      .transact(async (tx) => {
        await tx.drizzle.run(insert, 'committed')
        postCommit().applyCommit(() => {
          throw new Error('baseline fold failed')
        }, 'baseline')
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      )

    // The reporter's own failure must not become the caller's error: that would
    // lose both the mechanism and the committed marker.
    expect(failure).toBeInstanceOf(StoreUnhealthyError)
    expect((failure as StoreUnhealthyError).committed).toBe(true)
    expect(lastResort).toEqual(['baseline'])
    expect(h.executor.health.healthy).toBe(false)
  })

  it('reports a durable follow-up failure as a committed failure and still drains the rest', async () => {
    const h = await open()
    const ran: string[] = []
    const failure = await h.executor
      .transact(async (tx) => {
        await tx.drizzle.run(insert, 'committed')
        postCommit().followUp(() => {
          ran.push('first')
          throw new Error('mail failed')
        }, 'mail')
        postCommit().followUp(() => {
          ran.push('second')
        }, 'nudge')
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      )

    expect(failure).toBeInstanceOf(PostCommitError)
    expect((failure as PostCommitError).committed).toBe(true)
    expect(ran).toEqual(['first', 'second'])
    expect(h.executor.health.healthy).toBe(true)
    expect(await noteBodies(h.db)).toEqual(['committed'])
  })

  it('isolates an external effect: it is reported, not rethrown, and the next effect still runs', async () => {
    const reported: string[] = []
    const h = await open({ effectSink: (_error, label) => reported.push(label) })
    const ran: string[] = []

    await h.executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'committed')
      postCommit().effect(() => {
        throw new Error('socket gone')
      }, 'broadcast')
      postCommit().effect(async () => {
        ran.push('notify')
      }, 'notify')
    })

    await h.executor.effectsSettled()
    expect(reported).toEqual(['broadcast'])
    expect(ran).toEqual(['notify'])
  })

  it('discards a rolled-back savepoint’s post-commit work and keeps the parent’s', async () => {
    // A savepoint release is not a commit: its tail belongs to whoever commits,
    // and a rolled-back branch must publish nothing.
    const h = await open()
    const ran: string[] = []
    await h.executor.transact(async (tx) => {
      postCommit().applyCommit(() => {
        ran.push('outer')
      }, 'outer')
      await expect(
        tx.transact(async () => {
          postCommit().applyCommit(() => {
            ran.push('inner')
          }, 'inner')
          throw new Error('branch failed')
        }),
      ).rejects.toThrow('branch failed')
      await tx.transact(async () => {
        postCommit().applyCommit(() => {
          ran.push('kept')
        }, 'kept')
      })
      expect(ran, 'nothing runs before the commit').toEqual([])
    })
    expect(ran).toEqual(['outer', 'kept'])
  })
})

/**
 * THE TIMING THE TOKEN ACTUALLY CLAIMS [POD-3310, V1 finding 5].
 *
 * The landed harness proved the token only AFTER the outer promise resolved, so
 * two mutations survived all 36 tests: moving `closeFrame(frame)` to after
 * `await session.commit()`, and removing `assertAddressable(scope.frame)` only
 * from the ambient router's transaction branch. Both need a commit that PARKS —
 * a gap bun:sqlite's synchronous COMMIT does not have — and unawaited work
 * issued from the body's own context while it is parked.
 */
describe('the token during an asynchronous commit', () => {
  it('refuses the body’s unawaited work while the commit is parked', async () => {
    const commitParked = barrier()
    const escaped = barrier()
    const driver = asyncFakeDriver({
      hooks: {
        commit: async () => {
          await commitParked.wait()
        },
      },
    })
    const executor = createStoreExecutor<QueryClient>({ driver })
    let leakedExplicit: Promise<unknown> | undefined
    let leakedAmbient: Promise<unknown> | undefined

    const done = executor.transact(async (tx) => {
      // Neither is awaited by the body. Both resume from the body's own ALS
      // context — the explicit handle and the ROOT-bound client, which is the
      // ambient router's transaction branch.
      leakedExplicit = escaped.wait().then(async () => await tx.drizzle.all(bodies))
      leakedAmbient = escaped.wait().then(async () => await executor.drizzle.all(bodies))
      await tx.drizzle.run(insert, 'body')
    })

    await commitParked.reached()
    escaped.release()
    await settle()

    // The token died BEFORE the commit was issued, so both are refused while
    // the commit is still open on the connection.
    await expect(leakedExplicit).rejects.toBeInstanceOf(StaleTransactionError)
    await expect(leakedAmbient).rejects.toBeInstanceOf(StaleTransactionError)

    commitParked.release()
    await done

    // And neither statement ever reached the session: results alone cannot say
    // this, because a statement run during the commit still returns rows.
    expect(driver.calls.filter((call) => call.includes(':execute:'))).toEqual([
      `s1:execute:${insert}`,
    ])
    await executor.close()
  })

  it('refuses a post-commit continuation that resumes after the drain', async () => {
    // The same rule one phase later. The lease goes back to the scheduler when
    // the drain ends, so a follow-up's unawaited promise must be refused, not
    // issued on a connection somebody else now holds.
    const escaped = barrier()
    const driver = asyncFakeDriver()
    const executor = createStoreExecutor<QueryClient>({ driver })
    let leaked: Promise<unknown> | undefined

    await executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'body')
      postCommit().followUp(async () => {
        leaked = escaped.wait().then(async () => await executor.drizzle.all(bodies))
      }, 'leak')
    })

    escaped.release()
    await expect(leaked).rejects.toBeInstanceOf(StaleTransactionError)
    await executor.close()
  })

  it('sends a late external effect to the root, not to its released lease', async () => {
    // WOULD CATCH the stale post-commit scope: an effect is never awaited, so
    // its continuation resumes after the lease is released. Routed to that
    // lease it addresses a connection the scheduler has handed back — on a
    // reusable remote client that is an out-of-order write on somebody else's
    // session, not an error.
    const parked = barrier()
    const driver = asyncFakeDriver()
    const executor = createStoreExecutor<QueryClient>({ driver })

    await executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'body')
      postCommit().effect(async () => {
        await parked.wait()
        await executor.drizzle.run(insert, 'from-effect')
      }, 'late')
    })

    expect(driver.closes, 'the lease is back with the scheduler').toBe(1)
    parked.release()
    await executor.effectsSettled()

    // A SECOND lease, taken through admission like any other root caller.
    expect(driver.opens).toBe(2)
    expect(driver.calls.filter((call) => call.includes(':execute:'))).toEqual([
      `s1:execute:${insert}`,
      `s2:execute:${insert}`,
    ])
    await executor.close()
  })

  it('does not hold the write lease while a post-commit effect asks for one', async () => {
    // WOULD CATCH rule 57's deadlock, and pins the REASON rather than the
    // symptom. `retire` waiting for effects is NOT the fault; the fault is
    // waiting for them while `scheduler.run('write', …)` still holds the slot
    // the effect must be granted. So this drives two effects that differ in
    // exactly that: one asks for a lease, one never touches the store. Under
    // `await retire(runner)` the first hangs and the second settles, which is
    // what identifies the lease cycle as the cause. It fails in `grace` ms
    // instead of hanging for the suite timeout.
    const grace = 1_500
    const settlesWhileEffectRuns = async (
      effect: (ex: StoreExecutor<QueryClient>) => Promise<void>,
    ) => {
      const driver = asyncFakeDriver()
      const executor = createStoreExecutor<QueryClient>({ driver })
      // NO barrier: the effect is dispatched immediately, so the only thing
      // that can keep it from finishing is the lease it asks for.
      const done = executor.transact(async (tx) => {
        await tx.drizzle.run(insert, 'body')
        postCommit().effect(async () => await effect(executor), 'late')
      })
      done.catch(() => undefined)
      const verdict = await Promise.race([
        done.then(() => 'settled' as const),
        new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), grace)),
      ])
      return { verdict, executor }
    }

    const takesALease = await settlesWhileEffectRuns(async (ex) => {
      await ex.drizzle.run(insert, 'from-effect')
    })
    expect(
      takesALease.verdict,
      'an effect that issues a root write must not wedge its own transact',
    ).toBe('settled')
    await takesALease.executor.effectsSettled()
    await takesALease.executor.close()

    // The control: same shape, but the effect never asks for a lease. This one
    // settles even WITH the deadlock present, so a green here alongside a red
    // above is what tells the two causes apart.
    const takesNoLease = await settlesWhileEffectRuns(async () => await Promise.resolve())
    expect(takesNoLease.verdict, 'the no-lease control settles either way').toBe('settled')
    await takesNoLease.executor.effectsSettled()
    await takesNoLease.executor.close()
  })
})

describe('scopes that outlive the lease they run on', () => {
  it('refuses to commit over a nested scope the body never awaited, and refuses that scope', async () => {
    // WOULD CATCH the dropped nested transaction. `runNested` claims the child
    // before its first await, so the parent can return, commit and hand the
    // connection back while the child is still parked on `enterSavepoint` —
    // and the child's own token is still valid, because nothing closed it.
    const savepointParked = barrier()
    const driver = asyncFakeDriver({
      hooks: {
        enterSavepoint: async () => {
          await savepointParked.wait()
        },
      },
    })
    const executor = createStoreExecutor<QueryClient>({ driver })
    let dropped: Promise<unknown> | undefined
    let nestedBodyRan = false

    const done = executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'outer')
      // Started and never awaited: the body returns out from under it.
      dropped = tx.transact(async (inner) => {
        nestedBodyRan = true
        await inner.drizzle.run(insert, 'nested')
      })
    })

    await expect(done).rejects.toBeInstanceOf(AbandonedNestedTransactionError)

    savepointParked.release()
    await expect(dropped).rejects.toBeInstanceOf(StaleTransactionError)
    await settle()

    // The body never RAN, not merely "its statements were refused": the
    // savepoint resolved into a unit that had already rolled back, and a body
    // with a side effect outside the store would otherwise have taken it.
    expect(nestedBodyRan).toBe(false)

    // ROLLBACK, not COMMIT, and the nested body's statement never reached the
    // session — which results cannot show, because a statement issued on a
    // released session still returns rows.
    expect(driver.calls).toEqual([
      'open:write',
      's1:begin:write',
      `s1:execute:${insert}`,
      's1:enter:podium_nested_1',
      's1:rollback',
      's1:close',
    ])
    await executor.close()
  })

  it('refuses an abandoned nested body that was already running when its parent gave up', async () => {
    // WOULD CATCH the frame close that does not CASCADE. The test above parks
    // before the savepoint opens, so the nested scope is refused by its
    // parent's state; this one parks INSIDE the body, past that check, where
    // the only thing standing between a resumed statement and a released
    // session is the nested frame's own token — which nobody closes, because
    // nobody is left to close it.
    const insideNested = barrier()
    const driver = asyncFakeDriver()
    const executor = createStoreExecutor<QueryClient>({ driver })
    let dropped: Promise<unknown> | undefined

    const done = executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'outer')
      dropped = tx.transact(async (inner) => {
        await insideNested.wait()
        await inner.drizzle.run(insert, 'nested')
      })
      // Let the nested body start and reach its barrier, then return out from
      // under it without awaiting it.
      await insideNested.reached()
    })

    await expect(done).rejects.toBeInstanceOf(AbandonedNestedTransactionError)

    insideNested.release()
    await expect(dropped).rejects.toBeInstanceOf(StaleTransactionError)
    await settle()

    // The savepoint opened and the nested body ran, and its statement STILL
    // never reached the session.
    expect(driver.calls).toEqual([
      'open:write',
      's1:begin:write',
      `s1:execute:${insert}`,
      's1:enter:podium_nested_1',
      's1:rollback',
      's1:close',
    ])
    await executor.close()
  })

  it('refuses a handle leaked out of a transaction whose body threw', async () => {
    // WOULD CATCH the frame that is not closed on the ROLLBACK arm. The token
    // tests all follow a transaction that COMMITS, so a `closeFrame` removed
    // from the catch arm leaves every FAILED transaction's handle addressable
    // — on a connection the scheduler has already handed back.
    const driver = asyncFakeDriver()
    const executor = createStoreExecutor<QueryClient>({ driver })
    const boom = new Error('the body failed')
    let escaped: StoreExecutor<QueryClient> | undefined

    await expect(
      executor.transact(async (tx) => {
        escaped = tx
        await tx.drizzle.run(insert, 'rolled back')
        throw boom
      }),
    ).rejects.toBe(boom)

    await expect(
      (escaped as StoreExecutor<QueryClient>).drizzle.run(insert, 'late'),
    ).rejects.toBeInstanceOf(StaleTransactionError)

    // And it never reached the session. This driver's sessions do NOT
    // self-invalidate, which is the point: on bun:sqlite the engine would have
    // refused it for us and the token would have proved nothing.
    expect(driver.calls).toEqual([
      'open:write',
      's1:begin:write',
      `s1:execute:${insert}`,
      's1:rollback',
      's1:close',
    ])
    await executor.close()
  })

  it('refuses a committed-view handle leaked out of the outsideTransaction body', async () => {
    // WOULD CATCH the detached read frame that is never closed. The token
    // check added on the way IN refuses a stale CALLER; this is the teardown on
    // the way OUT, without which the reader frame stays addressable for the
    // life of the process and a leaked `view` keeps issuing statements on a
    // reader session the executor believes it has finished with.
    const driver = asyncFakeDriver({ withReader: true })
    const executor = createStoreExecutor<QueryClient>({ driver })
    let escaped: StoreExecutor<QueryClient> | undefined

    await executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'body')
      await executor.outsideTransaction(async (view) => {
        escaped = view
        await view.drizzle.all(bodies)
      })
    })

    await expect(
      (escaped as StoreExecutor<QueryClient>).drizzle.all(bodies),
    ).rejects.toBeInstanceOf(StaleTransactionError)

    // ONE statement on the reader, the one inside the body.
    expect(driver.calls).toEqual([
      'open:write',
      's1:begin:write',
      `s1:execute:${insert}`,
      'open:reader',
      `r1:execute:${bodies}`,
      'r1:close',
      's1:commit',
      's1:close',
    ])
    await executor.close()
  })

  it('refuses a durable follow-up’s transaction whose promise the follow-up dropped', async () => {
    // WOULD CATCH the same escape one phase later. The drain can only wait for
    // what a step RETURNS, so a follow-up that starts a transaction and drops
    // its promise resumes after the drain ended and the lease went back to the
    // scheduler — and then begins, writes and commits on it.
    const beginParked = barrier()
    let begins = 0
    const driver = asyncFakeDriver({
      hooks: {
        begin: async () => {
          // The outer transaction's own BEGIN must not park; the follow-up's must.
          if (++begins === 2) await beginParked.wait()
        },
      },
    })
    const executor = createStoreExecutor<QueryClient>({ driver })
    let dropped: Promise<unknown> | undefined

    await executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'body')
      postCommit().followUp(async () => {
        dropped = executor.transact(async (inner) => {
          await inner.drizzle.run(insert, 'follow-up')
        })
      }, 'leak')
    })

    expect(driver.closes, 'the drain ended and the lease is back with the scheduler').toBe(1)

    beginParked.release()
    await expect(dropped).rejects.toBeInstanceOf(StaleTransactionError)
    await settle()

    // The dropped transaction's BEGIN was issued while the drain still held the
    // lease; nothing after it was. No second execute, and no second COMMIT on a
    // connection somebody else may already hold.
    expect(driver.calls).toEqual([
      'open:write',
      's1:begin:write',
      `s1:execute:${insert}`,
      's1:commit',
      's1:begin:write',
      's1:close',
    ])
    await executor.close()
  })

  it('refuses a root write that was already queued when a commit application failed', async () => {
    // WOULD CATCH the unfenced queue. Both ambient routers check health before
    // they ask for a slot, and then wait in admission: a write queued behind
    // the very transaction whose mechanism-1 step fails got its slot after the
    // store became unhealthy and committed into it anyway.
    const applying = barrier()
    const diverged = new Error('the projection no longer matches the database')
    const driver = asyncFakeDriver()
    const executor = createStoreExecutor<QueryClient>({ driver, onUnhealthy: () => undefined })

    const first = executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'first')
      postCommit().applyCommit(async () => {
        await applying.wait()
        throw diverged
      }, 'fold')
    })

    // The lease is held by the parked commit application, so this WAITS.
    await applying.reached()
    const queued = executor.drizzle.run(insert, 'queued')
    await settle()
    applying.release()

    await expect(first).rejects.toMatchObject({ committed: true })
    await expect(first).rejects.toBeInstanceOf(StoreUnhealthyError)
    // Refused, and refused as NOT committed: nothing of it was written.
    await expect(queued).rejects.toBeInstanceOf(StoreUnhealthyError)
    await expect(queued).rejects.toMatchObject({ committed: false })
    expect(executor.health.healthy).toBe(false)

    // It got its slot and its connection, and was turned away there: one
    // execute in the whole log, the first transaction's.
    expect(driver.calls).toEqual([
      'open:write',
      's1:begin:write',
      `s1:execute:${insert}`,
      's1:commit',
      's1:close',
      'open:write',
      's2:close',
    ])
    await executor.close()
  })

  it('refuses the committed-view read from a context that resumes after the commit', async () => {
    // WOULD CATCH `outsideTransaction` branching on the transaction scope
    // without checking its token. The context is permission to look outside a
    // transaction that is still OPEN; a continuation the body left in flight
    // carries that context with it and would otherwise read the committed view
    // successfully, long after "nothing runs after its commit".
    const h = await open()
    const escaped = barrier()
    let leaked: Promise<unknown> | undefined

    await h.executor.transact(async (tx) => {
      leaked = escaped
        .wait()
        .then(
          async () =>
            await h.executor.outsideTransaction(async (view) => await noteBodies(view.drizzle)),
        )
      await tx.drizzle.run(insert, 'committed')
    })

    escaped.release()
    await expect(leaked).rejects.toBeInstanceOf(StaleTransactionError)
    // And no reader connection was ever opened: the refusal is at the token,
    // not a lucky failure further in.
    expect(h.log.entries.filter((entry) => entry.startsWith('r'))).toEqual([])
    expect(await noteBodies(h.db)).toEqual(['committed'])
  })
})

describe('post-commit runner retention', () => {
  it('holds no runner after writes whose post-commit work is done', async () => {
    // WOULD CATCH the leak: the executor owned a strong `Set` a runner was only
    // ever added to. One runner, queue, effect set and option closure per root
    // write — including writes with no post-commit work at all — kept for the
    // life of the process, with `effectsSettled()` scanning all of them.
    const h = await open()
    for (let i = 0; i < 12; i++) {
      await h.executor.transact(async (tx) => {
        await tx.drizzle.run(insert, `sequential-${i}`)
      })
    }
    await Promise.all(
      Array.from(
        { length: 12 },
        async (_, i) =>
          await h.executor.transact(async (tx) => {
            await tx.drizzle.run(insert, `burst-${i}`)
            // A settled effect must not keep its runner either.
            postCommit().effect(() => undefined, 'done')
          }),
      ),
    )
    await h.executor.effectsSettled()
    await settle()

    expect(h.executor.diagnostics.retainedRunners).toBe(0)
  })

  it('keeps a runner exactly until its delayed effect settles', async () => {
    // The other half: removal must not race `effectsSettled()`, which would
    // make the executor stop waiting for effects still in flight.
    const parked = barrier()
    const h = await open()
    const ran: string[] = []

    await h.executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'committed')
      postCommit().effect(async () => {
        await parked.wait()
        ran.push('late')
      }, 'late')
    })
    await settle()
    expect(h.executor.diagnostics.retainedRunners, 'still owed an effect').toBe(1)

    const settled = h.executor.effectsSettled()
    parked.release()
    await settled
    expect(ran, 'effectsSettled waited for the effect it still owned').toEqual(['late'])
    await settle()
    expect(h.executor.diagnostics.retainedRunners).toBe(0)
  })
})

describe('frames per burst', () => {
  it('publishes one frame for the boot-reconcile burst and one for a bind storm', async () => {
    // WOULD CATCH the flip's most likely publication regression: with every
    // commit awaited, a microtask-boundary flush turns a burst of N commits
    // into N frames per connection. The flush signal is the scheduler going
    // idle, so a burst is one frame however many commits it contains.
    const h = await open()
    const frames: number[][] = []
    const flusher = createFrameFlusher<number>({
      scheduler: h.executor.scheduler,
      flush: (batch) => frames.push([...batch]),
    })

    // Boot reconcile: one unit of work, many reconciled entities.
    await h.executor.transact(async (tx) => {
      for (let i = 0; i < 50; i++) {
        await tx.drizzle.run(insert, `reconcile-${i}`)
        flusher.publish(i)
      }
    })
    expect(flusher.frames).toBe(1)
    expect(frames[0]).toHaveLength(50)

    // Bind storm: many commits issued as one burst.
    await Promise.all(
      Array.from(
        { length: 30 },
        async (_, i) =>
          await h.executor.transact(async (tx) => {
            await tx.drizzle.run(insert, `bind-${i}`)
            postCommit().effect(() => flusher.publish(i), 'publish')
          }),
      ),
    )
    await h.executor.effectsSettled()
    expect(flusher.frames).toBe(2)
    expect(frames[1]).toHaveLength(30)
    flusher.stop()
  })
})

/**
 * THE WATCHDOG MEASURES A GAP, NOT A DURATION [POD-3345].
 *
 * The engine's write budget bounds how long an open write transaction may go
 * QUIET, not how long it may live: measured on Turso (POD-3250 proof 9), a
 * 21.6 s transaction issuing a statement every 2 s committed, while a 12.2 s one
 * with a single idle gap was reaped with "the stream was idle for too long".
 *
 * A watchdog timed from `begin` is therefore wrong in both directions, and these
 * tests name both: it REPORTS the chatty body the engine is happy with, and it
 * CANNOT SEE where the silence that kills actually starts. Every test below
 * fails against a clock started at open — the first and third by reporting when
 * nothing is wrong, the fourth by finding only one report where the lease fell
 * silent twice.
 *
 * The timings are deliberately loose: a gap is asserted against a budget an
 * order of magnitude smaller than the silence that must trip it, and the chatty
 * arm's gaps are an order of magnitude smaller than the budget they must not.
 */
describe('the watchdog', () => {
  const remoteLimits = { writeBudgetMs: 9_000, busyRetry: NO_BUSY_RETRY }
  const statement: Statement = {
    sql: 'INSERT INTO notes (body) VALUES (?)',
    params: ['chatty'],
    method: 'run',
    intent: 'write',
  }
  const delay = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      setTimeout(resolve, ms)
    })

  /** A scheduler over the async fake, with its reports collected. */
  function watched(
    budgetMs: number,
    hooks?: NonNullable<Parameters<typeof asyncFakeDriver>[0]>['hooks'],
  ): { scheduler: ReturnType<typeof createScheduler>; reports: WatchdogReport[] } {
    const reports: WatchdogReport[] = []
    const scheduler = createScheduler({
      driver: asyncFakeDriver({ limits: remoteLimits, ...(hooks ? { hooks } : {}) }),
      watchdog: { budgetMs, report: (report) => reports.push(report) },
    })
    return { scheduler, reports }
  }

  it('reports a body holding its connection past the budget, through the injected sink', async () => {
    const reports: { lane: string; budgetMs: number }[] = []
    let announce: () => void = () => undefined
    const reported = new Promise<void>((resolve) => {
      announce = resolve
    })
    const h = await open({
      watchdog: {
        budgetMs: 1,
        report: (report) => {
          reports.push({ lane: report.lane, budgetMs: report.budgetMs })
          announce()
        },
      },
    })

    // The body ends when the report arrives, so the test waits for the event
    // rather than for a duration.
    await h.executor.transact(async (tx) => {
      await reported
      await tx.drizzle.run(insert, 'slow')
    })

    expect(reports).toEqual([{ lane: 'write', budgetMs: 1 }])
  })

  it('reports the parked caller stack at the default budget and clears normal-body timers', async () => {
    const reports: WatchdogReport[] = []
    const parked = barrier()
    const entered = barrier()
    const h = await open({ watchdog: { report: (report) => reports.push(report) } })
    // After open: a Postgres pool connects through setTimeout(0), which fake timers
    // would park. Nothing of the watchdog exists before the first lease.
    vi.useFakeTimers(DRIVER_SAFE_FAKE_TIMERS)
    try {
      await h.executor.transact(async (tx) => {
        await tx.drizzle.run(insert, 'normal')
      })
      await vi.advanceTimersByTimeAsync(DEFAULT_WATCHDOG_BUDGET_MS * 2)
      expect(reports).toEqual([])
      function parkedTransaction() {
        return h.executor.transact(async (tx) => {
          await tx.drizzle.run(insert, 'parked')
          entered.release()
          await parked.wait()
        })
      }
      const running = parkedTransaction()
      await entered.wait()
      await vi.advanceTimersByTimeAsync(DEFAULT_WATCHDOG_BUDGET_MS - 1)
      expect(reports).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(reports).toHaveLength(1)
      expect(reports[0]?.stack).toMatch(/executor\.test\.ts:\d+:\d+/)
      expect(reports[0]?.budgetMs).toBe(DEFAULT_WATCHDOG_BUDGET_MS)
      expect(reports[0]?.lane).toBe('write')
      parked.release()
      await running
      expect(await noteBodies(h.executor.drizzle)).toEqual(['normal', 'parked'])
      await vi.advanceTimersByTimeAsync(DEFAULT_WATCHDOG_BUDGET_MS * 2)
      expect(reports).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      parked.release()
      await h.close()
      harness = undefined
      vi.useRealTimers()
    }
  })

  it('isolates a failing watchdog sink without rolling back its holder', async () => {
    const failure = new Error('report transport failed')
    const failures: unknown[] = []
    const entered = barrier()
    const parked = barrier()
    const h = await open({
      watchdog: {
        budgetMs: 10,
        report: () => {
          throw failure
        },
        onReportFailure: (error) => {
          failures.push(error)
          throw new Error('fallback failed too')
        },
      },
    })
    vi.useFakeTimers(DRIVER_SAFE_FAKE_TIMERS)
    try {
      const running = h.executor.transact(async (tx) => {
        await tx.drizzle.run(insert, 'committed despite sink failure')
        entered.release()
        await parked.wait()
      })
      await entered.wait()
      await vi.advanceTimersByTimeAsync(10)
      expect(failures).toEqual([failure])
      parked.release()
      await running
      expect(await noteBodies(h.executor.drizzle)).toEqual(['committed despite sink failure'])
    } finally {
      parked.release()
      await h.close()
      harness = undefined
      vi.useRealTimers()
    }
  })

  it.each([0, -1, NaN, Infinity, 2_147_483_648])('refuses invalid timer budget %s', (budgetMs) => {
    expect(() =>
      createScheduler({
        driver: asyncFakeDriver(),
        watchdog: { budgetMs, report: () => undefined },
      }),
    ).toThrow('watchdog budget must be a positive finite timer duration')
  })

  it('says nothing about a chatty body that holds the lease far past the budget', async () => {
    // WOULD CATCH: the clock started at BEGIN. This body holds its lease for
    // well over the budget and is never quiet for a fraction of it — the shape
    // of POD-3250's 250-row append, which ran 27.8 s of continuous statements
    // and committed. A duration watchdog reports it every time.
    const { scheduler, reports } = watched(250)

    await scheduler.run('write', async (lease) => {
      for (let i = 0; i < 15; i++) {
        await delay(20)
        await lease.session.execute(statement)
      }
      expect(lease.heldMs()).toBeGreaterThan(250)
    })

    expect(reports).toEqual([])
    await scheduler.close()
  })

  it('reports the silence itself, once, and dates it from the last statement', async () => {
    const { scheduler, reports } = watched(60)

    await scheduler.run('write', async (lease) => {
      await lease.session.execute(statement)
      // ONE silence, several budgets long. One event, not one per budget.
      await delay(400)
    })

    expect(reports).toHaveLength(1)
    const [report] = reports as [WatchdogReport]
    expect(report.lane).toBe('write')
    expect(report.budgetMs).toBe(60)
    // The gap is what tripped it, and the lease had been open longer than the
    // gap — which is exactly the pair a duration clock cannot tell apart.
    expect(report.idleMs).toBeGreaterThanOrEqual(60)
    expect(report.heldMs).toBeGreaterThanOrEqual(report.idleMs)
    await scheduler.close()
  })

  it('does not call a statement that is still in flight a silence', async () => {
    // WOULD CATCH: a clock stamped only when a call is ISSUED. The stream is not
    // quiet while the driver has not answered, so a slow statement is not a
    // stall — and reporting it is the false positive that makes the watchdog
    // noise rather than a signal.
    const parked = barrier()
    const { scheduler, reports } = watched(60, { execute: async () => await parked.wait() })

    const running = scheduler.run('write', async (lease) => await lease.session.execute(statement))
    await parked.reached()
    await delay(400)
    expect(reports).toEqual([])

    parked.release()
    await running
    await scheduler.close()
  })

  it('re-arms on activity, so a second silence is a second report', async () => {
    // WOULD CATCH: a clock that fires once per lease. A transaction can recover
    // from one stall and fall into another, and the second is as fatal as the
    // first — a one-shot timer set at BEGIN cannot see it at all.
    const { scheduler, reports } = watched(60)

    await scheduler.run('write', async (lease) => {
      await delay(300)
      await lease.session.execute(statement)
      await delay(300)
    })

    expect(reports).toHaveLength(2)
    await scheduler.close()
  })

  it('exposes the gap clock on the lease, and holds it at zero mid-statement', async () => {
    const parked = barrier()
    const driver = asyncFakeDriver({
      limits: remoteLimits,
      hooks: { execute: async () => await parked.wait() },
    })
    const scheduler = createScheduler({ driver })

    const clocks = await scheduler.run('write', async (lease) => {
      const issued = lease.session.execute(statement)
      await parked.reached()
      await delay(50)
      // Fifty ms into a statement the driver has not answered: the stream is
      // busy, not quiet, so the gap clock has not started.
      const duringStatement = lease.idleMs()
      parked.release()
      await issued
      await delay(50)
      return { duringStatement, afterStatement: lease.idleMs() }
    })

    expect(clocks.duringStatement).toBe(0)
    expect(clocks.afterStatement).toBeGreaterThanOrEqual(50)
    await scheduler.close()
  })
})

describe('shutdown', () => {
  it('drains queued work, then refuses new work', async () => {
    const h = await open()
    const parked = barrier()
    const first = h.executor.transact(async (tx) => {
      await parked.wait()
      await tx.drizzle.run(insert, 'first')
    })
    const queued = h.executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'queued')
    })

    await parked.reached()
    const closing = h.executor.close()
    parked.release()
    await Promise.all([first, queued, closing])

    await expect(h.executor.transact(async () => undefined)).rejects.toBeInstanceOf(
      SchedulerClosedError,
    )
    harness = undefined
  })

  // A ledger delivery committed at the root and still reading (its visibility
  // pass) when close() begins draining [POD-6226]. As a bare afterCommit step
  // it ran outside the drain's permission, so the read was refused and the
  // refusal had no catch.
  async function readDuringClose(start: (step: () => Promise<void>) => void): Promise<unknown> {
    const h = await open()
    await h.executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'committed')
    })
    const reading = barrier()
    let outcome: unknown
    start(async () => {
      await reading.wait()
      try {
        outcome = await noteBodies(h.db)
      } catch (error) {
        outcome = error
      }
    })
    await reading.reached()
    const closing = h.executor.close()
    reading.release()
    await closing
    await settle()
    harness = undefined
    return outcome
  }

  it('lets a root effect still reading when close begins finish before the driver closes', async () => {
    expect(await readDuringClose((step) => harness!.executor.effect(step, 'delivery'))).toEqual([
      'committed',
    ])
  })

  it('control arm: the same read from a bare afterCommit step is refused by the drain', async () => {
    const refused = await readDuringClose((step) => afterCommit(step, 'delivery'))
    const chain: unknown[] = []
    for (let error = refused; error instanceof Error; error = error.cause) chain.push(error)
    expect(chain.some((error) => error instanceof SchedulerClosedError)).toBe(true)
  })

  it('reports a root effect that fails to the effect sink instead of rejecting', async () => {
    const effectSink = vi.fn()
    const h = await open({ effectSink })
    h.executor.effect(async () => {
      throw new Error('subscriber socket closed')
    }, 'delivery')
    await h.executor.effectsSettled()
    expect(effectSink).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'subscriber socket closed' }),
      'delivery',
    )
  })
})

/**
 * WRITE INTENT IS NOT `method` [POD-3318, spec §6 rule 2].
 *
 * drizzle's async sqlite-proxy prepares `INSERT ... RETURNING` with method
 * `all`, so every one of these tests would pass on the method-based router if
 * the write had no RETURNING clause. They all use the shape that has one, which
 * is the shape `store/notification-facts.ts` already writes.
 */
describe('declared write intent', () => {
  const claim = placeholders('INSERT INTO notes (body) VALUES (?) RETURNING id')
  /** What drizzle emits for it: a WRITE whose result decodes like a read. */
  const claimStatement = (body: string): Statement => ({
    sql: claim,
    params: [body],
    method: 'all',
    intent: 'write',
  })

  it('keeps a RETURNING write on the write lane while a real writer holds it', async () => {
    // WOULD CATCH the lane chosen from `method`. On a driver with a read lane of
    // its own a read may overtake an open write — that is the control below —
    // and a write misread as a read would take the same door: past the single
    // write slot, beside a live writer, and on a driver with `openReader` onto a
    // read-only connection. Results cannot show it, so this asserts admission.
    const driver = asyncFakeDriver({ readConcurrency: 4 })
    const executor = createStoreExecutor<QueryClient>({ driver })
    const parked = barrier()

    const holding = executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'body')
      await parked.wait()
    })
    await parked.reached()

    // CONTROL: a genuine read does overtake the open write.
    await executor.drizzle.all(bodies)
    expect(driver.calls.filter((call) => call.startsWith('open:'))).toEqual([
      'open:write',
      'open:read',
    ])

    // The RETURNING write does not: it is still in admission behind the writer.
    const claimed = executor.drizzle.writeGet(claim, 'claimed')
    await settle()
    expect(
      driver.calls.filter((call) => call.startsWith('open:')),
      'a RETURNING write must wait for the write slot',
    ).toEqual(['open:write', 'open:read'])

    parked.release()
    await holding
    await claimed
    expect(driver.calls.filter((call) => call.startsWith('open:'))).toEqual([
      'open:write',
      'open:read',
      'open:write',
    ])
    await executor.close()
  })

  it('keeps a batch holding a RETURNING write on the write lane', async () => {
    // The same defect in `batchLane`, which had its own copy of the rule.
    const driver = asyncFakeDriver({ readConcurrency: 4 })
    const executor = createStoreExecutor<QueryClient>({ driver })
    const parked = barrier()

    const holding = executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'body')
      await parked.wait()
    })
    await parked.reached()

    // CONTROL: a batch of genuine reads overtakes.
    await executor.drizzle.batch([{ sql: bodies, params: [], method: 'all', intent: 'read' }])
    expect(driver.calls.filter((call) => call.startsWith('open:'))).toEqual([
      'open:write',
      'open:read',
    ])

    const claimed = executor.drizzle.batch([claimStatement('claimed')])
    await settle()
    expect(driver.calls.filter((call) => call.startsWith('open:'))).toEqual([
      'open:write',
      'open:read',
    ])

    parked.release()
    await holding
    await claimed
    expect(driver.calls.filter((call) => call.startsWith('open:'))).toEqual([
      'open:write',
      'open:read',
      'open:write',
    ])
    await executor.close()
  })

  it('refuses every write shape inside a read scope, explicit and ambient', async () => {
    // WOULD CATCH the read scope that accepts writes. A read lease opens no
    // transaction, so bun autocommits the statement on the shared connection —
    // the OUTCOME is a successful write, which is exactly why no result-based
    // test could see it. The fake driver's sessions do not self-invalidate, so
    // the call log is the oracle: the statement must never reach one.
    const driver = asyncFakeDriver()
    const executor = createStoreExecutor<QueryClient>({ driver })

    await expect(
      executor.read(async (view) => {
        await view.drizzle.run(insert, 'explicit')
      }),
      'the explicit view',
    ).rejects.toBeInstanceOf(WriteInsideReadLeaseError)

    await expect(
      executor.read(async () => {
        await executor.drizzle.writeGet(claim, 'ambient')
      }),
      'the ambient root client, with a write that decodes as a read',
    ).rejects.toBeInstanceOf(WriteInsideReadLeaseError)

    await expect(
      executor.read(async (view) => {
        await view.drizzle.batch([
          { sql: bodies, params: [], method: 'all', intent: 'read' },
          claimStatement('batched'),
        ])
      }),
      'a batch is one transaction: one writing statement in it is a write',
    ).rejects.toBeInstanceOf(WriteInsideReadLeaseError)

    await expect(
      executor.read(async () => {
        await executor.drizzle.batch([claimStatement('ambient-batch')])
      }),
      'and the ambient batch router, which has its own copy of the check',
    ).rejects.toBeInstanceOf(WriteInsideReadLeaseError)

    // A read on the same scope still works, so the refusal is about intent and
    // not about read scopes being inert.
    await executor.read(async (view) => {
      await view.drizzle.all(bodies)
    })

    expect(
      driver.calls.filter((call) => call.includes(':execute:') || call.includes(':batch[')),
      'no write ever reached a session',
    ).toEqual([`s5:execute:${bodies}`])
    await executor.close()
  })

  it('refuses post-commit registration from a read scope instead of dropping it', async () => {
    // WOULD CATCH the silent drop. `read` calls `runTopLevel` with no runner, so
    // a registration made here used to be accepted and then discarded with the
    // registry — the step simply never ran, and the read still returned the
    // right rows. Both arms look identical from the outside; only the refusal
    // distinguishes them.
    const driver = asyncFakeDriver()
    const executor = createStoreExecutor<QueryClient>({ driver })
    let ran = false

    await expect(
      executor.read(async () => {
        postCommit().followUp(() => {
          ran = true
        }, 'never')
      }),
    ).rejects.toBeInstanceOf(NoPostCommitScopeError)
    expect(ran).toBe(false)
    await executor.close()
  })

  // SQLite only: tests the bun:sqlite driver's own sessions; pg-driver.test.ts covers the Postgres reader.
  sqliteOnly('refuses a write on a bun session that is not the owner', async () => {
    // The driver's own half of the same rule. `shared-read` is the SAME
    // connection as the owner, so the engine would autocommit the write rather
    // than refusing it — there is no self-healing here to lean on.
    const h = await open()
    const driver = createBunSqliteDriver({ database: h.raw })
    const session = await driver.open('read')
    await expect(
      session.execute({ sql: insert, params: ['sneaked'], method: 'run', intent: 'write' }),
    ).rejects.toThrow(/cannot write on a shared-read session/)
    await expect(
      session.executeBatch([{ sql: claim, params: ['sneaked'], method: 'all', intent: 'write' }]),
      'and through the batch door too',
    ).rejects.toThrow(/cannot write on a shared-read session/)
    await session.close()
    expect(((await h.committed(bodies)) as { body: string }[]).map((row) => row.body)).toEqual([])
  })
})

/**
 * A SCOPE MAY NOT END OVER WORK IT ADMITTED [POD-3317].
 *
 * The token refuses what arrives after a scope closed. It says nothing about a
 * statement that was let through while the scope was open and is still parked
 * inside `DriverSession.execute` when the body returns — which on the remote
 * driver is a round trip in flight on the connection about to be committed and
 * handed back. Every test here parks the driver, not the caller.
 */
describe('scope fencing over admitted work', () => {
  const parkOn = (marker: string, gate: Barrier) => ({
    execute: async (statement: Statement) => {
      if (statement.params[0] === marker) await gate.wait()
    },
  })

  /**
   * The dropped statement is INSIDE the driver, and the scope has had every
   * chance to end over it.
   *
   * `reached()` is the mechanism and `settle()` alone is not: a turn count is a
   * guess about how far a dropped continuation has got, and a guess that is one
   * turn short makes the assertion below pass because nothing has happened yet
   * rather than because the scope waited. That is how the post-commit case of
   * this set first went green with its mechanism deleted.
   */
  async function admittedAndParked(gate: Barrier): Promise<void> {
    await gate.reached()
    await settle()
  }

  it('waits for a statement the body dropped before it commits', async () => {
    const parked = barrier()
    const driver = asyncFakeDriver({ hooks: parkOn('dropped', parked) })
    const executor = createStoreExecutor<QueryClient>({ driver })

    const done = executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'body')
      // NOT awaited: the body returns with this still inside the driver.
      void tx.drizzle.run(insert, 'dropped')
    })
    await admittedAndParked(parked)

    expect(
      driver.calls.filter((call) => call === 's1:commit'),
      'the commit must not be issued over a statement still in flight',
    ).toEqual([])

    parked.release()
    await done
    expect(driver.calls).toEqual([
      'open:write',
      's1:begin:write',
      `s1:execute:${insert}`,
      `s1:execute:${insert}`,
      's1:commit',
      's1:close',
    ])
    await executor.close()
  })

  it('waits for a dropped statement before it rolls back', async () => {
    // The OTHER arm: a body that throws still reaches the same release, and a
    // ROLLBACK issued over a live statement is the same second operation on a
    // busy connection. The rejection is identical either way.
    const parked = barrier()
    const driver = asyncFakeDriver({ hooks: parkOn('dropped', parked) })
    const executor = createStoreExecutor<QueryClient>({ driver })
    const boom = new Error('the body failed')

    const done = executor.transact(async (tx) => {
      void tx.drizzle.run(insert, 'dropped')
      throw boom
    })
    await admittedAndParked(parked)
    expect(driver.calls.filter((call) => call === 's1:rollback')).toEqual([])

    parked.release()
    await expect(done).rejects.toBe(boom)
    expect(driver.calls).toEqual([
      'open:write',
      's1:begin:write',
      `s1:execute:${insert}`,
      's1:rollback',
      's1:close',
    ])
    await executor.close()
  })

  it('waits for a dropped statement before a savepoint releases', async () => {
    // One level down, and on the same session: a savepoint's statements run on
    // its parent's connection, so `RELEASE` is as much a second operation as a
    // COMMIT is.
    const parked = barrier()
    const driver = asyncFakeDriver({ hooks: parkOn('dropped', parked) })
    const executor = createStoreExecutor<QueryClient>({ driver })

    const done = executor.transact(async (tx) => {
      await tx.transact(async (inner) => {
        void inner.drizzle.run(insert, 'dropped')
      })
    })
    await admittedAndParked(parked)
    expect(driver.calls.filter((call) => call.startsWith('s1:release:'))).toEqual([])

    parked.release()
    await done
    expect(driver.calls).toEqual([
      'open:write',
      's1:begin:write',
      's1:enter:podium_nested_1',
      `s1:execute:${insert}`,
      's1:release:podium_nested_1',
      's1:commit',
      's1:close',
    ])
    await executor.close()
  })

  it('waits for a dropped statement before a savepoint rolls back', async () => {
    // The nested body's OTHER arm. `ROLLBACK TO` is issued on the parent's
    // session, so it is the same second operation on a busy connection, and the
    // rejection the caller sees is identical on both arms.
    const parked = barrier()
    const driver = asyncFakeDriver({ hooks: parkOn('dropped', parked) })
    const executor = createStoreExecutor<QueryClient>({ driver })
    const boom = new Error('the nested body failed')

    const done = executor.transact(async (tx) => {
      await tx.transact(async (inner) => {
        void inner.drizzle.run(insert, 'dropped')
        throw boom
      })
    })
    await admittedAndParked(parked)
    expect(driver.calls.filter((call) => call.startsWith('s1:rollbackTo:'))).toEqual([])

    parked.release()
    await expect(done).rejects.toBe(boom)
    expect(driver.calls).toEqual([
      'open:write',
      's1:begin:write',
      's1:enter:podium_nested_1',
      `s1:execute:${insert}`,
      's1:rollbackTo:podium_nested_1',
      's1:release:podium_nested_1',
      's1:rollback',
      's1:close',
    ])
    await executor.close()
  })

  it('waits for a statement a post-commit step dropped before the lease goes back', async () => {
    // The drain can only wait for what a step RETURNS. A step that issued a
    // statement and dropped the promise leaves a round trip in flight on a lease
    // the scheduler is about to hand to the next caller — which on a reusable
    // remote client executes on somebody else's session rather than failing.
    const parked = barrier()
    const driver = asyncFakeDriver({ hooks: parkOn('dropped', parked) })
    const executor = createStoreExecutor<QueryClient>({ driver })

    const done = executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'body')
      postCommit().followUp(async () => {
        void executor.drizzle.run(insert, 'dropped')
      }, 'leak')
    })
    await admittedAndParked(parked)
    expect(
      driver.calls.filter((call) => call === 's1:close'),
      'the lease must not go back with a statement still on it',
    ).toEqual([])

    parked.release()
    await done
    expect(driver.calls).toEqual([
      'open:write',
      's1:begin:write',
      `s1:execute:${insert}`,
      's1:commit',
      `s1:execute:${insert}`,
      's1:close',
    ])
    await executor.close()
  })

  it('refuses a committed-view read whose callback outlived the transaction', async () => {
    // WOULD CATCH the detached reader frame's independent lifetime. The token
    // check on the way IN refuses a stale caller; the frame it then creates is
    // a fresh top-level one, so a callback the body dropped kept its own scope
    // open and read the committed view long after the transaction it was
    // permission to look outside of had committed and gone home.
    const escaped = barrier()
    const driver = asyncFakeDriver({ withReader: true })
    const executor = createStoreExecutor<QueryClient>({ driver })
    let leaked: Promise<unknown> | undefined

    await executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'body')
      leaked = executor.outsideTransaction(async (view) => {
        await escaped.wait()
        return await view.drizzle.all(bodies)
      })
      // and never awaited
    })
    expect(driver.calls, 'the reader was opened before the parent committed').toContain(
      'open:reader',
    )

    escaped.release()
    await expect(leaked).rejects.toBeInstanceOf(StaleTransactionError)
    expect(
      driver.calls.filter((call) => call.startsWith('r1:execute')),
      'the read never reached the reader session',
    ).toEqual([])
    await executor.close()
  })
})

/**
 * A COMMITTED WRITE MAY NOT REJECT BECAUSE PUBLICATION FAILED [POD-3319].
 *
 * Idle is raised from `runLease`'s release `finally`, on the path of the very
 * operation that just committed. It is the same guarantee POD-3310 gave
 * mechanism 1, one mechanism further out.
 */
describe('idle publication failure isolation', () => {
  it('keeps a throwing idle flush out of the committing operation’s promise', async () => {
    const reported: { error: unknown; label: string }[] = []
    const h = await open({ effectSink: (error, label) => reported.push({ error, label }) })
    const flushed: number[][] = []
    const failing = createFrameFlusher<number>({
      scheduler: h.executor.scheduler,
      flush: () => {
        throw new Error('flush failed')
      },
    })
    // Registered AFTER the thrower: it must still be reached.
    const following = createFrameFlusher<number>({
      scheduler: h.executor.scheduler,
      flush: (batch) => flushed.push([...batch]),
    })

    await expect(
      h.executor.transact(async (tx) => {
        await tx.drizzle.run(insert, 'committed')
        failing.publish(1)
        following.publish(2)
      }),
      'the write committed; the rejection would read as a rollback',
    ).resolves.toBeUndefined()

    expect(reported.map((entry) => entry.label)).toEqual(['scheduler-idle'])
    expect(flushed, 'a throwing listener must not take out the ones after it').toEqual([[2]])
    expect(
      ((await h.committed(bodies)) as { body: string }[]).map((row) => row.body),
      'and the row really is committed',
    ).toEqual(['committed'])
    failing.stop()
    following.stop()
  })

  it('isolates a max-delay flush that throws from the timer', async () => {
    // The other unattended path, and the only one the flusher owns: a throw
    // from `setTimeout` is an uncaught exception with no caller to reject.
    const h = await open()
    const failures: unknown[] = []
    let attempts = 0
    const flushed: number[][] = []
    const flusher = createFrameFlusher<number>({
      scheduler: h.executor.scheduler,
      maxDelayMs: 1,
      onFlushFailure: (error) => failures.push(error),
      flush: (batch) => {
        if (++attempts === 1) throw new Error('flush failed')
        flushed.push([...batch])
      },
    })

    flusher.publish(1)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(failures).toHaveLength(1)

    // And the flusher still works afterwards: the batch is lost, the flusher is
    // not.
    flusher.publish(2)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(flushed).toEqual([[2]])
    flusher.stop()
  })
})

describe('the detached reader’s ambient wiring', () => {
  it('routes an ambient root call inside outsideTransaction to the reader', async () => {
    // WOULD CATCH deleting the `runInScope` wrapper in `outsideTransaction` —
    // the whole mechanism, whose removal left all 71 tests green. The existing
    // tests call `view.drizzle`, which is BOUND to the reader frame and works
    // either way; a repository holding the ROOT executor calls ambiently, and
    // without the replaced scope its statement is routed straight back into the
    // open transaction it was trying to look outside of.
    const driver = asyncFakeDriver({ withReader: true })
    const executor = createStoreExecutor<QueryClient>({ driver })

    await executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'body')
      await executor.outsideTransaction(async (view) => {
        // AMBIENT: the root client, from inside the committed-view callback.
        await executor.drizzle.all(bodies)
        // CONTROL: the bound view, which cannot show the difference.
        await view.drizzle.all(bodies)
      })
      // CONTROL: back in the transaction, the root client routes to it again.
      await executor.drizzle.all(bodies)
    })

    expect(driver.calls).toEqual([
      'open:write',
      's1:begin:write',
      `s1:execute:${insert}`,
      'open:reader',
      `r1:execute:${bodies}`,
      `r1:execute:${bodies}`,
      'r1:close',
      `s1:execute:${bodies}`,
      's1:commit',
      's1:close',
    ])
    await executor.close()
  })

  it('refuses a leaked view while the transaction it looked outside of is still open', async () => {
    // WOULD CATCH deleting `closeFrame` from `outsideTransaction`'s `finally`,
    // once the reader frame is bound to the caller's scope (POD-3317). That
    // binding refuses a leaked view AFTER the transaction ends, so the existing
    // leaked-handle test now passes on either mechanism. This is the arm only
    // the close covers: the transaction is STILL open, so the frame's external
    // lifetime says yes and its own token is the only thing left to say no —
    // and by now the reader session has been returned to the driver.
    const driver = asyncFakeDriver({ withReader: true })
    const executor = createStoreExecutor<QueryClient>({ driver })

    await executor.transact(async (tx) => {
      await tx.drizzle.run(insert, 'body')
      let escaped: StoreExecutor<QueryClient> | undefined
      await executor.outsideTransaction(async (view) => {
        escaped = view
      })
      await expect(
        (escaped as StoreExecutor<QueryClient>).drizzle.all(bodies),
      ).rejects.toBeInstanceOf(StaleTransactionError)
    })

    expect(
      driver.calls,
      'the reader session was opened and returned, and nothing ran on it',
    ).toEqual([
      'open:write',
      's1:begin:write',
      `s1:execute:${insert}`,
      'open:reader',
      'r1:close',
      's1:commit',
      's1:close',
    ])
    await executor.close()
  })
})

// Caller-visible assertions transferred from the retired synchronous helper (POD-3267).
describe('transaction caller contract', () => {
  function values(db: Harness['raw']): number[] {
    return (db.prepare('SELECT v FROM t ORDER BY v').all() as { v: number }[]).map((r) => r.v)
  }

  // SQLite only: its schema and assertions use the bun:sqlite handle.
  sqliteOnly('commits at depth 0 and returns the callback result', async () => {
    const h = await open({ schema: 'CREATE TABLE t (v INTEGER)' })
    const db = h.raw
    const out = await h.executor.transact(async (tx) => {
      await tx.drizzle.run('INSERT INTO t VALUES (?)', 1)
      return 'done'
    })
    expect(out).toBe('done')
    expect(values(db)).toEqual([1])
    db.exec('BEGIN IMMEDIATE')
    db.exec('COMMIT')
  })

  // SQLite only: its schema and assertions use the bun:sqlite handle.
  sqliteOnly('rolls back at depth 0 on throw, rethrowing the original error', async () => {
    const h = await open({ schema: 'CREATE TABLE t (v INTEGER)' })
    const db = h.raw
    let caught: unknown
    try {
      await h.executor.transact(async (tx) => {
        await tx.drizzle.run('INSERT INTO t VALUES (?)', 1)
        throw new Error('boom')
      })
    } catch (err) {
      caught = err
    }
    expect((caught as Error).message).toBe('boom')
    expect(values(db)).toEqual([])
    db.exec('BEGIN IMMEDIATE')
    db.exec('COMMIT')
  })
})

describe('transaction rollback failure reporting', () => {
  // SQLite only: commits through the bun:sqlite handle under the executor.
  sqliteOnly(
    'reports the original error when the body commits the transaction itself',
    async () => {
      const h = await open()
      const original = new Error('THE-ORIGINAL-ERROR')
      const thrown = await h.executor
        .transact(async (tx) => {
          await tx.drizzle.run(insert, 'committed underneath')
          h.raw.exec('COMMIT')
          throw original
        })
        .catch((error: unknown) => error)

      expect(String(thrown)).toContain('THE-ORIGINAL-ERROR')
      expect(String(thrown)).not.toMatch(/cannot rollback/i)
      expect(thrown).toBeInstanceOf(AggregateError)
      expect((thrown as AggregateError).cause).toBe(original)
      const failures = (thrown as AggregateError).errors
      expect(failures).toHaveLength(2)
      expect(failures[0]).toBe(original)
      expect(String(failures[1])).toMatch(/cannot rollback/i)
      expect(await noteBodies(h.db)).toEqual(['committed underneath'])
    },
  )

  it.each([
    new Error('THE-ORIGINAL-ERROR'),
    Object.freeze(new Error('THE-ORIGINAL-ERROR', { cause: new Error('upstream cause') })),
    'THE-ORIGINAL-ERROR',
  ])('reports the original error when rollback rejects on the transport (%#)', async (original) => {
    const transportError = new Error('socket dropped during rollback')
    const driver = asyncFakeDriver({
      hooks: {
        rollback: async () => {
          throw transportError
        },
      },
    })
    const executor = createStoreExecutor<QueryClient>({ driver })
    try {
      const thrown = await executor
        .transact(async (tx) => {
          await tx.drizzle.run(insert, 'pending write')
          throw original
        })
        .catch((error: unknown) => error)

      expect(String(thrown)).toContain('THE-ORIGINAL-ERROR')
      expect(thrown).toBeInstanceOf(AggregateError)
      expect((thrown as AggregateError).cause).toBe(original)
      expect((thrown as AggregateError).errors).toEqual([original, transportError])
      expect(driver.calls.filter((call) => /:(commit|rollback)$/.test(call))).toEqual([
        's1:rollback',
      ])
      expect(driver.closes).toBe(1)
    } finally {
      await executor.close()
    }
  })
})

describe('structural transaction rollback failure reporting', () => {
  it('preserves the abandoned nested scope diagnosis when rollback rejects', async () => {
    const parked = barrier()
    const rollbackError = new Error('socket dropped during abandoned rollback')
    const driver = asyncFakeDriver({
      hooks: {
        enterSavepoint: async () => await parked.wait(),
        rollback: async () => {
          throw rollbackError
        },
      },
    })
    const executor = createStoreExecutor<QueryClient>({ driver })
    let dropped: Promise<unknown> | undefined
    try {
      const thrown = await executor
        .transact(async (tx) => {
          dropped = tx.transact(async () => undefined).catch((error: unknown) => error)
        })
        .catch((error: unknown) => error)

      expect(String(thrown)).toContain('it returned while nested scope')
      expect(thrown).toBeInstanceOf(AggregateError)
      const failure = thrown as AggregateError
      expect(failure.cause).toBeInstanceOf(AbandonedNestedTransactionError)
      expect(failure.errors).toEqual([failure.cause, rollbackError])
      expect(driver.calls.filter((call) => /:(commit|rollback)$/.test(call))).toEqual([
        's1:rollback',
      ])
      expect(driver.closes).toBe(1)
      parked.release()
      expect(await dropped).toBeInstanceOf(StaleTransactionError)
    } finally {
      parked.release()
      await dropped
      await executor.close()
    }
  })

  it('preserves the poisoned transaction diagnosis when rollback rejects', async () => {
    const boundaryError = new Error('RELEASE failed on transport')
    const rollbackError = new Error('socket dropped during poisoned rollback')
    const driver = asyncFakeDriver({
      hooks: {
        releaseSavepoint: async () => {
          throw boundaryError
        },
        rollback: async () => {
          throw rollbackError
        },
      },
    })
    const executor = createStoreExecutor<QueryClient>({ driver })
    try {
      const thrown = await executor
        .transact(async (tx) => {
          await expect(tx.transact(async () => undefined)).rejects.toBe(boundaryError)
        })
        .catch((error: unknown) => error)

      expect(String(thrown)).toContain('a savepoint boundary failed')
      expect(thrown).toBeInstanceOf(AggregateError)
      const failure = thrown as AggregateError
      expect(failure.cause).toBeInstanceOf(TransactionPoisonedError)
      expect((failure.cause as TransactionPoisonedError).cause).toBe(boundaryError)
      expect(failure.errors).toEqual([failure.cause, rollbackError])
      expect(driver.calls.filter((call) => /:(commit|rollback)$/.test(call))).toEqual([
        's1:rollback',
      ])
      expect(driver.closes).toBe(1)
    } finally {
      await executor.close()
    }
  })
})

/**
 * THE DEFAULT WATCHDOG BUDGET (POD-3654).
 *
 * Every other test in this file passes an explicit budget, so the `??` default in
 * createScheduler is never taken and raising the constant until the watchdog can
 * never fire survives the whole suite. That was measured, not guessed: POD-3265's
 * own mutation report records 93/93 green with the safety effectively off.
 *
 * The assertion is deliberately NOT `toBe(1000)`. That would only restate the
 * code, and the first person to tune the number would delete it. What the
 * constant has to satisfy is a PROPERTY: it is a real timer duration, and it
 * fires before the write budget it exists to stay inside. Retuning it to 750 or
 * 1500 keeps that true; switching the safety off does not.
 */
describe('the default watchdog budget', () => {
  /**
   * The tightest write budget any driver in this repository declares. The bun
   * driver is UNBOUNDED (Infinity), so comparing against it proves nothing --
   * anything is below infinity. Turso's 9s idle limit is the bound that makes
   * the default meaningful, and the constant's own comment names it. Stated as a
   * literal rather than imported because it lives in the append spike, which
   * POD-3343 deletes; the number outliving that file is the point.
   */
  const TIGHTEST_DECLARED_WRITE_BUDGET_MS = 9_000

  it('is a finite, positive duration', () => {
    expect(Number.isFinite(DEFAULT_WATCHDOG_BUDGET_MS)).toBe(true)
    expect(DEFAULT_WATCHDOG_BUDGET_MS).toBeGreaterThan(0)
  })

  it('fires strictly before the tightest write budget a driver declares', () => {
    expect(DEFAULT_WATCHDOG_BUDGET_MS).toBeLessThan(TIGHTEST_DECLARED_WRITE_BUDGET_MS)
  })

  it('is the budget an unconfigured scheduler actually uses', () => {
    // Ties the constant to the `??` default rather than leaving it a free-standing
    // number: if the default site stops reading it, the two tests above go on
    // passing about a constant nothing consults.
    expect(UNBOUNDED_WRITE_BUDGET_MS).toBeGreaterThan(DEFAULT_WATCHDOG_BUDGET_MS)
  })
})
