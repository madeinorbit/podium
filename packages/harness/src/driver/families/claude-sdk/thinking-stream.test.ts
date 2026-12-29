// A thought streamed by the Claude SDK driver (POD-9068): "Thinking…" from the
// block's start, its words as they come, under the identity its record carries,
// and the record stamped with the stream's start and stop.

import type { SessionId, TranscriptItem } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { claudeRecordToItems } from '../../../adapters/claude-code/transcript.js'
import { streamItemIdOf } from '../../../store/stream-identity.js'
import type { RuntimeEvent } from '../../host.js'
import { testHarnessContext, testSessionTerms } from '../../testing/harness-context.js'
import { createMemoryAttachmentStager, createMemoryDriverSlots } from '../../testing/index.js'
import { createClaudeStreamClient } from './protocol.js'
import {
  type ClaudeSdkRuntimeHost,
  type ClaudeSdkTurnHandle,
  createClaudeSdkRuntime,
} from './runtime.js'

const SESSION = 'claude-sdk-thinking' as SessionId
const RESUME = '00000000-0000-4000-8000-000000000009'
const at = (s: number) => new Date(Date.UTC(2026, 11, 18, 9, 0, 0) + s * 1000).toISOString()

function spec() {
  return {
    harness: 'claude-code' as const,
    ...testSessionTerms(),
    harnessContext: testHarnessContext({ kind: 'claude-code' }),
    selection: {
      auth: 'subscription' as const,
      platform: 'linux' as const,
      available: ['claude-sdk' as const],
      preference: 'claude-sdk' as const,
    },
    workdir: '/tmp/claude-sdk-thinking',
    model: {},
    instructions: { supported: false as const, reason: 'fixture' },
    mcpServers: { supported: false as const, reason: 'fixture' },
  }
}

type StartInput = Parameters<ClaudeSdkRuntimeHost['startTurn']>[0]

function world() {
  let now = at(0)
  let turn: StartInput | undefined
  let feed: ((items: readonly TranscriptItem[]) => void) | undefined
  const host: ClaudeSdkRuntimeHost = {
    stageAttachment: createMemoryAttachmentStager(),
    mintSessionId: () => SESSION,
    mintResumeValue: () => RESUME,
    now: () => now,
    startTurn(input): ClaudeSdkTurnHandle {
      turn = input
      return {
        done: new Promise(() => {}),
        accepted: Promise.resolve(),
        interrupt() {},
        answerPermission() {},
        dispose() {},
      }
    },
    watchTranscript(_target, onItems) {
      feed = onItems
      return {
        stop() {
          feed = undefined
        },
        look() {},
      }
    },
    async readTranscript() {
      return { items: [], hasMore: false }
    },
    async readArchive() {
      return undefined
    },
  }
  const runtime = createClaudeSdkRuntime(host, createMemoryDriverSlots())
  return {
    runtime,
    setNow(value: string) {
      now = value
    },
    turn: () => {
      if (!turn) throw new Error('no turn started')
      return turn
    },
    file: (items: TranscriptItem[]) => feed?.(items),
  }
}

async function collect(handle: { events(from: 'bootstrap'): AsyncIterable<RuntimeEvent> }) {
  const events: RuntimeEvent[] = []
  void (async () => {
    try {
      for await (const event of handle.events('bootstrap')) events.push(event)
    } catch {
      // ends with the runtime
    }
  })()
  return events
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

/** The head of a signature whose kind (2 > 1 > 8) reads "narration". */
const NARRATION_SIGNATURE = btoa('\x08\x04\x12\x0d\x0a\x0b\x42\x09narration')

/** The record Claude Code writes for one thinking block, read by the real reader. */
function thoughtRecord(text: string, ts: string, signature = 'sig'): TranscriptItem[] {
  return claudeRecordToItems({
    type: 'assistant',
    uuid: 'rec-thought-1',
    sessionId: RESUME,
    timestamp: ts,
    message: {
      id: 'msg_1',
      role: 'assistant',
      stop_reason: null,
      content: [{ type: 'thinking', thinking: text, signature }],
    },
  })
}

describe('Claude SDK thinking stream', () => {
  it('streams a thought under its record identity, from an empty snapshot, never as text', async () => {
    const w = world()
    const handle = await w.runtime.createWithId(SESSION, spec())
    const events = await collect(handle)
    await handle.watch('fine')
    await handle.send({ id: 't1', text: 'why?' }, { origin: 'human', delivery: 'when-ready' })
    const input = w.turn()

    w.setNow(at(1))
    input.onThinking?.({ phase: 'start', messageId: 'msg_1' })
    w.setNow(at(2))
    input.onThinking?.({ phase: 'text', messageId: 'msg_1', text: 'The guard runs' })
    w.setNow(at(3))
    input.onThinking?.({ phase: 'text', messageId: 'msg_1', text: 'The guard runs first.' })
    w.setNow(at(13))
    input.onThinking?.({ phase: 'end', messageId: 'msg_1' })
    w.setNow(at(14))
    input.onPartialText('Fixed.', 'msg_1')
    await settle()

    const deltas = events.flatMap((event) =>
      event.t === 'item' && event.item.kind === 'delta' ? [event.item] : [],
    )
    const thought = deltas.filter((delta) => delta.thinking)
    expect(thought[0]).toEqual({
      kind: 'delta',
      itemId: 'msg_1:thinking',
      offset: 0,
      textDelta: '',
      thinking: { startedAt: at(1) },
    })
    expect(thought.map((delta) => [delta.offset, delta.textDelta])).toEqual([
      [0, ''],
      [0, 'The guard runs'],
      [14, ' first.'],
    ])
    expect(thought.every((delta) => delta.itemId === 'msg_1:thinking')).toBe(true)
    // The answer streams on its own identity, without the mark.
    const text = deltas.filter((delta) => !delta.thinking)
    expect(text.map((delta) => [delta.itemId, delta.textDelta])).toEqual([['msg_1', 'Fixed.']])

    // A reconnect in the middle of the answer resends the open thought whole.
    handle.resendInProgress?.()
    await settle()
    const resent = events
      .flatMap((event) => (event.t === 'item' && event.item.kind === 'delta' ? [event.item] : []))
      .slice(deltas.length)
    expect(resent).toContainEqual({
      kind: 'delta',
      itemId: 'msg_1:thinking',
      offset: 0,
      textDelta: 'The guard runs first.',
      thinking: { startedAt: at(1) },
    })

    // The block's record lands: it joins the stream and takes its times.
    const records = thoughtRecord('The guard runs first.', at(13))
    expect(records).toHaveLength(1)
    expect(streamItemIdOf(records[0]!)).toBe('msg_1:thinking')
    w.file(records)
    await settle()
    const finished = events.flatMap((event) =>
      event.t === 'item' && event.item.kind === 'complete' && event.item.item.role === 'thinking'
        ? [event.item.item]
        : [],
    )
    expect(finished).toHaveLength(1)
    const item = finished[0]!
    expect(streamItemIdOf(item)).toBe('msg_1:thinking')
    expect(item.ts).toBe(at(1))
    expect(item.thinking?.endTs).toBe(at(13))
    const streamedMs = Date.parse(at(13)) - Date.parse(thought[0]!.thinking!.startedAt)
    const itemMs = Date.parse(item.thinking!.endTs!) - Date.parse(item.ts!)
    expect(Math.abs(itemMs - streamedMs)).toBeLessThan(1000)
    w.runtime.dispose()
  })

  it('replaces the live thought with the message when it was a progress update (POD-9321)', async () => {
    const w = world()
    const handle = await w.runtime.createWithId(SESSION, spec())
    const events = await collect(handle)
    await handle.watch('fine')
    await handle.send({ id: 't1', text: 'why?' }, { origin: 'human', delivery: 'when-ready' })
    const input = w.turn()
    w.setNow(at(1))
    input.onThinking?.({ phase: 'start', messageId: 'msg_1' })
    input.onThinking?.({ phase: 'text', messageId: 'msg_1', text: 'The run is green.' })
    input.onThinking?.({ phase: 'end', messageId: 'msg_1' })
    w.file(thoughtRecord('The run is green.', at(2), NARRATION_SIGNATURE))
    await settle()

    const finished = events.flatMap((event) =>
      event.t === 'item' && event.item.kind === 'complete' && event.item.item.role !== 'user'
        ? [event.item.item]
        : [],
    )
    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatchObject({ role: 'assistant', text: 'The run is green.' })
    expect(finished[0]).not.toHaveProperty('answer')
    expect(streamItemIdOf(finished[0]!)).toBe('msg_1:thinking')

    // Nothing is left open: a reconnect does not draw the thought again.
    const before = events.length
    handle.resendInProgress?.()
    await settle()
    expect(events.slice(before).filter((event) => event.t === 'item')).toEqual([])
    w.runtime.dispose()
  })
})

describe('Claude stream client: thinking blocks', () => {
  it('reports a thinking block start, its text so far and its stop', async () => {
    const writes: string[] = []
    const lineCbs = new Set<(line: string) => void>()
    const emitLine = (line: string) => {
      for (const cb of [...lineCbs]) cb(line)
    }
    const client = createClaudeStreamClient(
      {
        writeLine: (line) => {
          writes.push(line)
        },
        onLine(cb) {
          lineCbs.add(cb)
          return () => lineCbs.delete(cb)
        },
        onExit: () => () => {},
        close() {},
      },
      {},
    )
    const steps: unknown[] = []
    const partials: string[] = []
    void client
      .turn('hello', {
        onPartialText: (text) => partials.push(text),
        onThinking: (step) => steps.push(step),
        onPermission: () => {},
        emit: () => {},
      })
      .done.catch(() => {})
    // The handshake answer and the session's init, as the CLI gives them.
    const init = writes
      .map((line) => JSON.parse(line))
      .find((msg) => msg.type === 'control_request' && msg.request?.subtype === 'initialize')
    emitLine(
      JSON.stringify({
        type: 'control_response',
        response: { subtype: 'success', request_id: init.request_id, response: {} },
      }),
    )
    emitLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1' }))
    await client.ready
    await vi.waitFor(() => {
      expect(writes.some((line) => JSON.parse(line).type === 'user')).toBe(true)
    })
    const emit = (event: unknown) =>
      emitLine(JSON.stringify({ type: 'stream_event', uuid: 'line', event }))
    emit({ type: 'message_start', message: { id: 'msg_1' } })
    emit({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } })
    emit({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'A' },
    })
    emit({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'B' },
    })
    emit({ type: 'content_block_stop', index: 0 })
    emit({ type: 'content_block_start', index: 1, content_block: { type: 'text' } })
    emit({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Done' } })
    emit({ type: 'content_block_stop', index: 1 })
    expect(steps).toEqual([
      { phase: 'start', messageId: 'msg_1' },
      { phase: 'text', messageId: 'msg_1', text: 'A' },
      { phase: 'text', messageId: 'msg_1', text: 'AB' },
      { phase: 'end', messageId: 'msg_1' },
    ])
    // The thought never reaches the answer's text.
    expect(partials).toEqual(['Done'])
  })
})
