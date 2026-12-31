/**
 * STOP IS ONE MACHINE COMMAND, AND ITS RECORD ENDS WITH IT (POD-6397, POD-7675, POD-8016).
 *
 * Driven through the REAL composed server (`makeOracle`): `effects.create` with kind
 * `session.interrupt` stores the record and its command in one unit of work (the kind's
 * `request`, on rows), the server hands the fixture daemon the command, the test answers as the
 * daemon does with one result, and every assertion reads back the effect record, the queue and
 * the frames the daemon was sent. No server timer ends a stop: only its command does. How each
 * command end maps to the record is `sessionInterruptStatus.outcome`, tested in the protocol.
 */

import {
  asSessionId,
  asThreadId,
  asUserId,
  firstAdminMemberId,
  mintDeviceId,
  SESSION_INTERRUPT_KIND,
  type SessionId,
} from '@podium/model'
import type { ControlMessage, MachineCommandMessage } from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { reportToServer } from '../../test-support/machine-reports'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { commandIdOfEffect, effectIdOfCommand, getMachineCommand } from '../machine-commands'
import { appliedReply, envelope, submit } from '../sync-write/outbox-test-support'
import { SESSION_RETRACT_KIND } from './deliver-command'
import { createInterruptCommand, SESSION_INTERRUPT_DEADLINE_MS } from './interrupt-command'
import {
  disposeOracles,
  makeOracle,
  type Oracle,
  stateMachineCommandMark,
  waitFor,
} from './oracle-support'

afterEach(() => disposeOracles())

const machineOf = (o: Oracle) => o.reg.sessionStore.hostMachine!.id

const stopCommands = (o: Oracle, sessionId: SessionId) =>
  o.daemon.filter(
    (m): m is MachineCommandMessage =>
      m.type === 'machineCommand' &&
      m.kind === 'session.interrupt' &&
      (m.body as { sessionId?: string }).sessionId === sessionId,
  )

const cancels = (o: Oracle, id: string) =>
  o.daemon.filter(
    (m): m is Extract<ControlMessage, { type: 'machineCommandCancel' }> =>
      m.type === 'machineCommandCancel' && m.id === id,
  )

const effectOf = async (o: Oracle, id: string) => await o.store.effects.get(id)

async function settled(o: Oracle, id: string) {
  await waitFor(async () => {
    const status = (await effectOf(o, id))?.status
    return status !== undefined && status !== 'pending' && status !== 'running'
  }, `effect ${id} to settle`)
  return await effectOf(o, id)
}

/** A live claude-code session, bound on the oracle's daemon. */
async function liveSession(o: Oracle): Promise<SessionId> {
  const { sessionId } = await o.call.sessions.create({ agentKind: 'claude-code', cwd: '/p' })
  await o.reg.gateway.routeDaemonFrame(machineOf(o), {
    type: 'bind',
    sessionId,
    cmd: 'claude',
    cwd: '/p',
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  })
  return sessionId
}

/** A person presses Stop: the reply to their `effects.create`. */
async function press(o: Oracle, sessionId: SessionId, input: Record<string, unknown>) {
  const id = mintDeviceId('eff_')
  const reply = await submit(
    o,
    envelope(
      'effects.create',
      { id, kind: SESSION_INTERRUPT_KIND, target: { kind: 'session', id: sessionId }, input },
      `int-${id}`,
    ),
  )
  return { id, reply }
}

async function interrupt(o: Oracle, sessionId: SessionId, input: Record<string, unknown>) {
  const { id, reply } = await press(o, sessionId, input)
  appliedReply(reply)
  return id
}

/** A person cancels the stop's record. */
async function cancel(o: Oracle, id: string) {
  appliedReply(await submit(o, envelope('effects.cancel', { id }, `cancel-${id}`)))
}

/** The daemon states it started the command, as a real one does before its result. */
async function started(o: Oracle, command: MachineCommandMessage) {
  const refusal = await reportToServer(o.reg, machineOf(o), 'machineCommandStarted', {
    epoch: command.epoch,
    id: command.id,
  })
  expect(refusal).toBeUndefined()
}

let rowSeq = 0
/** A send queued for the session; `held`: a machine had it (a retract must ask for it back). */
async function queued(o: Oracle, sessionId: SessionId, held = false): Promise<string> {
  const id = `row-stop-${++rowSeq}`
  await o.store.sync.enqueueMessage({ id, sessionId, text: 'next', queuedAt: rowSeq })
  if (held) await o.store.sync.bumpQueuedAttempts(id)
  return id
}
const queuedIds = async (o: Oracle, sessionId: SessionId) =>
  (await o.store.sync.listQueuedMessages(sessionId)).map((row) => row.id)

/** The stop's machine command, once the server handed it over. */
async function handedOver(o: Oracle, sessionId: SessionId): Promise<MachineCommandMessage> {
  await waitFor(() => stopCommands(o, sessionId).length > 0, 'the stop command')
  // biome-ignore lint/style/noNonNullAssertion: waited for above.
  return stopCommands(o, sessionId).at(-1)!
}

/** The daemon reports the command's one result, as a real one does: a machine report. */
async function result(
  o: Oracle,
  command: MachineCommandMessage,
  state: 'succeeded' | 'failed' | 'cancelled',
  ended?: 'already' | 'stopped' | 'refused' | 'deadline',
  reason?: string,
) {
  const refusal = await reportToServer(o.reg, machineOf(o), 'machineCommandResult', {
    epoch: command.epoch,
    id: command.id,
    state,
    ...(reason !== undefined ? { reason } : {}),
    ...(ended !== undefined ? { result: { ended } } : {}),
  })
  expect(refusal).toBeUndefined()
}

const T0 = '2026-11-05T10:00:00.000Z'

describe('a session.interrupt record', () => {
  it('hands the machine one command naming the turn, runs once started, and succeeds on `stopped`', async () => {
    const o = await makeOracle()
    const sessionId = await liveSession(o)

    const id = await interrupt(o, sessionId, { turn: T0 })
    const command = await handedOver(o, sessionId)
    expect(command).toMatchObject({
      id: `effect:${id}`,
      kind: 'session.interrupt',
      partition: `session-stop:${sessionId}`,
      body: { sessionId, turn: T0, waitMs: SESSION_INTERRUPT_DEADLINE_MS },
    })
    await started(o, command)
    await waitFor(async () => (await effectOf(o, id))?.status === 'running', 'the stop to run')

    await result(o, command, 'succeeded', 'stopped')
    expect(await settled(o, id)).toMatchObject({
      status: 'succeeded',
      result: { ended: 'stopped', requested: 'protocol' },
    })
    // Nothing but the one command, no repeat, and no key typed at the terminal (POD-2792).
    expect(stopCommands(o, sessionId)).toHaveLength(1)
    expect(o.daemon.filter((m) => m.type === 'input')).toEqual([])
  })

  it('a turn the daemon says is over succeeds as already ended', async () => {
    const o = await makeOracle()
    const sessionId = await liveSession(o)
    const id = await interrupt(o, sessionId, { turn: T0 })
    await result(o, await handedOver(o, sessionId), 'succeeded', 'already')
    expect(await settled(o, id)).toMatchObject({
      status: 'succeeded',
      result: { ended: 'already' },
    })
  })

  it("a refused stop fails with code `refused` and the driver's own reason", async () => {
    const o = await makeOracle()
    const sessionId = await liveSession(o)
    const id = await interrupt(o, sessionId, { turn: T0 })
    await result(
      o,
      await handedOver(o, sessionId),
      'failed',
      'refused',
      'unsupported: no stop here',
    )
    expect(await settled(o, id)).toMatchObject({
      status: 'failed',
      error: { code: 'refused', message: 'unsupported: no stop here' },
    })
  })

  it('the agent does not stop: the daemon reports `deadline`, and the record fails with code `deadline`', async () => {
    const o = await makeOracle()
    const sessionId = await liveSession(o)
    const id = await interrupt(o, sessionId, { turn: T0 })
    await result(
      o,
      await handedOver(o, sessionId),
      'failed',
      'deadline',
      'The agent did not stop within 30 s.',
    )
    expect(await settled(o, id)).toMatchObject({
      status: 'failed',
      error: { code: 'deadline', message: 'The agent did not stop within 30 s.' },
    })
  })

  it('a machine offline past the latest start: the command expires, is never handed over, and the record says the machine could not be reached', async () => {
    const o = await makeOracle({ machineCommandMark: false })
    const sessionId = await liveSession(o)
    const id = await interrupt(o, sessionId, { turn: T0 })
    expect(await getMachineCommand(o.store, commandIdOfEffect(id))).toBeDefined()
    expect(await effectOf(o, id)).toMatchObject({ status: 'pending' })
    // Past the latest start time (five seconds), the machine comes back and states its mark.
    await new Promise((resolve) => setTimeout(resolve, 5_300))
    stateMachineCommandMark(o.reg, machineOf(o), 0)
    expect(await settled(o, id)).toMatchObject({
      status: 'failed',
      error: { code: 'unreachable', message: expect.stringContaining('could not be reached') },
    })
    expect((await getMachineCommand(o.store, commandIdOfEffect(id)))?.state).toBe('expired')
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(stopCommands(o, sessionId)).toEqual([])
  }, 20_000)

  it('a machine that took the stop and went offline: the record stays running, no server timer fails it, and it can be cancelled', async () => {
    const o = await makeOracle()
    const sessionId = await liveSession(o)
    const id = await interrupt(o, sessionId, { turn: T0 })
    const command = await handedOver(o, sessionId)
    await started(o, command)
    await waitFor(async () => (await effectOf(o, id))?.status === 'running', 'the stop to run')
    o.reg.gateway.detachDaemon(machineOf(o))
    // Longer than the old start bound; the server holds no timer for a stop.
    await new Promise((resolve) => setTimeout(resolve, 5_300))
    expect(await effectOf(o, id)).toMatchObject({ status: 'running' })

    // A person cancels: the record says so at once and ends when the machine answers.
    await cancel(o, id)
    expect(await effectOf(o, id)).toMatchObject({ status: 'running', cancelRequested: true })
    await result(o, command, 'cancelled')
    expect(await settled(o, id)).toMatchObject({ status: 'cancelled' })
  }, 20_000)

  it("the machine's result after it reconnects settles the record", async () => {
    const o = await makeOracle()
    const sessionId = await liveSession(o)
    const id = await interrupt(o, sessionId, { turn: T0 })
    const command = await handedOver(o, sessionId)
    await started(o, command)
    o.reg.gateway.detachDaemon(machineOf(o))
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(await effectOf(o, id)).toMatchObject({ status: 'running' })
    await result(o, command, 'succeeded', 'stopped')
    expect(await settled(o, id)).toMatchObject({
      status: 'succeeded',
      result: { ended: 'stopped', requested: 'protocol' },
    })
  })

  it('sessions.interrupt answers its old shape through a session.interrupt record', async () => {
    const o = await makeOracle()
    const sessionId = await liveSession(o)

    const answer = o.call.sessions.interrupt({ sessionId })
    const command = await handedOver(o, sessionId)
    // A stop that names no turn: the daemon takes whatever turn runs.
    expect((command.body as { turn?: string }).turn).toBeUndefined()
    await result(o, command, 'succeeded', 'stopped')

    expect(await answer).toEqual({ ok: true, requested: 'protocol' })
  })

  it('sessions.interrupt for a turn that is over answers the old refusal', async () => {
    const o = await makeOracle()
    const sessionId = await liveSession(o)
    const answer = o.call.sessions.interrupt({ sessionId })
    await result(o, await handedOver(o, sessionId), 'succeeded', 'already')
    expect(await answer).toEqual({ ok: false, reason: 'no turn is running' })
  })
})

describe("the stop's work on rows, in the create's unit of work", () => {
  it('a queued send no machine holds is gone when the record exists, and the record says so', async () => {
    const o = await makeOracle({ machineCommandMark: false })
    const sessionId = await liveSession(o)
    const rowId = await queued(o, sessionId)

    const id = await interrupt(o, sessionId, {})
    expect(await queuedIds(o, sessionId)).not.toContain(rowId)
    expect(await effectOf(o, id)).toMatchObject({
      status: 'pending',
      result: { requested: 'retraction' },
    })
    // Its command still asks the daemon to stop whatever turn runs; none does.
    stateMachineCommandMark(o.reg, machineOf(o), 0)
    await result(o, await handedOver(o, sessionId), 'failed', 'refused', 'not_running')
    expect(await settled(o, id)).toMatchObject({
      status: 'succeeded',
      result: { ended: 'requested', requested: 'retraction' },
    })
  })

  it('a queued send a machine holds is asked back by a `session.retract`, in the same unit of work', async () => {
    const o = await makeOracle({ machineCommandMark: false })
    const sessionId = await liveSession(o)
    const rowId = await queued(o, sessionId, true)

    const id = await interrupt(o, sessionId, {})
    // The row stays until the machine's retract answers; it is marked as being withdrawn.
    const [row] = await o.store.sync.listQueuedMessages(sessionId)
    expect(row).toMatchObject({ id: rowId })
    const retracts = await o.store.machineCommands.ofKindInPartitionWithIdPrefix(
      `session:${sessionId}`,
      SESSION_RETRACT_KIND,
      '',
    )
    expect(
      retracts.map((command) => (JSON.parse(command.bodyJson) as { rowId?: string }).rowId),
    ).toEqual([rowId])
    // The stop itself did not pull it back yet: its record does not say so.
    expect((await effectOf(o, id))?.result ?? null).toBeNull()
  })

  describe('the message just sent (POD-9602)', () => {
    /** A message to the session in the ledger; `row`: also queued, and its machine had it. */
    async function message(o: Oracle, sessionId: SessionId, by: 'me' | 'another', row: boolean) {
      const id = `msg_stop_${++rowSeq}`
      const me = firstAdminMemberId()
      const user = by === 'me' ? me : asUserId('mem_another')
      await o.store.messages.addMessage(fixtureWriteScope(), {
        id,
        threadId: asThreadId(id),
        inReplyTo: null,
        fromKind: 'operator',
        fromSession: null,
        fromIssue: null,
        attribution: { actor: { kind: 'user', id: user }, onBehalfOf: user },
        toKind: 'session',
        toId: sessionId,
        kind: 'message',
        urgency: 'next-turn',
        lifecycle: 'wait',
        body: 'stop this',
        expiresAt: null,
        createdAt: T0,
        deliveryStatus: 'stored',
        deliveredAt: null,
        deliveredTo: null,
        ackedBy: null,
        hop: 0,
        clampedFrom: null,
        remindedAt: null,
        expectsResponse: false,
      })
      await o.store.messages.markDispatched(fixtureWriteScope(), id, sessionId, T0)
      await o.store.messages.markTyping(fixtureWriteScope(), id)
      if (row) {
        await o.store.sync.enqueueMessage({
          id,
          sessionId,
          text: 'stop this',
          queuedAt: rowSeq,
          sourceMessageId: id,
        })
        await o.store.sync.bumpQueuedAttempts(id)
      }
      return id
    }
    const bodyOf = async (o: Oracle, id: string) =>
      (await getMachineCommand(o.store, commandIdOfEffect(id)))?.body

    it('goes to the machine with the stop, and whether the server still queues it', async () => {
      const o = await makeOracle({ machineCommandMark: false })
      const sessionId = await liveSession(o)
      const running = await message(o, sessionId, 'me', false)
      const first = await interrupt(o, sessionId, { turn: T0, messageId: running })
      expect(await bodyOf(o, first)).toMatchObject({ turn: T0, rowId: running })
      expect(await bodyOf(o, first)).not.toHaveProperty('queued')

      const held = await message(o, sessionId, 'me', true)
      const second = await interrupt(o, sessionId, { turn: T0, messageId: held })
      expect(await bodyOf(o, second)).toMatchObject({ turn: T0, rowId: held, queued: true })
    })

    it("another person's message is not named: the turn it opened is not this person's", async () => {
      const o = await makeOracle({ machineCommandMark: false })
      const sessionId = await liveSession(o)
      const theirs = await message(o, sessionId, 'another', false)
      const id = await interrupt(o, sessionId, { turn: T0, messageId: theirs })
      expect(await bodyOf(o, id)).toMatchObject({ turn: T0 })
      expect(await bodyOf(o, id)).not.toHaveProperty('rowId')
    })
  })

  it('a stop for a named turn leaves the queue alone: its head may be the next turn', async () => {
    const o = await makeOracle({ machineCommandMark: false })
    const sessionId = await liveSession(o)
    const rowId = await queued(o, sessionId)
    await interrupt(o, sessionId, { turn: T0 })
    expect(await queuedIds(o, sessionId)).toEqual([rowId])
  })

  it('a session that is not running: refused, unless a send was pulled back, which is the whole stop', async () => {
    const o = await makeOracle()
    const sessionId = await liveSession(o)
    // Its row says it is not running (a stop reads rows only).
    const row = await o.store.sessions.getSession(asSessionId(sessionId))
    if (!row) throw new Error('no session row')
    await seedSessionRow(o.store, fixtureWriteScope(), { ...row, status: 'hibernated' })
    const refused = await press(o, sessionId, {})
    expect(refused.reply).toMatchObject({ outcome: 'rejected' })
    expect(await effectOf(o, refused.id)).toBeUndefined()

    const rowId = await queued(o, sessionId)
    const id = await interrupt(o, sessionId, {})
    expect(await queuedIds(o, sessionId)).not.toContain(rowId)
    expect(await effectOf(o, id)).toMatchObject({
      status: 'succeeded',
      result: { ended: 'requested', requested: 'retraction' },
    })
    expect(await getMachineCommand(o.store, commandIdOfEffect(id))).toBeUndefined()
  })

  it('a shell: the same command, which its daemon ends once it typed the abort key; the server types nothing', async () => {
    const o = await makeOracle()
    const { sessionId } = await o.call.sessions.create({ agentKind: 'shell', cwd: '/p' })
    await o.reg.gateway.routeDaemonFrame(machineOf(o), {
      type: 'bind',
      sessionId,
      cmd: 'bash',
      cwd: '/p',
      agentKind: 'shell',
      geometry: { cols: 80, rows: 24 },
    })
    const id = await interrupt(o, sessionId, {})
    const command = await handedOver(o, sessionId)
    expect(command).toMatchObject({ id: `effect:${id}`, body: { sessionId } })
    expect(o.daemon.filter((m) => m.type === 'input')).toEqual([])
    await result(o, command, 'succeeded', 'stopped')
    expect(await settled(o, id)).toMatchObject({
      status: 'succeeded',
      result: { ended: 'stopped' },
    })
  })
})

describe('two stops of one session', () => {
  it('pressed together: one stop runs, the older is cancelled, no row is withdrawn twice and neither press is refused', async () => {
    const o = await makeOracle({ machineCommandMark: false })
    const sessionId = await liveSession(o)
    const rowId = await queued(o, sessionId)

    const [first, second] = await Promise.all([press(o, sessionId, {}), press(o, sessionId, {})])
    appliedReply(first.reply)
    appliedReply(second.reply)
    expect(await queuedIds(o, sessionId)).not.toContain(rowId)
    const records = [await effectOf(o, first.id), await effectOf(o, second.id)]
    // Exactly one pulled the row back, and exactly one stop is still to run.
    expect(
      records.filter((r) => (r?.result as { requested?: string } | null)?.requested),
    ).toHaveLength(1)
    expect(records.filter((r) => r?.status === 'pending')).toHaveLength(1)
    expect(records.filter((r) => r?.status === 'cancelled')).toHaveLength(1)
    const open = await o.store.machineCommands.openAllOfKindInPartition(
      `session-stop:${sessionId}`,
      SESSION_INTERRUPT_KIND,
    )
    expect(open).toHaveLength(1)
  })

  it('a second press while the first runs on the machine: the first is cancelled there and the second runs', async () => {
    const o = await makeOracle()
    const sessionId = await liveSession(o)
    const first = await interrupt(o, sessionId, { turn: T0 })
    const firstCommand = await handedOver(o, sessionId)
    await started(o, firstCommand)
    const second = await interrupt(o, sessionId, { turn: T0 })
    // The cancel reaches the machine, which ends the first stop `cancelled` (the fixture daemon
    // answers a cancel of a command it has not run).
    await waitFor(() => cancels(o, firstCommand.id).length > 0, 'the cancel of the first stop')
    expect(await settled(o, first)).toMatchObject({ status: 'cancelled', cancelRequested: true })
    const secondCommand = await handedOver(o, sessionId)
    expect(secondCommand.id).toBe(commandIdOfEffect(second))
    await result(o, secondCommand, 'succeeded', 'stopped')
    expect(await settled(o, second)).toMatchObject({ status: 'succeeded' })
  })
})

describe('a stop no person asked for', () => {
  it('an access stop is a command by its own id, with no record', async () => {
    const o = await makeOracle()
    const sessionId = await liveSession(o)
    const command = await createInterruptCommand(o.store, {
      sessionId: asSessionId(sessionId),
      machineId: machineOf(o),
    })
    expect(command.id).toMatch(/^interrupt:/)
    expect(effectIdOfCommand(command.id)).toBeUndefined()
    expect(
      await o.store.effects.listCommandRecords({ target: { kind: 'session', id: sessionId } }, 10),
    ).toEqual([])
  })
})
