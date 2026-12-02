/**
 * STOP IS ONE MACHINE COMMAND, AND ITS RECORD ENDS WITH IT (POD-6397, POD-7675).
 *
 * Driven through the REAL composed server (`makeOracle`): `effects.create` with kind
 * `session.interrupt` names the turn, the server hands the fixture daemon one
 * `session.interrupt` machine command, the test answers as the daemon does with one result, and
 * every assertion reads back the effect record and the frames the daemon was sent.
 */

import { mintDeviceId, type SessionId } from '@podium/model'
import type { ControlMessage, MachineCommandMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it } from 'vitest'
import { reportToServer } from '../../test-support/machine-reports'
import { getMachineCommand } from '../machine-commands'
import { appliedReply, envelope, submit } from '../sync-write/outbox-test-support'
import {
  disposeOracles,
  makeOracle,
  type Oracle,
  stateMachineCommandMark,
  waitFor,
} from './oracle-support'
import {
  interruptOutcomeOf,
  SESSION_INTERRUPT_DEADLINE_MS,
  SESSION_INTERRUPT_KIND,
} from './session-interrupt-effect'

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

async function interrupt(o: Oracle, sessionId: SessionId, input: Record<string, unknown>) {
  const id = mintDeviceId('eff_')
  appliedReply(
    await submit(
      o,
      envelope(
        'effects.create',
        { id, kind: SESSION_INTERRUPT_KIND, target: { kind: 'session', id: sessionId }, input },
        `int-${id}`,
      ),
    ),
  )
  return id
}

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

describe('a session.interrupt effect', () => {
  it('hands the machine one command naming the turn, runs as "interrupting", and succeeds on `stopped`', async () => {
    const o = await makeOracle()
    const sessionId = await liveSession(o)

    const id = await interrupt(o, sessionId, { turn: T0 })
    const command = await handedOver(o, sessionId)
    expect(command).toMatchObject({
      id: `effect:${id}`,
      kind: 'session.interrupt',
      partition: `session:${sessionId}`,
      body: { sessionId, turn: T0, waitMs: SESSION_INTERRUPT_DEADLINE_MS },
    })
    await waitFor(
      async () => (await effectOf(o, id))?.stage === 'interrupting',
      'the stop to be asked for',
    )
    expect(await effectOf(o, id)).toMatchObject({ status: 'running', stage: 'interrupting' })

    await result(o, command, 'succeeded', 'stopped')
    expect(await settled(o, id)).toMatchObject({
      status: 'succeeded',
      result: { ended: 'stopped', requested: 'protocol' },
    })
    // Nothing but the one command: no request frame of the old route, no repeat.
    expect(stopCommands(o, sessionId)).toHaveLength(1)
    expect(o.daemon.some((m) => m.type === 'runtimeInterruptRequest')).toBe(false)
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
    await waitFor(
      async () => (await effectOf(o, id))?.stage === 'interrupting',
      'the command to exist',
    )
    // Past the latest start time (five seconds), the machine comes back and states its mark.
    await new Promise((resolve) => setTimeout(resolve, 5_300))
    stateMachineCommandMark(o.reg, machineOf(o), 0)
    expect(await settled(o, id)).toMatchObject({
      status: 'failed',
      error: { code: 'unreachable', message: expect.stringContaining('could not be reached') },
    })
    expect((await getMachineCommand(o.store, `effect:${id}`))?.state).toBe('expired')
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(stopCommands(o, sessionId)).toEqual([])
  }, 20_000)

  it('no result at all: past the record deadline and its grace the record fails with `deadline` and the command is cancelled', async () => {
    // The last bound, brought to just after the command is handed over.
    const o = await makeOracle({ sessionInterruptGraceMs: 500 - SESSION_INTERRUPT_DEADLINE_MS })
    const sessionId = await liveSession(o)
    const id = await interrupt(o, sessionId, { turn: T0 })
    const command = await handedOver(o, sessionId)
    expect(await settled(o, id)).toMatchObject({
      status: 'failed',
      error: { code: 'deadline' },
    })
    await waitFor(() => cancels(o, command.id).length > 0, 'the cancel of the command')
    // The daemon answers the cancel: the record keeps its `deadline`.
    await result(o, command, 'cancelled')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(await effectOf(o, id)).toMatchObject({ status: 'failed', error: { code: 'deadline' } })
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

describe('how a stop record ends for its command', () => {
  const plain = { result: null, cancelRequested: false }
  const retracted = { result: { requested: 'retraction' }, cancelRequested: false }
  const ended = (
    state: 'succeeded' | 'failed' | 'expired' | 'cancelled' | 'unknown',
    judged?: 'already' | 'stopped' | 'refused' | 'deadline',
    reason: string | null = null,
  ) => ({ state, reason, result: judged === undefined ? undefined : { ended: judged } })

  it('maps each daemon result', () => {
    expect(interruptOutcomeOf(ended('succeeded', 'stopped'), plain)).toEqual({
      status: 'succeeded',
      result: { ended: 'stopped', requested: 'protocol' },
    })
    expect(interruptOutcomeOf(ended('succeeded', 'already'), plain)).toEqual({
      status: 'succeeded',
      result: { ended: 'already' },
    })
    expect(interruptOutcomeOf(ended('failed', 'refused', 'not_running'), plain)).toEqual({
      status: 'failed',
      error: { code: 'refused', message: 'not_running' },
    })
    expect(interruptOutcomeOf(ended('failed', 'deadline', 'late'), plain)).toEqual({
      status: 'failed',
      error: { code: 'deadline', message: 'late' },
    })
    expect(interruptOutcomeOf(ended('expired'), plain)).toMatchObject({
      status: 'failed',
      error: { code: 'unreachable' },
    })
  })

  it('a stop that pulled a queued send back succeeded with `retraction` when refused, already over or unreachable', () => {
    const done = { status: 'succeeded', result: { ended: 'requested', requested: 'retraction' } }
    expect(interruptOutcomeOf(ended('failed', 'refused', 'not_running'), retracted)).toEqual(done)
    expect(interruptOutcomeOf(ended('succeeded', 'already'), retracted)).toEqual(done)
    expect(interruptOutcomeOf(ended('expired'), retracted)).toEqual(done)
    // A stop that did stop a turn says so, and one that ran out of time still failed.
    expect(interruptOutcomeOf(ended('succeeded', 'stopped'), retracted)).toMatchObject({
      result: { ended: 'stopped' },
    })
    expect(interruptOutcomeOf(ended('failed', 'deadline', 'late'), retracted)).toMatchObject({
      status: 'failed',
    })
  })

  it('a cancelled command ends the record only for a cancel a person asked for', () => {
    expect(interruptOutcomeOf(ended('cancelled'), plain)).toBeUndefined()
    expect(interruptOutcomeOf(ended('cancelled'), { ...plain, cancelRequested: true })).toEqual({
      status: 'cancelled',
    })
  })
})
