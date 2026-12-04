/** A committed access change is followed up on the process holding the machine link. */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
  type DaemonMessage,
  type MachineCommandMessage,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { fixtureInventory } from './test-support/daemon-inventory'
import { daemonReportHistory } from './test-support/machine-reports'

const KIND = 'members.access-follow-up'
const CAPS = [CAP_MACHINE_COMMANDS_V1, CAP_MACHINE_SESSIONS_HELD_V1, CAP_MACHINE_REPORTS_V1]

async function until<T>(
  what: string,
  read: () => T | undefined | Promise<T | undefined>,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() >= deadline) throw new Error(`timed out: ${what}`)
    await delay(20)
  }
}

function daemonOn(socket: WebSocket) {
  const frames: ControlMessage[] = []
  const send = (frame: DaemonMessage) => socket.send(JSON.stringify(frame))
  socket.on('message', (raw, binary) => {
    if (binary) return
    const frame = JSON.parse(raw.toString()) as ControlMessage
    frames.push(frame)
  })
  return {
    frames,
    send,
    waitFor<T extends ControlMessage>(
      matches: (frame: ControlMessage) => frame is T,
      timeoutMs = 15_000,
    ) {
      return until('daemon frame', () => frames.find(matches), timeoutMs)
    },
  }
}

const cases = (['sqlite', 'pg'] as const).flatMap((engine) => [
  { engine, state: 'disabled' as const, crash: false },
  { engine, state: 'removed' as const, crash: false },
  { engine, state: 'disabled' as const, crash: true },
])

test.each(
  cases,
)('$engine: $state on a process without the machine link (writer crash: $crash)', async ({
  engine,
  state,
  crash,
}) => {
  const cluster = await startCoreTestCluster(engine, {
    // Both may claim the job; the writer holds no machine link and must yield the stop.
    roles: { 0: 'api,machine,worker', 1: 'api,machine,worker' },
    wakeUpPollMs: 200,
    jobPollMs: 200,
  })
  let socket: WebSocket | undefined
  try {
    const member = await cluster.addMember(0, {
      role: 'member',
      name: 'follow-up-member',
    })
    const credential = await cluster.memberCredential(0, member.memberId)
    const daemon = await cluster.enrollDaemon(1)
    await cluster.giveMachineUse(1, member.memberId, daemon.machineId)
    socket = await cluster.connectDaemon(1, daemon, CAPS)
    const link = daemonOn(socket)
    const reports = daemonReportHistory('core-test-daemon-db')
    await reports.attach(link)
    link.send({
      type: 'inventoryReport',
      machineId: daemon.machineId,
      inventory: fixtureInventory(),
    } as DaemonMessage)
    link.send({
      type: 'machineCommandsReceived',
      databaseId: 'core-test-daemon-db',
      epoch: 0,
      mark: 0,
    })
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

    let creationError: unknown
    const created = await until(
      'member session created',
      async () => {
        try {
          return (await cluster.session(1, {
            op: 'create',
            machineId: daemon.machineId,
            agentKind: 'shell',
            ownerUserId: member.memberId,
            credentialId: null,
          })) as { sessionId: string }
        } catch (error) {
          creationError = error
          return undefined
        }
      },
      15_000,
    ).catch((error: unknown) => {
      throw new Error(`member session creation failed: ${String(creationError)}`, { cause: error })
    })
    const sessionId = created.sessionId
    // Complete the daemon's first start before the access change can ask it to park.
    const run = await link.waitFor(
      (frame): frame is MachineCommandMessage =>
        frame.type === 'machineCommand' &&
        frame.kind === 'session.run' &&
        (frame.body as { sessionId?: string }).sessionId === sessionId,
    )
    link.send({
      type: 'machineCommandsReceived',
      databaseId: 'core-test-daemon-db',
      epoch: run.epoch,
      mark: run.seq,
    })
    expect(
      (
        await reports.send([
          { kind: 'machineCommandStarted', body: { epoch: run.epoch, id: run.id } },
        ])
      ).refused,
    ).toEqual([])
    const requestId = `material-${sessionId}`
    link.send({
      type: 'sessionStartMaterialRequest',
      requestId,
      commandId: run.id,
      sessionId,
      cwd: '/proj',
    })
    expect(
      await link.waitFor(
        (frame): frame is Extract<ControlMessage, { type: 'sessionStartMaterial' }> =>
          frame.type === 'sessionStartMaterial' && frame.requestId === requestId,
      ),
    ).toMatchObject({ ok: true })
    link.send({
      type: 'bind',
      sessionId,
      cmd: 'bash',
      cwd: '/proj',
      agentKind: 'shell',
      geometry: { cols: 80, rows: 24 },
    } as DaemonMessage)
    expect(
      (
        await reports.send([
          {
            kind: 'machineCommandResult',
            body: { epoch: run.epoch, id: run.id, state: 'succeeded', result: { cwd: '/proj' } },
          },
        ])
      ).refused,
    ).toEqual([])
    await until('member session live', async () => {
      const row = (await cluster.sessionRow(1, { op: 'read', sessionId })) as { status: string }
      return row.status === 'live' ? true : undefined
    })
    expect((await cluster.jobDiagnostics(0)).runners.map((runner) => runner.lane)).toContain(
      'machine-link',
    )

    const started = Date.now()
    await cluster.changeMember(0, {
      op: state === 'removed' ? 'remove' : 'disable',
      memberId: member.memberId,
    })
    // Kill the writer immediately after the membership transaction has returned its commit.
    if (crash) await cluster.kill(0)
    const park = await link.waitFor(
      (frame): frame is MachineCommandMessage =>
        frame.type === 'machineCommand' &&
        frame.kind === 'session.park' &&
        (frame.body as { sessionId?: string }).sessionId === sessionId,
      Math.max(1, 5_000 - (Date.now() - started)),
    )
    link.send({
      type: 'machineCommandsReceived',
      databaseId: 'core-test-daemon-db',
      epoch: park.epoch,
      mark: park.seq,
    })
    await reports.send([
      { kind: 'machineCommandStarted', body: { epoch: park.epoch, id: park.id } },
      {
        kind: 'machineCommandResult',
        body: { epoch: park.epoch, id: park.id, state: 'succeeded', result: { wasRunning: true } },
      },
    ])
    await until(
      'session stopped through the other process',
      async () => {
        const row = (await cluster.sessionRow(1, { op: 'read', sessionId })) as { status: string }
        return row.status === 'hibernated' || row.status === 'exited' ? true : undefined
      },
      Math.max(1, 5_000 - (Date.now() - started)),
    )
    expect(Date.now() - started).toBeLessThan(5_000)
    await until('follow-up finished', async () =>
      (await cluster.jobRow(1, KIND, member.memberId)) === null ? true : undefined,
    )
    const remaining = await cluster.memberCredentialState(1, credential.credentialId)
    expect(remaining.hasSecret).toBe(state !== 'removed')
    expect(remaining.record.status).toBe(state === 'removed' ? 'revoked' : 'ok')
    const stops = link.frames.filter(
      (frame) =>
        frame.type === 'machineCommand' &&
        frame.kind === 'session.park' &&
        (frame.body as { sessionId?: string }).sessionId === sessionId,
    )
    expect(stops).toHaveLength(1)
    const runner = (await cluster.jobDiagnostics(1)).runners.find(
      (entry) => entry.lane === 'machine-link',
    )
    expect(runner?.kinds[KIND]?.runs).toBe(1)
  } finally {
    socket?.terminate()
    await cluster.close()
  }
}, 120_000)
