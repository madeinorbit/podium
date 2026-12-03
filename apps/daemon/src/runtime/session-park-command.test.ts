/**
 * A PARK THE SERVER STORED, RUN ON THE DAEMON (POD-7756).
 *
 * The `session.park` kind on its own: it stops holding the session and ends its process with the
 * routine the daemon's hibernation uses, and says whether a process ran. The runner, its store
 * and its restart rules are the machine command tests' (`machine-commands.test.ts`).
 */
import type { SessionId } from '@podium/model'
import type { SessionParkCommandBody } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import type { DaemonContext } from '../control/context'
import { afterOpenParks } from '../control/session'
import type { CommandRunContext } from '../machine-commands/kinds'
import {
  OpenSessionParks,
  type SessionParkCommandDeps,
  sessionParkCommand,
} from './session-park-command'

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

  it('a start of the session waits for its running park, which ends first', async () => {
    const running = new OpenSessionParks()
    const ctx = { openParks: running } as unknown as DaemonContext
    const calls: string[] = []
    let finishEnd!: (ended: boolean) => void
    const deps: SessionParkCommandDeps = {
      holds: () => true,
      release: () => calls.push('release'),
      alive: async () => true,
      endProcess: () => {
        calls.push('end begun')
        return new Promise<boolean>((resolve) => {
          finishEnd = (ended) => {
            calls.push('end done')
            resolve(ended)
          }
        })
      },
      running,
    }
    const park = sessionParkCommand(deps).run(BODY, context())
    await vi.waitFor(() => expect(calls).toContain('end begun'))

    // The wake's start arrives while the park ends the old process.
    afterOpenParks(ctx, SESSION, () => calls.push('start'))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(calls).not.toContain('start')

    finishEnd(true)
    expect(await park).toEqual({ state: 'succeeded', result: { wasRunning: true } })
    await vi.waitFor(() => expect(calls).toContain('start'))
    expect(calls).toEqual(['release', 'end begun', 'end done', 'start'])
    expect(running.has(SESSION)).toBe(false)
  })

  it('a start with no running park of its session goes at once', () => {
    const ctx = { openParks: new OpenSessionParks(() => false) } as unknown as DaemonContext
    const calls: string[] = []
    afterOpenParks(ctx, SESSION, () => calls.push('start'))
    afterOpenParks({} as DaemonContext, SESSION, () => calls.push('start without parks'))
    expect(calls).toEqual(['start', 'start without parks'])
  })

  it('a start waits for a park received but not started, until its cancel ends it', async () => {
    // The wake's cancel travels behind its start: the park is still open in the command store.
    let open = true
    const ctx = {
      openParks: new OpenSessionParks((sessionId) => open && sessionId === SESSION),
    } as unknown as DaemonContext
    const calls: string[] = []
    afterOpenParks(ctx, SESSION, () => calls.push('start'))
    afterOpenParks(ctx, 'another-session' as SessionId, () => calls.push('other start'))
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(calls).toEqual(['other start'])

    open = false // the cancel arrived: the park ended `cancelled` before its start
    await vi.waitFor(() => expect(calls).toEqual(['other start', 'start']))
  })
})
