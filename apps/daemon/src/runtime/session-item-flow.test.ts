/**
 * WHERE A SESSION'S ITEMS GO ON FROM (POD-9055), and the one check with the server (POD-9567).
 * The whole path, through the hold and the server's own store, is in
 * `apps/server/src/store/runtime-events.test.ts`.
 */
import type { AgentSessionHandle, ReadOnOutcome, ReadOnStart } from '@podium/harness/driver/host'
import type { SessionId } from '@podium/model'
import type { ChatHistoryListMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { ASKS_AT_ONCE, createSessionItemFlow } from './session-item-flow'

const S = 's1' as SessionId
const place = { key: 'k8', cursor: 'c:8', fingerprint: 'assistant:1:x', ts: '2026-12-31T00:00:00Z' }
const own: ReadOnStart = { kind: 'after', key: 'k51' }
const end: ReadOnStart = { kind: 'end' }

function world(
  input: {
    own?: ReadOnStart
    checked?: boolean
    canAnswer?: boolean
    family?: string
    filled?: boolean
    answers?: (ChatHistoryListMessage['newest'] | Error)[]
    outcome?: ReadOnOutcome
  } = {},
) {
  const state = { checked: input.checked ?? false, answers: input.canAnswer ?? true }
  const answers = [...(input.answers ?? [])]
  const did: string[] = []
  const starts: ReadOnStart[] = []
  const flow = createSessionItemFlow(
    {
      startFor: () => input.own ?? end,
      markStarted: () => {},
      advance: () => {},
      checked: () => state.checked,
      markChecked: () => {
        state.checked = true
      },
    },
    {
      answers: () => state.answers,
      newestOf: async () => {
        did.push('asked')
        const answer = answers.shift()
        if (answer instanceof Error) throw answer
        return answer
      },
      hold: {
        ask: () => did.push('hold'),
        fill: () => did.push('fill'),
        filled: () => input.filled ?? true,
        release: () => did.push('release'),
        settle: () => did.push('settle'),
      },
    },
  )
  const handle = {
    binding: { sessionId: S, driver: 'd', family: input.family ?? 'terminal' },
    readOn: async (start: ReadOnStart) => {
      starts.push(start)
      did.push('read')
      return input.outcome ?? { kind: 'read', from: 'item', items: 0 }
    },
  } as unknown as AgentSessionHandle
  const settled = async (times = 1) =>
    await vi.waitFor(() => expect(did.filter((step) => step === 'release')).toHaveLength(times))
  return { flow, handle, did, starts, state, settled }
}

describe('where a session goes on', () => {
  it('goes on at once, and then sends what the server says it is missing', async () => {
    const w = world({ answers: [{ place }] })
    await w.flow.adopted(w.handle)
    await w.settled()
    expect(w.starts).toEqual([end, { kind: 'after', ...place }])
    expect(w.did).toEqual(['read', 'hold', 'asked', 'fill', 'read', 'settle', 'release'])
    expect(w.state.checked).toBe(true)
  })

  it('asks nobody once checked', async () => {
    const w = world({ own, checked: true })
    await w.flow.adopted(w.handle)
    w.flow.linkUp()
    expect(w.did).toEqual(['read'])
    expect(w.starts).toEqual([own])
  })

  it('without a server that can be asked goes on as ever, and asks the first one that can', async () => {
    const w = world({ own, canAnswer: false, answers: [{ place }] })
    await w.flow.adopted(w.handle)
    // Nor is a server asked that does not know the older chats at all.
    w.flow.linkUp()
    expect(w.did).toEqual(['read'])
    w.state.answers = true
    w.flow.linkUp()
    await w.settled()
    expect(w.state.checked).toBe(true)
  })

  it.each([
    ['a server that does not know the question', undefined],
    ['a server that could not answer', new Error('refused')],
  ])('%s changes nothing, and the next link asks again', async (_what, answer) => {
    const w = world({ own, answers: [answer, { place }] })
    await w.flow.adopted(w.handle)
    await w.settled()
    expect(w.starts).toEqual([own])
    expect(w.state.checked).toBe(false)
    w.flow.linkUp()
    await w.settled(2)
    expect(w.starts).toEqual([own, { kind: 'after', ...place }])
    expect(w.state.checked).toBe(true)
  })

  it('a server that stored nothing of it is behind in nothing', async () => {
    const w = world({ answers: [{}] })
    await w.flow.adopted(w.handle)
    await w.settled()
    expect(w.starts).toEqual([end])
    expect(w.state.checked).toBe(true)
  })

  it.each([
    ['replaced while it was read', { outcome: { kind: 'stale' } as const }],
    ['cut off by the link', { filled: false }],
  ])('a session %s is asked about again', async (_what, more) => {
    const w = world({ answers: [{ place }], ...more })
    await w.flow.adopted(w.handle)
    await w.settled()
    expect(w.state.checked).toBe(false)
  })

  it('asks for a few sessions at a time, and lets the rest go when the server does not answer', async () => {
    const answers: ((answer: ChatHistoryListMessage['newest']) => void)[] = []
    const released: string[] = []
    const checked = new Set<string>()
    const flow = createSessionItemFlow(
      {
        startFor: () => end,
        markStarted: () => {},
        advance: () => {},
        checked: () => false,
        markChecked: (id) => void checked.add(id),
      },
      {
        answers: () => true,
        newestOf: async () => await new Promise((resolve) => answers.push(resolve)),
        hold: {
          ask: () => {},
          fill: () => {},
          filled: () => true,
          release: (id) => released.push(id),
          settle: () => {},
        },
      },
    )
    for (let n = 0; n < 10; n++)
      await flow.adopted({
        binding: { sessionId: `s${n}`, driver: 'd', family: 'terminal' },
        readOn: async () => ({ kind: 'end' }),
      } as unknown as AgentSessionHandle)
    expect(answers).toHaveLength(ASKS_AT_ONCE)
    answers[0]!({})
    await vi.waitFor(() => expect(answers).toHaveLength(ASKS_AT_ONCE + 1))
    expect([...checked]).toEqual(['s0'])
    // One answer shows a server that does not know the question.
    answers[1]!(undefined)
    await vi.waitFor(() => expect(released).toHaveLength(7))
    expect(answers).toHaveLength(ASKS_AT_ONCE + 1)
    expect([...checked]).toEqual(['s0'])
  })

  it('leaves the other drivers’ sessions as they were', async () => {
    const w = world({ own, family: 'server' })
    await w.flow.adopted(w.handle)
    expect(w.did).toEqual(['read', 'settle'])
    expect(w.state.checked).toBe(true)
  })
})
