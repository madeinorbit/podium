import type { TranscriptItem } from '@podium/model'
import { expect, it } from 'vitest'
import { noThinkingNote } from '../agent-models'
import { ThoughtDisclosure } from '../conversation/thought-disclosure'
import { TranscriptGraph } from '../conversation/transcript-graph'
import { formatWorkDuration } from '../transcript-time'
import {
  type ChatBlock,
  THOUGHT_LABEL,
  thoughtDurationMs,
  thoughtLabel,
  thoughtOpens,
  toolBatchTitles,
  toolCallPhrase,
} from './chat'

// THE THOUGHT LINE'S WORDS (POD-9063), built once here for web and phone.

const T0 = '2026-12-17T10:00:00.000Z'
const after = (ms: number) => new Date(Date.parse(T0) + ms).toISOString()
const thought = (over: Partial<TranscriptItem> = {}): TranscriptItem => ({
  id: 't',
  role: 'thinking',
  text: 'weighing it',
  ts: T0,
  thinking: { visibility: 'full', endTs: after(12_000) },
  ...over,
})
const call = (id: string): TranscriptItem => ({
  id,
  role: 'tool',
  text: '',
  toolName: 'Bash',
  toolUseId: id,
  toolInput: 'bun test',
})
const block = (item: TranscriptItem): ChatBlock => ({ item })

it('says "Thought for Ns" with both times, "Thought" otherwise, rounded up and never 0s', () => {
  expect(thoughtLabel(thought())).toBe('Thought for 12s')
  expect(thoughtLabel(thought({ thinking: { visibility: 'full' } }))).toBe(THOUGHT_LABEL)
  expect(thoughtLabel(thought({ ts: undefined }))).toBe('Thought')
  expect(thoughtLabel(thought({ thinking: { visibility: 'full', endTs: after(400) } }))).toBe(
    'Thought for 1s',
  )
  expect(thoughtLabel(thought({ thinking: { visibility: 'full', endTs: after(12_001) } }))).toBe(
    'Thought for 13s',
  )
  expect(thoughtLabel(thought({ thinking: { visibility: 'full', endTs: T0 } }))).toBe('Thought')
  expect(thoughtLabel(thought({ thinking: { visibility: 'full', endTs: after(-5) } }))).toBe(
    'Thought',
  )
  expect(thoughtLabel(thought({ thinking: { visibility: 'full', endTs: 'not a time' } }))).toBe(
    'Thought',
  )
  expect(thoughtDurationMs(thought())).toBe(12_000)
  // The existing work-duration formatter, shared by both apps.
  expect(formatWorkDuration(65_000)).toBe('1m 05s')
  expect(toolCallPhrase(thought())).toBe('Thought for 12s')
})

it('opens only a thought that has text a reader can see', () => {
  expect(thoughtOpens(thought())).toBe(true)
  expect(thoughtOpens(thought({ thinking: { visibility: 'summary' } }))).toBe(true)
  expect(thoughtOpens(thought({ text: '', thinking: { visibility: 'redacted' } }))).toBe(false)
  expect(thoughtOpens(thought({ text: '  ' }))).toBe(false)
})

it("counts a fold's thoughts in times: one string for both apps", () => {
  const one = toolBatchTitles([block(thought()), block(call('c1'))])
  expect(one.summary).toBe('Thought, 1 command')
  const three = toolBatchTitles([
    block(thought({ id: 't1' })),
    block(call('c1')),
    block(thought({ id: 't2' })),
    block(call('c2')),
    block(call('c3')),
    block(thought({ id: 't3' })),
    block(call('c4')),
  ])
  expect(three.summary).toBe('Thought 3 times, 4 commands')
  expect(three.title).toBe('Thought 3 times, ran bun test +3')
})

it('gives one quiet note only for a harness that records no thinking', () => {
  expect(noThinkingNote('cursor')).toBe('Cursor does not record its thinking.')
  expect(noThinkingNote('claude-code')).toBeUndefined()
  expect(noThinkingNote('pi')).toBeUndefined()
  expect(noThinkingNote('no-such-harness')).toBeUndefined()
  expect(noThinkingNote(undefined)).toBeUndefined()
})

it('keeps the open choice per item until told otherwise', () => {
  const thoughts = new ThoughtDisclosure()
  expect(thoughts.isOpen('t')).toBe(false)
  thoughts.toggle('t')
  expect(thoughts.isOpen('t')).toBe(true)
  expect(thoughts.isOpen('u')).toBe(false)
  thoughts.setOpen('t', false)
  expect(thoughts.isOpen('t')).toBe(false)
})

it('finds a word that is only in thinking and lands on the thought (web find engine)', () => {
  const graph = new TranscriptGraph([
    { id: 'ask', role: 'user', text: 'fix the guard' },
    thought({ id: 'think', text: 'the ONLYINTHINKING branch is dead' }),
    call('c1'),
    { id: 'answer', role: 'assistant', text: 'Fixed.', answer: true },
  ])
  const search = graph.search('onlyinthinking', 0)
  expect(search.total).toBe(1)
  expect(search.activeMatch).toBe(graph.blockPosition('think'))
  expect(search.activeRow).toBe(graph.rowPosition(graph.rowIdForBlock('think')!))
  expect(graph.matches('ONLYINTHINKING')).toEqual(['think'])
  graph.dispose()
})
