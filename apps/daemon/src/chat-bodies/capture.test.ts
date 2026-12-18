/**
 * A long tool output becomes a preview and a body (POD-9059): the harness records go through
 * the harness's own mappers and the daemon's capture, and the stored body is compared byte for
 * byte with what the harness recorded.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { transcriptRecordMapperFor } from '@podium/harness'
import { codexThreadItemToItems } from '@podium/harness/driver/testing'
import {
  type FullOutputCarrier,
  OUTPUT_BODY_KEPT_END_BYTES,
  type SessionId,
  TranscriptItem,
} from '@podium/model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createChatBodyCapture, toolResultsDirOf } from './capture'
import { ChatBodySpool } from './spool'

const SESSION = 'session-1' as SessionId
let root: string
let spool: ChatBodySpool
let transcript: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'chat-bodies-'))
  spool = new ChatBodySpool(join(root, 'spool'))
  mkdirSync(join(root, 'project'), { recursive: true })
  transcript = join(root, 'project', 'claude-session.jsonl')
  writeFileSync(transcript, '')
  mkdirSync(toolResultsDirOf(transcript), { recursive: true })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function capture(item: TranscriptItem): TranscriptItem {
  return createChatBodyCapture({ spool, transcriptPathOf: () => transcript })(SESSION, item)
}

/** The stored bytes of the one waiting body. */
function storedBody(): Buffer {
  const [entry] = spool.list()
  if (!entry) throw new Error('no body waiting')
  return Buffer.from(spool.read(entry, 0, entry.bytes) ?? new Uint8Array())
}

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** A command output of `bytes` bytes in numbered lines. */
function output(bytes: number): string {
  let text = ''
  for (let n = 0; text.length < bytes; n++) text += `${n}: ${'output '.repeat(n % 12)}\n`
  return text.slice(0, bytes)
}

function expectPreview(item: TranscriptItem, whole: string): void {
  const head = item.toolResult ?? ''
  const tail = item.toolExecution?.output?.tail ?? ''
  expect(Buffer.byteLength(head)).toBeLessThanOrEqual(2048)
  expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(2048)
  expect(Buffer.byteLength(head) + Buffer.byteLength(tail)).toBeGreaterThan(3000)
  expect(whole.startsWith(head)).toBe(true)
  expect(whole.endsWith(tail)).toBe(true)
  // Whole lines: the head ends with a line break, the tail starts after one.
  expect(head.endsWith('\n')).toBe(true)
  expect(whole[whole.length - tail.length - 1]).toBe('\n')
  expect('fullOutput' in item).toBe(false)
  // What leaves the machine is a valid item.
  expect(TranscriptItem.safeParse(item).success).toBe(true)
}

describe('golden: Claude Code output moved to a side file', () => {
  it('keeps a 4 kB preview and a body equal to the side file', () => {
    const whole = output(60_000)
    const file = join(toolResultsDirOf(transcript), 'b1qekeurp.txt')
    writeFileSync(file, whole)
    const mapper = transcriptRecordMapperFor('claude-code')
    if (!mapper) throw new Error('no Claude Code mapper')
    const [item] = mapper({
      type: 'user',
      uuid: 'u1',
      timestamp: '2026-12-18T10:00:00.000Z',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: `<persisted-output>\nOutput too large (58.6KB). Full output saved to: ${file}\n\nPreview (first 2KB):\n${whole.slice(0, 2000)}\n...\n</persisted-output>`,
          },
        ],
      },
      toolUseResult: { stdout: '', persistedOutputPath: file, persistedOutputSize: 60_000 },
    })
    if (!item) throw new Error('no item')
    const done = capture(item)
    expectPreview(done, whole)
    expect(done.toolExecution?.output).toMatchObject({
      capture: 'complete',
      body: {
        sha256: sha(Buffer.from(whole)),
        bytes: 60_000,
        mediaType: 'text/plain; charset=utf-8',
      },
    })
    expect(storedBody().equals(Buffer.from(whole))).toBe(true)
  })

  it('never reads a side file outside the session tool-results folder', () => {
    const outside = join(root, 'secret.txt')
    writeFileSync(outside, 'x'.repeat(10_000))
    // Directly outside, and through a link placed inside the folder.
    const linked = join(toolResultsDirOf(transcript), 'linked.txt')
    symlinkSync(outside, linked)
    for (const path of [outside, linked, join(toolResultsDirOf(transcript), '..', 'x.txt')]) {
      const item = {
        id: `r-${path.length}`,
        role: 'tool',
        text: '',
        toolResult: 'preview',
        toolExecution: { output: { capture: 'truncated' } },
        fullOutput: { file: path },
      } as TranscriptItem & FullOutputCarrier
      const done = capture(item)
      expect(done.toolExecution?.output?.body).toBeUndefined()
      expect(done.toolResult).toBe('preview')
      expect('fullOutput' in done).toBe(false)
    }
    expect(spool.list()).toEqual([])
  })

  it('reads nothing for a session whose transcript is not known', () => {
    const file = join(toolResultsDirOf(transcript), 'a.txt')
    writeFileSync(file, output(9000))
    const done = createChatBodyCapture({ spool, transcriptPathOf: () => undefined })(SESSION, {
      id: 'r',
      role: 'tool',
      text: '',
      fullOutput: { file },
    } as TranscriptItem & FullOutputCarrier)
    expect(done.toolExecution?.output?.body).toBeUndefined()
    expect(spool.list()).toEqual([])
  })
})

describe('golden: Codex 5 MB command output', () => {
  it('keeps a 4 kB preview and a body equal to the recorded output', () => {
    const whole = output(5 * 1024 * 1024)
    const [item] = codexThreadItemToItems(
      {
        type: 'commandExecution',
        id: 'exec-1',
        command: 'cat big.log',
        cwd: '/work',
        status: 'completed',
        aggregatedOutput: whole,
      },
      '2026-12-18T10:00:00.000Z',
    )
    if (!item) throw new Error('no item')
    const done = capture(item)
    expectPreview(done, whole)
    const lines = whole.split('\n').length - (whole.endsWith('\n') ? 1 : 0)
    expect(done.toolExecution?.output).toMatchObject({
      capture: 'complete',
      body: { sha256: sha(Buffer.from(whole)), bytes: Buffer.byteLength(whole), lines },
    })
    expect(storedBody().equals(Buffer.from(whole))).toBe(true)
  })
})

describe('very long outputs', () => {
  it('stores the first and last 25 MB of a 120 MB output with its true size', () => {
    const size = 120_000_000
    const file = join(toolResultsDirOf(transcript), 'huge.txt')
    const whole = Buffer.alloc(size, 'a')
    for (let at = 99; at < size; at += 100) whole[at] = 10
    whole.write('FIRST', 0)
    whole.write('LAST', size - 5)
    writeFileSync(file, whole)
    const done = capture({
      id: 'r',
      role: 'tool',
      text: '',
      fullOutput: { file },
    } as TranscriptItem & FullOutputCarrier)
    const kept = Buffer.concat([
      whole.subarray(0, OUTPUT_BODY_KEPT_END_BYTES),
      whole.subarray(size - OUTPUT_BODY_KEPT_END_BYTES),
    ])
    expect(done.toolExecution?.output).toMatchObject({
      capture: 'truncated',
      body: {
        bytes: size,
        sha256: sha(kept),
        cut: { at: OUTPUT_BODY_KEPT_END_BYTES, bytes: size - 2 * OUTPUT_BODY_KEPT_END_BYTES },
      },
    })
    const [entry] = spool.list()
    if (!entry) throw new Error('no body waiting')
    expect(entry.bytes).toBe(2 * OUTPUT_BODY_KEPT_END_BYTES)
    expect(Buffer.from(spool.read(entry, 0, 5) ?? []).toString()).toBe('FIRST')
    expect(
      Buffer.from(spool.read(entry, 2 * OUTPUT_BODY_KEPT_END_BYTES - 5, 4) ?? []).toString(),
    ).toBe('LAST')
  })

  it('keeps a short side file whole in the item, with nothing to store', () => {
    const file = join(toolResultsDirOf(transcript), 'short.json')
    writeFileSync(file, '{"ok":true}\n')
    const done = capture({
      id: 'r',
      role: 'tool',
      text: '',
      toolResult: '{"ok"',
      toolExecution: { output: { capture: 'truncated' } },
      fullOutput: { file, mediaType: 'application/json' },
    } as TranscriptItem & FullOutputCarrier)
    expect(done.toolResult).toBe('{"ok":true}\n')
    expect(done.toolExecution?.output).toEqual({ capture: 'complete' })
    expect(spool.list()).toEqual([])
  })
})

describe('the spool', () => {
  it('keeps waiting bodies across a daemon restart', () => {
    capture({
      id: 'r',
      role: 'tool',
      text: '',
      fullOutput: { text: output(9000) },
    } as TranscriptItem & FullOutputCarrier)
    const [before] = spool.list()
    if (!before) throw new Error('no body waiting')
    const again = new ChatBodySpool(join(root, 'spool'))
    expect(again.list()).toEqual([before])
    expect(Buffer.from(again.read(before, 0, before.bytes) ?? []).toString()).toBe(output(9000))
  })

  it('stores the same output of a session once', () => {
    const item = {
      id: 'r',
      role: 'tool',
      text: '',
      fullOutput: { text: output(9000) },
    } as TranscriptItem & FullOutputCarrier
    capture(item)
    capture({ ...item, id: 'r2' })
    expect(spool.list()).toHaveLength(1)
  })

  it('reports the oldest body lost when the spool is past its limit', () => {
    let now = 0
    const small = new ChatBodySpool(join(root, 'small'), { maxBytes: 20_000, now: () => ++now })
    const into = createChatBodyCapture({ spool: small, transcriptPathOf: () => transcript })
    for (const n of [1, 2, 3])
      into(SESSION, {
        id: `r${n}`,
        role: 'tool',
        text: '',
        fullOutput: { text: `${n}\n${output(9000)}` },
      } as TranscriptItem & FullOutputCarrier)
    const entries = small.list()
    expect(entries.map((entry) => entry.lost ?? 'waiting')).toEqual([
      'dropped',
      'waiting',
      'waiting',
    ])
    expect(small.bytes).toBeLessThanOrEqual(20_000)
  })
})
