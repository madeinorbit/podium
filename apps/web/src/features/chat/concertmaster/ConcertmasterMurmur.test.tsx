import { type Murmur, murmurOf } from '@podium/client-core/values'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DWELL_MS, MurmurLine, useSteadyMurmur } from './ConcertmasterMurmur'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// THE MURMUR (POD-7527): the line draws the mark and the phrase, and a phrase
// stands long enough to be read before another in the same tone replaces it.

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.useFakeTimers()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

const reading = murmurOf('working', { name: 'Read', paths: ['/r/a.ts'] })!
const searching = murmurOf('working', { name: 'Grep' })!
const testing = murmurOf('working', { name: 'Bash', input: 'bun test' })!
const waiting = murmurOf('needs-answer')!

function Steady({ murmur }: { murmur: Murmur | null }) {
  const shown = useSteadyMurmur(murmur)
  return <span data-testid="shown">{shown?.phrase ?? '(none)'}</span>
}
const shown = () => host.querySelector('[data-testid="shown"]')?.textContent

describe('MurmurLine', () => {
  it('draws the mark in its gesture and the phrase in its tone', () => {
    act(() => root.render(<MurmurLine murmur={testing} />))
    const line = host.querySelector('[data-testid="concertmaster-murmur"]')!
    expect(line.getAttribute('data-tone')).toBe('live')
    expect(line.getAttribute('data-activity')).toBe('shell.tests')
    expect(line.querySelector('.murmur-bot')?.getAttribute('data-gesture')).toBe('run')
    expect(line.querySelector('.cm-murmur-phrase')?.textContent).toBe('Running the tests')
  })

  it('lets the old phrase leave while the new one arrives, then drops it', () => {
    act(() => root.render(<MurmurLine murmur={testing} />))
    act(() => root.render(<MurmurLine murmur={waiting} />))
    const phrases = [...host.querySelectorAll('.cm-murmur-phrase')]
    expect(phrases.map((p) => [p.textContent, p.classList.contains('is-leaving')])).toEqual([
      ['Running the tests', true],
      ['Waiting for your answer', false],
    ])
    act(() => vi.advanceTimersByTime(400))
    expect([...host.querySelectorAll('.cm-murmur-phrase')].map((p) => p.textContent)).toEqual([
      'Waiting for your answer',
    ])
  })
})

describe('useSteadyMurmur', () => {
  it('holds a phrase for its dwell, then shows the latest one', () => {
    act(() => root.render(<Steady murmur={reading} />))
    expect(shown()).toBe('Reading the code')
    act(() => root.render(<Steady murmur={searching} />))
    act(() => vi.advanceTimersByTime(300))
    act(() => root.render(<Steady murmur={testing} />))
    expect(shown()).toBe('Reading the code')
    act(() => vi.advanceTimersByTime(DWELL_MS))
    expect(shown()).toBe('Running the tests')
  })

  it('shows a change of tone at once', () => {
    act(() => root.render(<Steady murmur={reading} />))
    act(() => root.render(<Steady murmur={waiting} />))
    expect(shown()).toBe('Waiting for your answer')
  })

  it('goes quiet at once when the agent goes idle', () => {
    act(() => root.render(<Steady murmur={reading} />))
    act(() => root.render(<Steady murmur={null} />))
    expect(shown()).toBe('(none)')
  })

  it('shows a phrase at once when the current one has already stood its dwell', () => {
    act(() => root.render(<Steady murmur={reading} />))
    act(() => vi.advanceTimersByTime(DWELL_MS + 10))
    act(() => root.render(<Steady murmur={testing} />))
    expect(shown()).toBe('Running the tests')
  })
})
