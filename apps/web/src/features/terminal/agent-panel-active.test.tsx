// @vitest-environment happy-dom

import { liveFixture } from '@podium/client-graph/live-fixture'
import { requireLoaded } from '@podium/client-graph/mission-view'
import { asMachineId, asSessionId, type SessionMeta, type SessionMetaInput } from '@podium/model'
import { act, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeIssue } from '@/lib/test-issue'
import { fixtureSnapshot as readFixture } from '@/test-support/fixture-snapshot'
import { poolFixtureStore } from '@/test-support/pool-issue-fixture'
import { createPanePoolFixture } from './test-support/pane-pool.test.fixture'

// ---------------------------------------------------------------------------
// Capture the latest MountedSession handed back by mountSession so we can assert
// against its setActive spy. The panel mounts the terminal only in native mode,
// so each native (re)mount produces a fresh mounted object; setActive is shared
// so cross-render calls accumulate on one spy.
// ---------------------------------------------------------------------------

const setActive = vi.fn()
const dispose = vi.fn()
const requestControl = vi.fn()
const terminalFocus = vi.fn()
const terminalResize = vi.fn()
const terminalRepaint = vi.fn()
/** The mount's own input, which claims control first; the bare connection's never does. */
const mountInput = vi.fn()
const connectionInput = vi.fn()
let dictate: ((text: string) => void) | undefined
let attachedGeometry: { cols: number; rows: number } | undefined
const desktopHooks = globalThis as {
  __PODIUM_FOCUS_SESSION_PROMPT__?: () => void
  __PODIUM_TOGGLE_SESSION_VIEW__?: () => void
}
// Loosely typed args (el, opts) so the captured opts.active is inspectable.
const mountSessionMock = vi.fn((_el: unknown, _opts: { active?: boolean }) => ({
  connection: {
    state: () => ({ role: 'controller', ...attachedGeometry }),
    sendInput: connectionInput,
    requestControl,
  },
  sendInput: mountInput,
  view: {
    setFileLinks: vi.fn(),
    setAppearance: vi.fn(),
    setRefLinks: vi.fn(),
    onScroll: () => () => {},
    atBottom: () => true,
    focus: terminalFocus,
    resize: terminalResize,
    forceRepaint: terminalRepaint,
    screenText: () => '',
    scrollToBottom: vi.fn(),
    requestPaste: vi.fn(),
  },
  setActive,
  setAppearance: vi.fn(),
  dispose,
}))

// The arrow key is a swipe gesture and dictation needs a microphone; the panel's part
// is only what they fire into.
vi.mock('@podium/terminal-client-react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@podium/terminal-client-react')>()),
  ArrowSwipeKey: ({ onFire }: { onFire: (key: 'ArrowUp') => void }) => (
    <button type="button" data-testid="arrow-key" onClick={() => onFire('ArrowUp')} />
  ),
  useVoiceInput: (onText: (text: string) => void) => {
    dictate = onText
    return { supported: false, listening: false, toggle: vi.fn() }
  },
}))
vi.mock('@podium/terminal-client/session-mount', () => ({
  mountSession: (el: unknown, opts: { active?: boolean }) => mountSessionMock(el, opts),
}))

// The kill/archive guard reaches for a ConfirmProvider context that this focused
// render doesn't mount — stub the hook (it's only invoked on a click anyway).
vi.mock('@/lib/hooks/use-session-guard', () => ({
  useSessionGuard: () => ({ guardedDelete: vi.fn(), guardedEnd: vi.fn(), guardedArchive: vi.fn() }),
}))

// The presence seam [POD-1535]: the header's watcher strip reads the hub off
// the client-core StoreProvider, which this focused render doesn't mount. The
// stub still renders the strip, so "the panel calls the seam at all" stays
// assertable below.
vi.mock('@podium/client-core/react', async () =>
  (await import('./test-support/presence-mock')).presenceSeamStub(paneFixture.owner as never),
)

// Voice touches browser speech APIs that are flaky under happy-dom — stub it.
// My startScreen is my synced settings record (POD-6673).
vi.mock('@/lib/my-preferences', () => ({ useMyStartScreen: () => storeStartScreen }))
vi.mock('@/lib/voice', () => ({
  useVoiceInput: () => ({ supported: false, listening: false, toggle: vi.fn() }),
}))

// The store: AgentPanel destructures these. panelMode drives effectiveMode
// (native vs chat) so a test can flip the mounted panel's mode without a prop.
let storeIssues: ReturnType<typeof makeIssue>[] = []
let selectedIssueId: string | null = null
let storeSessions: SessionMeta[] = []
let storePanelMode: Record<string, 'chat' | 'native'> = {}
let storeStartScreen: 'chat' | 'native' = 'native'

// The conversation's follow (POD-9057): one per shared transcript owner, closed when it goes.
const unsubscribeTranscript = vi.fn()
const subscribeTranscript = vi.fn((_s: string, _fromRev: () => number, _cb: unknown) => ({
  refollow: vi.fn(),
  close: unsubscribeTranscript,
}))
const fakeHub = { followTranscript: subscribeTranscript }

const fakeTrpc = {
  settings: {
    // Resolve immediately so startScreen settles to a known value (native) and
    // doesn't asynchronously flip effectiveMode mid-test.
    get: { query: vi.fn(async () => ({ roles: { coding: { startScreen: storeStartScreen } } })) },
  },
  sessions: {
    // A resolving history read (POD-4719, 8006facb): re-activation now
    // supersedes a still-pending first read via the controller's read serial,
    // so two concurrent reads race. The controller only attaches its live
    // subscription on a read that WINS — a failing read that loses attaches
    // nothing, and two failing reads leave chat unsubscribed. An empty but
    // successful page keeps the warm-toggle's 2-subscribe/1-unsubscribe
    // lifecycle intact.
    transcriptRead: { query: vi.fn(async () => ({ items: [], hasMore: false })) },
  },
}

// Stable fn identities across renders (real Zustand selectors are memoized) so
// the mount effect's deps (which include setSessionDraft/openFile) don't churn
// and spuriously dispose+remount the terminal on every re-render.
const stableStoreFns = {
  // The chat's durable sends (POD-4762). These suites never send, so the outbox
  // holds nothing for the conversation to follow.
  chatSendsFor: () => [],
  sendChat: vi.fn(async () => ({ state: 'sent' as const })),
  discardChat: vi.fn(async () => {}),
  setSessionDraft: vi.fn(),
  hibernateSession: vi.fn(async () => {}),
  openFile: vi.fn(),
  setPanelMode: vi.fn(),
  uiState: { get: () => null, set: () => {}, subscribe: () => () => {} },
  // Used by child components (SnoozeControl/Exited/Hibernated) on click only.
  resurrectSession: vi.fn(async () => {}),
  killSession: vi.fn(async () => {}),
}

vi.mock('@/app/store', () => {
  const useStore = () =>
    poolFixtureStore({
      hub: fakeHub,
      sessions: storeSessions,
      machines: [],
      pendingSpawnIds: new Set<string>(),
      pendingSpawnPrompts: new Map<string, string>(),
      repos: [],
      trpc: fakeTrpc,
      httpOrigin: 'http://fixture.invalid',
      drafts: {},
      panelMode: storePanelMode,
      issues: storeIssues,
      selectedIssueId,
      ...stableStoreFns,
    })
  // The selector-store hook reads slices off the same store shape.
  return {
    useStore,
    useSession: (id: string | undefined) =>
      storeSessions.find((session) => session.sessionId === id),
    useSessionDraft: () => '',
    useSessionExitKind: () => undefined,
    readFixture: (sel: (s: unknown) => unknown) => sel(useStore() as never),
  }
})

const paneFixture = createPanePoolFixture(() => readFixture((state) => state) as never)
vi.mock('@/app/store-worklist-pool', () => paneFixture.hooks)
const readPanePool = paneFixture.hooks.useWorklistPool

function renderPanel(...args: Parameters<Root['render']>) {
  paneFixture.sync()
  // The general lifecycle cases start with a held topic. The first-open cases
  // render the root directly so no earlier known reading can be carried stale.
  const pool = readPanePool()
  if (!pool) throw new Error('Missing pane fixture pool')
  liveFixture(pool).sessionTerminalState('s1', {
    controller: null,
    geometry: { cols: 80, rows: 24 },
  })
  root.render(...args)
}

const { AgentPanel } = await import('./AgentPanel')

function meta(over: Partial<SessionMetaInput>): SessionMeta {
  return {
    sessionId: asSessionId('s1'),
    agentKind: 'claude-code',
    title: 't',
    cwd: '/w',
    status: 'live',
    createdAt: '2026-06-03T00:00:00.000Z',
    lastActiveAt: '2026-06-03T00:00:00.000Z',
    origin: { kind: 'spawn' },
    archived: false,
    readAt: null,
    unread: false,
    transcriptAvailable: true,
    resumable: true,
    ...over,
  } as unknown as SessionMeta
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  storeSessions = [meta({})]
  storeIssues = []
  selectedIssueId = null
  storePanelMode = { s1: 'native' }
  storeStartScreen = 'native'
  setActive.mockClear()
  dispose.mockClear()
  terminalFocus.mockClear()
  terminalResize.mockClear()
  terminalRepaint.mockClear()
  attachedGeometry = undefined
  mountSessionMock.mockClear()
  subscribeTranscript.mockClear()
  unsubscribeTranscript.mockClear()
  delete desktopHooks.__PODIUM_FOCUS_SESSION_PROMPT__
  delete desktopHooks.__PODIUM_TOGGLE_SESSION_VIEW__
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  paneFixture.sync()
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  paneFixture.dispose()
  vi.clearAllMocks()
  vi.useRealTimers()
})

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('AgentPanel active wiring', () => {
  // POD-9258: the bare connection drops a spectator's input; the mount claims control first.
  it('sends its keys and dictation through the mount, like typing', async () => {
    await act(async () => renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />))
    await flush()
    const click = (selector: string) =>
      act(() => container.querySelector<HTMLButtonElement>(selector)?.click())
    click('button[title^="Submit"]')
    click('button[title^="Newline"]')
    click('[data-testid="arrow-key"]')
    act(() => dictate?.('hello'))
    expect(connectionInput).not.toHaveBeenCalled()
    expect(mountInput.mock.calls).toEqual([['\r'], ['\x1b\r'], ['\x1b[A'], ['hello ']])
  })

  it('waits for the first live size after render before constructing the terminal', async () => {
    vi.useFakeTimers()
    const pool = paneFixture.hooks.useWorklistPool()!
    liveFixture(pool).sessionTerminalState('s1', undefined)
    const geometry = { cols: 132, rows: 43 }
    expect(pool.row('session', 's1')).not.toHaveProperty('geometry')

    await act(async () => root.render(<AgentPanel sessionId={asSessionId('s1')} active />))
    await flush()
    await act(async () => vi.advanceTimersByTimeAsync(100))
    expect(mountSessionMock).not.toHaveBeenCalled()

    await act(async () => {
      liveFixture(pool).sessionTerminalState('s1', { controller: null, geometry })
    })
    await flush()

    expect(mountSessionMock).toHaveBeenCalledTimes(1)
    expect(mountSessionMock.mock.calls[0]?.[1]).toMatchObject({ initialGeometry: geometry })
    await act(async () => vi.advanceTimersByTimeAsync(500))
    expect(mountSessionMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    false,
    true,
  ])('bounds the size wait and accepts a late size before attach=%s', async (attached) => {
    vi.useFakeTimers()
    const pool = paneFixture.hooks.useWorklistPool()!
    liveFixture(pool).sessionTerminalState('s1', undefined)
    await act(async () => root.render(<AgentPanel sessionId={asSessionId('s1')} active />))
    await flush()
    await act(async () => vi.advanceTimersByTimeAsync(499))
    expect(mountSessionMock).not.toHaveBeenCalled()
    await act(async () => vi.advanceTimersByTimeAsync(1))
    await flush()
    expect(mountSessionMock).toHaveBeenCalledTimes(1)
    expect(mountSessionMock.mock.calls[0]?.[1]).not.toHaveProperty('initialGeometry')

    // An attach is authoritative even if the topic reading arrives after it.
    if (attached) attachedGeometry = { cols: 140, rows: 45 }
    await act(async () => {
      liveFixture(pool).sessionTerminalState('s1', {
        controller: null,
        geometry: { cols: 132, rows: 43 },
      })
    })
    await flush()
    expect(mountSessionMock).toHaveBeenCalledTimes(1)
    expect(terminalResize.mock.calls).toEqual(attached ? [] : [[132, 43]])
    expect(terminalRepaint).toHaveBeenCalledTimes(attached ? 0 : 1)
  })

  it('shows new-file evidence in the native offer dock when the live last input arrives', async () => {
    storeIssues = [
      makeIssue({
        id: 'iss-evidence',
        repoPath: '/w',
        worktreePath: '/w',
        panel: {
          todos: [],
          deferred: [],
          artifacts: [{ path: 'first-frame.png', addedAt: '2026-06-03T00:02:00.000Z' }],
        },
      }),
    ]
    storeSessions = [
      meta({
        issueId: storeIssues[0]!.id,
        offer: { message: 'Terminal ready', actions: [], createdAt: '2026-06-03T00:03:00.000Z' },
      }),
    ]
    paneFixture.sync()
    const pool = paneFixture.hooks.useWorklistPool()!
    paneFixture.replica.applySnapshot('issuePanelArtifacts', [
      {
        id: 'first-frame-artifact',
        issueId: 'iss-evidence',
        position: 0,
        path: 'first-frame.png',
        addedAt: '2026-06-03T00:02:00.000Z',
      } as never,
    ])
    await act(async () => root.render(<AgentPanel sessionId={asSessionId('s1')} active />))
    await flush()
    expect(
      requireLoaded(pool.issueObject('iss-evidence').panelArtifacts).map(
        (artifact) => artifact.path,
      ),
    ).toEqual(['first-frame.png'])
    expect(pool.row('session', 's1')).not.toHaveProperty('lastInputAt')
    const dock = container.querySelector('[data-testid="native-offer-dock"]')
    expect(dock).not.toBeNull()
    expect(dock?.querySelector('[data-testid="offer-artifact-thumb"]')).toBeNull()

    await act(async () =>
      liveFixture(pool).sessionActivity('s1', {
        busy: false,
        active: true,
        lastInputAt: '2026-06-03T00:01:00.000Z',
        lastOutputAt: null,
        activityAt: null,
      }),
    )

    expect(dock?.querySelector('[data-testid="offer-artifact-thumb"]')?.textContent).toContain(
      'first-frame.png',
    )
  })

  it('renders issue git chrome from a normalized-only replica', async () => {
    storeIssues = [
      makeIssue({
        id: 'iss-normalized',
        title: 'Normalized terminal owner',
        branch: 'issue/1',
        worktreePath: '/w',
        repoPath: '/w',

        gitState: {
          branch: 'issue/1',
          ahead: 3,
          dirtyFiles: 2,
          shared: false,
          merged: false,
          updatedAt: '2026-09-30T12:00:00Z',
        },
      }),
    ]
    selectedIssueId = 'iss-normalized'
    storeSessions = [meta({ issueId: storeIssues[0]!.id })]
    const world = poolFixtureStore({ issues: storeIssues, sessions: storeSessions })
    await act(async () => renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />))
    await flush()
    // POD-2076: the header's quiet line names the branch; ahead/dirty counts
    // live in the Git panel it opens.
    const branch = container.querySelector('[data-testid="pane-branch"]')
    expect(branch?.textContent).toContain('issue/1')
  })

  it('focuses the native CLI prompt and toggles the focused panel to Chat', async () => {
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active focused />)
    })
    await flush()
    terminalFocus.mockClear()
    stableStoreFns.setPanelMode.mockClear()

    act(() => desktopHooks.__PODIUM_FOCUS_SESSION_PROMPT__?.())
    expect(terminalFocus).toHaveBeenCalledOnce()

    act(() => desktopHooks.__PODIUM_TOGGLE_SESSION_VIEW__?.())
    expect(stableStoreFns.setPanelMode).toHaveBeenCalledWith(asSessionId('s1'), 'chat')
  })

  it('focuses the transcript chat prompt', async () => {
    storePanelMode = { s1: 'chat' }
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active focused />)
    })
    await flush()
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea:not(:disabled)')
    expect(textarea).toBeTruthy()
    textarea?.blur()

    act(() => desktopHooks.__PODIUM_FOCUS_SESSION_PROMPT__?.())

    expect(document.activeElement).toBe(textarea)
  })

  it('leaves desktop session commands to the focused split pane', async () => {
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active focused={false} />)
    })
    await flush()
    terminalFocus.mockClear()
    stableStoreFns.setPanelMode.mockClear()

    act(() => {
      desktopHooks.__PODIUM_FOCUS_SESSION_PROMPT__?.()
      desktopHooks.__PODIUM_TOGGLE_SESSION_VIEW__?.()
    })

    expect(terminalFocus).not.toHaveBeenCalled()
    expect(stableStoreFns.setPanelMode).not.toHaveBeenCalled()
  })

  it('makes a rejected hibernated resume retryable', async () => {
    storeSessions = [meta({ status: 'hibernated' })]
    stableStoreFns.resurrectSession.mockRejectedValueOnce(new Error('wake rejected'))
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    const button = [...container.querySelectorAll('button')].find(
      (candidate) => candidate.textContent === 'Resume',
    )
    expect(button).toBeTruthy()

    await act(async () => {
      button?.click()
      await Promise.resolve()
    })

    expect(stableStoreFns.resurrectSession).toHaveBeenCalledWith('s1')
    expect(button?.textContent).toBe('Resume')
    expect(button?.disabled).toBe(false)
  })

  it('keeps Take control reachable (via the header overflow menu) and requests terminal control', async () => {
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    // Take control lives in the header's ⋯ overflow menu [POD-121] — open it first.
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="header-menu"]')
    expect(trigger).toBeTruthy()
    await act(async () => trigger?.click())
    await flush()
    // The menu renders in a portal, so query the document, not the container.
    const item = document.querySelector<HTMLElement>('[data-testid="take-control"]')
    expect(item?.getAttribute('aria-label')).toBe('Take control of the terminal')
    await act(async () => item?.click())
    expect(requestControl).toHaveBeenCalledTimes(1)
  })

  it('opens the overflow menu with the resume-command section (GroupLabel regression)', async () => {
    // The resume section renders a Base UI GroupLabel, which THROWS when not
    // wrapped in a Group — the popup render then crashes on open and the menu
    // silently never appears. This pins the with-resume-ref branch open.
    storeSessions = [meta({ resume: { kind: 'claude-session', value: 'abc-123' } })]
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="header-menu"]')
    await act(async () => trigger?.click())
    await flush()
    expect(document.querySelector('[data-testid="take-control"]')).toBeTruthy()
    const menuText = document.querySelector('[role="menu"]')?.textContent ?? ''
    expect(menuText).toContain('Copy resume command')
    expect(menuText).toContain('claude --resume abc-123')
  })

  it('passes initial active to mountSession for a live native panel', async () => {
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    expect(mountSessionMock).toHaveBeenCalled()
    const opts = mountSessionMock.mock.calls[0]?.[1] as { active?: boolean } | undefined
    expect(opts?.active).toBe(true)
  })

  it('passes active:false to mountSession when the panel mounts inactive', async () => {
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active={false} />)
    })
    await flush()
    const opts = mountSessionMock.mock.calls[0]?.[1] as { active?: boolean } | undefined
    expect(opts?.active).toBe(false)
  })

  it('calls setActive(false) when the panel is backgrounded (active -> false)', async () => {
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    setActive.mockClear()
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active={false} />)
    })
    await flush()
    expect(setActive).toHaveBeenCalledWith(false)
    // …and never (re)asserted true while inactive.
    expect(setActive).not.toHaveBeenCalledWith(true)
  })

  it('calls setActive(true) again when an inactive panel becomes active', async () => {
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active={false} />)
    })
    await flush()
    setActive.mockClear()
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    expect(setActive).toHaveBeenCalledWith(true)
  })

  it('does not load or mount the terminal for an initial chat surface', async () => {
    storePanelMode = { s1: 'chat' }
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    expect(mountSessionMock).not.toHaveBeenCalled()
  })

  it('does not mount from the provisional native fallback before a chat default resolves', async () => {
    storePanelMode = {}
    storeStartScreen = 'chat'
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    expect(mountSessionMock).not.toHaveBeenCalled()
    expect(stableStoreFns.setPanelMode).not.toHaveBeenCalled()
    expect(
      container.querySelector('[data-testid="mode-chat"]')?.getAttribute('aria-selected'),
    ).toBe('true')
  })

  it('follows a changed Agents default reactively until the session has its own choice', async () => {
    storePanelMode = {}
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    storeStartScreen = 'chat'
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    expect(
      container.querySelector('[data-testid="mode-chat"]')?.getAttribute('aria-selected'),
    ).toBe('true')
    expect(stableStoreFns.setPanelMode).not.toHaveBeenCalled()
    storePanelMode = { s1: 'native' }
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    expect(
      container.querySelector('[data-testid="mode-native"]')?.getAttribute('aria-selected'),
    ).toBe('true')
  })

  it('loads on the first chat-to-native switch, then keeps that terminal warm', async () => {
    storePanelMode = { s1: 'chat' }
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    expect(mountSessionMock).not.toHaveBeenCalled()

    storePanelMode = { s1: 'native' }
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    expect(mountSessionMock).toHaveBeenCalledTimes(1)

    storePanelMode = { s1: 'chat' }
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    expect(setActive).toHaveBeenCalledWith(false)
    expect(mountSessionMock).toHaveBeenCalledTimes(1)
    expect(dispose).not.toHaveBeenCalled()
  })

  it('warm-toggle: reuses ONE terminal across a native->chat->native cycle (no dispose, only setActive flips)', async () => {
    // Task 6: the terminal stays MOUNTED across the whole cycle — mountSession is
    // called exactly once and dispose never — while Task 3's eligibility wiring
    // flips setActive(false) on hide and setActive(true) on re-show so the hidden
    // terminal stops/starts driving the PTY size.
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    expect(mountSessionMock).toHaveBeenCalledTimes(1)
    expect(subscribeTranscript).toHaveBeenCalledTimes(1)

    // native -> chat: the terminal stays mounted (hidden), just inactive.
    setActive.mockClear()
    storePanelMode = { s1: 'chat' }
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    expect(setActive).toHaveBeenCalledWith(false)

    // chat -> native: same instance, re-activated.
    setActive.mockClear()
    storePanelMode = { s1: 'native' }
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    expect(setActive).toHaveBeenCalledWith(true)

    // The whole cycle reuses one terminal and one shared conversation stream.
    // Chat and the terminal path index borrow that same live transcript owner.
    expect(mountSessionMock).toHaveBeenCalledTimes(1)
    expect(dispose).not.toHaveBeenCalled()
    expect(subscribeTranscript).toHaveBeenCalledTimes(1)
    expect(unsubscribeTranscript).not.toHaveBeenCalled()
    expect(subscribeTranscript.mock.calls.length - unsubscribeTranscript.mock.calls.length).toBe(1)
  })

  it.each([
    'native',
    'chat',
  ] as const)('reattaches a warm %s terminal when the session changes machines without an observed transit', async (mode) => {
    storeSessions = [meta({ machineId: asMachineId('source'), attachKinds: ['engine'] })]
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    expect(mountSessionMock).toHaveBeenCalledTimes(1)

    // Chat leaves this terminal warm too. Sync can deliver the final live row
    // without React ever rendering the intermediate handover/parked state.
    storePanelMode = { s1: mode }
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    storeSessions = [meta({ machineId: asMachineId('target') })]
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()

    expect(dispose).toHaveBeenCalledTimes(1)
    expect(mountSessionMock).toHaveBeenCalledTimes(2)
    expect(mountSessionMock.mock.calls[1]?.[1]).toMatchObject({ active: mode === 'native' })
    // Other live record updates must keep the new attachment and its buffer.
    storeSessions = [meta({ machineId: asMachineId('target'), title: 'Destination title' })]
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(mountSessionMock).toHaveBeenCalledTimes(2)
  })

  it.each([
    'native',
    'chat',
  ] as const)('waits for the destination runtime before reattaching a warm %s terminal', async (mode) => {
    storeSessions = [meta({ machineId: asMachineId('source') })]
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    expect(mountSessionMock).toHaveBeenCalledTimes(1)

    storePanelMode = { s1: mode }
    // Placement is saved before the destination PTY binds. An attach during
    // this window can be refused while the old resident session is replaced.
    storeSessions = [
      meta({ machineId: asMachineId('target'), status: 'starting', attachKinds: ['engine'] }),
    ]
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(mountSessionMock).toHaveBeenCalledTimes(1)

    storeSessions = [
      meta({ machineId: asMachineId('target'), status: 'live', attachKinds: ['engine'] }),
    ]
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    expect(mountSessionMock).toHaveBeenCalledTimes(2)
    expect(mountSessionMock.mock.calls[1]?.[1]).toMatchObject({ active: mode === 'native' })
  })

  it('balances terminal and transcript resources through a StrictMode probe cycle', async () => {
    await act(async () => {
      renderPanel(
        <StrictMode>
          <AgentPanel sessionId={asSessionId('s1')} active />
        </StrictMode>,
      )
    })
    await flush()
    // StrictMode probes mount cleanup once, then leaves exactly one live owner.
    expect(mountSessionMock.mock.calls.length - dispose.mock.calls.length).toBe(1)
    expect(subscribeTranscript.mock.calls.length - unsubscribeTranscript.mock.calls.length).toBe(1)

    // The principal's warm cache outlives a pane; disposing that owner releases
    // the final transcript lease as well as the panel's terminal resources.
    act(() => {
      root.unmount()
      paneFixture.dispose()
    })
    expect(dispose).toHaveBeenCalledTimes(mountSessionMock.mock.calls.length)
    expect(unsubscribeTranscript).toHaveBeenCalledTimes(subscribeTranscript.mock.calls.length)
    // Keep the shared afterEach cleanup valid after the explicit lifecycle assertion.
    root = createRoot(container)
  })

  // POD-1535. The Phase-6 exit gate's finding was not that presence was wrong
  // — it was that NOTHING CALLED IT. So this asserts the caller, in the header,
  // in the rendered panel: delete `<SessionWatchers/>` from AgentPanel and this
  // is what goes red.
  it('renders the presence strip in the session header', async () => {
    await act(async () => {
      renderPanel(<AgentPanel sessionId={asSessionId('s1')} active />)
    })
    await flush()
    const header = container.querySelector('[data-testid="agent-panel-header"]')
    const strip = header?.querySelector('[data-testid="session-watchers"]')
    expect(strip).not.toBeNull()
    // The stub has no hub, so the honest answer is "unknown" — and it must
    // never be rendered as a count of nobody.
    expect(strip?.getAttribute('data-presence-status')).toBe('unknown')
    expect(strip?.textContent).toBe('')
  })
})
