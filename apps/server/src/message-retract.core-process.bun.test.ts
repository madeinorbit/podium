/** A committed retract must survive the API process dying before its first external effect. */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  type ControlMessage,
  type MachineCommandMessage,
  SESSION_DELIVER_TEXT_FILE,
} from '@podium/protocol/daemon'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { enrollCoreTestMachine } from './test-support/core-test-machine'
import { daemonReportHistory, socketReportLink } from './test-support/machine-reports'
import { RETRACT_COMMITTED, RETRACT_MESSAGE } from './test-support/message-retract-scenarios'

interface RetractState {
  message: { deliveryStatus: string; retractRequestedAt?: string }
  queued: string[]
  deliveries: { id: string; state: string }[]
  retracts: { id: string; state: string }[]
  cancellations: number
}

const commandWithId =
  (id: string) =>
  (frame: ControlMessage): frame is MachineCommandMessage =>
    frame.type === 'machineCommand' && frame.id === id

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: a queued retract survives a crash immediately after commit`, async () => {
    const cluster = await startCoreTestCluster(engine, {
      sqliteProcesses: 2,
      postgresProcesses: 2,
      roles: { 0: 'api', 1: 'machine' },
      wakeUpPollMs: 250,
    })
    const trigger = (index: number, scenario: string) =>
      cluster.effectOnce(index, { op: 'trigger', scenario })
    const state = async (index: number) =>
      (await trigger(index, 'messages.retract-state')) as RetractState
    try {
      const daemon = await enrollCoreTestMachine(cluster, 1)
      await cluster.effectOnce(0, {
        op: 'seed',
        scenario: 'messages.retract-send',
        machineId: daemon.machineId,
      })
      expect(await trigger(0, 'messages.retract-send')).toEqual({ ok: true, status: 'dispatched' })
      const before = await state(1)
      expect(before).toMatchObject({
        queued: [RETRACT_MESSAGE],
        deliveries: [{ id: `deliver:${RETRACT_MESSAGE}:1`, state: 'waiting' }],
        cancellations: 0,
      })
      await expect(trigger(0, 'messages.retract-rollback')).rejects.toThrow('roll back the retract')
      expect(await state(1)).toEqual(before)

      const pending = trigger(0, 'messages.retract-crash').catch(() => undefined)
      const deadline = Date.now() + 10_000
      while (!cluster.output(0).includes(RETRACT_COMMITTED)) {
        if (Date.now() >= deadline)
          throw new Error(`retract commit not reached: ${cluster.output(0)}`)
        await delay(25)
      }
      // Another process can already see the committed stamp; kill the stopped writer
      // before its old afterCommit callback can run, then reopen it on the same store.
      expect((await state(1)).message.retractRequestedAt).toEqual(expect.any(String))
      await cluster.kill(0)
      await pending
      await cluster.start(0)
      const recovered = await state(1)
      expect(recovered).toMatchObject({
        message: { deliveryStatus: 'cancelled', retractRequestedAt: expect.any(String) },
        queued: [],
        deliveries: [{ id: `deliver:${RETRACT_MESSAGE}:1`, state: 'cancelled' }],
        cancellations: 1,
      })
      expect(await state(0)).toEqual(recovered)
    } finally {
      await cluster.close()
    }
  }, 120_000)

  test(`${engine}: a machine-held retract resumes after the API crashes, and settles once`, async () => {
    const cluster = await startCoreTestCluster(engine, {
      sqliteProcesses: 2,
      postgresProcesses: 2,
      roles: { 0: 'api', 1: 'machine' },
      wakeUpPollMs: 250,
    })
    const trigger = (index: number, scenario: string) =>
      cluster.effectOnce(index, { op: 'trigger', scenario })
    const state = async () => (await trigger(1, 'messages.retract-state')) as RetractState
    const databaseId = 'retract-crash-daemon'
    const reports = daemonReportHistory(databaseId)
    const capabilities = [CAP_MACHINE_COMMANDS_V1, CAP_MACHINE_REPORTS_V1]
    let socket: Awaited<ReturnType<typeof cluster.connectDaemon>> | undefined
    try {
      const daemon = await enrollCoreTestMachine(cluster, 1)
      await cluster.effectOnce(0, {
        op: 'seed',
        scenario: 'messages.retract-send',
        machineId: daemon.machineId,
      })
      await trigger(0, 'messages.retract-send')
      socket = await cluster.connectDaemon(1, daemon, capabilities)
      let link = socketReportLink(socket)
      await reports.attach(link)
      link.send({ type: 'machineCommandsReceived', databaseId, epoch: 0, mark: 0 })
      const delivery = await link.waitFor(commandWithId(`deliver:${RETRACT_MESSAGE}:1`))
      link.send({
        type: 'machineCommandsReceived',
        databaseId,
        epoch: delivery.epoch,
        mark: delivery.seq,
      })
      link.send({
        type: 'machineCommandFileRead',
        requestId: 'retract-text',
        commandId: delivery.id,
        name: SESSION_DELIVER_TEXT_FILE,
        offset: 0,
        length: 65_536,
      })
      const text = await link.waitFor(
        (frame): frame is Extract<ControlMessage, { type: 'machineCommandFileData' }> =>
          frame.type === 'machineCommandFileData' && frame.requestId === 'retract-text',
      )
      expect(text.ok).toBe(true)
      await reports.send([
        {
          kind: 'machineCommandResult',
          body: {
            epoch: delivery.epoch,
            id: delivery.id,
            state: 'succeeded',
            result: {
              receipt: {
                outcome: 'queued',
                position: 1,
                deliveredAs: 'queue',
                at: new Date().toISOString(),
              },
            },
          },
        },
      ])
      // The daemon journal holds the row without typing it; its server connection goes away.
      const journal = new Set([RETRACT_MESSAGE])
      socket.terminate()
      socket = undefined
      const before = await state()
      await expect(trigger(0, 'messages.retract-rollback')).rejects.toThrow('roll back the retract')
      expect(await state()).toEqual(before)

      const pending = trigger(0, 'messages.retract-crash').catch(() => undefined)
      const deadline = Date.now() + 10_000
      while (!cluster.output(0).includes(RETRACT_COMMITTED)) {
        if (Date.now() >= deadline)
          throw new Error(`retract commit not reached: ${cluster.output(0)}`)
        await delay(25)
      }
      await cluster.kill(0)
      await pending
      await cluster.start(0)
      expect(await state()).toMatchObject({
        message: { deliveryStatus: 'dispatched', retractRequestedAt: expect.any(String) },
        queued: [RETRACT_MESSAGE],
        retracts: [{ id: `retract:${RETRACT_MESSAGE}:1`, state: 'waiting' }],
        cancellations: 0,
      })

      socket = await cluster.connectDaemon(1, daemon, capabilities)
      link = socketReportLink(socket)
      await reports.attach(link)
      link.send({
        type: 'machineCommandsReceived',
        databaseId,
        epoch: delivery.epoch,
        mark: delivery.seq,
      })
      const retract = await link.waitFor(commandWithId(`retract:${RETRACT_MESSAGE}:1`))
      expect(retract.kind).toBe('session.retract')
      expect(journal.delete(RETRACT_MESSAGE)).toBe(true)
      link.send({
        type: 'machineCommandsReceived',
        databaseId,
        epoch: retract.epoch,
        mark: retract.seq,
      })
      const result = {
        kind: 'machineCommandResult',
        body: {
          epoch: retract.epoch,
          id: retract.id,
          state: 'succeeded',
          result: { withdrawn: true },
        },
      }
      const saved = await reports.send([result])
      await reports.sendNumbered([{ seq: saved.through, ...result }])
      await reports.send([result])
      const settled = await state()
      expect(settled).toMatchObject({
        message: { deliveryStatus: 'cancelled' },
        queued: [],
        cancellations: 1,
        retracts: [{ id: retract.id, state: 'succeeded' }],
      })
      expect(journal.size).toBe(0)
      expect(await trigger(0, 'messages.retract-state')).toEqual(settled)
    } finally {
      socket?.terminate()
      await cluster.close()
    }
  }, 120_000)

  test(`${engine}: a retract without an enclosing transaction withdraws before it returns`, async () => {
    const cluster = await startCoreTestCluster(engine, {
      sqliteProcesses: 2,
      postgresProcesses: 2,
      roles: { 0: 'api', 1: 'machine' },
    })
    try {
      const daemon = await enrollCoreTestMachine(cluster, 1)
      await cluster.effectOnce(0, {
        op: 'seed',
        scenario: 'messages.retract-send',
        machineId: daemon.machineId,
      })
      const trigger = (scenario: string) => cluster.effectOnce(0, { op: 'trigger', scenario })
      await trigger('messages.retract-send')
      expect(await trigger('messages.retract-cancel')).toMatchObject({
        deliveryStatus: 'cancelled',
      })
      expect(
        await cluster.effectOnce(1, { op: 'trigger', scenario: 'messages.retract-state' }),
      ).toMatchObject({ queued: [], cancellations: 1 })
    } finally {
      await cluster.close()
    }
  }, 120_000)
}
