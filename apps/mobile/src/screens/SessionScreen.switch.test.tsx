/** One route, another session (POD-9240): what one chat holds never shows in the next. */
import type { SessionFixture as SessionView } from '@podium/client-core/demo'
import { asSessionId } from '@podium/model'
import { act, cleanup, screen } from '@testing-library/react'
import { type ReactNode, useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'

afterEach(cleanup)

const route = vi.hoisted(() => ({ sessionId: 'first' }))
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), replace: vi.fn(), dismissTo: vi.fn() }),
  useLocalSearchParams: () => ({ sessionId: route.sessionId }),
}))
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}))
vi.mock('../components/WorkingMark', () => ({ WorkingMark: () => null }))
vi.mock('../components/LaunchPlaceholders', () => ({
  BootstrapCrossfade: ({ children }: { children: ReactNode }) => <>{children}</>,
  DetailSkeleton: () => null,
}))
// Stands for everything the chat keeps in the component: dictation, the send
// guard, a quote on its way in, measured heights.
vi.mock('../components/SessionConversation', () => ({
  SessionConversation: ({ session }: { session: SessionView }) => {
    const [opened] = useState(session.sessionId)
    return <div data-testid="chat">{opened}</div>
  },
}))
const { renderWithMobileStore } = await import('../client/test-support')
const { SessionScreen } = await import('./SessionScreen')

const chat = (id: string) =>
  ({
    sessionId: asSessionId(id),
    title: id,
    agentKind: 'claude-code',
    cwd: '/repo',
    status: 'live',
    archived: false,
    createdAt: '2026-12-25T10:00:00Z',
  }) as unknown as SessionView

it('opens a fresh chat when the same screen is given another session', async () => {
  let show: ((count: number) => void) | undefined
  function App() {
    const [, setCount] = useState(0)
    show = setCount
    return <SessionScreen />
  }
  await renderWithMobileStore(<App />, { sessions: [chat('first'), chat('second')] })
  expect((await screen.findByTestId('chat')).textContent).toBe('first')
  route.sessionId = 'second'
  act(() => show?.(1))
  expect(screen.getByTestId('chat').textContent).toBe('second')
})
