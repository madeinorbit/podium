import { ThoughtDisclosure } from '@podium/client-core/conversation'
import { type ThoughtHost, ThoughtHostContext } from '@podium/client-core/react'
import type { TranscriptItem } from '@podium/model'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

// THE THOUGHT ROW ON THE PHONE (POD-9063): "Thought for 12s", one quiet line
// that opens its text below on a tap; the choice lives on the conversation.

const clipboard = vi.hoisted(() => ({ written: [] as string[] }))
vi.mock('expo-clipboard', () => ({
  setStringAsync: async (text: string) => {
    clipboard.written.push(text)
    return true
  },
}))
vi.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  impactAsync: async () => {},
}))

const { ThoughtRow, ToolCallRow } = await import('./ToolCallRow')

afterEach(() => {
  cleanup()
  clipboard.written.length = 0
})

const T0 = '2026-12-17T10:00:00.000Z'
const after = (ms: number) => new Date(Date.parse(T0) + ms).toISOString()
const thought = (over: Partial<TranscriptItem> = {}): TranscriptItem => ({
  id: 'think-1',
  role: 'thinking',
  text: 'the ONLYINTHINKING branch is dead',
  ts: T0,
  thinking: { visibility: 'full', endTs: after(12_000) },
  ...over,
})

function show(item: TranscriptItem, host?: ThoughtHost, forceOpen = false) {
  const row = <ToolCallRow block={{ item }} forceOpen={forceOpen} />
  return render(host ? <ThoughtHostContext value={host}>{row}</ThoughtHostContext> : row)
}

it('reads "Thought for Ns", "Thought" with one time, and rounds 0.4 s up to 1s', () => {
  show(thought())
  expect(screen.getByTestId('thought-row').textContent).toBe('Thought for 12s')
  cleanup()
  show(thought({ thinking: { visibility: 'full' } }))
  expect(screen.getByTestId('thought-row').textContent).toBe('Thought')
  cleanup()
  show(thought({ thinking: { visibility: 'full', endTs: after(400) } }))
  expect(screen.getByTestId('thought-row').textContent).toBe('Thought for 1s')
})

it('opens on a tap and keeps the choice on the conversation across remounts and chats', () => {
  const one: ThoughtHost = { thoughts: new ThoughtDisclosure(), beforeToggle: vi.fn() }
  const two: ThoughtHost = { thoughts: new ThoughtDisclosure() }
  const view = show(thought(), one)
  expect(screen.queryByTestId('thought-text')).toBeNull()
  fireEvent.click(screen.getByLabelText('Expand thinking: Thought for 12s'))
  expect(one.beforeToggle).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('thought-text').textContent).toContain('ONLYINTHINKING')
  // The cell is recycled, then drawn again.
  view.unmount()
  show(thought(), one)
  expect(screen.getByTestId('thought-text')).toBeTruthy()
  cleanup()
  // Another chat keeps its own choices; back again, as left.
  show(thought(), two)
  expect(screen.queryByTestId('thought-text')).toBeNull()
  cleanup()
  show(thought(), one)
  expect(screen.getByTestId('thought-text')).toBeTruthy()
  fireEvent.click(screen.getByLabelText('Collapse thinking: Thought for 12s'))
  expect(screen.queryByTestId('thought-text')).toBeNull()
})

it('shows a redacted thought with its duration and nothing to open', () => {
  show(
    thought({ text: '', thinking: { visibility: 'redacted', endTs: after(3_000) } }),
    undefined,
    true,
  )
  expect(screen.getByTestId('thought-row').textContent).toBe('Thought for 3s')
  expect(screen.queryByRole('button')).toBeNull()
  expect(screen.queryByTestId('thought-text')).toBeNull()
})

it('says "Summary" in the opened view of a summary thought', () => {
  show(thought({ thinking: { visibility: 'summary' } }))
  fireEvent.click(screen.getByLabelText('Expand thinking: Thought'))
  expect(screen.getByText('Summary')).toBeTruthy()
  cleanup()
  show(thought())
  fireEvent.click(screen.getByLabelText('Expand thinking: Thought for 12s'))
  expect(screen.queryByText('Summary')).toBeNull()
})

it('copies the opened text through its own action', async () => {
  render(<ThoughtRow block={{ item: thought() }} />)
  fireEvent.click(screen.getByLabelText('Expand thinking: Thought for 12s'))
  await act(async () => {
    fireEvent.click(screen.getByLabelText('Copy thinking'))
  })
  expect(clipboard.written).toEqual(['the ONLYINTHINKING branch is dead'])
})

// WHILE THE AGENT THINKS (POD-9068): "Thinking…" with a time from the shared
// one-second clock, opened text that grows, and "Thought for Ns" in place when
// the finished thought arrives, still open if it was.

const STREAM = 'msg-1:thinking'
const running = (text: string): TranscriptItem => ({
  id: STREAM,
  role: 'thinking',
  text,
  ts: T0,
  thinking: { visibility: 'full' },
})
const finished = (): TranscriptItem => ({
  id: 'uuid-1:thinking:0',
  streamId: STREAM,
  role: 'thinking',
  text: 'Checking the guard first.',
  ts: T0,
  thinking: { visibility: 'summary', endTs: after(12_000) },
})

function rowFor(host: ThoughtHost, item: TranscriptItem, live: boolean) {
  return (
    <ThoughtHostContext value={host}>
      <ThoughtRow block={live ? { item, running: true } : { item }} />
    </ThoughtHostContext>
  )
}

it('reads "Thinking…" with a time that advances, counted from when the thought began', () => {
  vi.useFakeTimers()
  // A chat opened 47 s into the thought.
  vi.setSystemTime(Date.parse(T0) + 47_000)
  try {
    render(rowFor({ thoughts: new ThoughtDisclosure() }, running(''), true))
    expect(screen.getByTestId('thought-row').textContent).toBe('Thinking…47s')
    act(() => {
      vi.advanceTimersByTime(1_000)
    })
    expect(screen.getByTestId('thinking-time').textContent).toBe('48s')
    act(() => {
      vi.advanceTimersByTime(2_000)
    })
    expect(screen.getByTestId('thinking-time').textContent).toBe('50s')
  } finally {
    vi.useRealTimers()
  }
})

it('grows its opened text, then becomes "Thought for Ns" in place, still open', () => {
  const host: ThoughtHost = { thoughts: new ThoughtDisclosure() }
  const view = render(rowFor(host, running('Checking'), true))
  fireEvent.click(screen.getByLabelText('Expand thinking: Thinking…'))
  expect(screen.getByTestId('thought-text').textContent).toContain('Checking')
  const drawn = screen.getByTestId('thought-row')
  view.rerender(rowFor(host, running('Checking the guard'), true))
  expect(screen.getByTestId('thought-text').textContent).toContain('Checking the guard')
  expect(screen.getByTestId('thought-row')).toBe(drawn)
  view.rerender(rowFor(host, finished(), false))
  expect(screen.getByTestId('thought-row')).toBe(drawn)
  expect(screen.queryByTestId('thinking-time')).toBeNull()
  expect(screen.getByLabelText('Collapse thinking: Thought for 12s')).toBeTruthy()
  expect(screen.getByTestId('thought-text').textContent).toContain('Checking the guard first.')
})
