/**
 * A PARK THE SERVER STORED, RUN ON THE DAEMON (POD-7756).
 *
 * The `session.park` kind on its own: it stops holding the session and ends its process with the
 * routine the daemon's hibernation uses, and says whether a process ran. The runner, its store
 * and its restart rules are the machine command tests' (`machine-commands.test.ts`).
 */
import type { AgentState, SessionId } from '@podium/model'
import type { SessionParkCommandBody } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { type CommandRunContext, NO_COMMAND_LINK } from '../machine-commands/kinds'
import { type SessionParkCommandDeps, sessionParkCommand } from './session-park-command'

const SESSION = 'session-park-command' as SessionId
const BODY: SessionParkCommandBody = { sessionId: SESSION, durableLabel: 'podium-session-park' }

function context(opts: { aborted?: boolean; repeated?: boolean } = {}): CommandRunContext {
  const controller = new AbortController()
  if (opts.aborted) controller.abort()
  return {
    commandId: 'park:session-park-command:1',
    partition: `session:${SESSION}`,
    signal: controller.signal,
    repeated: opts.repeated ?? false,
    ...NO_COMMAND_LINK,
  }
}

function machine(opts: { held: boolean; alive: boolean; ends: boolean | Error }) {
  const calls: string[] = []
  let held = opts.held
  let alive = opts.alive
  const deps: SessionParkCommandDeps = {
    holds: () => held,
    release: (sessionId) => {
      calls.push(`release:${sessionId}`)
      held = false
    },
    alive: async () => alive,
    endProcess: async (sessionId, durableLabel) => {
      calls.push(`end:${sessionId}:${durableLabel}`)
      if (opts.ends instanceof Error) throw opts.ends
      if (opts.ends) alive = false
      return opts.ends
    },
  }
  return { calls, deps }
}

describe('the session.park kind on the daemon', () => {
  it('releases the held session, then ends its process under the stored label', async () => {
    const m = machine({ held: true, alive: true, ends: true })
    const outcome = await sessionParkCommand(m.deps).run(BODY, context())
    expect(outcome).toEqual({ state: 'succeeded', result: { wasRunning: true } })
    expect(m.calls).toEqual([`release:${SESSION}`, `end:${SESSION}:podium-session-park`])
  })

  it('a session with no process and no held row is a success, even unconfirmed', async () => {
    const m = machine({ held: false, alive: false, ends: false })
    expect(await sessionParkCommand(m.deps).run(BODY, context())).toEqual({
      state: 'succeeded',
      result: { wasRunning: false },
    })
  })

  it('fails with a reason when a running process does not confirm its end', async () => {
    const m = machine({ held: true, alive: true, ends: false })
    expect(await sessionParkCommand(m.deps).run(BODY, context())).toEqual({
      state: 'failed',
      reason: 'the session’s process did not confirm its end',
      result: { wasRunning: true },
    })
  })

  it('an end that throws fails the command; the held row is released all the same', async () => {
    const m = machine({ held: true, alive: false, ends: new Error('reap failed') })
    expect(await sessionParkCommand(m.deps).run(BODY, context())).toMatchObject({
      state: 'failed',
    })
    expect(m.calls[0]).toBe(`release:${SESSION}`)
  })

  it('a cancel before the start ends nothing', async () => {
    const m = machine({ held: true, alive: true, ends: true })
    expect(await sessionParkCommand(m.deps).run(BODY, context({ aborted: true }))).toEqual({
      state: 'cancelled',
    })
    expect(m.calls).toEqual([])
  })

  it('runs again after a daemon restart: a process already gone is a success', async () => {
    const definition = sessionParkCommand(machine({ held: false, alive: false, ends: true }).deps)
    expect(definition.onRestart).toBe('repeat')
    expect(await definition.run(BODY, context({ repeated: true }))).toEqual({
      state: 'succeeded',
      result: { wasRunning: false },
    })
  })

  it('takes the body the server sends and nothing else', () => {
    const { schema } = sessionParkCommand(machine({ held: false, alive: false, ends: true }).deps)
    expect(schema.safeParse(BODY).success).toBe(true)
    expect(schema.safeParse({ sessionId: SESSION }).success).toBe(false)
  })

  // A wake after a park is a `session.run` command in the same partition (POD-7680): the runner
  // starts it only once the park ended (`machine-commands.test.ts`, "runs one partition in number
  // order one at a time"), so no start waits here.
})

describe('an access stop that lets the turn end (POD-7880)', () => {
  const NOW = Date.parse('2026-12-04T12:00:00.000Z')
  const TURN = '2026-12-04T11:59:00.000Z'
  const stopBody = (byMs: number): SessionParkCommandBody => ({
    ...BODY,
    stop: {
      for: { member: 'member-left' },
      afterTurn: { by: new Date(NOW + byMs).toISOString() },
    },
  })
  const working = { state: 'working', since: TURN, turnStartedAt: TURN } satisfies AgentState
  const idle = { state: 'idle', since: TURN, turnStartedAt: TURN } satisfies AgentState

  function turning(initial: AgentState | undefined) {
    const m = machine({ held: true, alive: true, ends: true })
    let current = initial
    const listeners = new Set<(sessionId: SessionId) => void>()
    const deps: SessionParkCommandDeps = {
      ...m.deps,
      state: () => current,
      onStateChange: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      now: () => NOW,
      processCheckMs: 60_000,
    }
    const report = (state: AgentState) => {
      current = state
      for (const listener of listeners) listener(SESSION)
    }
    return { ...m, deps, report, listeners }
  }

  it('between turns it ends the process at once and says it did not wait', async () => {
    const t = turning(idle)
    expect(await sessionParkCommand(t.deps).run(stopBody(60_000), context())).toEqual({
      state: 'succeeded',
      result: { wasRunning: true },
    })
    expect(t.calls).toEqual([`release:${SESSION}`, `end:${SESSION}:podium-session-park`])
  })

  it('waiting on a person counts as between turns', async () => {
    const t = turning({ state: 'blocked', since: TURN, turnStartedAt: TURN } satisfies AgentState)
    const outcome = await sessionParkCommand(t.deps).run(stopBody(60_000), context())
    expect(outcome).toEqual({ state: 'succeeded', result: { wasRunning: true } })
  })

  it('in a turn it waits for that turn to end, then ends the process', async () => {
    const t = turning(working)
    const running = sessionParkCommand(t.deps).run(stopBody(60_000), context())
    await Promise.resolve()
    expect(t.calls).toEqual([])
    // The activity feed writes times in UTC. An equivalent spelling is still this turn.
    t.report({ ...working, turnStartedAt: new Date(TURN).toISOString().replace('Z', '+00:00') })
    await Promise.resolve()
    expect(t.calls).toEqual([])
    t.report(idle)
    expect(await running).toEqual({
      state: 'succeeded',
      result: { wasRunning: true, waited: 'turn-end' },
    })
    expect(t.calls).toEqual([`release:${SESSION}`, `end:${SESSION}:podium-session-park`])
    expect(t.listeners.size).toBe(0)
  })

  it('a later turn that began does not hold the wait open', async () => {
    const t = turning(working)
    const running = sessionParkCommand(t.deps).run(stopBody(60_000), context())
    await Promise.resolve()
    t.report({
      state: 'working',
      since: TURN,
      turnStartedAt: '2026-12-04T12:00:30.000Z',
    } satisfies AgentState)
    expect(await running).toMatchObject({ result: { waited: 'turn-end' } })
  })

  it('cuts the turn at the deadline', async () => {
    vi.useFakeTimers()
    try {
      const t = turning(working)
      const running = sessionParkCommand(t.deps).run(stopBody(30_000), context())
      await vi.advanceTimersByTimeAsync(30_000)
      expect(await running).toEqual({
        state: 'succeeded',
        result: { wasRunning: true, waited: 'deadline' },
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('a deadline already past ends the process at once (a late or repeated command)', async () => {
    const t = turning(working)
    expect(await sessionParkCommand(t.deps).run(stopBody(-1), context({ repeated: true }))).toEqual(
      { state: 'succeeded', result: { wasRunning: true, waited: 'deadline' } },
    )
  })

  it('a cancel while it waits ends it cancelled and leaves the process alone', async () => {
    const t = turning(working)
    const controller = new AbortController()
    const running = sessionParkCommand(t.deps).run(stopBody(60_000), {
      ...context(),
      signal: controller.signal,
    })
    await Promise.resolve()
    controller.abort()
    expect(await running).toEqual({ state: 'cancelled' })
    expect(t.calls).toEqual([])
  })

  it('a stop with no afterTurn cuts the turn', async () => {
    const t = turning(working)
    const body: SessionParkCommandBody = { ...BODY, stop: { for: { credential: 'cred-1' } } }
    expect(await sessionParkCommand(t.deps).run(body, context())).toEqual({
      state: 'succeeded',
      result: { wasRunning: true },
    })
  })

  it('the schema takes a stop part', () => {
    const { schema } = sessionParkCommand(turning(idle).deps)
    expect(schema.safeParse(stopBody(1)).success).toBe(true)
  })
})
