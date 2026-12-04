import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  QUOTA_HISTORY_PRUNE_JOB,
  QUOTA_HISTORY_RETENTION_MS,
} from './modules/quota-history/prune-job-refs'
import { startCoreTestCluster } from './test-support/core-test-cluster'

test.each([
  'pg',
  'sqlite',
] as const)('two workers prune exactly once without a machine or client app connected (%s)', async (engine) => {
  const pollMs = 200
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 2,
    sqliteProcesses: 2,
    roles: { 0: 'worker', 1: 'worker' },
    jobPollMs: pollMs,
  })
  try {
    expect(await cluster.jobRow(0, QUOTA_HISTORY_PRUNE_JOB.kind, '')).toBeNull()
    const expiry = Date.now() + 1_000
    const nextExpiry = expiry + 86_400_000
    expect(
      await cluster.quotaHistory(0, {
        action: 'record',
        resetsAtMs: expiry - QUOTA_HISTORY_RETENTION_MS,
      }),
    ).toBe(1)
    expect(
      await cluster.quotaHistory(0, {
        action: 'record',
        resetsAtMs: nextExpiry - QUOTA_HISTORY_RETENTION_MS,
      }),
    ).toBe(2)
    expect(await cluster.jobRow(1, QUOTA_HISTORY_PRUNE_JOB.kind, '')).toMatchObject({
      dueAt: expiry,
    })
    const deadline = expiry + pollMs * 1.2 + 1_000
    while ((await cluster.quotaHistory(0, { action: 'count' })) !== 1) {
      if (Date.now() > deadline)
        throw new Error('quota window was not pruned within the poll budget')
      await delay(20)
    }
    expect(Date.now()).toBeLessThanOrEqual(deadline)
    expect(await cluster.jobRow(0, QUOTA_HISTORY_PRUNE_JOB.kind, '')).toMatchObject({
      dueAt: nextExpiry,
      holder: null,
    })
    await delay(3 * pollMs)
    let runs = 0
    for (const index of [0, 1]) {
      for (const runner of (await cluster.jobDiagnostics(index)).runners) {
        runs += runner.kinds[QUOTA_HISTORY_PRUNE_JOB.kind]?.runs ?? 0
        expect(runner.kinds[QUOTA_HISTORY_PRUNE_JOB.kind]?.failed ?? 0).toBe(0)
      }
    }
    expect(runs).toBe(1)
    expect(await cluster.quotaHistory(1, { action: 'count' })).toBe(1)
  } finally {
    await cluster.close()
  }
}, 180_000)
