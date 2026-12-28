// The engine's link to its host across dropped connections (POD-9253), over
// host sessions the test drops by hand. The real podium-host is driven in
// engine-link.integration.test.ts.

import type { EngineChannelLoss } from '@podium/harness/driver/host'
import {
  HOST_WRITE_CHUNK,
  type HostDurableAttachment,
  HostErr,
  HostError,
} from '@podium/process/durable'
import { describe, expect, it, vi } from 'vitest'
import { linkEngine } from './engine-link'

function fakeSession(opts: { lease?: boolean; seqHigh?: bigint } = {}) {
  const data = new Set<(seq: bigint, data: Buffer) => void>()
  const exits = new Set<(code: number, signal: number) => void>()
  const closes = new Set<() => void>()
  const gaps = new Set<(low: bigint) => void>()
  const on =
    <T>(set: Set<T>) =>
    (cb: T) => {
      set.add(cb)
      return () => set.delete(cb)
    }
  const writes: { text: string; resolve(bytes: number): void; reject(error: Error): void }[] = []
  const signals: number[] = []
  const connection = {
    lastSeq: undefined as bigint | undefined,
    isOpen: true,
    onData: on(data),
    onExit: on(exits),
    onClose: on(closes),
    onGap: on(gaps),
    signal: (signum: number) => void signals.push(signum),
    write: (bytes: Uint8Array) =>
      new Promise<number>((resolve, reject) => {
        writes.push({ text: Buffer.from(bytes).toString('utf8'), resolve, reject })
      }),
  }
  const rig = {
    writes,
    signals,
    disposed: false,
    emit(text: string) {
      const seq = connection.lastSeq ?? opts.seqHigh ?? 0n
      connection.lastSeq = seq + BigInt(text.length)
      for (const cb of [...data]) cb(seq, Buffer.from(text))
    },
    exit: (code: number) => {
      for (const cb of [...exits]) cb(code, 0)
    },
    gap: () => {
      for (const cb of [...gaps]) cb(9n)
    },
    drop() {
      connection.isOpen = false
      for (const write of writes.splice(0)) write.reject(new Error('connection closed'))
      for (const cb of [...closes]) cb()
    },
    session: {
      ready: Promise.resolve({
        lease: opts.lease ?? true,
        childPid: 7,
        seqHigh: opts.seqHigh ?? 0n,
      }),
      connection,
      dispose: () => {
        rig.disposed = true
      },
    } as unknown as HostDurableAttachment,
  }
  return rig
}

async function linked(
  first: ReturnType<typeof fakeSession>,
  next: (ReturnType<typeof fakeSession> | Error)[] = [],
  fromSeq: bigint | 'tail' = 'tail',
) {
  const dialled: bigint[] = []
  const attachment = linkEngine({
    label: 'engine',
    session: first.session,
    fromSeq,
    relinkDelaysMs: [0, 1],
    reattach: async (seq) => {
      dialled.push(seq)
      const answer = next.shift() ?? new Error('no host')
      if (answer instanceof Error) throw answer
      return answer.session
    },
  })
  let out = ''
  const losses: EngineChannelLoss[] = []
  const exits: number[] = []
  attachment.connection.onData((_seq, data) => {
    out += data.toString()
  })
  attachment.connection.onLost?.((loss) => losses.push(loss))
  attachment.connection.onExit((code) => exits.push(code))
  await attachment.ready
  const write = (text: string) => {
    const sent = attachment.connection.write?.(Buffer.from(text)) as Promise<unknown>
    sent.catch(() => {})
    return sent
  }
  return { attachment, dialled, losses, exits, write, out: () => out }
}

describe('an engine link whose connection drops', () => {
  it('resumes from the last byte seen; output, input and the exit go on', async () => {
    const first = fakeSession({ seqHigh: 100n })
    const second = fakeSession()
    const link = await linked(first, [second])
    first.emit('hello ')
    first.drop()
    // Asked for while the link is down: delivered once it is back, in order.
    const sent = link.write('question')
    link.attachment.connection.signal(2)
    await vi.waitFor(() => expect(second.writes).toHaveLength(1))
    expect(link.dialled).toEqual([106n])
    expect(second.writes[0]?.text).toBe('question')
    expect(second.signals).toEqual([2])
    second.writes[0]?.resolve(8)
    await expect(sent).resolves.toBe(8)
    second.emit('world')
    second.exit(3)
    expect(link.out()).toBe('hello world')
    expect(link.exits).toEqual([3])
    expect(link.losses).toEqual([])
  })

  it('resumes where it attached when no byte ever came', async () => {
    const tail = fakeSession({ seqHigh: 40n })
    const fromTail = await linked(tail, [fakeSession()])
    tail.drop()
    await vi.waitFor(() => expect(fromTail.dialled).toEqual([40n]))

    const start = fakeSession({ seqHigh: 40n })
    const fromStart = await linked(start, [fakeSession()], 0n)
    start.drop()
    await vi.waitFor(() => expect(fromStart.dialled).toEqual([0n]))
  })

  it('reports input that was on its way as uncertain, and does not reconnect', async () => {
    const first = fakeSession()
    const link = await linked(first, [fakeSession()])
    const sent = link.write('a message')
    first.drop()
    await expect(sent).rejects.toThrow()
    expect(link.losses).toEqual([
      { detail: expect.stringContaining('input was on its way'), inputUncertain: true },
    ])
    expect(link.dialled).toEqual([])
    await expect(link.write('another')).rejects.toThrow('gone')
  })

  it('reports a host it cannot reach again, once, and fails what waited', async () => {
    const first = fakeSession()
    const link = await linked(first)
    first.drop()
    const waited = link.write('a message')
    await expect(waited).rejects.toThrow('could not be reached')
    expect(link.dialled).toHaveLength(2)
    expect(link.losses).toEqual([
      { detail: expect.stringContaining('could not be reached'), inputUncertain: false },
    ])
  })

  it('reports lost output, but still hears the exit', async () => {
    const first = fakeSession()
    const second = fakeSession()
    const link = await linked(first, [second])
    first.drop()
    await vi.waitFor(() => expect(link.dialled).toHaveLength(1))
    await Promise.resolve()
    second.gap()
    expect(link.losses).toEqual([
      { detail: expect.stringContaining('output was lost'), inputUncertain: false },
    ])
    second.exit(0)
    expect(link.exits).toEqual([0])
  })

  it('does not read along beside another writer', async () => {
    const first = fakeSession()
    const second = fakeSession({ lease: false })
    const link = await linked(first, [second])
    first.drop()
    await vi.waitFor(() => expect(link.losses).toHaveLength(1))
    expect(link.losses[0]?.detail).toContain('another writer')
    expect(second.disposed).toBe(true)
  })

  it('gives up on a link that drops again right after its repair', async () => {
    const first = fakeSession()
    const second = fakeSession()
    const link = await linked(first, [second, fakeSession()])
    first.drop()
    link.write('x')
    await vi.waitFor(() => expect(second.writes).toHaveLength(1))
    second.writes.splice(0)[0]?.resolve(1)
    await new Promise((resolve) => setTimeout(resolve, 5))
    second.drop()
    await vi.waitFor(() => expect(link.losses).toHaveLength(1))
    expect(link.losses[0]?.detail).toContain('keeps dropping')
    expect(link.dialled).toHaveLength(1)
  })

  it('says nothing after an exit or a release', async () => {
    const ended = fakeSession()
    const exited = await linked(ended, [fakeSession()])
    ended.exit(0)
    ended.drop()
    const held = fakeSession()
    const released = await linked(held, [fakeSession()])
    released.attachment.dispose()
    held.drop()
    await new Promise((resolve) => setTimeout(resolve, 10))
    for (const link of [exited, released]) {
      expect(link.losses).toEqual([])
      expect(link.dialled).toEqual([])
    }
    expect(held.disposed).toBe(true)
  })

  it('a refused write is a loss; long input may have arrived in part', async () => {
    const full = () => new HostError(HostErr.INPUT_FULL, 'input queue full')
    const short = fakeSession()
    const one = await linked(short)
    one.write('x')
    short.writes[0]?.reject(full())
    await vi.waitFor(() => expect(one.losses).toMatchObject([{ inputUncertain: false }]))

    const long = fakeSession()
    const many = await linked(long)
    many.write('x'.repeat(HOST_WRITE_CHUNK + 1))
    long.writes[0]?.reject(full())
    await vi.waitFor(() => expect(many.losses).toMatchObject([{ inputUncertain: true }]))

    // The engine's own end is reported by the host, not by the refusal.
    const gone = fakeSession()
    const last = await linked(gone)
    const sent = last.write('x')
    gone.writes[0]?.reject(new HostError(HostErr.EXITED, 'child exited'))
    await expect(sent).rejects.toThrow('child exited')
    expect(last.losses).toEqual([])
  })
})
