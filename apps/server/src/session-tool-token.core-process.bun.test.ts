/**
 * A session tool token is resolved by any server process (POD-7776, criteria 8 and 9): the
 * process that made it for a start and another one that a later `/mcp` call reaches resolve the
 * same session from the database alone, and so does a process started after the first one died.
 *
 * A start resolved in a process that does not serve the API mounts the server's `/mcp` route too
 * (POD-7901): the deployment's `/mcp` URL is known to every process.
 */
import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { asMutationId } from '@podium/model'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
  type DaemonMessage,
  type MachineCommandMessage,
} from '@podium/protocol/daemon'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { fixtureInventory } from './test-support/daemon-inventory'
import { daemonReportHistory } from './test-support/machine-reports'

test.each([
  'sqlite',
  'pg',
] as const)('%s: a tool token made in one process names its session in another, and after a restart', async (engine) => {
  const cluster = await startCoreTestCluster(engine)
  try {
    const maker = 0
    const other = cluster.size - 1
    expect(other).not.toBe(maker)
    const token = (await cluster.session(maker, {
      op: 'toolToken',
      sessionId: 's-mounted',
    })) as string
    expect(typeof token).toBe('string')
    // The process that did not make the token resolves it.
    expect(await cluster.session(other, { op: 'toolTokenSession', token })).toBe('s-mounted')
    expect(await cluster.session(other, { op: 'toolTokenSession', token: 'forged' })).toBeNull()
    // It derives the same clear text for the session's next start.
    expect(await cluster.session(other, { op: 'toolToken', sessionId: 's-mounted' })).toBe(token)

    // The maker restarts: the token an agent was started with still names the session.
    await cluster.kill(maker)
    await cluster.start(maker)
    expect(await cluster.session(maker, { op: 'toolTokenSession', token })).toBe('s-mounted')
    expect(await cluster.session(maker, { op: 'toolToken', sessionId: 's-mounted' })).toBe(token)
  } finally {
    await cluster.close()
  }
}, 120_000)

const DATABASE_ID = 'core-test-tool-mount-db'
const MCP_URL = 'https://api.example.com/mcp'

test.each([
  'sqlite',
  'pg',
] as const)("%s: a start resolved in a process without the api role mounts the deployment's /mcp route", async (engine) => {
  const cluster = await startCoreTestCluster(engine, {
    // Process 1 holds the daemon's link and serves no API; the deployment names its /mcp URL.
    roles: { 1: 'machine,worker' },
    env: { 1: { PODIUM_MCP_URL: MCP_URL, PODIUM_CORE_TEST_SERVER_MOUNT: '1' } },
  })
  try {
    const daemon = await cluster.enrollDaemon(0)
    const socket = await cluster.connectDaemon(1, daemon, [
      CAP_MACHINE_COMMANDS_V1,
      CAP_MACHINE_SESSIONS_HELD_V1,
      CAP_MACHINE_REPORTS_V1,
    ])
    const frames: ControlMessage[] = []
    socket.on('message', (raw, isBinary) => {
      if (!isBinary) frames.push(JSON.parse(raw.toString()) as ControlMessage)
    })
    const link = {
      send: (message: DaemonMessage) => socket.send(JSON.stringify(message)),
      async waitFor<T extends ControlMessage>(matches: (frame: ControlMessage) => frame is T) {
        const until = Date.now() + 15_000
        while (Date.now() < until) {
          const found = frames.find(matches)
          if (found) return found
          await delay(25)
        }
        throw new Error(`no matching frame: ${JSON.stringify(frames.map((f) => f.type))}`)
      },
    }
    await daemonReportHistory(DATABASE_ID).attach(link)
    link.send({
      type: 'inventoryReport',
      machineId: daemon.machineId,
      inventory: fixtureInventory(),
    } as DaemonMessage)
    link.send({ type: 'machineCommandsReceived', databaseId: DATABASE_ID, epoch: 0, mark: 0 })
    const held = await link.waitFor(
      (frame): frame is Extract<ControlMessage, { type: 'machineSessionsHeldRequest' }> =>
        frame.type === 'machineSessionsHeldRequest',
    )
    link.send({
      type: 'machineSessionsHeld',
      requestId: held.requestId,
      sessions: [],
      otherDurableLabels: [],
    } as DaemonMessage)

    // A parked session asked to run, through the process that serves the API.
    const sessionId = randomUUID()
    await cluster.sessionRow(0, {
      op: 'seed',
      row: {
        sessionId,
        machineId: daemon.machineId,
        status: 'hibernated',
        resume: { kind: 'claude-session', value: 'native-mount' },
      },
    })
    const row = (await cluster.sessionRow(0, { op: 'read', sessionId })) as {
      lifecycle?: { revision: number } | null
    } | null
    const reply = await cluster.client(0).sync.submit.mutate({
      mutationId: asMutationId(`mut_run_${randomUUID()}`),
      command: 'records.session.edit',
      version: 1,
      input: {
        id: sessionId,
        patch: { desired: 'running' },
        expectedRevision: row?.lifecycle?.revision ?? 1,
      },
    })
    expect(reply.outcome).toBe('applied')
    const command = await link.waitFor(
      (frame): frame is MachineCommandMessage =>
        frame.type === 'machineCommand' &&
        frame.kind === 'session.run' &&
        (frame.body as { sessionId?: string }).sessionId === sessionId,
    )

    // The daemon asks the process it is linked to for the start material.
    const requestId = `material-${randomUUID()}`
    link.send({
      type: 'sessionStartMaterialRequest',
      requestId,
      commandId: command.id,
      sessionId,
      cwd: '/core-test',
    } as DaemonMessage)
    const material = await link.waitFor(
      (frame): frame is Extract<ControlMessage, { type: 'sessionStartMaterial' }> =>
        frame.type === 'sessionStartMaterial' && frame.requestId === requestId,
    )
    expect(material.ok).toBe(true)
    const mounts = material.toolMounts ?? []
    expect(mounts.map((mount) => mount.name)).toEqual(['podium'])
    const [mount] = mounts
    if (!mount) throw new Error('no mount')
    // The deployment's URL, with the workspace a hosted server names on a call to itself.
    const url = new URL(mount.url)
    expect(`${url.origin}${url.pathname}`).toBe(MCP_URL)
    expect(url.searchParams.get('workspace')).toBe(SELF_HOSTED_WORKSPACE_ID)
    // The token names the session at the process that serves the route.
    const token = mount.headers.authorization?.replace(/^Bearer /, '') ?? ''
    expect(await cluster.session(0, { op: 'toolTokenSession', token })).toBe(sessionId)
    socket.terminate()
  } finally {
    await cluster.close()
  }
}, 120_000)
