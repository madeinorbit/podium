import type { SessionFixture as SessionView } from '@podium/client-core/demo'
import type { MachineWire, TranscriptItem } from '@podium/model'
import { cleanup, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithMobileStore } from '../client/test-support'

/** The phone says why older messages are missing in the web's words (POD-9195). */
afterEach(cleanup)

vi.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  NotificationFeedbackType: { Success: 'success', Error: 'error' },
  impactAsync: vi.fn(async () => {}),
  notificationAsync: vi.fn(async () => {}),
}))
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn(async () => {}) }))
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
vi.mock('./TaskSheet', () => ({ TaskSheet: () => null }))
vi.mock('./ArtifactViewer', () => ({ ArtifactViewer: () => null }))
vi.mock('./ActionSheet', () => ({ ActionSheet: () => null }))
vi.mock('./SharedFiles', () => ({ SharedFiles: () => null }))
vi.mock('./RichMarkdown', () => ({
  RichMarkdownInline: ({ text }: { text: string }) => <>{text}</>,
  RichMarkdown: ({ text }: { text: string }) => <span>{text}</span>,
}))

const { SessionConversation } = await import('./SessionConversation')

const session = (over: object = {}) =>
  ({
    sessionId: 'sess-older',
    agentKind: 'claude-code',
    cwd: '/repo',
    title: 'Older messages',
    status: 'hibernated',
    resumable: true,
    transcriptAvailable: true,
    machineId: 'm1',
    machineName: 'desk',
    ...over,
  }) as unknown as SessionView
const machine = (online: boolean) =>
  ({
    id: 'm1',
    name: 'desk',
    hostname: 'desk',
    online,
    availability: { epoch: 'boot-1', server: false, daemon: online, supervisor: online },
    lastSeenAt: new Date(0).toISOString(),
  }) as unknown as MachineWire
const kept: TranscriptItem = {
  id: 'kept',
  role: 'assistant',
  ts: '2026-12-03T12:00:00Z',
  text: 'The totals row is added.',
}

async function open(row: SessionView, online: boolean, items: TranscriptItem[]) {
  await renderWithMobileStore(<SessionConversation session={row} issue={undefined} />, {
    sessions: [row],
    machines: [machine(online)],
    api: {
      sessions: {
        transcriptRead: { query: async () => ({ items, hasMore: false, historyState: null }) },
      },
      messages: { ledger: { query: async () => [] } },
    },
  })
}

describe('missing older messages on the phone (POD-9195)', () => {
  it('stands above the oldest message', async () => {
    await open(session(), true, [kept])
    await waitFor(() =>
      expect(screen.getByTestId('older-messages-note').textContent).toBe(
        'Older messages are still loading from desk. They will appear here on their own.',
      ),
    )
  })

  it('stands in an empty hibernated chat, beside its Resume note', async () => {
    await open(session(), false, [])
    await waitFor(() =>
      expect(screen.getByTestId('transcript-empty').textContent).toBe(
        'The messages of this chat are on desk, which is offline. They will appear here once it is back online.',
      ),
    )
    expect(screen.getByTestId('hibernated-notice')).toBeTruthy()
  })

  it('is not there when nothing is missing', async () => {
    await open(session({ historyState: 'done' }), true, [kept])
    await waitFor(() => expect(screen.getByText(kept.text)).toBeTruthy())
    expect(screen.queryByTestId('older-messages-note')).toBeNull()
  })
})
