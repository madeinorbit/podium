/**
 * A long tool output becomes a preview and a body (POD-9059): the harness records go through
 * the harness's own mappers and the daemon's capture, and the stored body is compared byte for
 * byte with what the harness recorded.
 */
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { harnessRoots, stampOpencodeItems, transcriptRecordMapperFor } from '@podium/harness'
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

describe('golden: Grok terminal log', () => {
  const toolCallId = 'call-12345678-1234-1234-1234-123456789abc-0'
  const whole = output(27_113)
  const preview = `${whole.slice(0, 10_014)}\n\n... (output truncated) ...\n\n${whole.slice(-11_106)}`
  let terminal: string
  let file: string

  beforeEach(() => {
    const dir = join(root, 'sessions', '%2Frepo', 's1')
    mkdirSync(dir, { recursive: true })
    transcript = join(dir, 'updates.jsonl')
    writeFileSync(transcript, '')
    terminal = join(dir, 'terminal')
    file = join(terminal, `${toolCallId}.log`)
  })

  // A redacted updates.jsonl result. Both inline forms omit the middle, and
  // output_for_prompt also carries the local file name in its first line.
  function result(path: string): TranscriptItem {
    const mapper = transcriptRecordMapperFor('grok')
    if (!mapper) throw new Error('no Grok mapper')
    const [item] = mapper({
      timestamp: 1796083200,
      timestamp_us: 1796083200000000,
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: preview } }],
          rawOutput: {
            type: 'Bash',
            output: [...Buffer.from(preview)],
            output_for_prompt: `exit: 0 [truncated: showing first/last 20.7 KB of 26.5 KB - full output at: ${path}]\n${preview}`,
            exit_code: 0,
            command: 'cat report.txt',
            truncated: true,
            signal: null,
            timed_out: false,
            description: 'Read the report',
            current_dir: '/repo',
            output_file: path,
            total_bytes: 27_113,
          },
        },
        _meta: { eventId: 's1-12', agentTimestampMs: 1796083200000 },
      },
    })
    if (!item) throw new Error('no item')
    return item
  }

  it('stores the full log as one body and rebuilds the preview from it', () => {
    mkdirSync(terminal)
    writeFileSync(file, whole)
    const item = result(file)
    expect(item).toHaveProperty('fullOutput', { file, bytes: 27_113 })
    const done = capture(item)
    expectPreview(done, whole)
    expect(done.toolExecution?.output).toMatchObject({
      capture: 'complete',
      body: { sha256: sha(Buffer.from(whole)), bytes: 27_113 },
    })
    expect(storedBody().equals(Buffer.from(whole))).toBe(true)
  })

  it('keeps only the preview if the log is gone, incomplete, another call’s or outside the session', () => {
    const other = join(root, 'sessions', '%2Frepo', 's2', 'terminal')
    mkdirSync(other, { recursive: true })
    const outside = join(other, `${toolCallId}.log`)
    writeFileSync(outside, whole)
    function expectUnreadable(path: string) {
      const item = result(path)
      const done = capture(item)
      expect(done.toolResult).toBe(item.toolResult)
      expect(done.toolResult).toBeTruthy()
      expect(JSON.stringify(done)).not.toContain(path)
      expect(done.toolExecution?.output?.capture).toBe('truncated')
      expect(done.toolExecution?.output?.body).toBeUndefined()
      expect(spool.list()).toEqual([])
    }
    expectUnreadable(outside)
    symlinkSync(other, terminal, 'dir')
    expectUnreadable(file)
    rmSync(terminal)
    mkdirSync(terminal)
    expectUnreadable(file)
    const wrongCall = join(terminal, 'call-other.log')
    writeFileSync(wrongCall, whole)
    expectUnreadable(wrongCall)
    writeFileSync(file, whole.slice(0, 5000))
    expectUnreadable(file)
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

describe('OpenCode saved tool output', () => {
  // Redacted SQLite part.data from a completed bash command.
  // The shortened state.output can say "(no output)" despite a nonempty saved file.
  function bashResult(outputPath: string): TranscriptItem {
    const [, item] = stampOpencodeItems(
      [
        {
          sessionId: 'ses-1',
          messageId: 'msg-1',
          partId: 'prt-1',
          timeCreated: 1000,
          timeUpdated: 1030,
          messageData: '{"role":"assistant"}',
          partData: JSON.stringify({
            type: 'tool',
            tool: 'bash',
            callID: 'call-1',
            state: {
              status: 'completed',
              input: { command: 'cat report', description: 'Read report' },
              output: `...output truncated...\n\nFull output saved to: ${outputPath}\n\n(no output)`,
              metadata: {
                output: 'report preview',
                exit: 0,
                description: 'Read report',
                truncated: true,
                outputPath,
              },
              title: 'Read report',
              time: { start: 1000, end: 1030 },
            },
          }),
        },
      ],
      'ses-1',
    )
    if (!item) throw new Error('missing tool result')
    return item
  }

  function setup() {
    const roots = harnessRoots('opencode', root, { XDG_DATA_HOME: join(root, 'account') })
    const dir = join(root, 'account', 'opencode', 'tool-output')
    const file = join(dir, 'tool_0123456789abCDefgh12345678')
    const into = createChatBodyCapture({
      spool,
      transcriptPathOf: () => undefined, // SQLite sessions have no transcript tail.
      toolOutputDirOf: () => roots.toolOutput,
    })
    return { dir, file, into }
  }

  it('stores the exact saved bytes and rebuilds the preview without a transcript file', () => {
    const { dir, file, into } = setup()
    mkdirSync(dir, { recursive: true })
    const whole = output(64_000)
    writeFileSync(file, whole)
    const item = bashResult(file)
    expect(item).toMatchObject({ fullOutput: { file }, toolResult: 'report preview' })
    const done = into(SESSION, item)
    expectPreview(done, whole)
    expect(done.toolExecution).toMatchObject({
      status: 'completed',
      durationMs: 30,
      output: { capture: 'complete', body: { sha256: sha(Buffer.from(whole)), bytes: 64_000 } },
    })
    expect(storedBody().equals(Buffer.from(whole))).toBe(true)
    expect(JSON.stringify(done)).not.toContain(file)
  })

  it('keeps only the preview for expired, foreign or linked files', () => {
    const { dir, file, into } = setup()
    const other = join(root, 'other', 'opencode', 'tool-output')
    const outside = join(other, 'tool_123')
    mkdirSync(other, { recursive: true })
    writeFileSync(outside, output(9000))
    mkdirSync(dir, { recursive: true })
    const linked = join(dir, 'tool_link')
    symlinkSync(outside, linked)
    const alias = join(dir, 'tool_alias')
    writeFileSync(join(dir, 'tool_other'), output(9000))
    symlinkSync(join(dir, 'tool_other'), alias)
    for (const path of [file, outside, linked, alias]) {
      const done = into(SESSION, bashResult(path))
      expect(done.toolResult).toBe('report preview')
      expect(done.toolExecution?.output).toEqual({
        capture: 'truncated',
        note: 'The whole output could not be read.',
      })
      expect(done).not.toHaveProperty('fullOutput')
    }
    expect(spool.list()).toEqual([])
  })

  it('does not follow a redirected output folder into another account', () => {
    const { dir, file, into } = setup()
    const other = join(root, 'other')
    mkdirSync(other)
    mkdirSync(join(root, 'account', 'opencode'), { recursive: true })
    symlinkSync(other, dir, 'dir')
    writeFileSync(file, output(9000))
    expect(into(SESSION, bashResult(file)).toolResult).toBe('report preview')
    expect(spool.list()).toEqual([])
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

describe('golden: pi shell logs', () => {
  const logs: string[] = []
  afterEach(() => {
    for (const log of logs.splice(0)) rmSync(log, { force: true })
  })

  const logPath = (dir = tmpdir()) => join(dir, `pi-bash-${randomBytes(8).toString('hex')}.log`)
  function writeLog(path: string, text: string) {
    writeFileSync(path, text, { flag: 'wx', mode: 0o600 })
    logs.push(path)
  }

  // Pi 1.5 JSONL toolResult, with generated output in place of the private text.
  // The last 1,600 lines fit the byte limit. Pi omits the final LF in the record.
  const tail = `${'last line'.padEnd(31, '.')}\n`.repeat(1600).slice(0, -1)
  const whole = `${'first line\n'.repeat(300)}${tail}\n`
  function result(path: string) {
    const mapper = transcriptRecordMapperFor('pi')
    if (!mapper) throw new Error('no pi mapper')
    const [item] = mapper({
      type: 'message',
      id: 'ab5a0a4e',
      parentId: '57f31578',
      timestamp: '2026-12-18T10:00:00.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'call_1',
        toolName: 'bash',
        content: [
          {
            type: 'text',
            text: `${tail}\n\n[Showing lines 301-1900 of 1900 (50.0KB limit). Full output: ${path}]`,
          },
        ],
        details: {
          truncation: {
            content: tail,
            truncated: true,
            truncatedBy: 'bytes',
            totalLines: 1900,
            totalBytes: Buffer.byteLength(whole),
            outputLines: 1600,
            outputBytes: Buffer.byteLength(tail),
            lastLinePartial: false,
            firstLineExceedsLimit: false,
            maxLines: 2000,
            maxBytes: 51200,
          },
          fullOutputPath: path,
        },
        isError: false,
        durationMs: 42,
        timestamp: Date.parse('2026-12-18T10:00:00.000Z'),
      },
    })
    if (!item) throw new Error('no pi result')
    return item
  }

  it('stores the whole log and rebuilds the preview from the original output', () => {
    const path = logPath()
    writeLog(path, whole)
    const done = capture(result(path))
    expectPreview(done, whole)
    expect(done.toolExecution?.output).toMatchObject({
      capture: 'complete',
      body: { bytes: Buffer.byteLength(whole), sha256: sha(Buffer.from(whole)), lines: 1900 },
    })
    expect(storedBody().equals(Buffer.from(whole))).toBe(true)
    expect(JSON.stringify(done)).not.toContain(path)
  })

  it('captures an interactive Bash log without a byte count or final newline', () => {
    const path = logPath()
    const output = `${'é\n'.repeat(1999)}done`
    const text = `first\n${output}`
    writeLog(path, text)
    const mapper = transcriptRecordMapperFor('pi')
    if (!mapper) throw new Error('no pi mapper')
    const [, item] = mapper({
      type: 'message',
      id: 'b1',
      message: {
        role: 'bashExecution',
        command: 'cat log',
        output,
        exitCode: 0,
        cancelled: false,
        truncated: true,
        fullOutputPath: path,
      },
    })
    if (!item) throw new Error('no pi result')
    const done = capture(item)
    expectPreview(done, text)
    expect(done.toolExecution).toMatchObject({ exitCode: 0, output: { capture: 'complete' } })
    expect(storedBody().equals(Buffer.from(text))).toBe(true)
  })

  it('keeps the preview when a log is gone, outside temp, linked, or mismatched', () => {
    const outside = logPath(root)
    writeLog(outside, whole)
    const linked = logPath()
    const target = logPath()
    writeLog(target, whole)
    // An ordinary side file still requires the session's tool-results directory.
    const generic = capture({ ...result(target), fullOutput: { file: target } } as TranscriptItem &
      FullOutputCarrier)
    expect(generic.toolExecution?.output?.body).toBeUndefined()
    symlinkSync(target, linked)
    logs.push(linked)
    const wrongSize = logPath()
    writeLog(wrongSize, `extra\n${whole}`)
    const wrongTail = logPath()
    writeLog(wrongTail, `${whole.slice(0, -2)}!\n`)
    for (const path of [logPath(), outside, linked, wrongSize, wrongTail]) {
      const done = capture(result(path))
      expect(done.toolResult).toMatch(/^last line/)
      expect(done.toolExecution?.output?.tail).toMatch(/^last line/)
      expect(done.toolExecution?.output?.capture).toBe('truncated')
      expect(done.toolExecution?.output?.body).toBeUndefined()
      expect(JSON.stringify(done)).not.toContain(path)
      expect('fullOutput' in done).toBe(false)
    }
    expect(spool.list()).toEqual([])
  })
})

describe('while transcripts are kept off the server (POD-9520)', () => {
  const off = (item: TranscriptItem) =>
    createChatBodyCapture({ spool, transcriptPathOf: () => transcript, copies: () => false })(
      SESSION,
      item,
    )

  it.each([
    'text',
    'file',
  ] as const)('a long output (%s) keeps its preview and says where the rest is', (where) => {
    const whole = output(60_000)
    const file = join(toolResultsDirOf(transcript), 'long.txt')
    writeFileSync(file, whole)
    const done = off({
      id: 'r',
      role: 'tool',
      text: '',
      toolExecution: { output: { capture: 'truncated' } },
      fullOutput: where === 'text' ? { text: whole } : { file },
    } as TranscriptItem & FullOutputCarrier)
    expectPreview(done, whole)
    expect(done.toolExecution?.output).toMatchObject({
      capture: 'truncated',
      note: 'The whole output stays on the machine that ran it.',
    })
    expect(done.toolExecution?.output?.body).toBeUndefined()
    expect(spool.list()).toEqual([])
  })

  it('a short output is whole in its item, as ever', () => {
    const done = off({
      id: 'r',
      role: 'tool',
      text: '',
      fullOutput: { text: 'ok\n' },
    } as TranscriptItem & FullOutputCarrier)
    expect(done.toolResult).toBe('ok\n')
    expect(done.toolExecution?.output).toEqual({ capture: 'complete' })
  })

  it('an image keeps its label only', () => {
    const done = off({
      id: 'i',
      role: 'user',
      text: 'look',
      tags: [{ kind: 'image', label: 'shot.png' }],
      imageSources: [{ tag: 0, base64: 'iVBORw0KGgo=' }],
    } as unknown as TranscriptItem)
    expect(done).toEqual({
      id: 'i',
      role: 'user',
      text: 'look',
      tags: [{ kind: 'image', label: 'shot.png' }],
    })
    expect(spool.list()).toEqual([])
  })
})
