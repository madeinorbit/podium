/**
 * A running command reads its files from the server (POD-8060): chunk by chunk, at most two reads
 * at a time, checked against the size and hash the server gives, asked again after a reconnect,
 * and never left waiting on a command that ended or was stopped. The server is played by the
 * test: it answers each read frame from a map of files.
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  DaemonMessage,
  MachineCommandFileDataMessage,
  MachineCommandFileReadMessage,
  MachineCommandFileRefusal,
} from '@podium/protocol/daemon'
import { describe, expect, it } from 'vitest'
import { CommandFileClient, CommandFileReadError, MAX_READS } from './command-files'

const CHUNK = 1024

const bytes = (size: number, seed = 1): Uint8Array => {
  const out = new Uint8Array(size)
  for (let i = 0; i < size; i++) out[i] = (i * 31 + seed) % 251
  return out
}
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')

interface Served {
  readonly data: Uint8Array
  /** Give no hash (a resolved file may not know one). */
  readonly noHash?: true
  /** Claim this hash instead. */
  readonly sha256?: string
  /** Claim this size instead. */
  readonly size?: number
}

/** The server: files by `<command>/<name>`, refusals by the same key, and what it was asked. */
function server(
  files: Record<string, Served>,
  refusals: Record<string, MachineCommandFileRefusal> = {},
) {
  const asked: MachineCommandFileReadMessage[] = []
  const answer = (msg: MachineCommandFileReadMessage): MachineCommandFileDataMessage => {
    const key = `${msg.commandId}/${msg.name}`
    const refused = refusals[key]
    if (refused)
      return {
        type: 'machineCommandFileData',
        requestId: msg.requestId,
        ok: false,
        reason: refused,
      }
    const file = files[key]
    if (!file) {
      return {
        type: 'machineCommandFileData',
        requestId: msg.requestId,
        ok: false,
        reason: 'no-such-file',
      }
    }
    const slice = file.data.subarray(msg.offset, msg.offset + msg.length)
    return {
      type: 'machineCommandFileData',
      requestId: msg.requestId,
      ok: true,
      size: file.size ?? file.data.byteLength,
      ...(file.noHash ? {} : { sha256: file.sha256 ?? sha(file.data) }),
      dataBase64: Buffer.from(slice).toString('base64'),
    }
  }
  return { asked, answer }
}

/** A client whose sends reach `deliver`, and a counter for ids. */
function client(deliver: (msg: MachineCommandFileReadMessage) => void) {
  let n = 0
  return new CommandFileClient({
    send: (message: DaemonMessage) => {
      if (message.type !== 'machineCommandFileRead') throw new Error(`unexpected ${message.type}`)
      deliver(message)
    },
    newId: () => `r${++n}`,
    chunkBytes: CHUNK,
  })
}

/** A client wired straight to `srv`, answering on a later turn. */
function linked(srv: ReturnType<typeof server>) {
  const c: CommandFileClient = client((msg) => {
    srv.asked.push(msg)
    queueMicrotask(() => c.answer(srv.answer(msg)))
  })
  return c
}

const live = () => new AbortController().signal
/** Let promise chains and queued answers run. */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

describe('a command reads its file', () => {
  it('in chunks, in order, one request at a time, checked against size and hash', async () => {
    const data = bytes(CHUNK * 3 + 17)
    const srv = server({ 'c1/text': { data } })
    const c = linked(srv)
    expect(Buffer.from(await c.read('c1', 'text', live()))).toEqual(Buffer.from(data))
    expect(srv.asked.map((m) => [m.offset, m.length])).toEqual([
      [0, CHUNK],
      [CHUNK, CHUNK],
      [2 * CHUNK, CHUNK],
      [3 * CHUNK, CHUNK],
    ])
    expect(c.waiting).toBe(0)
    expect(c.active).toBe(0)
  })

  it('an empty file is one request', async () => {
    const srv = server({ 'c1/text': { data: new Uint8Array(0) } })
    expect((await linked(srv).read('c1', 'text', live())).byteLength).toBe(0)
    expect(srv.asked).toHaveLength(1)
  })

  it('into a file on disk', async () => {
    const data = bytes(CHUNK * 2 + 5)
    const c = linked(server({ 'c1/text': { data } }))
    const path = join(mkdtempSync(join(tmpdir(), 'cmd-file-')), 'out.bin')
    const handle = await open(path, 'w')
    try {
      expect(await c.readTo('c1', 'text', handle, live())).toBe(data.byteLength)
    } finally {
      await handle.close()
    }
    expect(Buffer.from(readFileSync(path))).toEqual(Buffer.from(data))
  })

  it('rejects bytes that do not match the hash, or a size that changes', async () => {
    const data = bytes(CHUNK + 1)
    await expect(
      linked(server({ 'c1/text': { data, sha256: '0'.repeat(64) } })).read('c1', 'text', live()),
    ).rejects.toMatchObject({ reason: 'hash-mismatch' })
    await expect(
      linked(server({ 'c1/text': { data, size: CHUNK * 4 } })).read('c1', 'text', live()),
    ).rejects.toMatchObject({ reason: 'short' })
    // Without a hash the size still decides.
    const c = linked(server({ 'c1/text': { data, noHash: true } }))
    expect((await c.read('c1', 'text', live())).byteLength).toBe(data.byteLength)
  })

  it('rejects at once on a refusal: no pending request is left', async () => {
    for (const reason of ['command-ended', 'no-such-file', 'not-yours', 'not-declared'] as const) {
      const c = linked(server({}, { 'c1/text': reason }))
      const read = c.read('c1', 'text', live())
      await expect(read).rejects.toBeInstanceOf(CommandFileReadError)
      await expect(read).rejects.toMatchObject({ reason })
      expect(c.waiting).toBe(0)
      expect(c.active).toBe(0)
    }
  })

  it('rejects when the command is stopped (a cancel, a dropped epoch), and drops a late answer', async () => {
    const held: MachineCommandFileReadMessage[] = []
    const c = client((msg) => held.push(msg))
    const stop = new AbortController()
    const read = c.read('c1', 'text', stop.signal)
    await tick()
    expect(c.waiting).toBe(1)
    stop.abort()
    await expect(read).rejects.toThrow()
    expect(c.waiting).toBe(0)
    expect(c.active).toBe(0)
    // The answer arrives after the stop: nobody waits for it, nothing throws.
    c.answer(server({ 'c1/text': { data: bytes(4) } }).answer(held[0]!))
    expect(c.waiting).toBe(0)
  })

  it('asks again after a reconnect: a request the link lost is answered once', async () => {
    const data = bytes(CHUNK + 3)
    const srv = server({ 'c1/text': { data } })
    let up = false
    const c: CommandFileClient = client((msg) => {
      srv.asked.push(msg)
      if (up) queueMicrotask(() => c.answer(srv.answer(msg)))
    })
    const read = c.read('c1', 'text', live())
    await tick()
    expect(srv.asked).toHaveLength(1)
    up = true
    c.linkUp()
    expect(Buffer.from(await read)).toEqual(Buffer.from(data))
    // The lost request went out again under its id; the second chunk once.
    expect(srv.asked.map((m) => m.requestId)).toEqual(['r1', 'r1', 'r2'])
  })

  it(`reads at most ${MAX_READS} files at a time; the next starts when one ends`, async () => {
    const held: MachineCommandFileReadMessage[] = []
    const c = client((msg) => held.push(msg))
    const files = server({
      'c1/text': { data: bytes(10) },
      'c2/text': { data: bytes(10, 2) },
      'c3/text': { data: bytes(10, 3) },
    })
    const reads = ['c1', 'c2', 'c3'].map((id) => c.read(id, 'text', live()))
    await tick()
    expect(held.map((m) => m.commandId)).toEqual(['c1', 'c2'])
    expect(c.active).toBe(2)
    c.answer(files.answer(held[0]!))
    await reads[0]
    await tick()
    expect(held.map((m) => m.commandId)).toEqual(['c1', 'c2', 'c3'])
    c.answer(files.answer(held[1]!))
    c.answer(files.answer(held[2]!))
    expect((await Promise.all(reads)).map((r) => r.byteLength)).toEqual([10, 10, 10])
  })

  it('a queued read that is stopped before its turn leaves the queue', async () => {
    const held: MachineCommandFileReadMessage[] = []
    const c = client((msg) => held.push(msg))
    void c.read('c1', 'text', live()).catch(() => {})
    void c.read('c2', 'text', live()).catch(() => {})
    const stop = new AbortController()
    const third = c.read('c3', 'text', stop.signal)
    stop.abort()
    await expect(third).rejects.toThrow()
    expect(held.map((m) => m.commandId)).toEqual(['c1', 'c2'])
  })
})

/**
 * Acceptance 12: while a 10 MiB file is read over a slow link, a frame the server sends the
 * machine meanwhile (terminal input, a command) waits behind at most one chunk: the daemon asks
 * for the next chunk only once the previous one arrived.
 */
describe('a file transfer does not hold up the link', () => {
  it('a frame queued during a 10 MiB read waits for at most one chunk', async () => {
    const MiB = 1024 * 1024
    const data = bytes(10 * MiB)
    const srv = server({ 'c1/text': { data } })
    // The server's side of the link: one FIFO, drained one frame per step.
    const link: Array<{ kind: 'chunk'; msg: MachineCommandFileDataMessage } | { kind: 'other' }> =
      []
    const c = new CommandFileClient({
      send: (message) => {
        if (message.type === 'machineCommandFileRead')
          link.push({ kind: 'chunk', msg: srv.answer(message) })
      },
      // The protocol's own chunk: 1 MiB.
    })
    const read = c.read('c1', 'text', live())
    await tick()
    let worst = 0
    for (let step = 0; step < 200 && link.length + c.waiting > 0; step++) {
      // Another frame for this machine joins the link now.
      link.push({ kind: 'other' })
      const ahead = link.findIndex((frame) => frame.kind === 'other')
      worst = Math.max(worst, link.slice(0, ahead).filter((frame) => frame.kind === 'chunk').length)
      // The link delivers its oldest frame.
      const next = link.shift()
      if (next?.kind === 'chunk') c.answer(next.msg)
      // Drop the delivered "other" frames; let the client ask for its next chunk.
      for (let i = link.length - 1; i >= 0; i--) if (link[i]?.kind === 'other') link.splice(i, 1)
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    expect((await read).byteLength).toBe(data.byteLength)
    expect(worst).toBeLessThanOrEqual(1)
  })
})
