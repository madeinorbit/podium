/**
 * A SESSION'S MODEL, MODE, COLOUR AND SIGN-IN ACROSS CORE PROCESSES (POD-8002 criterion 5,
 * POD-8003 criterion 4). The daemon
 * reports them as machine report values; the process that holds its link applies them to the
 * session row in the batch's transaction, and keeps nothing of them in memory but the session it
 * loads. So the other process reads them from the database, on both engines. The daemon is
 * played by the test on a raw socket.
 */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_MACHINE_REPORTS_V1,
  type ControlMessage,
  type DaemonMessage,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { openFeedClient, startCoreTestCluster } from './test-support/core-test-cluster'
import { daemonReportHistory } from './test-support/machine-reports'

/** The test's daemon: what the server sent it, and a way to answer. */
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
  return {
    send: (message: DaemonMessage) => socket.send(JSON.stringify(message)),
    async waitFor<T extends ControlMessage>(
      matches: (frame: ControlMessage) => frame is T,
      timeoutMs = 15_000,
    ): Promise<T> {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const found = frames.find(matches)
        if (found) return found
        await delay(25)
      }
      throw new Error(`no matching frame within ${timeoutMs} ms: ${JSON.stringify(frames)}`)
    },
  }
}

interface FactsRow {
  observedModel: string | null
  observedEffort: string | null
  observedMode: string | null
  agentColor: string | null
  effectiveAuth: { method: string; fingerprint?: string; email?: string } | null
  credentialMismatch: unknown
}

test.each([
  'sqlite',
  'pg',
] as const)('%s: model, mode, colour and sign-in applied by the link holder are read from the other process', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  try {
    const holder = cluster.size - 1
    const daemon = await cluster.enrollDaemon(0)
    const sessionId = `core-facts-${engine}`
    await cluster.sessionRow(0, {
      op: 'seed',
      row: { sessionId, machineId: daemon.machineId, status: 'live' },
    })
    const row = async (index: number) =>
      (await cluster.sessionRow(index, { op: 'read', sessionId })) as FactsRow
    const reports = daemonReportHistory(`database-${daemon.machineId}`)
    const socket = await cluster.connectDaemon(holder, daemon, [CAP_MACHINE_REPORTS_V1])
    await reports.attach(daemonOn(socket))

    await reports.send([
      { kind: 'sessionModel', body: { sessionId, model: 'claude-opus-5', effort: 'high' } },
      { kind: 'sessionMode', body: { sessionId, mode: 'plan' } },
      { kind: 'sessionColor', body: { sessionId, color: 'blue' } },
      {
        kind: 'sessionAuth',
        body: {
          sessionId,
          method: 'subscription',
          identity: { fingerprint: 'fp-login', email: 'person@example.com' },
        },
      },
    ])
    const reported = await row(0)
    expect(reported).toMatchObject({
      observedModel: 'claude-opus-5',
      observedEffort: 'high',
      observedMode: 'plan',
      agentColor: 'blue',
      effectiveAuth: {
        method: 'subscription',
        fingerprint: 'fp-login',
        email: 'person@example.com',
      },
    })
    expect(reported.credentialMismatch ?? undefined).toBeUndefined()

    // A later change on the holder is what the other process reads next.
    await reports.send([{ kind: 'sessionModel', body: { sessionId, model: 'claude-fable-5' } }])
    expect(await row(0)).toMatchObject({ observedModel: 'claude-fable-5', observedEffort: 'high' })
    await reports.send([{ kind: 'sessionAuth', body: { sessionId, method: 'unknown' } }])
    expect(await row(0)).toMatchObject({ effectiveAuth: { method: 'unknown' } })
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 150_000)

test.each([
  'sqlite',
  'pg',
] as const)('%s: drafts saved by the machine socket survive its crash and appear in API records', async (engine) => {
  const cluster = await startCoreTestCluster(engine, { roles: { 0: 'api', 1: 'machine,worker' } })
  try {
    const { code } = (await cluster.session(1, { op: 'pairingCode' })) as { code: string }
    const daemon = await cluster.pairDaemon(1, code)
    const sessionId = `draft-roles-${engine}`
    await cluster.sessionRow(0, {
      op: 'seed',
      row: { sessionId, machineId: daemon.machineId, status: 'live' },
    })
    const api = cluster.route(0),
      machine = cluster.route(1)
    // An api process serves no live socket: on the bare path it answers an app that never asked
    // the live directory that it must update (live-directory/bare-path.ts).
    await expect(openFeedClient(api.clientSocketUrl, api.clientHeaders)).rejects.toThrow('426')
    const client = await openFeedClient(machine.clientSocketUrl, machine.clientHeaders)
    client.socket.send(
      JSON.stringify({ type: 'draftEdit', sessionId, baseRev: 0, text: 'durable typing' }),
    )
    expect(await client.frame('sessionDraftChanged')).toMatchObject({
      sessionId,
      rev: 1,
      text: 'durable typing',
    })
    // A real process crash immediately after the acknowledgement: no delayed save remains.
    await cluster.kill(1)
    const response = await fetch(`${api.httpUrl}/sync/bootstrap`, { headers: api.clientHeaders })
    expect(response.status).toBe(200)
    const record = (await response.text())
      .split('\n')
      .find((line) => line.includes(sessionId) && line.includes('"draftUpdatedAt"'))
    expect(record).toBeDefined()
    await cluster.start(1)
    const restarted = cluster.route(1)
    const replay = await openFeedClient(restarted.clientSocketUrl, restarted.clientHeaders)
    expect(await replay.frame('sessionDraftChanged')).toMatchObject({
      sessionId,
      rev: 1,
      text: 'durable typing',
    })
    await replay.close()
  } finally {
    await cluster.close()
  }
}, 150_000)
