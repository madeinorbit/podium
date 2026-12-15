/**
 * WHAT THE SYNC CHILD COSTS (POD-7767, design 7). A measurement, not a check: it runs only with
 * `PODIUM_MEASURE_SYNC_CHILD=1` and prints the table report.md quotes. Process 0 runs every role
 * and its Sync child; a client app holds `/feed` through the pipe and the child. Since POD-7769
 * there is no same-process path to compare with: `/client` carries no saved data.
 */
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { asMutationId, mintDeviceId } from '@podium/model'
import {
  type FeedTestClient,
  openFeedClient,
  startCoreTestCluster,
} from './test-support/core-test-cluster'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

const MEASURE = process.env.PODIUM_MEASURE_SYNC_CHILD === '1'
const WRITES = Number(process.env.PODIUM_MEASURE_WRITES ?? 500)

const percentile = (values: readonly number[], p: number): number => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? Number.NaN
}
const row = (values: readonly number[]) =>
  `p50 ${percentile(values, 50).toFixed(2)} p95 ${percentile(values, 95).toFixed(2)} p99 ${percentile(values, 99).toFixed(2)} ms`

/** A process's resident memory in MB (Linux). */
const rssMb = (pid: number): number => {
  const line = readFileSync(`/proc/${pid}/status`, 'utf8')
    .split('\n')
    .find((entry) => entry.startsWith('VmRSS:'))
  return Number(line?.replace(/\D+/g, '') ?? Number.NaN) / 1024
}

async function until(what: string, done: () => boolean | Promise<boolean>, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`)
    await delay(1)
  }
}

const childReady = async (cluster: Cluster) =>
  await until('the Sync child', async () => (await cluster.syncChild(0)).component.ready)

const writeSession = async (cluster: Cluster, machineId: string, writer = 0) => {
  const sessionId = `sess-cost-${mintDeviceId('ct_')}`
  await cluster.sessionRow(writer, { op: 'seed', row: { sessionId, machineId, status: 'live' } })
}

const submitProfile = async (cluster: Cluster) => {
  const receipt = await cluster.client(0).sync.submit.mutate({
    mutationId: asMutationId(mintDeviceId('mut_')),
    command: 'records.agentProfile.create',
    version: 1,
    input: {
      id: mintDeviceId('agp_'),
      fields: {
        name: `cost-${crypto.randomUUID()}`,
        candidates: [{ harness: 'claude-code', model: 'auto', effort: 'high' }],
      },
    },
  } as never)
  expect(receipt).toMatchObject({ outcome: 'applied' })
}

/** Time `write` until a new change reaches the socket, `count` times. */
async function measure(
  socket: FeedTestClient,
  count: number,
  write: () => Promise<void>,
): Promise<number[]> {
  const times: number[] = []
  for (let i = 0; i < count; i++) {
    const before = socket.changes().length
    const started = performance.now()
    let at: number | undefined
    await write()
    await until('the socket', () => {
      if (at === undefined && socket.changes().length > before) at = performance.now()
      return at !== undefined
    })
    times.push((at as number) - started)
  }
  return times
}

test.skipIf(!MEASURE).each([['sqlite'], ['pg']] as const)(
  'the Sync child cost table (%s)',
  async (engine) => {
    const cluster = await startCoreTestCluster(engine, {
      selfHosted: true,
      postgresProcesses: 1,
      sqliteProcesses: 1,
      syncChild: { 0: true },
    })
    const log = (line: string) => console.log(`[POD-7767 cost ${engine}] ${line}`)
    try {
      await childReady(cluster)
      const daemon = await cluster.enrollDaemon(0)
      const route = cluster.route(0)
      await delay(2_000)
      const childPid = (await cluster.syncChild(0)).component.pid as number
      log(
        `main RSS ${rssMb(route.pid).toFixed(0)} MB; child RSS idle ${rssMb(childPid).toFixed(0)} MB`,
      )

      const feed = await openFeedClient(route.feedSocketUrl, route.clientHeaders)
      await feed.frame('feedResume')
      // Warm the path before measuring.
      await measure(feed, 20, () => writeSession(cluster, daemon.machineId))

      const commits = await measure(feed, WRITES, () => writeSession(cluster, daemon.machineId))
      log(`commit-to-frame, ${WRITES} writes (write call included)`)
      log(`  /feed via pipe+child: ${row(commits)}`)
      const submits = await measure(feed, WRITES, () => submitProfile(cluster))
      log(`submit-to-frame, ${WRITES} tRPC submits`)
      log(`  /feed via pipe+child: ${row(submits)}`)

      // 50 sockets: the child's memory, and the main process's loop while it relays a burst.
      const many = [feed]
      for (let i = 1; i < 50; i++) {
        const socket = await openFeedClient(route.feedSocketUrl, route.clientHeaders)
        await socket.frame('feedResume')
        many.push(socket)
      }
      await delay(1_000)
      log(`child RSS with 50 sockets ${rssMb(childPid).toFixed(0)} MB`)
      const rows = 1_000
      const target = many.map((socket) => socket.changes().length + rows)
      await cluster.loopLag(0, 'start')
      const burstStarted = performance.now()
      for (let i = 0; i < rows; i += 20) {
        await Promise.all(Array.from({ length: 20 }, () => writeSession(cluster, daemon.machineId)))
      }
      await until(
        'every socket has the burst',
        () => many.every((socket, i) => socket.changes().length >= (target[i] as number)),
        120_000,
      )
      const burstMs = performance.now() - burstStarted
      const maxBlock = await cluster.loopLag(0, 'stop')
      log(
        `${rows} rows to 50 /feed sockets in ${burstMs.toFixed(0)} ms; main event loop longest block ${maxBlock.toFixed(1)} ms; child RSS after ${rssMb(childPid).toFixed(0)} MB`,
      )
      for (const socket of many) await socket.close()

      // Start-up: from the main process's start to the first welcome on each path.
      await cluster.stop(0)
      const startedAt = performance.now()
      void cluster.start(0).catch(() => {})
      const firstWelcome = async (url: string): Promise<number> => {
        for (;;) {
          try {
            const route0 = cluster.route(0)
            const socket = await openFeedClient(
              url === 'feed' ? route0.feedSocketUrl : route0.clientSocketUrl,
              route0.clientHeaders,
            )
            await socket.frame('welcome', 5_000)
            const at = performance.now() - startedAt
            await socket.close()
            return at
          } catch {
            await delay(5)
          }
        }
      }
      const [clientWelcome, feedWelcome] = await Promise.all([
        firstWelcome('client'),
        firstWelcome('feed'),
      ])
      log(
        `start-up to first welcome: /client ${clientWelcome.toFixed(0)} ms, /feed ${feedWelcome.toFixed(0)} ms (added ${(feedWelcome - clientWelcome).toFixed(0)} ms)`,
      )
    } finally {
      await cluster.close()
    }
  },
  900_000,
)

// The 50-socket catch-up again, with the 1000 rows written by ANOTHER process (a `worker`-only
// process on the same database): the main process then only relays, so its longest loop block is
// the pipe's own, apart from its writes (POD-7767 report, the SQLite block).
test.skipIf(!MEASURE).each([['sqlite'], ['pg']] as const)(
  'the 50-socket catch-up with the writes made in another process (%s)',
  async (engine) => {
    const cluster = await startCoreTestCluster(engine, {
      selfHosted: true,
      postgresProcesses: 2,
      sqliteProcesses: 2,
      roles: { 1: 'worker' },
      syncChild: { 0: true },
    })
    const log = (line: string) => console.log(`[POD-7767 cost ${engine}] ${line}`)
    try {
      await childReady(cluster)
      const daemon = await cluster.enrollDaemon(0)
      const route = cluster.route(0)
      const many: FeedTestClient[] = []
      for (let i = 0; i < 50; i++) {
        const socket = await openFeedClient(route.feedSocketUrl, route.clientHeaders)
        await socket.frame('feedResume')
        many.push(socket)
      }
      await writeSession(cluster, daemon.machineId, 1)
      await until('the warm-up row', () => many.every((socket) => socket.changes().length >= 1))
      await delay(1_000)
      const rows = 1_000
      const target = many.map((socket) => socket.changes().length + rows)
      await cluster.loopLag(0, 'start')
      const burstStarted = performance.now()
      for (let i = 0; i < rows; i += 20) {
        await Promise.all(
          Array.from({ length: 20 }, () => writeSession(cluster, daemon.machineId, 1)),
        )
      }
      await until(
        'every socket has the burst',
        () => many.every((socket, i) => socket.changes().length >= (target[i] as number)),
        120_000,
      )
      const burstMs = performance.now() - burstStarted
      const maxBlock = await cluster.loopLag(0, 'stop')
      log(
        `${rows} rows written by another process to 50 /feed sockets in ${burstMs.toFixed(0)} ms; main event loop longest block ${maxBlock.toFixed(1)} ms`,
      )
      for (const socket of many) await socket.close()
    } finally {
      await cluster.close()
    }
  },
  600_000,
)
