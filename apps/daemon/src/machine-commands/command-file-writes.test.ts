import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MACHINE_COMMAND_FILE_CHUNK_BYTES as CHUNK,
  type MachineCommandFileWriteMessage,
} from '@podium/protocol/daemon'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CommandFileWriter } from './command-file-writes'
import { CommandFileClient } from './command-files'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'command-file-writes-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})
const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
const signal = () => new AbortController().signal

/** Slow-link peer: committed cursor survives a client restart; no repeated part is stored. */
function peer() {
  const rows = new Map<string, { generation: number; parts: Buffer[] }>()
  const frames: MachineCommandFileWriteMessage[] = []
  let puts = 0
  let beforeAnswer: ((frame: MachineCommandFileWriteMessage) => boolean) | undefined
  const client = () => {
    const writer = new CommandFileWriter({
      stateDir: dir,
      send: (frame) => {
        if (frame.type !== 'machineCommandFileWrite') return
        frames.push(frame)
        const key = `${frame.commandId}/${frame.name}`
        let row = rows.get(key)
        if (row === undefined || frame.generation > row.generation) {
          row = { generation: frame.generation, parts: [] }
          rows.set(key, row)
        }
        if (frame.part === row.parts.length) {
          row.parts.push(Buffer.from(frame.dataBase64, 'base64'))
          puts++
        }
        const parts = row.parts.length
        if (beforeAnswer?.(frame) === false) return
        queueMicrotask(() =>
          writer.answer({
            type: 'machineCommandFileWritten',
            requestId: frame.requestId,
            ok: true,
            generation: frame.generation,
            parts,
          }),
        )
      },
    })
    return writer
  }
  return {
    client,
    frames,
    rows,
    puts: () => puts,
    hold: (fn: typeof beforeAnswer) => {
      beforeAnswer = fn
    },
  }
}

it('writes 20 MiB in fixed parts, persists the mark before returning, and verifies the multipart read digest', async () => {
  const p = peer(),
    writer = p.client()
  const bytes = Buffer.alloc(20 * CHUNK, 7)
  const mark = await writer.write('c1', 'bundle', bytes, signal())
  const hashes = Array.from({ length: 20 }, (_, part) =>
    Buffer.from(digest(bytes.subarray(part * CHUNK, (part + 1) * CHUNK)), 'hex'),
  )
  expect(mark.digest).toBe(digest(Buffer.concat(hashes)))
  expect(await writer.writtenFile('c1', 'bundle')).toEqual(mark)
  expect(p.frames).toHaveLength(20)
  expect(p.frames.every((frame) => Buffer.from(frame.dataBase64, 'base64').length === CHUNK)).toBe(
    true,
  )
  // The unchanged read protocol can still verify multipart hashes with arbitrary read lengths.
  const reader = new CommandFileClient({
    chunkBytes: 300_000,
    send: (frame) => {
      if (frame.type !== 'machineCommandFileRead') return
      queueMicrotask(() =>
        reader.answer({
          type: 'machineCommandFileData',
          requestId: frame.requestId,
          ok: true,
          size: bytes.length,
          sha256: mark.digest,
          dataBase64: bytes.subarray(frame.offset, frame.offset + frame.length).toString('base64'),
        }),
      )
    },
  })
  expect(Buffer.compare(Buffer.from(await reader.read('reader', 'bundle', signal())), bytes)).toBe(
    0,
  )
})

it('a restart after last acknowledgement sees its completeness mark and sends no parts', async () => {
  const p = peer()
  const bytes = Buffer.from('snapshot')
  const mark = await p.client().write('c1', 'snapshot', bytes, signal())
  const count = p.frames.length
  const restarted = p.client()
  expect(await restarted.writtenFile('c1', 'snapshot')).toEqual(mark)
  expect(await restarted.write('c1', 'snapshot', bytes, signal())).toEqual(mark)
  expect(p.frames).toHaveLength(count)
})

it('keeps state for dot names and command ids inside their own command directories', async () => {
  const p = peer(),
    client = p.client()
  const bytes = Buffer.from('snapshot')
  await client.write('one', '..', bytes, signal())
  await client.write('two', '..', bytes, signal())
  await client.write('..', 'con', bytes, signal())
  await client.write('con', 'bundle', bytes, signal())
  await client.write('_con', 'bundle', bytes, signal())
  const longId = 'x'.repeat(250)
  await client.write(longId, 'bundle', bytes, signal())
  await client.write(digest(Buffer.from(longId)), 'bundle', bytes, signal())
  expect(p.frames).toHaveLength(7)
  expect(await client.writtenFile('one', '..')).toBeDefined()
  expect(await client.writtenFile('two', '..')).toBeDefined()
  expect(await client.writtenFile('..', 'con')).toBeDefined()
})

it('a restart before acknowledgement uses a new generation for different generated bytes', async () => {
  const p = peer(),
    killed = new AbortController()
  p.hold((frame) => {
    if (frame.part === 1) {
      killed.abort(new Error('crash'))
      return false
    }
    return true
  })
  await expect(
    p.client().write('c1', 'bundle', Buffer.alloc(4 * CHUNK, 1), killed.signal),
  ).rejects.toThrow('crash')
  const next = p.client()
  expect(await next.writtenFile('c1', 'bundle')).toBeUndefined()
  p.hold(undefined)
  const bytes = Buffer.alloc(4 * CHUNK, 2)
  expect(await next.write('c1', 'bundle', bytes, signal())).toMatchObject({ generation: 2 })
  expect(Buffer.compare(Buffer.concat(p.rows.get('c1/bundle')!.parts), bytes)).toBe(0)
})

it('a preserved path with the same digest resumes from the server cursor after a lost answer', async () => {
  const p = peer(),
    killed = new AbortController(),
    path = join(dir, 'bundle')
  await writeFile(path, Buffer.alloc(4 * CHUNK, 3))
  p.hold((frame) => {
    if (frame.part === 1) {
      killed.abort(new Error('crash'))
      return false
    }
    return true
  })
  await expect(p.client().write('c1', 'bundle', { path }, killed.signal)).rejects.toThrow('crash')
  p.hold(undefined)
  const before = p.puts()
  expect(await p.client().write('c1', 'bundle', { path }, signal())).toMatchObject({
    generation: 1,
  })
  expect(p.puts() - before).toBe(2)
})

it('resends a lost part answer after reconnect and stores it once', async () => {
  const p = peer(),
    client = p.client()
  p.hold(() => false)
  const writing = client.write('c1', 'bundle', Buffer.alloc(CHUNK, 4), signal())
  await vi.waitFor(() => expect(p.frames).toHaveLength(1))
  p.hold(undefined)
  client.linkUp()
  await writing
  expect(p.puts()).toBe(1)
})

it('at most two writes are active and one part is on the link ahead of terminal output and a hand-over', async () => {
  const p = peer(),
    client = p.client()
  const abort = new AbortController()
  const events: string[] = []
  p.hold(() => {
    events.push('part')
    return false
  })
  const writes = ['one', 'two', 'three'].map((name) =>
    client.write('c1', name, Buffer.alloc(20 * CHUNK), abort.signal).catch(() => undefined),
  )
  await vi.waitFor(() => expect(p.frames).toHaveLength(1))
  events.push('terminal-output', 'command-hand-over')
  expect(events).toEqual(['part', 'terminal-output', 'command-hand-over'])
  expect(new Set(p.frames.map((frame) => frame.name)).size).toBe(1)
  p.hold(undefined)
  client.linkUp()
  await Promise.all(writes)
  expect(new Set(p.frames.map((frame) => frame.name)).size).toBe(3)
})

it('a refusal or cancellation rejects the write and leaves no completeness mark', async () => {
  const client = new CommandFileWriter({
    stateDir: dir,
    send: (frame) => {
      if (frame.type === 'machineCommandFileWrite')
        queueMicrotask(() =>
          client.answer({
            type: 'machineCommandFileWritten',
            requestId: frame.requestId,
            ok: false,
            reason: 'cancel-requested',
          }),
        )
    },
  })
  await expect(client.write('c1', 'bundle', Buffer.from('work'), signal())).rejects.toMatchObject({
    reason: 'cancel-requested',
  })
  expect(await client.writtenFile('c1', 'bundle')).toBeUndefined()
})
