import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LoadWrites } from './load-writes'

const TOKEN = 'mwmark-001-r1x'
const NEXT = 'mwmark-001-r2x'
const ENTITY = 'session:one'

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined
  let reject: (error: unknown) => void = () => undefined
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

function fixture() {
  const fromAnswer: number[] = []
  const fromSend: number[] = []
  const writes = new LoadWrites(
    () => 3,
    (answer, send) => {
      fromAnswer.push(answer)
      fromSend.push(send)
    },
  )
  const receive = (feed: number, at: number, token = TOKEN) => {
    vi.setSystemTime(at)
    // The same token may occur more than once in a change, and in replayed changes.
    writes.changeArrived(feed, { value: { name: token, nested: { name: token } } })
  }
  return { writes, fromAnswer, fromSend, receive }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000)
})
afterEach(() => vi.useRealTimers())

describe('load write feed tracking', () => {
  it('registers before sending and retains all early receipts until a successful answer', async () => {
    const { writes, receive, fromAnswer, fromSend } = fixture()
    const response = deferred<{ ok: boolean; value: string }>()
    const pending = writes.track(
      () => {
        receive(0, 1_010)
        receive(1, 1_020)
        receive(2, 1_030)
        return response.promise
      },
      TOKEN,
      ENTITY,
    )
    expect(fromAnswer).toEqual([])
    expect(fromSend).toEqual([])
    expect(writes.collect(100_000)).toEqual([])

    vi.setSystemTime(2_000)
    response.resolve({ ok: true, value: 'confirmed' })
    expect(await pending).toEqual({
      answer: { ok: true, value: 'confirmed' },
      sentAt: 1_000,
      answeredAt: 2_000,
    })
    expect(fromAnswer).toEqual([0, 0, 0])
    expect(fromSend).toEqual([10, 20, 30])
    receive(0, 2_100)
    expect(fromSend).toEqual([10, 20, 30])
    expect(writes.collect(62_000)).toEqual([])
  })

  it('combines early and late receipts and deduplicates each feed across the answer', async () => {
    const { writes, receive, fromAnswer, fromSend } = fixture()
    const response = deferred<{ ok: boolean }>()
    const pending = writes.track(() => response.promise, TOKEN, ENTITY)
    receive(0, 1_010)
    receive(0, 1_050)
    vi.setSystemTime(2_000)
    response.resolve({ ok: true })
    await pending
    receive(0, 2_005)
    receive(1, 2_015)
    receive(1, 2_020)
    receive(2, 2_030)
    expect(fromAnswer).toEqual([0, 15, 30])
    expect(fromSend).toEqual([10, 1_015, 1_030])
    expect(writes.collect(62_000)).toEqual([])
  })

  it('still measures deliveries that all arrive after the API answer', async () => {
    const { writes, receive, fromAnswer, fromSend } = fixture()
    await writes.track(async () => ({ ok: true }), TOKEN, ENTITY)
    receive(0, 1_010)
    receive(1, 1_020)
    receive(2, 1_030)
    expect(fromAnswer).toEqual([10, 20, 30])
    expect(fromSend).toEqual([10, 20, 30])
    expect(writes.collect(61_000)).toEqual([])
  })

  it.each([
    'refused',
    'thrown',
  ] as const)('discards early receipts for a %s request', async (outcome) => {
    const { writes, receive, fromAnswer, fromSend } = fixture()
    const response = deferred<{ ok: boolean }>()
    const pending = writes.track(() => response.promise, TOKEN, ENTITY)
    receive(0, 1_010)
    receive(1, 1_020)
    receive(2, 1_030)
    vi.setSystemTime(2_000)
    if (outcome === 'refused') {
      response.resolve({ ok: false })
      expect((await pending).answer.ok).toBe(false)
    } else {
      const failure = new Error('request failed')
      const rejected = expect(pending).rejects.toBe(failure)
      response.reject(failure)
      await rejected
    }
    receive(0, 2_100)
    expect(fromAnswer).toEqual([])
    expect(fromSend).toEqual([])
    expect(writes.collect(62_000)).toEqual([])
  })

  it('cleans up a request that throws synchronously after an early receipt', async () => {
    const { writes, receive, fromSend } = fixture()
    await expect(
      writes.track(
        () => {
          receive(0, 1_010)
          throw new Error('send failed')
        },
        TOKEN,
        ENTITY,
      ),
    ).rejects.toThrow('send failed')
    receive(1, 2_000)
    expect(fromSend).toEqual([])
    expect(writes.collect(62_000)).toEqual([])
  })

  it('keeps genuinely absent feeds missing, with the timeout relative to the delayed answer', async () => {
    const { writes, receive, fromAnswer, fromSend } = fixture()
    const response = deferred<{ ok: boolean }>()
    const pending = writes.track(() => response.promise, TOKEN, ENTITY)
    receive(0, 1_010)
    expect(writes.collect(61_000)).toEqual([])
    vi.setSystemTime(70_000)
    response.resolve({ ok: true })
    await pending
    expect(fromAnswer).toEqual([0])
    expect(fromSend).toEqual([10])
    expect(writes.collect(129_999)).toEqual([])
    expect(writes.collect(130_000)).toEqual([{ token: TOKEN, seen: 1, superseded: false }])
    expect(writes.collect(140_000)).toEqual([])
  })

  it('reports all feeds missing when no receipt arrives', async () => {
    const { writes, fromAnswer, fromSend } = fixture()
    await writes.track(async () => ({ ok: true }), TOKEN, ENTITY)
    expect(writes.collect(61_000)).toEqual([{ token: TOKEN, seen: 0, superseded: false }])
    expect(fromAnswer).toEqual([])
    expect(fromSend).toEqual([])
  })

  it('supersedes an older confirmed write even when every newer receipt is early', async () => {
    const { writes, receive } = fixture()
    await writes.track(async () => ({ ok: true }), TOKEN, ENTITY)
    receive(0, 1_010)
    const response = deferred<{ ok: boolean }>()
    const pending = writes.track(() => response.promise, NEXT, ENTITY)
    receive(0, 1_020, NEXT)
    receive(1, 1_030, NEXT)
    receive(2, 1_040, NEXT)
    vi.setSystemTime(2_000)
    response.resolve({ ok: true })
    await pending
    expect(writes.collect(62_000)).toEqual([{ token: TOKEN, seen: 1, superseded: true }])
  })

  it.each([
    'refused',
    'thrown',
  ] as const)('does not supersede a confirmed write with a %s request', async (outcome) => {
    const { writes, receive } = fixture()
    await writes.track(async () => ({ ok: true }), TOKEN, ENTITY)
    const response = deferred<{ ok: boolean }>()
    const pending = writes.track(() => response.promise, NEXT, ENTITY)
    receive(0, 1_010, NEXT)
    if (outcome === 'refused') {
      response.resolve({ ok: false })
      await pending
    } else {
      const rejected = expect(pending).rejects.toThrow('request failed')
      response.reject(new Error('request failed'))
      await rejected
    }
    expect(writes.collect(61_010)).toEqual([{ token: TOKEN, seen: 0, superseded: false }])
  })

  it('does not supersede a request still awaiting its answer', async () => {
    const { writes } = fixture()
    const response = deferred<{ ok: boolean }>()
    const pending = writes.track(() => response.promise, TOKEN, ENTITY)
    await writes.track(async () => ({ ok: true }), NEXT, ENTITY)
    vi.setSystemTime(2_000)
    response.resolve({ ok: true })
    await pending
    expect(writes.collect(61_000)).toEqual([{ token: NEXT, seen: 0, superseded: true }])
    expect(writes.collect(62_000)).toEqual([{ token: TOKEN, seen: 0, superseded: false }])
  })

  it('tracks a created issue by the entity returned in its answer', async () => {
    const { writes } = fixture()
    await writes.track(async () => ({ ok: true }), TOKEN)
    writes.setEntity(TOKEN, 'issue:one')
    await writes.track(async () => ({ ok: true }), NEXT, 'issue:one')
    expect(writes.collect(61_000)).toEqual([
      { token: TOKEN, seen: 0, superseded: true },
      { token: NEXT, seen: 0, superseded: false },
    ])
  })

  it('times writes without a feed token without creating delivery expectations', async () => {
    const { writes, receive, fromSend } = fixture()
    const response = deferred<{ ok: boolean }>()
    const pending = writes.track(() => response.promise, undefined)
    receive(0, 1_010)
    vi.setSystemTime(2_000)
    response.resolve({ ok: true })
    expect(await pending).toEqual({ answer: { ok: true }, sentAt: 1_000, answeredAt: 2_000 })
    expect(fromSend).toEqual([])
    expect(writes.collect(62_000)).toEqual([])
  })
})
