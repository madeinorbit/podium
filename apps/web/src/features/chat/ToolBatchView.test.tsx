import '@/test-support/mock-core-store-handle'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { TranscriptGraph, type TranscriptToolRun } from '@podium/client-core/conversation'
import { asSessionId, type TranscriptItem } from '@podium/model'
import { waitFor } from '@testing-library/react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildChatRows, pairToolResults, type ToolBatchRow } from './chat'
import { ToolBatchView } from './ToolBatchView'

// react-dom's act() needs this flag to drive effects/lazy flushes without warnings.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The diff sheet reads through the store, and this suite mounts a work line
// rather than an app. What it asserts is that a file edit ROUTES to the sheet;
// the sheet's own fetching has its own suite (features/git/DiffSheet.test.tsx).
// `gitDiffFile` answers with nothing on purpose: a chat-opened diff must come
// from the transcript, so any row on screen proves git was not the source.
const git = vi.hoisted(() => ({ calls: [] as string[] }))
vi.mock('@/app/store', () => ({
  readFixture: (sel: (s: unknown) => unknown) =>
    sel({
      gitDiffFile: async ({ path }: { path: string }) => {
        git.calls.push(path)
        return { ok: true, output: '' }
      },
      readFileScoped: async () => ({ ok: true, content: '' }),
    }),
}))

// A recorded diff does not need a checkout refresh subscription in this row fixture.
vi.mock('@/lib/use-checkout-signal', () => ({ useCheckoutSignal: () => undefined }))

// Count unified-diff builds without changing what they return: a collapsed
// run must build zero, opening the sheet builds the same text as before.
const diffBuilds = vi.hoisted(() => ({ count: 0 }))
const editReads = vi.hoisted(() => ({ count: 0 }))
vi.mock('@podium/client-core/values', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@podium/client-core/values')>()
  return {
    ...actual,
    resolveToolEdit: (...args: Parameters<typeof actual.resolveToolEdit>) => {
      editReads.count += 1
      return actual.resolveToolEdit(...args)
    },
    toolEditUnifiedDiff: (...args: Parameters<typeof actual.toolEditUnifiedDiff>) => {
      diffBuilds.count += 1
      return actual.toolEditUnifiedDiff(...args)
    },
  }
})

// The work line (POD-364): a run of tool calls is one progress object. Live it
// names the call in flight and counts up; settled it summarizes. What must never
// regress: a failure stays visible on the COLLAPSED row, and the count is always
// on the row so the operator can see how much happened without unfolding.

let host: HTMLDivElement
let root: Root

const call = (over: Partial<TranscriptItem> & { id: string }): TranscriptItem => ({
  role: 'tool',
  text: '',
  toolName: 'Read',
  ...over,
})

function batchOf(items: TranscriptItem[]): ToolBatchRow {
  const rows = buildChatRows(pairToolResults(items))
  const row = rows[0]
  if (!row || row.kind !== 'tools') throw new Error('expected a tools row')
  return row
}

function mount(
  row: ToolBatchRow,
  live = false,
  waiting?: { label: string; detail?: string },
  run?: TranscriptToolRun,
  forceOpen = false,
): void {
  act(() => {
    root.render(
      <ToolBatchView
        row={row}
        run={run}
        index={0}
        highlighted={false}
        dimmed={false}
        forceOpen={forceOpen}
        live={live}
        waiting={waiting}
        sessionId={asSessionId('s1')}
        cwd="/r"
        openFile={() => {}}
      />,
    )
  })
}

it('observes retained failure and count facts while folded, then shows current children on unfold', () => {
  const items = [call({ id: 'a', toolUseId: 'a' }), call({ id: 'b', toolUseId: 'b' })]
  const graph = new TranscriptGraph(items)
  const row = graph.structuralRow('a')!
  if (row.kind !== 'tools') throw new Error('expected a tools row')
  mount(row, false, undefined, graph.run('a'))
  act(() =>
    graph.apply({
      changed: [call({ id: 'r', toolUseId: 'b', toolResult: 'error: failed' })],
      insertions: [{ id: 'r' }],
    }),
  )
  expect(host.querySelector('.work-line-fail')?.textContent).toContain('1 failed')
  act(() =>
    graph.apply({ changed: [call({ id: 'c', toolUseId: 'c' })], insertions: [{ id: 'c' }] }),
  )
  // POD-2076: no count badge; the count rides the summary and the label.
  expect(host.querySelector('.work-line-row')?.getAttribute('aria-label')).toContain('3 events')
  expect(host.querySelector('.work-line-list')).toBeNull()
  act(() => host.querySelector<HTMLButtonElement>('.work-line-row')!.click())
  expect(host.querySelector('.work-line-list')?.textContent).toContain('failed')
  graph.dispose()
})

/**
 * Import the lazy sheet before polling so its first transform does not consume
 * the content wait. The sheet can mount or rerender before its diff text arrives.
 */
async function waitForDiffSheet(...expectedText: string[]): Promise<Element> {
  await act(async () => {
    await import('@/features/git/DiffSheet')
  })
  return waitFor(() => {
    const sheet = host.querySelector('[data-testid="diff-sheet"]')
    if (!sheet) throw new Error('expected the file-edit to open the diff sheet')
    for (const text of expectedText) expect(sheet.textContent).toContain(text)
    return sheet
  })
}

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  diffBuilds.count = 0
  git.calls.length = 0
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

describe('ToolBatchView — the work line', () => {
  it('sheds secondary chrome progressively when its own inline size contracts', () => {
    const css = readFileSync(resolve(import.meta.dirname, '../../styles.css'), 'utf8')
    const workLine = css.match(/\.work-line \{(?<body>[^}]*)\}/)?.groups?.body ?? ''
    const elapsedRung = css.indexOf('@container work-line (max-width: 280px)')
    const countRung = css.indexOf('@container work-line (max-width: 120px)')
    const disclosureRung = css.indexOf('@container work-line (max-width: 92px)')

    expect(workLine).toContain('container-type: inline-size')
    // POD-2076: one hairline row — no fanned deck, no count badge.
    expect(css).not.toMatch(/\.work-line-deck|\.work-line-count/)
    expect(elapsedRung).toBeGreaterThan(-1)
    expect(countRung).toBeGreaterThan(elapsedRung)
    expect(disclosureRung).toBeGreaterThan(countRung)
    expect(css.slice(elapsedRung, countRung)).toMatch(/\.work-line-time[^{]*\{[^}]*display: none/s)
    expect(css.slice(disclosureRung)).toMatch(/\.work-line-chev\s*\{[^}]*display: none/s)
  })

  it('names the call in flight and counts up while live', () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-08-03T10:00:07.000Z'))
    mount(
      batchOf([
        call({ id: 'a', ts: '2026-08-03T10:00:00.000Z' }),
        call({
          id: 'b',
          toolName: 'Edit',
          toolPaths: ['/r/apps/web/src/ChatView.tsx'],
          ts: '2026-08-03T10:00:05.000Z',
        }),
      ]),
      true,
    )
    const line = host.querySelector('[data-testid="work-line"]')!
    expect(line.getAttribute('data-state')).toBe('live')
    expect(line.querySelector('.work-line-phrase')?.textContent).toBe('Editing ChatView.tsx')
    expect(line.querySelector('.work-line-row')?.getAttribute('aria-label')).toContain('2 events')
    // Counted from the FIRST call, not the latest one.
    expect(line.querySelector('.work-line-time')?.textContent).toBe('0:07')
  })

  it('summarizes the run once it settles, with no live timer', () => {
    mount(
      batchOf([
        call({ id: 'a', ts: '2026-08-03T10:00:00.000Z' }),
        call({ id: 'b', toolName: 'Bash', ts: '2026-08-03T10:00:09.000Z' }),
      ]),
    )
    const line = host.querySelector('[data-testid="work-line"]')!
    expect(line.getAttribute('data-state')).toBe('done')
    expect(line.querySelector('.work-line-phrase')?.textContent).toBe('Read a file, 1 command')
    expect(line.querySelector('.work-line-time')?.textContent).toMatch(/^\d{2}:\d{2}–\d{2}:\d{2}$/)
  })

  // Multi-event stretches count work; the tooltip keeps named subjects.
  it('folds to counts and preserves the named title', () => {
    mount(
      batchOf([
        call({ id: 'a', toolName: 'Edit', toolPaths: ['/r/apps/web/src/ChatView.tsx'] }),
        call({ id: 'b', toolName: 'Edit', toolPaths: ['/r/apps/web/src/OfferBar.tsx'] }),
      ]),
    )
    const row = host.querySelector('.work-line-row')!
    expect(row.querySelector('.work-line-phrase')?.textContent).toBe('Edited 2 files')
    expect(row.getAttribute('title')).toContain('ChatView.tsx')
  })

  it('renders a named external wait without a second spinner', () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-08-03T10:00:07.000Z'))
    mount(
      batchOf([
        call({
          id: 'b',
          toolName: 'Bash',
          toolTitle: 'tests',
          ts: '2026-08-03T10:00:00.000Z',
        }),
      ]),
      true,
      { label: 'Waiting on shell', detail: 'tests' },
    )
    const line = host.querySelector('[data-testid="work-line"]')!
    expect(line.getAttribute('data-state')).toBe('wait')
    expect(line.querySelector('.work-line-phrase')?.textContent).toBe('Waiting on shell · tests')
    expect(line.querySelector('.pod-mark')).toBeNull()
    expect(line.querySelector('.work-line-glyph svg')).not.toBeNull()
  })

  it('keeps a failure on the collapsed row', () => {
    mount(
      batchOf([
        call({ id: 'a', toolUseId: 'u1' }),
        call({ id: 'a-res', toolUseId: 'u1', toolResult: 'ok' }),
        call({ id: 'b', toolName: 'Bash', toolUseId: 'u2' }),
        call({ id: 'b-res', toolUseId: 'u2', toolResult: 'Error: exit code 1' }),
      ]),
    )
    const line = host.querySelector('[data-testid="work-line"]')!
    expect(line.getAttribute('data-open')).toBe('false')
    expect(line.querySelector('.work-line-fail')?.textContent).toContain('1 failed')
    expect(line.querySelector('.work-line-glyph')?.className).toContain('work-line-glyph--err')
    expect(line.querySelector('.work-line-row')?.getAttribute('aria-label')).toBe(
      'Read a file, 1 command. 2 events. 1 failed.',
    )
  })

  it('unfolds a file-edit into its diff, not the tool result text', async () => {
    const json = JSON.stringify({
      kind: 'file-edit',
      path: 'ChatView.tsx',
      mode: 'replace',
      hunks: [{ path: 'ChatView.tsx', oldText: 'const a = 1', newText: 'const a = 2' }],
      added: 1,
      removed: 1,
    })
    mount(
      batchOf([
        call({
          id: 'e',
          toolName: 'Edit',
          toolInput: 'ChatView.tsx',
          toolInputJson: json,
          toolUseId: 'u1',
        }),
        call({ id: 'e-res', toolUseId: 'u1', toolResult: 'The file has been updated.' }),
      ]),
    )
    const line = host.querySelector('[data-testid="work-line"]')!
    act(() => {
      line.querySelector<HTMLButtonElement>('.work-line-row')!.click()
    })
    // NOTHING ON THE FIRST LAYER (POD-993 round 3). The unfolded run names the
    // calls and stops: no magnitude, no preview of what each one returned.
    expect(line.querySelector('.tool-out-line')).toBeNull()
    expect(line.querySelector('.tool-block > .work-line-row')?.textContent).toContain('Edit')
    expect(line.querySelector('.tool-block .work-line-phrase')?.textContent).toBe(
      'Edited ChatView.tsx',
    )
    // A file edit opens the run's diff SHEET rather than an inline diff cramped
    // into a work line inside a transcript row.
    act(() => {
      line.querySelector<HTMLButtonElement>('.tool-block > .work-line-row')!.click()
    })
    expect(line.querySelector('[data-testid="tool-edit-diff"]')).toBeNull()
    // AND IT SHOWS THE RUN'S OWN DIFF. `git diff` would answer "what does this
    // file hold NOW" — nothing, for an edit already committed — which is what
    // the first cut of this did. The rows come from what the tool recorded.
    const sheet = await waitForDiffSheet('const a = 1', 'const a = 2')
    expect(git.calls).toEqual([])
    // Nothing to re-probe: there is no working tree behind a recorded edit.
    expect(sheet.parentElement?.querySelector('.animate-spin')).toBeNull()
  })

  it('unfolds and refolds the individual calls on the same click target', () => {
    mount(
      batchOf([
        call({ id: 'a', toolTitle: 'a.ts', toolUseId: 'u1' }),
        call({ id: 'a-result', toolUseId: 'u1', toolResult: 'ok' }),
        call({ id: 'b', toolName: 'Bash', toolInput: 'ls -la' }),
      ]),
    )
    const line = host.querySelector('[data-testid="work-line"]')!
    expect(line.querySelector('.work-line-list')).toBeNull()
    act(() => {
      line.querySelector<HTMLButtonElement>('.work-line-row')!.click()
    })
    expect(line.getAttribute('data-open')).toBe('true')
    expect(line.querySelectorAll('.work-line-list .tool-block > .work-line-row')).toHaveLength(2)
    expect(line.querySelector('.tool-block .work-line-phrase')?.textContent).toBe('Read a.ts')
    // The call's own output is one more click away, on the call.
    expect(line.querySelector('.tool-out-line')).toBeNull()
    act(() => {
      line.querySelector<HTMLButtonElement>('.tool-block > .work-line-row')!.click()
    })
    expect(line.querySelector('.tool-result-full')?.textContent).toBe('ok')
    act(() => {
      line.querySelector<HTMLButtonElement>('.tool-block > .work-line-row')!.click()
    })
    act(() => {
      line.querySelector<HTMLButtonElement>('.work-line-row')!.click()
    })
    expect(line.getAttribute('data-open')).toBe('false')
    expect(line.querySelector('.work-line-list')).toBeNull()
  })

  it('drops the fanned deck for a lone call — nothing is folded behind it', () => {
    mount(batchOf([call({ id: 'a' })]))
    expect(host.querySelector('[data-testid="work-line"]')?.getAttribute('data-single')).toBe(
      'true',
    )
  })

  it('shows no timer at all when the transcript carries no timestamps', () => {
    mount(batchOf([call({ id: 'a' }), call({ id: 'b' })]))
    expect(host.querySelector('.work-line-time')).toBeNull()
  })
})

// POD-993 round 7: the hover preview is retired. Unfolding answers "which
// calls" and is the gesture a reader reaches for anyway; what survives is the
// panel's SHORT TEXT, now on the unfolded rows (see ToolBlock).
describe('ToolBatchView — the folded run has no hover panel', () => {
  it('keeps the native title on every folded run, previewable or not', () => {
    // A multi-call run used to DROP its title so the native tooltip could not
    // race the panel's. With no panel, every run carries it again.
    mount(batchOf([call({ id: 'a' }), call({ id: 'b' })]))
    expect(host.querySelector('.work-line-row')?.getAttribute('title')).toBe('Read 2 files')
    mount(batchOf([call({ id: 'a' })]))
    expect(host.querySelector('.work-line-row')?.getAttribute('title')).toBe('Read a file')
  })

  it('mounts no panel on hover or focus', () => {
    mount(batchOf([call({ id: 'a' }), call({ id: 'b' })]))
    const rowEl = host.querySelector('.work-line-row') as HTMLElement
    act(() => {
      rowEl.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
      rowEl.focus()
    })
    expect(document.querySelector('.work-line-preview')).toBeNull()
  })
})

describe('ToolBatchView — the settle', () => {
  it('does not settle on mount — a transcript of finished runs replays nothing', () => {
    mount(batchOf([call({ id: 'a' }), call({ id: 'b' })]))
    expect(host.querySelector('[data-testid="work-line"]')?.hasAttribute('data-settle')).toBe(false)
  })

  it('plays one morph when a live run resolves, then holds still', () => {
    vi.useFakeTimers()
    const row = batchOf([call({ id: 'a' }), call({ id: 'b' })])
    mount(row, true)
    const line = (): Element => host.querySelector('[data-testid="work-line"]')!
    expect(line().hasAttribute('data-settle')).toBe(false)
    mount(row, false)
    expect(line().getAttribute('data-settle')).toBe('true')
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(line().hasAttribute('data-settle')).toBe(false)
  })
})

/**
 * THE RAIL IS WHAT THE RUN CHANGED (POD-993 round 5).
 *
 * It was built from `toolPaths` — every path any call reported, reads included
 * — so a run that edited one file and read two listed three, disagreeing with
 * the "1 edit" on the folded line right behind it. Worse, a read has no
 * recorded diff, so opening one fell through to `git diff` on a path git could
 * not accept. An agent reads and writes plenty of files outside the repo it is
 * working in — its own memory, a log, something under /tmp — and the reported
 * failure was exactly that:
 *
 *     fatal: '/home/podium/.claude/projects/…/land-locally-no-push.md' is
 *     outside repository at '/home/podium/podium/.worktrees/issue-1122-…'
 */
describe('ToolBatchView — the diff rail lists edits, not everything touched', () => {
  const edit = (path: string): string =>
    JSON.stringify({
      kind: 'file-edit',
      path,
      mode: 'replace',
      hunks: [{ path, oldText: 'a', newText: 'b' }],
      added: 1,
      removed: 1,
    })

  const openSheet = async (): Promise<Element> => {
    const line = host.querySelector('[data-testid="work-line"]')!
    act(() => {
      line.querySelector<HTMLButtonElement>('.work-line-row')!.click()
    })
    const openable = host.querySelector<HTMLButtonElement>(
      '.tool-block > .work-line-row[title^="Open "]',
    )!
    act(() => {
      openable.click()
    })
    return waitForDiffSheet()
  }

  it('leaves out a file the run only read, and never asks git about it', async () => {
    git.calls.length = 0
    mount(
      batchOf([
        call({
          id: 'e',
          toolName: 'Edit',
          toolInput: 'ChatView.tsx',
          toolInputJson: edit('/r/apps/web/ChatView.tsx'),
          toolUseId: 'u1',
        }),
        call({ id: 'e-res', toolUseId: 'u1', toolResult: 'ok' }),
        // A read of a file OUTSIDE the repo — the shape that produced the fatal.
        call({
          id: 'r',
          toolName: 'Read',
          toolInput: 'memory.md',
          toolPaths: ['/home/podium/.claude/projects/x/memory.md'],
          toolUseId: 'u2',
        }),
        call({ id: 'r-res', toolUseId: 'u2', toolResult: 'ok' }),
      ]),
    )
    const sheet = await openSheet()
    expect(sheet.textContent).toContain('ChatView.tsx')
    expect(sheet.textContent).not.toContain('memory.md')
    // Every entry now has a transcript diff, so git is never consulted at all.
    expect(git.calls).toEqual([])
  })

  it('shows an edited path relative to the session, not as an absolute one', async () => {
    mount(
      batchOf([
        call({
          id: 'e',
          toolName: 'Edit',
          toolInput: 'ChatView.tsx',
          toolInputJson: edit('/r/apps/web/ChatView.tsx'),
          toolUseId: 'u1',
        }),
        call({ id: 'e-res', toolUseId: 'u1', toolResult: 'ok' }),
      ]),
    )
    // `cwd` is /r in this suite, so the rail reads apps/web/… and the sheet's
    // dir/name split has something to split.
    const sheet = await openSheet()
    expect(sheet.textContent).toContain('apps/web')
    expect(sheet.textContent).not.toContain('/r/apps/web/ChatView.tsx')
  })

  it('offers no diff on a call that changed nothing', () => {
    mount(
      batchOf([
        call({
          id: 'r',
          toolName: 'Read',
          toolInput: 'a.ts',
          toolPaths: ['/r/a.ts'],
          toolUseId: 'u1',
        }),
        call({ id: 'r-res', toolUseId: 'u1', toolResult: 'ok' }),
      ]),
    )
    const line = host.querySelector('[data-testid="work-line"]')!
    act(() => {
      line.querySelector<HTMLButtonElement>('.work-line-row')!.click()
    })
    // The row unfolds in place instead — a read has nothing to diff.
    expect(line.querySelector('.tool-block > .work-line-row[title^="Open "]')).toBeNull()
  })
})

/**
 * LAZY COLLAPSED TOOL DIFFS. Opening a chat built every edit's unified diff
 * while the run was still folded — up to 24k LCS cells per replacement hunk —
 * on mount and again on every unrelated transcript update. The folded row only
 * needs cheap path metadata; the sheet builds the text on open and keeps it
 * across appends.
 */
describe('ToolBatchView — lazy collapsed tool diffs', () => {
  const editJson = (path: string, oldText: string, newText: string): string =>
    JSON.stringify({
      kind: 'file-edit',
      path,
      mode: 'replace',
      hunks: [{ path, oldText, newText }],
      added: 1,
      removed: 1,
    })

  it('builds zero diffs while collapsed, then shows the same recorded diff on open', async () => {
    mount(
      batchOf([
        call({
          id: 'e',
          toolName: 'Edit',
          toolInput: 'ChatView.tsx',
          toolInputJson: editJson('ChatView.tsx', 'const a = 1', 'const a = 2'),
          toolUseId: 'u1',
        }),
        call({ id: 'e-res', toolUseId: 'u1', toolResult: 'ok' }),
      ]),
    )
    // Folded: the row is on screen but no diff text was built.
    expect(host.querySelector('[data-testid="work-line"]')?.getAttribute('data-open')).toBe('false')
    expect(diffBuilds.count).toBe(0)

    // Expanding the run still builds nothing — the rows only need paths.
    const line = host.querySelector('[data-testid="work-line"]')!
    act(() => {
      line.querySelector<HTMLButtonElement>('.work-line-row')!.click()
    })
    expect(line.getAttribute('data-open')).toBe('true')
    expect(diffBuilds.count).toBe(0)

    // Opening the file builds once and shows the recorded change, not git.
    act(() => {
      line.querySelector<HTMLButtonElement>('.tool-block > .work-line-row[title^="Open "]')!.click()
    })
    await waitForDiffSheet('const a = 1', 'const a = 2')
    expect(diffBuilds.count).toBeGreaterThan(0)
    expect(git.calls).toEqual([])
  })

  it('reuses open diffs across an unrelated append instead of rebuilding them', async () => {
    const first = [
      call({
        id: 'e',
        toolName: 'Edit',
        toolInput: 'a.ts',
        toolInputJson: editJson('a.ts', 'one', 'ONE'),
        toolUseId: 'u1',
      }),
      call({ id: 'e-res', toolUseId: 'u1', toolResult: 'ok' }),
    ]
    mount(batchOf(first))
    const line = host.querySelector('[data-testid="work-line"]')!
    act(() => {
      line.querySelector<HTMLButtonElement>('.work-line-row')!.click()
    })
    act(() => {
      line.querySelector<HTMLButtonElement>('.tool-block > .work-line-row[title^="Open "]')!.click()
    })
    await waitForDiffSheet('one', 'ONE')
    const built = diffBuilds.count
    expect(built).toBeGreaterThan(0)

    // An unrelated read lands while the sheet is open: no new diff work, and
    // the recorded diff is still the one on screen.
    mount(
      batchOf([
        ...first,
        call({ id: 'r', toolName: 'Read', toolInput: 'b.ts', toolPaths: ['/r/b.ts'] }),
      ]),
    )
    const sheet = await waitForDiffSheet('one', 'ONE')
    expect(diffBuilds.count).toBe(built)
    expect(sheet.textContent).not.toContain('b.ts')
  })
})

it('defers folded batch edit reads with retained and snapshot rows during streaming', () => {
  const samples = []
  for (const retained of [false, true]) {
    const edit = call({
      id: 'edit',
      toolName: 'Edit',
      toolUseId: 'edit',
      toolInput: 'a.ts',
      toolInputJson: JSON.stringify({
        kind: 'file-edit',
        path: 'a.ts',
        mode: 'replace',
        hunks: [{ oldText: 'before', newText: 'after' }],
        added: 1,
        removed: 1,
      }),
    })
    const graph = new TranscriptGraph([edit])
    try {
      const row = retained ? graph.structuralRow('edit')! : batchOf([edit])
      if (row.kind !== 'tools') throw new Error('expected tools')
      editReads.count = 0
      diffBuilds.count = 0
      mount(row, false, undefined, retained ? graph.run('edit') : undefined)
      const mountReads = editReads.count
      const frames = []
      for (let token = 0; token < 5; token++) {
        const before = editReads.count
        const result = call({ id: 'result', toolUseId: 'edit', toolResult: `ok ${token}` })
        if (retained)
          act(() =>
            graph.apply({ changed: [result], insertions: token === 0 ? [{ id: 'result' }] : [] }),
          )
        else mount(batchOf([edit, result]))
        frames.push(editReads.count - before)
      }
      expect(host.querySelector('.work-line-list')).toBeNull()
      expect(diffBuilds.count).toBe(0)
      expect(editReads.count).toBe(0)
      samples.push({ retained, mountReads, frames, diffs: diffBuilds.count })
      act(() => host.querySelector<HTMLButtonElement>('.work-line-row')!.click())
      expect(host.querySelector('.work-line-list')?.textContent).toContain('a.ts')
      act(() => host.querySelector<HTMLButtonElement>('.work-line-row')!.click())
    } finally {
      graph.dispose()
    }
  }
  console.log('[folded batch edit-body work]', JSON.stringify(samples))
})

it('opens mixed activity without extra feed rows and reveals note bodies for search', () => {
  const note: TranscriptItem = {
    id: 'note',
    role: 'user',
    ts: '2026-10-28T17:15:00Z',
    text: '[podium message msg_n · from system:steward · to issue:POD-2287]\nMerge lock released\nneedle in the body\n[end podium message msg_n]',
  }
  const row = batchOf([
    call({ id: 'cmd', toolName: 'Bash', toolInput: 'git status', toolResult: 'clean' }),
    note,
  ])
  row.blocks.push({
    item: call({ id: 'sent', toolName: 'Bash' }),
    mail: { op: 'note', to: 'POD-2242', preview: 'Sent subject\nSent body' },
  })
  row.blockIndices.push(2)
  row.summary = undefined
  mount(row)
  expect(host.querySelector('.work-line-phrase')?.textContent).toContain('read a note')
  expect(host.textContent).not.toContain('needle')
  act(() => host.querySelector<HTMLButtonElement>('[data-transcript-run-toggle]')!.click())
  expect(host.querySelectorAll('[data-block]')).toHaveLength(1)
  expect(host.querySelector('.work-line-list')?.textContent).toContain(
    'steward  Merge lock released',
  )
  expect(host.querySelector('.work-line-list')?.textContent).toContain('To POD-2242  Sent subject')
  expect(host.querySelector('.tool-row')).toBeNull()
  expect(host.querySelectorAll('.quiet-time')).toHaveLength(1)
  expect(host.querySelector('.work-line-list')?.textContent).not.toContain('needle')
  mount(row, false, undefined, undefined, true)
  expect(host.querySelector('.mail-item-body')?.textContent).toContain('needle in the body')
  expect(host.querySelector('.work-line-list')?.textContent).toContain('Sent body')
  expect(host.querySelector('.tool-result-full')?.textContent).toBe('clean')
  expect(host.querySelectorAll('[data-block]')).toHaveLength(1)
})

it('lets windowing release automatically opened search rows and retains deliberate note disclosure', () => {
  const row = batchOf([
    call({ id: 'cmd', toolResult: 'ok' }),
    {
      id: 'note',
      role: 'user',
      text: '[podium message msg_w · from system:steward · to issue:POD-2287]\nStatus\nneedle\n[end podium message msg_w]',
    },
  ])
  mount(row, false, undefined, undefined, true)
  expect(host.textContent).toContain('needle')
  expect(host.querySelector('[data-transcript-retain]')).toBeNull()
  expect(host.querySelector('[aria-expanded="true"]:not([data-transcript-run-toggle])')).toBeNull()
  expect(host.querySelector('[data-open="true"]:not([data-transcript-run-view])')).toBeNull()
  act(() => host.querySelector<HTMLButtonElement>('.mail-item-head')!.click())
  expect(host.querySelector('.mail-item[data-transcript-retain]')).not.toBeNull()
})

it('reveals a search hit in an edit receipt as well as the recorded diff', () => {
  const row = batchOf([
    call({
      id: 'edit',
      toolName: 'Edit',
      toolResult: 'needle only in the receipt',
      toolInputJson: JSON.stringify({
        kind: 'file-edit',
        path: 'a.ts',
        mode: 'replace',
        hunks: [{ oldText: 'before', newText: 'after' }],
        added: 1,
        removed: 1,
      }),
    }),
  ])
  mount(row, false, undefined, undefined, true)
  expect(host.querySelector('[data-testid="tool-edit-diff"]')).not.toBeNull()
  expect(host.querySelector('.tool-result-full')?.textContent).toBe('needle only in the receipt')
})

it('retains an open execution and keyboard focus when its native batch gains another command', () => {
  const native = (id: string): TranscriptItem =>
    call({
      id,
      toolUseId: id,
      toolName: 'Bash',
      toolBatch: { id: 'message', kind: 'message' },
      toolExecution: {
        kind: 'commands',
        inputs: [
          {
            kind: 'command',
            toolName: 'Bash',
            text: id === 'a' ? 'pwd' : 'git status --short',
            capture: 'complete',
          },
        ],
        status: 'completed',
        output: { capture: 'complete' },
      },
      toolResult: '',
    })
  mount(batchOf([native('a')]))
  const first = host.querySelector<HTMLElement>('.command-execution')!
  const heading = first.querySelector<HTMLButtonElement>('.execution-heading')!
  act(() => heading.click())
  heading.focus()
  expect(first.dataset.open).toBe('true')
  mount(batchOf([native('a'), native('b')]))
  expect(host.querySelector('.command-execution')).toBe(first)
  expect(first.dataset.open).toBe('true')
  expect(document.activeElement).toBe(heading)
  expect(host.querySelectorAll('.execution-batch')).toHaveLength(1)
})

it("shows the agent's recorded thinking as one line 'Thought' inside the work (POD-9052)", () => {
  const items: TranscriptItem[] = [
    {
      id: 't',
      role: 'thinking',
      text: 'THE-HIDDEN-REASONING',
      thinking: { visibility: 'summary' },
    },
    call({ id: 'a', toolUseId: 'a' }),
  ]
  const graph = new TranscriptGraph(items)
  const row = graph.structuralRow('t')!
  if (row.kind !== 'tools') throw new Error('expected the thought inside the tools row')
  mount(row, false, undefined, graph.run('t'))
  expect(host.textContent).not.toContain('THE-HIDDEN-REASONING')
  act(() => host.querySelector<HTMLButtonElement>('.work-line-row')!.click())
  const line = host.querySelector('[data-testid="thought-line"]')
  expect(line?.textContent).toBe('Thought')
  expect(host.textContent).not.toContain('THE-HIDDEN-REASONING')
  // Never drawn as an assistant message.
  expect(host.querySelector('[data-role="assistant"]')).toBeNull()
  graph.dispose()
})
