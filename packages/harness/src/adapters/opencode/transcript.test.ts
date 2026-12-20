import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { decodeCursor, encodeCursor } from '../../store/cursor-codec.js'
import { stampOpencodeItems } from '../../store/sources/sqlite.js'
import type { OpencodeMessagePartRow } from './transcript.js'
import {
  classifyOpencodeIdleText,
  opencodeFileId,
  opencodePartToItems,
  opencodeRowsToItems,
} from './transcript.js'

function row(
  overrides: Partial<OpencodeMessagePartRow> & {
    messageData: string
    partData: string
  },
): OpencodeMessagePartRow {
  return {
    messageId: 'msg-1',
    partId: 'prt-1',
    sessionId: 'ses-1',
    timeCreated: 1_700_000_000_000,
    timeUpdated: 1_700_000_000_100,
    ...overrides,
  }
}

describe('opencodePartToItems', () => {
  it('maps user text parts to user transcript items', () => {
    const items = opencodePartToItems(
      row({
        messageData: JSON.stringify({ role: 'user' }),
        partData: JSON.stringify({ type: 'text', text: 'fix the chat view' }),
      }),
    )
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ role: 'user', text: 'fix the chat view' })
  })

  it('maps assistant text parts to assistant transcript items', () => {
    const items = opencodePartToItems(
      row({
        messageData: JSON.stringify({ role: 'assistant' }),
        partData: JSON.stringify({ type: 'text', text: 'On it.' }),
      }),
    )
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ role: 'assistant', text: 'On it.' })
  })

  it('maps tool parts to tool call and result items', () => {
    const items = opencodePartToItems(
      row({
        partId: 'prt-tool',
        messageData: JSON.stringify({ role: 'assistant' }),
        partData: JSON.stringify({
          type: 'tool',
          tool: 'read',
          callID: 'call-1',
          state: { input: { filePath: '/tmp/x' }, output: 'hello' },
        }),
      }),
    )
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({ role: 'tool', toolName: 'read', toolUseId: 'call-1' })
    expect(items[1]).toMatchObject({ role: 'tool', toolResult: 'hello', toolUseId: 'call-1' })
  })

  it('declares a saved webfetch result from metadata even when its preview is short', () => {
    // Redacted OpenCode SQLite part.data. Unlike bash, webfetch has no metadata.output.
    const outputPath = join(
      '/account',
      'opencode',
      'tool-output',
      'tool_0123456789abCDefgh12345678',
    )
    const [call, result] = opencodePartToItems(
      row({
        messageData: '{"role":"assistant"}',
        partData: JSON.stringify({
          type: 'tool',
          tool: 'webfetch',
          callID: 'call-1',
          state: {
            status: 'completed',
            input: { url: 'https://example.com', format: 'text' },
            output: `Page heading\n\n...61500 bytes truncated...\n\nThe tool call succeeded but the output was truncated. Full output saved to: ${outputPath}\nUse Grep to search the full content or Read with offset/limit to view specific sections.`,
            metadata: { truncated: true, outputPath },
            title: 'https://example.com',
            time: { start: 1000, end: 1090 },
          },
        }),
      }),
    )
    expect(call).not.toHaveProperty('fullOutput')
    expect(result).toMatchObject({
      toolUseId: 'call-1',
      toolResult: expect.stringContaining('Page heading'),
      toolExecution: { status: 'completed', durationMs: 90, output: { capture: 'truncated' } },
      fullOutput: { file: outputPath },
    })
    expect(result?.toolResult).not.toContain(outputPath)
  })

  it('never promotes a printed path, a partial result or malformed metadata to a file', () => {
    const outputPath = '/account/opencode/tool-output/tool_abc123'
    const output = `...output truncated...\n\nFull output saved to: ${outputPath}\n\nexample`
    for (const state of [
      { status: 'completed' },
      { status: 'running', metadata: { truncated: true, outputPath } },
      { status: 'error', metadata: { truncated: true, outputPath } },
      { status: 'completed', metadata: { truncated: false, outputPath } },
      { status: 'completed', metadata: { truncated: true, outputPath: 'tool_abc123' } },
      { status: 'completed', metadata: { truncated: true, outputPath: '/tmp/other' } },
    ]) {
      const [, result] = opencodePartToItems(
        row({
          messageData: '{"role":"assistant"}',
          partData: JSON.stringify({ type: 'tool', tool: 'bash', state: { ...state, output } }),
        }),
      )
      expect(result?.toolResult).toBe(output)
      expect(result).not.toHaveProperty('fullOutput')
    }
  })

  it('keeps an inline result marked truncated when OpenCode saved no file', () => {
    const output = 'matching line\n'.repeat(500)
    const [, result] = opencodePartToItems(
      row({
        messageData: '{"role":"assistant"}',
        partData: JSON.stringify({
          type: 'tool',
          tool: 'grep',
          state: { status: 'completed', output, metadata: { truncated: true } },
        }),
      }),
    )
    expect(result).toMatchObject({ fullOutput: { text: output, truncated: true } })
  })

  it('carries a file-edit payload on edit parts', () => {
    const items = opencodePartToItems(
      row({
        partId: 'prt-edit',
        messageData: JSON.stringify({ role: 'assistant' }),
        partData: JSON.stringify({
          type: 'tool',
          tool: 'edit',
          callID: 'call-edit',
          state: {
            input: { filePath: '/tmp/x.ts', oldString: 'a', newString: 'b' },
            output: 'ok',
          },
        }),
      }),
    )
    expect(items[0]).toMatchObject({ toolName: 'edit', toolUseId: 'call-edit' })
    expect(JSON.parse(items[0]?.toolInputJson ?? '{}')).toMatchObject({
      kind: 'file-edit',
      path: '/tmp/x.ts',
      mode: 'replace',
    })
  })

  it('skips reasoning and step markers', () => {
    expect(
      opencodePartToItems(
        row({
          messageData: JSON.stringify({ role: 'assistant' }),
          partData: JSON.stringify({ type: 'reasoning', text: 'thinking' }),
        }),
      ),
    ).toEqual([])
  })
})

describe('classifyOpencodeIdleText', () => {
  it('classifies trailing questions as needs answer', () => {
    expect(classifyOpencodeIdleText('Should I continue?')).toMatchObject({ kind: 'question' })
  })

  it('classifies statements as done', () => {
    expect(classifyOpencodeIdleText('All set.')).toMatchObject({ kind: 'done' })
  })
})

describe('OpenCode interruption records', () => {
  it.each([
    'MessageAborted',
    'MessageAbortedError',
  ])('maps %s synthetic rows to one stable visible marker across batches and reloads', (name) => {
    const synthetic = row({
      messageId: 'msg-aborted',
      partId: 'interrupt:msg-aborted',
      messageData: JSON.stringify({ role: 'assistant', error: { name } }),
      partData: JSON.stringify({ type: 'interrupt' }),
    })
    const expected = expect.objectContaining({
      id: encodeCursor({
        fileId: opencodeFileId('ses-1'),
        offset: 0,
        uuid: synthetic.partId,
        sub: 0,
      }),
      role: 'user',
      text: '[Request interrupted by user]',
    })
    const batches = [
      stampOpencodeItems([synthetic], 'ses-1'),
      stampOpencodeItems([synthetic], 'ses-1'),
    ]
    for (const markers of batches) {
      expect(markers).toEqual([expected])
      expect(Object.hasOwn(markers[0] ?? {}, 'cursor')).toBe(false)
    }

    const repeatedPart = row({
      messageId: 'msg-aborted',
      partId: 'prt-later',
      messageData: synthetic.messageData,
      partData: JSON.stringify({ type: 'text', text: 'late text' }),
    })
    expect(stampOpencodeItems([repeatedPart], 'ses-1')).toEqual([])
  })
})

describe('OpenCode item identity', () => {
  const rows = [
    row({
      partId: 'user',
      messageData: '{"role":"user"}',
      partData: '{"type":"text","text":"hello"}',
    }),
    row({
      partId: 'assistant',
      messageData: '{"role":"assistant"}',
      partData: '{"type":"text","text":"hello"}',
    }),
    row({
      partId: 'tool',
      messageData: '{"role":"assistant"}',
      partData:
        '{"type":"tool","tool":"read","callID":"call-1","state":{"input":{"path":"a"},"output":"hello"}}',
    }),
    row({
      partId: 'interrupt:aborted',
      messageData: '{"role":"assistant","error":{"name":"MessageAborted"}}',
      partData: '{"type":"interrupt"}',
    }),
  ]

  it('reparses identical bytes into identical, unique item IDs including tool result slots', () => {
    const bytes = JSON.stringify(rows)
    const first = opencodeRowsToItems(JSON.parse(bytes))
    const second = opencodeRowsToItems(JSON.parse(bytes))
    expect(first).toHaveLength(5)
    expect(second).toEqual(first)
    expect(new Set(first.map((item) => item.id)).size).toBe(5)
    for (const source of rows) {
      opencodePartToItems(source).forEach((item, sub) => {
        expect(decodeCursor(item.id)).toEqual({
          fileId: opencodeFileId(source.sessionId),
          offset: 0,
          uuid: source.partId,
          sub,
        })
      })
    }
  })

  it.each([0, 1, 2, 3])('keeps row %i IDs while content and update time change', (index) => {
    const source = rows[index]
    if (!source) throw new Error('Missing fixture row')
    const grown = {
      ...source,
      timeUpdated: source.timeUpdated + 10_000,
      partData: source.partData
        .replaceAll('hello', 'hello with more content')
        .replace('"a"', '"b"'),
    }
    const ids = (value: OpencodeMessagePartRow) => opencodePartToItems(value).map((item) => item.id)
    expect(ids(grown)).toEqual(ids(source))
    expect(ids({ ...source, sessionId: 'another-session' })).not.toEqual(ids(source))
    expect(ids({ ...source, partId: 'another-part' })).not.toEqual(ids(source))
  })

  it('retains the call ID when a tool result first appears', () => {
    const source = rows[2]
    if (!source) throw new Error('Missing tool fixture')
    const pending = { ...source, partData: '{"type":"tool","tool":"read","state":{}}' }
    const call = opencodePartToItems(pending)
    const completed = opencodePartToItems(source)
    expect(call).toHaveLength(1)
    expect(completed).toHaveLength(2)
    expect(completed[0]?.id).toBe(call[0]?.id)
    expect(completed[1]?.id).not.toBe(call[0]?.id)
  })

  it('preserves item identity and creation-time paging offsets through stamping', () => {
    for (const source of rows) {
      const mapped = opencodePartToItems(source)
      const stamped = stampOpencodeItems([source], source.sessionId)
      const updated = stampOpencodeItems(
        [{ ...source, timeUpdated: source.timeUpdated + 10_000 }],
        source.sessionId,
      )
      expect(stamped.map((item) => item.id)).toEqual(mapped.map((item) => item.id))
      expect(updated.map((item) => item.cursor)).toEqual(stamped.map((item) => item.cursor))
      stamped.forEach((item, sub) => {
        if (item.event === 'interrupt') return
        expect(decodeCursor(item.cursor ?? '')).toEqual({
          fileId: opencodeFileId(source.sessionId),
          offset: source.timeCreated,
          uuid: source.partId,
          sub,
        })
      })
    }
  })
})
