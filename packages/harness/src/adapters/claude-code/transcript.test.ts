import { mailUnreadNudge } from '@podium/commands/mail-stop-nudge'
import { describe, expect, it } from 'vitest'
import { recordUuid, stampCursors } from '../../store/cursor-codec.js'
import { codexRecordToItems } from '../codex/transcript.js'
import { TOOL_INPUT_MAX } from '../shared/tool-input-budget.js'
import {
  claudeRecordColor,
  claudeRecordModel,
  claudeRecordToItems,
  claudeToolCallItem,
  claudeToolResultItem,
  toolInputPreview,
} from './transcript.js'

describe('claudeRecordColor', () => {
  it('reads agentColor from an agent-color record', () => {
    expect(claudeRecordColor({ type: 'agent-color', agentColor: 'green', sessionId: 's' })).toBe(
      'green',
    )
  })
  it('returns undefined for non-color records', () => {
    expect(claudeRecordColor({ type: 'assistant', message: {} })).toBeUndefined()
    expect(claudeRecordColor({ type: 'agent-color' })).toBeUndefined()
    expect(claudeRecordColor(null)).toBeUndefined()
  })
})

describe('claudeRecordModel', () => {
  it('reads message.model from an assistant record', () => {
    expect(claudeRecordModel({ type: 'assistant', message: { model: 'claude-fable-5' } })).toBe(
      'claude-fable-5',
    )
  })
  it('ignores non-assistant records and missing/synthetic models', () => {
    expect(
      claudeRecordModel({ type: 'user', message: { model: 'claude-fable-5' } }),
    ).toBeUndefined()
    expect(claudeRecordModel({ type: 'assistant', message: {} })).toBeUndefined()
    expect(claudeRecordModel({ type: 'assistant', message: { model: '' } })).toBeUndefined()
    // API-error placeholder records carry the '<synthetic>' sentinel — not a model.
    expect(
      claudeRecordModel({ type: 'assistant', message: { model: '<synthetic>' } }),
    ).toBeUndefined()
    expect(claudeRecordModel({ type: 'assistant' })).toBeUndefined()
    expect(claudeRecordModel(null)).toBeUndefined()
  })
})

describe('claudeRecordToItems', () => {
  it('replays uuid-less records with deterministic, unique fallback IDs', () => {
    const records = [
      { type: 'system', content: 'Notice' },
      { type: 'system', subtype: 'away_summary', content: 'Recap' },
      { type: 'system', subtype: 'turn_duration', durationMs: 1200 },
      { type: 'attachment', attachment: { type: 'file', filename: '/tmp/雪.png' } },
      {
        type: 'attachment',
        attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'Next' },
      },
      { type: 'user', isMeta: true, message: { content: '[Image: source: /tmp/a.png]' } },
      { type: 'user', message: { content: 'Hello' } },
      {
        type: 'user',
        message: {
          content: [
            { type: 'text', text: 'Results' },
            { type: 'tool_result', content: 'One' },
            { type: 'tool_result', content: 'Two' },
          ],
        },
      },
      {
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'Working' },
            { type: 'tool_use', name: 'Bash', input: { command: 'pwd' } },
            { type: 'tool_use', name: 'Bash', input: { command: 'ls' } },
          ],
        },
      },
    ]
    const fixture = records.map((record) => JSON.stringify(record)).join('\n')
    const map = () => fixture.split('\n').flatMap((line) => claudeRecordToItems(JSON.parse(line)))
    const ids = map().map((item) => item.id)
    expect(ids).toHaveLength(13)
    expect(map().map((item) => item.id)).toEqual(ids)
    expect(new Set(ids).size).toBe(ids.length)

    // Repeated identical bytes at different offsets must remain separate rows.
    const repeated = `${fixture}\n${fixture}`
    const parse = (fileId = 'claude-file') => {
      let offset = 0
      return repeated.split('\n').flatMap((line) => {
        const record = JSON.parse(line)
        const items = stampCursors(claudeRecordToItems(record), fileId, offset, recordUuid(record))
        offset += new TextEncoder().encode(`${line}\n`).length
        return items
      })
    }
    const first = parse()
    expect(parse()).toEqual(first)
    expect(new Set(first.map((item) => item.id)).size).toBe(first.length)
    expect(first.every((item) => item.id === item.cursor)).toBe(true)
    expect(parse('other-file').map((item) => item.id)).not.toEqual(first.map((item) => item.id))
  })

  it('preserves provider IDs when stamping cursors', () => {
    const record = {
      type: 'assistant',
      uuid: 'turn',
      message: {
        content: [
          { type: 'text', text: 'Working' },
          { type: 'tool_use', id: 'call', name: 'Bash', input: {} },
        ],
      },
    }
    expect(
      stampCursors(claudeRecordToItems(record), 'file', 0, record.uuid).map((item) => item.id),
    ).toEqual(['turn', 'call'])
  })

  it('maps a plain string user prompt', () => {
    const items = claudeRecordToItems({
      type: 'user',
      uuid: 'u1',
      timestamp: '2026-06-12T10:00:00.000Z',
      message: { role: 'user', content: 'fix the bug' },
    })
    expect(items).toEqual([
      { id: 'u1', role: 'user', ts: '2026-06-12T10:00:00.000Z', text: 'fix the bug' },
    ])
  })

  it('harvests uploaded-image source markers into toolPaths + tag labels', () => {
    const items = claudeRecordToItems({
      type: 'user',
      uuid: 'u2',
      timestamp: '2026-06-12T10:00:00.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          {
            type: 'text',
            text: '[Image #1]does this look right?\n[Image: source: /home/u/.podium/uploads/s1/abc.png]',
          },
        ],
      },
    })
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      role: 'user',
      text: 'does this look right?',
      toolPaths: ['/home/u/.podium/uploads/s1/abc.png'],
      tags: [{ kind: 'image', label: 'abc.png' }],
    })
  })

  it('strips the bare [Image #N] placeholder that sits ahead of the prompt', () => {
    // POD-1605: the placeholder carries no path, so path harvesting left it in
    // place and every pasted screenshot showed a literal "[Image #1]" glued to
    // the front of the message. Two images means two placeholders, and the
    // numbered source form must still win the paths.
    const items = claudeRecordToItems({
      type: 'user',
      uuid: 'u9',
      timestamp: '2026-06-12T10:00:00.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'BBBB' } },
          {
            type: 'text',
            text:
              '[Image #1][Image #2]compare these\n' +
              '[Image #1: source: /home/u/.podium/uploads/s1/a.png]\n' +
              '[Image #2: source: /home/u/.podium/uploads/s1/b.png]',
          },
        ],
      },
    })
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      role: 'user',
      text: 'compare these',
      toolPaths: ['/home/u/.podium/uploads/s1/a.png', '/home/u/.podium/uploads/s1/b.png'],
      tags: [
        { kind: 'image', label: 'a.png' },
        { kind: 'image', label: 'b.png' },
      ],
    })
  })

  it('keeps a placeholder-only turn as a text-less media item', () => {
    // The human pasted a screenshot and typed nothing. Stripping both markers
    // empties the text — the item must survive on its tags, not vanish.
    const items = claudeRecordToItems({
      type: 'user',
      uuid: 'u10',
      timestamp: '2026-06-12T10:00:00.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          {
            type: 'text',
            text: '[Image #1]\n[Image: source: /home/u/.podium/uploads/s1/only.png]',
          },
        ],
      },
    })
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      role: 'user',
      text: '',
      toolPaths: ['/home/u/.podium/uploads/s1/only.png'],
      tags: [{ kind: 'image', label: 'only.png' }],
    })
  })

  it('surfaces a marker-only isMeta record as a text-less media item', () => {
    const items = claudeRecordToItems({
      type: 'user',
      isMeta: true,
      uuid: 'm1',
      timestamp: '2026-06-12T10:00:01.000Z',
      message: {
        role: 'user',
        content: [{ type: 'text', text: '[Image: source: /home/u/.podium/uploads/s1/shot.png]' }],
      },
    })
    expect(items).toEqual([
      {
        id: 'm1',
        role: 'user',
        ts: '2026-06-12T10:00:01.000Z',
        text: '',
        // The companion of the prompt it follows, never a prompt entry (POD-5923).
        promptEntry: false,
        toolPaths: ['/home/u/.podium/uploads/s1/shot.png'],
        tags: [{ kind: 'image', label: 'shot.png' }],
      },
    ])
  })

  it('still drops isMeta records with any non-marker content', () => {
    expect(
      claudeRecordToItems({
        type: 'user',
        isMeta: true,
        uuid: 'm2',
        message: { role: 'user', content: 'Base directory for this skill: /x' },
      }),
    ).toEqual([])
  })

  it('maps an assistant turn with text + tool calls into separate items', () => {
    const items = claudeRecordToItems({
      type: 'assistant',
      uuid: 'a1',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me look.' },
          { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls -la' } },
        ],
      },
    })
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({ id: 'a1', role: 'assistant', text: 'Let me look.' })
    expect(items[1]).toMatchObject({
      role: 'tool',
      toolName: 'Bash',
      toolInput: 'ls -la',
      toolUseId: 'toolu_1',
    })
  })

  it('surfaces the Bash description as toolTitle (used for the lone-command batch summary)', () => {
    const items = claudeRecordToItems({
      type: 'assistant',
      uuid: 'a2',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_2',
            name: 'Bash',
            input: {
              command: 'node render.mjs',
              description: 'Render the three chat-view mockups to PNG',
            },
          },
        ],
      },
    })
    expect(items[0]).toMatchObject({
      toolName: 'Bash',
      toolInput: 'node render.mjs',
      toolTitle: 'Render the three chat-view mockups to PNG',
    })
  })

  it('omits toolTitle when the call has no description', () => {
    const items = claudeRecordToItems({
      type: 'assistant',
      uuid: 'a3',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 't', name: 'Read', input: { file_path: '/a.ts' } }],
      },
    })
    expect(items[0]).not.toHaveProperty('toolTitle')
  })

  it('maps tool results (user-typed records) to tool items linked by toolUseId', () => {
    const items = claudeRecordToItems({
      type: 'user',
      uuid: 'u2',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'ok' }] },
        ],
      },
    })
    expect(items).toEqual([
      {
        id: 'u2-result-toolu_1',
        role: 'tool',
        ts: undefined,
        text: '',
        toolResult: 'ok',
        toolExecution: { output: { capture: 'complete' } },
        toolUseId: 'toolu_1',
      },
    ])
  })

  it('tags image and document blocks on user messages', () => {
    const items = claudeRecordToItems({
      type: 'user',
      uuid: 'u3',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'see screenshot' },
          { type: 'image', source: { type: 'base64' } },
          { type: 'document', source: { title: 'spec.pdf' } },
        ],
      },
    })
    expect(items[0]).toMatchObject({
      role: 'user',
      text: 'see screenshot',
      tags: [{ kind: 'image' }, { kind: 'file', label: 'spec.pdf' }],
    })
  })

  it('skips sidechain records and bookkeeping types', () => {
    expect(
      claudeRecordToItems({ type: 'assistant', isSidechain: true, message: { content: [] } }),
    ).toEqual([])
    expect(claudeRecordToItems({ type: 'summary', summary: 'x' })).toEqual([])
    expect(claudeRecordToItems('garbage')).toEqual([])
  })

  it('skips isMeta records (skill-body / slash-command / continuation injections)', () => {
    // Claude Code marks injected, non-user-authored content with isMeta:true — a
    // skill body, a slash-command expansion, an auto "Continue…" prompt — and its
    // own UI hides them. They must not render as user messages in the chat view.
    expect(
      claudeRecordToItems({
        type: 'user',
        uuid: 'm1',
        isMeta: true,
        message: {
          role: 'user',
          content: 'Base directory for this skill: /…/brainstorming\n\n# Brainstorming…',
        },
      }),
    ).toEqual([])
    expect(
      claudeRecordToItems({
        type: 'user',
        uuid: 'm2',
        isMeta: true,
        message: { role: 'user', content: 'Continue from where you left off.' },
      }),
    ).toEqual([])
  })

  it('keeps the first and last 2 kB of a long tool result, and the whole for the daemon', () => {
    const items = claudeRecordToItems({
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 't', content: 'x'.repeat(5000) }],
      },
    })
    expect(items[0]?.toolResult?.length).toBeLessThanOrEqual(2048)
    expect(items[0]?.toolExecution?.output?.tail?.length).toBeLessThanOrEqual(2048)
    expect(items[0]).toMatchObject({ fullOutput: { text: 'x'.repeat(5000) } })
  })

  it('names the side file of an output Claude Code moved out of its record (POD-9059)', () => {
    const path = '/home/person/.claude/projects/-repo/s1/tool-results/b1qekeurp.txt'
    const items = claudeRecordToItems({
      type: 'user',
      uuid: 'u9',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_9',
            content: `<persisted-output>\nOutput too large (33.8KB). Full output saved to: ${path}\n\nPreview (first 2KB):\nline 1\nline 2\n...\n</persisted-output>`,
          },
        ],
      },
    })
    expect(items[0]).toMatchObject({
      toolResult: 'line 1\nline 2',
      toolExecution: { output: { capture: 'truncated' } },
      fullOutput: { file: path },
    })
  })
})

describe('toolInputPreview', () => {
  it('prefers the human-meaningful field', () => {
    expect(toolInputPreview({ command: 'bun test', description: 'Run tests' })).toBe('bun test')
    expect(toolInputPreview({ cmd: 'bun run test:web', workdir: '/repo' })).toBe('bun run test:web')
    expect(toolInputPreview({ file_path: '/a/b.ts' })).toBe('/a/b.ts')
    expect(toolInputPreview({ target_file: '/repo/chat.ts', offset: 10 })).toBe('/repo/chat.ts')
    expect(toolInputPreview({ target_directory: '/repo/packages/transcript' })).toBe(
      '/repo/packages/transcript',
    )
  })
  it('falls back to compact JSON', () => {
    expect(toolInputPreview({ x: 1 })).toBe('{"x":1}')
  })
})

describe('claudeRecordToItems — injected vs real user turns', () => {
  it('drops isMeta synthetic turns (skill/command expansions, SessionStart context)', () => {
    const rec = {
      type: 'user',
      isMeta: true,
      uuid: 'm1',
      message: { role: 'user', content: 'Base directory for this skill: …\n<full skill body>' },
    }
    expect(claudeRecordToItems(rec)).toEqual([])
  })

  it('keeps a genuine user prompt that has an appended <system-reminder> as role "user"', () => {
    const rec = {
      type: 'user',
      uuid: 'u1',
      message: {
        role: 'user',
        content: 'fix the chat view\n<system-reminder>As you answer…</system-reminder>',
      },
    }
    const items = claudeRecordToItems(rec)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ role: 'user' })
    expect(items[0]?.text).toContain('fix the chat view')
  })

  it('drops harness-injected pseudo-user turns (promptSource "system", e.g. task-notification)', () => {
    const rec = {
      type: 'user',
      promptSource: 'system',
      origin: { kind: 'task-notification' },
      uuid: 'tn1',
      message: {
        role: 'user',
        content:
          '<task-notification>\n<task-id>abc</task-id>\nSubagent result…\n</task-notification>',
      },
    }
    expect(claudeRecordToItems(rec)).toEqual([])
  })

  it('keeps a real typed prompt (promptSource "typed")', () => {
    const rec = {
      type: 'user',
      promptSource: 'typed',
      uuid: 'u9',
      message: { role: 'user', content: 'do the thing' },
    }
    const items = claudeRecordToItems(rec)
    expect(items).toHaveLength(1)
    expect(items[0]?.role).toBe('user')
  })

  it('still renders tool_result records even though they are type:"user"', () => {
    const rec = {
      type: 'user',
      promptSource: 'system',
      uuid: 'tr1',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
      },
    }
    const items = claudeRecordToItems(rec)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ role: 'tool', toolResult: 'ok' })
  })

  it('strips a prepended <system-reminder> and keeps the real prompt (e.g. "Yes")', () => {
    const rec = {
      type: 'user',
      promptSource: 'queued',
      uuid: 'q1',
      message: {
        role: 'user',
        content:
          '<system-reminder>Message sent at Sun 2026-06-14 20:37:24 UTC.</system-reminder>\nYes',
      },
    }
    const items = claudeRecordToItems(rec)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ role: 'user', text: 'Yes' })
    expect(items[0]?.text).not.toContain('system-reminder')
  })

  it('drops a user turn that is wholly a <system-reminder> (no real prompt left)', () => {
    const rec = {
      type: 'user',
      uuid: 'sr1',
      message: {
        role: 'user',
        content: '<system-reminder>Background context…</system-reminder>\n',
      },
    }
    expect(claudeRecordToItems(rec)).toEqual([])
  })

  // Both wordings Claude Code emits, in both content shapes it emits them in: a
  // plain stop arrives as string content, while stopping mid-tool arrives as a
  // lone text block in array content. Exact-equality on the bare wording missed
  // the tool-use variant entirely and it rendered as an ordinary "You" bubble
  // (POD-605).
  const interruptMarkers = [
    '[Request interrupted by user]',
    '[Request interrupted by user for tool use]',
  ]

  for (const marker of interruptMarkers) {
    it(`flags "${marker}" as an event but keeps role "user" (recognized, not reclassified)`, () => {
      const rec = {
        type: 'user',
        uuid: 'int1',
        message: { role: 'user', content: [{ type: 'text', text: marker }] },
      }
      const items = claudeRecordToItems(rec)
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({ role: 'user', event: 'interrupt' })
    })

    it(`flags "${marker}" when it arrives as string content`, () => {
      const rec = { type: 'user', uuid: 'int2', message: { role: 'user', content: marker } }
      expect(claudeRecordToItems(rec)[0]).toMatchObject({ role: 'user', event: 'interrupt' })
    })
  }

  it('does not flag a typed prompt that merely mentions the marker', () => {
    const rec = {
      type: 'user',
      uuid: 'int3',
      message: {
        role: 'user',
        content: 'why does [Request interrupted by user] show up as a bubble?',
      },
    }
    expect(claudeRecordToItems(rec)[0]?.event).toBeUndefined()
  })
})

describe('claudeRecordToItems — final answer vs intermediate narration', () => {
  const asst = (stop_reason: string, text: string) => ({
    type: 'assistant',
    uuid: `a-${stop_reason}`,
    message: { role: 'assistant', stop_reason, content: [{ type: 'text', text }] },
  })

  it('marks turn-ending assistant text (stop_reason end_turn) as answer:true', () => {
    const [item] = claudeRecordToItems(asst('end_turn', 'Here is the final answer.'))
    expect(item).toMatchObject({ role: 'assistant', answer: true })
  })

  it('treats stop_sequence the same as end_turn', () => {
    const [item] = claudeRecordToItems(asst('stop_sequence', 'Done.'))
    expect(item?.answer).toBe(true)
  })

  it('does NOT mark intermediate narration (stop_reason tool_use) as answer', () => {
    const [item] = claudeRecordToItems(asst('tool_use', 'Let me check that now…'))
    expect(item).toMatchObject({ role: 'assistant' })
    expect(item?.answer).toBeUndefined()
  })

  it('keeps a thinking-only record as a thought, never as text or an answer (POD-9052)', () => {
    const rec = {
      type: 'assistant',
      uuid: 'a-think',
      message: {
        role: 'assistant',
        stop_reason: 'tool_use',
        content: [{ type: 'thinking', thinking: 'hmm', signature: 'x' }],
      },
    }
    expect(claudeRecordToItems(rec)).toEqual([
      { id: 'a-think', role: 'thinking', text: 'hmm', thinking: { visibility: 'summary' } },
    ])
  })

  /** The head of a real signature (Claude Code 2.1.358): bytes 2 > 1 > 8 name the
   *  kind of block. The rest, which only the API can read, is left out. */
  const signed = (kind: string): string => {
    const field = (tag: number, body: number[]): number[] => [tag, body.length, ...body]
    const name = [...new TextEncoder().encode(kind)]
    const header = [0x08, 0x24, 0x18, 0x02, 0x38, 0x01, ...field(0x42, name)]
    return btoa(String.fromCharCode(0x08, 0x04, ...field(0x12, field(0x0a, header))))
  }
  const blocks = (content: unknown[], stop_reason = 'tool_use') => ({
    type: 'assistant',
    uuid: 'a-note',
    message: { id: 'msg_1', role: 'assistant', stop_reason, content },
  })

  it('reads a progress update signed as narration as a message, not a thought (POD-9321)', () => {
    const rec = blocks([
      { type: 'thinking', thinking: 'The run is green.\n\n', signature: signed('narration') },
    ])
    expect(claudeRecordToItems(rec)).toEqual([
      { id: 'a-note', role: 'assistant', text: 'The run is green.', streamId: 'msg_1:thinking' },
    ])
  })

  it('never marks a progress update as the answer, whatever ended the turn (POD-9321)', () => {
    const rec = blocks(
      [
        { type: 'thinking', thinking: 'Checking.', signature: signed('narration') },
        { type: 'text', text: 'Done.' },
      ],
      'end_turn',
    )
    expect(claudeRecordToItems(rec)).toEqual([
      {
        id: 'a-note:thinking:0',
        role: 'assistant',
        text: 'Checking.',
        streamId: 'msg_1:thinking',
      },
      { id: 'a-note', role: 'assistant', text: 'Done.', streamId: 'msg_1', answer: true },
    ])
  })

  it('keeps reasoning, and any signature it cannot read, as a thought (POD-9321)', () => {
    const narration = signed('narration')
    for (const signature of [signed('thinking'), narration.slice(0, 12), '%%%', '', undefined]) {
      const [item] = claudeRecordToItems(blocks([{ type: 'thinking', thinking: 'hmm', signature }]))
      expect(item).toMatchObject({ role: 'thinking', thinking: { visibility: 'summary' } })
    }
    const [empty] = claudeRecordToItems(
      blocks([{ type: 'thinking', thinking: '', signature: narration }]),
    )
    expect(empty).toMatchObject({ role: 'thinking', thinking: { visibility: 'redacted' } })
  })
})

describe('claudeRecordToItems — AskUserQuestion tool', () => {
  it('carries the structured question input and previews the question text', () => {
    const rec = {
      type: 'assistant',
      uuid: 'a-ask',
      message: {
        role: 'assistant',
        stop_reason: 'tool_use',
        content: [
          {
            type: 'tool_use',
            id: 'tu1',
            name: 'AskUserQuestion',
            input: {
              questions: [
                {
                  question: 'Pick a mode?',
                  header: 'Mode',
                  multiSelect: false,
                  options: [
                    { label: 'A', description: 'first' },
                    { label: 'B', description: 'second' },
                  ],
                },
              ],
            },
          },
        ],
      },
    }
    const [item] = claudeRecordToItems(rec)
    expect(item).toMatchObject({
      role: 'tool',
      toolName: 'AskUserQuestion',
      toolInput: 'Pick a mode?',
    })
    expect(JSON.parse(item?.toolInputJson ?? '{}').questions[0].options).toHaveLength(2)
  })

  // The card only exists when toolInputJson does, so the size cap sheds the
  // heavy optional field instead of dropping the payload and, with it, the
  // operator's only way to answer (POD-708).
  const askWith = (options: unknown[]) =>
    claudeRecordToItems({
      type: 'assistant',
      uuid: 'a-ask-big',
      message: {
        role: 'assistant',
        stop_reason: 'tool_use',
        content: [
          {
            type: 'tool_use',
            id: 'tu-big',
            name: 'AskUserQuestion',
            input: { questions: [{ question: 'Which layout?', options }] },
          },
        ],
      },
    })[0]

  it('trims oversized option previews rather than dropping the question card', () => {
    const item = askWith([
      { label: 'A', preview: 'A'.repeat(30_000) },
      { label: 'B', preview: 'B'.repeat(30_000) },
    ])
    expect(item?.toolInputJson).toBeDefined()
    const parsed = JSON.parse(item?.toolInputJson ?? '{}')
    expect(parsed.questions[0].options.map((o: { label: string }) => o.label)).toEqual(['A', 'B'])
    // Trimmed, marked as trimmed, and still a preview.
    const preview: string = parsed.questions[0].options[0].preview
    expect(preview.length).toBeLessThan(30_000)
    expect(preview.endsWith('\n…')).toBe(true)
  })

  it('drops previews entirely before it gives up on the card', () => {
    // Enough options that even the shortest preview budget still overflows, so
    // the last rung before giving up is the one that has to hold.
    const item = askWith(
      Array.from({ length: 150 }, (_, i) => ({ label: `opt ${i}`, preview: 'x'.repeat(20_000) })),
    )
    const parsed = JSON.parse(item?.toolInputJson ?? '{}')
    expect(parsed.questions[0].options).toHaveLength(150)
    expect(parsed.questions[0].options[0].preview).toBeUndefined()
  })

  it('keeps a preview untouched when the payload already fits', () => {
    const item = askWith([{ label: 'A', preview: 'frame 1\n[ box ]' }])
    expect(JSON.parse(item?.toolInputJson ?? '{}').questions[0].options[0].preview).toBe(
      'frame 1\n[ box ]',
    )
  })

  it('carries a file-edit payload on Edit so chat can unfold the diff', () => {
    const rec = {
      type: 'assistant',
      uuid: 'a-edit',
      message: {
        role: 'assistant',
        stop_reason: 'tool_use',
        content: [
          {
            type: 'tool_use',
            id: 'tu-edit',
            name: 'Edit',
            input: {
              file_path: '/repo/apps/web/src/features/chat/ToolBlock.tsx',
              old_string: 'const open = false',
              new_string: 'const open = true',
            },
          },
        ],
      },
    }
    const [item] = claudeRecordToItems(rec)
    expect(item).toMatchObject({
      toolName: 'Edit',
      toolInput: '/repo/apps/web/src/features/chat/ToolBlock.tsx',
    })
    expect(JSON.parse(item?.toolInputJson ?? '{}')).toMatchObject({
      kind: 'file-edit',
      path: '/repo/apps/web/src/features/chat/ToolBlock.tsx',
      mode: 'replace',
      added: 1,
      removed: 1,
    })
  })

  it('keeps shell command payloads distinct from question inputs', () => {
    const rec = {
      type: 'assistant',
      uuid: 'a-bash',
      message: {
        role: 'assistant',
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'tu2', name: 'Bash', input: { command: 'ls' } }],
      },
    }
    const [item] = claudeRecordToItems(rec)
    expect(JSON.parse(item?.toolInputJson ?? 'null')).toEqual({
      kind: 'shell-command',
      command: 'ls',
    })
    expect(item).toMatchObject({ toolName: 'Bash', toolInput: 'ls' })
  })
})

describe('claudeRecordToItems toolPaths', () => {
  it('extracts file_path from a tool_use block', () => {
    const items = claudeRecordToItems({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/repo/a.ts' } }],
      },
    })
    expect(items.some((i) => i.toolPaths?.includes('/repo/a.ts'))).toBe(true)
  })

  it('extracts an @-mention file attachment path', () => {
    const items = claudeRecordToItems({
      type: 'attachment',
      attachment: { type: 'file', filename: '/repo/spec.md', displayPath: 'spec.md' },
    })
    expect(items.some((i) => i.toolPaths?.includes('/repo/spec.md'))).toBe(true)
  })

  // ATTACHMENT BOOKKEEPING IS NOT A USER TURN (POD-1171). Every file-bearing
  // attachment subtype used to become a role:'user' item, so the chat drew an
  // empty right-aligned "You" bubble holding a file chip — seconds after the
  // AGENT's own Bash call rewrote the file. Only the operator's @mention
  // ('file') becomes a user attachment; edited-file notices belong to the system.
  it('surfaces an edited_text_file as a system notice, never a user turn)', () => {
    const items = claudeRecordToItems({
      type: 'attachment',
      attachment: { type: 'edited_text_file', filename: '/repo/b.ts', snippet: '...' },
    })
    expect(items).toMatchObject([
      {
        role: 'system',
        text: 'File changed: /repo/b.ts',
        toolPaths: ['/repo/b.ts'],
        systemKind: 'file-changed',
      },
    ])
  })

  // POD-2179: straight after a tool call the notice is the agent's own edit
  // echoing back (a formatter hook, a shell rewrite) — nothing for the reader.
  it('drops an edited_text_file notice that closes a tool call', () => {
    const notice = {
      type: 'attachment',
      attachment: { type: 'edited_text_file', filename: '/repo/b.ts', snippet: '...' },
    }
    const hook = {
      type: 'attachment',
      attachment: { type: 'hook_success', hookEvent: 'PostToolUse', hookName: 'PostToolUse:Bash' },
    }
    const result = {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
      },
    }
    expect(claudeRecordToItems(notice, hook)).toEqual([])
    expect(claudeRecordToItems(notice, result)).toEqual([])
    // At a turn's start, or behind another notice, something outside the turn
    // changed the file: it stays.
    const prompt = { type: 'user', message: { role: 'user', content: 'go on' } }
    const stop = { type: 'attachment', attachment: { type: 'hook_success', hookEvent: 'Stop' } }
    for (const previous of [prompt, stop, notice, undefined])
      expect(claudeRecordToItems(notice, previous)).toMatchObject([{ systemKind: 'file-changed' }])
  })

  it('drops a compact_file_reference attachment (context carried across a seam)', () => {
    const items = claudeRecordToItems({
      type: 'attachment',
      attachment: { type: 'compact_file_reference', filename: '/repo/DESIGN.md' },
    })
    expect(items).toEqual([])
  })

  it('drops attachment subtypes that carry no file at all', () => {
    expect(
      claudeRecordToItems({ type: 'attachment', attachment: { type: 'nested_memory' } }),
    ).toEqual([])
    // 'file' without a filename is not renderable either.
    expect(claudeRecordToItems({ type: 'attachment', attachment: { type: 'file' } })).toEqual([])
  })

  // THE MID-TURN PROMPT (POD-1468). A message typed while the agent is working
  // is taken as queued input and folded into the running turn, so it is written
  // ONLY as a queued_command attachment — never as a type:'user' record. This
  // branch dropped it, which left the feed showing answers with no question, and
  // left the chat's optimistic bubble stuck below those answers (it retires on a
  // matching user item, and none ever came).
  it('renders a human queued_command as the user turn it is', () => {
    const items = claudeRecordToItems({
      type: 'attachment',
      uuid: 'c0b7ca65',
      timestamp: '2026-08-21T14:04:01.755Z',
      attachment: {
        type: 'queued_command',
        prompt: 'Is there any drawback to this change?',
        commandMode: 'prompt',
        origin: { kind: 'human' },
        timestamp: '2026-08-21T14:03:51.441Z',
      },
    })
    expect(items).toEqual([
      {
        id: 'c0b7ca65',
        role: 'user',
        // The ENQUEUE time, not the moment the turn swallowed it — this is what
        // sorts the question back above the answer it caused.
        ts: '2026-08-21T14:03:51.441Z',
        text: 'Is there any drawback to this change?',
      },
    ])
  })

  // Nine in ten queued_command records are these: the harness waking the agent
  // with a background-task result. Same drop the promptSource:'system' turns get.
  it('drops a task-notification queued_command (harness wakeup, not a prompt)', () => {
    expect(
      claudeRecordToItems({
        type: 'attachment',
        attachment: {
          type: 'queued_command',
          prompt: '<task-notification><task-id>bdn4</task-id></task-notification>',
          commandMode: 'task-notification',
          timestamp: '2026-08-21T14:03:51.441Z',
        },
      }),
    ).toEqual([])
  })

  // A peer session's cross-session message is real, but it is not the operator;
  // rendering it as a "You" bubble would say it was.
  it('drops a queued_command from a non-human origin', () => {
    expect(
      claudeRecordToItems({
        type: 'attachment',
        attachment: {
          type: 'queued_command',
          prompt: '<cross-session-message from="uds:/run/…">status?</cross-session-message>',
          commandMode: 'prompt',
          origin: { kind: 'peer' },
        },
      }),
    ).toEqual([])
  })

  // Older transcripts wrote no `origin` at all. By then commandMode has already
  // excluded the injected kinds, so the prompt is the human's.
  it('keeps a queued_command with no origin field', () => {
    const [item] = claudeRecordToItems({
      type: 'attachment',
      uuid: 'u9',
      attachment: { type: 'queued_command', prompt: 'go on', commandMode: 'prompt' },
    })
    expect(item?.role).toBe('user')
    expect(item?.text).toBe('go on')
  })

  // An image pasted into the composer mid-turn rides in as the same marker text
  // a normal user turn carries; harvest it rather than print the raw marker.
  it('harvests image markers out of a queued_command prompt', () => {
    const [item] = claudeRecordToItems({
      type: 'attachment',
      uuid: 'u10',
      attachment: {
        type: 'queued_command',
        prompt: 'look at this\n[Image: source: /up/shot.png]',
        commandMode: 'prompt',
        origin: { kind: 'human' },
      },
    })
    expect(item?.text).toBe('look at this')
    expect(item?.toolPaths).toEqual(['/up/shot.png'])
    expect(item?.tags).toEqual([{ kind: 'image', label: 'shot.png' }])
  })

  it('drops a queued_command whose prompt is empty', () => {
    expect(
      claudeRecordToItems({
        type: 'attachment',
        attachment: { type: 'queued_command', prompt: '   ', commandMode: 'prompt' },
      }),
    ).toEqual([])
  })

  // Duplicate-key guard: two 'file' attachment records for the SAME path (a
  // re-mention, or one restored either side of a compaction) must produce
  // DIFFERENT ids so React does not warn about duplicate keys in the chat view.
  it('produces distinct ids for two attachment records with the same filename', () => {
    const filename = '/repo/spec.md'
    const record = { type: 'attachment', attachment: { type: 'file', filename } }
    const [item1] = stampCursors(claudeRecordToItems(record), 'file', 0, null)
    const [item2] = stampCursors(claudeRecordToItems(record), 'file', 100, null)
    expect(item1).toBeDefined()
    expect(item2).toBeDefined()
    expect(item1!.id).not.toBe(item2!.id)
    // Both must still carry the filename in toolPaths
    expect(item1!.toolPaths).toContain(filename)
    expect(item2!.toolPaths).toContain(filename)
  })

  it('maps a turn_duration system record to a duration item (Churned for…)', () => {
    const items = claudeRecordToItems({
      type: 'system',
      subtype: 'turn_duration',
      uuid: 'd1',
      timestamp: '2026-06-18T14:29:53.029Z',
      durationMs: 479963,
    })
    expect(items).toEqual([
      {
        id: 'd1',
        role: 'system',
        ts: '2026-06-18T14:29:53.029Z',
        text: '',
        systemKind: 'duration',
        durationMs: 479963,
      },
    ])
  })

  it('hides a clean stop_hook_summary and keeps hook errors or a halt', () => {
    const summary = { type: 'system', subtype: 'stop_hook_summary', uuid: 'h1', hookCount: 1 }
    expect(
      claudeRecordToItems({ ...summary, hookErrors: [], preventedContinuation: false }),
    ).toEqual([])
    expect(
      claudeRecordToItems({ ...summary, hookErrors: ['connect ECONNREFUSED 127.0.0.1:45777'] }),
    ).toEqual([
      {
        id: 'h1',
        role: 'system',
        text: 'Stop hook reported: connect ECONNREFUSED 127.0.0.1:45777',
      },
    ])
    expect(
      claudeRecordToItems({ ...summary, preventedContinuation: true, stopReason: 'Tests failed' }),
    ).toMatchObject([{ text: 'A stop hook halted the agent: Tests failed' }])
    // Podium's mail nudge is a block reason for the agent; the human sees the mail.
    expect(
      claudeRecordToItems({ ...summary, hookErrors: [mailUnreadNudge(1, ['issue:#27'])] }),
    ).toEqual([])
  })

  it('maps an away_summary system record to a recap item', () => {
    const items = claudeRecordToItems({
      type: 'system',
      subtype: 'away_summary',
      uuid: 's1',
      content: 'Fixed the title bug. (disable recaps in /config)',
    })
    expect(items[0]).toMatchObject({
      role: 'system',
      systemKind: 'recap',
      text: 'Fixed the title bug. (disable recaps in /config)',
    })
  })

  it('keeps other content-bearing system records as plain system items', () => {
    const items = claudeRecordToItems({
      type: 'system',
      subtype: 'informational',
      uuid: 's2',
      content: 'Remote Control disconnected',
    })
    expect(items[0]).toMatchObject({ role: 'system', text: 'Remote Control disconnected' })
    expect(items[0]!.systemKind).toBeUndefined()
  })

  it('carries SendUserFile paths (the files array) into toolPaths', () => {
    const items = claudeRecordToItems({
      type: 'assistant',
      uuid: 'a9',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_suf',
            name: 'SendUserFile',
            input: { files: ['/tmp/a.png', '/tmp/b.png'], caption: 'shots', status: 'normal' },
          },
        ],
      },
    })
    expect(items[0]).toMatchObject({ role: 'tool', toolName: 'SendUserFile' })
    expect(items[0]!.toolPaths).toEqual(['/tmp/a.png', '/tmp/b.png'])
  })
})

describe('one shape for a tool item, live and on reload (POD-3050)', () => {
  // The Claude SDK driver publishes a tool call the moment the model issues it;
  // a reload re-reads the same call from the harness's own JSONL. Two code
  // paths, one item — if they drift, the same conversation renders one way live
  // and another way after a refresh. These assert they agree by construction.
  const INPUT = { command: 'cat /tmp/fixture.txt', description: 'read the fixture' }

  it('builds the same call item the JSONL parser does', () => {
    const [fromRecord] = claudeRecordToItems({
      type: 'assistant',
      uuid: 'rec-1',
      timestamp: '2026-08-28T00:00:00.000Z',
      message: {
        content: [{ type: 'tool_use', id: 'toolu_live', name: 'Bash', input: INPUT }],
      },
    })
    const live = claudeToolCallItem({
      id: 'toolu_live',
      toolName: 'Bash',
      input: INPUT,
      batchId: 'rec-1',
      ts: '2026-08-28T00:00:00.000Z',
      toolUseId: 'toolu_live',
    })
    expect(live).toStrictEqual(fromRecord)
    // Not a bare shape check: the fields a renderer actually reads are present.
    expect(live).toMatchObject({
      role: 'tool',
      text: '',
      toolName: 'Bash',
      toolInput: 'cat /tmp/fixture.txt',
      toolTitle: 'read the fixture',
      toolUseId: 'toolu_live',
    })
  })

  it('builds the same result item the JSONL parser does', () => {
    const [fromRecord] = claudeRecordToItems({
      type: 'user',
      uuid: 'rec-2',
      timestamp: '2026-08-28T00:00:01.000Z',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'toolu_live', content: 'MARKER-OK' }],
      },
    })
    const live = claudeToolResultItem({
      id: 'rec-2-result-toolu_live',
      output: 'MARKER-OK',
      ts: '2026-08-28T00:00:01.000Z',
      toolUseId: 'toolu_live',
    })
    expect(live).toStrictEqual(fromRecord)
  })

  it('gives an output-less tool an empty result rather than none', () => {
    // Absent content and empty content are the same fact: the call returned.
    expect(claudeToolResultItem({ id: 'r', output: undefined, toolUseId: 't' }).toolResult).toBe('')
    expect(claudeToolResultItem({ id: 'r', output: [], toolUseId: 't' }).toolResult).toBe('')
    expect(claudeToolResultItem({ id: 'r', output: '', toolUseId: 't' })).toHaveProperty(
      'toolResult',
    )
  })
})

describe('retained shell commands', () => {
  function commands(command: string) {
    const input = { command }
    const claude = claudeRecordToItems({
      type: 'assistant',
      uuid: 'command-record',
      message: { content: [{ type: 'tool_use', id: 'call', name: 'Bash', input }] },
    })[0]
    const codex = codexRecordToItems({
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'exec_command',
        call_id: 'call',
        arguments: JSON.stringify({ cmd: command }),
      },
    })[0]
    if (!claude || !codex) throw new Error('Missing command item')
    const live = claudeToolCallItem({ id: 'call', toolName: 'Bash', input })
    expect(live.toolInputJson).toBe(claude.toolInputJson)
    // The compatibility field is a preview; the typed input owns retained text.
    expect(codex.toolInputJson).toBeUndefined()
    expect(codex.toolInput?.length ?? 0).toBeLessThanOrEqual(160)
    const retained = codex.toolExecution?.inputs?.[0]
    expect(retained).toBeDefined()
    expect(command.startsWith(retained?.text ?? '')).toBe(true)
    expect(retained?.text.length).toBeLessThanOrEqual(TOOL_INPUT_MAX)
    if (command.length > TOOL_INPUT_MAX) {
      expect(retained?.capture).toBe('truncated')
      expect(retained?.text.length).toBeGreaterThan(160)
    } else {
      expect(retained?.text === command).toBe(true)
      expect(retained?.capture).toBe('complete')
    }
    return claude
  }

  it.each([
    'echo short',
    `printf '%s\n' "${'a'.repeat(400)}"\necho tail`,
    '',
  ])('retains command text independently of the bounded preview: %s', (command) => {
    const item = commands(command)
    expect(item.toolInput?.length).toBeLessThanOrEqual(161)
    if (command.length > 160) expect(item.toolInput).toBe(`${command.slice(0, 160)}…`)
    expect(JSON.parse(item.toolInputJson ?? 'null')).toEqual({ kind: 'shell-command', command })
    expect(JSON.parse(JSON.stringify(item)).toolInputJson).toBe(item.toolInputJson)
  })

  it.each(['x', '\u0000', '雪', '😀'])('bounds oversized serialized commands: %s', (unit) => {
    const command = unit.repeat(100_000)
    const item = commands(command)
    expect(item.toolInput?.length).toBeLessThanOrEqual(161)
    expect(item.toolInputJson?.length).toBeLessThanOrEqual(TOOL_INPUT_MAX)
    const payload = JSON.parse(item.toolInputJson ?? 'null')
    expect(payload.kind).toBe('shell-command')
    expect(payload.truncated).toBe(true)
    expect(payload.command.length).toBeGreaterThan(160)
    expect(command.startsWith(payload.command)).toBe(true)
    expect(payload.command.length).toBeLessThan(command.length)
  })

  it('does not retain unrelated tool arguments or invent missing commands', () => {
    for (const [toolName, input] of [
      ['Read', { command: 'not a shell call' }],
      ['Bash', { description: 'no command', env: 'private' }],
      ['Bash', { command: 123 }],
    ] as const) {
      expect(claudeToolCallItem({ id: 'call', toolName, input }).toolInputJson).toBeUndefined()
    }
    const item = claudeToolCallItem({
      id: 'call',
      toolName: 'Bash',
      input: { command: 'ls', env: 'private' },
    })
    expect(JSON.parse(item.toolInputJson ?? 'null')).toEqual({
      kind: 'shell-command',
      command: 'ls',
    })
  })
})

it.each([
  '/uploads/shot.png',
  'C:\\uploads\\shot.png',
  'c:/uploads/shot.png',
])('machine paths: Claude file and image labels for %s', (path) => {
  const records = [
    { type: 'attachment', attachment: { type: 'file', filename: path } },
    { type: 'user', isMeta: true, message: { content: `[Image: source: ${path}]` } },
    {
      type: 'user',
      message: {
        content: [
          { type: 'image', source: { type: 'base64' } },
          { type: 'text', text: `[Image: source: ${path}]` },
        ],
      },
    },
    {
      type: 'attachment',
      attachment: {
        type: 'queued_command',
        commandMode: 'prompt',
        prompt: `look\n[Image: source: ${path}]`,
      },
    },
  ]
  for (const record of records) {
    const items = claudeRecordToItems(record)
    expect(items).toHaveLength(1)
    expect(items[0]?.tags?.[0]?.label).toBe('shot.png')
  }
})
