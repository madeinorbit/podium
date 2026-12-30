import { type AgentState, asSessionId, asUserId } from '@podium/model'
import { PodiumSettings } from '@podium/runtime'
import { describe, expect, it, vi } from 'vitest'
import { EventBus } from '../bus'
import { agentFact } from './agent-news'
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

const AT = new Date(NOW).toISOString()
const FINISHED: AgentState = { state: 'idle', since: AT, outcome: 'done', turnFinishedAt: AT }
const BLOCKED: AgentState = { state: 'blocked', since: AT, need: { kind: 'permission' } }

/** A saved live state and what is news about it, as both events carry it. */
const saved = (next: AgentState, news = agentFact(next)) => ({
  sessionId: asSessionId('s1'),
  ownerUserId: OWNER,
  prev: { state: 'working', since: AT } as const,
  next,
  news,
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
    await h.bus.emitDurable('session.agentStateSaved', {
      ...info(),
      ...saved(FINISHED),
      status,
    })
    await h.bus.emitSettled('session.agentStateChanged', saved(BLOCKED))
    expect(appendEvent).not.toHaveBeenCalled()
    expect(h.web).toEqual([])
  })

  it('records a live terminal phase with its producer and session status', async () => {
    const h = harness()
    const appendEvent = vi.fn()
    h.deps.appendEvent = appendEvent
    await h.bus.emitDurable('session.agentStateSaved', {
      ...info(),
      ...saved(FINISHED),
    })
    expect(appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'session.phase',
        subject: 's1',
        payload: expect.objectContaining({
          producer: 'notify.session.agentStateSaved',
          sessionStatus: 'live',
          phase: 'idle',
          verdict: 'done',
          turn: AT,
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
      h.bus.emitDurable('session.agentStateSaved', {
        ...info(),
        ...saved(BLOCKED),
      }),
    ).resolves.toBeUndefined()
    expect(completed).toBe(true)
    expect(h.web).toEqual([])
  })
})

it('a state that says nothing new writes no row and shows no notice', async () => {
  const h = harness()
  const appendEvent = vi.fn()
  h.deps.appendEvent = appendEvent
  const again = { ...saved(BLOCKED), news: undefined }
  await h.bus.emitDurable('session.agentStateSaved', { ...info(), ...again })
  await h.bus.emitSettled('session.agentStateChanged', again)
  expect(appendEvent).not.toHaveBeenCalled()
  expect(h.web).toEqual([])
})

it.each([
  '/src/podium',
  'C:\\src\\podium',
])('machine paths: notification title from %s', async (cwd) => {
  const h = harness({ cwd })
  h.bus.emit('session.agentStateChanged', saved(BLOCKED))
  await settle()
  expect(h.web).toHaveLength(1)
  expect(h.web[0]?.title).toContain('podium')
  expect(h.web[0]?.title).not.toContain(cwd)
})
