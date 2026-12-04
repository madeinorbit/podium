import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import { startCoreTestCluster } from './test-support/core-test-cluster'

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
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: 3,
      sqliteProcesses: 3,
      roles: { 0: 'api', 1: 'worker', 2: 'worker' },
      jobPollMs: 200,
    })
    try {
      const snapshots = () => Promise.all([0, 1, 2].map((n) => cluster.jobDiagnostics(n)))
      const count = (snap: Awaited<ReturnType<typeof snapshots>>, kind: string) =>
        snap.reduce(
          (sum, p) => sum + p.runners.reduce((n, r) => n + (r.kinds[kind]?.runs ?? 0), 0),
          0,
        )
      const before = await snapshots()
      for (const kind of kinds)
        await cluster.scheduleTestJob(0, {
          kind,
          key: 'absent-timer-work',
          noPayload: true,
          install: kind === 'identity.code-expiry',
        })
      const deadline = Date.now() + 30_000
      while (true) {
        const current = await snapshots()
        if (kinds.every((kind) => count(current, kind) > count(before, kind))) break
        if (Date.now() > deadline) throw new Error('converted timers did not run')
        await delay(20)
      }
      await delay(300)
      const after = await snapshots()
      for (const kind of kinds) {
        expect(count(after, kind) - count(before, kind)).toBe(1)
        for (const process of after)
          for (const runner of process.runners)
            expect(runner.kinds[kind]?.failed ?? 0, runner.kinds[kind]?.lastError).toBe(0)
      }
    } finally {
      await cluster.close()
    }
  }, 180_000)
