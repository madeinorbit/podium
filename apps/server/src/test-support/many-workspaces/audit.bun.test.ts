import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectPgTest } from '../pg-test-database'
import { DatabaseAudit, liveIntervals, overlaps } from './audit'
import { Cluster, type HarnessDatabase, startDatabase } from './cluster'

let database: HarnessDatabase
let audit: DatabaseAudit
let cluster: Cluster
let root: string
let rootFile: string
let serial = 0

beforeAll(async () => {
  database = await startDatabase()
  audit = await DatabaseAudit.install(database.url)
  root = mkdtempSync(join(tmpdir(), 'harness-audit-'))
  cluster = new Cluster({ root, operatorToken: '' }, undefined)
  rootFile = join(root, 'child.ts')
  writeFileSync(
    rootFile,
    `setInterval(() => {}, 1000)
process.send?.({ type: 'ready', port: 0, startMs: 0 })
`,
  )
}, 120_000)

afterEach(async () => {
  if (cluster) await Promise.all(cluster.processes.map((child) => child.stop(100)))
})

afterAll(async () => {
  await audit?.close()
  await database?.drop()
  if (root) rmSync(root, { recursive: true, force: true })
})

async function workspace() {
  const id = `ws_audit_${++serial}`
  await audit.query(
    `INSERT INTO sync_feed (workspace_id, feed_id, epoch, minted_at, head_seq, floor_seq)
     VALUES ($1, $1, 'test', 0, 0, 0)`,
    [id],
  )
  return {
    id,
    take: (holder: string) =>
      audit.query(
        `UPDATE sync_feed SET live_holder = $2, live_address = 'test', live_epoch = live_epoch + 1
         WHERE workspace_id = $1`,
        [id, holder],
      ),
    rows: async () => (await audit.rows()).filter((row) => row.workspaceId === id),
  }
}

test('only a confirmed child exit ends the interval; the production mark remains for takeover', async () => {
  const ws = await workspace()
  const child = await cluster.start('self-hosted', { rootFile })
  await ws.take('old')
  const observing = audit.observeExit('old', child)
  expect(child.running()).toBe(true)
  expect((await ws.rows()).map((row) => row.what)).toEqual(['mark-written'])

  child.signal('SIGKILL')
  await observing
  expect(await child.exited).toEqual({ code: null, signal: 'SIGKILL' })
  expect(child.running()).toBe(false)
  expect(
    await audit.query('SELECT live_holder FROM sync_feed WHERE workspace_id = $1', [ws.id]),
  ).toEqual([{ live_holder: 'old' }])
  await ws.take('new')
  const rows = await ws.rows()
  expect(rows.map((row) => row.what)).toEqual(['mark-written', 'process-exited', 'mark-replaced'])
  expect(liveIntervals(rows).get(ws.id)?.[0]?.ended).toBe('exited')
  expect(overlaps(rows, new Set([ws.id]))).toEqual([])
}, 30_000)

test('a real replacement while the child is alive still fails after its later confirmed exit', async () => {
  const ws = await workspace()
  const child = await cluster.start('self-hosted', { rootFile })
  await ws.take('old')
  expect(child.running()).toBe(true)
  await ws.take('new')
  child.signal('SIGKILL')
  await audit.observeExit('old', child)
  const rows = await ws.rows()
  expect(rows.map((row) => row.what)).toEqual(['mark-written', 'mark-replaced'])
  expect(overlaps(rows, new Set([ws.id]))).toEqual([
    `${ws.id}: old's mark was replaced by another holder's while open`,
  ])
}, 30_000)

test('drop retains the measured database only when asked', async () => {
  const kept = await startDatabase()
  await kept.drop({ retain: true })
  const client = connectPgTest(kept.url)
  try {
    expect(await client.unsafe('SELECT 1 AS ok')).toHaveLength(1)
  } finally {
    await client.close({ timeout: 5 })
  }
  await kept.drop()
  const gone = connectPgTest(kept.url)
  await expect(gone.unsafe('SELECT 1')).rejects.toThrow()
  await gone.close({ timeout: 1 }).catch(() => undefined)
})
