/**
 * PODIUM'S OWN MODEL CALL ON A MACHINE'S CODEX SIGN-IN, ACROSS SERVER PROCESSES (POD-8028,
 * acceptance 2 to 5).
 *
 * Process 0 has only the api role, process 1 the machine role (it holds the daemon's link),
 * process 2 is a background worker only. The daemon is played by the test on a raw socket: its
 * `codex.complete` handler is stubbed at the model call and answers with the prompt it got. The
 * call is asked from the api process and from a job in the worker, both through the link holder.
 * A marker in the prompt reaches no table and no log line of any process. A link holder that
 * dies mid-call refuses the caller, and nothing is asked again; an offline machine fails at once.
 */

import { expect, test } from 'bun:test'
import { type AddressInfo, createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { CAP_MACHINE_QUERIES_V1 } from '@podium/protocol'
import {
  CAP_MACHINE_REPORTS_V1,
  type ControlMessage,
  type DaemonMessage,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { type CoreTestDaemon, startCoreTestCluster } from './test-support/core-test-cluster'
import { fixtureInventory } from './test-support/daemon-inventory'
import { reportInventoryOverSocket } from './test-support/machine-reports'
import type { TestStoreEngine } from './test-support/pg-test-database'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

const SECRET = 'core-test-internal-secret-0123456789abcdef'
const FINGERPRINT = 'fp-codex-cluster'

async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

/** SQLite runs the local pipe adapter; Postgres the network one, with a listener per machine. */
async function pipeEnv(engine: TestStoreEngine, roles: Readonly<Record<number, string>>) {
  if (engine === 'sqlite') return {}
  const env: Record<number, Record<string, string>> = {}
  for (const [index, role] of Object.entries(roles)) {
    const own: Record<string, string> = { PODIUM_INTERNAL_SECRET: SECRET }
    if (role.split(',').includes('machine')) {
      const port = await freePort()
      own.PODIUM_INTERNAL_LISTEN = `127.0.0.1:${port}`
      own.PODIUM_INTERNAL_URL = `http://127.0.0.1:${port}`
    }
    env[Number(index)] = own
  }
  return env
}

async function until(check: () => Promise<boolean> | boolean, what: string, ms = 15_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return
    await delay(50)
  }
  throw new Error(`never: ${what}`)
}

type CodexAsk = { model: string; messages: { role: string; content: string }[] }

/**
 * The daemon: `codex.complete` is stubbed at the model call and answers `answer:<prompt>`. A
 * prompt that starts with `hold` is never answered. Every ask is recorded.
 */
function answering(socket: WebSocket) {
  const asked: CodexAsk[] = []
  socket.on('message', (raw, isBinary) => {
    if (isBinary) return
    let frame: ControlMessage
    try {
      frame = JSON.parse(raw.toString()) as ControlMessage
    } catch {
      return
    }
    if (frame.type !== 'machineQuery') return
    let answer: DaemonMessage
    if (frame.kind === 'codex.complete') {
      const request = frame.request as CodexAsk
      asked.push(request)
      const prompt = request.messages.at(-1)?.content ?? ''
      if (prompt.startsWith('hold')) return
      answer = {
        type: 'machineQueryAnswer',
        id: frame.id,
        ok: true,
        answer: { ok: true, text: `answer:${prompt}`, toolCalls: [] },
      }
    } else if (frame.kind === 'checkout.scan') {
      answer = {
        type: 'machineQueryAnswer',
        id: frame.id,
        ok: true,
        answer: { repositories: [], diagnostics: [] },
      }
    } else {
      answer = { type: 'machineQueryAnswer', id: frame.id, ok: false, reason: 'unknown-kind' }
    }
    socket.send(JSON.stringify(answer))
  })
  return { asked }
}

const prompts = (machine: { asked: CodexAsk[] }, text: string) =>
  machine.asked.filter((ask) => ask.messages.at(-1)?.content === text).length

/** The machine's inventory: a Codex install signed in to the login of {@link FINGERPRINT}. */
const inventory = () =>
  fixtureInventory({
    agents: [
      {
        kind: 'codex',
        installed: true,
        login: { state: 'in', identity: { fingerprint: FINGERPRINT } },
      },
    ],
  })

async function linkTo(cluster: Cluster, index: number, daemon: CoreTestDaemon) {
  const socket = await cluster.connectDaemon(index, daemon, [
    CAP_MACHINE_QUERIES_V1,
    CAP_MACHINE_REPORTS_V1,
  ])
  const machine = answering(socket)
  await reportInventoryOverSocket(socket, `database-${daemon.machineId}`, inventory())
  return { socket, ...machine }
}

type Called = { ok: boolean; text?: string; error?: string; ms: number }

const call = async (
  cluster: Cluster,
  index: number,
  login: { credentialId: string; actingUserId: string },
  text: string,
): Promise<Called> =>
  (await cluster.machineQueries(index, { op: 'codexComplete', ...login, text })) as Called

const linkRow = async (cluster: Cluster, index: number, machineId: string) =>
  await cluster.machineQueries(index, { op: 'link', machineId })

test.each([
  'sqlite',
  'pg',
] as const)('%s: the api process and the worker ask codex.complete through the link holder; nothing is kept', async (engine) => {
  const roles = { 0: 'api', 1: 'machine', 2: 'worker' }
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 3,
    sqliteProcesses: 3,
    roles,
    env: await pipeEnv(engine, roles),
  })
  try {
    // An api process answers `machines.pairingCode` with 503 (POD-8102): the machine process mints it.
    const { code } = (await cluster.session(1, { op: 'pairingCode' })) as { code: string }
    const daemon = await cluster.pairDaemon(1, code)
    const machineId = daemon.machineId
    await until(async () => {
      const settled = (await cluster.machineQueries(1, { op: 'linkSettled', machineId })) as {
        linked: boolean
        pending: number
      }
      return !settled.linked && settled.pending === 0
    }, 'the pairing link is gone')
    let machine = await linkTo(cluster, 1, daemon)
    await until(async () => (await linkRow(cluster, 0, machineId)) !== null, 'the row is written')
    const login = (await cluster.machineQueries(0, {
      op: 'codexLogin',
      machineId,
      fingerprint: FINGERPRINT,
    })) as { credentialId: string; actingUserId: string }

    // (2) The api process: the call reaches the daemon through the link holder, once.
    const marker = `codex-marker-${engine}-${Date.now()}`
    let answered: Called | undefined
    await until(
      async () => {
        answered = await call(cluster, 0, login, marker)
        return answered.ok
      },
      `the api process gets an answer (last: ${JSON.stringify(answered)})`,
    )
    expect(answered).toMatchObject({ ok: true, text: `answer:${marker}` })
    expect(prompts(machine, marker)).toBe(1)

    // (2) The background worker: a job in the worker-only process makes the same call.
    await cluster.scheduleTestJob(0, {
      key: 'codex-worker',
      payload: { codex: { ...login, text: 'from the worker' } },
    })
    await until(
      async () =>
        (await cluster.jobRuns(0)).some((run) => run.key === 'codex-worker=answer:from the worker'),
      'the worker job got its answer',
      30_000,
    )
    expect(
      (await cluster.jobRuns(0))
        .filter((run) => run.key.startsWith('codex-worker'))
        .map((run) => run.pid),
    ).toEqual([cluster.route(2).pid])
    expect(prompts(machine, 'from the worker')).toBe(1)

    // (4) The prompt and the answer are kept nowhere: no table, no log line of any process.
    expect(await cluster.machineQueries(0, { op: 'search', marker })).toEqual([])
    for (let index = 0; index < cluster.size; index++) {
      expect(cluster.output(index)).not.toContain(marker)
    }

    // (5) The link holder dies mid-call: the caller is refused and decides; nothing is replayed.
    const held = `hold-${engine}`
    const holding = call(cluster, 0, login, held)
    await until(() => prompts(machine, held) === 1, 'the daemon is asked')
    await cluster.kill(1)
    const refused = await holding
    expect(refused.ok).toBe(false)
    expect(refused.error).toMatch(/dropped/)
    await cluster.start(1)
    machine = await linkTo(cluster, 1, daemon)
    await until(
      async () => (await call(cluster, 0, login, 'after the restart')).ok,
      'the call works again',
    )
    await delay(500)
    expect(prompts(machine, held)).toBe(0)

    // (3) The machine goes offline: the call fails at once, naming the machine; nothing asked.
    machine.socket.close()
    await until(async () => (await linkRow(cluster, 0, machineId)) === null, 'the row is gone')
    const asksBefore = machine.asked.length
    const offline = await call(cluster, 0, login, 'while offline')
    expect(offline.ok).toBe(false)
    expect(offline.error).toMatch(/offline/)
    expect(offline.ms).toBeLessThan(1_000)
    expect(machine.asked.length).toBe(asksBefore)
  } finally {
    await cluster.close()
  }
}, 180_000)
