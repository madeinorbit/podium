import { ThoughtDisclosure, TranscriptGraph } from '@podium/client-core/conversation'
import { asSessionId, type TranscriptItem } from '@podium/model'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { autorun, observable, runInAction } from 'mobx'
import { afterEach, expect, it, vi } from 'vitest'
import {
  MobileConversationPresentation,
  MobileTranscriptSearch,
} from '../lib/conversation-presentation'
import { shapeMobileChatRow } from '../lib/transcript-feed'
import type { TranscriptViewportProps } from './TranscriptViewport.types'
import { workRunReplay } from './transcript-work-run.test.fixture'

const calls = vi.hoisted(() => ({ mounted: new Set<string>() }))
const viewport = vi.hoisted(() => ({
  budget: 12,
  props: undefined as TranscriptViewportProps<unknown> | undefined,
  scroll: vi.fn(),
  retain: vi.fn(),
}))
vi.mock('./TranscriptViewport', async () => {
  const { forwardRef, useImperativeHandle, useState } = await import('react')
  return {
    // The native FlatList's scheduling is tested at its own boundary. This
    // viewport requests a fixed working set, so an eager nested map cannot
    // masquerade as virtualization just because the parent list is bounded.
    TranscriptViewport: forwardRef<
      import('./TranscriptViewport.types').TranscriptViewportHandle,
      TranscriptViewportProps<unknown>
    >((props, ref) => {
      const [start, setStart] = useState(0)
      viewport.props = props
      useImperativeHandle(ref, () => ({
        pinToNewest() {},
        retainPosition: viewport.retain,
        scrollToIndex(options) {
          viewport.scroll(options)
          setStart(Math.max(0, options.index - 2))
        },
      }))
      return (
        <div>
          {props.data.slice(start, start + viewport.budget).map((item, at) => (
            <div key={props.keyExtractor(item, start + at)}>
              {props.renderItem({
                item,
                index: start + at,
                separators: { highlight() {}, unhighlight() {}, updateProps() {} },
              })}
            </div>
          ))}
          {props.ListFooterComponent}
        </div>
      )
    }),
  }
})
vi.mock('./ToolCallRow', async (original) => {
  const actual = await original<typeof import('./ToolCallRow')>()
  return {
    ToolCallRow: (props: Parameters<typeof actual.ToolCallRow>[0]) => {
      calls.mounted.add(props.block.item.id)
      return <actual.ToolCallRow {...props} />
    },
  }
})
vi.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  impactAsync: async () => {},
}))
vi.mock('expo-clipboard', () => ({ setStringAsync: async () => {} }))
vi.mock('../hooks/useReduceMotion', () => ({ useReduceMotion: () => true }))
vi.mock('./SharedFiles', () => ({ SharedFiles: () => null }))
vi.mock('./PendingFiles', () => ({ PendingFiles: () => null }))
vi.mock('./ActionSheet', () => ({ ActionSheet: () => null }))
vi.mock('./SelectTextSheet', () => ({ SelectTextSheet: () => null }))

const { ToolsRun, TranscriptList } = await import('./TranscriptList')
afterEach(() => {
  cleanup()
  calls.mounted.clear()
  vi.restoreAllMocks()
  viewport.scroll.mockClear()
  viewport.retain.mockClear()
  viewport.props = undefined
  viewport.budget = 12
})

function retained(scale = 1) {
  const items = workRunReplay(scale)
  const graph = new TranscriptGraph(items)
  const rank = new Map(items.map((item, at) => [item.id, at]))
  const presentation = new MobileConversationPresentation(
    graph,
    shapeMobileChatRow,
    (id) => rank.get(id) ?? -1,
  )
  const find = new MobileTranscriptSearch(presentation)
  return { graph, presentation, find }
}

it('keeps expansion shaping and mounting within the viewport request at 1x/4x', () => {
  const reports = []
  for (const scale of [1, 4]) {
    const { graph, presentation } = retained(scale)
    const read = vi.spyOn(graph, 'block')
    const blocks = vi.spyOn(graph.run(graph.rowIds[0]!)!, 'blocks', 'get')
    render(
      <TranscriptList
        presentation={presentation}
        live={false}
        transcriptQuestion={null}
        onAnswer={async () => {}}
      />,
    )
    read.mockClear()
    const start = performance.now()
    fireEvent.click(screen.getByLabelText(/^Expand work run:/))
    const expandMs = performance.now() - start
    expect(viewport.props?.data).toHaveLength(40 * scale + 1)
    expect(screen.getAllByTestId('work-run-child')).toHaveLength(viewport.budget - 1)
    expect(read.mock.calls.length).toBeLessThanOrEqual(viewport.budget + 4)
    expect(calls.mounted.size).toBeLessThanOrEqual(viewport.budget)
    expect(blocks).not.toHaveBeenCalled()
    expect(viewport.retain).toHaveBeenCalled()
    reports.push({
      scale,
      children: 40 * scale,
      shaped: read.mock.calls.length,
      toolMounts: calls.mounted.size,
      expandMs,
    })
    fireEvent.click(screen.getByLabelText(/^Collapse work run:/))
    expect(viewport.props?.data).toHaveLength(1)
    expect(screen.queryAllByTestId('work-run-child')).toHaveLength(0)
    expect(viewport.props?.positionOfKey('work-run-child:0:call-8')).toBe(0)
    cleanup()
    calls.mounted.clear()
    graph.dispose()
  }
  expect(reports[1]?.shaped).toBe(reports[0]?.shaped)
  expect(reports[1]?.toolMounts).toBe(reports[0]?.toolMounts)
  console.log('[work-run viewport attribution]', JSON.stringify(reports))
})

it('reveals and navigates to the selected child inside the same large source row', () => {
  const { graph, presentation, find } = retained(4)
  render(
    <TranscriptList
      presentation={presentation}
      find={find}
      live={false}
      transcriptQuestion={null}
      onAnswer={async () => {}}
    />,
  )
  act(() => find.setQuery('git diff --check'))
  const first = graph.blockIds[find.matches.matches[0]!]!
  const last = graph.blockIds[find.matches.matches.at(-1)!]!
  expect(viewport.props?.data[viewport.scroll.mock.lastCall?.[0].index]).toMatchObject({
    id: first,
  })
  expect(screen.getAllByLabelText('Expand call: git diff --check')).toHaveLength(1)
  viewport.scroll.mockClear()
  act(() => find.setCursor(-1))
  expect(viewport.scroll).toHaveBeenCalledTimes(1)
  expect(viewport.props?.data[viewport.scroll.mock.lastCall?.[0].index]).toMatchObject({ id: last })
  act(() => find.moveCursor(1))
  expect(viewport.props?.data[viewport.scroll.mock.lastCall?.[0].index]).toMatchObject({
    id: first,
  })
  act(() => find.setQuery('missing query'))
  expect(viewport.props?.data).toHaveLength(1)
  graph.dispose()
})

it('preserves natural call disclosure and button activation in projected cells', () => {
  const { graph, presentation } = retained()
  render(
    <TranscriptList
      presentation={presentation}
      live={false}
      transcriptQuestion={null}
      onAnswer={async () => {}}
    />,
  )
  const header = screen.getByRole('button', { name: /^Expand work run:/ })
  fireEvent.click(header)
  expect(screen.getByLabelText(/^Collapse work run:/).getAttribute('aria-expanded')).toBe('true')
  const call = screen.getAllByRole('button', { name: /^Expand call:/ })[0]!
  fireEvent.click(call)
  expect(
    screen.getByRole('button', { name: /^Collapse call:/ }).getAttribute('aria-expanded'),
  ).toBe('true')
  expect(screen.getByRole('button', { name: /^Show all for/ })).toBeTruthy()
  const child = screen.getAllByTestId('work-run-child')[0]!
  expect(child.style.height).toBe('')
  expect(child.style.maxHeight).toBe('')
  expect(child.style.overflow).not.toBe('scroll')
  fireEvent.click(screen.getByLabelText(/^Collapse work run:/))
  expect(screen.queryByRole('button', { name: /^Show all for/ })).toBeNull()
  graph.dispose()
})

it('retains call and note disclosure when cells leave and reenter the viewport', () => {
  const { graph, presentation, find } = retained(4)
  render(
    <TranscriptList
      presentation={presentation}
      find={find}
      live={false}
      transcriptQuestion={null}
      onAnswer={async () => {}}
    />,
  )
  act(() => find.setQuery('git diff --check'))
  const selected = screen.getByLabelText('Expand call: git diff --check')
  fireEvent.click(selected)
  const note = screen.getAllByLabelText(/^Open note from/)[0]!
  const noteLabel = note.getAttribute('aria-label')!
  fireEvent.click(note)
  expect(screen.getByLabelText('Collapse call: git diff --check')).toBeTruthy()
  act(() => find.setCursor(-1))
  expect(screen.queryByLabelText('Collapse call: git diff --check')).toBeNull()
  act(() => find.setCursor(0))
  expect(screen.getByLabelText('Collapse call: git diff --check')).toBeTruthy()
  expect(screen.getByLabelText(noteLabel.replace('Open note', 'Close note'))).toBeTruthy()
  graph.dispose()
})

it('keeps an opened legacy child current when its paired result streams without new membership', () => {
  const items: TranscriptItem[] = [
    {
      id: 'call',
      role: 'tool' as const,
      text: '',
      toolName: 'Bash',
      toolUseId: 'use',
      toolInput: 'git status',
    },
    {
      id: 'result',
      role: 'tool' as const,
      text: '',
      toolUseId: 'use',
      toolResult: 'Before output',
    },
  ]
  const ids = observable.array(items.map((item) => item.id))
  const byId = observable.map<string, TranscriptItem>(
    items.map((item) => [item.id, item]),
    { deep: false },
  )
  const transcript = {
    ids,
    byId,
    get items() {
      return ids.map((id) => byId.get(id)!)
    },
  }
  render(
    <TranscriptList
      transcript={transcript}
      live={false}
      transcriptQuestion={null}
      onAnswer={async () => {}}
    />,
  )
  fireEvent.click(screen.getByLabelText(/^Expand work run:/))
  fireEvent.click(screen.getByLabelText('Expand call: git status'))
  expect(screen.getByText('Before output')).toBeTruthy()
  act(() => {
    runInAction(() => byId.set('result', { ...items[1]!, toolResult: 'Streamed output' }))
  })
  expect(screen.getByText('Streamed output')).toBeTruthy()
  expect(screen.queryByText('Before output')).toBeNull()
})

it('keeps projected order and open disclosure when an older child rekeys the run', () => {
  viewport.budget = 100
  const items = workRunReplay(1)
  const graph = new TranscriptGraph(items)
  const presentation = new MobileConversationPresentation(
    graph,
    shapeMobileChatRow,
    (id) => graph.blockPosition(id) ?? -1,
  )
  const view = render(
    <TranscriptList
      presentation={presentation}
      live={false}
      transcriptQuestion={null}
      onAnswer={async () => {}}
    />,
  )
  fireEvent.click(screen.getByLabelText(/^Expand work run:/))
  const oldKeys = viewport.props!.data.map((entry, at) => viewport.props!.keyExtractor(entry, at))
  act(() => {
    // Reset is the source's full-history publication, including a prefix rekey.
    graph.reset([
      {
        id: 'older',
        role: 'tool',
        text: '',
        toolName: 'Read',
        toolInput: '/repo/older.ts',
        toolResult: 'Earlier source',
      },
      ...items,
    ])
    presentation.reset()
  })
  expect(viewport.props?.data).toHaveLength(42)
  expect(
    viewport.props!.data.slice(2).map((entry, at) => viewport.props!.keyExtractor(entry, at + 2)),
  ).toEqual(oldKeys.slice(1))
  expect(screen.getByLabelText(/^Collapse work run:/)).toBeTruthy()
  fireEvent.click(screen.getByLabelText(/^Collapse work run:/))
  expect(viewport.props?.data).toHaveLength(1)
  view.rerender(
    <TranscriptList
      presentation={presentation}
      assetContext={{
        sessionId: asSessionId('other'),
        httpOrigin: 'https://example.com',
        cwd: '/repo',
      }}
      live={false}
      transcriptQuestion={null}
      onAnswer={async () => {}}
    />,
  )
  expect(screen.getByLabelText(/^Expand work run:/)).toBeTruthy()
  graph.dispose()
})

it('resets run and child disclosure for another presentation even without asset context', () => {
  const first = retained()
  const second = retained()
  const content = (presentation: MobileConversationPresentation) => (
    <TranscriptList
      presentation={presentation}
      live={false}
      transcriptQuestion={null}
      onAnswer={async () => {}}
    />
  )
  const view = render(content(first.presentation))
  fireEvent.click(screen.getByLabelText(/^Expand work run:/))
  fireEvent.click(screen.getByLabelText('Expand call: git status --short'))
  expect(screen.getByLabelText('Collapse call: git status --short')).toBeTruthy()
  view.rerender(content(second.presentation))
  fireEvent.click(screen.getByLabelText(/^Expand work run:/))
  expect(screen.getByLabelText('Expand call: git status --short')).toBeTruthy()
  expect(screen.queryByLabelText('Collapse call: git status --short')).toBeNull()
  first.graph.dispose()
  second.graph.dispose()
})

it('attributes the eager boundary on a frozen mixed work run at 1x/4x', () => {
  const reports = []
  for (const scale of [1, 4]) {
    const graph = new TranscriptGraph(workRunReplay(scale))
    const run = graph.run(graph.rowIds[0]!)!
    expect(run.count).toBe(40 * scale)
    const read = vi.spyOn(graph, 'block')
    const start = performance.now()
    const stop = autorun(() => run.blocks)
    const shapeMs = performance.now() - start
    expect(read).toHaveBeenCalledTimes(run.count)
    const mount = performance.now()
    act(() => {
      render(<ToolsRun run={run} forceOpen />)
    })
    const mountMs = performance.now() - mount
    expect(calls.mounted.size).toBe(20 * scale)
    reports.push({
      scale,
      children: run.count,
      shaped: read.mock.calls.length,
      toolMounts: calls.mounted.size,
      shapeMs,
      mountMs,
    })
    cleanup()
    calls.mounted.clear()
    stop()
    graph.dispose()
  }
  console.log('[work-run eager attribution]', JSON.stringify(reports))
})

it('keeps the selected work-run child anchored while earlier Find matches arrive', () => {
  const items = workRunReplay(4)
  const { graph, presentation, find } = retained(4)
  render(
    <TranscriptList
      presentation={presentation}
      find={find}
      live={false}
      transcriptQuestion={null}
      onAnswer={async () => {}}
    />,
  )
  act(() => find.setQuery('git diff --check'))
  act(() => find.setCursor(-1))
  const selected = find.activeId
  expect(selected).toBe('3:call-18')
  viewport.scroll.mockClear()
  act(() =>
    runInAction(() => {
      graph.reset([
        {
          id: 'older-match',
          role: 'tool',
          text: '',
          toolName: 'Bash',
          toolInput: 'git diff --check',
          toolResult: 'Earlier match',
        },
        ...items,
      ])
      presentation.reset()
    }),
  )
  expect(find.activeId).toBe(selected)
  expect(find.search.position).toBe(9)
  expect(viewport.scroll).not.toHaveBeenCalled()
  act(() => find.moveCursor(-1))
  expect(viewport.props?.data[viewport.scroll.mock.lastCall?.[0].index]).toMatchObject({
    id: find.activeId,
  })
  graph.dispose()
})

it("shows the agent's recorded thinking as one line 'Thought' inside the work run (POD-9052)", () => {
  const items: TranscriptItem[] = [
    { id: 'ask', role: 'user', text: 'fix the guard' },
    {
      id: 'thought',
      role: 'thinking',
      text: 'THE-HIDDEN-REASONING',
      thinking: { visibility: 'summary' },
    },
    { id: 'call', role: 'tool', text: '', toolName: 'Bash', toolUseId: 'use', toolInput: 'ls' },
    { id: 'answer', role: 'assistant', text: 'Fixed.', answer: true },
  ]
  const graph = new TranscriptGraph(items)
  const rank = new Map(items.map((item, at) => [item.id, at]))
  const presentation = new MobileConversationPresentation(
    graph,
    shapeMobileChatRow,
    (id) => rank.get(id) ?? -1,
  )
  render(
    <TranscriptList
      presentation={presentation}
      live={false}
      transcriptQuestion={null}
      onAnswer={async () => {}}
    />,
  )
  // Folded: the thought is part of the work, not a message.
  expect(screen.queryByText('THE-HIDDEN-REASONING')).toBeNull()
  expect(screen.queryByTestId('thought-row')).toBeNull()
  fireEvent.click(screen.getByLabelText(/^Expand work run:/))
  const line = screen.getByTestId('thought-row')
  expect(line.textContent).toBe('Thought')
  expect(screen.queryByText('THE-HIDDEN-REASONING')).toBeNull()
  expect(screen.getByText('Fixed.')).toBeTruthy()
  graph.dispose()
})

function thoughtTurn() {
  const items: TranscriptItem[] = [
    { id: 'ask', role: 'user', text: 'fix the guard' },
    {
      id: 'thought',
      role: 'thinking',
      text: 'the ONLYINTHINKING branch is dead',
      ts: '2026-12-17T10:00:00.000Z',
      thinking: { visibility: 'full', endTs: '2026-12-17T10:00:12.000Z' },
    },
    { id: 'call', role: 'tool', text: '', toolName: 'Bash', toolUseId: 'use', toolInput: 'ls' },
    { id: 'answer', role: 'assistant', text: 'Fixed.', answer: true },
  ]
  const graph = new TranscriptGraph(items)
  const rank = new Map(items.map((item, at) => [item.id, at]))
  const presentation = new MobileConversationPresentation(
    graph,
    shapeMobileChatRow,
    (id) => rank.get(id) ?? -1,
  )
  return { graph, presentation, find: new MobileTranscriptSearch(presentation) }
}

it('opens a thought below its line, holding the first visible row still first (POD-9063)', () => {
  const { graph, presentation } = thoughtTurn()
  const thoughts = new ThoughtDisclosure()
  const order: string[] = []
  viewport.retain.mockImplementation(() => order.push('retain'))
  const toggle = vi.spyOn(thoughts, 'toggle').mockImplementation(function (
    this: ThoughtDisclosure,
    id,
  ) {
    order.push('toggle')
    this.setOpen(id, !this.isOpen(id))
  })
  const view = (
    <TranscriptList
      presentation={presentation}
      thoughts={thoughts}
      live={false}
      transcriptQuestion={null}
      onAnswer={async () => {}}
    />
  )
  render(view)
  fireEvent.click(screen.getByLabelText(/^Expand work run:/))
  order.length = 0
  fireEvent.click(screen.getByLabelText('Expand thinking: Thought for 12s'))
  expect(order).toEqual(['retain', 'toggle'])
  expect(screen.getByTestId('thought-text').textContent).toContain('ONLYINTHINKING')
  expect(toggle).toHaveBeenCalledWith('thought')
  // The choice lives on the conversation: a new mount (scrolled away and back,
  // or another chat and back) finds the thought still open.
  cleanup()
  render(view)
  fireEvent.click(screen.getByLabelText(/^Expand work run:/))
  expect(screen.getByTestId('thought-text')).toBeTruthy()
  // Quoting or selecting the answer never takes the thinking: it is its own
  // row, with no hold menu, and the answer's text is only the answer.
  const answer = presentation.row(presentation.graph.rowIds.at(-1)!)
  expect(answer?.item.text).toBe('Fixed.')
  viewport.retain.mockReset()
  graph.dispose()
})

it('finds a word only in thinking, counts it, and opens the run and the thought (POD-9063)', () => {
  const { graph, presentation, find } = thoughtTurn()
  render(
    <TranscriptList
      presentation={presentation}
      find={find}
      live={false}
      transcriptQuestion={null}
      onAnswer={async () => {}}
    />,
  )
  expect(screen.queryByTestId('thought-row')).toBeNull()
  act(() => find.setQuery('onlyinthinking'))
  expect(find.search.total).toBe(1)
  expect(find.activeId).toBe('thought')
  // The fold opened and the found thought shows its text.
  expect(screen.getByTestId('thought-row')).toBeTruthy()
  expect(screen.getByTestId('thought-text').textContent).toContain('ONLYINTHINKING')
  // Leaving find puts the line back the way the reader left it.
  act(() => find.setQuery(''))
  expect(screen.queryByTestId('thought-text')).toBeNull()
  graph.dispose()
})

it('opens with one quiet note when the harness records no thinking (POD-9063)', () => {
  const { graph, presentation } = thoughtTurn()
  render(
    <TranscriptList
      presentation={presentation}
      agentKind="cursor"
      moreAbove={false}
      live={false}
      transcriptQuestion={null}
      onAnswer={async () => {}}
    />,
  )
  expect(screen.getAllByTestId('thinking-note').map((note) => note.textContent)).toEqual([
    'Cursor does not record its thinking.',
  ])
  cleanup()
  render(
    <TranscriptList
      presentation={presentation}
      agentKind="claude-code"
      moreAbove={false}
      live={false}
      transcriptQuestion={null}
      onAnswer={async () => {}}
    />,
  )
  expect(screen.queryByTestId('thinking-note')).toBeNull()
  graph.dispose()
})
