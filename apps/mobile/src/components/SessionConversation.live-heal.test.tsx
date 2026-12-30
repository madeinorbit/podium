import { type SessionFixture as SessionView, storedSession } from '@podium/client-core/demo'
import {
  createMemoryTranscriptBackend,
  createStoreTranscriptCache,
  createTranscriptStore,
} from '@podium/client-core/transcript-store'
/**
 * THE PHONE'S TRANSCRIPT DOES NOT WAIT FOR A RELOAD [POD-4643], AND READS NOTHING TO KEEP UP
 * (POD-9057).
 *
 * The acceptance run sent a message from the phone ~1 min after a daemon restart; the phone kept
 * the bubble "waiting its turn" for 150 s because the live stream had dropped the answer. The
 * phone used to heal that by reading again when the row moved and on a heartbeat. Now it follows
 * the conversation from the rev it holds: what it missed comes as the follow's catch-up, and a
 * moving row or an idle minute reads nothing. While the link is down a while, it says it is behind.
 *
 * These tests run the REAL conversation over the hub's follow events.
 */

import type { TranscriptItem } from '@podium/model'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { type ReactNode, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMobileTestReplica } from '../client/test-replica'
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
vi.mock('./TranscriptList', async () => {
  const { observer } = await import('mobx-react-lite')
  const { Pressable, Text, View } = await import('react-native')
  return {
    TranscriptList: observer(
      ({
        transcript,
        items = transcript?.ids.map((id) => transcript.byId.get(id)!) ?? [],
        onLoadOlder,
        onFollowChange,
        onSearchChange,
      }: {
        transcript?: import('@podium/client-core/conversation').TranscriptLog
        items?: readonly TranscriptItem[]
        onLoadOlder?: () => void
        onFollowChange?: (following: boolean) => void
        onSearchChange?: (searching: boolean) => void
      }) => (
        <View>
          <Pressable accessibilityLabel="Read history" onPress={() => onFollowChange?.(false)}>
            <Text>Read</Text>
          </Pressable>
          <Pressable accessibilityLabel="Load history" onPress={onLoadOlder}>
            <Text>Older</Text>
          </Pressable>
          <Pressable accessibilityLabel="Follow newest" onPress={() => onFollowChange?.(true)}>
            <Text>Follow</Text>
          </Pressable>
          <Pressable accessibilityLabel="Find history" onPress={() => onSearchChange?.(true)}>
            <Text>Find</Text>
          </Pressable>
          <Pressable accessibilityLabel="Finish find" onPress={() => onSearchChange?.(false)}>
            <Text>Finish</Text>
          </Pressable>
          {items.map((entry) => (
            <Text key={entry.id}>{entry.text}</Text>
          ))}
        </View>
      ),
    ),
  }
})

const { SessionConversation } = await import('./SessionConversation')

const working = {
  sessionId: 'sess-grok',
  agentKind: 'grok',
  cwd: '/repo',
  status: 'live',
  title: 'Agent',
  activityAt: '2026-09-23T07:47:56.000Z',
  agentState: { phase: 'working', since: '2026-09-23T07:47:56.000Z' },
} as unknown as SessionView

function entry(
  id: string,
  cursor: string,
  role: 'user' | 'assistant',
  text: string,
): TranscriptItem {
  return { id, cursor, role, text }
}

/** What the agent has written, answered to every read like the server's
 *  transcript read does — newest window, or the page before an anchor. */
function authority(initial?: TranscriptItem[]) {
  const written: TranscriptItem[] = initial ?? [
    entry('u1', 'c1', 'user', 'What is 2 times 50?'),
    entry('a1', 'c2', 'assistant', '100 DATE'),
    entry('u2', 'c3', 'user', 'What is 7 times 7?'),
  ]
  const transcriptRead = vi.fn(async (request: { anchor?: string; limit: number }) => {
    const end = request.anchor
      ? written.findIndex((item) => item.cursor === request.anchor)
      : written.length
    const start = Math.max(0, end - request.limit)
    const items = written.slice(start, end)
    return { items, head: items[0]?.cursor, tail: items.at(-1)?.cursor, hasMore: start > 0 }
  })
  return { written, transcriptRead }
}

let moveRow: (next: SessionView) => void = () => {}
let setViewSession: (next: SessionView) => void = () => {}

function Screen({ initial }: { initial: SessionView }) {
  const [session, setSession] = useState(initial)
  setViewSession = setSession
  return <SessionConversation session={session} issue={undefined} />
}

async function mount(initial?: TranscriptItem[]) {
  const io = authority(initial)
  const view = await renderWithMobileStore(<Screen initial={working} />, {
    sessions: [working],
    api: {
      sessions: {
        transcriptRead: { query: io.transcriptRead },
        answerAskUserQuestion: { mutate: async () => ({ ok: true }) },
      },
    },
  })
  moveRow = (next) => {
    view.replica.applyChanges('sessions', [storedSession(next)], [])
    setViewSession(next)
  }
  await screen.findByText(initial?.at(-1)?.text ?? 'What is 7 times 7?')
  return { ...io, emit: view.emit }
}

describe('phone transcript over a live stream that went quiet', () => {
  it('clears Updating on the first cold-start window when cached rows and count are identical', async () => {
    const session = { ...working, status: 'hibernated' } as SessionView
    const io = authority()
    // The cached rows live in upstream's per-user transcript store.
    const store = createTranscriptStore({ backend: createMemoryTranscriptBackend() })
    const transcripts = createStoreTranscriptCache(store, { settleMs: 0 })
    transcripts.write(session.sessionId, () => io.written)
    transcripts.flush()
    await store.settled()
    const replica = createMobileTestReplica({ transcripts })
    replica.applySnapshot('sessions', [storedSession(session)])
    replica.finishBootstrap()
    type Page = Awaited<ReturnType<typeof io.transcriptRead>>
    // Every read the window issues waits for the authority's one answer.
    const pending: ((page: Page) => void)[] = []
    let answered: Page | undefined
    const resolve = (page: Page) => {
      answered = page
      for (const accept of pending.splice(0)) accept(page)
    }
    await renderWithMobileStore(<SessionConversation session={session} issue={undefined} />, {
      replica,
      api: {
        sessions: {
          transcriptRead: {
            query: () =>
              answered
                ? Promise.resolve(answered)
                : new Promise<Page>((accept) => {
                    pending.push(accept)
                  }),
          },
        },
      },
    })
    await screen.findByText('Checking transcript…')
    expect(screen.getByText('What is 7 times 7?')).toBeTruthy()
    await act(async () =>
      resolve({ items: [...io.written], head: 'c1', tail: 'c3', hasMore: false }),
    )
    await waitFor(() => {
      expect(screen.queryByText('Updating transcript…')).toBeNull()
      expect(screen.queryByText('Checking transcript…')).toBeNull()
    })
    expect(screen.getByText('What is 7 times 7?')).toBeTruthy()
  })

  it('a moving row and ten idle minutes read nothing; an answer arrives on the follow', async () => {
    const io = await mount()
    const reads = io.transcriptRead.mock.calls.length
    vi.useFakeTimers()
    try {
      act(() =>
        moveRow({
          ...working,
          activityAt: '2026-09-23T07:47:58.313Z',
          agentState: { phase: 'idle', since: '2026-09-23T07:47:58.313Z' },
        } as unknown as SessionView),
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60_000)
      })
      expect(io.transcriptRead.mock.calls.length).toBe(reads)
      act(() =>
        io.emit('transcriptFollow', working.sessionId, {
          kind: 'items',
          items: [{ ...entry('a2', 'c4', 'assistant', '49 LEMON'), seq: 4, rev: 4 }],
        }),
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100)
      })
    } finally {
      vi.useRealTimers()
    }
    expect(await screen.findByText('49 LEMON')).toBeTruthy()
    expect(io.transcriptRead.mock.calls.length).toBe(reads)
  })

  it('says "Behind since" once the link is down 5 s, and clears when the follow caught up', async () => {
    const io = await mount()
    const reads = io.transcriptRead.mock.calls.length
    const behind = () => screen.queryByText(/^Behind since /)
    // The test hub never dialled: the link is up from here.
    act(() => io.emit('connectionHealth', { status: 'ok' }))
    vi.useFakeTimers()
    try {
      act(() => io.emit('connectionHealth', { status: 'down' }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_999)
      })
      expect(behind()).toBeNull()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(screen.queryByTestId('composer-caption')?.textContent ?? 'no caption').toMatch(
        /^Behind since /,
      )
      // The link is back: still behind until the follow has caught up, and no read.
      act(() => io.emit('connectionHealth', { status: 'ok' }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50)
      })
      expect(behind()).not.toBeNull()
      act(() => io.emit('transcriptFollow', working.sessionId, { kind: 'following', rev: 3 }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50)
      })
      expect(behind()).toBeNull()
    } finally {
      vi.useRealTimers()
    }
    expect(io.transcriptRead.mock.calls.length).toBe(reads)
  })
})
