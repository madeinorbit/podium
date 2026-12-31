import type { SessionId } from '@podium/model'
import type { RuntimeEventMessage } from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatHold, PICKED_UP_MAX_MS } from './chat-hold'

const S = 's' as SessionId
const message = (id: string, key = id, sessionId: string = S) =>
  ({
    type: 'runtimeEvent',
    deliveryId: id,
    sessionId,
    event: { t: 'item', item: { kind: 'complete', item: { id: key, role: 'assistant', text: '' } } },
  }) as unknown as RuntimeEventMessage & { deliveryId: string }

/** The outbox and link as the connection drives them. */
function link(checked: string[] = []) {
  const outbox: ReturnType<typeof message>[] = []
  const sent: string[] = []
  const send = (event: ReturnType<typeof message>) => {
    if (!hold.keeps(event)) sent.push(event.deliveryId)
  }
  const hold = new ChatHold({
    checked: (id) => checked.includes(id),
    released: () => {
      hold.letGo()
      for (const event of outbox) if (!sent.includes(event.deliveryId)) send(event)
    },
    replaced: (id) => outbox.splice(outbox.findIndex((event) => event.deliveryId === id), 1),
  })
  return {
    hold,
    sent,
    waiting: () => outbox.map((event) => event.deliveryId),
    store: (...args: Parameters<typeof message>) => {
      const event = message(...args)
      outbox.push(event)
      send(event)
    },
  }
}

describe('a chat’s new messages behind the ones the server is missing (POD-9567)', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('sends the missed ones first, and each once', () => {
    const l = link()
    l.hold.linkUp()
    l.store('new-1', 'n1')
    l.hold.ask(S)
    l.store('new-2', 'n2')
    expect(l.sent).toEqual([])
    l.hold.fill(S)
    for (const key of ['m1', 'm2', 'n1', 'n2']) l.store(`again-${key}`, key)
    expect(l.hold.filled(S)).toBe(true)
    l.hold.release(S)
    l.store('live', 'n3')
    expect(l.sent).toEqual(['again-m1', 'again-m2', 'again-n1', 'again-n2', 'live'])
    expect(l.waiting()).toEqual(l.sent)
  })

  it('lets everything go in its order when the server does not say', () => {
    const l = link()
    l.hold.linkUp()
    l.store('a')
    l.hold.ask(S)
    l.store('b')
    l.hold.release(S)
    l.store('c')
    expect(l.sent).toEqual(['a', 'b', 'c'])
  })

  it('a fill the link broke off does not count', () => {
    const l = link()
    l.hold.linkUp()
    l.hold.ask(S)
    l.store('new', 'n')
    l.hold.fill(S)
    l.store('missed', 'm')
    l.hold.linkDown()
    l.hold.linkUp()
    expect(l.hold.filled(S)).toBe(false)
    expect(l.waiting()).toEqual(['new', 'missed'])
  })

  it('a session with nothing to ask about never waits again, though it has no position yet', () => {
    const l = link()
    l.hold.linkUp()
    l.hold.settle(S)
    l.hold.linkUp()
    l.store('first')
    expect(l.sent).toEqual(['first'])
  })

  it('holds no checked session, no other event, and nobody’s for long', () => {
    const l = link(['known'])
    l.hold.linkUp()
    l.store('k', 'k', 'known')
    const turn = { ...message('t'), event: { t: 'turn' } } as unknown as ReturnType<typeof message>
    expect(l.hold.keeps(turn)).toBe(false)
    l.store('left', 'left', 'nobody')
    expect(l.sent).toEqual(['k'])
    vi.advanceTimersByTime(PICKED_UP_MAX_MS)
    expect(l.sent).toEqual(['k', 'left'])
  })
})
