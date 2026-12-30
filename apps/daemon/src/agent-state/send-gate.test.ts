import { addSink, type LogRecord } from '@podium/logger'
import type { AgentState } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSendGate } from './send-gate'

const since = '2026-12-01T10:00:00.000Z'
const working: AgentState = { state: 'working', since }
const idle: AgentState = { state: 'idle', since, outcome: 'done' }
const bare: AgentState = { state: 'blocked', since, need: { kind: 'permission' } }
const blocked = {
  state: 'blocked',
  since,
  need: {
    kind: 'permission',
    summary: 'Private request',
    ask: { toolName: 'Read', detail: 'private.txt' },
  },
} satisfies AgentState
const auth: AgentState = { state: 'blocked', since, need: { kind: 'auth' } }

const logs: LogRecord[] = []
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(0)
  logs.length = 0
  return addSink({
    name: 'send-gate-test',
    minLevel: 'trace',
    write(record) {
      logs.push(record)
    },
  })
})

afterEach(() => {
  vi.useRealTimers()
})

const advance = (ms: number) => vi.advanceTimersByTime(ms)

function setup() {
  const sent: AgentState[] = []
  const gate = createSendGate({ now: Date.now, send: (state) => sent.push(state) })
  function flip(count: number) {
    for (let i = 0; i < count; i++) gate.offer(i % 2 === 0 ? blocked : working)
  }
  return { ...gate, sent, flip }
}

describe('createSendGate', () => {
  it('drops the 3 ms idle flicker before work resumes', () => {
    const { offer, sent } = setup()
    offer(idle)
    advance(3)
    offer(working)
    advance(300)
    expect(sent).toEqual([working])
  })

  it('sends a stable idle at 300 ms even if observed again', () => {
    const { offer, sent } = setup()
    offer(idle)
    advance(299)
    offer({ ...idle })
    expect(sent).toEqual([])
    advance(1)
    expect(sent).toEqual([idle])
  })

  it('sends just the complete request when content arrives at 40 ms', () => {
    const { offer, sent } = setup()
    offer(bare)
    advance(40)
    offer(blocked)
    expect(sent).toEqual([blocked])
    advance(300)
    expect(sent).toEqual([blocked])
  })

  it('sends a bare request at 300 ms and sends late content immediately', () => {
    const { offer, sent } = setup()
    offer({ state: 'blocked', since })
    advance(250)
    offer(bare)
    advance(49)
    expect(sent).toEqual([])
    advance(1)
    expect(sent).toEqual([bare])
    offer(blocked)
    expect(sent).toEqual([bare, blocked])
  })

  it('sends a summary, an ask or an interview immediately', () => {
    const { offer, sent } = setup()
    const requests: AgentState[] = [
      { ...bare, need: { kind: 'plan', summary: 'Review' } },
      { ...bare, need: { kind: 'permission', ask: blocked.need.ask } },
      {
        ...bare,
        need: { kind: 'question', interview: { questions: [{ question: 'Choose', options: [] }] } },
      },
    ]
    for (const request of requests) offer(request)
    expect(sent).toEqual(requests)
  })

  it('holds a bare sign-in for exactly 3 seconds', () => {
    const { offer, sent } = setup()
    offer(auth)
    advance(2_999)
    expect(sent).toEqual([])
    advance(1)
    expect(sent).toEqual([auth])
  })

  it('drops a short sign-in and keeps the original sign-in deadline when content changes', () => {
    const { offer, sent } = setup()
    offer(auth)
    advance(2_999)
    offer(working)
    advance(1)
    expect(sent).toEqual([working])
    offer(auth)
    advance(2_990)
    const updated: AgentState = { ...auth, need: { kind: 'auth', summary: 'Sign in' } }
    offer(updated)
    advance(9)
    expect(sent).toEqual([working])
    advance(1)
    expect(sent).toEqual([working, updated])
  })

  it('compares the whole value and cancels an unsent change on return to the sent value', () => {
    const { offer, sent, close } = setup()
    offer(working)
    offer(working)
    expect(sent).toHaveLength(1)
    offer(blocked)
    offer(structuredClone(blocked))
    const changed = { ...blocked, need: { ...blocked.need, summary: 'Updated' } }
    offer(changed)
    offer(idle)
    offer(changed)
    close()
    expect(sent).toEqual([working, blocked, changed])
  })

  it('flushes the newest held value once on close and cancels the timer', () => {
    for (const held of [idle, bare, auth]) {
      const { offer, sent, close } = setup()
      offer(working)
      offer(held)
      close()
      expect(sent).toEqual([working, held])
      expect(vi.getTimerCount()).toBe(0)
      close()
      offer(working)
      advance(5_000)
      expect(sent).toEqual([working, held])
    }
  })
})

describe('send gate fuse', () => {
  it('limits the 31st change, sends the newest every 5 s and logs one fault per opening without request content', () => {
    const { offer, sent, flip } = setup()
    flip(30)
    expect(sent).toHaveLength(30)
    expect(logs).toHaveLength(0)
    offer(blocked)
    expect(logs).toHaveLength(1)
    expect(logs[0]?.level).toBe('error')
    advance(3_000)
    flip(10)
    const newest = { ...blocked, need: { ...blocked.need, summary: 'Updated' } }
    offer(newest)
    advance(1_999)
    expect(sent).toHaveLength(30)
    advance(1)
    expect(sent.slice(30)).toEqual([newest])
    offer(working)
    advance(4_999)
    expect(sent).toHaveLength(31)
    advance(1)
    expect(sent.slice(30)).toEqual([newest, working])
    expect(logs).toHaveLength(1)
    advance(60_000)
    flip(30)
    expect(sent).toHaveLength(62)
    offer(blocked)
    expect(logs).toHaveLength(2)
    expect(JSON.stringify(logs)).not.toContain(blocked.need.summary)
    expect(JSON.stringify(logs)).not.toContain(blocked.need.ask.detail)
  })

  it('ignores repeated values and changes a minute old when counting flips', () => {
    const { offer, sent, flip } = setup()
    flip(30)
    for (let i = 0; i < 50; i++) offer({ ...working })
    advance(60_000)
    offer(blocked)
    expect(sent).toHaveLength(31)
    expect(logs).toHaveLength(0)
  })

  it('runs the idle, request and sign-in waits concurrently with the fuse', () => {
    for (const held of [idle, bare, auth]) {
      const { offer, sent, flip } = setup()
      flip(31)
      advance(1_000)
      offer(held)
      advance(3_999)
      expect(sent).toHaveLength(30)
      advance(1)
      expect(sent.slice(30)).toEqual([held])
    }
  })

  it('respects a sign-in deadline later than the next allowed send', () => {
    const { offer, sent, flip } = setup()
    flip(31)
    advance(4_000)
    offer(auth)
    advance(2_999)
    expect(sent).toHaveLength(30)
    advance(1)
    expect(sent.slice(30)).toEqual([auth])
  })

  it('flushes the last value on close even during both waits', () => {
    const { offer, sent, flip, close } = setup()
    flip(31)
    offer(auth)
    close()
    expect(sent.slice(30)).toEqual([auth])
    advance(5_000)
    expect(sent).toHaveLength(31)
  })
})
