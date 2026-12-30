import type { SessionFixture as SessionView } from '@podium/client-core/demo'
import { knownReading } from '@podium/client-core/live'
import type { IssueViewModel } from '@podium/client-core/replica'
import { asIssueId, asSessionId } from '@podium/model'
import { act, cleanup, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { renderWithMobileStore } from '../client/test-support'

const header = vi.hoisted(() => ({
  options: {} as { unstable_nativeProps?: { headerConfig: { subtitle?: string } } },
  transcriptInset: 0,
}))
vi.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ sessionId: 'native-header' }),
  useRouter: () => ({ replace() {}, push() {}, canGoBack: () => false }),
}))
vi.mock('expo-router/stack', () => ({
  Stack: {
    Screen: ({ options }: { options: typeof header.options }) => {
      header.options = options
      return null
    },
    // The session menu goes to the native toolbar; this test reads only the header.
    Toolbar: Object.assign(() => null, {
      Button: () => null,
      Label: () => null,
      Menu: () => null,
      MenuAction: () => null,
    }),
  },
}))
vi.mock('expo-router/react-navigation', async () => ({
  HeaderHeightContext: (await import('react')).createContext(103),
}))
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 59, bottom: 34, left: 0, right: 0 }),
}))
vi.mock('../navigation/native-stack', async (original) => ({
  ...(await original<object>()),
  nativeSubtitleAvailable: true,
  transparentDetailHeader: true,
}))
vi.mock('../components/Screen', async () => import('../components/Screen.native'))
vi.mock('../components/SessionConversation', () => ({
  SessionConversation: ({ topInset }: { topInset: number }) => {
    header.transcriptInset = topInset
    return <div data-testid="header-transcript" />
  },
}))
vi.mock('../components/ActionSheet', () => ({ ActionSheet: () => null }))
const { SessionScreen } = await import('./SessionScreen')
afterEach(cleanup)

it('puts session provenance in the native subtitle and leaves the transcript under the scroll edge', async () => {
  const issueId = asIssueId('header-task')
  const view = await renderWithMobileStore(<SessionScreen />, {
    sessions: [
      {
        sessionId: asSessionId('native-header'),
        issueId,
        title: 'Agent',
        agentKind: 'claude-code',
        cwd: '/repo',
        status: 'live',
        archived: false,
        createdAt: '2026-11-13T10:00:00Z',
      } as SessionView,
    ],
    issues: [
      {
        id: issueId,
        repoPath: '/repo',
        prefix: 'PDM',
        seq: 148,
        title: 'Competitive comparison',
        stage: 'in_progress',
        priority: 2,
        archived: false,
        labels: [],
        deps: [],
        dependents: [],
        childCount: 0,
        childDoneCount: 0,
        needsHuman: false,
      } as unknown as IssueViewModel,
    ],
  })
  expect(await screen.findByTestId('header-transcript')).toBeTruthy()
  expect(header.options.unstable_nativeProps?.headerConfig.subtitle).toMatch(/PDM-148.*Claude Code/)
  expect(screen.queryByText(/PDM-148/)).toBeNull()
  expect(header.transcriptInset).toBe(103)
  const { live } = view.runtime
  expect(live.watchedIds('session.agentDetail')).toEqual(['native-header'])
  const value = { line: 'Read package.json', tasks: [] }
  act(() => live.applyTopic('session.agentDetail', 'native-header', knownReading(value, 1)))
  expect(header.options.unstable_nativeProps?.headerConfig.subtitle).toBe(value.line)
  act(() => live.applyTopic('session.agentDetail', 'native-header', undefined))
  expect(header.options.unstable_nativeProps?.headerConfig.subtitle).toMatch(/PDM-148.*Claude Code/)
  view.unmount()
  expect(live.watchedIds('session.agentDetail')).toEqual([])
})
