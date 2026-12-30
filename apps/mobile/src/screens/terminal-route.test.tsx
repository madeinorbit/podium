/** `/session/<id>/terminal`: the same addresses the chat answers. */
import type { SessionFixture as SessionView } from '@podium/client-core/demo'
import { asSessionId } from '@podium/model'
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const route = vi.hoisted(() => ({
  params: {} as Record<string, string>,
  back: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
  canGoBack: true,
}))
vi.mock('expo-router', async () => ({
  useLocalSearchParams: () => route.params,
  useRouter: () => ({ ...route, canGoBack: () => route.canGoBack }),
  useFocusEffect: (await import('react')).useEffect,
}))
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}))
vi.mock('../components/WorkingMark', () => ({ WorkingMark: () => null }))
vi.mock('../terminal/TerminalPane', () => ({
  TerminalPane: ({ sessionId }: { sessionId: string }) => <div data-testid="pane">{sessionId}</div>,
}))
const { renderWithMobileStore } = await import('../client/test-support')
const { default: TerminalRoute } = await import('../../app/session/[sessionId]/terminal')

const FULL = '214a3887-5a5e-4c36-9d0f-0c1f4a1f2b3c'
const agent = {
  sessionId: asSessionId(FULL),
  agentKind: 'claude-code',
  title: 'Agent',
  cwd: '/src',
  status: 'live',
  archived: false,
  createdAt: '2026-12-24T10:00:00Z',
  lastActiveAt: '2026-12-24T10:00:00Z',
  origin: { kind: 'spawn' },
} as SessionView
const query = vi.fn()
const api = { sessions: { resolve: { query } } }

beforeEach(() => {
  vi.clearAllMocks()
  route.canGoBack = true
})
afterEach(cleanup)

it('goes to the full address when a short id names the session', async () => {
  route.params = { sessionId: '214a3887' }
  query.mockResolvedValue({ kind: 'session', sessionId: FULL })
  await renderWithMobileStore(<TerminalRoute />, { sessions: [agent], api })
  await waitFor(() => expect(route.replace).toHaveBeenCalledWith(`/session/${FULL}/terminal`))
  // An attach to the short id itself would never be answered.
  expect(screen.queryByTestId('pane')).toBeNull()
})

it('shows no terminal for a session that does not exist', async () => {
  route.params = { sessionId: FULL }
  query.mockResolvedValue({ kind: 'absent' })
  await renderWithMobileStore(<TerminalRoute />, { api })
  await screen.findByText('Session not found')
  expect(screen.queryByTestId('pane')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Go to Work' }))
  expect(route.replace).toHaveBeenCalledWith('/work')
})

it('goes back to the chat when nothing is behind it', async () => {
  route.params = { sessionId: FULL }
  route.canGoBack = false
  await renderWithMobileStore(<TerminalRoute />, { sessions: [agent], api })
  expect((await screen.findByTestId('pane')).textContent).toBe(FULL)
  fireEvent.click(screen.getByRole('button', { name: /back/i }))
  expect(route.replace).toHaveBeenCalledWith(`/session/${FULL}`)
})
