/** The phone's shell: the server's one shell per person and folder (POD-9209). */

import { type SessionFixture as SessionView, storedSession } from '@podium/client-core/demo'
import type { IssueViewModel } from '@podium/client-core/replica'
import { asIssueId, asMachineId, asSessionId, type MachineWire } from '@podium/model'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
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
const { IssueShellScreen, SessionShellScreen } = await import('./ShellScreen')

const row = (id: string, patch: Partial<SessionView> = {}): SessionView =>
  ({
    sessionId: asSessionId(id),
    agentKind: 'claude-code',
    title: 'Agent',
    cwd: '/src/podium/.worktrees/scanner',
    machineId: asMachineId('m1'),
    status: 'live',
    archived: false,
    createdAt: '2026-12-24T10:00:00Z',
    activityAt: '2026-12-24T10:00:00Z',
    origin: { kind: 'spawn' },
    ...patch,
  }) as SessionView
const agent = row('agent', { issueId: asIssueId('task') })
const shell = (status: SessionView['status'], id = 'shell') =>
  storedSession(row(id, { agentKind: 'shell', title: 'Shell', status }))
const machine = (online: boolean) =>
  ({
    id: asMachineId('m1'),
    name: 'Desk',
    hostname: 'desk',
    online,
    availability: { epoch: 'boot-1', server: false, daemon: online, supervisor: online },
    lastSeenAt: '2026-12-24T10:00:00Z',
  }) as unknown as MachineWire
const task = {
  id: asIssueId('task'),
  repoPath: '/src/podium',
  prefix: 'POD',
  seq: 7,
  title: 'Scanner',
  stage: 'in_progress',
  priority: 2,
  archived: false,
  labels: [],
  deps: [],
  dependents: [],
  childCount: 0,
  childDoneCount: 0,
  needsHuman: false,
  worktreePath: '/src/podium/.worktrees/scanner',
  machineId: asMachineId('m1'),
} as unknown as IssueViewModel

const applied = (sessionId: string) => ({
  outcome: 'applied',
  result: { sessionId, created: true },
  receipt: { feedId: 'feed', epoch: 'epoch', seq: 1 },
  replayed: false,
})
const submit = vi.fn()
const api = { sync: { submit: { mutate: submit } } }

beforeEach(() => {
  vi.clearAllMocks()
  submit.mockReset()
  route.canGoBack = true
  route.params = { sessionId: 'agent' }
})
afterEach(cleanup)

it("opens the folder's shell once the server names it and it runs", async () => {
  submit.mockResolvedValue(applied('shell'))
  const { replica } = await renderWithMobileStore(<SessionShellScreen />, {
    sessions: [agent],
    issues: [task],
    machines: [machine(true)],
    api,
  })
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        command: 'shells.forWorktree',
        input: { worktreePath: '/src/podium/.worktrees/scanner', machineId: 'm1' },
      }),
    ),
  )
  await screen.findByText('Starting shell…')

  // A starting shell has no process yet: an attach now would land on nothing.
  await act(async () => replica.applyChanges('sessions', [shell('starting')], []))
  expect(screen.queryByTestId('pane')).toBeNull()
  await act(async () => replica.applyChanges('sessions', [shell('live')], []))
  expect((await screen.findByTestId('pane')).textContent).toBe('shell')
  expect(screen.getByText('scanner · Desk')).toBeTruthy()
  expect(submit).toHaveBeenCalledTimes(1)
})

it("opens the shell of a task's own worktree", async () => {
  route.params = { issueId: 'task' }
  submit.mockResolvedValue(applied('shell'))
  await renderWithMobileStore(<IssueShellScreen />, {
    sessions: [shell('live')],
    issues: [task],
    machines: [machine(true)],
    api,
  })
  expect((await screen.findByTestId('pane')).textContent).toBe('shell')
  expect(submit.mock.calls[0]?.[0].input).toEqual({
    worktreePath: '/src/podium/.worktrees/scanner',
    machineId: 'm1',
  })
})

it('offers a new shell when this one ends', async () => {
  submit.mockResolvedValueOnce(applied('shell')).mockResolvedValueOnce(applied('next'))
  const { replica } = await renderWithMobileStore(<SessionShellScreen />, {
    sessions: [agent, shell('live')],
    machines: [machine(true)],
    api,
  })
  await screen.findByTestId('pane')
  await act(async () => replica.applyChanges('sessions', [shell('exited')], []))
  await screen.findByText('This shell has ended')
  expect(submit).toHaveBeenCalledTimes(1)

  await act(async () => replica.applyChanges('sessions', [shell('live', 'next')], []))
  fireEvent.click(screen.getByRole('button', { name: 'Start a new shell' }))
  expect((await screen.findByTestId('pane')).textContent).toBe('next')
  expect(submit).toHaveBeenCalledTimes(2)
})

it('says why a shell did not start and tries again', async () => {
  submit
    .mockResolvedValueOnce({
      outcome: 'rejected',
      refusal: { kind: 'unauthorized', message: 'machine use denied' },
    })
    .mockResolvedValueOnce(applied('shell'))
  await renderWithMobileStore(<SessionShellScreen />, {
    sessions: [agent, shell('live')],
    machines: [machine(true)],
    api,
  })
  await screen.findByText('machine use denied.')
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  await screen.findByTestId('pane')
})

it('names an offline machine while its shell waits, and wakes a parked shell in place', async () => {
  submit.mockResolvedValue(applied('shell'))
  const { replica, setMachines } = await renderWithMobileStore(<SessionShellScreen />, {
    sessions: [agent],
    machines: [machine(false)],
    api,
  })
  await screen.findByText('Desk is offline')
  await act(async () => setMachines([machine(true)]))
  await screen.findByText('Starting shell…')
  await act(async () => replica.applyChanges('sessions', [shell('hibernated')], []))
  expect(await screen.findByRole('button', { name: 'Resume shell' })).toBeTruthy()
  expect(screen.queryByTestId('pane')).toBeNull()
  expect(submit).toHaveBeenCalledTimes(1)
})

it('goes back to its session when nothing is behind it', async () => {
  route.canGoBack = false
  submit.mockResolvedValue(applied('shell'))
  await renderWithMobileStore(<SessionShellScreen />, { sessions: [agent], api })
  fireEvent.click(screen.getByRole('button', { name: /back/i }))
  expect(route.replace).toHaveBeenCalledWith('/session/agent')
})

it('says why a shell that ended never opened', async () => {
  submit.mockResolvedValue(applied('shell'))
  const failed = { ...shell('exited'), spawnFailure: 'No such directory: /src/podium' }
  await renderWithMobileStore(<SessionShellScreen />, {
    sessions: [agent, failed],
    machines: [machine(true)],
    api,
  })
  await screen.findByText('The shell did not open')
  expect(screen.getByText('No such directory: /src/podium.')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  expect(screen.queryByText('This shell has ended')).toBeNull()
})

it('goes to the full address when a short id names the session', async () => {
  route.params = { sessionId: '214a3887' }
  const query = vi.fn().mockResolvedValue({ kind: 'session', sessionId: 'agent' })
  await renderWithMobileStore(<SessionShellScreen />, {
    sessions: [agent],
    api: { ...api, sessions: { resolve: { query } } },
  })
  await waitFor(() => expect(route.replace).toHaveBeenCalledWith('/session/agent/shell'))
  expect(query).toHaveBeenCalledWith({ identifier: '214a3887' })
  expect(submit).not.toHaveBeenCalled()
})

it('says so when no session matches the address, and leads to Work', async () => {
  route.params = { sessionId: 'deadbeef' }
  const query = vi.fn().mockResolvedValue({ kind: 'absent' })
  await renderWithMobileStore(<SessionShellScreen />, {
    api: { ...api, sessions: { resolve: { query } } },
  })
  await screen.findByText('Session not found')
  fireEvent.click(screen.getByRole('button', { name: 'Go to Work' }))
  expect(route.replace).toHaveBeenCalledWith('/work')
})

it('offers a new shell when this one is closed elsewhere', async () => {
  submit.mockResolvedValue(applied('shell'))
  const { replica } = await renderWithMobileStore(<SessionShellScreen />, {
    sessions: [agent, shell('live')],
    machines: [machine(true)],
    api,
  })
  await screen.findByTestId('pane')
  await act(async () => replica.applyChanges('sessions', [], ['shell']))
  await screen.findByText('This shell has ended')
  expect(screen.getByRole('button', { name: 'Start a new shell' })).toBeTruthy()
})
