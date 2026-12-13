/**
 * A SESSION'S LIFECYCLE WISH ACROSS PROCESSES (POD-8158). Two processes with the `api` role only
 * (A and B) and one with the `machine` role only (M) on one database. The test plays the daemon
 * on a raw socket to M. A stop sent to an api process is one row write plus the machine's
 * `session-lifecycle` nudge; M's lifecycle controller acts on it: its action is the stop's one
 * `session.park` command, which the daemon counts.
 *
 * - The delay from the request to the action's start (the park command's creation, M's clock;
 *   the same host), as a median and p95 on each engine: under 50 ms at the median.
 * - M killed: the wish is stored, the route answers that the machine is not reachable, and the
 *   action runs once when M is back and the daemon attaches.
 * - A killed right after its commit: nothing is lost.
 * - Two api processes stopping one session at once: the newest revision acknowledged, each acted
 *   on at most once.
 * - M's wake-up signals dropped: the nudge hub's own read of the counters acts on it.
 */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import { mintDeviceId } from '@podium/model'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
  type DaemonMessage,
  type MachineCommandMessage,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import {
  type CoreTestDaemon,
  type CoreTestRoute,
  startCoreTestCluster,
} from './test-support/core-test-cluster'

const A = 0
const B = 1
const M = 2
const DATABASE_ID = 'lifecycle-wish-daemon-db'
const CAPS = [CAP_MACHINE_COMMANDS_V1, CAP_MACHINE_SESSIONS_HELD_V1, CAP_MACHINE_REPORTS_V1]
const RUNS = 25

const percentile = (sorted: readonly number[], p: number): number =>
  sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? Number.NaN

/** The test's daemon on one socket: every frame the server sent, and its command marks. */
function daemonOn(socket: WebSocket) {
  const frames: ControlMessage[] = []
  socket.on('message', (raw, isBinary) => {
    if (isBinary) return
    try {
      frames.push(JSON.parse(raw.toString()) as ControlMessage)
    } catch {
      // Not a control frame.
    }
  })
  const send = (message: DaemonMessage) => socket.send(JSON.stringify(message))
  let mark = 0
  return {
    frames,
    send,
    async waitFor<T extends ControlMessage>(
      matches: (frame: ControlMessage) => frame is T,
      timeoutMs = 15_000,
    ): Promise<T> {
      const until = Date.now() + timeoutMs
      while (Date.now() < until) {
        const found = frames.find(matches)
        if (found) return found
        await delay(2)
      }
      throw new Error(`no matching frame within ${timeoutMs} ms`)
    },
    /** It stored every command up to `seq`: the send window never fills. */
    received(seq: number) {
      mark = Math.max(mark, seq)
      send({ type: 'machineCommandsReceived', databaseId: DATABASE_ID, epoch: 0, mark })
    },
    async hello() {
      send({ type: 'machineCommandsReceived', databaseId: DATABASE_ID, epoch: 0, mark })
      const request = await this.waitFor(
        (frame): frame is Extract<ControlMessage, { type: 'machineSessionsHeldRequest' }> =>
          frame.type === 'machineSessionsHeldRequest',
      )
      send({
        type: 'machineSessionsHeld',
        requestId: request.requestId,
        sessions: [],
        otherDurableLabels: [],
      })
    },
  }
}
type Daemon = ReturnType<typeof daemonOn>

const isParkOf =
  (sessionId: string) =>
  (frame: ControlMessage): frame is MachineCommandMessage =>
    frame.type === 'machineCommand' &&
    frame.kind === 'session.park' &&
    (frame.body as { sessionId?: string } | null)?.sessionId === sessionId

const parksOf = (daemon: Daemon, sessionId: string): MachineCommandMessage[] =>
  daemon.frames.filter(isParkOf(sessionId))

/** A tRPC mutation as a signed-in person's client app sends it. */
async function mutate(route: CoreTestRoute, name: string, input: unknown): Promise<unknown> {
  const response = await fetch(`${route.httpUrl}/trpc/${name}`, {
    method: 'POST',
    headers: { ...route.clientHeaders, 'content-type': 'application/json' },
    body: JSON.stringify(input),
  })
  const body = (await response.json()) as { result?: { data?: unknown }; error?: unknown }
  if (!response.ok) throw new Error(`${name}: ${response.status} ${JSON.stringify(body)}`)
  return body.result?.data
}

interface Lifecycle {
  readonly revision: number
  readonly observedRevision: number
  readonly desired: string | null
}

async function startWorld(engine: 'sqlite' | 'pg') {
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 3,
    sqliteProcesses: 3,
    roles: { [A]: 'api', [B]: 'api', [M]: 'machine' },
  })
  try {
    const { code } = (await cluster.session(M, { op: 'pairingCode' })) as { code: string }
    const machine: CoreTestDaemon = await cluster.pairDaemon(M, code)
    let socket = await cluster.connectDaemon(M, machine, CAPS)
    let daemon = daemonOn(socket)
    await daemon.hello()
    // Read through B, which no test stops. A row nobody has wished on has no lifecycle yet.
    const lifecycleOf = async (sessionId: string): Promise<Lifecycle> => {
      const row = (await cluster.sessionRow(B, { op: 'read', sessionId })) as {
        lifecycle?: Lifecycle
      } | null
      if (!row) throw new Error(`no session ${sessionId}`)
      return row.lifecycle ?? { revision: 1, observedRevision: 1, desired: null }
    }
    return {
      cluster,
      machine,
      daemon: () => daemon,
      /** A live session on the machine, owned by the person the routes sign in. */
      async liveSession(): Promise<string> {
        const sessionId = `sess-wish-${mintDeviceId('wsh_').slice(4, 16)}`
        await cluster.sessionRow(M, {
          op: 'seed',
          row: {
            sessionId,
            machineId: machine.machineId,
            status: 'live',
            resume: { kind: 'claude-session', value: `native-${sessionId}` },
          },
        })
        return sessionId
      },
      lifecycleOf,
      async settled(sessionId: string, timeoutMs = 15_000): Promise<Lifecycle> {
        const until = Date.now() + timeoutMs
        for (;;) {
          const lifecycle = await lifecycleOf(sessionId)
          if (lifecycle.observedRevision >= lifecycle.revision) return lifecycle
          if (Date.now() > until) {
            throw new Error(`not acknowledged: ${JSON.stringify(lifecycle)}`)
          }
          await delay(25)
        }
      },
      /** The machine process again (killed or stopped), and the daemon on a new socket to it. */
      async restartMachine(): Promise<void> {
        socket.terminate()
        await cluster.start(M)
        socket = await cluster.connectDaemon(M, machine, CAPS)
        daemon = daemonOn(socket)
        await daemon.hello()
      },
      async close() {
        socket.terminate()
        await cluster.close()
      },
      /** Close after a failure, keeping the failure: a close error is printed, not thrown. */
      async closeAfter(error: unknown): Promise<never> {
        socket.terminate()
        await closeKeeping(cluster)
        throw error
      },
    }
  } catch (error) {
    await closeKeeping(cluster)
    throw error
  }
}

/** Close the cluster after a failure: its own error (and the processes' output) is printed. */
async function closeKeeping(cluster: { close(): Promise<void> }): Promise<void> {
  try {
    await cluster.close()
  } catch (closeError) {
    console.error(`closing after a failure also failed: ${String(closeError)}`)
  }
}

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: a stop sent to an api process is acted on by the machine process`, async () => {
    const world = await startWorld(engine)
    try {
      const { cluster } = world
      const fromCommit: number[] = []
      const fromRequest: number[] = []
      for (let i = 0; i < RUNS + 3; i++) {
        const sessionId = await world.liveSession()
        const before = await world.lifecycleOf(sessionId)
        const sent = Date.now()
        const answering = mutate(cluster.route(A), 'sessions.stop', { sessionId }).then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        )
        // The commit, as the first read that sees the new revision: at most one read (a few ms)
        // after the real commit, so the delay from it is that much short at most.
        let committed: number | undefined
        while (committed === undefined) {
          if ((await world.lifecycleOf(sessionId)).revision > before.revision) {
            committed = Date.now()
          } else if (Date.now() - sent > 15_000) {
            throw new Error('the wish was not written')
          }
        }
        const answered = await answering
        if ('error' in answered) throw answered.error
        const answer = answered.value
        const park = await world.daemon().waitFor(isParkOf(sessionId))
        world.daemon().received(park.seq)
        expect(answer).toMatchObject({ ok: true })
        const row = (await cluster.machineCommand(M, { op: 'get', commandId: park.id })) as {
          createdAt: number
        }
        // The first runs warm the paths up.
        if (i >= 3) {
          fromCommit.push(Math.max(0, row.createdAt - committed))
          fromRequest.push(row.createdAt - sent)
        }
        expect(await world.settled(sessionId)).toMatchObject({ desired: 'stopped' })
        expect(parksOf(world.daemon(), sessionId)).toHaveLength(1)
      }
      const summary = (samples: number[]) => {
        const sorted = [...samples].sort((x, y) => x - y)
        return {
          runs: sorted.length,
          p50: percentile(sorted, 50),
          p95: percentile(sorted, 95),
          max: sorted.at(-1),
        }
      }
      const commit = summary(fromCommit)
      console.log(
        `LIFECYCLE WISH DELAY (ms) ${JSON.stringify({
          engine,
          commitToAction: commit,
          requestToAction: summary(fromRequest),
        })}`,
      )
      expect(commit.p50).toBeLessThan(50)
    } catch (error) {
      await world.closeAfter(error)
    }
    await world.close()
  }, 180_000)

  test(`${engine}: with the machine process down the wish waits, and is acted on once at the attach`, async () => {
    const world = await startWorld(engine)
    try {
      const { cluster } = world
      const sessionId = await world.liveSession()
      await cluster.kill(M)
      // Its machine_links row names a process that is gone: the route asks it, finds it gone,
      // deletes the row and answers at once.
      const answer = await mutate(cluster.route(A), 'sessions.stop', { sessionId })
      expect(answer).toMatchObject({
        ok: true,
        pending: true,
        reason: 'its machine is not reachable; this happens when it reconnects',
      })
      const pending = await world.lifecycleOf(sessionId)
      expect(pending.revision).toBeGreaterThan(pending.observedRevision)
      expect(pending.desired).toBe('stopped')

      await world.restartMachine()
      const park = await world.daemon().waitFor(isParkOf(sessionId))
      world.daemon().received(park.seq)
      expect(await world.settled(sessionId)).toMatchObject({ desired: 'stopped' })
      // Nothing acts on it a second time: another wish nudges the machine, and a second attach.
      const other = await world.liveSession()
      await mutate(cluster.route(B), 'sessions.stop', { sessionId: other })
      await world.daemon().waitFor(isParkOf(other))
      await delay(500)
      expect(parksOf(world.daemon(), sessionId)).toHaveLength(1)
    } catch (error) {
      await world.closeAfter(error)
    }
    await world.close()
  }, 180_000)

  test(`${engine}: an api process killed right after its commit loses nothing`, async () => {
    const world = await startWorld(engine)
    try {
      const { cluster } = world
      const sessionId = await world.liveSession()
      const before = await world.lifecycleOf(sessionId)
      const sent = mutate(cluster.route(A), 'sessions.stop', { sessionId }).catch(() => undefined)
      const until = Date.now() + 15_000
      while ((await world.lifecycleOf(sessionId)).revision === before.revision) {
        if (Date.now() > until) throw new Error('the wish was not written')
        await delay(1)
      }
      await cluster.kill(A)
      await sent
      const park = await world.daemon().waitFor(isParkOf(sessionId))
      world.daemon().received(park.seq)
      expect(await world.settled(sessionId)).toMatchObject({ desired: 'stopped' })
      expect(parksOf(world.daemon(), sessionId)).toHaveLength(1)
    } catch (error) {
      await world.closeAfter(error)
    }
    await world.close()
  }, 180_000)

  test(`${engine}: two api processes stop one session at once: the newest is acted on, each at most once`, async () => {
    const world = await startWorld(engine)
    try {
      const { cluster } = world
      const sessionId = await world.liveSession()
      const before = await world.lifecycleOf(sessionId)
      const answers = await Promise.all([
        mutate(cluster.route(A), 'sessions.stop', { sessionId }),
        mutate(cluster.route(B), 'sessions.stop', { sessionId }),
      ])
      for (const answer of answers) expect(answer).toMatchObject({ ok: true })
      const after = await world.settled(sessionId)
      expect(after.revision).toBe(before.revision + 2)
      expect(after.observedRevision).toBe(after.revision)
      await delay(500)
      const parks = parksOf(world.daemon(), sessionId)
      expect(parks.length).toBeGreaterThanOrEqual(1)
      expect(parks.length).toBeLessThanOrEqual(2)
    } catch (error) {
      await world.closeAfter(error)
    }
    await world.close()
  }, 180_000)

  test(`${engine}: a nudge whose signal is lost is acted on by the hub's read of the counters`, async () => {
    const world = await startWorld(engine)
    try {
      const { cluster } = world
      const sessionId = await world.liveSession()
      await cluster.setWakeUpsDropped(M, true)
      const answer = mutate(cluster.route(A), 'sessions.stop', { sessionId })
      const park = await world.daemon().waitFor(isParkOf(sessionId), 20_000)
      const dropped = await cluster.setWakeUpsDropped(M, false)
      world.daemon().received(park.seq)
      expect(await answer).toMatchObject({ ok: true })
      expect(dropped).toBeGreaterThan(0)
      expect(parksOf(world.daemon(), sessionId)).toHaveLength(1)
    } catch (error) {
      await world.closeAfter(error)
    }
    await world.close()
  }, 180_000)
}
