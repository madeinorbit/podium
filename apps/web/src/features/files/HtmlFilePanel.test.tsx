import '@/test-support/mock-core-store-handle'
// @vitest-environment happy-dom
import { HTML_MODE_MAP_KEY } from '@podium/client-core/ui-state'
import { tabIdFor } from '@podium/client-core/values'
import { asArtifactId, asIssueId, asMachineId, asSessionId } from '@podium/model'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const onSave = vi.fn(async () => {})
const onSetContent = vi.fn()
const onReadFile = vi.fn(async () => ({ ok: false, error: 'not found' }))
let documentContent = '<h1>Rendered</h1>'

vi.mock('./useFileDocument', () => ({
  useFileDocument: () => ({
    status: 'ready',
    message: '',
    content: documentContent,
    contentRef: { current: documentContent },
    editable: true,
    dirty: false,
    saving: false,
    baseHash: 'base',
    reloadNonce: 0,
    setContent: onSetContent,
    save: onSave,
    reload: vi.fn(),
  }),
}))

/** A real (in-memory) ui-state, not an inert stub: the panel's mode is a
 *  SUBSCRIBED replicated key now, so a `set` that never notifies would model a
 *  store this component cannot have (POD-540). */
const ui = vi.hoisted(() => {
  const data = new Map<string, string>()
  const listeners = new Set<(keys: ReadonlySet<string>) => void>()
  return {
    data,
    uiState: {
      get: (k: string): string | null => data.get(k) ?? null,
      set: (k: string, v: string | null): void => {
        if (v === null) data.delete(k)
        else data.set(k, v)
        for (const cb of [...listeners]) cb(new Set([k]))
      },
      subscribe: (cb: (keys: ReadonlySet<string>) => void): (() => void) => {
        listeners.add(cb)
        return () => void listeners.delete(cb)
      },
    },
  }
})

vi.mock('@/app/store', () => {
  const uiState = ui.uiState
  const useStore = () => ({
    httpOrigin: 'http://podium.test',
    readFileScoped: onReadFile,
    uiState,
  })
  // The selector-store hook reads slices off the same store shape.
  return {
    useStore,
    readFixture: (sel: (s: unknown) => unknown) => sel(useStore() as never),
  }
})

vi.mock('@/lib/hooks/use-is-mobile', () => ({
  useIsMobile: () => false,
}))

vi.mock('./SourceEditor', () => ({
  SourceEditor: ({ initialContent }: { initialContent: string }) => (
    <textarea aria-label="HTML source" value={initialContent} readOnly />
  ),
}))

const { HtmlFilePanel } = await import('./HtmlFilePanel')

describe('HtmlFilePanel', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    localStorage.clear()
    ui.data.clear()
    vi.clearAllMocks()
    documentContent = '<h1>Rendered</h1>'
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it('shows rendered preview by default, switches to source, and closes', () => {
    const onClose = vi.fn()
    act(() => {
      root.render(
        <HtmlFilePanel
          scope={{ kind: 'session', sessionId: asSessionId('s1') }}
          path="/repo/site/index.html"
          onClose={onClose}
        />,
      )
    })

    const iframe = container.querySelector('iframe[title="Rendered HTML preview"]')
    expect(iframe).toBeTruthy()
    expect(iframe?.getAttribute('srcdoc')).toContain('<h1>Rendered</h1>')

    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Source"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(container.querySelector('iframe[title="Rendered HTML preview"]')).toBeNull()
    expect(container.querySelector('textarea[aria-label="HTML source"]')).toBeTruthy()

    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Close"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('adopts a stored mode that arrives after the panel has mounted', () => {
    // The mode map is per-user replicated, so on a cold load it is EMPTY at
    // mount and lands a moment later. A seeded `useState` would show preview
    // forever; a subscriber switches when the row shows up (POD-540).
    act(() => {
      root.render(
        <HtmlFilePanel
          scope={{ kind: 'session', sessionId: asSessionId('s1') }}
          path="/repo/site/index.html"
          onClose={vi.fn()}
        />,
      )
    })
    expect(container.querySelector('iframe[title="Rendered HTML preview"]')).toBeTruthy()

    act(() => {
      const tabId = tabIdFor(
        { kind: 'session', sessionId: asSessionId('s1') },
        '/repo/site/index.html',
      )
      ui.uiState.set(HTML_MODE_MAP_KEY, JSON.stringify({ [tabId]: 'source' }))
    })

    expect(container.querySelector('iframe[title="Rendered HTML preview"]')).toBeNull()
    expect(container.querySelector('textarea[aria-label="HTML source"]')).toBeTruthy()
  })

  it('rewrites worktree-scoped relative assets through the root-scoped asset route', () => {
    documentContent = '<img src="./hero.png" alt="Hero">'
    act(() => {
      root.render(
        <HtmlFilePanel
          scope={{ kind: 'worktree', root: '/repo', machineId: asMachineId('m1') }}
          path="/repo/.superpowers/run/ready.html"
          onClose={vi.fn()}
        />,
      )
    })

    const iframe = container.querySelector('iframe[title="Rendered HTML preview"]')
    const srcdoc = iframe?.getAttribute('srcdoc') ?? ''
    const preview = new DOMParser().parseFromString(srcdoc, 'text/html')
    expect(preview.querySelector('img')?.getAttribute('src')).toBe(
      'http://podium.test/files/asset?root=%2Frepo&path=%2Frepo%2F.superpowers%2Frun%2Fhero.png&machineId=m1',
    )
    expect(srcdoc).not.toContain('src="./hero.png"')
  })

  describe('an artifact', () => {
    const artifact = {
      kind: 'artifact',
      issueId: asIssueId('i1'),
      artifactId: asArtifactId('a1'),
    } as const
    const answer = (status: number, body: unknown) =>
      vi.fn(async (_url: string) => new Response(JSON.stringify(body), { status }))
    const show = async () => {
      await act(async () => {
        root.render(<HtmlFilePanel scope={artifact} path="site/proto.html" onClose={vi.fn()} />)
      })
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    }
    const frame = () =>
      container.querySelector<HTMLIFrameElement>('iframe[title="Rendered HTML preview"]')

    afterEach(() => vi.unstubAllGlobals())

    it('runs at the address the server gives it, in an opaque origin', async () => {
      const fetcher = answer(200, { path: '/files/view/ws/token/site/proto.html' })
      vi.stubGlobal('fetch', fetcher)
      await show()
      expect(fetcher.mock.calls[0]?.[0]).toBe(
        'http://podium.test/files/artifact/i1/a1/site/proto.html?view=link',
      )
      expect(frame()?.getAttribute('src')).toBe(
        'http://podium.test/files/view/ws/token/site/proto.html',
      )
      expect(frame()?.hasAttribute('srcdoc')).toBe(false)
      const sandbox = frame()?.getAttribute('sandbox')?.split(' ') ?? []
      expect(sandbox).toContain('allow-scripts')
      expect(sandbox).toContain('allow-popups')
      expect(sandbox).not.toContain('allow-same-origin')
      expect(sandbox.some((flag) => flag.startsWith('allow-top'))).toBe(false)
    })

    it('says when it cannot be opened, and tries again when asked', async () => {
      vi.stubGlobal('fetch', answer(503, {}))
      await show()
      expect(frame()).toBeNull()
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('(503)')
      vi.stubGlobal('fetch', answer(200, { path: '/files/view/ws/token/site/proto.html' }))
      await act(async () => {
        Array.from(container.querySelectorAll('button'))
          .find((button) => button.textContent === 'Try again')
          ?.click()
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(frame()).toBeTruthy()
    })
  })

  describe('a file on disk', () => {
    const render = (path = 'proto.html'): HTMLIFrameElement => {
      act(() => {
        root.render(
          <HtmlFilePanel
            scope={{ kind: 'worktree', root: '/repo' }}
            path={path}
            onClose={vi.fn()}
          />,
        )
      })
      const iframe = container.querySelector<HTMLIFrameElement>(
        'iframe[title="Rendered HTML preview"]',
      )
      if (!iframe) throw new Error('no preview iframe')
      return iframe
    }
    const runButton = () =>
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Run scripts',
      )

    it('keeps its scripts off until the reader runs them, for that file only', () => {
      documentContent = '<button onclick="go()">Go</button><script>window.go = () => {}</script>'
      const still = render()
      expect(still.getAttribute('sandbox')).toBe('')
      expect(still.getAttribute('srcdoc')).not.toContain('<script')
      expect(still.getAttribute('srcdoc')).not.toContain('onclick')

      act(() => runButton()?.click())
      const running = render()
      expect(running.getAttribute('sandbox')?.split(' ')).toContain('allow-scripts')
      expect(running.getAttribute('sandbox')).not.toContain('allow-same-origin')
      expect(running.getAttribute('srcdoc')).toContain('window.go')
      expect(running.getAttribute('srcdoc')).toContain("connect-src 'none'")
      expect(runButton()).toBeUndefined()

      expect(render('other.html').getAttribute('sandbox')).toBe('')
      expect(runButton()).toBeTruthy()
    })

    it('offers nothing for a page without scripts', () => {
      documentContent = '<h1>Report</h1>'
      render()
      expect(runButton()).toBeUndefined()
    })
  })
})
