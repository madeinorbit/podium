/** A committed access change leaves a stop for whichever process next holds the machine. */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { SessionId } from '@podium/model'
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
import { enrollCoreTestMachine } from './test-support/core-test-machine'
import { fixtureInventory } from './test-support/daemon-inventory'
import { daemonReportHistory, inventoryValueItems } from './test-support/machine-reports'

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
  { engine, state: 'disabled' as const, crash: false, offline: false, reenable: false },
  { engine, state: 'removed' as const, crash: false, offline: false, reenable: false },
  { engine, state: 'disabled' as const, crash: true, offline: false, reenable: false },
  { engine, state: 'disabled' as const, crash: false, offline: true, reenable: false },
  { engine, state: 'removed' as const, crash: false, offline: true, reenable: false },
  // POD-7880: enabled again while the disable's stop waits on the daemon for the turn's end.
  { engine, state: 'disabled' as const, crash: false, offline: false, reenable: true },
])

test.each(
  cases,
)('$engine: $state without a machine link (writer crash: $crash, offline: $offline, enabled again: $reenable)', async ({
  engine,
  state,
  crash,
  offline,
  reenable,
}) => {
  const cluster = await startCoreTestCluster(engine, {
    // Both workers can author the stop, independently of where the machine connects.
    postgresProcesses: 3,
    sqliteProcesses: 3,
    roles: { 0: 'api', 1: 'machine,worker', 2: 'machine,worker' },
    backgroundWorker: { 1: 'inline', 2: 'inline' },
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
    const daemon = await enrollCoreTestMachine(cluster, 2)
    await cluster.giveMachineUse(0, member.memberId, daemon.machineId)
    const firstProcess = offline ? 1 : 2
    socket = await cluster.connectDaemon(firstProcess, daemon, CAPS)
    let link = daemonOn(socket)
    const reports = daemonReportHistory('core-test-daemon-db')
    await reports.attach(link)
    await reports.send(inventoryValueItems(fixtureInventory()))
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
          return (await cluster.session(firstProcess, {
            op: 'create',
            machineId: daemon.machineId,
            agentKind: 'shell',
            ownerUserId: member.memberId,
            credentialId: null,
          })) as { sessionId: SessionId }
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
      const row = (await cluster.sessionRow(firstProcess, { op: 'read', sessionId })) as {
        status: string
      }
      return row.status === 'live' ? true : undefined
    })
    if (offline) {
      await new Promise<void>((resolve) => {
        socket!.once('close', () => resolve())
        socket!.close()
      })
    }

    const runs = async () => {
      let total = 0
      for (const index of [1, 2]) {
        for (const runner of (await cluster.jobDiagnostics(index)).runners) {
          if (runner.lane === 'worker') total += runner.kinds[KIND]?.runs ?? 0
        }
      }
      return total
    }

    const started = Date.now()
    await cluster.changeMember(0, {
      op: state === 'removed' ? 'remove' : 'disable',
      memberId: member.memberId,
    })
    // Kill the writer immediately after the membership transaction has returned its commit.
    if (crash) await cluster.kill(0)
    if (offline) {
      // The follow-up finishes while no process has a link. Waiting beyond the former
      // retry delay must not run it again or leave a job waiting for a connection.
      await until('offline follow-up finished', async () =>
        (await cluster.jobRow(2, KIND, member.memberId)) === null ? true : undefined,
      )
      expect(await runs()).toBe(1)
      await delay(1_200)
      expect(await cluster.jobRow(2, KIND, member.memberId)).toBeNull()
      expect(await runs()).toBe(1)

      // Reconnect to a different process than the original link and membership writer.
      socket = await cluster.connectDaemon(2, daemon, CAPS)
      link = daemonOn(socket)
      await reports.attach(link)
      link.send({
        type: 'machineCommandsReceived',
        databaseId: 'core-test-daemon-db',
        epoch: run.epoch,
        mark: run.seq,
      })
      const reconnectHeld = await link.waitFor(
        (frame): frame is Extract<ControlMessage, { type: 'machineSessionsHeldRequest' }> =>
          frame.type === 'machineSessionsHeldRequest',
      )
      link.send({
        type: 'machineSessionsHeld',
        requestId: reconnectHeld.requestId,
        sessions: [],
        otherDurableLabels: [],
      })
    }
    const park = await link
      .waitFor(
        (frame): frame is MachineCommandMessage =>
          frame.type === 'machineCommand' &&
          frame.kind === 'session.park' &&
          (frame.body as { sessionId?: string }).sessionId === sessionId,
        Math.max(1, 5_000 - (Date.now() - started)),
      )
      .catch(async (error: unknown) => {
        const job = await cluster.jobRow(crash ? 2 : 0, KIND, member.memberId).catch(() => 'unread')
        throw new Error(
          `no park for ${sessionId}; job ${JSON.stringify(job)}\n` +
            `api:\n${cluster.output(0)}\nmachine 1:\n${cluster.output(1)}\nmachine 2:\n${cluster.output(2)}`,
          { cause: error },
        )
      })
    link.send({
      type: 'machineCommandsReceived',
      databaseId: 'core-test-daemon-db',
      epoch: park.epoch,
      mark: park.seq,
    })
    // The stop is a saved park with a stop part (POD-7880): a disable lets the turn end first,
    // by a deadline; a removal cuts it. The row says so in every process until it ends.
    const stopPart = (park.body as { stop?: { for?: unknown; afterTurn?: { by?: string } } }).stop
    expect(stopPart?.for).toEqual({ member: member.memberId })
    if (state === 'disabled') expect(typeof stopPart?.afterTurn?.by).toBe('string')
    else expect(stopPart?.afterTurn).toBeUndefined()
    for (const index of crash ? [1, 2] : [0, 1, 2]) {
      await until(`stopping on the row in process ${index}`, async () => {
        const row = (await cluster.sessionRow(index, { op: 'read', sessionId })) as {
          stopping?: { commandId: string; when: string }
        }
        return row.stopping?.commandId === park.id ? true : undefined
      })
    }
    if (reenable) {
      await cluster.changeMember(0, { op: 'enable', memberId: member.memberId })
      // The handed-over stop is cancelled on the daemon, and the row no longer shows it.
      await link.waitFor(
        (frame): frame is Extract<ControlMessage, { type: 'machineCommandCancel' }> =>
          frame.type === 'machineCommandCancel' && frame.id === park.id,
      )
      for (const index of [0, 1, 2]) {
        await until(`no stopping on the row in process ${index}`, async () => {
          const row = (await cluster.sessionRow(index, { op: 'read', sessionId })) as {
            stopping?: unknown
          }
          return row.stopping === undefined ? true : undefined
        })
      }
      await reports.send([
        { kind: 'machineCommandStarted', body: { epoch: park.epoch, id: park.id } },
        {
          kind: 'machineCommandResult',
          body: { epoch: park.epoch, id: park.id, state: 'cancelled' },
        },
      ])
      await delay(300)
      const row = (await cluster.sessionRow(2, { op: 'read', sessionId })) as { status: string }
      expect(row.status).toBe('live')
      const remaining = await cluster.memberCredentialState(2, credential.credentialId)
      expect(remaining.hasSecret).toBe(true)
      return
    }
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
        const row = (await cluster.sessionRow(2, { op: 'read', sessionId })) as { status: string }
        return row.status === 'hibernated' || row.status === 'exited' ? true : undefined
      },
      Math.max(1, 5_000 - (Date.now() - started)),
    )
    expect(Date.now() - started).toBeLessThan(5_000)
    await until('follow-up finished', async () =>
      (await cluster.jobRow(2, KIND, member.memberId)) === null ? true : undefined,
    )
    const remaining = await cluster.memberCredentialState(2, credential.credentialId)
    expect(remaining.hasSecret).toBe(state !== 'removed')
    expect(remaining.record.status).toBe(state === 'removed' ? 'revoked' : 'ok')
    const stops = link.frames.filter(
      (frame) =>
        frame.type === 'machineCommand' &&
        frame.kind === 'session.park' &&
        (frame.body as { sessionId?: string }).sessionId === sessionId,
    )
    expect(stops).toHaveLength(1)
    // The API writer runs no worker; both workers survive its crash.
    expect(await runs()).toBe(1)
  } finally {
    socket?.terminate()
    await cluster.close()
  }
}, 120_000)
