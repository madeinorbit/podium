/** Hosted log policy through the API, machine link and background jobs on Postgres. */
import { expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { type AddressInfo, createServer } from 'node:net'
import { join } from 'node:path'
import { CAP_MACHINE_QUERIES_V1 } from '@podium/protocol'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
} from '@podium/protocol/daemon'
import { startCoreSession } from './test-support/core-session-start'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { fixtureInventory } from './test-support/daemon-inventory'
import {
  daemonReportHistory,
  inventoryValueItems,
  socketReportLink,
} from './test-support/machine-reports'

const API = 0
const MACHINE = 1
const RENEW = 'credentials.chatgpt-renew'
// The credential sealed by the real renewal fixture in chatgpt-renew-scenarios.ts.
const SECRET = 'FAKE-refresh-token-seeded'
const TRANSCRIPT = 'private-transcript-canary-8456'
const INTERNAL = 'core-test-internal-secret-0123456789abcdef'
const REFUSAL = 'ChatGPT sign-in renewal failed for a passing reason'

async function machineAddress() {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return `127.0.0.1:${port}`
}

async function until(check: () => boolean, what: string) {
  const end = Date.now() + 30_000
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(50)
  }
}

function checkLines(source: string, text: string) {
  for (const [index, line] of text.split('\n').entries()) {
    for (const canary of [SECRET, TRANSCRIPT]) {
      if (line.includes(canary)) throw new Error(`canary in ${source}, line ${index + 1}`)
    }
  }
}

test('pg: no credential or transcript canary reaches any hosted process log', async () => {
  const address = await machineAddress()
  const streams = new Map<string, Buffer[]>()
  const output = (index: number, stream: string) =>
    Buffer.concat(streams.get(`${index}/${stream}`) ?? []).toString()
  const machineLog = () => output(MACHINE, 'stdout') + output(MACHINE, 'stderr')
  let echoed = false
  const provider = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const token = new URLSearchParams(await request.text()).get('refresh_token')
      if (token === SECRET) echoed = true
      // The provider includes the actual token in the error code. After
      // retries the worker logs the failure, including this code.
      return Response.json({ error: `Bearer ${token}` }, { status: 503 })
    },
  })
  try {
    const cluster = await startCoreTestCluster('pg', {
      postgresProcesses: 2,
      roles: { [API]: 'api', [MACHINE]: 'machine,worker' },
      backgroundWorker: { [MACHINE]: 'inline' },
      jobPollMs: 100,
      env: {
        [API]: { PODIUM_INTERNAL_SECRET: INTERNAL },
        [MACHINE]: {
          PODIUM_INTERNAL_SECRET: INTERNAL,
          PODIUM_INTERNAL_LISTEN: address,
          PODIUM_INTERNAL_URL: `http://${address}`,
          PODIUM_CORE_TEST_OPENAI_API: `http://127.0.0.1:${provider.port}`,
        },
      },
      onOutput(index, stream, chunk) {
        const name = `${index}/${stream}`
        const chunks = streams.get(name) ?? []
        chunks.push(chunk)
        streams.set(name, chunks)
      },
    })
    try {
      const client = cluster.client(API)
      const { code } = await client.machines.pairingCode.mutate({ podiumManaged: false })
      const daemon = await cluster.pairDaemon(MACHINE, code)
      const socket = await cluster.connectDaemon(MACHINE, daemon, [
        CAP_MACHINE_COMMANDS_V1,
        CAP_MACHINE_SESSIONS_HELD_V1,
        CAP_MACHINE_REPORTS_V1,
        CAP_MACHINE_QUERIES_V1,
      ])
      const link = socketReportLink(socket)
      const databaseId = `database-${daemon.machineId}`
      const reports = daemonReportHistory(databaseId)
      await reports.attach(link)
      await reports.send(inventoryValueItems(fixtureInventory()))
      const held = await link.waitFor(
        (frame): frame is Extract<ControlMessage, { type: 'machineSessionsHeldRequest' }> =>
          frame.type === 'machineSessionsHeldRequest',
      )
      link.send({
        type: 'machineSessionsHeld',
        requestId: held.requestId,
        sessions: [],
        otherDurableLabels: [],
      })
      const { sessionId } = (await cluster.session(MACHINE, {
        op: 'create',
        machineId: daemon.machineId,
        agentKind: 'codex',
      })) as { sessionId: string }
      await startCoreSession(link, reports, databaseId, sessionId, {
        cmd: 'codex',
        cwd: '/proj',
        agentKind: 'codex',
        geometry: { cols: 80, rows: 24 },
      })

      // The API asks the other process's daemon for this exact transcript.
      const line = { id: 'canary-line', role: 'user', text: TRANSCRIPT }
      const page = { items: [line], head: line.id, tail: line.id, hasMore: false }
      const reading = client.sessions.transcriptRead.query({
        sessionId,
        direction: 'before',
        limit: 50,
      })
      const query = await link.waitFor(
        (frame): frame is Extract<ControlMessage, { type: 'machineQuery' }> =>
          frame.type === 'machineQuery' && frame.kind === 'transcript.read',
      )
      link.send({ type: 'machineQueryAnswer', id: query.id, ok: true, answer: page })
      expect((await reading).items).toContainEqual(line as never)

      await cluster.effectOnce(MACHINE, {
        op: 'seed',
        scenario: RENEW,
        machineId: daemon.machineId,
      })
      await cluster.effectOnce(MACHINE, { op: 'trigger', scenario: `${RENEW}.schedule` })
      await cluster.scheduleTestJob(API, {
        key: 'content',
        payload: { log: 'length probe', logText: TRANSCRIPT },
      })

      const ts = new Date().toISOString()
      const upload = (ns: string) => ({
        ts,
        ns,
        level: 'warn' as const,
        msg: `upload Bearer ${SECRET}`,
        prompt: TRANSCRIPT,
        arbitrary: { path: TRANSCRIPT },
        err: { name: 'Error', message: TRANSCRIPT },
      })
      const origin = { role: 'web', v: '1' }
      const forward = await client.logs.forward.mutate({ origin, records: [upload('web:test')] })
      expect(forward.accepted).toBe(1)
      await client.logs.crash.mutate({
        origin,
        err: { name: 'Error', message: TRANSCRIPT },
        context: { extra: TRANSCRIPT },
        snapshot: [upload('web:crash')],
      })
      link.send({ type: 'daemonLogBatch', records: [upload('daemon:test')] })

      await until(
        () => machineLog().includes(REFUSAL) && machineLog().includes('length probe'),
        'the provider refusal and content probe to be logged',
      )
      expect(echoed).toBe(true)
      expect(
        machineLog()
          .split('\n')
          .find((entry) => entry.includes(REFUSAL)),
      ).toContain('[redacted]')
      expect(
        machineLog()
          .split('\n')
          .find((entry) => entry.includes('length probe')),
      ).toContain(`[${TRANSCRIPT.length} chars]`)

      // stop drains the file queues and waits for both output pipes to close.
      // close removes the state folders, so inspect them in between.
      socket.terminate()
      const stored: Record<string, unknown> = {}
      for (const index of [API, MACHINE]) {
        const dir = (await cluster.workspace(index, { op: 'logDir' })) as string
        await cluster.stop(index)
        expect(output(index, 'stdout').length + output(index, 'stderr').length).toBeGreaterThan(0)
        if (!existsSync(dir)) continue
        for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
          if (!entry.isFile()) continue
          const text = readFileSync(join(entry.parentPath, entry.name), 'utf8')
          checkLines(entry.name, text)
          for (const raw of text.split('\n').filter(Boolean)) {
            const row = JSON.parse(raw)
            if (row.ns) stored[row.ns] = row
            for (const item of row.snapshot ?? []) stored[item.ns] = item
          }
        }
      }
      for (const [source, chunks] of streams) checkLines(source, Buffer.concat(chunks).toString())
      for (const ns of ['web:test', 'daemon:test', 'web:crash']) {
        expect(stored[ns]).toEqual({ ts, ns, level: 'warn', msg: 'upload [redacted]' })
      }
    } finally {
      await cluster.close()
    }
  } finally {
    provider.stop(true)
  }
}, 120_000)
