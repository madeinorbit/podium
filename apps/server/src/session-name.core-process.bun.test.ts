/**
 * A SESSION'S NAME WITHOUT A SESSION OBJECT (POD-8186, acceptance 1 to 4), on both engines:
 * two processes with only the `api` role (A, B) and one with only the `machine` role (M) on one
 * database, a fake daemon linked to M, and live sessions M holds resident.
 *
 * - A person's rename through A writes the row and one change-log row, a client app reads the
 *   new name from A's `/sync/delta`, and M's resident copy has it: quickly when the wake-up is
 *   delivered, within the 5 s poll when it is dropped (M's poll). A builds nothing live.
 * - The agent's `sessions.title` through the relay arm on M: refused over a person's name, saved
 *   before one.
 * - A and B rename the same session at the same moment: both answer, the later commit wins, one
 *   change-log row each.
 * - A restarts with nothing to restore; M restarted between a rename and its follower loads the
 *   new name.
 *
 * Answer equality with a combined process is the api-alone harness's (`api-alone.core-process`):
 * `sessions.rename` and `sessions.title` are in its driven set.
 */

import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import type WebSocket from 'ws'
import type { LiveCensus } from './live/live-census'
import { DEFAULT_WAKE_UP_POLL_MS } from './store/workspace-wake-up'
import { liveProblems } from './test-support/api-alone'
import type { CoreChangeRow } from './test-support/core-test-api-alone'
import {
  type CoreTestDaemon,
  type CoreTestRoute,
  fetchCoreDiagnostics,
  startCoreTestCluster,
} from './test-support/core-test-cluster'

const ENGINES = ['sqlite', 'pg'] as const
const A = 0
const B = 1
const M = 2

type World = Awaited<ReturnType<typeof startCoreTestCluster>>

interface Receipt {
  readonly feedId: string
  readonly epoch: string
  readonly seq: number
}

interface SubmitReply {
  readonly outcome: string
  readonly result?: unknown
  readonly receipt?: Receipt
  readonly refusal?: unknown
}

/** A person's `sync.submit` to one process, as a client app sends it. */
async function submit(route: CoreTestRoute, command: string, input: unknown): Promise<SubmitReply> {
  const response = await fetch(`${route.httpUrl}/trpc/sync.submit`, {
    method: 'POST',
    headers: { ...route.clientHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ mutationId: `mut_${randomUUID()}`, command, version: 1, input }),
  })
  const text = await response.text()
  if (response.status !== 200) throw new Error(`sync.submit ${response.status}: ${text}`)
  const data = (JSON.parse(text) as { result: { data: unknown } }).result.data as
    | SubmitReply
    | { json: SubmitReply }
  return 'json' in data ? data.json : data
}

async function census(route: CoreTestRoute): Promise<LiveCensus> {
  const body = (await (await fetchCoreDiagnostics(route)).json()) as {
    process?: { liveCensus?: LiveCensus }
  }
  if (!body.process?.liveCensus) throw new Error('no live census')
  return body.process.liveCensus
}

/** The agent's command on the daemon link, as `podium session title` sends it. */
async function relayTitle(socket: WebSocket, sessionId: string, name: string): Promise<unknown> {
  const requestId = `relay-${randomUUID()}`
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off('message', onMessage)
      reject(new Error(`no agentRelayResult for ${requestId}`))
    }, 15_000)
    const onMessage = (raw: WebSocket.RawData) => {
      const frame = JSON.parse(raw.toString()) as { type?: string; requestId?: string }
      if (frame.type !== 'agentRelayResult' || frame.requestId !== requestId) return
      clearTimeout(timer)
      socket.off('message', onMessage)
      resolve(frame)
    }
    socket.on('message', onMessage)
    socket.send(
      JSON.stringify({
        type: 'agentRelayRequest',
        requestId,
        sessionId,
        router: 'sessions',
        proc: 'title',
        input: { name },
      }),
    )
  })
}

async function row(world: World, sessionId: string) {
  return (await world.sessionRow(A, { op: 'read', sessionId })) as {
    name: string | null
    nameSource: string | null
  } | null
}

async function head(world: World): Promise<number> {
  const rows = (await world.apiAlone(A, { op: 'changes', after: 0 })) as CoreChangeRow[]
  return Math.max(0, ...rows.map((change) => Number(change.seq)))
}

async function sessionChanges(world: World, sessionId: string, after: number) {
  const rows = (await world.apiAlone(A, { op: 'changes', after })) as CoreChangeRow[]
  return rows.filter((change) => change.entity === 'session' && change.entity_id === sessionId)
}

/** How long M's resident copy took to show `name`, or a failure after `withinMs`. */
async function residentName(
  world: World,
  sessionId: string,
  name: string,
  withinMs: number,
): Promise<number> {
  const started = performance.now()
  for (;;) {
    const resident = (await world.apiAlone(M, { op: 'resident', sessionId })) as {
      resident: boolean
      name?: string | null
    }
    if (!resident.resident) throw new Error(`M does not hold ${sessionId}`)
    const took = performance.now() - started
    if (resident.name === name) return took
    if (took > withinMs) {
      throw new Error(
        `M's copy of ${sessionId} is "${resident.name}" after ${Math.round(took)} ms, not "${name}"`,
      )
    }
  }
}

async function startWorld(engine: (typeof ENGINES)[number]) {
  const world = await startCoreTestCluster(engine, {
    postgresProcesses: 3,
    sqliteProcesses: 3,
    roles: { [A]: 'api', [B]: 'api', [M]: 'machine' },
  })
  const { code } = (await world.session(M, { op: 'pairingCode' })) as { code: string }
  const daemon: CoreTestDaemon = await world.pairDaemon(M, code)
  const sessions = ['first', 'second', 'third', 'fourth'].map(
    (which) => `sess-name-${which}-${randomUUID().slice(0, 8)}`,
  )
  for (const sessionId of sessions) {
    await world.sessionRow(M, {
      op: 'seed',
      row: { sessionId, machineId: daemon.machineId, status: 'live' },
    })
  }
  // Restarted, M loads the live sessions as resident copies.
  await world.stop(M)
  await world.start(M)
  const socket = await world.connectDaemon(M, daemon)
  return { world, daemon, sessions: sessions as [string, string, string, string], socket }
}

for (const engine of ENGINES) {
  test(`${engine}: a session's name is a row write any api process serves`, async () => {
    const { world, daemon, sessions, socket: firstSocket } = await startWorld(engine)
    let socket = firstSocket
    const [first, second, third, fourth] = sessions
    const timings: string[] = []
    try {
      expect(liveProblems(await census(world.route(A)))).toEqual([])

      // ACCEPTANCE 1: a person's rename through A.
      const before = await head(world)
      const renamed = await submit(world.route(A), 'sessions.rename', {
        sessionId: first,
        name: '  Named through A ',
      })
      expect(renamed).toMatchObject({
        outcome: 'applied',
        result: { ok: true, name: 'Named through A', nameSource: 'user' },
      })
      timings.push(
        `delivered ${Math.round(await residentName(world, first, 'Named through A', 1000))} ms`,
      )
      expect(await row(world, first)).toMatchObject({ name: 'Named through A', nameSource: 'user' })
      expect(await sessionChanges(world, first, before)).toHaveLength(1)
      const receipt = renamed.receipt as Receipt
      const delta = await fetch(
        `${world.route(A).httpUrl}/sync/delta?feedId=${receipt.feedId}&epoch=${receipt.epoch}&from=${before}`,
        { headers: { ...world.route(A).clientHeaders, 'accept-encoding': 'identity' } },
      )
      const deltaBody = await delta.text()
      expect(delta.status).toBe(200)
      expect(deltaBody).toContain('Named through A')
      // The wake-up dropped: M's poll (DEFAULT_WAKE_UP_POLL_MS, 5 s) still brings the name.
      await world.setWakeUpsDropped(M, true)
      await submit(world.route(A), 'sessions.rename', { sessionId: first, name: 'Polled' })
      timings.push(
        `polled ${Math.round(await residentName(world, first, 'Polled', DEFAULT_WAKE_UP_POLL_MS + 1000))} ms`,
      )
      await world.setWakeUpsDropped(M, false)
      expect(liveProblems(await census(world.route(A)))).toEqual([])

      // ACCEPTANCE 2: the agent's title on M's relay arm, after a person's name and before one.
      const refused = await relayTitle(socket, first, 'Agent pick')
      expect(refused).toMatchObject({ ok: true, result: { ok: false, name: 'Polled' } })
      expect(await row(world, first)).toMatchObject({ name: 'Polled', nameSource: 'user' })
      const saved = await relayTitle(socket, second, 'Agent pick')
      expect(saved).toMatchObject({ ok: true, result: { ok: true, name: 'Agent pick' } })
      expect(await row(world, second)).toMatchObject({ name: 'Agent pick', nameSource: 'agent' })
      await residentName(world, second, 'Agent pick', 1000)
      // And the person's rename after it wins.
      await submit(world.route(A), 'sessions.rename', { sessionId: second, name: 'Person after' })
      expect(await row(world, second)).toMatchObject({ name: 'Person after', nameSource: 'user' })
      await residentName(world, second, 'Person after', 1000)

      // ACCEPTANCE 3: A and B rename one session at the same moment.
      const racing = await head(world)
      const [fromA, fromB] = await Promise.all([
        submit(world.route(A), 'sessions.rename', { sessionId: third, name: 'From A' }),
        submit(world.route(B), 'sessions.rename', { sessionId: third, name: 'From B' }),
      ])
      expect(fromA.outcome).toBe('applied')
      expect(fromB.outcome).toBe('applied')
      const later =
        (fromA.receipt as Receipt).seq > (fromB.receipt as Receipt).seq ? 'From A' : 'From B'
      expect((await row(world, third))?.name).toBe(later)
      expect(await sessionChanges(world, third, racing)).toHaveLength(2)
      await residentName(world, third, later, 1000)
      expect(liveProblems(await census(world.route(B)))).toEqual([])

      // ACCEPTANCE 4: A restarts with nothing to restore and serves at once.
      await world.stop(A)
      await world.start(A)
      expect(liveProblems(await census(world.route(A)))).toEqual([])
      expect(
        await submit(world.route(A), 'sessions.rename', { sessionId: fourth, name: 'After A' }),
      ).toMatchObject({ outcome: 'applied' })
      await residentName(world, fourth, 'After A', 1000)
      // M stopped between a rename and its follower: its load reads the new name.
      socket.terminate()
      await world.stop(M)
      await submit(world.route(A), 'sessions.rename', {
        sessionId: fourth,
        name: 'While M was down',
      })
      await world.start(M)
      socket = await world.connectDaemon(M, daemon)
      await residentName(world, fourth, 'While M was down', 0)
      console.info(`session name (${engine}): M's copy ${timings.join(', ')}`)
    } finally {
      socket.terminate()
      await world.close()
    }
  }, 240_000)
}
