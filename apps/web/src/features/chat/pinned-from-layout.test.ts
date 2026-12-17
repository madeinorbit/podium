import { afterEach, expect, it } from 'vitest'
import type { TranscriptLayout } from './TranscriptWindow'
import { pinnedFromLayout } from './use-transcript-scroll'

// The shelf's prompt through the window's offset table (POD-9017): rows are
// 100 px tall from scroll offset 0; prompts sit at rows 2, 5 and 9.
const nodes: HTMLElement[] = []
function row(at: number, scrollTop: number, prompt: 'pinnable' | 'plain' | null, shell = false) {
  const node = document.createElement('div')
  if (shell) node.setAttribute('data-transcript-placeholder', '')
  if (prompt) {
    const inner = document.createElement('div')
    inner.dataset.operatorPrompt = 'true'
    if (prompt === 'pinnable') inner.dataset.pinnable = 'true'
    inner.getBoundingClientRect = () => ({ bottom: at * 100 + 100 - scrollTop }) as DOMRect
    node.append(inner)
  }
  nodes.push(node)
  return node
}
function layoutOf(rows: (HTMLElement | undefined)[], prompts: number[]): TranscriptLayout {
  return {
    keys: rows.map((_, at) => `row-${at}`),
    prompts,
    stale: 0,
    top: (at) => at * 100,
    height: () => 100,
    indexOf: (key) => Number(key.slice(4)),
    rowAt: (offset) => Math.floor(offset / 100),
    block: (at) => at,
    node: (at) => rows[at],
  }
}
function scroller(scrollTop: number) {
  const el = document.createElement('div')
  Object.defineProperty(el, 'scrollTop', { value: scrollTop })
  return el
}
afterEach(() => {
  nodes.length = 0
})

it('pins the last prompt above the line and reads only its rows', () => {
  const at = 640
  const rows = Array.from({ length: 12 }, (_, i) =>
    row(i, at, i === 2 || i === 5 || i === 9 ? 'pinnable' : null, i < 2),
  )
  const pinned = pinnedFromLayout(layoutOf(rows, [2, 5, 9]), scroller(at), 0, null)
  expect(pinned).toBe(rows[5]!.firstElementChild)
})

it('keeps the pinned prompt for the wider line, and skips a prompt that cannot pin', () => {
  const at = 590
  const rows = Array.from({ length: 12 }, (_, i) =>
    row(i, at, i === 2 ? 'pinnable' : i === 5 ? 'pinnable' : null),
  )
  const layout = layoutOf(rows, [2, 5])
  // Row 5 ends 10 px below the edge: only the pinned prompt gets 18 px.
  expect(pinnedFromLayout(layout, scroller(at), 0, null)).toBe(rows[2]!.firstElementChild)
  const five = rows[5]!.firstElementChild as HTMLElement
  expect(pinnedFromLayout(layout, scroller(at), 0, five)).toBe(five)
  const plain = Array.from({ length: 12 }, (_, i) =>
    row(i, 640, i === 2 ? 'pinnable' : i === 5 ? 'plain' : null),
  )
  expect(pinnedFromLayout(layoutOf(plain, [2, 5]), scroller(640), 0, null)).toBe(
    plain[2]!.firstElementChild,
  )
})

it('pins nothing when the candidate is a shell', () => {
  const rows = Array.from({ length: 12 }, (_, i) =>
    row(i, 640, i === 5 ? 'pinnable' : null, i === 5),
  )
  expect(pinnedFromLayout(layoutOf(rows, [5]), scroller(640), 0, null)).toBeNull()
})
