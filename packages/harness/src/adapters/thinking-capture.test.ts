/**
 * THE AGENT'S FINISHED THINKING, KEPT AS ITS OWN ITEM (POD-9052).
 *
 * One golden per harness: a fixture with thinking, in the shape the harness
 * writes it under Podium's launch settings (measured on real session files,
 * 2026-12-17), gives thinking items with the right text and visibility — or,
 * for a harness that records none, gives none and its capability says so.
 * Signatures, redacted data and encrypted content are never copied, and a read
 * that starts in the middle of a message names its items as a whole read does.
 */

import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TranscriptItem } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import { buildBundledDescriptors } from '../descriptors.js'
import { threadItemToItems } from '../driver/families/codex/map.js'
import { fileByteSource } from '../store/byte-source.js'
import { decodeCursor } from '../store/cursor-codec.js'
import { fileIdFor } from '../store/file-chain.js'
import { readFileItems } from '../store/slice.js'
import type { TranscriptRecordMapper } from '../transcript-types.js'
import { antigravityManifest } from './antigravity/index.js'
import { antigravityRecordToItems } from './antigravity/transcript.js'
import { claudeCodeManifest } from './claude-code/index.js'
import { claudeRecordToItems } from './claude-code/transcript.js'
import { codexManifest } from './codex/index.js'
import { codexRecordToItems } from './codex/transcript.js'
import { cursorManifest } from './cursor/index.js'
import { cursorRecordToItems } from './cursor/transcript.js'
import { fixtureManifest } from './fixture/index.js'
import { grokManifest } from './grok/index.js'
import { grokRecordToItems } from './grok/transcript.js'
import { opencodeManifest } from './opencode/index.js'
import { type OpencodeMessagePartRow, opencodeRowsToItems } from './opencode/transcript.js'
import { piManifest } from './pi/index.js'
import { piRecordToItems } from './pi/transcript.js'

/** Every byte a harness keeps out of reach carries this marker in these fixtures. */
const SECRET = 'SECRET-BYTES'
const thoughts = (items: readonly TranscriptItem[]) =>
  items
    .filter((item) => item.role === 'thinking')
    .map((item) => ({ id: item.id, text: item.text, thinking: item.thinking }))

// ---------------------------------------------------------------------------
// Fixtures, one per harness, in the shapes measured on real files.
// ---------------------------------------------------------------------------

const CLAUDE_MESSAGE = 'msg_01thinking'
const claudeRecord = (uuid: string, block: Record<string, unknown>, stop: string | null) => ({
  type: 'assistant',
  uuid,
  timestamp: `2026-12-17T10:00:0${uuid.slice(-1)}.000Z`,
  message: { id: CLAUDE_MESSAGE, role: 'assistant', stop_reason: stop, content: [block] },
})
/** Claude Code writes each block of one API message as its own record. */
const CLAUDE = [
  {
    type: 'user',
    uuid: 'u-0',
    timestamp: '2026-12-17T10:00:00.000Z',
    message: { role: 'user', content: 'Fix the guard' },
  },
  claudeRecord(
    'a-1',
    { type: 'thinking', thinking: 'The guard is inverted.', signature: `${SECRET}-sig` },
    null,
  ),
  claudeRecord('a-2', { type: 'thinking', thinking: '', signature: `${SECRET}-sig2` }, null),
  claudeRecord('a-3', { type: 'redacted_thinking', data: `${SECRET}-data` }, null),
  claudeRecord('a-4', { type: 'text', text: 'Fixed: the guard was inverted.' }, 'end_turn'),
]

const CODEX = [
  {
    timestamp: '2026-12-17T10:00:00.000Z',
    type: 'event_msg',
    payload: { type: 'agent_reasoning', text: 'Patching the guard' },
  },
  {
    timestamp: '2026-12-17T10:00:01.000Z',
    type: 'response_item',
    payload: {
      type: 'reasoning',
      id: 'rs_summary',
      summary: [{ type: 'summary_text', text: '**Patching the guard**' }],
      content: null,
      encrypted_content: `${SECRET}-enc`,
    },
  },
  {
    timestamp: '2026-12-17T10:00:02.000Z',
    type: 'response_item',
    payload: {
      type: 'reasoning',
      id: 'rs_hidden',
      summary: [],
      content: null,
      encrypted_content: `${SECRET}-enc2`,
    },
  },
  {
    timestamp: '2026-12-17T10:00:03.000Z',
    type: 'response_item',
    payload: {
      type: 'reasoning',
      id: 'rs_raw',
      summary: [],
      content: [{ type: 'reasoning_text', text: 'Raw chain of thought.' }],
      encrypted_content: `${SECRET}-enc3`,
    },
  },
  {
    timestamp: '2026-12-17T10:00:04.000Z',
    type: 'response_item',
    payload: {
      type: 'message',
      id: 'msg_1',
      role: 'assistant',
      phase: 'final_answer',
      content: [{ type: 'output_text', text: 'Done.' }],
    },
  },
]

const PI = [
  {
    type: 'message',
    id: 'e1',
    timestamp: '2026-12-17T10:00:01.000Z',
    message: {
      role: 'assistant',
      api: 'openai-completions',
      provider: 'opencode-go',
      stopReason: 'stop',
      content: [
        {
          type: 'thinking',
          thinking: 'Let me check the repo.',
          thinkingSignature: 'reasoning_content',
        },
        { type: 'text', text: 'Checked.' },
      ],
    },
  },
  {
    type: 'message',
    id: 'e2',
    timestamp: '2026-12-17T10:00:02.000Z',
    message: {
      role: 'assistant',
      api: 'anthropic-messages',
      provider: 'anthropic',
      stopReason: 'toolUse',
      content: [
        { type: 'thinking', thinking: 'Orienting first.', thinkingSignature: `${SECRET}-sig` },
        { type: 'thinking', thinking: '', thinkingSignature: `${SECRET}-sig2` },
        {
          type: 'thinking',
          thinking: 'hidden',
          thinkingSignature: `${SECRET}-sig3`,
          redacted: true,
        },
      ],
    },
  },
]

const opencodeRow = (
  partId: string,
  part: Record<string, unknown>,
  providerID = 'openai',
): OpencodeMessagePartRow => ({
  messageId: 'm1',
  partId,
  sessionId: 'ses_1',
  timeCreated: 1797500000000,
  timeUpdated: 1797500001000,
  messageData: JSON.stringify({ id: 'm1', role: 'assistant', providerID, finish: 'stop' }),
  partData: JSON.stringify({ id: partId, type: part.type, ...part }),
})
const OPENCODE = [
  opencodeRow('p1', {
    type: 'reasoning',
    text: '**Updating timezone tests**',
    time: { start: 1797500000100, end: 1797500000900 },
    metadata: { openai: { itemId: 'rs_1', reasoningEncryptedContent: `${SECRET}-enc` } },
  }),
  opencodeRow('p2', {
    type: 'reasoning',
    text: '',
    time: { start: 1797500001000, end: 1797500001500 },
    metadata: { openai: { itemId: 'rs_2', reasoningEncryptedContent: `${SECRET}-enc2` } },
  }),
  opencodeRow(
    'p3',
    {
      type: 'reasoning',
      text: 'A casual greeting.',
      time: { start: 1797500002000, end: 1797500002300 },
    },
    'opencode',
  ),
  // Still being written: no end yet, so not an item.
  opencodeRow('p4', { type: 'reasoning', text: 'Still thinkin', time: { start: 1797500003000 } }),
  opencodeRow('p5', { type: 'text', text: 'Hello!' }),
]

const GROK_SESSION = '01a2-grok-thinking'
let grokEvent = 0
const grokRecord = (update: Record<string, unknown>, ms?: number) => {
  grokEvent += 1
  return {
    method: '_x.ai/session/update',
    params: {
      sessionId: GROK_SESSION,
      update,
      _meta: {
        eventId: `${GROK_SESSION}-${grokEvent}`,
        agentTimestampMs: ms ?? 1797500000000 + grokEvent,
      },
    },
  }
}
const grokText = (sessionUpdate: string, text: string, ms?: number) =>
  grokRecord({ sessionUpdate, content: { type: 'text', text } }, ms)

// ---------------------------------------------------------------------------
// Goldens per harness
// ---------------------------------------------------------------------------

describe('thinking items per harness (POD-9052)', () => {
  it('Claude Code: a summary, or a redacted block with no text, under the record uuid', () => {
    const items = CLAUDE.flatMap((record) => claudeRecordToItems(record))
    expect(thoughts(items)).toEqual([
      { id: 'a-1', text: 'The guard is inverted.', thinking: { visibility: 'summary' } },
      { id: 'a-2', text: '', thinking: { visibility: 'redacted' } },
      { id: 'a-3', text: '', thinking: { visibility: 'redacted' } },
    ])
    expect(items.find((item) => item.role === 'thinking')?.ts).toBe('2026-12-17T10:00:01.000Z')
    // The answer is still the text, and only the text.
    expect(items.filter((item) => item.answer).map((item) => item.text)).toEqual([
      'Fixed: the guard was inverted.',
    ])
  })

  it('Claude: a record holding thinking and text gives each its own id', () => {
    const items = claudeRecordToItems({
      type: 'assistant',
      uuid: 'sdk-1',
      message: {
        id: 'm',
        stop_reason: 'end_turn',
        content: [
          { type: 'thinking', thinking: 'Plan it.', signature: SECRET },
          { type: 'text', text: 'Done.' },
        ],
      },
    })
    expect(items.map((item) => [item.id, item.role])).toEqual([
      ['sdk-1:thinking:0', 'thinking'],
      ['sdk-1', 'assistant'],
    ])
  })

  it('Codex rollout: the summary, else the content, else no text; read from response_item only', () => {
    const items = CODEX.flatMap((record) => codexRecordToItems(record))
    expect(thoughts(items)).toEqual([
      { id: 'rs_summary', text: '**Patching the guard**', thinking: { visibility: 'summary' } },
      { id: 'rs_hidden', text: '', thinking: { visibility: 'redacted' } },
      { id: 'rs_raw', text: 'Raw chain of thought.', thinking: { visibility: 'full' } },
    ])
    expect(items.find((item) => item.role === 'thinking')?.ts).toBe('2026-12-17T10:00:01.000Z')
  })

  it('Codex app-server: a completed reasoning item maps as the rollout does', () => {
    expect(
      thoughts(
        threadItemToItems(
          { type: 'reasoning', id: 'rs_live', summary: ['Patching the guard'], content: ['raw'] },
          '2026-12-17T10:00:05.000Z',
        ),
      ),
    ).toEqual([{ id: 'rs_live', text: 'Patching the guard', thinking: { visibility: 'summary' } }])
    expect(
      thoughts(
        threadItemToItems(
          { type: 'reasoning', id: 'rs_none', summary: [], content: [] },
          undefined,
        ),
      ),
    ).toEqual([{ id: 'rs_none', text: '', thinking: { visibility: 'redacted' } }])
  })

  it('Pi: the reasoning itself on chat completions, a summary on Anthropic, none when redacted', () => {
    const items = PI.flatMap((record) => piRecordToItems(record))
    expect(thoughts(items)).toEqual([
      { id: 'e1:thinking:0', text: 'Let me check the repo.', thinking: { visibility: 'full' } },
      { id: 'e2:thinking:0', text: 'Orienting first.', thinking: { visibility: 'summary' } },
      { id: 'e2:thinking:1', text: '', thinking: { visibility: 'redacted' } },
      { id: 'e2:thinking:2', text: '', thinking: { visibility: 'redacted' } },
    ])
    // Thinking first, then the reply that ended the turn.
    expect(items.slice(0, 2).map((item) => [item.role, item.answer])).toEqual([
      ['thinking', undefined],
      ['assistant', true],
    ])
  })

  it('OpenCode: finished reasoning only, its start as ts and its end as endTs', () => {
    const items = opencodeRowsToItems(OPENCODE)
    expect(thoughts(items).map(({ text, thinking }) => ({ text, thinking }))).toEqual([
      {
        text: '**Updating timezone tests**',
        thinking: { visibility: 'summary', endTs: new Date(1797500000900).toISOString() },
      },
      {
        text: '',
        thinking: { visibility: 'redacted', endTs: new Date(1797500001500).toISOString() },
      },
      {
        text: 'A casual greeting.',
        thinking: { visibility: 'full', endTs: new Date(1797500002300).toISOString() },
      },
    ])
    expect(items.find((item) => item.role === 'thinking')?.ts).toBe(
      new Date(1797500000100).toISOString(),
    )
    expect(items.some((item) => item.text === 'Still thinkin')).toBe(false)
  })

  it("Grok: a summary, named by the last chunk's event and dated by it", () => {
    grokEvent = 0
    const records = [
      grokText('user_message_chunk', 'Run it'),
      grokText('agent_thought_chunk', 'Running the requested command.', 1797500000500),
      grokText('agent_message_chunk', "I'll run that command."),
    ]
    const items = records.flatMap((record) => grokRecordToItems(record))
    const at = new Date(1797500000500).toISOString()
    expect(thoughts(items)).toEqual([
      {
        id: `grok-thinking-${GROK_SESSION}-2`,
        text: 'Running the requested command.',
        thinking: { visibility: 'summary', endTs: at },
      },
    ])
    expect(items.find((item) => item.role === 'thinking')?.ts).toBe(at)
  })

  it('Cursor records no thinking; a reasoning-shaped block never becomes the answer text', () => {
    const items = cursorRecordToItems({
      role: 'assistant',
      id: 'c1',
      message: {
        content: [
          { type: 'reasoning', text: '[REDACTED]' },
          { type: 'thinking', thinking: 'hidden', signature: SECRET },
          { type: 'text', text: 'Hello.' },
        ],
      },
    })
    expect(thoughts(items)).toEqual([])
    expect(items.map((item) => item.text)).toEqual(['Hello.'])
  })

  it('Antigravity records no thinking text', () => {
    const items = antigravityRecordToItems({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-17T10:00:01Z',
      thinking_tokens: 120,
      content: 'Hello back',
    })
    expect(thoughts(items)).toEqual([])
  })

  it('each harness states what it records, and the descriptor carries it', () => {
    const stated = Object.fromEntries(
      [
        claudeCodeManifest,
        codexManifest,
        piManifest,
        opencodeManifest,
        grokManifest,
        cursorManifest,
        antigravityManifest,
        fixtureManifest,
      ].map((manifest) => [manifest.kind, manifest.capabilities.thinking]),
    )
    expect(stated).toEqual({
      'claude-code': 'summary',
      codex: 'summary',
      pi: 'full',
      opencode: 'summary',
      grok: 'summary',
      cursor: 'none',
      antigravity: 'none',
      fixture: 'none',
    })
    for (const descriptor of buildBundledDescriptors())
      expect(descriptor.capabilities.thinking).toBe(stated[descriptor.kind])
  })
})

describe('no hidden reasoning bytes reach an item (POD-9052)', () => {
  it('copies no signature, redacted data or encrypted content, in any harness', () => {
    const items = [
      ...CLAUDE.flatMap((record) => claudeRecordToItems(record)),
      ...CODEX.flatMap((record) => codexRecordToItems(record)),
      ...threadItemToItems(
        { type: 'reasoning', id: 'rs', summary: [], content: [], encrypted_content: SECRET },
        undefined,
      ),
      ...PI.flatMap((record) => piRecordToItems(record)),
      ...opencodeRowsToItems(OPENCODE),
    ]
    expect(items.some((item) => item.role === 'thinking')).toBe(true)
    expect(JSON.stringify(items)).not.toContain(SECRET)
    expect(JSON.stringify(items)).not.toContain('reasoning_content')
  })
})

describe('a read from the middle of a message names its items as a whole read does (POD-9052)', () => {
  let dir: string | undefined
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
    dir = undefined
  })

  async function both(
    records: readonly unknown[],
    mapper: TranscriptRecordMapper,
    from: (items: TranscriptItem[]) => TranscriptItem | undefined,
  ): Promise<{ whole: TranscriptItem[]; window: TranscriptItem[] }> {
    dir = await mkdtemp(join(tmpdir(), 'thinking-ids-'))
    const path = join(dir, 'session.jsonl')
    await writeFile(path, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`)
    const fileId = fileIdFor('thinking-session')
    const whole = await readFileItems(fileByteSource(path), fileId, mapper)
    const start = decodeCursor(from(whole)?.cursor ?? '')?.offset ?? -1
    expect(start).toBeGreaterThan(0)
    const window = await readFileItems(fileByteSource(path), fileId, mapper, {
      start: start - 1,
      end: (await stat(path)).size,
    })
    return { whole, window }
  }

  it('Claude: started at a thinking block in the middle of one API message', async () => {
    const { whole, window } = await both(CLAUDE, claudeRecordToItems, (items) =>
      items.find((item) => item.id === 'a-2'),
    )
    expect(window.map((item) => item.id)).toEqual(['a-2', 'a-3', 'a-4'])
    expect(window).toEqual(whole.slice(-3))
  })

  it('Grok: started at a thought between two replies of one turn', async () => {
    grokEvent = 0
    const records = [
      grokText('user_message_chunk', 'Fix it'),
      grokText('agent_message_chunk', 'Let me look.'),
      grokText('agent_thought_chunk', 'The guard is inverted.'),
      grokText('agent_message_chunk', 'Fixed.'),
      grokRecord({ sessionUpdate: 'turn_completed', prompt_id: 'p', stop_reason: 'end_turn' }),
    ]
    const { whole, window } = await both(records, grokRecordToItems, (items) =>
      items.find((item) => item.role === 'thinking'),
    )
    expect(window.map((item) => item.id)).toEqual(whole.slice(-2).map((item) => item.id))
    expect(window[0]?.id).toBe(`grok-thinking-${GROK_SESSION}-3`)
    expect(window).toEqual(whole.slice(-2))
  })
})

describe('a Grok turn that ends with a thought still marks its answer (POD-9052)', () => {
  it('the reply before the thought is the answer', () => {
    grokEvent = 0
    const records = [
      grokText('user_message_chunk', 'go'),
      grokText('agent_message_chunk', 'Done: the guard was inverted.'),
      grokText('agent_thought_chunk', 'That should be all.'),
      grokRecord({ sessionUpdate: 'turn_completed', prompt_id: 'p', stop_reason: 'end_turn' }),
    ]
    return (async () => {
      const dir = await mkdtemp(join(tmpdir(), 'grok-thought-answer-'))
      try {
        const path = join(dir, 'updates.jsonl')
        await writeFile(path, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`)
        const items = await readFileItems(
          fileByteSource(path),
          fileIdFor(GROK_SESSION),
          grokRecordToItems,
        )
        expect(items.map((item) => [item.role, item.answer])).toEqual([
          ['user', undefined],
          ['assistant', true],
          ['thinking', undefined],
        ])
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })()
  })
})
