// @vitest-environment happy-dom
/**
 * The mobile pane's two contracts that are not xterm's: WHEN it attaches, and
 * WHAT it says while there is nothing to look at.
 *
 * ---------------------------------------------------------------------------
 * THE CREATE PATH MUST NOT ATTACH TO A SESSION THE SERVER HAS NEVER HEARD OF
 * (POD-1613).
 *
 * The operator's report: creating a session lands you on it with a permanently
 * blank terminal, while leaving to the overview and coming back renders it fine.
 *
 * The mechanism, measured rather than assumed:
 *
 *   1. `spawnDraftAgent` paints an OPTIMISTIC session row immediately, so
 *      SessionScreen's absence guard passes and TerminalPane mounts at once.
 *   2. `SocketHub.attach` sends its `attach` frame EXACTLY ONCE, at connection
 *      construction (socket-hub.ts) — it is re-sent only when the socket itself
 *      reconnects. A session the server has not created yet drops that frame.
 *   3. Nothing retries. `mountSession`'s `readyTimeoutMs` backstop then fires
 *      `onReady` anyway, so "Attaching terminal…" disappears and the operator is
 *      left looking at an empty grid FOREVER.
 *   4. Navigating away disposes the mount (`hub.detach`), and coming back builds
 *      a fresh connection whose one attach now lands — hence "it's there".
 *
 * This is the same hazard the desktop AgentPanel documents on its own `enabled`
 * gate ("its one-shot attach would be dropped and never retried, so
 * `spawnConfirmed` holds the mount until the reconcile") and defends with
 * `panelGates().terminalMounted`. Mobile gated only on transport connectivity.
 *
 * These cases drive the REAL optimism ledger — `store.spawnDraftAgent` mints the
 * pending id and a replica snapshot retires it — because a fixture that hands
 * the pane an already-confirmed session cannot reproduce a race and would pass
 * against the defect.
 */
import { knownReading } from '@podium/client-core/live'
import { useCommands } from '@podium/client-core/react'
import type { IssueViewModel } from '@podium/client-core/replica'
import type { ClientRuntime } from '@podium/client-core/runtime-root'
import { here } from '@podium/client-graph/lookup'
import { asIssueId, asSessionId, asUserId, type SessionId, type SessionMeta } from '@podium/model'
import { encode, parseTopicKey, type TopicKey } from '@podium/protocol'
import type { MountSessionOptions } from '@podium/terminal-client/session-mount'
import { cleanup, waitFor } from '@testing-library/react'
import { autorun, runInAction } from 'mobx'
import { act, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { seedIssueFixtures } from '../client/issue-fixtures'
import { renderWithMobileStore, SilentSocket } from '../client/test-support'
import { type TerminalControlState, terminalControlCopy } from './terminal-control'

/**
 * The mount's callbacks, kept from the last `mountSession` call so a test can
 * play the server's side of the attach by hand: `onReady` is the confirmation,
 * `onState` is how the durable "has this PTY ever spoken" reaches the pane
 * [POD-385]. Nothing else here can produce them — the socket in this lane never
 * connects, by design (see test-support).
 */
type MountRole = 'controller' | 'spectator'
type MountCallbacks = {
  onReady?: () => void
  onState?: (state: {
    outputSeen: boolean
    role: MountRole
    cols: number
    rows: number
    outcome?: 'unsupported' | 'unauthorized' | 'unreachable' | null
  }) => void
  onMounted?: (mounted: unknown) => void
  crop?: MountSessionOptions['crop']
}
let lastMountOpts: MountCallbacks | null = null

/** The ref-link config the pane hands the terminal — see the POD-724 cases. */
type RefLinks = {
  beginPaint(): void
  endPaint(): void
  isKnownPrefix: (prefix: string) => boolean
  onActivate: (ref: string) => void
  resolveStatus: (ref: string) => string | null
}

// Module-level so a case can assert on the mount's OWN imperative surface: the
// explicit takeover the header requests, and the ref-link config the pane arms.
const takeControlMock = vi.fn()
const setRefLinksMock = vi.fn()
const refLinks = (): RefLinks => {
  const cfg = setRefLinksMock.mock.calls.at(-1)?.[0] as RefLinks | undefined
  if (!cfg) throw new Error('the pane never configured ref links')
  return cfg
}

// The terminal itself is not under test — only WHETHER it is mounted, and when.
// A call to `mountSession` IS the attach: it is what constructs the hub
// connection that emits the one-shot `attach` frame.
const mountSessionMock = vi.fn((_el: unknown, opts: unknown) => {
  lastMountOpts = opts as MountCallbacks
  const mounted = {
    connection: {
      state: () => ({ role: 'controller' }),
      sendInput: vi.fn(),
      requestControl: vi.fn(),
    },
    view: {
      setFileLinks: vi.fn(),
      setRefLinks: setRefLinksMock,
      onScroll: () => () => {},
      atBottom: () => true,
      focus: vi.fn(),
      screenText: () => '',
      scrollToBottom: vi.fn(),
      requestPaste: vi.fn(),
    },
    takeControl: takeControlMock,
    setActive: vi.fn(),
    setAppearance: vi.fn(),
    dispose: vi.fn(),
  }
  // `onMounted` is invoked by the REAL useTerminalSession (only mountSession is
  // faked here), so the pane's mount-time wiring runs through the shipped path.
  return mounted
})

vi.mock('@podium/terminal-client/session-mount', () => ({
  mountSession: (el: unknown, opts: unknown) => mountSessionMock(el, opts),
}))

// The mobile keyboard accessory reaches for real DOM measurement the pane's
// mount would own; nothing here tests it and it renders on every pane.
type TerminalClientReactModule = typeof import('@podium/terminal-client-react')
type ImportOriginal = <
  T extends TerminalClientReactModule = TerminalClientReactModule,
>() => Promise<T>

vi.mock('@podium/terminal-client-react', async (orig: ImportOriginal) => {
  const real = await orig()
  return { ...real, MobileTerminalKeyboard: () => null }
})

const { TerminalPane } = await import('./TerminalPane')

const TARGET = { path: '/repo/wt', repoPath: '/repo' }

async function deliverSize(runtime: ClientRuntime, sessionId: SessionId) {
  await act(async () => {
    runInAction(() => {
      runtime.live.applyTopic(
        'session.terminalState',
        sessionId,
        knownReading({ controller: null, geometry: { cols: 103, rows: 28 } }, Date.now()),
      )
    })
  })
}

/** General lifecycle cases receive the topic after the pane's first render. */
async function renderWithTerminalStore(...args: Parameters<typeof renderWithMobileStore>) {
  const view = await renderWithMobileStore(...args)
  for (const session of args[1]?.sessions ?? []) await deliverSize(view.runtime, session.sessionId)
  return view
}

/**
 * The create path in two moves, as the launch sheet performs it: spawn through
 * the store, THEN mount the pane on the returned id. Splitting them (rather than
 * spawning inside the pane's own mount) is what lets a test drive the id through
 * the REAL optimism ledger — a hand-built pending set would test the fixture.
 */
let control: {
  spawn: () => SessionId
  show: (id: SessionId) => void
} | null = null

function CreateThenAttach() {
  const store = useCommands().sessions
  const [sessionId, setSessionId] = useState<SessionId | null>(null)
  control = {
    spawn: () => store.spawnDraftAgent({ target: TARGET, agentKind: 'claude-code' }).sessionId,
    show: setSessionId,
  }
  return sessionId ? <TerminalPane sessionId={sessionId} active /> : null
}

function confirmedRow(sessionId: SessionId): SessionMeta {
  return {
    sessionId,
    cwd: TARGET.path,
    status: 'live',
    agentKind: 'claude-code',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  } as unknown as SessionMeta
}

/** A visible task row, as the replica holds one. */
function issueRow(
  overrides: Omit<Partial<IssueViewModel>, 'id'> & { id: string; seq: number },
): IssueViewModel {
  return {
    title: 'Some work',
    stage: 'in_progress',
    prefix: 'POD',
    displayRef: `POD-${overrides.seq}`,
    archived: false,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...overrides,
    id: asIssueId(overrides.id),
  } as unknown as IssueViewModel
}

beforeEach(() => {
  mountSessionMock.mockClear()
  takeControlMock.mockClear()
  setRefLinksMock.mockClear()
  lastMountOpts = null
})

// This lane registers no setup file, so testing-library's auto-cleanup is not
// installed: without this every render stacks up in the same document and a
// text query matches the PREVIOUS case's pane as well as this one's.
afterEach(cleanup)

describe('TerminalPane on the create path (POD-1613)', () => {
  it('holds the attach back while the spawn is unconfirmed, then attaches when it lands', async () => {
    const { replica, runtime } = await renderWithMobileStore(<CreateThenAttach />)
    const ctl = control
    if (!ctl) throw new Error('harness did not render')

    // Create, then land on the session — navigate the instant the spawn
    // returns, which is what the launch sheet does.
    let spawned: SessionId | undefined
    await act(async () => {
      spawned = ctl.spawn()
      ctl.show(spawned)
      await Promise.resolve()
    })
    if (!spawned) throw new Error('spawn produced no session id')

    // THE RACE, HELD OPEN: the optimistic row exists (the screen renders), the
    // server row does not. Attaching here is the defect — the frame is dropped
    // and never retried.
    expect(mountSessionMock).not.toHaveBeenCalled()

    // The server reconciles: truth for the same id lands in the replica, which
    // retires the spawn overlay and clears the id from pendingSpawnIds.
    await act(async () => {
      replica.applySnapshot('sessions', [confirmedRow(spawned as SessionId)])
      await Promise.resolve()
    })

    // Confirmation requests the live size; no attach is spent before its reply.
    expect(mountSessionMock).not.toHaveBeenCalled()
    await deliverSize(runtime, spawned)
    expect(mountSessionMock).toHaveBeenCalledTimes(1)
  })

  it('waits for a confirmed session’s first live size before attaching', async () => {
    const sessionId = asSessionId('sess-confirmed')
    const view = await renderWithMobileStore(<TerminalPane sessionId={sessionId} active />, {
      sessions: [confirmedRow(sessionId)],
    })
    expect(mountSessionMock).not.toHaveBeenCalled()
    await deliverSize(view.runtime, sessionId)
    expect(mountSessionMock).toHaveBeenCalledTimes(1)
    expect(mountSessionMock.mock.calls[0]?.[1]).toMatchObject({
      initialGeometry: { cols: 103, rows: 28 },
    })
    // A scrolling crop selects the phone's spectator policy in mountSession.
    expect(lastMountOpts?.crop).toBe('scroll')
  })
})

/**
 * A SESSION STARTED HERE GETS ITS LIVE READINGS WITHOUT A RECONNECT (POD-6854).
 *
 * The live readings travel through the REAL hub here; only the socket is fake,
 * and the test plays the server on it. Like the real one, this server refuses
 * a session topic for a session it has no row for, and a refused key is asked
 * again only after a reconnect. The placeholder a start paints must therefore
 * hold no live topic: the first subscribe goes out when the server's row lands,
 * which is also when the terminal mount is released.
 */
describe('TerminalPane live readings on the create path (POD-6854)', () => {
  it('asks for a started session’s readings once its row lands, and builds the terminal at the real size', async () => {
    const view = await renderWithMobileStore(<CreateThenAttach />)
    const ctl = control
    const socket = SilentSocket.newest('/client')
    if (!ctl || !socket || !view.pool) throw new Error('harness did not render')
    const socketsBefore = SilentSocket.count('/client')

    // The server: sessions it has a row for, and what it answered.
    const rows = new Set<string>()
    const refused: string[] = []
    socket.onSend = (data) => {
      const frame = JSON.parse(data) as { type?: string; key?: TopicKey }
      if (frame.type !== 'topicSubscribe' || frame.key === undefined) return
      const ref = parseTopicKey(frame.key)
      if (ref?.kind !== 'session.terminalState' && ref?.kind !== 'session.condition') return
      const key = frame.key
      queueMicrotask(() => {
        if (!rows.has(ref.id)) {
          refused.push(key)
          socket.recv(encode({ type: 'topicClosed', key, reason: 'refused' }))
          return
        }
        const payload =
          ref.kind === 'session.terminalState'
            ? { controller: null, geometry: { cols: 103, rows: 28 } }
            : ref.kind === 'session.activity'
              ? {
                  busy: true,
                  active: true,
                  lastInputAt: null,
                  lastOutputAt: null,
                  activityAt: null,
                }
              : { requestsGated: 0, contextUsagePercent: 42 }
        socket.recv(
          encode({ type: 'topicSnapshot', key, position: { epoch: 'e1', seq: 0 }, payload }),
        )
      })
    }

    let spawned: SessionId | undefined
    await act(async () => {
      spawned = ctl.spawn()
      ctl.show(spawned)
      await Promise.resolve()
    })
    if (!spawned) throw new Error('spawn produced no session id')
    const id = spawned

    // A list row watching the session's condition, as the sidebar and offer strip do.
    const pool = view.pool
    const context: (number | undefined)[] = []
    const stop = autorun(() => {
      const model = here(pool.model('session', id)) as
        | { contextUsagePercent: number | undefined }
        | undefined
      context.push(model?.contextUsagePercent)
    })
    try {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      // The placeholder asked the server for nothing it would refuse.
      expect(mountSessionMock).not.toHaveBeenCalled()

      // The server creates the session; its row reaches the device.
      rows.add(id)
      await act(async () => {
        view.replica.applySnapshot('sessions', [confirmedRow(id)])
        await Promise.resolve()
      })

      // Both readings arrive on this connection, and the terminal is born at
      // the server's size, well inside the 500 ms the mount waits for it.
      await waitFor(() => expect(mountSessionMock).toHaveBeenCalledTimes(1), { timeout: 400 })
      expect(mountSessionMock.mock.calls[0]?.[1]).toMatchObject({
        initialGeometry: { cols: 103, rows: 28 },
      })
      await waitFor(() => expect(context.at(-1)).toBe(42), { timeout: 400 })
      expect(refused).toEqual([])
      expect(SilentSocket.count('/client')).toBe(socketsBefore)
    } finally {
      stop()
      socket.onSend = null
    }
  })
})

/**
 * A CLI THAT PRINTS NOTHING ON LAUNCH IS NOT A DEAD SESSION (POD-393).
 *
 * The pane's status sentences all ended at the attach, so a child still doing
 * first-run setup — or self-updating, which held one PTY silent for four
 * measured minutes (POD-385) — dropped the operator onto an empty grid with no
 * sentence at all. The distinguishing fact is the server's durable output
 * counter, delivered on the attach and republished on ConnectionState; a
 * session merely idling at a prompt has it TRUE and must keep its bare grid.
 */
describe('TerminalPane startup status (POD-393)', () => {
  const SILENT = 'Attached — no output yet…'

  /** Play the attach: confirm it, and report the PTY's output history with it. */
  async function attach(outputSeen: boolean): Promise<void> {
    const opts = lastMountOpts
    if (!opts) throw new Error('the pane never mounted a session')
    await act(async () => {
      opts.onState?.({
        outputSeen,
        role: 'spectator',
        cols: 103,
        rows: 28,
      })
      opts.onReady?.()
      await Promise.resolve()
    })
  }

  it('says the PTY has printed nothing yet, and stops as soon as it does', async () => {
    const sessionId = asSessionId('sess-silent')
    const view = await renderWithTerminalStore(<TerminalPane sessionId={sessionId} active />, {
      sessions: [confirmedRow(sessionId)],
    })

    // Before the attach lands, the wait that is on screen is ours, not the
    // child's — one sentence at a time is the whole idiom.
    expect(view.queryByText('Attaching terminal…')).not.toBeNull()
    expect(view.queryByText(SILENT)).toBeNull()

    await attach(false)
    expect(view.queryByText('Attaching terminal…')).toBeNull()
    expect(view.queryByText(SILENT)).not.toBeNull()

    // First output: the terminal itself is the affordance from here on.
    await act(async () => {
      lastMountOpts?.onState?.({
        outputSeen: true,
        role: 'spectator',
        cols: 103,
        rows: 28,
      })
      await Promise.resolve()
    })
    expect(view.queryByText(SILENT)).toBeNull()
  })

  it('stays out of the way of a session that has already spoken', async () => {
    const sessionId = asSessionId('sess-talked')
    const view = await renderWithTerminalStore(<TerminalPane sessionId={sessionId} active />, {
      sessions: [confirmedRow(sessionId)],
    })
    await attach(true)
    expect(view.queryByText(SILENT)).toBeNull()
    expect(view.queryByText('Attaching terminal…')).toBeNull()
  })
})

/**
 * A SESSION WITH NO TERMINAL (POD-7988).
 *
 * The operator's report: opening a headless session's terminal on the phone
 * said "Attaching terminal…", then went black. The server refused the attach
 * (`terminalOutcome: unsupported` — the Claude stream engine has no PTY), the
 * pane ignored that, the ready backstop fired, and the session had spoken
 * before, so no sentence was left over an empty grid.
 */
describe('TerminalPane without a terminal (POD-7988)', () => {
  const NO_TERMINAL = 'This session runs without a terminal. Follow it in the chat.'

  it('says so when the server refuses the attach, even after the ready backstop', async () => {
    const sessionId = asSessionId('sess-refused')
    const view = await renderWithTerminalStore(<TerminalPane sessionId={sessionId} active />, {
      sessions: [confirmedRow(sessionId)],
    })
    const opts = lastMountOpts
    if (!opts) throw new Error('the pane never mounted a session')
    await act(async () => {
      opts.onState?.({
        outputSeen: true,
        role: 'spectator',
        cols: 103,
        rows: 28,
        outcome: 'unsupported',
      })
      opts.onReady?.()
      await Promise.resolve()
    })
    expect(view.queryByText(NO_TERMINAL)).not.toBeNull()
    expect(view.queryByText('Attaching terminal…')).toBeNull()
  })

  it.each([
    ['hibernated', /hibernated\. Send it a message/],
    ['exited', /has ended/],
  ] as const)('says that a session is %s instead of showing a black grid', async (status, words) => {
    const sessionId = asSessionId(`sess-${status}`)
    const view = await renderWithTerminalStore(<TerminalPane sessionId={sessionId} active />, {
      sessions: [{ ...confirmedRow(sessionId), status }],
    })
    await act(async () => {
      lastMountOpts?.onState?.({ outputSeen: true, role: 'spectator', cols: 103, rows: 28 })
      lastMountOpts?.onReady?.()
      await Promise.resolve()
    })
    expect(view.queryByText(words)).not.toBeNull()
  })

  it.each([
    'hibernated',
    'exited',
  ] as const)('never sends a person to the chat of a %s shell', async (status) => {
    const sessionId = asSessionId(`shell-${status}`)
    const view = await renderWithTerminalStore(<TerminalPane sessionId={sessionId} active />, {
      sessions: [{ ...confirmedRow(sessionId), agentKind: 'shell', status }],
    })
    expect(view.getByText(/^This shell /)).toBeTruthy()
    expect(view.queryByText(/chat/)).toBeNull()
  })

  it('keeps saying it attaches when nothing answered, whatever the ready backstop says', async () => {
    const sessionId = asSessionId('sess-unanswered')
    const view = await renderWithTerminalStore(<TerminalPane sessionId={sessionId} active />, {
      sessions: [confirmedRow(sessionId)],
    })
    await act(async () => {
      lastMountOpts?.onReady?.()
      await Promise.resolve()
    })
    expect(view.queryByText('Attaching terminal…')).not.toBeNull()
  })

  it('never attaches a session whose row says it has no terminal', async () => {
    const sessionId = asSessionId('sess-headless')
    const view = await renderWithTerminalStore(<TerminalPane sessionId={sessionId} active />, {
      sessions: [{ ...confirmedRow(sessionId), driverFamily: 'server', attachKinds: [] }],
    })
    await waitFor(() => expect(view.queryByText(NO_TERMINAL)).not.toBeNull())
    expect(mountSessionMock).not.toHaveBeenCalled()
  })
})

/**
 * READING A DESK-SIZED TUI ON A PHONE WITHOUT TYPING INTO IT (POD-724).
 *
 * The pane attaches with `crop: scroll`, so it is a spectator on the desk's grid
 * and pans the rest. Until now the ONLY way to be sized for this screen was the
 * implicit takeover inside `sendInput` — you had to send a keystroke into a
 * running agent's session in order to READ it. The screen header now offers the
 * takeover explicitly, which makes two things testable: that the pane publishes
 * WHICH side of that line it is on (a blind "Take control" button that lies
 * while already in control is the defect), and that the takeover goes through
 * the mount's `takeControl` — not a bare `connection.requestControl()`, which
 * would hand over without carrying this phone's measured viewport and leave
 * the PTY on the desk's geometry until the next debounced observer tick.
 */
describe('TerminalPane take control (POD-724)', () => {
  async function mountPane(sessionId: SessionId) {
    const published: TerminalControlState[] = []
    const view = await renderWithTerminalStore(
      <TerminalPane sessionId={sessionId} active onControlState={(s) => published.push(s)} />,
      { sessions: [confirmedRow(sessionId)] },
    )
    return { view, published, latest: () => published.at(-1) }
  }

  async function report(role: MountRole, ready = true): Promise<void> {
    await act(async () => {
      lastMountOpts?.onState?.({
        outputSeen: true,
        role,
        cols: role === 'controller' ? 62 : 103,
        rows: role === 'controller' ? 36 : 28,
      })
      if (ready) lastMountOpts?.onReady?.()
      await Promise.resolve()
    })
  }

  it('publishes spectator until the server says controller, and takes control through the mount', async () => {
    const sessionId = asSessionId('sess-control')
    const pane = await mountPane(sessionId)

    // Attaching claims nothing: a phone that is merely looking must not resize
    // a desktop-driven PTY, so the honest published state is "spectator".
    await report('spectator')
    expect(pane.latest()?.role).toBe('spectator')
    expect(pane.latest()?.ready).toBe(true)

    // The header's action. `takeControl` on the MOUNT is what carries this
    // phone's viewport across with the control request.
    act(() => pane.latest()?.takeControl())
    expect(takeControlMock).toHaveBeenCalledTimes(1)

    // The server transfers control; the action must stop offering what already
    // happened.
    await report('controller')
    expect(pane.latest()?.role).toBe('controller')
  })

  it('publishes the confirmed state and grid for the header without a separate control caption', async () => {
    // POD-3190 rev 3 deleted the "fitting" state between the two. It read a
    // pending ask the phone kept for itself, and an ask the host refuses is
    // never answered — the caption stayed on "fitting" forever.
    const sessionId = asSessionId('sess-caption')
    const pane = await mountPane(sessionId)
    const subtitle = () => {
      const state = pane.latest()
      if (!state) throw new Error('The pane did not publish its control state')
      return terminalControlCopy(state).status
    }

    await report('spectator')
    expect(subtitle()).toBe('Spectating · 103×28')
    expect(pane.view.queryByText(/Following the shared/)).toBeNull()

    act(() => pane.latest()?.takeControl())
    expect(subtitle(), 'a claim changes nothing until the server answers').toBe(
      'Spectating · 103×28',
    )

    await report('controller')
    expect(subtitle()).toBe('In control · 62×36')
    expect(pane.view.queryByText(/phone grid/)).toBeNull()
  })
})

/**
 * REF UNDERLINES ON THE PHONE (POD-724).
 *
 * `POD-N` in agent output is painted with a live stage-coloured underline on the
 * desktop and with NOTHING here, because the mobile pane never configured the
 * terminal's ref links. The desktop learns its prefixes from a repo registry the
 * phone does not have; deriving them from the live issue projection instead is
 * the stricter answer — the phone marks only what it can actually open — and
 * these cases pin both halves of that: the projection decides, and a token that
 * resolves to nothing navigates nowhere.
 */
describe('TerminalPane ref underlines (POD-724)', () => {
  const SESSION = asSessionId('sess-refs')

  it('marks only prefixes the live projection knows, colours them by live stage, and opens the task', async () => {
    const opened: string[] = []
    const { replica } = await renderWithTerminalStore(
      <TerminalPane sessionId={SESSION} active onOpenIssue={(id) => opened.push(id)} />,
      {
        sessions: [confirmedRow(SESSION)],
        issues: [issueRow({ id: 'iss-7', seq: 7, stage: 'in_progress' })],
      },
    )

    // Armed at mount time, so the first replayed frame is already marked.
    expect(setRefLinksMock).toHaveBeenCalled()
    refLinks().beginPaint()
    expect(refLinks().isKnownPrefix('POD')).toBe(true)
    // The defect this guards: `UTF-8` is a real hyphen, not a task.
    expect(refLinks().isKnownPrefix('UTF')).toBe(false)
    expect(refLinks().resolveStatus('POD-7')).toBe('in_progress')
    refLinks().endPaint()

    refLinks().onActivate('POD-7')
    expect(opened).toEqual(['iss-7'])

    // A parseable token with no visible row is late, hidden, or removed — the
    // pane must not render any of those as a destination.
    refLinks().onActivate('POD-404')
    expect(opened).toEqual(['iss-7'])

    // The stage is read LIVE, but nothing schedules a repaint on its own: a task
    // moving to review must re-arm the overlay, or it keeps yesterday's colour.
    setRefLinksMock.mockClear()
    await act(async () => {
      seedIssueFixtures(
        replica,
        [issueRow({ id: 'iss-7', seq: 7, stage: 'review' })],
        asUserId('user:test'),
      )
      await Promise.resolve()
    })
    expect(setRefLinksMock).toHaveBeenCalled()
    expect(refLinks().resolveStatus('POD-7')).toBe('review')
    for (const closedReason of ['done', 'cancelled', 'duplicate', 'superseded']) {
      setRefLinksMock.mockClear()
      await act(async () => {
        seedIssueFixtures(
          replica,
          [issueRow({ id: 'iss-7', seq: 7, stage: 'done', closedReason })],
          asUserId('user:test'),
        )
        await Promise.resolve()
      })
      expect(setRefLinksMock).toHaveBeenCalled()
      expect(refLinks().resolveStatus('POD-7')).toBe(closedReason)
    }
  })
})
