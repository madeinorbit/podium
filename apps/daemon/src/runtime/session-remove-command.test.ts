/**
 * A DELETED SESSION'S END, RUN ON THE DAEMON (POD-8066).
 *
 * The `session.remove` kind on its own: it stops holding the session, ends its process (a
 * standalone delete also retires its binding; an issue's delete keeps it) and says whether a
 * process ran. Nothing running is a success; a process that does not end within the limit fails
 * `still-running`; a second run (a second delivery, a daemon restart) ends nothing twice. The
 * runner, its store and its restart rules are the machine command tests' (`machine-commands.test.ts`).
 */
import type { SessionId } from '@podium/model'
import type { SessionRemoveCommandBody } from '@podium/protocol/daemon'
import { describe, expect, it } from 'vitest'
import { type CommandRunContext, NO_COMMAND_FILES } from '../machine-commands/kinds'
import { type SessionRemoveCommandDeps, sessionRemoveCommand } from './session-remove-command'

const SESSION = 'session-remove-command' as SessionId
const LABEL = 'podium-session-remove'
const RETIRED_AT = '2026-12-10T12:00:00.000Z'
const ISSUE_DELETE: SessionRemoveCommandBody = { sessionId: SESSION, durableLabel: LABEL }
const STANDALONE: SessionRemoveCommandBody = { ...ISSUE_DELETE, retire: { retiredAt: RETIRED_AT } }

function context(opts: { aborted?: boolean; repeated?: boolean } = {}): CommandRunContext {
  const controller = new AbortController()
  if (opts.aborted) controller.abort()
  return {
    commandId: `remove:${SESSION}:1:m`,
    partition: `session:${SESSION}`,
    signal: controller.signal,
    repeated: opts.repeated ?? false,
    ...NO_COMMAND_FILES,
  }
}

/** A machine with one session: held or not, alive or not; how an end goes. */
function machine(opts: {
  held: boolean
  alive: boolean
  ends: boolean | 'never'
  limitMs?: number
}) {
  const calls: string[] = []
  let held = opts.held
  let alive = opts.alive
  let retired = false
  const end = async (): Promise<boolean> => {
    if (opts.ends === 'never') return await new Promise<boolean>(() => {})
    // Ending a gone process proves nothing: it is not confirmed.
    const confirmed = opts.ends && alive
    if (opts.ends) alive = false
    return confirmed
  }
  const deps: SessionRemoveCommandDeps = {
    holds: () => held,
    release: (sessionId) => {
      calls.push(`release:${sessionId}`)
      held = false
    },
    alive: async () => alive,
    endProcess: async (sessionId, durableLabel) => {
      calls.push(`end:${sessionId}:${durableLabel}`)
      return await end()
    },
    retire: async (sessionId, durableLabel, retiredAt) => {
      calls.push(`retire:${sessionId}:${durableLabel}:${retiredAt}`)
      const ended = await end()
      const first = !retired
      retired = true
      return { ended, retired: first || retired }
    },
    ...(opts.limitMs !== undefined ? { limitMs: opts.limitMs } : {}),
  }
  return { calls, deps, alive: () => alive }
}

describe('the session.remove kind on the daemon', () => {
  it('a standalone delete releases the session, ends its process and retires its binding', async () => {
    const m = machine({ held: true, alive: true, ends: true })
    expect(await sessionRemoveCommand(m.deps).run(STANDALONE, context())).toEqual({
      state: 'succeeded',
      result: { wasRunning: true, retired: true },
    })
    expect(m.calls).toEqual([`release:${SESSION}`, `retire:${SESSION}:${LABEL}:${RETIRED_AT}`])
    expect(m.alive()).toBe(false)
  })

  it("an issue's delete ends the process and keeps the binding", async () => {
    const m = machine({ held: true, alive: true, ends: true })
    expect(await sessionRemoveCommand(m.deps).run(ISSUE_DELETE, context())).toEqual({
      state: 'succeeded',
      result: { wasRunning: true, retired: false },
    })
    expect(m.calls).toEqual([`release:${SESSION}`, `end:${SESSION}:${LABEL}`])
  })

  it('nothing running and nothing held is a success (the park guard)', async () => {
    const m = machine({ held: false, alive: false, ends: true })
    expect(await sessionRemoveCommand(m.deps).run(ISSUE_DELETE, context())).toEqual({
      state: 'succeeded',
      result: { wasRunning: false, retired: false },
    })
  })

  it('delivered twice, or run again after a daemon restart: the process ends once, both succeed', async () => {
    const m = machine({ held: true, alive: true, ends: true })
    const kind = sessionRemoveCommand(m.deps)
    expect(kind.onRestart).toBe('repeat')
    expect(await kind.run(STANDALONE, context())).toMatchObject({ state: 'succeeded' })
    // The second run finds no process and no held row: nothing to end, still a success.
    expect(await kind.run(STANDALONE, context({ repeated: true }))).toEqual({
      state: 'succeeded',
      result: { wasRunning: false, retired: true },
    })
    expect(m.calls.filter((c) => c === `release:${SESSION}`)).toHaveLength(2)
  })

  it('a process that ran and did not confirm its end fails process-not-ended', async () => {
    const m = machine({ held: true, alive: true, ends: false })
    expect(await sessionRemoveCommand(m.deps).run(ISSUE_DELETE, context())).toEqual({
      state: 'failed',
      reason: 'process-not-ended',
      result: { wasRunning: true, retired: false },
    })
  })

  it('a process that does not end within the limit fails still-running (its own limit)', async () => {
    const m = machine({ held: true, alive: true, ends: 'never', limitMs: 20 })
    expect(await sessionRemoveCommand(m.deps).run(STANDALONE, context())).toEqual({
      state: 'failed',
      reason: 'still-running',
      result: { wasRunning: true, retired: false },
    })
  })

  it('an end that throws is not confirmed and does not throw out of the command', async () => {
    const m = machine({ held: true, alive: true, ends: true })
    m.deps.endProcess = async () => {
      throw new Error('reap failed')
    }
    expect(await sessionRemoveCommand(m.deps).run(ISSUE_DELETE, context())).toMatchObject({
      state: 'failed',
      reason: 'process-not-ended',
    })
  })

  it('cancelled before it starts: nothing is released or ended', async () => {
    const m = machine({ held: true, alive: true, ends: true })
    expect(await sessionRemoveCommand(m.deps).run(STANDALONE, context({ aborted: true }))).toEqual({
      state: 'cancelled',
    })
    expect(m.calls).toEqual([])
  })

  it('the body takes no more than the session, its label and the retirement time', () => {
    const { schema } = sessionRemoveCommand(machine({ held: false, alive: false, ends: true }).deps)
    expect(schema.safeParse(STANDALONE).success).toBe(true)
    expect(schema.safeParse({ sessionId: SESSION }).success).toBe(true)
    expect(schema.safeParse({ durableLabel: LABEL }).success).toBe(false)
  })
})
