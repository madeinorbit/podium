import type { AgentState, SessionAgentStateLive, SessionId } from '@podium/model'
import type { ActivityFeedEntry } from '@podium/protocol'
import { runInAction } from 'mobx'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { feedAgent } from '../demo'
import { type ActivityFeedFrame, LiveStore } from '../live/live-store'
import type { UiState } from '../replica/contract'
import {
  createNotificationSounds,
  cueOfChange,
  type NotificationCue,
  SOUNDS_ENABLED_KEY,
} from './notification-sounds'

const stops: (() => void)[] = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
})

const at = (minute: number) => new Date(Date.UTC(2026, 6, 1, 1, minute)).toISOString()

const working = (minute = 0): AgentState => ({
  state: 'working',
  since: at(minute),
  turnStartedAt: at(minute),
})
const done = (minute = 1): AgentState => ({
  state: 'idle',
  since: at(minute),
  outcome: 'done',
  turnFinishedAt: at(minute),
})
const blocked = (kind: 'question' | 'permission' | 'plan' | 'auth', minute = 1): AgentState => ({
  state: 'blocked',
  since: at(minute),
  need: { kind },
})
const failed = (minute = 1): AgentState => ({
  state: 'error',
  since: at(minute),
  error: { class: 'api', retryable: true },
  turnFinishedAt: at(minute),
})
const stopped = (minute = 1): AgentState => ({
  state: 'idle',
  since: at(minute),
  outcome: 'interrupted',
})
const unknown = (turnFinishedAt?: string): AgentState => ({
  state: 'unknown',
  since: at(5),
  ...(turnFinishedAt && { turnFinishedAt }),
})

const cue = (previous: AgentState | null, current: AgentState | null) => {
  const live = (state: AgentState | null): SessionAgentStateLive | null => state && feedAgent(state)
  return cueOfChange({ sessionId: 's', previous: live(previous), current: live(current) })
}

describe('cueOfChange', () => {
  it('sounds a finished turn, a request and an error', () => {
    expect(cue(working(), done())).toBe('done')
    expect(cue(working(), blocked('question'))).toBe('question')
    expect(cue(working(), blocked('auth'))).toBe('question')
    expect(cue(working(), blocked('permission'))).toBe('approval')
    expect(cue(working(), blocked('plan'))).toBe('approval')
    expect(cue(working(), failed())).toBe('error')
  })

  it('hears a turn that finished although a command or the next turn already runs', () => {
    const waiting = { ...done(), waitingOn: { agents: 0, commands: 1, timers: 0 } }
    expect(cue(working(), waiting)).toBe('done')
    expect(cue(waiting, done())).toBeNull()
    expect(cue(working(), { ...working(2), turnFinishedAt: at(1) })).toBe('done')
  })

  it('stays silent for a turn the human stopped, a start and a session that left', () => {
    expect(cue(working(), stopped())).toBeNull()
    expect(cue(done(), { ...working(2), turnFinishedAt: at(1) })).toBeNull()
    expect(cue(working(), null)).toBeNull()
    // The first report names a turn that may be long over.
    expect(cue(null, done())).toBeNull()
  })

  it('stays silent when the same is said again', () => {
    expect(cue(blocked('question'), blocked('question', 2))).toBeNull()
    expect(cue(failed(), { ...failed(), workingMsTotal: 5 })).toBeNull()
    // The machine lost sight of the agent and found it as it was.
    expect(cue(unknown(at(1)), done())).toBeNull()
    expect(cue(unknown(at(1)), failed())).toBeNull()
  })
})

function memoryUi(initial: Record<string, string> = {}): UiState {
  const data = new Map(Object.entries(initial))
  return {
    get: (k) => data.get(k) ?? null,
    set: (k, v) => {
      if (v === null) data.delete(k)
      else data.set(k, v)
    },
  } as UiState
}

function harness(over: { visible?: string[]; focused?: boolean; archived?: string[] } = {}) {
  const played: NotificationCue[] = []
  const clock = { now: 1_000_000 }
  const ui = memoryUi()
  const owner: { value: string | null } = { value: null }
  const demand: boolean[] = []
  const live = new LiveStore({ onActivityFeedDemand: (watched) => demand.push(watched) })
  const sounder = createNotificationSounds({
    changes: () => live.sessionAgentChanges(),
    archived: (id: SessionId) => over.archived?.includes(id) ?? false,
    ui,
    visibleSessionIds: () => over.visible ?? [],
    windowFocused: () => over.focused ?? false,
    playCue: (next) => played.push(next),
    now: () => clock.now,
    readOwner: () => owner.value,
    writeOwner: (id) => {
      owner.value = id
    },
  })
  sounder.start()
  stops.push(() => {
    sounder.stop()
    live.dispose()
  })
  const entries = (agents: Record<string, AgentState | null>): ActivityFeedEntry[] =>
    Object.entries(agents).map(([id, agent]) => ({
      id,
      activityAt: at(0),
      busy: false,
      live: true,
      agent: agent && feedAgent(agent),
    }))
  const send = (...frames: ActivityFeedFrame[]) => {
    clock.now += 3_000
    runInAction(() => live.applyActivityFeed(frames))
  }
  const snapshot = (agents: Record<string, AgentState | null>) =>
    send({ kind: 'snapshot', entries: entries(agents) })
  const update = (agents: Record<string, AgentState | null>, removed: string[] = []) =>
    send({ kind: 'update', changed: entries(agents), removed })
  return { sounder, live, send, snapshot, update, played, clock, ui, owner, demand }
}

describe('sounds of the activity feed', () => {
  it('plays the finished, the request and the error sound once per event', () => {
    const h = harness()
    h.snapshot({ a: working() })
    h.update({ a: blocked('permission') })
    h.update({ a: working(2) })
    h.update({ a: done(3) })
    h.update({ a: working(4) })
    h.update({ a: failed(5) })
    expect(h.played).toEqual(['approval', 'done', 'error'])
    // A tick of activity, and the same state again, are no event.
    h.update({ a: failed(5) })
    expect(h.played).toHaveLength(3)
  })

  it('makes no sound again after a reconnect or a snapshot', () => {
    const h = harness()
    // Opened on work that already waits: silence.
    h.snapshot({ a: blocked('question'), b: failed(), c: done() })
    expect(h.played).toEqual([])
    h.update({ a: done(3) })
    expect(h.played).toEqual(['done'])
    // The connection was lost and is back: the whole map again, with what happened meanwhile.
    h.send({ kind: 'unknown' })
    h.snapshot({ a: done(3), b: failed(), c: failed(7), d: blocked('permission') })
    expect(h.played).toEqual(['done'])
    // A short reconnect resumes: only what changed since, each once.
    h.update({ b: working(8) })
    h.update({ b: done(9) })
    expect(h.played).toEqual(['done', 'done'])
  })

  it('stays silent for a session first seen in an update, and one that left and came back', () => {
    const h = harness()
    h.snapshot({ a: working() })
    h.update({ fresh: blocked('question') })
    h.update({}, ['a'])
    h.update({ a: done() })
    expect(h.played).toEqual([])
  })

  it('reads the first report of an agent that already ran', () => {
    const h = harness()
    h.snapshot({ a: null })
    h.update({ a: blocked('question') })
    expect(h.played).toEqual(['question'])
  })

  it('holds the feed while it listens, and one change wakes only its own session', () => {
    const h = harness()
    expect(h.demand).toEqual([true])
    h.snapshot(Object.fromEntries(Array.from({ length: 128 }, (_, n) => [`s${n}`, working()])))
    h.update({ s0: done() })
    expect(h.live.sessionAgentChanges().map((change) => change.sessionId)).toEqual(['s0'])
    h.sounder.stop()
    expect(h.demand).toEqual([true, false])
  })

  it('stops its reaction and cancels a pending burst before restarting silently', async () => {
    vi.useFakeTimers()
    try {
      const h = harness()
      h.snapshot({ a: working() })
      h.update({ a: done() })
      h.clock.now -= 3_000
      h.update({ a: failed(2) })
      h.sounder.stop()
      await vi.advanceTimersByTimeAsync(2100)
      h.update({ a: blocked('permission', 3) })
      h.sounder.start()
      expect(h.played.filter((next) => next === 'approval')).toEqual([])
      const before = h.played.length
      h.update({ a: working(4) })
      h.update({ a: blocked('question', 5) })
      expect(h.played.slice(before)).toEqual(['question'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('is silent for an archived session', () => {
    const h = harness({ archived: ['a'] })
    h.snapshot({ a: working(), b: working() })
    h.update({ a: failed() })
    expect(h.played).toEqual([])
  })

  it('suppresses the session being watched in a focused window, but not others', () => {
    const h = harness({ visible: ['a'], focused: true })
    h.snapshot({ a: working(), b: working() })
    h.update({ a: done(), b: blocked('permission') })
    expect(h.played).toEqual(['approval'])
    // Unfocused window: the watched session audibly finishes too.
    const h2 = harness({ visible: ['a'], focused: false })
    h2.snapshot({ a: working() })
    h2.update({ a: done() })
    expect(h2.played).toEqual(['done'])
  })

  it('honors the device-local kill switch', () => {
    const h = harness()
    h.ui.set(SOUNDS_ENABLED_KEY, 'false')
    h.snapshot({ a: working() })
    h.update({ a: done() })
    expect(h.played).toEqual([])
  })

  it('yields to a more recently focused same-origin window', () => {
    const h = harness()
    h.owner.value = 'some-other-window'
    h.snapshot({ a: working() })
    h.update({ a: done() })
    expect(h.played).toEqual([])
  })

  it('throttles a burst and coalesces to the highest-priority cue', async () => {
    const h = harness()
    h.snapshot({ a: working(), b: working(), c: working() })
    h.update({ a: done(), b: done(), c: failed() })
    // First cue immediate; the other two coalesce to the error cue.
    expect(h.played).toEqual(['done'])
    await new Promise((r) => setTimeout(r, 2100))
    expect(h.played).toEqual(['done', 'error'])
  })
})
