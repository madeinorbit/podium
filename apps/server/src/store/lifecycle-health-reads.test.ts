import { asWorkspaceId } from '@podium/model'
import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import { registerOperatorRoutes } from '../operator-routes'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import { testStoreEngine } from '../test-support/pg-test-database'
import { statementsOf } from '../test-support/query-plan-audit'
import { countStatements } from '../test-support/statement-count'
import { LIFECYCLE_DIAGNOSTIC_LIMIT, lifecycleHealthQueries } from './lifecycle-health-reads'
import { WorkspaceLifecycleStatements } from './workspace-lifecycle'

const DAY = 86_400_000
let store: SessionStore
afterEach(async () => await store?.close())
async function open() {
  store = await openTestStore(':memory:')
  return store.database
}

async function job(kind: string, key: string, dueAt: number, parked = false) {
  const jobs = store.database.jobs
  const workspace = asWorkspaceId(`ws_lifecycle_${key}`)
  await jobs.schedule({ workspace, lane: 'worker', kind, key, dueAt, payloadJson: null })
  if (parked) {
    const hold = await jobs.claim({
      workspace,
      lane: 'worker',
      kind,
      key,
      holder: 'test',
      holdMs: 10000,
    })
    if (!hold) throw new Error('test job was not claimed')
    await jobs.finish(
      { ...hold, holder: 'test' },
      { kind: 'park', lastError: 'file removal failed' },
    )
  }
  return workspace
}

describe('on-request lifecycle figures', () => {
  it('counts suspensions by kind and level, including two kinds on the same workspace', async () => {
    const database = await open()
    const id = store.workspaceId
    await database.workspaceLifecycle.provision(id)
    await database.workspaceLifecycle.suspend(id, {
      kind: 'billing',
      level: 'read_only',
      reason: 'invoice details',
      by: 'platform',
    })
    await database.workspaceLifecycle.suspend(id, {
      kind: 'abuse',
      level: 'suspended',
      reason: 'report details',
      by: 'operator',
    })
    const figures = await database.lifecycleHealthFigures(14 * DAY)
    expect(figures.suspensions).toHaveLength(2)
    expect(figures.suspensions).toEqual(
      expect.arrayContaining([
        { kind: 'abuse', level: 'suspended', count: 1 },
        { kind: 'billing', level: 'read_only', count: 1 },
      ]),
    )
    expect(JSON.stringify(figures)).not.toMatch(/invoice details|report details/)
    await database.workspaceLifecycle.lift(id, 'billing', 'platform')
    expect((await database.lifecycleHealthFigures(14 * DAY)).suspensions).toEqual([
      { kind: 'abuse', level: 'suspended', count: 1 },
    ])
  })

  it('counts parked and overdue purge kinds, excluding future jobs and unrelated kinds', async () => {
    const database = await open()
    await job('workspace.purge', 'parked', Date.now() - 60000, true)
    await job('workspace.purge-blobs', 'overdue', Date.now() - 60000)
    await job('workspace.purge', 'future', Date.now() + DAY)
    await job('test.unrelated', 'other', Date.now() - 60000, true)
    expect((await database.lifecycleHealthFigures(14 * DAY)).purgeJobs).toEqual([
      { status: 'parked', kind: 'workspace.purge', count: 1 },
      { status: 'overdue', kind: 'workspace.purge-blobs', count: 1 },
    ])
  })

  it('counts only deleted workspaces past the configured file delay with files remaining', async () => {
    const database = await open()
    const rows = new WorkspaceLifecycleStatements(database.queries.db)
    for (const [name, days, removed] of [
      ['old', 15, false],
      ['recent', 2, false],
      ['finished', 20, true],
    ] as const) {
      const id = asWorkspaceId(`ws_files_${name}`)
      await rows.insertState(id, Date.now() - 30 * DAY)
      await rows.markDeleted(id, Date.now() - days * DAY)
      if (removed) await rows.markBlobsRemoved(id, Date.now())
    }
    expect((await database.lifecycleHealthFigures(14 * DAY)).overdueBlobRemovals).toBe(1)
    expect((await database.lifecycleHealthFigures(DAY)).overdueBlobRemovals).toBe(2)
    await rows.markBlobsRemoved(asWorkspaceId('ws_files_old'), Date.now())
    expect((await database.lifecycleHealthFigures(14 * DAY)).overdueBlobRemovals).toBe(0)
  })

  it('returns the parked job workspace id and last error only to the operator', async () => {
    const database = await open()
    const workspaceId = await job('workspace.purge-blobs', 'operator', Date.now() - DAY, true)
    const app = new Hono()
    registerOperatorRoutes(app, {
      token: 'test-operator',
      holderId: 'test-holder',
      lifecycle: database.workspaceLifecycle,
      hosts: { data: { figures: () => [], drain: async () => {} } },
      lifecycleHealth: {
        figures: () => database.lifecycleHealthFigures(14 * DAY),
        diagnostics: () => database.lifecycleHealthDiagnostics(),
      },
    })
    expect((await app.request('/operator/lifecycle')).status).toBe(401)
    const answer = await app.request('/operator/lifecycle', {
      headers: { authorization: 'Bearer test-operator' },
    })
    expect(answer.status).toBe(200)
    expect(answer.headers.get('cache-control')).toBe('no-store')
    expect(await answer.json()).toMatchObject({
      jobsTruncated: false,
      jobs: [
        {
          workspaceId,
          kind: 'workspace.purge-blobs',
          status: 'parked',
          lastError: 'file removal failed',
        },
      ],
    })
  })

  it('keeps exact counts beyond the bounded diagnostic sample in three statements', async () => {
    const database = await open()
    for (const size of [5, 200]) {
      await database.queries.rootDb.run(sql`DELETE FROM jobs`)
      const values = Array.from(
        { length: size },
        (_, i) => sql`(${`ws_count_${i}`}, 'workspace.purge', '', 'worker', 1, 1, 1)`,
      )
      await database.queries.rootDb.run(
        sql`INSERT INTO jobs (workspace_id, kind, job_key, lane, parked_at, created_at, updated_at) VALUES ${sql.join(values, sql`, `)}`,
      )
      const counted = await countStatements(store, () => database.lifecycleHealthFigures(14 * DAY))
      expect(counted.statements).toBe(3)
      expect(counted.result.purgeJobs).toEqual([
        { status: 'parked', kind: 'workspace.purge', count: size },
      ])
      const details = await countStatements(store, () => database.lifecycleHealthDiagnostics())
      expect(details.statements).toBe(1)
      expect(details.result).toHaveLength(Math.min(size, LIFECYCLE_DIAGNOSTIC_LIMIT))
    }
  })

  it('serves every production figure and diagnostic statement through its indexes', async () => {
    const database = await open()
    const db = database.queries.rootDb
    const pg = testStoreEngine() === 'pg'
    // On an empty fixture Postgres prefers a sequential scan. Check index eligibility on its
    // generic plan; the repository-wide audit also checks populated planner statistics.
    await database.queries.createOrJoinTransaction(async () => {
      if (pg) await db.run(sql`SET LOCAL enable_seqscan = off`)
      const expected = {
        suspensions: ['idx_workspace_suspensions_figures'],
        purgeJobs: ['idx_jobs_parked', 'idx_jobs_lifecycle_due'],
        overdueFiles: ['idx_workspace_state_blobs_due'],
        purgeJobDetails: ['idx_jobs_parked', 'idx_jobs_lifecycle_due'],
      }
      for (const [name, query] of Object.entries(lifecycleHealthQueries)) {
        const [statement] = statementsOf(query(database.queries.db))
        if (!statement) throw new Error(`No statement for ${name}`)
        const text = pg ? statement.sql : statement.sql.replaceAll('?', '0')
        const plan = await db.all(
          sql.raw(`${pg ? 'EXPLAIN (GENERIC_PLAN, FORMAT JSON)' : 'EXPLAIN QUERY PLAN'} ${text}`),
        )
        const printed = JSON.stringify(plan)
        for (const index of expected[name as keyof typeof expected])
          expect(printed).toContain(index)
        expect(printed).not.toMatch(
          /Seq Scan|SCAN (?:TABLE )?(?:jobs|workspace_state|workspace_suspensions)(?! USING)/,
        )
        expect(printed).not.toContain('USE TEMP B-TREE')
      }
    })
  })
})
