import type { SessionView } from '@podium/client-core/session-values'
/**
 * PHONE SESSION PAGE NAMES ITS OFFLINE MACHINE (this issue).
 *
 * The desktop chat shows "machine '<name>' is offline — showing last known
 * transcript" from live machine presence (session.machineId -> the store's
 * machines list, via isMachineOfflineForLiveTerminal) and clears it on
 * reattach. The phone session page showed nothing — only "Idle" — while the
 * machine was detached.
 *
 * These tests pin the phone's copy: presence goes offline -> banner naming
 * the machine; back online -> gone. Both offline shapes count: supervisor
 * loss (online false) and supervised daemon loss (online true, daemon false).
 */
import type { MachineWire } from '@podium/model'
import { asMachineId } from '@podium/model'
import { cleanup, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithMobileStore } from '../client/test-support'

afterEach(cleanup)

vi.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  NotificationFeedbackType: { Error: 'error' },
  impactAsync: vi.fn(async () => {}),
  notificationAsync: vi.fn(async () => {}),
}))
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 20, right: 0, bottom: 34, left: 0 }),
}))
vi.mock('../hooks/useReduceMotion', () => ({ useReduceMotion: () => true }))
vi.mock('expo-blur', async () => {
  const { View } = await import('react-native')
  return { BlurView: (props: object) => <View {...props} /> }
})
vi.mock('expo-linear-gradient', () => ({
  LinearGradient: ({ children }: { children?: ReactNode }) => <>{children}</>,
}))
vi.mock('./LaunchPlaceholders', () => ({
  BootstrapCrossfade: ({ children }: { children: ReactNode }) => <>{children}</>,
  TranscriptSkeleton: () => null,
}))
vi.mock('./PullToRefreshBoundary', () => ({
  PullToRefreshBoundary: ({ children }: { children: ReactNode }) => <>{children}</>,
}))
vi.mock('./SessionLifecycle', () => ({ MobileSessionLifecycle: () => null }))
vi.mock('./TaskSheet', () => ({ TaskSheet: () => null }))
vi.mock('./ArtifactViewer', () => ({ ArtifactViewer: () => null }))
vi.mock('./Composer', () => ({
  Composer: ({ placeholder, sendDisabled }: { placeholder: string; sendDisabled: boolean }) => (
    <input placeholder={placeholder} disabled={sendDisabled} />
  ),
}))
vi.mock('./TranscriptList', () => ({
  TranscriptList: () => <div data-testid="transcript-list" />,
}))

const { SessionConversation } = await import('./SessionConversation')
const { useSession } = await import('../client/hooks')

const session = {
  sessionId: 'sess-offline',
  agentKind: 'claude-code',
  cwd: '/repo',
  status: 'live',
  title: 'Agent',
  machineId: 'm1',
  machineName: 'desk',
} as unknown as SessionView

function machine(over: Partial<MachineWire>): MachineWire {
  return {
    id: 'm1',
    name: 'desk',
    hostname: 'desk',
    online: true,
    availability: { epoch: 'boot-1', server: false, daemon: true, supervisor: true },
    lastSeenAt: new Date(0).toISOString(),
    ...over,
  } as unknown as MachineWire
}

const ONLINE = [
  machine({
    online: true,
    availability: {
      epoch: 'boot-1',
      server: false,
      daemon: true,
      supervisor: true,
    } as unknown as MachineWire['availability'],
  }),
]
const OFFLINE_SUPERVISOR = [machine({ online: false })]
const OFFLINE_DAEMON = [
  machine({
    online: true,
    availability: {
      epoch: 'boot-1',
      server: false,
      daemon: false,
      supervisor: true,
    } as unknown as MachineWire['availability'],
  }),
]

function LiveConversation() {
  const row = useSession(session.sessionId)
  return row ? <SessionConversation session={row} issue={undefined} /> : null
}

async function renderLive(initial: MachineWire[]) {
  // Machines are records; online and presence are the LiveStore's condition
  // (POD-6644). A move after mount writes both, as the server and live feed do.
  const view = await renderWithMobileStore(<LiveConversation />, {
    sessions: [session],
    machines: initial,
    api: {
      sessions: {
        transcriptRead: { query: async () => ({ items: [], hasMore: false }) },
        answerAskUserQuestion: { mutate: async () => ({ ok: true }) },
      },
    },
  })
  const emitMachines = (next: MachineWire[]) => view.setMachines(next)
  return { ...view, emitMachines }
}

describe('phone session offline banner (POD-4873)', () => {
  it('shows the offline banner when live presence goes offline, clears on reattach', async () => {
    const view = await renderLive(ONLINE)

    await waitFor(() => expect(screen.getByTestId('transcript-list')).toBeTruthy())
    expect(screen.queryByTestId('machine-offline-banner')).toBeNull()

    await act(async () => {
      view.emitMachines(OFFLINE_SUPERVISOR)
      await Promise.resolve()
    })

    await waitFor(() => expect(screen.getByTestId('machine-offline-banner')).toBeTruthy())
    const banner = screen.getByTestId('machine-offline-banner')
    // UIKit follows only the first native descendant to find the chat's
    // scroll view. An offline warning must remain an overlay after that path.
    const first = screen.getByTestId('conversation-viewport').firstElementChild
    expect(first).toBe(screen.getByTestId('transcript-list'))
    expect(first?.contains(banner)).toBe(false)
    expect(banner.textContent).toContain('desk')
    expect(banner.textContent?.toLowerCase()).toContain('offline')
    expect(banner.textContent).toContain('is offline. This is the last known transcript.')

    await act(async () => {
      view.emitMachines(ONLINE)
      await Promise.resolve()
    })

    await waitFor(() => expect(screen.queryByTestId('machine-offline-banner')).toBeNull())
  })

  it('shows the banner for a supervised daemon loss (online true, daemon false)', async () => {
    const view = await renderLive(ONLINE)

    await waitFor(() => expect(screen.getByTestId('transcript-list')).toBeTruthy())
    expect(screen.queryByTestId('machine-offline-banner')).toBeNull()

    await act(async () => {
      view.emitMachines(OFFLINE_DAEMON)
      await Promise.resolve()
    })

    await waitFor(() => expect(screen.getByTestId('machine-offline-banner')).toBeTruthy())
    expect(screen.getByTestId('machine-offline-banner').textContent).toContain('desk')

    await act(async () => {
      view.emitMachines(ONLINE)
      await Promise.resolve()
    })

    await waitFor(() => expect(screen.queryByTestId('machine-offline-banner')).toBeNull())
  })
})

describe('phone offline machine label from session homes', () => {
  it.each([
    false,
    true,
  ])('uses the replicated name and observes a rename, stripped=%s', async (stripped) => {
    const row = { ...session, machineName: 'Stale session label' }
    if (stripped) Reflect.deleteProperty(row, 'machineName')
    const { replica } = await renderWithMobileStore(<LiveConversation />, {
      sessions: [row],
      machines: [machine({ online: false, name: 'Stale live label' })],
      machineProjections: [
        { id: asMachineId('m1'), name: 'Replicated desk', loggedOutHarnesses: [] },
      ],
    })
    const stored = replica.rows('sessions')[0]
    expect(screen.getByTestId('machine-offline-banner').textContent).toContain('Replicated desk')
    expect(screen.getByTestId('machine-offline-banner').textContent).not.toContain('Stale')
    await act(async () => {
      replica.applyChanges(
        'machines',
        [{ id: asMachineId('m1'), name: 'Renamed desk', loggedOutHarnesses: [] }],
        [],
      )
    })
    expect(screen.getByTestId('machine-offline-banner').textContent).toContain('Renamed desk')
    expect(replica.rows('sessions')[0]).toBe(stored)
    await act(async () => {
      replica.applyChanges(
        'machines',
        [{ id: asMachineId('m1'), name: '', loggedOutHarnesses: [] }],
        [],
      )
    })
    expect(screen.getByTestId('machine-offline-banner').textContent).toContain('This machine')
  })

  it('ignores a stale session label until the machine home arrives', async () => {
    // The machine's presence has arrived, its named record not yet (POD-6644).
    const { replica } = await renderWithMobileStore(<LiveConversation />, {
      sessions: [session],
      machines: OFFLINE_SUPERVISOR.map((row) => ({ ...row, name: '' })),
    })
    expect(screen.getByTestId('machine-offline-banner').textContent).toContain('This machine')
    expect(screen.getByTestId('machine-offline-banner').textContent).not.toContain('desk')
    await act(async () => {
      replica.applyChanges(
        'machines',
        [{ id: asMachineId('m1'), name: 'Replicated desk', loggedOutHarnesses: [] }],
        [],
      )
    })
    expect(screen.getByTestId('machine-offline-banner').textContent).toContain('Replicated desk')
  })
})

it('keeps sending available while the sandbox sleeps and clears the machine warning', async () => {
  const app = await renderLive(OFFLINE_SUPERVISOR)
  await screen.findByTestId('machine-offline-banner')
  const update = (powerDesired: 'asleep' | 'awake') =>
    act(() =>
      app.replica.applySnapshot('cloudMachines', [
        {
          machineId: session.machineId,
          purpose: 'sandbox',
          size: 'medium',
          powerDesired,
          powerObserved: 'asleep',
        } as never,
      ]),
    )
  update('asleep')
  const composer = await screen.findByPlaceholderText<HTMLInputElement>('Message to wake it')
  expect(composer.disabled).toBe(false)
  expect(screen.queryByTestId('machine-offline-banner')).toBeNull()
  update('awake')
  const waking = await screen.findByPlaceholderText<HTMLInputElement>(
    'Waking the agent. Your message will queue…',
  )
  expect(waking).toBe(composer)
  expect(waking.disabled).toBe(false)
})
