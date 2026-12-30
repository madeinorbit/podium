/**
 * ONE NOISY WORKSPACE, ONE MACHINE PROCESS (POD-8459): workspace A floods every channel the
 * process carries for it, and workspace B, live on the same process, keeps its pace.
 *
 * THE DEPLOYMENT is the many-workspace harness of POD-8183 (`test-support/many-workspaces/`): one
 * migrated Postgres database and one process per pool (machine, api, Sync, worker) behind the
 * test router. A and B are both live on the one machine process M. The rates are lowered by
 * their settings so the test crosses each in seconds; the client frame rate keeps its default.
 *
 * A runs in a worker thread (`flood-worker.ts`), so this thread, which times B's round trips,
 * does none of the flood's work. A floods: a burst of machine queries, then frames on `/client`
 * at ten times the socket's rate (topic reads and terminal input), terminal output past its byte
 * rate, and a burst of machine reports past its link's burst. The test asserts:
 * - B's ping round trip on `/client`: p99 during the flood within 2x its idle p99, the idle
 *   round trips timed before and after the flood (one window alone can fall in a fast spell);
 * - every report A's daemon sent is saved, and its link is never closed for it;
 * - A's queries past its burst are refused `workspace-rate-limited` and never reach its machine;
 *   B's own query reaches B's machine;
 * - the operator route names A first by loop time; B's `perf.snapshot` names no other workspace;
 * - A's `/client`, over its frame rate for 30 s, was told `rateLimited`, closed 4431, reconnected.
 * A second case: a self-hosted server's one workspace is never limited.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { WORKSPACE_RATE_LIMITED_CLOSE } from '@podium/protocol'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import {
  Cluster,
  type HarnessDatabase,
  type HarnessProcess,
  startDatabase,
} from './test-support/many-workspaces/cluster'
import {
  CALLER_HEADER,
  type FakeClient,
  WorkspaceDriver,
} from './test-support/many-workspaces/driver'
import { operatorOf, versionOf } from './test-support/many-workspaces/figures'
import type { FloodCommand, FloodReply } from './test-support/many-workspaces/flood-worker'
import {
  type ProvisionedWorkspace,
  provisionWorkspaces,
} from './test-support/many-workspaces/provision'
import { TestRouter } from './test-support/many-workspaces/router'
import { WORKSPACE_RATE_SETTINGS } from './workspace-rates'

/** The rates the test crosses in seconds; the client frame rate keeps its default (50/s). */
const RATES_ENV: Record<string, string> = {
  [WORKSPACE_RATE_SETTINGS.daemonFrames]: '50',
  [WORKSPACE_RATE_SETTINGS.terminalOutputBytes]: '128',
  [WORKSPACE_RATE_SETTINGS.terminalInputBytes]: '1024',
  [WORKSPACE_RATE_SETTINGS.machineQueries]: '2',
}
/** B's round trips in each window. */
const PINGS = 400
/** A's finite daemon burst: past the link's burst of 200, then drained within its 30 s bound. */
const REPORT_BURST = 400
/** A's query burst, in waves of five: past the workspace's burst of 8 at 2 a second. */
const QUERY_BURST = 30

interface Rig {
  readonly root: string
  readonly database: HarnessDatabase
  readonly cluster: Cluster
  readonly router: TestRouter
  readonly operatorToken: string
  readonly workspaceA: ProvisionedWorkspace
  readonly b: WorkspaceDriver
  readonly machine: HarnessProcess
  readonly flooder: Flooder
}

let rig: Rig | undefined
const live = (): Rig => {
  if (!rig) throw new Error('the deployment did not start')
  return rig
}

/** Workspace A in its worker: send a command, wait for the reply of a type. */
class Flooder {
  private readonly worker = new Worker(
    new URL('./test-support/many-workspaces/flood-worker.ts', import.meta.url),
    // A Bun worker starts with the environment the process started with. Its dials mint their
    // connect tokens with the key the test preload set later (test-hermetic-env.ts).
    { env: { ...process.env } as Record<string, string> },
  )
  private readonly replies: FloodReply[] = []
  private wake: (() => void) | undefined

  constructor() {
    this.worker.onmessage = (event: MessageEvent<FloodReply>) => {
      this.replies.push(event.data)
      this.wake?.()
    }
  }

  send(command: FloodCommand): void {
    this.worker.postMessage(command)
  }

  async reply<T extends FloodReply['type']>(
    type: T,
    timeoutMs: number,
  ): Promise<Extract<FloodReply, { type: T }>> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const failed = this.replies.find((reply) => reply.type === 'failed')
      if (failed?.type === 'failed') throw new Error(`the flood worker failed: ${failed.error}`)
      const at = this.replies.findIndex((reply) => reply.type === type)
      if (at >= 0) return this.replies.splice(at, 1)[0] as Extract<FloodReply, { type: T }>
      if (Date.now() > deadline) throw new Error(`no '${type}' from the flood worker`)
      await new Promise<void>((resolve) => {
        this.wake = resolve
        setTimeout(resolve, 250)
      })
    }
  }

  async stop(): Promise<void> {
    this.send({ type: 'stop' })
    await this.reply('stopped', 20_000).catch(() => undefined)
    this.worker.terminate()
  }
}

async function startRig(): Promise<Rig> {
  const root = mkdtempSync(join(tmpdir(), 'noisy-neighbour-'))
  const database = await startDatabase()
  const operatorToken = randomBytes(24).toString('hex')
  const cluster = new Cluster({ root, operatorToken }, database.url)
  const router = new TestRouter({ callerHeader: CALLER_HEADER })
  const run = Date.now().toString(36)
  const [workspaceA, workspaceB] = (await provisionWorkspaces(
    database.url,
    [`nn_${run}_a`, `nn_${run}_b`],
    { vaultKeyFile: cluster.vaultKeyFile },
  )) as [ProvisionedWorkspace, ProvisionedWorkspace]
  const machine = await cluster.start('machine', { env: RATES_ENV })
  const api = await cluster.start('api', { env: RATES_ENV })
  const sync = await cluster.start('sync')
  await cluster.start('worker')
  router.setPools({
    machines: [
      {
        name: machine.name,
        url: machine.url,
        holderId: (await versionOf(machine)).process.holderId,
      },
    ],
    apis: [{ name: api.name, url: api.url }],
    syncs: [{ name: sync.name, url: sync.url }],
  })
  router.listen()
  const b = new WorkspaceDriver(workspaceB, () => router.url)
  const flooder = new Flooder()
  rig = { root, database, cluster, router, operatorToken, workspaceA, b, machine, flooder }
  flooder.send({
    type: 'start',
    workspace: workspaceA,
    routerUrl: router.url,
    reportBurst: REPORT_BURST,
    queryBurst: QUERY_BURST,
  })
  try {
    await flooder.reply('ready', 120_000)
    await b.firstVisit()
  } catch (error) {
    throw cluster.explainFailure(error)
  }
  return rig
}

async function stopRig(): Promise<void> {
  const current = rig
  if (!current) return
  await current.flooder.stop()
  current.b.daemon.keepLinked = false
  current.b.client.keepOpen = false
  await current.b.disconnect().catch(() => {})
  await current.router.close()
  await current.cluster.stopAll()
  await current.database.drop()
  rmSync(current.root, { recursive: true, force: true })
}

/** `n` sequential pings on `/client`, each timed from send to its pong, in ms. */
async function roundTrips(client: FakeClient, n: number): Promise<number[]> {
  const times: number[] = []
  for (let i = 0; i < n; i++) {
    const from = client.clientFrames.length
    const started = performance.now()
    client.send({ type: 'ping' })
    await client.clientFrame((frame) => frame.type === 'pong', 10_000, from)
    times.push(performance.now() - started)
    await delay(2)
  }
  return times
}

const percentile = (values: readonly number[], p: number): number => {
  const sorted = [...values].sort((x, y) => x - y)
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0
}
const round = (ms: number) => Math.round(ms * 100) / 100

/**
 * A folder listing, a kind a member may ask that needs no repository; `n` makes each ask its own.
 * The harness daemon answers it `unknown-kind`: asked, so past the workspace's query rate.
 */
const browse = (driver: WorkspaceDriver, n: number) => ({
  machineId: driver.workspace.machineId,
  kind: 'dir.browse',
  request: { path: `/tmp/noisy-${n}` },
})
/** The reason of a refused `machineQueries.ask` answer (a refusal is a 200 answer, POD-8022). */
const reasonOf = (answer: { value?: unknown }): string | undefined =>
  (answer.value as { ok?: boolean; reason?: string } | undefined)?.reason

beforeAll(async () => {
  await startRig()
}, 300_000)

afterAll(async () => {
  await stopRig()
}, 240_000)

describe('one workspace floods every channel of a shared machine process (Postgres)', () => {
  test('the other keeps its pace, nothing of the flooder is lost, and the operator sees who', async () => {
    const { workspaceA, b, machine, operatorToken, flooder } = live()

    const idleBefore = await roundTrips(b.client, PINGS)

    flooder.send({ type: 'queries' })
    const queries = await flooder.reply('queries', 60_000)
    const askedB = b.daemon.queries['dir.browse'] ?? 0
    const answeredB = await b.client.call('machineQueries.ask', browse(b, 1), 'query')

    flooder.send({ type: 'flood' })
    await flooder.reply('flooding', 10_000)
    // Let the flood build (A's link holds frames, its socket drops them) before timing B.
    await delay(3_000)
    const flooded = await roundTrips(b.client, PINGS)
    const floodedP99 = percentile(flooded, 99)
    const operator = await operatorOf(machine, operatorToken)
    const snapshot = await b.client.call('perf.snapshot', undefined, 'query')
    const done = await flooder.reply('done', 120_000)
    const version = await versionOf(machine)
    // Let what the flood left drain, then time B idle again.
    await delay(3_000)
    const idleAfter = await roundTrips(b.client, PINGS)
    const idle = [...idleBefore, ...idleAfter]
    const idleP99 = percentile(idle, 99)

    const refused = queries.answers.filter((answer) => answer.reason === 'workspace-rate-limited')
    console.log(
      `[POD-8459] ${JSON.stringify({
        pingP99Ms: {
          idle: round(idleP99),
          before: round(percentile(idleBefore, 99)),
          after: round(percentile(idleAfter, 99)),
          flooded: round(floodedP99),
        },
        pingP50Ms: { idle: round(percentile(idle, 50)), flooded: round(percentile(flooded, 50)) },
        queries: {
          sent: QUERY_BURST,
          refused: refused.length,
          asked: queries.asked,
          ms: round(queries.ms),
          answers: queries.answers.reduce<Record<string, number>>((counts, answer) => {
            const key = `${answer.status} ${answer.reason}`
            counts[key] = (counts[key] ?? 0) + 1
            return counts
          }, {}),
        },
        done,
        topLoopTime: operator.process.topLoopTime?.slice(0, 3),
        rateRefusals: version.process.rateRefusals,
      })}`,
    )

    // 3. B's round trip.
    expect(floodedP99).toBeLessThanOrEqual(2 * idleP99)
    // 2. Every report number A's daemon sent was saved, and its link was never closed for it.
    expect(done.reports.saved).toBe(REPORT_BURST)
    expect(done.reports.confirmed).toBe(done.reports.maxThrough)
    expect(done.daemonCloseCodes).not.toContain(WORKSPACE_RATE_LIMITED_CLOSE.code)
    // Machine queries: past A's burst of 8 refused, nothing of those sent to its machine; B's
    // own ask reached B's machine.
    expect(refused.length).toBeGreaterThanOrEqual(QUERY_BURST - 12)
    expect(queries.asked).toBe(QUERY_BURST - refused.length)
    expect(answeredB.ok).toBe(true)
    expect(reasonOf(answeredB)).not.toBe('workspace-rate-limited')
    expect(b.daemon.queries['dir.browse']).toBe(askedB + 1)
    // 4. The operator names A first; B's snapshot names no other workspace.
    expect(operator.process.topLoopTime?.[0]?.workspaceId).toBe(workspaceA.id)
    expect(snapshot.ok).toBe(true)
    expect(snapshot.full).not.toContain(workspaceA.id)
    expect(snapshot.full).not.toContain('topLoopTime')
    expect(snapshot.full).not.toContain('loopMsLastMinute')
    // A's socket: told, closed after 30 s over its rate, open again.
    expect(done.sawRateLimitedNotice).toBe(true)
    expect(done.closedAfterMs).toBeGreaterThanOrEqual(30_000)
    expect(done.reopened).toBe(true)
    // Each per-workspace and per-socket rate the flood crossed counted its refusals.
    const counts = version.process.rateRefusals ?? {}
    for (const kind of [
      'clientFrames',
      'daemonFrames',
      'terminalInputBytes',
      'terminalOutputBytes',
      'machineQueries',
    ]) {
      expect({ kind, refused: (counts[kind] ?? 0) > 0 }).toEqual({ kind, refused: true })
    }
    // Operator diagnostics carry totals only: no workspace id.
    expect(JSON.stringify(version)).not.toContain(workspaceA.id)
  }, 240_000)
})

describe('a self-hosted server (SQLite)', () => {
  test('its one workspace is never limited', async () => {
    const root = mkdtempSync(join(tmpdir(), 'noisy-self-hosted-'))
    const cluster = new Cluster({ root, operatorToken: '' }, undefined)
    const stateName = 'self-hosted-state'
    const stateDir = cluster.stateDirOf(stateName)
    mkdirSync(stateDir, { recursive: true })
    let single: TestRouter | undefined
    let driver: WorkspaceDriver | undefined
    try {
      // A fresh install starts once with nothing in it, as run.ts's self-hosted control does.
      const first = await cluster.start('self-hosted', { stateName, env: RATES_ENV })
      await first.stop()
      const stateDirBefore = process.env.PODIUM_STATE_DIR
      process.env.PODIUM_STATE_DIR = stateDir
      const [workspace] = (await provisionWorkspaces(
        join(stateDir, 'podium.db'),
        [SELF_HOSTED_WORKSPACE_ID],
        { selfHosted: true, vaultKeyFile: cluster.vaultKeyFile },
      )) as [ProvisionedWorkspace]
      // The test isolation guard wants it set for the whole case: put the one it had back.
      process.env.PODIUM_STATE_DIR = stateDirBefore ?? stateDir
      const server = await cluster.start('self-hosted', { stateName, env: RATES_ENV })
      single = new TestRouter({ single: { name: server.name, url: server.url } })
      single.listen()
      const url = single.url
      driver = new WorkspaceDriver(workspace, () => url)
      await driver.firstVisit()
      const { client, daemon } = driver
      const from = client.clientFrames.length
      for (let i = 0; i < 1_000; i++) {
        client.send({ type: 'topicSubscribe', key: `session.condition:${workspace.sessionId}` })
      }
      for (let i = 0; i < 100; i++) daemon.print()
      const reports = await Promise.all(Array.from({ length: 300 }, () => daemon.report()))
      // Stay below the pipe's eight calls in flight, as the hosted flood does. A pipe's
      // `busy` refusal says nothing about whether this workspace is rate limited.
      const queries: Awaited<ReturnType<FakeClient['call']>>[] = []
      for (let first = 0; first < QUERY_BURST; first += 5) {
        queries.push(
          ...(await Promise.all(
            Array.from({ length: Math.min(5, QUERY_BURST - first) }, (_, n) =>
              client.call(
                'machineQueries.ask',
                browse(driver as WorkspaceDriver, first + n + 1),
                'query',
              ),
            ),
          )),
        )
      }
      await delay(500)
      const version = await versionOf(server)
      console.log(`[POD-8459] self-hosted: ${JSON.stringify(version.process.rateRefusals)}`)
      expect(reports).toHaveLength(300)
      expect(queries.filter((answer) => reasonOf(answer) === 'workspace-rate-limited')).toEqual([])
      expect(queries.map(reasonOf)).toEqual(Array(QUERY_BURST).fill('unknown-kind'))
      expect(daemon.queries['dir.browse']).toBe(QUERY_BURST)
      expect(
        client.clientFrames.slice(from).filter((frame) => frame.type === 'rateLimited'),
      ).toEqual([])
      expect(client.socketOpen).toBe(true)
      expect(Object.values(version.process.rateRefusals ?? {}).every((count) => count === 0)).toBe(
        true,
      )
    } finally {
      await driver?.disconnect().catch(() => undefined)
      await single?.close()
      await cluster.stopAll()
      rmSync(root, { recursive: true, force: true })
    }
  }, 180_000)
})
