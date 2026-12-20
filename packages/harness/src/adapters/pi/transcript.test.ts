import { describe, expect, it } from 'vitest'
import { commandExecution } from '../shared/execution.js'
import { piRecordToItems, piRuntime } from './transcript.js'

const ts = '2026-09-02T09:48:47.074Z'
const entry = (id: string, message: Record<string, unknown>) => ({
  type: 'message',
  id,
  parentId: null,
  timestamp: ts,
  message,
})

describe('piRecordToItems', () => {
  it('ignores the header and runtime entries', () => {
    expect(piRecordToItems({ type: 'session', version: 3, id: 'x' })).toEqual([])
    expect(piRecordToItems({ type: 'model_change', provider: 'fake', modelId: 'm' })).toEqual([])
    expect(piRecordToItems({ type: 'thinking_level_change', thinkingLevel: 'off' })).toEqual([])
    expect(piRecordToItems(null)).toEqual([])
  })

  it('maps a user entry', () => {
    expect(
      piRecordToItems(entry('9d671487', { role: 'user', content: [{ type: 'text', text: 'hi' }] })),
    ).toEqual([{ id: '9d671487', role: 'user', text: 'hi', ts }])
  })

  it('splits an assistant tool-call entry into a tool item, and marks the final answer', () => {
    expect(
      piRecordToItems(
        entry('57f31578', {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'let me look' },
            { type: 'text', text: 'Listing first.' },
            {
              type: 'toolCall',
              id: 'call_1',
              name: 'bash',
              arguments: { command: 'echo hello-from-tool' },
            },
          ],
          stopReason: 'toolUse',
        }),
      ),
    ).toEqual([
      // POD-9052: the thinking is its own item, first, never part of the text.
      {
        id: '57f31578:thinking:0',
        role: 'thinking',
        text: 'let me look',
        thinking: { visibility: 'full' },
        ts,
      },
      { id: '57f31578', role: 'assistant', text: 'Listing first.', ts },
      {
        id: 'call_1',
        role: 'tool',
        text: '',
        toolName: 'bash',
        toolInput: 'echo hello-from-tool',
        toolExecution: commandExecution('echo hello-from-tool'),
        toolBatch: { id: '57f31578', kind: 'message' },
        toolUseId: 'call_1',
        ts,
      },
    ])
    expect(
      piRecordToItems(
        entry('9442e01a', {
          role: 'assistant',
          content: [{ type: 'text', text: 'Reply #2: I saw 1 user message(s). ' }],
          stopReason: 'stop',
        }),
      ),
    ).toEqual([
      {
        id: '9442e01a',
        role: 'assistant',
        text: 'Reply #2: I saw 1 user message(s).',
        answer: true,
        ts,
      },
    ])
  })

  it('pairs a toolResult with its call and surfaces tool errors', () => {
    expect(
      piRecordToItems(
        entry('ab5a0a4e', {
          role: 'toolResult',
          toolCallId: 'call_1',
          toolName: 'bash',
          content: [{ type: 'text', text: 'hello-from-tool\n' }],
          isError: false,
        }),
      ),
    ).toEqual([
      {
        id: 'ab5a0a4e',
        role: 'tool',
        text: '',
        toolResult: 'hello-from-tool\n',
        toolExecution: { status: 'completed', output: { capture: 'complete' } },
        toolUseId: 'call_1',
        ts,
      },
    ])
    expect(
      piRecordToItems(
        entry('e', { role: 'toolResult', toolCallId: 'c', content: [], isError: true }),
      ),
    ).toEqual([
      {
        id: 'e',
        role: 'tool',
        text: '',
        toolResult: '',
        toolExecution: { status: 'failed', output: { capture: 'complete' } },
        toolUseId: 'c',
        ts,
      },
    ])
  })

  it.each([
    'bash',
    'powershell',
  ])('declares the %s log and keeps the raw tail on failure', (toolName) => {
    const path = `/tmp/pi-${toolName}-0123456789abcdef.log`
    const tail = 'last line'
    const [item] = piRecordToItems(
      entry('out', {
        role: 'toolResult',
        toolName,
        toolCallId: 'call_1',
        content: [
          {
            type: 'text',
            text: `${tail}\n\n[Showing lines 2-2 of 2 (50.0KB limit). Full output: ${path}]\n\nCommand exited with code 1`,
          },
        ],
        details: {
          truncation: { truncated: true, content: tail, totalBytes: 60_000 },
          fullOutputPath: path,
        },
        isError: true,
      }),
    )
    expect(item).toMatchObject({
      toolResult: tail,
      toolUseId: 'call_1',
      toolExecution: { status: 'failed', output: { capture: 'truncated' } },
      fullOutput: { file: path, bytes: 60_000, tempTail: tail },
    })
  })

  it('only declares a log for native shell truncation metadata and a matching filename', () => {
    const path = '/tmp/pi-bash-0123456789abcdef.log'
    const message = {
      role: 'toolResult',
      toolName: 'bash',
      content: [{ type: 'text', text: `[Full output: ${path}]` }],
    }
    const details = {
      fullOutputPath: path,
      truncation: { truncated: true, content: 'last line' },
    }
    for (const record of [
      message,
      { ...message, details: { fullOutputPath: path } },
      { ...message, toolName: 'read', details },
      { ...message, details: { ...details, fullOutputPath: '/tmp/other.log' } },
      { ...message, details: { ...details, fullOutputPath: path.slice(5) } },
    ]) {
      expect(piRecordToItems(entry('out', record))[0]).not.toHaveProperty('fullOutput')
    }
  })

  it('uses the top-level path of a cancelled interactive bash execution', () => {
    const path = '/tmp/pi-bash-0123456789abcdef.log'
    const [, item] = piRecordToItems(
      entry('b1', {
        role: 'bashExecution',
        command: 'cat log',
        output: 'last line',
        truncated: true,
        fullOutputPath: path,
        cancelled: true,
      }),
    )
    expect(item).toMatchObject({
      toolUseId: 'b1',
      toolResult: 'last line',
      toolExecution: { status: 'interrupted', output: { capture: 'truncated' } },
      fullOutput: { file: path, tempTail: 'last line' },
    })
  })

  it('renders a provider error as the assistant turn that failed', () => {
    expect(
      piRecordToItems(
        entry('ee808dae', {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: '500: {"message":"simulated provider outage"}',
        }),
      ),
    ).toEqual([
      {
        id: 'ee808dae',
        role: 'assistant',
        text: 'Error: 500: {"message":"simulated provider outage"}',
        ts,
      },
    ])
  })

  it('shows bash executions as a call/result pair and summaries as recaps', () => {
    expect(
      piRecordToItems(
        entry('b1', { role: 'bashExecution', command: 'git status', output: 'clean', exitCode: 0 }),
      ),
    ).toEqual([
      {
        id: 'b1',
        role: 'tool',
        text: '',
        toolName: 'bash',
        toolInput: 'git status',
        toolExecution: commandExecution('git status'),
        toolUseId: 'b1',
        ts,
      },
      {
        id: 'b1:result',
        role: 'tool',
        text: '',
        toolResult: 'clean',
        toolExecution: { status: 'completed', exitCode: 0, output: { capture: 'complete' } },
        toolUseId: 'b1',
        ts,
      },
    ])
    expect(
      piRecordToItems(
        entry('c1', { role: 'compactionSummary', summary: 'Earlier: …', tokensBefore: 9 }),
      ),
    ).toEqual([{ id: 'c1', role: 'system', text: 'Earlier: …', systemKind: 'recap', ts }])
    expect(
      piRecordToItems(entry('x', { role: 'custom', display: false, content: 'hidden' })),
    ).toEqual([])
  })
})

describe('piRuntime', () => {
  it('reads model and thinking level off their change entries and assistant messages', () => {
    expect(piRuntime({ type: 'model_change', provider: 'fake', modelId: 'fake-model' })).toEqual({
      model: 'fake/fake-model',
    })
    expect(piRuntime({ type: 'thinking_level_change', thinkingLevel: 'high' })).toEqual({
      effort: 'high',
    })
    expect(
      piRuntime(
        entry('a', { role: 'assistant', provider: 'openai', model: 'gpt-5.5', content: [] }),
      ),
    ).toEqual({ model: 'openai/gpt-5.5' })
    expect(piRuntime(entry('u', { role: 'user', content: 'x' }))).toEqual({})
  })
})
