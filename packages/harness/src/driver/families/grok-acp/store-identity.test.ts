/**
 * THE DRIVER AND THE STORE NAME A GROK ITEM THE SAME WAY (POD-7003).
 *
 * A chat-view Grok session's latest page is the Store's read of Grok's
 * `updates.jsonl` with the driver's complete items laid over it, merged by item
 * id (apps/server `mergeLatestTranscriptPage`). An item the two sides name
 * differently is shown twice: the user's prompt and Grok's reply each appeared
 * twice in the chat view (POD-6867 acceptance run, reproduced on dev/mw).
 *
 * Grok's file is not its wire. Measured on grok 1.0.70 (POD-7003 probe) and in
 * the 1.0.44 `session/load` replay (`__fixtures__/live-frames.jsonl`): a reply
 * streams as many `agent_message_chunk` updates, each under its own
 * `_meta.eventId`, and the file keeps ONE record of the whole text under the
 * LAST chunk's eventId and time. The prompt's `user_message_chunk` never comes
 * over the wire; the driver reads it from the file. This test builds the file
 * that way from what the fake server sent, and asks that every item the driver
 * shows, and the entry its receipt names, is one the Store reads.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionId, TranscriptItem, TranscriptItemRef } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { grokRecordToItems } from '../../../adapters/grok/transcript.js'
import { fileByteSource } from '../../../store/byte-source.js'
import { readFileItems } from '../../../store/slice.js'
import { streamItemIdOf } from '../../../store/stream-identity.js'
import type { RuntimeEvent, SessionSpec } from '../../host.js'
import {
  testEngineTerms,
  testHarnessContext,
  testSessionTerms,
} from '../../testing/harness-context.js'
import { createMemoryAttachmentStager, createMemoryDriverSlots } from '../../testing/index.js'
import {
  createGrokAcpRuntime,
  type GrokAcpJournalEntry,
  type GrokAcpRuntimeHost,
} from './runtime.js'
import {
  type FakeGrokAcpServer,
  type FakeGrokStoredUpdate,
  startFakeGrokAcpServer,
} from './test-support/fake-acp-server.js'

const spec = (): SessionSpec => ({
  harness: 'grok',
  ...testSessionTerms(),
  harnessContext: testHarnessContext({ kind: 'grok' }),
  selection: {
    auth: 'subscription',
    platform: 'linux',
    available: ['grok-acp'],
    preference: 'grok-acp',
  },
  workdir: '/tmp/grok-store-identity',
  model: {},
  instructions: { supported: false, reason: 'fixture' },
  mcpServers: { supported: false, reason: 'fixture' },
})

type Frame = Record<string, unknown>

function world(): {
  host: GrokAcpRuntimeHost
  serverFor(sessionId: SessionId): FakeGrokAcpServer
  sent(grokSessionId: string): Frame[]
} {
  let seq = 0
  const servers = new Map<SessionId, FakeGrokAcpServer>()
  const entries = new Map<SessionId, GrokAcpJournalEntry>()
  const store = new Map<string, FakeGrokStoredUpdate[]>()
  const frameStore = new Map<string, Frame[]>()
  return {
    serverFor: (sessionId) => {
      const server = servers.get(sessionId)
      if (!server) throw new Error(`no fake Grok server for ${sessionId}`)
      return server
    },
    sent: (grokSessionId) => frameStore.get(grokSessionId) ?? [],
    host: {
      ...testEngineTerms(),
      harnessContextFor: async () => testHarnessContext({ kind: 'grok' }),
      stageAttachment: createMemoryAttachmentStager(),
      bindings: {
        recorded: (id) => entries.get(id),
        bound: (entry) => entries.set(entry.sessionId, entry),
        released: (id) => {
          entries.delete(id)
        },
      },
      now: () => Date.UTC(2026, 10, 17) + ++seq * 1000,
      nativeArchivePollMs: 1,
      mintSessionId: () => `gk-identity-${++seq}` as SessionId,
      readHistory: async () => ({ items: [], hasMore: false }),
      async readNativeUpdates({ grokSessionId, offset }) {
        const bytes = new TextEncoder().encode(
          (frameStore.get(grokSessionId) ?? [])
            .map((frame) => `${JSON.stringify(frame)}\n`)
            .join(''),
        )
        const start = bytes.length < offset ? 0 : offset
        return { offset: start, bytes: bytes.subarray(start) }
      },
      async launch(input) {
        const server = startFakeGrokAcpServer(`grok-native-${input.sessionId}`, {
          store,
          frameStore,
        })
        servers.set(input.sessionId, server)
        return {
          transport: server.transport,
          process: { key: `podium-gk-${input.sessionId}`, pid: 4100 + seq },
          alive: () => server.alive,
          stop: async () => server.crash(),
          kill: async () => server.crash(),
          resources: () => undefined,
        }
      },
    },
  }
}

const updateOf = (frame: Frame): Record<string, unknown> | undefined =>
  ((frame.params as Record<string, unknown> | undefined)?.update as
    | Record<string, unknown>
    | undefined) ?? undefined

/**
 * Grok's `updates.jsonl` for what the server sent: a run of reply chunks is one
 * record of the whole text, under the run's last eventId and time (measured).
 */
function grokFile(frames: readonly Frame[]): string {
  const lines: Frame[] = []
  let run: Frame[] = []
  const flush = (): void => {
    const last = run.at(-1)
    if (!last) return
    const text = run
      .map((frame) => (updateOf(frame)?.content as { text?: string } | undefined)?.text ?? '')
      .join('')
    const params = last.params as Record<string, unknown>
    lines.push({
      ...last,
      params: {
        ...params,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      },
    })
    run = []
  }
  for (const frame of frames) {
    if (updateOf(frame)?.sessionUpdate === 'agent_message_chunk') {
      run.push(frame)
      continue
    }
    flush()
    lines.push(frame)
  }
  flush()
  return lines.map((frame) => `${JSON.stringify(frame)}\n`).join('')
}

async function completeItems(
  handle: { events(after: never): AsyncIterable<RuntimeEvent> },
  cursor: unknown,
  enough: (items: readonly TranscriptItem[]) => boolean,
  ms = 3_000,
): Promise<{ items: TranscriptItem[]; deltaIds: string[] }> {
  const items: TranscriptItem[] = []
  const deltaIds: string[] = []
  const iterator = handle.events(cursor as never)[Symbol.asyncIterator]()
  const deadline = Date.now() + ms
  try {
    while (!enough(items) && Date.now() < deadline) {
      const next = await Promise.race([
        iterator.next(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), deadline - Date.now())),
      ])
      if (next === null || next.done) break
      const event = next.value
      if (event.t !== 'item') continue
      if (event.item.kind === 'complete') items.push(event.item.item)
      else if (event.item.kind === 'delta') deltaIds.push(event.item.itemId)
    }
  } finally {
    void iterator.return?.()
  }
  return { items, deltaIds }
}

describe('a Grok item has one name, live and on disk (POD-7003)', () => {
  it('carries the same terminal log live and on disk, rooted at the session’s Grok home', async () => {
    const w = world()
    const runtime = createGrokAcpRuntime(w.host, createMemoryDriverSlots())
    const home = await mkdtemp(join(tmpdir(), 'grok-log-'))
    try {
      const input = {
        ...spec(),
        harnessContext: testHarnessContext({ kind: 'grok', env: { GROK_HOME: home } }),
      }
      const handle = await runtime.driver.create(input)
      const id = handle.binding.sessionId
      const server = w.serverFor(id)
      const dir = join(home, 'sessions', encodeURIComponent(input.workdir), server.sessionId)
      const transcript = join(dir, 'updates.jsonl')
      expect(runtime.transcriptPathOf(id)).toBe(transcript)
      const before = await handle.snapshot()
      const toolCallId = 'call-report'
      const file = join(dir, 'terminal', `${toolCallId}.log`)
      const text = 'first\n\n... (output truncated) ...\n\nlast\n'
      server.toolCall({ toolCallId, kind: 'execute', title: 'run_terminal_command' })
      server.toolCallUpdate({
        toolCallId,
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text } }],
        rawOutput: {
          type: 'Bash',
          output_for_prompt: `exit: 0 [truncated: showing first/last 20.7 KB of 26.5 KB - full output at: ${file}]\n${text}`,
          truncated: true,
          output_file: file,
          total_bytes: 27113,
        },
      })
      const shown = await completeItems(handle, before.cursor, (items) => items.length >= 2)
      const result = shown.items.find((item) => item.toolResult !== undefined)
      expect(result).toMatchObject({ toolResult: text, fullOutput: { file, bytes: 27113 } })
      await mkdir(dir, { recursive: true })
      await writeFile(transcript, grokFile(w.sent(server.sessionId)))
      const stored = await readFileItems(fileByteSource(transcript), 'grok-log', grokRecordToItems)
      expect(stored.find((item) => item.id === result?.id)).toMatchObject({
        toolResult: text,
        fullOutput: { file, bytes: 27113 },
      })

      const resumed = await runtime.driver.resume(
        { kind: 'grok-session', value: server.sessionId },
        { ...input, workdir: '/tmp/other-worktree' },
      )
      expect(runtime.transcriptPathOf(resumed.binding.sessionId)).toBe(transcript)
    } finally {
      runtime.dispose()
      await rm(home, { recursive: true, force: true })
    }
  })

  it('names every item the driver shows, and the entry its receipt names, as the Store reads them', async () => {
    const w = world()
    const runtime = createGrokAcpRuntime(w.host, createMemoryDriverSlots())
    const dir = await mkdtemp(join(tmpdir(), 'grok-store-identity-'))
    try {
      const handle = await runtime.driver.create(spec())
      // A chat viewer: the reply also streams as preview fragments.
      const release = await handle.watch('fine')
      const before = await handle.snapshot()
      const named: TranscriptItemRef[] = []
      await handle.send(
        { id: 'msg_same', text: 'run pwd' },
        { origin: 'human', delivery: 'when-ready', onTranscriptItem: (item) => named.push(item) },
      )
      const server = w.serverFor(handle.binding.sessionId)
      server.streamAgentText(['let ', 'me ', 'look'])
      server.toolCall({
        toolCallId: 'call-pwd',
        title: 'run_terminal_command',
        kind: 'execute',
        rawInput: { command: 'pwd' },
      })
      server.toolCallUpdate({
        toolCallId: 'call-pwd',
        status: 'completed',
        rawOutput: { output_for_prompt: '/tmp/grok-store-identity' },
      })
      server.streamAgentText(['it ', 'is ', 'the ', 'fixture '])
      server.completeTurn()

      const shown = await completeItems(
        handle,
        before.cursor,
        (items) => items.filter((item) => item.role === 'assistant').length >= 2,
      )
      await expect.poll(() => named.length).toBe(1)

      const file = join(dir, 'updates.jsonl')
      await writeFile(file, grokFile(w.sent(server.sessionId)))
      const stored = await readFileItems(
        fileByteSource(file),
        'grok-store-identity',
        grokRecordToItems,
      )

      // Both sides hold the same conversation under the same names, so the
      // overlay merge joins each pair. The driver emits the prompt's entry only
      // once it has read it back from the file, so emission order is not file
      // order; the merge orders by time, and identity is what this pins.
      const byId = (items: readonly TranscriptItem[]) =>
        items
          .map((item) => [item.id, item.role, item.text || item.toolResult || item.toolUseId])
          .sort(([a], [b]) => String(a).localeCompare(String(b)))
      expect(stored).toHaveLength(5)
      expect(byId(shown.items)).toEqual(byId(stored))
      // The receipt links the message to the entry the chat shows.
      expect(named.map((item) => item.id)).toEqual([
        stored.find((item) => item.role === 'user')?.id,
      ])
      // The live preview still joins its complete reply.
      const replies = shown.items.filter((item) => item.role === 'assistant')
      expect(shown.deltaIds.length).toBeGreaterThan(0)
      expect([...new Set(shown.deltaIds)]).toEqual(replies.map(streamItemIdOf))
      release()
    } finally {
      runtime.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('a Grok thought streams live (POD-9068)', () => {
  it('streams the thought under the name its item keeps as streamId, from its first chunk to what follows it', async () => {
    const w = world()
    const runtime = createGrokAcpRuntime(w.host, createMemoryDriverSlots())
    try {
      const handle = await runtime.driver.create(spec())
      const release = await handle.watch('fine')
      const before = await handle.snapshot()
      await handle.send(
        { id: 'msg_think', text: 'why?' },
        { origin: 'human', delivery: 'when-ready' },
      )
      const server = w.serverFor(handle.binding.sessionId)
      server.streamThought(['Look', 'ing at it.'])
      server.streamAgentText(['Fixed.'])
      server.completeTurn()

      const events: RuntimeEvent[] = []
      const iterator = handle.events(before.cursor as never)[Symbol.asyncIterator]()
      const deadline = Date.now() + 3_000
      const done = () =>
        events.some(
          (event) =>
            event.t === 'item' &&
            event.item.kind === 'complete' &&
            event.item.item.role === 'assistant',
        )
      try {
        while (!done() && Date.now() < deadline) {
          const next = await Promise.race([
            iterator.next(),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), deadline - Date.now())),
          ])
          if (next === null || next.done) break
          events.push(next.value)
        }
      } finally {
        void iterator.return?.()
      }

      const deltas = events.flatMap((event) =>
        event.t === 'item' && event.item.kind === 'delta' ? [event.item] : [],
      )
      const thought = deltas.filter((delta) => delta.thinking)
      const startedAt = thought[0]?.thinking?.startedAt
      expect(thought.map((delta) => [delta.offset, delta.textDelta])).toEqual([
        [0, ''],
        [0, 'Look'],
        [4, 'ing at it.'],
      ])
      expect(new Set(thought.map((delta) => delta.thinking?.startedAt))).toEqual(
        new Set([startedAt]),
      )
      // The answer never carries the mark, and the thought never reaches it.
      const text = deltas.filter((delta) => !delta.thinking)
      const answer = text.map((delta) => delta.textDelta).join('')
      expect(answer.startsWith('Fixed.')).toBe(true)
      expect(answer).not.toContain('Look')
      expect(new Set(text.map((delta) => delta.itemId)).has(thought[0]?.itemId ?? '')).toBe(false)

      const items = events.flatMap((event) =>
        event.t === 'item' && event.item.kind === 'complete' ? [event.item.item] : [],
      )
      const finished = items.filter((item) => item.role === 'thinking')
      expect(finished).toHaveLength(1)
      const item = finished[0]!
      expect(item.text).toBe('Looking at it.')
      expect(new Set(thought.map((delta) => delta.itemId))).toEqual(new Set([streamItemIdOf(item)]))
      expect(item.ts).toBe(startedAt)
      // It ended when the reply's first chunk came.
      const reply = items.find((entry) => entry.role === 'assistant')
      expect(item.thinking?.endTs).toBe(reply?.ts)
      const endMs = Date.parse(item.thinking?.endTs ?? '')
      const startMs = Date.parse(item.ts ?? '')
      expect(endMs).toBeGreaterThanOrEqual(startMs)
      // The finished thought lasts as long as it streamed: from its first
      // chunk to what came after it.
      expect(
        Math.abs(endMs - startMs - (Date.parse(reply?.ts ?? '') - Date.parse(startedAt ?? ''))),
      ).toBeLessThan(1000)
      release()
    } finally {
      runtime.dispose()
    }
  })
})
