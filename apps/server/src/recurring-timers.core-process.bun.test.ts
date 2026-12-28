import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import { S3Fake } from '@podium/blob-store/s3-fake'
import { AUDITED_ROOTS } from './modules/files/orphan-audit'
import { startCoreTestCluster } from './test-support/core-test-cluster'

/**
 * Runs one cycle of each timer takes. The orphan audit pages (a6ad1f7212): over empty storage
 * it runs once per audited root, the transcript lake included, so its one cycle is that many
 * runs. A second process running the cycle too would double it.
 */
const runsPerCycle = (kind: string) => (kind === 'files.orphan-audit' ? AUDITED_ROOTS.length : 1)
const kinds = [
  'credentials.expiry',
  'files.pending-upload-expiry',
  'files.artifact-upload-expiry',
  'files.orphan-audit',
  'identity.invitation-expiry',
  'identity.code-expiry',
]
for (const engine of ['sqlite', 'pg'] as const)
  test(`converted timers run once across two worker processes on ${engine}`, async () => {
    const bucket = engine === 'pg' ? new S3Fake() : undefined
    const sharedStorage: Record<string, string> = bucket
      ? {
          PODIUM_FILE_STORAGE_BACKEND: 's3',
          PODIUM_FILE_STORAGE_ENDPOINT: bucket.start(),
          PODIUM_FILE_STORAGE_BUCKET: bucket.bucket,
          PODIUM_FILE_STORAGE_REGION: 'test-region',
          PODIUM_FILE_STORAGE_ACCESS_KEY_ID: 'test-key',
          PODIUM_FILE_STORAGE_SECRET_ACCESS_KEY: 'test-secret',
        }
      : {}
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: 3,
      sqliteProcesses: 3,
      roles: { 0: 'api', 1: 'worker', 2: 'worker' },
      jobPollMs: 200,
      env: { 0: sharedStorage, 1: sharedStorage, 2: sharedStorage },
    }).catch(async (error) => {
      await bucket?.stop()
      throw error
    })
    try {
      const snapshots = () => Promise.all([0, 1, 2].map((n) => cluster.jobDiagnostics(n)))
      const count = (snap: Awaited<ReturnType<typeof snapshots>>, kind: string) =>
        snap.reduce(
          (sum, p) => sum + p.runners.reduce((n, r) => n + (r.kinds[kind]?.runs ?? 0), 0),
          0,
        )
      const before = await snapshots()
      for (const kind of kinds) await cluster.recurringTimer(0, { action: 'seed', kind })
      const deadline = Date.now() + 30_000
      while (true) {
        const current = await snapshots()
        if (kinds.every((kind) => count(current, kind) - count(before, kind) >= runsPerCycle(kind)))
          break
        if (Date.now() > deadline) throw new Error('converted timers did not run')
        await delay(20)
      }
      await delay(300)
      const after = await snapshots()
      for (const kind of kinds)
        expect(await cluster.recurringTimer(0, { action: 'state', kind }), kind).toBe(true)
      for (const kind of kinds) {
        expect(count(after, kind) - count(before, kind), kind).toBe(runsPerCycle(kind))
        for (const process of after)
          for (const runner of process.runners)
            expect(runner.kinds[kind]?.failed ?? 0, runner.kinds[kind]?.lastError).toBe(0)
      }
    } finally {
      await cluster.close()
      await bucket?.stop()
    }
  }, 180_000)

test('self-hosted SQLite cleanup runs wholly in its supervised background worker child', async () => {
  const cluster = await startCoreTestCluster('sqlite', {
    sqliteProcesses: 1,
    backgroundWorker: { 0: 'child' },
    jobPollMs: 200,
  })
  try {
    for (const kind of kinds) await cluster.recurringTimer(0, { action: 'seed', kind })
    const deadline = Date.now() + 30_000
    for (;;) {
      if (
        (
          await Promise.all(
            kinds.map((kind) => cluster.recurringTimer(0, { action: 'state', kind })),
          )
        ).every(Boolean)
      )
        break
      if (Date.now() > deadline)
        throw new Error('the background worker child did not finish cleanup')
      await delay(25)
    }
    expect((await cluster.jobDiagnostics(0)).backgroundWorker?.state).toBe('running')
  } finally {
    await cluster.close()
  }
}, 180_000)
