import { type SessionFixture as SessionView, storedSession } from '@podium/client-core/demo'
import type { IssueViewModel } from '@podium/client-core/replica'
import { chatContextReadStats } from '@podium/client-graph/chat-context'
import { omitGone } from '@podium/client-graph/lookup'
import type { MobxPool } from '@podium/client-graph/pool'
/**
 * THE CHAT 3-DOTS, DRAFT VS ACTIVE (2026-08-27 device review).
 *
 * A draft vessel's chat is reached straight from its Work row (the row IS its
 * agent), and this screen's menu is SESSION-scoped — archive, work state,
 * snooze all manage a session's lifecycle. A draft has no lifecycle to manage:
 * its menu is a shell in its folder and one destructive Delete (of the draft
 * issue), plus the sheet's standard Cancel. An active session keeps the session-scoped verbs,
 * including transcript search.
 */

import { asIssueId, asMachineId, asSessionId, asUserId } from '@podium/model'
import { act, cleanup, configure, fireEvent, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { Platform } from 'react-native'
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

afterEach(cleanup)
// Cold graph imports can exceed the default one-second attachment wait.
configure({ asyncUtilTimeout: 5_000 })
afterAll(() => configure({ asyncUtilTimeout: 1_000 }))

beforeEach(() => {
  routerReplace.mockClear()
})

const routerReplace = vi.fn()
const routerPush = vi.fn()

vi.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  NotificationFeedbackType: { Success: 'success', Error: 'error' },
  impactAsync: vi.fn(async () => {}),
  notificationAsync: vi.fn(async () => {}),
  selectionAsync: vi.fn(async () => {}),
}))
vi.mock('expo-router', () => ({
  useRouter: () => ({
    push: routerPush,
    back: vi.fn(),
    replace: routerReplace,
    dismissTo: vi.fn(),
    canGoBack: () => false,
  }),
  useLocalSearchParams: () => ({ sessionId: 'sess_menu' }),
}))
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 20, right: 0, bottom: 34, left: 0 }),
}))
// The transcript is not what this file is about; the menu lives in the chrome.
vi.mock('../components/SessionConversation', () => ({ SessionConversation: () => null }))
vi.mock('../components/AgentMark', () => ({ HarnessChip: () => null }))
vi.mock('../components/WorkingMark', () => ({ WorkingMark: () => null }))
vi.mock('../components/LaunchPlaceholders', () => ({
  BootstrapCrossfade: ({ children }: { children: ReactNode }) => <>{children}</>,
  DetailSkeleton: () => null,
}))
// The real BottomSheet drags with gesture-handler, which has no native host in
// this lane. The ActionSheet's press contract fires the chosen action only
// after the sheet has CLOSED, so the stand-in must report that close — a mock
// that merely stopped rendering would swallow every menu action.
vi.mock('../components/BottomSheet', async () => {
  const { useEffect, useRef } = await import('react')
  const BottomSheet = ({
    visible,
    onClose,
    children,
    head,
    footer,
  }: {
    visible: boolean
    onClose: () => void
    children?: ReactNode
    head?: ReactNode
    footer?: ReactNode
  }) => {
    const was = useRef(visible)
    useEffect(() => {
      if (was.current && !visible) onClose()
      was.current = visible
    }, [onClose, visible])
    return visible ? (
      <>
        {head}
        {children}
        {footer}
      </>
    ) : null
  }
  return { BottomSheet }
})

const { renderWithMobileStore } = await import('../client/test-support')
const { SessionScreen } = await import('./SessionScreen')
const { useMobilePool, useMobilePoolProjection } = await import('../client/mobile-pool')

const vesselId = asIssueId('vessel')

const session = (patch: Partial<SessionView> = {}) =>
  storedSession({
    agentKind: 'claude-code',
    cwd: '/home/dev/podium',
    status: 'live',
    createdAt: '2026-08-27T10:00:00.000Z',
    activityAt: '2026-08-27T10:00:00.000Z',
    origin: { kind: 'spawn' },
    archived: false,
    title: 'Draft agent',
    issueId: vesselId,
    sessionId: asSessionId('sess_menu'),
    ...patch,
  } as unknown as SessionView)

const vessel = (patch: Partial<IssueViewModel> = {}): IssueViewModel =>
  ({
    id: vesselId,
    repoPath: '/src/podium',
    seq: 7,
    priority: 2,
    stage: 'in_progress',
    title: 'New work',
    description: '',
    labels: [],
    deps: [],
    dependents: [],
    needsHuman: false,
    childCount: 0,
    childDoneCount: 0,
    archived: false,
    pinned: false,
    isDraftVessel: true,
    worktreePath: null,
    ...patch,
  }) as unknown as IssueViewModel

async function openMenu(issue: IssueViewModel) {
  const result = await renderWithMobileStore(<SessionScreen />, {
    sessions: [session()],
    issues: [issue],
  })
  fireEvent.click(await screen.findByLabelText('Session actions'))
  await screen.findByLabelText('Cancel')
  return result
}

const readVesselDeletedAt = (pool: MobxPool) => {
  const issue = omitGone(pool.row('issue', vesselId)) as IssueViewModel | undefined | symbol
  return issue && typeof issue !== 'symbol' ? issue.deletedAt : undefined
}
/** Inspect the addressed optimistic row: mention catalogs exclude tombstones. */
function IssueProbe({ seen }: { seen: { deletedAt: string | null | undefined } }) {
  seen.deletedAt = useMobilePoolProjection(readVesselDeletedAt, undefined)
  return null
}

const threeSessions = () => [
  session(),
  session({ sessionId: asSessionId('sess_menu_2'), title: 'Second agent' }),
  session({ sessionId: asSessionId('sess_menu_3'), title: 'Third agent' }),
]

async function openDraftMenuWithSessions() {
  const seen: { deletedAt: string | null | undefined } = { deletedAt: undefined }
  const result = await renderWithMobileStore(
    <>
      <SessionScreen />
      <IssueProbe seen={seen} />
    </>,
    {
      sessions: threeSessions(),
      issues: [vessel()],
      api: { issues: { delete: { mutate: () => new Promise(() => {}) } } },
    },
  )
  fireEvent.click(await screen.findByLabelText('Session actions'))
  await screen.findByLabelText('Cancel')
  return { ...result, seen }
}

function vesselDeletedAt(seen: { deletedAt: string | null | undefined }) {
  return seen.deletedAt
}

describe('the draft chat menu', () => {
  it('is a shell in its folder, destructive Delete, and Cancel', async () => {
    await openMenu(vessel())

    expect(screen.getByLabelText('Open shell')).toBeTruthy()
    expect(screen.getByLabelText('Delete…')).toBeTruthy()
    expect(screen.getByLabelText('Cancel')).toBeTruthy()
    for (const gone of [
      'Find in transcript',
      'Pin',
      'Unpin',
      'Next session',
      'Archive',
      'Unarchive',
      'Work state…',
      'Snooze…',
      'End session',
      'Delete session…',
    ]) {
      expect(screen.queryByLabelText(gone)).toBeNull()
    }
  })

  it('Delete asks first with the task cascade, and deletes nothing on the first tap', async () => {
    const { seen } = await openDraftMenuWithSessions()

    fireEvent.click(screen.getByLabelText('Delete…'))
    await screen.findByText('Delete this task?')
    expect(
      screen.getByText(
        'This affects 1 task and 3 agents. Tasks and sessions can be restored; running agents will be stopped.',
      ),
    ).toBeTruthy()
    expect(routerReplace).not.toHaveBeenCalled()
    expect(vesselDeletedAt(seen)).toBeFalsy()
  })

  it('Cancel keeps everything: no navigation, no tombstone', async () => {
    const { seen } = await openDraftMenuWithSessions()

    fireEvent.click(screen.getByLabelText('Delete…'))
    await screen.findByText('Delete this task?')
    fireEvent.click(screen.getByLabelText('Cancel'))
    await waitFor(() => expect(screen.queryByText('Delete this task?')).toBeNull())
    expect(routerReplace).not.toHaveBeenCalled()
    expect(vesselDeletedAt(seen)).toBeFalsy()
    // The session itself is still here — Cancel did not kill, archive or remove it.
    expect(await screen.findByLabelText('Session actions')).toBeTruthy()
  })

  it('Confirm deletes the whole task (task scope) and leaves the dead draft behind', async () => {
    const { seen } = await openDraftMenuWithSessions()

    fireEvent.click(screen.getByLabelText('Delete…'))
    await screen.findByText('Delete this task?')
    // The menu handed off to the confirm sheet, so the only Delete on screen
    // is the confirm's own — tapping it is the task-scope `deleteIssue`.
    fireEvent.click(screen.getByLabelText('Delete'))
    await waitFor(() => expect(routerReplace).toHaveBeenCalledWith('/work'))
    await waitFor(() => expect(vesselDeletedAt(seen)).toBeTruthy())
  })
})

describe('the active-session chat menu', () => {
  it('keeps transcript search and the session verbs', async () => {
    await openMenu(vessel({ isDraftVessel: false, worktreePath: '/tmp/wt/vessel' }))

    expect(screen.getByLabelText('Find in transcript')).toBeTruthy()
    expect(screen.queryByLabelText('Delete…')).toBeNull()
    expect(screen.getByLabelText('Next session')).toBeTruthy()
    expect(screen.getByLabelText('Archive')).toBeTruthy()
    expect(screen.getByLabelText('Work state…')).toBeTruthy()
    expect(screen.getByLabelText('End session')).toBeTruthy()
  })

  it('asks before it deletes a session, and names what is lost', async () => {
    await openMenu(vessel({ isDraftVessel: false, worktreePath: '/tmp/wt/vessel' }))
    expect(screen.queryByLabelText(/kill session/i)).toBeNull()
    fireEvent.click(screen.getByLabelText('Delete session…'))
    expect(await screen.findByText('Delete this session?')).toBeTruthy()
    expect(screen.getByText(/transcript are removed for good/)).toBeTruthy()
    // Nothing is deleted yet: the session is still on the screen.
    expect(screen.getByLabelText('Session actions')).toBeTruthy()
  })

  it('opens the shell in the folder of the session', async () => {
    await openMenu(vessel({ isDraftVessel: false, worktreePath: '/tmp/wt/vessel' }))
    fireEvent.click(screen.getByLabelText('Open shell'))
    await waitFor(() => expect(routerPush).toHaveBeenCalledWith('/session/sess_menu/shell'))
  })
})

describe('addressed phone menu demand', () => {
  it.each([
    1, 4,
  ])('keeps a closed menu and Next session off reference catalogs at %sx history', async (scale) => {
    let pool: MobxPool | null = null
    function Capture() {
      pool = useMobilePool()
      return null
    }
    const { replica } = await renderWithMobileStore(
      <>
        <Capture />
        <SessionScreen />
      </>,
      {
        sessions: [
          session(),
          session({ sessionId: asSessionId('sess_next'), title: 'Next agent' }),
          ...Array.from({ length: scale * 32 }, (_, n) =>
            session({
              sessionId: asSessionId(`unrelated-${n}`),
              issueId: asIssueId('elsewhere'),
              agentKind: 'shell',
            }),
          ),
        ],
        issues: [vessel({ isDraftVessel: false, worktreePath: '/tmp/wt/vessel' })],
      },
    )
    const attached = pool as MobxPool | null
    if (!attached) throw new Error('Pool did not attach')
    const counts = chatContextReadStats(attached)
    expect(counts.referenceSessionReads).toBe(0)
    expect(counts.referenceBuilds).toBe(0)
    const next = vi.spyOn(attached.queries, 'nextTriageSession')
    const rows = vi.spyOn(attached, 'row')
    await act(async () => {
      replica.applyChanges(
        'sessions',
        [
          session({
            sessionId: asSessionId('unrelated-0'),
            issueId: asIssueId('elsewhere'),
            agentKind: 'shell',
            title: 'Unrelated edit',
          }),
        ],
        [],
      )
    })
    expect(next).not.toHaveBeenCalled()
    fireEvent.click(screen.getByLabelText('Session actions'))
    await screen.findByLabelText('Next session')
    expect(next).not.toHaveBeenCalled()
    rows.mockClear()
    fireEvent.click(screen.getByLabelText('Next session'))
    await waitFor(() =>
      expect(routerReplace).toHaveBeenCalledWith({
        pathname: '/session/[sessionId]',
        params: { sessionId: 'sess_next', backTo: '/work' },
      }),
    )
    expect(next).toHaveBeenCalledExactlyOnceWith(asSessionId('sess_menu'))
    expect(rows.mock.calls.filter(([kind]) => kind === 'session')).toHaveLength(0)
    expect(counts.referenceSessionReads).toBe(0)
    expect(counts.referenceBuilds).toBe(0)
    rows.mockRestore()
    next.mockRestore()
  })

  it.each([
    1, 4,
  ])('demands only the draft roster for confirmation at %sx history and releases it on cancel', async (scale) => {
    let pool: MobxPool | null = null
    function Capture() {
      pool = useMobilePool()
      return null
    }
    const { replica } = await renderWithMobileStore(
      <>
        <Capture />
        <SessionScreen />
      </>,
      {
        sessions: [
          ...threeSessions(),
          session({ sessionId: asSessionId('archived-seat'), archived: true }),
          ...Array.from({ length: scale * 32 }, (_, n) =>
            session({
              sessionId: asSessionId(`unrelated-${n}`),
              issueId: asIssueId('elsewhere'),
            }),
          ),
        ],
        issues: [vessel()],
      },
    )
    const attached = pool as MobxPool | null
    if (!attached) throw new Error('Pool did not attach')
    const reader = omitGone(attached.row('mobileSessionReader', 'reader'))
    if (!reader || typeof reader === 'symbol') throw new Error('Reader did not attach')
    const count = vi.spyOn(reader, 'issueAgentCount')
    const rows = vi.spyOn(attached, 'row')
    const roster = vi.spyOn(attached.graph, 'many')
    expect(count).not.toHaveBeenCalled()
    fireEvent.click(screen.getByLabelText('Session actions'))
    await screen.findByLabelText('Delete…')
    expect(count).not.toHaveBeenCalled()
    rows.mockClear()
    fireEvent.click(screen.getByLabelText('Delete…'))
    await screen.findByText(
      'This affects 1 task and 3 agents. Tasks and sessions can be restored; running agents will be stopped.',
    )
    expect(
      new Set(rows.mock.calls.filter(([kind]) => kind === 'session').map(([, id]) => id)),
    ).toEqual(new Set(['sess_menu', 'sess_menu_2', 'sess_menu_3', 'archived-seat']))
    expect(roster).toHaveBeenCalledWith('issue', vesselId, 'sessions')
    rows.mockClear()
    roster.mockClear()
    await act(async () => {
      replica.applyChanges(
        'sessions',
        [session({ sessionId: asSessionId('sess_menu_2'), archived: true })],
        [],
      )
    })
    await screen.findByText(
      'This affects 1 task and 2 agents. Tasks and sessions can be restored; running agents will be stopped.',
    )
    expect(
      new Set(rows.mock.calls.filter(([kind]) => kind === 'session').map(([, id]) => id)),
    ).toEqual(new Set(['sess_menu_2']))
    expect(roster).not.toHaveBeenCalled()
    rows.mockClear()
    await act(async () => {
      replica.applyChanges(
        'sessions',
        [
          session({
            sessionId: asSessionId('unrelated-0'),
            issueId: asIssueId('elsewhere'),
            title: 'Elsewhere',
          }),
        ],
        [],
      )
    })
    expect(
      rows.mock.calls.filter(
        ([kind, id]) => kind === 'session' && !String(id).startsWith('unrelated'),
      ),
    ).toHaveLength(0)
    fireEvent.click(screen.getByLabelText('Cancel'))
    await waitFor(() => expect(screen.queryByText('Delete this task?')).toBeNull())
    count.mockClear()
    await act(async () => {
      replica.applyChanges(
        'sessions',
        [session({ sessionId: asSessionId('sess_menu_3'), archived: true })],
        [],
      )
    })
    expect(count).not.toHaveBeenCalled()
    expect(chatContextReadStats(attached).referenceSessionReads).toBe(0)
    roster.mockRestore()
    rows.mockRestore()
    count.mockRestore()
  })
})

it('protects End Session and hides Hibernate during a working turn with an offer', async () => {
  await renderWithMobileStore(<SessionScreen />, {
    sessions: [
      session({
        resumable: true,
        agentState: { phase: 'working', since: '2026-10-10T10:00:00Z', nativeSubagentCount: 0 },
        offer: { message: 'Review', actions: [], createdAt: '2026-10-10T10:00:00Z' },
      }),
    ],
    issues: [vessel({ isDraftVessel: false })],
  })
  fireEvent.click(await screen.findByLabelText('Session actions'))
  const end = await screen.findByLabelText('End session')
  expect(screen.queryByLabelText('Hibernate')).toBeNull()
  fireEvent.click(end)
  expect(await screen.findByText('End this session?')).toBeTruthy()
})

describe('session menu snooze from the acting user home', () => {
  const active = vessel({ isDraftVessel: false, worktreePath: '/tmp/wt/vessel' })
  const personal = (snoozedUntil?: string | null) => ({
    userId: asUserId('user:test'),
    sessionId: asSessionId('sess_menu'),
    readAt: null,
    ...(snoozedUntil !== undefined ? { snoozedUntil } : {}),
  })

  it.each([
    false,
    true,
  ])('shows null snooze and hides it when cleared, stripped=%s', async (stripped) => {
    const raw = session({ snoozedUntil: '2099-01-01T00:00:00.000Z' })
    if (stripped) Reflect.deleteProperty(raw, 'snoozedUntil')
    // Keep the authority answer pending so the menu observes the queued edit,
    // before its eventual feed confirmation retires the optimistic paint.
    const clear = vi.fn(() => new Promise(() => {}))
    const { replica } = await renderWithMobileStore(<SessionScreen />, {
      sessions: [raw],
      issues: [active],
      sessionUserStates: [personal(null)],
      api: { snoozes: { clear: { mutate: clear } } },
    })
    const stored = replica.rows('sessions')[0]
    fireEvent.click(await screen.findByLabelText('Session actions'))
    fireEvent.click(await screen.findByLabelText('Snooze…'))
    expect(await screen.findByLabelText('Clear snooze')).toBeTruthy()
    await act(async () => {
      replica.applyChanges('sessionUserStates', [personal()], [])
    })
    await waitFor(() => expect(screen.queryByLabelText('Clear snooze')).toBeNull())
    await act(async () => {
      replica.applyChanges('sessionUserStates', [personal(null)], [])
    })
    fireEvent.click(await screen.findByLabelText('Clear snooze'))
    await waitFor(() => expect(clear).toHaveBeenCalled())
    fireEvent.click(await screen.findByLabelText('Session actions'))
    fireEvent.click(await screen.findByLabelText('Snooze…'))
    expect(await screen.findByLabelText('Until next message')).toBeTruthy()
    await waitFor(() => expect(screen.queryByLabelText('Clear snooze')).toBeNull())
    expect(replica.rows('sessions')[0]).toBe(stored)
  })

  it('does not substitute another user’s snooze for the acting user’s cleared row', async () => {
    await renderWithMobileStore(<SessionScreen />, {
      sessions: [session({ snoozedUntil: null })],
      issues: [active],
      sessionUserStates: [personal(), { ...personal(null), userId: asUserId('user:other') }],
    })
    fireEvent.click(await screen.findByLabelText('Session actions'))
    fireEvent.click(await screen.findByLabelText('Snooze…'))
    expect(await screen.findByLabelText('Until next message')).toBeTruthy()
    expect(screen.queryByLabelText('Clear snooze')).toBeNull()
  })

  it('ignores a stale snooze until the acting user home arrives', async () => {
    const { replica } = await renderWithMobileStore(<SessionScreen />, {
      sessions: [session({ snoozedUntil: null })],
      issues: [active],
    })
    fireEvent.click(await screen.findByLabelText('Session actions'))
    fireEvent.click(await screen.findByLabelText('Snooze…'))
    expect(await screen.findByLabelText('Until next message')).toBeTruthy()
    expect(screen.queryByLabelText('Clear snooze')).toBeNull()
    await act(async () => {
      replica.applyChanges('sessionUserStates', [personal(null)], [])
    })
    expect(await screen.findByLabelText('Clear snooze')).toBeTruthy()
  })
})

it.each([
  // Readable names from the shared modelName formatter, never the raw id.
  { requestedModel: 'claude-opus-4-6', observedModel: undefined, expected: 'Opus 4\\.6' },
  {
    requestedModel: 'claude-opus-4-6',
    observedModel: 'claude-sonnet-4-6',
    expected: 'Sonnet 4\\.6',
  },
])('uses shared model precedence in the session header: $expected', async ({
  requestedModel,
  observedModel,
  expected,
}) => {
  // Only the iOS header names the model; on the web the composer does.
  const os = Platform.OS
  Platform.OS = 'ios'
  onTestFinished(() => {
    Platform.OS = os
  })
  await renderWithMobileStore(<SessionScreen />, {
    sessions: [session({ model: 'claude-haiku-4-5', requestedModel, observedModel })],
    issues: [vessel()],
  })
  expect(await screen.findByText(new RegExp(expected, 'i'))).toBeTruthy()
  expect(screen.queryByText(/haiku/i)).toBeNull()
  expect(screen.queryByText(/claude-/i)).toBeNull()
})

it('names the task and the agent in the web header, never the model', async () => {
  await renderWithMobileStore(<SessionScreen />, {
    sessions: [session({ model: 'claude-haiku-4-5' })],
    issues: [vessel()],
  })
  expect(await screen.findByText('#7 · Claude Code')).toBeTruthy()
  expect(screen.queryByText(/haiku/i)).toBeNull()
})

it('offers size and provider before moving a phone session to Cloud', async () => {
  const machineId = asMachineId('laptop')
  await renderWithMobileStore(<SessionScreen />, {
    api: {
      cloud: {
        capabilities: {
          query: async () => ({
            enabled: true,
            sizes: ['medium'],
            providers: [
              { id: 'a', name: 'First', sizes: ['medium'], state: 'connected' },
              { id: 'b', name: 'Second', sizes: ['medium'], state: 'at-capacity' },
            ],
          }),
        },
      },
    },
    sessions: [session({ machineId, harnessHandoff: true, resumable: true })],
    issues: [vessel({ worktreePath: '/repo/.worktrees/feature' })],
    machines: [{ id: machineId, name: 'Laptop', online: true } as never],
  })
  fireEvent.click(await screen.findByLabelText('Session actions'))
  fireEvent.click(await screen.findByText('Move to Cloud'))
  expect(await screen.findByLabelText(/Size, Medium/)).toBeTruthy()
  fireEvent.click(screen.getByLabelText(/Provider, Automatic/))
  fireEvent.click(await screen.findByRole('button', { name: 'Second' }))
  expect(await screen.findByLabelText(/Provider, Second/)).toBeTruthy()
})

it('offers a running sandbox move and shows a conversation failure on the phone', async () => {
  const machineId = asMachineId('helper')
  const submit = vi.fn(async () => ({
    outcome: 'applied',
    result: { dismissed: true },
    receipt: { feedId: 'f', epoch: 'e', seq: 0 },
    replayed: false,
  }))
  const app = await renderWithMobileStore(<SessionScreen />, {
    api: { sync: { submit: { mutate: submit } } },
    sessions: [session({ machineId, harnessHandoff: true, resumable: true })],
    issues: [vessel()],
    machines: [{ id: machineId, name: 'Invoices', online: true } as never],
  })
  const message =
    "Podium couldn't find the saved conversation on Invoices, so the session stayed there."
  act(() => {
    app.replica.applySnapshot('cloudMachines', [
      {
        machineId,
        purpose: 'sandbox',
        size: 'medium',
        powerDesired: 'awake',
        powerObserved: 'awake',
      } as never,
    ])
    const now = new Date().toISOString()
    app.replica.applySnapshot('effects', [
      {
        id: 'eff_move',
        kind: 'session.handoff',
        target: { kind: 'session', id: 'sess_menu' },
        input: { machineId: 'laptop' },
        cancelRequested: false,
        effect: {
          status: 'failed',
          attempts: 1,
          error: { code: 'export-missing-transcript', message },
        },
        createdBy: 'user:test',
        createdAt: now,
        updatedAt: now,
        revision: 1,
      } as never,
    ])
  })
  expect((await screen.findByRole('alert')).textContent).toBe(message)
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'effects.dismiss', input: { id: 'eff_move' } }),
    ),
  )
  await act(async () => app.replica.applySnapshot('effects', []))
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull()
  // A move that ended well may have left something behind (POD-9482).
  const notice = '1 uncommitted file stayed on laptop: notes.txt.'
  const at = new Date().toISOString()
  act(() =>
    app.replica.applySnapshot('effects', [
      {
        id: 'eff_done',
        kind: 'session.handoff',
        target: { kind: 'session', id: 'sess_menu' },
        input: { machineId },
        cancelRequested: false,
        effect: { status: 'succeeded', attempts: 1 },
        result: { ok: true, notice },
        createdBy: 'user:test',
        createdAt: at,
        updatedAt: at,
        revision: 1,
      } as never,
    ]),
  )
  expect(await screen.findByText(notice)).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
  fireEvent.click(await screen.findByLabelText(/Cloud ·/))
  fireEvent.click(await screen.findByLabelText('Move to a machine'))
  expect(await screen.findByText(/Where should .* run/)).toBeTruthy()
})

it('says why an agent in a sandbox cannot move, instead of a move that fails', async () => {
  const machineId = asMachineId('helper')
  const app = await renderWithMobileStore(<SessionScreen />, {
    sessions: [session({ machineId, harnessHandoff: true, resumable: undefined })],
    issues: [vessel()],
    machines: [{ id: machineId, name: 'Invoices', online: true } as never],
  })
  act(() =>
    app.replica.applySnapshot('cloudMachines', [
      {
        machineId,
        purpose: 'sandbox',
        size: 'medium',
        powerDesired: 'awake',
        powerObserved: 'awake',
      } as never,
    ]),
  )
  fireEvent.click(await screen.findByLabelText(/Cloud ·/))
  expect(await screen.findByText(/Nothing to move yet/)).toBeTruthy()
})

it('inspecting a sleeping helper leaves it asleep, and Wake targets its own sandbox', async () => {
  const machineId = asMachineId('helper')
  const submit = vi.fn(async () => ({
    outcome: 'applied',
    result: {},
    receipt: { feedId: 'f', epoch: 'e', seq: 0 },
    replayed: false,
  }))
  const app = await renderWithMobileStore(<SessionScreen />, {
    sessions: [session({ machineId })],
    issues: [vessel({ machineId: asMachineId('primary') })],
    machines: [{ id: machineId, name: 'Invoices', online: false } as never],
    api: { sync: { submit: { mutate: submit } } },
  })
  act(() =>
    app.replica.applySnapshot('cloudMachines', [
      {
        machineId,
        purpose: 'sandbox',
        size: 'medium',
        powerDesired: 'asleep',
        powerObserved: 'asleep',
      } as never,
    ]),
  )
  await screen.findByLabelText('Cloud · Asleep')
  fireEvent.click(await screen.findByLabelText('Session actions'))
  const wake = await screen.findByText('Wake')
  expect(submit).not.toHaveBeenCalled()
  fireEvent.click(wake)
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'cloud.wake', input: { machineId } }),
    ),
  )
})
