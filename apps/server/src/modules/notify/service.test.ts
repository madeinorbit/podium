import { type AgentRuntimeState, asSessionId, asUserId } from '@podium/model'
import { PodiumSettings } from '@podium/runtime'
import { describe, expect, it, vi } from 'vitest'
import { EventBus } from '../bus'
import { type NotifyDeps, NotifyService, type SessionNoticeInfo } from './service'

const NOW = Date.parse('2026-09-06T09:00:00.000Z')
const OWNER = asUserId('owner')

const info = (): SessionNoticeInfo => ({
  sessionId: asSessionId('s1'),
  status: 'live',
  name: 'podium / keyboard',
  title: 'keyboard',
  cwd: '/repo',
  agentKind: 'claude-code',
})

const state = (phase: AgentRuntimeState['phase']): AgentRuntimeState => ({
  phase,
  since: new Date(NOW).toISOString(),
  nativeSubagentCount: 0,
})

/** Every port resolves, the way the real ones do — a synchronous fake would
 *  satisfy the un-awaited spelling too and so could not fail on a dropped await. */
function harness(input: { cwd?: string } = {}) {
  const web: Array<{ title?: string }> = []
  const settings = PodiumSettings.parse({
    notifications: { web: true, ntfyTopic: '' },
  })
  const deps: NotifyDeps = {
    getSettings: async () => settings,
    appendEvent: () => {},
    now: () => NOW,
    clients: () => [
      {
        visible: false,
        send: (msg) => {
          if (msg.type === 'attentionEvent') web.push(msg)
        },
      },
    ],
    sessionInfo: () => (input.cwd ? { ...info(), name: '', title: '', cwd: input.cwd } : info()),
    sessionStates: async () => [],
  }
  const bus = new EventBus()
  const pushers = {
    ntfy: () => {},
  }
  const service = new NotifyService(deps, pushers, bus)
  return { service, bus, deps, web }
}

/** The bus schedules listeners; it does not await them. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

describe('stopped sessions do not produce phase notices (POD-4992)', () => {
  it.each([
    'hibernated',
    'exited',
  ] as const)('ignores a state change whose session is already %s when the bus delivers it', async (status) => {
    const h = harness()
    const appendEvent = vi.fn()
    h.deps.appendEvent = appendEvent
    h.deps.sessionInfo = () => ({ ...info(), status })
    await h.bus.emitDurable('session.stateRecorded', {
      ...info(),
      status,
      ownerUserId: OWNER,
      prev: state('working'),
      next: { ...state('idle'), idle: { kind: 'done' } },
    })
    await h.bus.emitSettled('session.stateChanged', {
      sessionId: asSessionId('s1'),
      ownerUserId: OWNER,
      prev: state('working'),
      next: { ...state('idle'), idle: { kind: 'done' } },
    })
    expect(appendEvent).not.toHaveBeenCalled()
    expect(h.web).toEqual([])
  })

  it('records a live terminal phase with its producer and session status', async () => {
    const h = harness()
    const appendEvent = vi.fn()
    h.deps.appendEvent = appendEvent
    await h.bus.emitDurable('session.stateRecorded', {
      ...info(),
      ownerUserId: OWNER,
      prev: state('working'),
      next: { ...state('idle'), idle: { kind: 'done' } },
    })
    expect(appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'session.phase',
        subject: 's1',
        payload: expect.objectContaining({
          producer: 'notify.session.stateRecorded',
          sessionStatus: 'live',
          phase: 'idle',
          verdict: 'done',
        }),
      }),
    )
    expect(h.web).toEqual([])
  })

  it('awaits an asynchronous observational failure without producing a live notice', async () => {
    const h = harness()
    let completed = false
    h.deps.appendEvent = async () => {
      await Promise.resolve()
      completed = true
      throw new Error('event store unavailable')
    }
    await expect(
      h.bus.emitDurable('session.stateRecorded', {
        ...info(),
        ownerUserId: OWNER,
        prev: state('working'),
        next: state('needs_user'),
      }),
    ).resolves.toBeUndefined()
    expect(completed).toBe(true)
    expect(h.web).toEqual([])
  })
})

it.each([
  '/src/podium',
  'C:\\src\\podium',
])('machine paths: notification title from %s', async (cwd) => {
  const h = harness({ cwd })
  h.bus.emit('session.stateChanged', {
    sessionId: asSessionId('s1'),
    ownerUserId: OWNER,
    prev: state('working'),
    next: state('needs_user'),
  })
  await settle()
  expect(h.web).toHaveLength(1)
  expect(h.web[0]?.title).toContain('podium')
  expect(h.web[0]?.title).not.toContain(cwd)
})
