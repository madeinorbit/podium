import './test-support/no-message-attachments'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ThoughtDisclosure } from '@podium/client-core/conversation'
import { type ThoughtHost, ThoughtHostContext } from '@podium/client-core/react'
import { asSessionId, type TranscriptItem } from '@podium/model'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { QuoteInput } from '@/lib/quote/quote-sinks'
import { ChatBlockView } from './ChatBlockView'
import { keepLineTop, ThoughtLine } from './ThoughtLine'

// THE THOUGHT LINE (POD-9063): finished thinking is one quiet line, "Thought
// for 12s", that opens its text below on a click. Opening never moves the
// line, the choice lives on the conversation, and the answer's own quote,
// copy and selection never take the thinking along.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
let written: string[]

beforeEach(() => {
  written = []
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: (text: string) => {
        written.push(text)
        return Promise.resolve()
      },
    },
  })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

const T0 = '2026-12-17T10:00:00.000Z'
const after = (ms: number) => new Date(Date.parse(T0) + ms).toISOString()

function thought(over: Partial<TranscriptItem> = {}): TranscriptItem {
  return {
    id: 'think-1',
    role: 'thinking',
    text: 'Weighing the **guard** against the ONLY-IN-THINKING path.',
    ts: T0,
    thinking: { visibility: 'full', endTs: after(12_000) },
    ...over,
  }
}

function render(
  item: TranscriptItem,
  options: { host?: ThoughtHost | null; forceOpen?: boolean } = {},
): void {
  const line = <ThoughtLine block={{ item }} forceOpen={options.forceOpen} />
  act(() => {
    root.render(
      options.host ? <ThoughtHostContext value={options.host}>{line}</ThoughtHostContext> : line,
    )
  })
}

const line = () => host.querySelector<HTMLElement>('[data-testid="thought-line"]')!
const opener = () => line().querySelector<HTMLButtonElement>('button.work-line-row')
const text = () => host.querySelector<HTMLElement>('[data-testid="thought-text"]')
const click = (el: Element | null | undefined) =>
  act(() => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })

it('reads "Thought for Ns" from both times, "Thought" from one, and rounds up', () => {
  render(thought())
  expect(line().textContent).toBe('Thought for 12s')
  render(thought({ thinking: { visibility: 'full' } }))
  expect(line().textContent).toBe('Thought')
  render(thought({ ts: undefined }))
  expect(line().textContent).toBe('Thought')
  render(thought({ thinking: { visibility: 'full', endTs: after(400) } }))
  expect(line().textContent).toBe('Thought for 1s')
  // Equal times never read "Thought for 0s".
  render(thought({ thinking: { visibility: 'full', endTs: T0 } }))
  expect(line().textContent).toBe('Thought')
  render(thought({ thinking: { visibility: 'full', endTs: after(65_200) } }))
  expect(line().textContent).toBe('Thought for 1m 06s')
})

it('is closed by default and opens its text below the line on a click', () => {
  render(thought())
  expect(text()).toBeNull()
  expect(opener()?.getAttribute('aria-expanded')).toBe('false')
  click(opener())
  expect(opener()?.getAttribute('aria-expanded')).toBe('true')
  expect(text()?.textContent).toContain('ONLY-IN-THINKING')
  // Below the line, inside the same row.
  expect(line().lastElementChild).toBe(text())
  click(opener())
  expect(text()).toBeNull()
})

it('keeps the opened line top still to the pixel and pauses following first', () => {
  const thoughts = new ThoughtDisclosure()
  const beforeToggle = vi.fn()
  const scroller = document.createElement('div')
  scroller.setAttribute('data-feed-scroller', '')
  let scrollTop = 500
  Object.defineProperty(scroller, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = value
    },
  })
  host.appendChild(scroller)
  const inner = createRoot(scroller)
  act(() =>
    inner.render(
      <ThoughtHostContext value={{ thoughts, beforeToggle }}>
        <ThoughtLine block={{ item: thought() }} />
      </ThoughtHostContext>,
    ),
  )
  const el = scroller.querySelector<HTMLElement>('[data-testid="thought-line"]')!
  // The rest of the feed moves the line 40 px up whenever its text is open,
  // as a tail still pinned to the end would.
  vi.spyOn(el, 'getBoundingClientRect').mockImplementation(
    () =>
      ({
        top: 100 + (500 - scrollTop) - (el.dataset.open === 'true' ? 40 : 0),
      }) as DOMRect,
  )
  const top = () => el.getBoundingClientRect().top
  expect(top()).toBe(100)
  click(el.querySelector('button'))
  expect(el.dataset.open).toBe('true')
  expect(top()).toBe(100)
  expect(beforeToggle).toHaveBeenCalledTimes(1)
  click(el.querySelector('button'))
  expect(el.dataset.open).toBe('false')
  expect(top()).toBe(100)
  expect(beforeToggle).toHaveBeenCalledTimes(2)
  // The correction is the measured move, nothing more.
  const line = { getBoundingClientRect: () => ({ top: 130 }) } as HTMLElement
  const fake = { scrollTop: 10 } as HTMLElement
  keepLineTop(fake, line, 100)
  expect(fake.scrollTop).toBe(40)
  keepLineTop(fake, line, 130)
  expect(fake.scrollTop).toBe(40)
  act(() => inner.unmount())
})

it('keeps the choice on the conversation across leaving the window and a chat switch', () => {
  const one: ThoughtHost = { thoughts: new ThoughtDisclosure() }
  const two: ThoughtHost = { thoughts: new ThoughtDisclosure() }
  render(thought(), { host: one })
  click(opener())
  expect(one.thoughts.isOpen('think-1')).toBe(true)
  // The row leaves the window, then comes back.
  act(() => root.render(null))
  render(thought(), { host: one })
  expect(text()).not.toBeNull()
  // Another chat has its own choices; coming back finds this one as left.
  render(thought(), { host: two })
  expect(text()).toBeNull()
  render(thought(), { host: one })
  expect(text()).not.toBeNull()
})

it('shows a redacted thought with its duration and nothing to open', () => {
  render(thought({ text: '', thinking: { visibility: 'redacted', endTs: after(3_000) } }))
  expect(line().textContent).toBe('Thought for 3s')
  expect(opener()).toBeNull()
  expect(line().querySelector('.work-line-chev')).toBeNull()
  render(thought({ text: '', thinking: { visibility: 'redacted', endTs: after(3_000) } }), {
    forceOpen: true,
  })
  expect(text()).toBeNull()
})

it('says "Summary" in the opened view of a summary thought', () => {
  render(thought({ thinking: { visibility: 'summary', endTs: after(5_000) } }))
  click(opener())
  expect(text()?.querySelector('.thought-body-kind')?.textContent).toBe('Summary')
  render(thought())
  expect(text()?.querySelector('.thought-body-kind')).toBeNull()
})

it('opens where find lands without changing what the reader chose', () => {
  const thoughts = new ThoughtDisclosure()
  render(thought(), { host: { thoughts }, forceOpen: true })
  expect(text()?.textContent).toContain('ONLY-IN-THINKING')
  expect(thoughts.isOpen('think-1')).toBe(false)
  render(thought(), { host: { thoughts }, forceOpen: false })
  expect(text()).toBeNull()
})

it('copies the opened text through its own action', async () => {
  render(thought())
  click(opener())
  await act(async () => {
    text()
      ?.querySelector('[data-message-action="copy-thought"]')
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  expect(written).toEqual(['Weighing the **guard** against the ONLY-IN-THINKING path.'])
})

it('keeps thinking out of the answer: no quote or copy of its own text, never selected with it', async () => {
  const quoted: QuoteInput[] = []
  const answer: TranscriptItem = { id: 'a1', role: 'assistant', text: 'Fixed.', answer: true }
  act(() => {
    root.render(
      <>
        {[thought(), answer].map((item, index) => (
          <ChatBlockView
            key={item.id}
            block={{ item }}
            index={index}
            highlighted={false}
            dimmed={false}
            sessionId={asSessionId('s1')}
            cwd="/r"
            openFile={() => {}}
            httpOrigin="http://x"
            onOpenImage={() => {}}
            askLivePending={false}
            onAnswerAsk={async () => {}}
            onQuote={(quote) => quoted.push(quote)}
          />
        ))}
      </>,
    )
  })
  // The thought is a line, never a message with actions.
  expect(line().querySelector('[data-testid="message-actions"]')).toBeNull()
  click(opener())
  const actions = host.querySelectorAll<HTMLElement>('[data-testid="message-actions"]')
  expect(actions).toHaveLength(1)
  click(actions[0]!.querySelector('[data-message-action="quote"]'))
  await act(async () => {
    actions[0]!
      .querySelector('[data-message-action="copy"]')
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  expect(quoted.map((quote) => quote.text)).toEqual(['Fixed.'])
  expect(written).toEqual(['Fixed.'])
  // A drag across the answer and the thought leaves the thought out.
  expect(line().classList.contains('thought-line')).toBe(true)
  const css = readFileSync(resolve(__dirname, '../../styles.css'), 'utf8')
  const rule = css.slice(
    css.indexOf('.thought-line {'),
    css.indexOf('}', css.indexOf('.thought-line {')),
  )
  expect(rule).toContain('user-select: none')
})
