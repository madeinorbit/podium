import { describe, expect, it } from 'vitest'
import { SERVER_MOVE_ERROR_COPY, serverMoveErrorCopy, serverSwitchCopy } from './server-move'

describe('server-move presenter', () => {
  it('gives every failure code exactly one user sentence', () => {
    expect(Object.keys(SERVER_MOVE_ERROR_COPY).length).toBeGreaterThan(0)
    for (const code of Object.keys(SERVER_MOVE_ERROR_COPY)) {
      const copy = serverMoveErrorCopy(code)
      expect(copy).toBe(SERVER_MOVE_ERROR_COPY[code])
      expect(copy).toMatch(/[.!?]$/)
    }
  })

  it('keeps unknown future errors readable without inventing a meaning', () => {
    expect(serverMoveErrorCopy('future-code', 'A newer server reported a problem.')).toBe(
      'A newer server reported a problem.',
    )
  })

  it('names the version remediation for skew and old-server fallback', () => {
    expect(SERVER_MOVE_ERROR_COPY['target-unsupported']).toBe(
      'Update this machine to the same Podium version as the server first.',
    )
  })
})

it('distinguishes target reachability from a fleet switch failure', () => {
  expect(serverMoveErrorCopy('target-unreachable')).toMatch(
    /address.*not reachable.*required machine/,
  )
  expect(serverMoveErrorCopy('fleet-handoff-failed')).toMatch(/connected machine.*could not switch/)
  expect(serverMoveErrorCopy('target-unreachable')).not.toBe(
    serverMoveErrorCopy('fleet-handoff-failed'),
  )
})

describe('the open switch in plain words (POD-9224)', () => {
  const copy = (newServer: object | undefined, stopped = false, state = 'running') =>
    serverSwitchCopy(
      {
        steps: [{ id: 'cutover', state }],
        details: newServer ? { newServer: { ageMs: 0, ...newServer } } : {},
        awaiting: stopped ? [{ id: 'server-move-recovery' }] : [],
      } as never,
      'Studio',
    )

  it('says nothing before the switch', () => {
    expect(copy({ state: 'starting' }, false, 'pending')).toBeUndefined()
  })

  it('tells a slow start from a silent one, and asks for nothing while it starts', () => {
    const slow = copy({ state: 'starting', runningMs: 240_000, quietMs: 1_000, failedStarts: 0 })
    expect(slow).toMatchObject({ problem: false })
    expect(slow?.known).toMatch(/Studio is starting.*4 minutes/)
    expect(slow?.next).toMatch(/don’t need to do anything/)
    const silent = copy({ state: 'starting', runningMs: 900_000, quietMs: 600_000 })
    expect(silent?.known).toMatch(/no progress for 10 minutes/)
  })

  it('names a failure with its reason and what to do', () => {
    const failed = copy({ state: 'failed', error: 'the port is taken' }, true)
    expect(failed).toMatchObject({ problem: true, reason: 'the port is taken' })
    expect(failed?.next).toMatch(/podium logs server.*Check the new server/)
  })

  it('an unreachable computer needs the button only once this server stopped asking', () => {
    expect(copy({ state: 'unreachable' })?.next).toMatch(/goes on by itself/)
    expect(copy({ state: 'unreachable' }, true)?.next).toMatch(/Check the new server/)
  })

  it('an open switch nothing is known of still says so', () => {
    expect(copy(undefined, true, 'stalled')?.known).toMatch(/does not know whether Studio/)
  })
})
