import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import { HOUSEKEEPING_NAMES, housekeepingJob } from './modules/housekeeping/schedule'
import { startCoreTestCluster } from './test-support/core-test-cluster'

async function until(check: () => Promise<boolean>, ms = 30_000) {
  const end = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > end) throw new Error('housekeeping did not settle')
    await delay(20)
  }
}

test('every housekeeping kind is claimed once across two competing processes on its lane', async () => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 4,
    roles: { 0: 'api,machine', 1: 'worker', 2: 'worker', 3: 'machine' },
    jobPollMs: 200,
  })
  try {
    await delay(2_000)
    const before = await Promise.all([0, 1, 2, 3].map((i) => cluster.jobDiagnostics(i)))
    const runs = (snap: typeof before, kind: string) =>
      snap.reduce((n, d) => n + d.runners.reduce((m, r) => m + (r.kinds[kind]?.runs ?? 0), 0), 0)
    for (const name of HOUSEKEEPING_NAMES)
      await cluster.scheduleTestJob(0, {
        kind: housekeepingJob(name).kind,
        key: 'absent-claim-probe',
      })
    await until(async () => {
      const current = await Promise.all([0, 1, 2, 3].map((i) => cluster.jobDiagnostics(i)))
      return HOUSEKEEPING_NAMES.every(
        (name) =>
          runs(current, housekeepingJob(name).kind) >= runs(before, housekeepingJob(name).kind) + 1,
      )
    })
    await delay(300)
    const after = await Promise.all([0, 1, 2, 3].map((i) => cluster.jobDiagnostics(i)))
    for (const name of HOUSEKEEPING_NAMES)
      expect(
        runs(after, housekeepingJob(name).kind) - runs(before, housekeepingJob(name).kind),
      ).toBe(1)
    expect(after[0]!.runners.every((r) => r.lane === 'machine-link')).toBe(true)
    expect(after[1]!.runners.every((r) => r.lane === 'worker')).toBe(true)
  } finally {
    await cluster.close()
  }
}, 180_000)

test('hosted worker expires a message with no worker call to the serving process', async () => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 2,
    roles: { 0: 'api,machine', 1: 'worker' },
    jobPollMs: 200,
  })
  try {
    await cluster.housekeeping(0, { action: 'seed-message', key: 'hosted-expiry' })
    await until(
      async () =>
        (await cluster.housekeeping(0, { action: 'message', key: 'hosted-expiry' })) === 'expired',
    )
    expect((await cluster.jobDiagnostics(0)).runners.every((r) => r.lane === 'machine-link')).toBe(
      true,
    )
    const worker = await cluster.jobDiagnostics(1)
    expect(
      worker.runners.some((r) => (r.kinds['housekeeping.message-expiry']?.runs ?? 0) > 0),
    ).toBe(true)
    const version = (await (await fetch(`${cluster.route(0).httpUrl}/version`)).json()) as {
      components: Record<string, unknown>
    }
    expect(version.components).not.toHaveProperty('janitor')
    expect(
      (await fetch(`${cluster.route(0).httpUrl}/maintenance/handshake`, { method: 'POST' })).status,
    ).toBe(404)
  } finally {
    await cluster.close()
  }
}, 180_000)

test('self-hosted worker child drains 100,000 prune rows immediately in batches while requests stay below 100 ms', async () => {
  const cluster = await startCoreTestCluster('sqlite', {
    sqliteProcesses: 1,
    backgroundWorker: { 0: 'child' },
    jobPollMs: 200,
  })
  try {
    await until(async () => (await cluster.jobDiagnostics(0)).backgroundWorker?.state === 'running')
    await cluster.housekeeping(0, { action: 'seed-events', rows: 100_000 })
    let remaining = 100_000
    let samples = 0
    let max = 0
    const end = Date.now() + 60_000
    do {
      const at = performance.now()
      expect((await fetch(`${cluster.route(0).httpUrl}/health`)).status).toBe(200)
      max = Math.max(max, performance.now() - at)
      samples++
      remaining = (await cluster.housekeeping(0, { action: 'remaining' })) as number
      if (Date.now() > end) throw new Error(`backlog stalled at ${remaining}`)
      if (remaining) await delay(10)
    } while (remaining)
    expect(samples).toBeGreaterThan(1)
    expect(max).toBeLessThan(100)
    expect((await cluster.jobDiagnostics(0)).runners.every((r) => r.lane === 'machine-link')).toBe(
      true,
    )
  } finally {
    await cluster.close()
  }
}, 180_000)
