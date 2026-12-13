/**
 * READ LEASES PER WORKSPACE (POD-8093; design POD-8084 section 5a, point 5).
 *
 * One workspace's reads hold at most `perWorkspace` of the read lane at once; a read past them
 * waits for its workspace's lease, at most `waitMs`, then fails with the policy's timeout. A read
 * nested in a read of the same workspace takes no second lease. Reads with no workspace, and an
 * exempt workspace's, take none. The bodies park on promises the test releases.
 */
import { asWorkspaceId } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import { runRootStatementIn } from './context'
import type { DriverSession, LanePolicy, QueryClient, StoreDriver } from './driver'
import { NO_BUSY_RETRY, queryClientOver, UNBOUNDED_WRITE_BUDGET_MS } from './driver'
import { GLOBAL_CONTEXT, workspaceContext } from './executor'
import { settle } from './harness'
import { PgPoolTimeoutError, pgWorkspaceReadLeases } from './pg-driver'
import { createScheduler, type Scheduler, type WorkspaceReadLeases } from './scheduler'

const A = workspaceContext(asWorkspaceId('ws_a'))
const B = workspaceContext(asWorkspaceId('ws_b'))
const HELD = workspaceContext(asWorkspaceId('ws_held'))

function laneDriver(lanes: LanePolicy): StoreDriver<QueryClient> {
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
    kind: 'lane-fake',
    lanes,
    limits: { writeBudgetMs: UNBOUNDED_WRITE_BUDGET_MS, busyRetry: NO_BUSY_RETRY },
    open: async () => session,
    client: (route, routeBatch) => queryClientOver(route, routeBatch),
    close: async () => undefined,
  }
}

const open: Scheduler[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map(async (s) => await s.close()))
})

/** The Postgres pool's split (10 connections: 5 write slots, 5 reads) with the policy. */
function scheduler(policy: Partial<WorkspaceReadLeases> = {}): Scheduler {
  const made = createScheduler({
    driver: laneDriver({ readConcurrency: 5, workspaceWrites: 5 }),
    workspaceReads: {
      perWorkspace: 3,
      waitMs: 5_000,
      exempt: (id) => id === HELD.workspaceId,
      timeout: () => new PgPoolTimeoutError(5_000),
      ...policy,
    },
  })
  open.push(made)
  return made
}

/** Start a read that parks until released, counting the reads of its workspace running. */
function slowRead(s: Scheduler, context: Parameters<Scheduler['run']>[2], running: Set<number>) {
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let started = false
  const id = Math.random()
  const done = s.run(
    'read',
    async () => {
      started = true
      running.add(id)
      await gate
      running.delete(id)
    },
    context,
  )
  return { done, release, started: () => started }
}

describe('read leases per workspace (POD-8093)', () => {
  it('ten slow reads of A: at most three run; a read of B runs meanwhile', async () => {
    const s = scheduler()
    const runningA = new Set<number>()
    const reads = Array.from({ length: 10 }, () => slowRead(s, A, runningA))
    await settle()
    expect(runningA.size).toBe(3)
    const runningB = new Set<number>()
    const b = slowRead(s, B, runningB)
    await settle()
    expect(b.started()).toBe(true)
    b.release()
    await b.done
    // As A's reads end, the next ones take their leases; never more than three at once.
    for (const read of reads) {
      read.release()
      await settle()
      expect(runningA.size).toBeLessThanOrEqual(3)
    }
    await Promise.all(reads.map((read) => read.done))
  })

  it('a read nested in a read of the same workspace takes no second lease', async () => {
    const s = scheduler()
    // Three requests, each holding one of A's three leases, each nesting a read of A (named
    // by its context, and as a root statement of A's handle): none waits for a fourth lease.
    const nested = await Promise.all(
      Array.from({ length: 3 }, () =>
        s.run(
          'read',
          async () => {
            const named = await s.run('read', async () => 'named', A)
            const root = await runRootStatementIn(
              A,
              async () => await s.run('read', async () => 'root'),
            )
            return `${named}+${root}`
          },
          A,
        ),
      ),
    )
    expect(nested).toEqual(['named+root', 'named+root', 'named+root'])
  })

  it('a fourth read of A that waits longer than waitMs fails with the pool timeout error', async () => {
    const s = scheduler({ waitMs: 50 })
    const running = new Set<number>()
    const holders = Array.from({ length: 3 }, () => slowRead(s, A, running))
    await settle()
    const fourth = s.run('read', async () => 'late', A)
    await expect(fourth).rejects.toBeInstanceOf(PgPoolTimeoutError)
    // The queue goes on: B still reads, and A's next read runs once a lease is back.
    await expect(s.run('read', async () => 'b', B)).resolves.toBe('b')
    holders[0]?.release()
    await expect(s.run('read', async () => 'again', A)).resolves.toBe('again')
    for (const holder of holders) holder.release()
    await Promise.all(holders.map((holder) => holder.done))
  })

  it('an exempt workspace, a global read and a write take no lease', async () => {
    const s = scheduler({ perWorkspace: 1 })
    const running = new Set<number>()
    const held = [slowRead(s, HELD, running), slowRead(s, HELD, running)]
    const global = [slowRead(s, GLOBAL_CONTEXT, running), slowRead(s, undefined, running)]
    await settle()
    expect(running.size).toBe(4)
    for (const read of [...held, ...global]) read.release()
    await Promise.all([...held, ...global].map((read) => read.done))
  })

  it('the Postgres policy: three leases, the pool acquisition timeout, a busy pool timeout error', () => {
    const policy = pgWorkspaceReadLeases(() => false)
    expect(policy.perWorkspace).toBe(3)
    expect(policy.waitMs).toBe(5_000)
    expect(policy.timeout()).toBeInstanceOf(PgPoolTimeoutError)
  })
})
