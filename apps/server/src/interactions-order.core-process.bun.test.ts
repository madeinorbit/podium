/**
 * A SESSION'S ASKS WITH SEPARATE SERVER ROLES (POD-8108). Process 0 has the `api` role, process 1
 * `machine,worker`. The daemon (played by the test on a raw socket) reports agent states to
 * process 1, which stores each and runs its one interaction handler; process 0 reads the open
 * asks from the database and handles no state event (the `session.stateChanged` listener is
 * registered where a state report is stored). The ask is a plan approval: a bound driver owns a
 * session's questions and permissions, not its plan verdict, so the state path opens it.
 */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { AgentRuntimeState } from '@podium/model'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  CAP_SESSION_AGENT_STATE_V1,
  type ControlMessage,
  type DaemonMessage,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { startCoreSession } from './test-support/core-session-start'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { enrollCoreTestMachine } from './test-support/core-test-machine'
import { fixtureInventory } from './test-support/daemon-inventory'
import { daemonReportHistory, inventoryValueItems } from './test-support/machine-reports'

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
    frames,
    send: (message: DaemonMessage) => socket.send(JSON.stringify(message)),
    async waitFor<T extends ControlMessage>(
      matches: (frame: ControlMessage) => frame is T,
      timeoutMs = 15_000,
    ): Promise<T> {
      const until = Date.now() + timeoutMs
      while (Date.now() < until) {
        const found = frames.find(matches)
        if (found) return found
        await delay(25)
      }
      throw new Error(`no matching frame within ${timeoutMs} ms: ${JSON.stringify(frames)}`)
    },
  }
}

const isHeldRequest = (
  frame: ControlMessage,
): frame is Extract<ControlMessage, { type: 'machineSessionsHeldRequest' }> =>
  frame.type === 'machineSessionsHeldRequest'

const CAPS = [
  CAP_MACHINE_COMMANDS_V1,
  CAP_SESSION_AGENT_STATE_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  CAP_MACHINE_REPORTS_V1,
]

const API = 0
const MACHINE = 1

const plan: AgentRuntimeState = {
  phase: 'idle',
  since: '2026-12-12T10:00:05.000Z',
  nativeSubagentCount: 0,
  stateSource: 'hook',
  idle: { kind: 'approval', summary: 'Add the order test' },
}
const working: AgentRuntimeState = {
  phase: 'working',
  since: '2026-12-12T10:00:09.000Z',
  nativeSubagentCount: 0,
  stateSource: 'hook',
}

interface Interactions {
  open: Array<{ kind: string; status: string }>
  handled: number
}

test.each([
  'sqlite',
  'pg',
] as const)('%s: an api process reads the asks a machine process opened and closed, and handles no state', async (engine) => {
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 2,
    sqliteProcesses: 2,
    roles: { [API]: 'api', [MACHINE]: 'machine,worker' },
  })
  try {
    const daemon = await enrollCoreTestMachine(cluster, MACHINE)
    const reports = daemonReportHistory(`database-${daemon.machineId}`)
    const socket = await cluster.connectDaemon(MACHINE, daemon, CAPS)
    const link = daemonOn(socket)
    await reports.attach(link)
    await reports.send(inventoryValueItems(fixtureInventory()))
    link.send({
      type: 'machineSessionsHeld',
      requestId: (await link.waitFor(isHeldRequest)).requestId,
      sessions: [],
      otherDurableLabels: [],
    })
    let created: { sessionId: string } | undefined
    const createBy = Date.now() + 15_000
    while (!created) {
      try {
        created = (await cluster.session(MACHINE, {
          op: 'create',
          machineId: daemon.machineId,
          agentKind: 'claude-code',
        })) as { sessionId: string }
      } catch (error) {
        if (Date.now() > createBy) throw error
        await delay(100)
      }
    }
    const { sessionId } = created
    await startCoreSession(link, reports, `database-${daemon.machineId}`, sessionId, {
      cmd: 'claude',
      cwd: '/proj',
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    })
    const read = async (index: number) =>
      (await cluster.session(index, { op: 'interactions', sessionId })) as Interactions
    const until = async (index: number, done: (seen: Interactions) => boolean) => {
      const by = Date.now() + 15_000
      let seen = await read(index)
      while (!done(seen) && Date.now() < by) {
        await delay(50)
        seen = await read(index)
      }
      return seen
    }

    const stateReport = (state: AgentRuntimeState) => ({
      kind: 'sessionAgentState',
      body: { sessionId, state },
    })
    expect((await reports.send([stateReport(plan)])).refused).toEqual([])
    const asked = await until(API, (seen) => seen.open.length === 1)
    expect(asked.open).toMatchObject([{ kind: 'plan-approval', status: 'asked' }])

    expect((await reports.send([stateReport(working)])).refused).toEqual([])
    expect((await until(API, (seen) => seen.open.length === 0)).open).toEqual([])

    // Both states were handled where they were stored, and nowhere else.
    expect((await read(MACHINE)).handled).toBeGreaterThanOrEqual(2)
    expect((await read(API)).handled).toBe(0)
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 120_000)
