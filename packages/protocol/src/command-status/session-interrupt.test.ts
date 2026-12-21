/**
 * How a stop's record ends for its command (POD-8016): the declaration's `outcome`, which keeps
 * the result shapes and error codes client apps read, and the stop's texts.
 */
import { describe, expect, it } from 'vitest'
import { commandStatusText, STOP_RETRACTED, sessionInterruptStatus } from './index'

const outcome: NonNullable<typeof sessionInterruptStatus.outcome> = (command, record, machine) =>
  sessionInterruptStatus.outcome?.(command, record, machine)
const plain = { result: null, cancelRequested: false }
const retracted = { result: STOP_RETRACTED, cancelRequested: false }
const ended = (
  state: 'succeeded' | 'failed' | 'expired' | 'skipped' | 'cancelled' | 'unknown',
  judged?: 'already' | 'stopped' | 'refused' | 'deadline',
  reason: string | null = null,
) => ({ state, reason, result: judged === undefined ? undefined : { ended: judged } })
const DONE = { status: 'succeeded', result: { ended: 'requested', requested: 'retraction' } }

describe('how a stop record ends for its command', () => {
  it('maps each daemon result to the shapes and codes client apps read', () => {
    expect(outcome(ended('succeeded', 'stopped'), plain)).toEqual({
      status: 'succeeded',
      result: { ended: 'stopped', requested: 'protocol' },
    })
    expect(outcome(ended('succeeded', 'already'), plain)).toEqual({
      status: 'succeeded',
      result: { ended: 'already' },
    })
    expect(outcome(ended('failed', 'refused', 'unsupported: no stop here'), plain)).toEqual({
      status: 'failed',
      error: { code: 'refused', message: 'unsupported: no stop here' },
    })
    expect(outcome(ended('failed', 'deadline', 'late'), plain)).toEqual({
      status: 'failed',
      error: { code: 'deadline', message: 'late' },
    })
    expect(outcome(ended('expired'), plain, 'runner')).toEqual({
      status: 'failed',
      error: {
        code: 'unreachable',
        message:
          'runner could not be reached in time, so the stop was not delivered; it will not be delivered later.',
      },
    })
    expect(outcome(ended('unknown', undefined, 'restarted'), plain, 'runner')).toEqual({
      status: 'unknown',
      error: {
        code: 'lost',
        message: 'runner lost the stop (restarted); it may or may not have happened.',
      },
    })
    expect(outcome(ended('cancelled'), { ...plain, cancelRequested: true })).toEqual({
      status: 'cancelled',
    })
  })

  it('a reason any command can end with reads in its shared words', () => {
    const end = outcome(ended('failed', undefined, 'machine-deleted'), plain, 'runner')
    expect(end).toMatchObject({ status: 'failed', error: { code: 'refused' } })
    expect(end?.error?.message).not.toBe('machine-deleted')
  })

  it('a stop that pulled a queued send back succeeded with `retraction` when refused, skipped, already over or unreachable', () => {
    expect(outcome(ended('failed', 'refused', 'not_running'), retracted)).toEqual(DONE)
    expect(outcome(ended('succeeded', 'already'), retracted)).toEqual(DONE)
    expect(outcome(ended('expired'), retracted)).toEqual(DONE)
    expect(outcome(ended('skipped'), retracted)).toEqual(DONE)
    // A stop that did stop a turn says so, and one that ran out of time still failed.
    expect(outcome(ended('succeeded', 'stopped'), retracted)).toMatchObject({
      result: { ended: 'stopped' },
    })
    expect(outcome(ended('failed', 'deadline', 'late'), retracted)).toMatchObject({
      status: 'failed',
      error: { code: 'deadline' },
    })
  })
})

describe("a stop's texts", () => {
  const text = (
    status: 'pending' | 'running' | 'succeeded' | 'failed',
    more: { result?: unknown; error?: { code: string; message: string }; online?: boolean } = {},
  ) =>
    commandStatusText(sessionInterruptStatus, {
      kind: 'session.interrupt',
      status,
      cancelRequested: false,
      machineName: 'runner',
      ...(more.result === undefined ? {} : { result: more.result }),
      ...(more.error === undefined ? {} : { error: more.error }),
      ...(more.online === undefined ? {} : { machineOnline: more.online }),
    })

  it('reads the shared running line, and says so when the machine went offline', () => {
    expect(text('running').line).toBe('Waiting for the agent to stop')
    expect(text('running', { online: false }).line).toBe(
      'Waiting for the agent to stop; runner is offline',
    )
  })

  it('says what a finished stop did', () => {
    expect(text('succeeded', { result: { ended: 'stopped', requested: 'protocol' } }).line).toBe(
      'Stopped',
    )
    expect(text('succeeded', { result: { ended: 'already' } }).line).toBe(
      'The turn had already ended',
    )
    expect(
      text('succeeded', { result: { ended: 'requested', requested: 'retraction' } }).line,
    ).toBe('The queued message was pulled back')
    expect(text('failed', { error: { code: 'not-running', message: 'not-running' } }).line).toBe(
      'Failed: The session is not running, so there is no turn to stop.',
    )
    expect(text('failed', { error: { code: 'refused', message: 'unsupported' } }).line).toBe(
      'Failed: unsupported',
    )
  })
})
