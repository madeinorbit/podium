import './test-support/no-message-attachments'
import { type ChatRow, presentToolBlock } from '@podium/client-core/values'
import type { TranscriptItem } from '@podium/model'
import { asSessionId } from '@podium/model'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatBlockView } from './ChatBlockView'
import { NO_FACE, rowFace } from './transcript-row-face'
import { NO_FOLDS, type TurnFolds } from './turn-fold'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('./mail-body', () => ({ useMailBody: () => ({ status: 'ready', body: 'body' }) }))

const frame = (id: string, to: string, body: string, extra = '') =>
  `[podium message ${id} · from issue:POD-1 · to ${to} · reply: podium mail reply ${id}]\n${body}\n${extra}[end podium message ${id}]`
const question = (id: string) =>
  frame(id, 'the operator', 'Which one?', '[this is a question: answer the sender]\n')

const ITEMS: Record<string, Partial<TranscriptItem>> = {
  prose: { role: 'assistant', text: 'Looking at the file.' },
  answer: { role: 'assistant', text: 'Done.', answer: true },
  prompt: { role: 'user', text: 'Fix the bug' },
  note: { role: 'user', text: frame('a', 'your session', 'Status: green') },
  notes: {
    role: 'user',
    text: frame('a', 'your session', 'One') + frame('b', 'your session', 'Two'),
  },
  question: { role: 'user', text: question('q') },
  'note and question': { role: 'user', text: frame('a', 'your session', 'One') + question('q') },
  'stray read': { role: 'tool', toolName: 'Read', toolInput: 'a.ts', text: '' },
  'stray command': {
    role: 'tool',
    toolName: 'Bash',
    toolInput: 'ls',
    toolInputJson: JSON.stringify({ command: 'ls' }),
    text: '',
  },
  'file changed': { role: 'system', systemKind: 'file-changed', toolPaths: ['/r/a.ts'], text: '' },
  thinking: { role: 'thinking', text: 'Hm.' },
  interrupt: { role: 'user', event: 'interrupt', text: '' },
}

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const blockRow = (item: TranscriptItem): ChatRow => ({
  kind: 'block',
  block: presentToolBlock({ item }),
  blockIndex: 0,
})
const shape = (hidden: number[] = [], lines: number[] = []) => ({
  hidden: new Set(hidden),
  lines: new Map(lines.map((at) => [at, {}])),
})

describe('rowFace (POD-9198)', () => {
  // The seams in styles.css read the next row's face from this attribute
  // instead of its markup: it must say what ChatBlockView draws.
  it.each(Object.entries(ITEMS))('says what a %s row draws', (_name, partial) => {
    const item = { id: 'i1', ts: '2026-12-23T10:00:00Z', ...partial } as TranscriptItem
    const row = blockRow(item)
    act(() => {
      root.render(
        <ChatBlockView
          block={row.kind === 'block' ? row.block : presentToolBlock({ item })}
          index={0}
          highlighted={false}
          dimmed={false}
          sessionId={asSessionId('s1')}
          cwd="/r"
          openFile={() => {}}
          httpOrigin="http://x"
          onOpenImage={() => {}}
          askLivePending={false}
          onAnswerAsk={async () => {}}
        />,
      )
    })
    const face = rowFace(row, 0, shape(), NO_FOLDS)
    const drawn = {
      // An answer draws in TranscriptRow's reveal wrapper, never as a direct row.
      workLine:
        !item.answer &&
        host.querySelector(':scope > .transcript-row > .transcript-body > .work-line') !== null,
      quietAsk: host.querySelector('.quiet-ask') !== null,
    }
    expect(face).toEqual(drawn)
  })

  it('names the faces it knows', () => {
    const face = (name: string) =>
      rowFace(blockRow({ id: 'i1', ...ITEMS[name] } as TranscriptItem), 0, shape(), NO_FOLDS)
    expect(face('note')).toEqual({ workLine: true, quietAsk: false })
    expect(face('question')).toEqual({ workLine: false, quietAsk: true })
    expect(face('note and question')).toEqual({ workLine: true, quietAsk: true })
    expect(face('prompt')).toEqual(NO_FACE)
    expect(face('thinking')).toEqual(NO_FACE)
  })

  it('reads the fold: a hidden row draws nothing, a fold line is a work line', () => {
    const tools: ChatRow = {
      kind: 'tools',
      blocks: [
        presentToolBlock({
          item: { id: 't1', role: 'tool', toolName: 'Read', text: '' } as TranscriptItem,
        }),
      ],
      blockIndices: [3],
      title: 'Read',
      summary: 'Read',
    } as ChatRow
    const prompt = blockRow({ id: 'p', role: 'user', text: 'Go' } as TranscriptItem)
    expect(rowFace(tools, 3, shape(), NO_FOLDS).workLine).toBe(true)
    expect(rowFace(tools, 3, shape([3]), NO_FOLDS)).toEqual(NO_FACE)
    expect(rowFace(prompt, 3, shape([], [3]), NO_FOLDS).workLine).toBe(true)
    // An answer standing in for its fold draws in the reveal wrapper.
    const standIn: TurnFolds = { ...NO_FOLDS, standIns: new Set([3]) }
    expect(rowFace(prompt, 3, shape(), standIn).workLine).toBe(false)
  })
})
