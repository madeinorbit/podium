import type { TranscriptItem } from '@podium/model'
import { autorun } from 'mobx'
import { expect, it } from 'vitest'
import { livePendingAskIndex } from '../values/compose/chat'
import { computeTranscript } from '../values/transcript-compute'
import { TranscriptGraph, type TranscriptGraphChange } from './transcript-graph'

const prose = (id: string, text = id): TranscriptItem => ({ id, role: 'assistant', text })
const user = (id: string, text = id): TranscriptItem => ({ id, role: 'user', text })
const call = (id: string, use = 'same', name = 'Read'): TranscriptItem => ({
  id,
  role: 'tool',
  text: '',
  toolName: name,
  toolUseId: use,
})
const result = (id: string, use = 'same', text = id): TranscriptItem => ({
  id,
  role: 'tool',
  text: '',
  toolUseId: use,
  toolResult: text,
})
const media = (id: string, kind: 'image' | 'file' = 'image'): TranscriptItem => ({
  id,
  role: 'user',
  text: '',
  toolPaths: [`/${id}`],
  tags: [{ kind, label: id }],
})
const plain = (value: unknown) => JSON.parse(JSON.stringify(value))

function fixture(initial: TranscriptItem[]) {
  let items = initial
  const graph = new TranscriptGraph(items)
  const check = () => {
    for (const verbosity of ['normal', 'summary', 'verbose'] as const) {
      const expected = computeTranscript({ items, verbosity, query: '', cursor: 0 })
      expect(plain(graph.snapshot(verbosity))).toEqual(plain(expected))
      for (const query of ['', ' SAME ', 'file', 'error', 'needle', 'a\nb']) {
        const total = computeTranscript({ items, verbosity, query, cursor: 0 }).search.total
        for (const cursor of [0, 1, total + 1])
          expect(graph.search(query, cursor, verbosity)).toEqual(
            computeTranscript({ items, verbosity, query, cursor }).search,
          )
      }
    }
  }
  const apply = (change: TranscriptGraphChange) => {
    const values = new Map(items.map((item) => [item.id, item]))
    for (const item of change.changed) values.set(item.id, item)
    const removed = new Set(change.removed)
    const ids = items.map((item) => item.id).filter((id) => !removed.has(id))
    for (const insertion of change.insertions ?? []) {
      const before = insertion.before === undefined ? ids.length : ids.indexOf(insertion.before)
      ids.splice(before < 0 ? ids.length : before, 0, insertion.id)
    }
    items = ids.map((id) => values.get(id)!)
    graph.apply(change)
    check()
  }
  const append = (...changed: TranscriptItem[]) =>
    apply({ changed, insertions: changed.map((item) => ({ id: item.id })) })
  const prepend = (...changed: TranscriptItem[]) =>
    apply({ changed, insertions: changed.map((item) => ({ id: item.id, before: items[0]?.id })) })
  check()
  return { graph, check, apply, append, prepend }
}

it('pairs reused tool IDs, last results and effects across the loaded page seam', () => {
  const f = fixture([result('orphan'), prose('a')])
  f.prepend(call('early'))
  f.append(call('late'), result('r1', 'same', 'first'), result('r2', 'same', 'error: needle'))
  f.apply({ changed: [{ ...result('r1'), toolEffects: [{ kind: 'unknown', key: '/a' }] }] })
  f.apply({ changed: [result('r2', 'same', 'last')] })
  f.append(prose('separator'), call('interactive', 'ask', 'AskUserQuestion'))
})

it('keeps a Codex async acknowledgement pending until its correlated human reply, including page seams', () => {
  const question = {
    ...call('question', 'async', 'request_user_input_async'),
    toolInputJson: JSON.stringify({
      questions: [{ question: 'Where?', options: [{ label: 'main' }] }],
    }),
  }
  const ack = result('ack', 'async', '{"accepted":true}')
  const f = fixture([ack])
  f.prepend(question)
  expect(f.graph.pendingQuestionId).toBe('question')
  f.append(result('reply', 'async', '[{"answer":"main"}]'), user('human', 'main'))
  expect(f.graph.pendingQuestionId).toBeUndefined()
  expect(f.graph.block('question')?.result).toBe('[{"answer":"main"}]')
  f.graph.dispose()
})

it('retires async interviews after a human prompt or a later interview without reviving older questions', () => {
  const question = (id: string): TranscriptItem => ({
    ...call(id, id, 'request_user_input_async'),
    toolInputJson: JSON.stringify({ questions: [{ question: 'Where?', options: [] }] }),
  })
  const checkPending = (graph: TranscriptGraph, expected: string | undefined) => {
    expect(graph.pendingQuestionId).toBe(expected)
    const blocks = graph.snapshot().blocks
    expect(blocks[livePendingAskIndex(blocks, 'live')]?.item.id).toBe(expected)
  }
  const f = fixture([question('first'), result('ack-first', 'first', '{"accepted":true}')])
  f.append(prose('still-working'))
  checkPending(f.graph, 'first')
  f.append(user('plain-answer', 'Use main, please.'))
  checkPending(f.graph, undefined)
  f.append(question('next'), result('ack-next', 'next', '{"accepted":true}'))
  checkPending(f.graph, 'next')
  f.append(question('last'), result('ack-last', 'last', '{"accepted":true}'))
  checkPending(f.graph, 'last')
  f.append(result('last-answer', 'last', '[{"answer":"main"}]'))
  checkPending(f.graph, undefined)
  f.prepend(question('older'), result('ack-older', 'older', '{"accepted":true}'))
  checkPending(f.graph, undefined)
  f.graph.dispose()
})

it('preserves native-menu pending rules when a later human prompt appears', () => {
  const f = fixture([
    {
      ...call('native', 'native', 'AskUserQuestion'),
      toolInputJson: JSON.stringify({ questions: [{ question: 'Where?', options: [] }] }),
    },
    user('human'),
  ])
  expect(f.graph.pendingQuestionId).toBe('native')
  expect(livePendingAskIndex(f.graph.snapshot().blocks, 'live')).toBe(0)
  f.graph.dispose()
})

it.each([
  '',
  'Error: answer could not be delivered',
  "[Tool call interrupted: the session ended before this call's result was recorded, so its outcome is unknown.]",
])('retires a native pending slot on every paired result while preserving %j history', (text) => {
  const question = {
    ...call('native', 'native', 'AskUserQuestion'),
    toolInputJson: JSON.stringify({
      questions: [{ question: 'Where?', options: [{ label: 'main' }] }],
    }),
  }
  const f = fixture([question, result('result', 'native', text), prose('reply')])
  expect(f.graph.pendingQuestionId).toBeUndefined()
  expect(f.graph.block('native')?.result).toBe(text)
  f.apply({ changed: [result('result', 'native', 'You selected "main"')] })
  expect(f.graph.pendingQuestionId).toBeUndefined()
  f.graph.dispose()
})

it('folds image/file markers through paired results and repairs the older-page seam', () => {
  const f = fixture([media('image'), media('file', 'file'), prose('after')])
  f.prepend(user('prompt'))
  f.append(call('call'), user('next'), result('r'), media('attachment'), media('chip', 'file'))
  f.apply({ changed: [{ ...media('attachment'), toolPaths: ['/replacement'] }] })
  f.append(
    media('orphan-file', 'file'),
    prose('break'),
    media('seam-file', 'file'),
    media('seam-image'),
  )
})

it('folds a compaction boundary, summary and idle notice into one note across frames and seams', () => {
  const part = (id: string, extra: Partial<TranscriptItem>): TranscriptItem => ({
    id,
    role: 'system',
    text: '',
    systemKind: 'compaction',
    ...extra,
  })
  const boundary = (id: string) =>
    part(id, { compaction: { trigger: 'auto', preTokens: 300_000, postTokens: 9_000 } })
  const summary = (id: string) => part(id, { text: `${id} needle` })
  const idle = (id: string) =>
    part(id, { compaction: { idle: true, notice: 'Compacted while idle' } })
  const f = fixture([prose('before'), boundary('b1')])
  f.append(summary('s1'), media('reread', 'file'))
  f.append(idle('n1'), prose('after'))
  expect(f.graph.structuralBlocks.map((block) => block.item.id)).toEqual(['before', 'b1', 'after'])
  expect(f.graph.block('b1')?.item).toMatchObject({
    text: 's1 needle',
    compaction: { trigger: 'auto', preTokens: 300_000, idle: true },
  })
  // A second compaction starts its own note, and a page that brings the older
  // boundary in front of a summary folds the head into it.
  f.append(boundary('b2'), summary('s2'))
  const g = fixture([summary('s3'), idle('n3'), prose('tail')])
  g.prepend(prose('older'), boundary('b3'))
  expect(g.graph.structuralBlocks.map((block) => block.item.id)).toEqual(['older', 'b3', 'tail'])
})

it('repairs local prompt timestamps on append and prepend without sorting file order', () => {
  const stamped = (item: TranscriptItem, second: number) => ({
    ...item,
    ts: `2026-10-06T00:00:0${second}Z`,
  })
  const f = fixture([stamped(prose('reply'), 4)])
  f.append(stamped(user('prompt'), 2))
  f.append(stamped(prose('later'), 5), stamped(user('next'), 3))
  f.prepend(stamped(prose('prefix'), 4))
  f.apply({ changed: [stamped(user('prompt'), 1)] })
})

it('preserves quiet-run boundaries when row kind changes or a call disappears', () => {
  const f = fixture([call('a'), call('b'), call('c'), prose('tail')])
  f.apply({ changed: [call('b', 'same', 'AskUserQuestion')] })
  f.apply({ changed: [call('b')] })
  f.apply({ changed: [], removed: ['b'] })
  f.apply({ changed: [prose('middle')], insertions: [{ id: 'middle', before: 'c' }] })
  f.apply({ changed: [user('a')] })
})

it('keeps an observed row list and unrelated blocks stable across a streamed item', () => {
  const graph = new TranscriptGraph([prose('a'), prose('b')])
  const counts = { list: 0, a: 0, b: 0 }
  const stops = [
    autorun(() => {
      graph.structuralRows
      counts.list++
    }),
    autorun(() => {
      graph.block('a')
      counts.a++
    }),
    autorun(() => {
      graph.block('b')
      counts.b++
    }),
  ]
  try {
    counts.list = counts.a = counts.b = 0
    graph.apply({ changed: [prose('b', 'streamed needle')] })
    expect(counts).toEqual({ list: 0, a: 0, b: 1 })
    expect(graph.matches('needle')).toEqual(['b'])
    expect(graph.snapshot().blocks[1]?.item.text).toBe('streamed needle')
  } finally {
    for (const stop of stops) stop()
  }
})

it('discards removed search postings and honours an empty authoritative replacement', () => {
  const graph = new TranscriptGraph([prose('a', 'needle'), prose('b')])
  expect(graph.matches('needle')).toEqual(['a'])
  graph.apply({ changed: [prose('a', 'replacement')] })
  expect(graph.matches('needle')).toEqual([])
  graph.reset([])
  expect(graph.snapshot()).toEqual({
    blocks: [],
    rows: [],
    search: {
      matches: [],
      activeMatch: undefined,
      activeRow: undefined,
      position: 0,
      total: 0,
      filtering: false,
    },
  })
})

it('retains a quiet run across appends, prefix rekeys and changed title subjects', () => {
  const read = (id: string, path: string) => ({
    ...call(id, id),
    toolInput: JSON.stringify({ file_path: path }),
  })
  const f = fixture([read('a', '/a'), read('b', '/b'), read('c', '/a')])
  const run = f.graph.run('a')!
  f.append(read('d', '/d'))
  expect(f.graph.run('a')).toBe(run)
  f.prepend(read('prefix', '/prefix'))
  expect(f.graph.run('prefix')).toBe(run)
  expect(f.graph.rowIdForBlock('c')).toBe('prefix')
  f.apply({ changed: [read('b', '/replacement')] })
  f.append(result('done', 'd', 'error: failed'))
  expect(run.failures).toBe(1)
  expect(run.lastBlock?.result).toBe('error: failed')
  f.apply({ changed: [result('done', 'd', 'ok')] })
  expect(run.failures).toBe(0)
})

it('selects the last result and last supplied effects without demanding all progress results', () => {
  const f = fixture([call('call')])
  f.append(
    { ...result('first', 'same', 'first'), toolEffects: [{ kind: 'unknown', key: 'first' }] },
    result('last'),
  )
  f.apply({
    changed: [
      { ...result('first', 'same', 'updated'), toolEffects: [{ kind: 'unknown', key: 'updated' }] },
    ],
  })
  expect(f.graph.block('call')?.result).toBe('last')
  expect(f.graph.block('call')?.item.toolEffects?.[0]).toEqual({ kind: 'unknown', key: 'updated' })
  f.apply({ changed: [result('first')] })
  expect(f.graph.block('call')?.item.toolEffects).toBeUndefined()
})

it('retains coalesced prefix pages and tail appends in their source order', () => {
  const f = fixture([prose('held')])
  f.apply({
    changed: [user('first'), prose('second'), prose('tail'), user('oldest')],
    insertions: [
      { id: 'first', before: 'held' },
      { id: 'second', before: 'held' },
      { id: 'tail' },
      { id: 'oldest', before: 'first' },
    ],
  })
  expect(f.graph.blockIds.slice()).toEqual(['oldest', 'first', 'second', 'held', 'tail'])
  f.apply({
    changed: [prose('new-tail'), user('new-head')],
    insertions: [{ id: 'new-tail' }, { id: 'new-head', before: 'oldest' }],
  })
  expect(f.graph.blockIds[0]).toBe('new-head')
  expect(f.graph.blockIds.at(-1)).toBe('new-tail')
})

it('publishes addressed rows atomically across prefix rekeys and coalesced source changes', () => {
  const graph = new TranscriptGraph([call('first')])
  try {
    graph.apply({ changed: [call('last')], insertions: [{ id: 'last' }] })
    expect(graph.rowPublication).toEqual({ reset: false, changed: ['first'], removed: [] })
    graph.apply({ changed: [call('prefix')], insertions: [{ id: 'prefix', before: 'first' }] })
    expect(graph.rowPublication.removed).toEqual(['first'])
    expect(graph.rowPublication.changed).toEqual(['prefix'])
    graph.apply({
      changed: [call('older'), prose('tail', 'New')],
      insertions: [{ id: 'older', before: 'prefix' }, { id: 'tail' }],
    })
    expect(graph.rowPublication.reset).toBe(false)
    expect(graph.rowPublication.removed).toContain('prefix')
    expect(graph.rowPublication.changed).toEqual(expect.arrayContaining(['older', 'tail']))
    graph.reset([prose('reset', 'Replacement')])
    expect(graph.rowPublication).toEqual({ reset: true, changed: [], removed: [] })
  } finally {
    graph.dispose()
  }
})

it('keeps mail commands in their stretch across in-place updates', () => {
  const bash = (id: string, command: string): TranscriptItem => ({
    ...call(id, id, 'Bash'),
    toolInput: command,
  })
  const send = bash('b', `podium mail send --to POD-2140 --body 'handoff'`)
  const f = fixture([bash('a', 'ls'), bash('b', 'pwd'), bash('c', 'git status')])
  expect(f.graph.snapshot().rows.map((row) => row.kind)).toEqual(['tools'])
  // Updating a call to mail preserves the same stretch and its identity.
  f.apply({ changed: [send] })
  expect(f.graph.snapshot().rows.map((row) => row.kind)).toEqual(['tools'])
  expect(f.graph.run('a')?.summary).toBe('2 commands, sent a note')
  // And back.
  f.apply({ changed: [bash('b', 'pwd')] })
  expect(f.graph.snapshot().rows.map((row) => row.kind)).toEqual(['tools'])
})

it('keeps mixed stretches, note counts, search aliases and summary rows in parity across seams', () => {
  const note = (id: string, to = 'issue:POD-2287', question = false, suffix = ''): TranscriptItem =>
    user(
      id,
      `[podium message ${id} · from issue:POD-2242 · to ${to}]\nStatus\nneedle in the note\n${question ? '[this is a question: answer the sender]\n' : ''}[end podium message ${id}]${suffix}`,
    )
  const f = fixture([note('notes')])
  f.prepend(call('first', 'first'))
  const run = f.graph.run('first')
  f.append(call('last', 'last', 'Bash'))
  expect(f.graph.run('first')).toBe(run)
  expect(run?.ids).toEqual(['first', 'notes', 'last'])
  expect(f.graph.search('needle', 0).activeRow).toBe(0)
  expect(f.graph.rowIdForBlock('notes')).toBe('first')
  expect(f.graph.snapshot('summary').rows).toHaveLength(1)
  const two = {
    ...note('notes', 'issue:POD-2287', true),
    text: `${note('notes', 'issue:POD-2287', true).text}\n${note('second').text}`,
  }
  f.apply({ changed: [two] })
  expect(run?.summary).toBe('Read a file, read 2 notes, 1 command')
  expect(f.graph.rowIds.slice()).toEqual(['first'])
  for (const to of ['the operator', 'operator']) {
    f.apply({ changed: [note('notes', to, true)] })
    expect(f.graph.rowIds.slice()).toEqual(['first', 'notes', 'last'])
    expect(f.graph.snapshot('summary').rows).toHaveLength(1)
  }
  f.apply({ changed: [note('notes', 'issue:POD-2287', true)] })
  expect(f.graph.rowIds.slice()).toEqual(['first'])
  f.apply({ changed: [note('notes', 'issue:POD-2287', false, '\nOperator follow-up')] })
  expect(f.graph.rowIds.slice()).toEqual(['first', 'notes', 'last'])
  f.apply({ changed: [], removed: ['notes'] })
  expect(f.graph.rowIds.slice()).toEqual(['first'])
  expect(f.graph.search('needle', 0).total).toBe(0)
  f.graph.dispose()
})

it('carries harness tool summaries on their calls and runs, never as rows, across seams', () => {
  const summary = (id: string, text: string, uses: string[]): TranscriptItem => ({
    id,
    role: 'system',
    systemKind: 'tool-summary',
    text,
    summarizes: uses,
  })
  const { graph, append, prepend } = fixture([
    call('b', 'use-b'),
    result('b-result', 'use-b'),
    prose('after'),
  ])
  expect(graph.structuralRows.map((row) => row.kind)).toEqual(['tools', 'block'])
  expect(graph.run('b')?.harnessSummary).toBeUndefined()
  // The summary lands after its calls: the run names itself by it, and the
  // item never becomes a row of its own.
  append(summary('sum-b', 'Read the config', ['use-b']))
  expect(graph.structuralRows.map((row) => row.kind)).toEqual(['tools', 'block'])
  expect(graph.block('b')?.harnessSummary).toEqual({
    id: 'sum-b',
    text: 'Read the config',
    toolUseIds: ['use-b'],
  })
  expect(graph.run('b')?.title).toBe('Read the config')
  // An older page brings an earlier call of the same run and its own summary.
  prepend(
    call('a', 'use-a'),
    result('a-result', 'use-a'),
    summary('sum-a', 'Listed the repo', ['use-a']),
  )
  expect(graph.structuralRows.map((row) => row.kind)).toEqual(['tools', 'block'])
  expect(graph.run('a')?.harnessSummary).toBe('Listed the repo · Read the config')
  // Without a summary, a call keeps Podium's own name for itself.
  append(call('c', 'use-c'))
  expect(graph.block('c')?.harnessSummary).toBeUndefined()
})

it('retains an inline command result as its call and preserves exact summary membership', () => {
  const command: TranscriptItem = {
    ...call('native', 'native', 'Bash'),
    toolExecution: {
      kind: 'commands',
      inputs: [{ kind: 'command', toolName: 'Bash', text: 'true', capture: 'complete' }],
      status: 'running',
    },
  }
  const f = fixture([
    command,
    {
      id: 'summary',
      role: 'system',
      text: 'Check the command',
      systemKind: 'tool-summary',
      summarizes: ['native'],
    },
  ])
  const run = f.graph.run('native')
  const complete = {
    ...command,
    toolResult: '',
    toolExecution: {
      ...command.toolExecution,
      status: 'completed' as const,
      exitCode: 0,
      output: { capture: 'complete' as const },
    },
  }
  f.apply({ changed: [complete] })
  expect(f.graph.run('native')).toBe(run)
  expect(f.graph.block('native')?.execution?.output.label).toBe('No output')
  expect(f.graph.block('native')?.harnessSummary?.text).toBe('Check the command')
  expect(run?.executionSections[0]?.summary).toBe('Check the command')
  expect(run?.executionCount).toBe(1)
  f.graph.dispose()
})

it('keeps empty failed results visible in summary and refreshes the addressed execution', () => {
  const command: TranscriptItem = {
    ...call('native', 'native', 'Bash'),
    toolExecution: {
      kind: 'commands',
      inputs: [{ kind: 'command', toolName: 'Bash', text: 'false', capture: 'complete' }],
    },
  }
  const f = fixture([command])
  f.append({
    ...result('native-result', 'native', ''),
    toolExecution: { status: 'failed', exitCode: 1, output: { capture: 'complete' } },
  })
  expect(f.graph.snapshot('summary').rows).toHaveLength(1)
  expect(f.graph.block('native')?.execution?.status).toBe('failed')
  expect(f.graph.run('native')?.failures).toBe(1)
  f.apply({
    changed: [
      {
        ...result('native-result', 'native', ''),
        toolExecution: { status: 'completed', exitCode: 0, output: { capture: 'complete' } },
      },
    ],
  })
  expect(f.graph.snapshot('summary').rows).toHaveLength(0)
  expect(f.graph.run('native')?.failures).toBe(0)
  f.graph.dispose()
})

it('does not carry an earlier result verdict onto a later result with unknown outcome', () => {
  const command: TranscriptItem = {
    ...call('native', 'native', 'Bash'),
    toolExecution: {
      kind: 'commands',
      inputs: [{ kind: 'command', toolName: 'Bash', text: 'check', capture: 'complete' }],
    },
  }
  const f = fixture([
    command,
    {
      ...result('first', 'native', ''),
      toolExecution: {
        status: 'failed',
        exitCode: 1,
        durationMs: 20,
        output: { capture: 'complete' },
      },
    },
  ])
  f.append({
    ...result('last', 'native', 'latest result'),
    toolExecution: { output: { capture: 'complete' } },
  })
  expect(f.graph.block('native')?.execution?.status).toBe('returned')
  expect(f.graph.block('native')?.execution?.exitCode).toBeUndefined()
  expect(f.graph.run('native')?.failures).toBe(0)
  f.graph.dispose()
})

it('searches retained command text beyond the input preview in both graph and snapshot readers', () => {
  const command: TranscriptItem = {
    ...call('search', 'search', 'Bash'),
    toolInput: 'echo preview…',
    toolExecution: {
      kind: 'commands',
      inputs: [
        {
          kind: 'command',
          toolName: 'Bash',
          text: `echo ${'a'.repeat(300)} full-command-needle`,
          capture: 'complete',
        },
      ],
    },
  }
  const f = fixture([command])
  expect(f.graph.search('full-command-needle', 0).total).toBe(1)
  f.graph.dispose()
})

it("folds the agent's recorded thinking into the turn's work as one line 'Thought' (POD-9052)", () => {
  const thought = (id: string, text = 'weighing it'): TranscriptItem => ({
    id,
    role: 'thinking',
    text,
    thinking: { visibility: text ? 'summary' : 'redacted' },
  })
  // Between calls: one run of work, never a message of its own.
  const f = fixture([
    user('ask'),
    thought('t1'),
    call('c1', 'use-1'),
    thought('t2', ''),
    call('c2', 'use-2'),
    prose('answer'),
  ])
  expect(f.graph.structuralRows.map((row) => row.kind)).toEqual(['block', 'tools', 'block'])
  const run = f.graph.run('t1')!
  expect(run.count).toBe(4)
  expect(run.toolCount).toBe(4)
  expect(run.leadingNotes).toBe(0)
  expect(run.title).toContain('Thought')
  // A turn that only thought: still folded work, titled "Thought".
  const g = fixture([user('ask'), thought('only'), prose('answer')])
  expect(g.graph.structuralRows.map((row) => row.kind)).toEqual(['block', 'tools', 'block'])
  expect(g.graph.run('only')?.title).toBe('Thought')
  expect(g.graph.run('only')?.toolCount).toBe(1)
  // Arriving live after the answer, a thought never joins or replaces it.
  g.append(thought('late'))
  expect(g.graph.structuralRows.map((row) => row.kind)).toEqual([
    'block',
    'tools',
    'block',
    'tools',
  ])
  f.graph.dispose()
  g.graph.dispose()
})
