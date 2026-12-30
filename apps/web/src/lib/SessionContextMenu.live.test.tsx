import type { SessionView, SessionViewInput } from '@podium/client-core/session-values'
import type { MissionActionInputs } from '@podium/client-graph/mission-view'
import { asSessionId } from '@podium/model'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CloudContext } from '@/features/machines/cloud-place'
import { SessionContextMenu } from './SessionContextMenu'

const featureEnabled = vi.hoisted(() => ({ value: true }))
vi.mock('@/lib/use-feature', () => ({
  useFeature: () => featureEnabled.value,
}))

// Pool inputs are supplied by the caller. The action owner cannot read them.
const state: {
  repos: unknown[]
  machines: unknown[]
  issues: unknown[]
} = { repos: [], machines: [], issues: [] }

// A move is a `session.handoff` effect record (POD-6422): the action answers its id.
const handoffSession = vi.fn(async () => 'eff_handoff')

vi.mock('@podium/client-core/react', async () => {
  const { fixtureRuntimeHooks } = await import('@podium/client-core/test-support/command-hooks')
  return {
    ...fixtureRuntimeHooks(() => ({
      access: {
        setPinned: vi.fn(),
        setSnooze: vi.fn(),
        clearSnooze: vi.fn(),
        hibernateSession: vi.fn(),
        resurrectSession: vi.fn(),
        markSessionRead: vi.fn(),
        markSessionUnread: vi.fn(),
        handoffSession,
        get repos() {
          throw new Error('Menu read legacy repositories')
        },
        get machines() {
          throw new Error('Menu read legacy machines')
        },
        get issues() {
          throw new Error('Menu read legacy issues')
        },
      },
    })),
  }
})
vi.mock('@/app/store', () => ({
  readFixture: () => {
    throw new Error('Menu subscribed to the old store')
  },
}))
vi.mock('@/lib/hooks/use-session-guard', () => ({
  useSessionGuard: () => ({ guardedDelete: vi.fn(), guardedEnd: vi.fn(), guardedArchive: vi.fn() }),
}))

const LUD = 'ludovico'
const MAC = 'mac'
// `reposToViews` derives the worktree list from the wire shape, so the test feeds
// the wire shape the client actually receives rather than a hand-built RepoView.
const repoWire = (machineId: string, path: string, worktrees: string[]) => ({
  path,
  kind: 'repository' as const,
  originUrl: 'git@github.com:madeinorbit/podium.git',
  repoId: 'repo_36de69e6',
  machineId,
  worktrees: worktrees.map((w) => ({ path: w, branch: 'issue/779' })),
})
const machine = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: id,
  hostname: id,
  online: true,
  serviceAssignment: { server: false, agentExecution: true },
  availability: { epoch: 'boot-1', server: false, daemon: true, supervisor: true },
  inventory: { agents: [{ kind: 'claude-code', installed: true, login: { state: 'in' } }] },
  ...over,
})

function meta(over: Partial<SessionViewInput> = {}): SessionView {
  return {
    sessionId: asSessionId('s'),
    agentKind: 'claude-code',
    title: 't',
    cwd: '/Users/mw/Source/other/podium/.worktrees/issue-779',
    machineId: MAC,
    status: 'live',
    resumable: true,
    createdAt: '2026-07-01T00:00:00.000Z',
    lastActiveAt: '2026-07-17T00:00:00.000Z',
    origin: { kind: 'spawn' },
    archived: false,
    readAt: null,
    unread: false,
    ...over,
  } as SessionView
}

function open(session: SessionView = meta(), cloud = false, providers = false): void {
  render(
    <CloudContext.Provider
      value={{
        last: {},
        remember: vi.fn(),
        capabilities: {
          enabled: cloud,
          sizes: ['medium'],
          providers: providers
            ? [
                { id: 'one', name: 'First', state: 'connected', sizes: ['medium'] },
                { id: 'two', name: 'Second', state: 'at-capacity', sizes: ['medium'] },
              ]
            : [],
        },
      }}
    >
      <SessionContextMenu
        session={session}
        anchor={{ x: 10, y: 10 }}
        onClose={vi.fn()}
        onRename={vi.fn()}
        poolInputs={{
          repos: state.repos as MissionActionInputs['repos'],
          machines: state.machines as MissionActionInputs['machines'],
          issue: (state.issues as MissionActionInputs['issues']).find(
            (issue) => issue.id === session.issueId,
          ),
        }}
      />
    </CloudContext.Provider>,
  )
}

/** The Handoff row, whatever its state, when the feature is enabled (POD-821). */
const handoffItem = (): HTMLElement =>
  screen.getByRole('menuitem', { name: /Handoff/ }) as HTMLElement

afterEach(() => {
  cleanup()
  handoffSession.mockClear()
  featureEnabled.value = true
  state.repos = []
  state.machines = []
  state.issues = []
})

describe('SessionContextMenu handoff (POD-821)', () => {
  it('sends the selected provider with a cloud move', () => {
    const cwd = '/repo/.worktrees/change'
    state.repos = [repoWire(MAC, '/repo', [cwd])]
    state.machines = [machine(MAC)]
    open(meta({ cwd }), true, true)
    fireEvent.click(handoffItem())
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'two' } })
    fireEvent.click(screen.getByRole('menuitem', { name: /^Cloud/ }))
    expect(handoffSession).toHaveBeenCalledWith(asSessionId('s'), 'cloud', {
      provider: 'two',
      size: 'medium',
    })
  })

  it('moves a worktree to Cloud even when there is no second machine', () => {
    const cwd = '/repo/.worktrees/change'
    state.repos = [repoWire(MAC, '/repo', [cwd])]
    state.machines = [machine(MAC)]
    open(meta({ cwd }), true)
    fireEvent.click(handoffItem())
    fireEvent.click(screen.getByRole('menuitem', { name: /^Cloud/ }))
    expect(handoffSession).toHaveBeenCalledWith(asSessionId('s'), 'cloud')
  })

  it('says why a repository whose origin is a folder cannot go to Cloud', () => {
    const cwd = '/repo'
    state.repos = [{ ...repoWire(MAC, cwd, []), originUrl: '/srv/mirrors/podium.git' }]
    state.machines = [machine(MAC)]
    open(meta({ cwd }), true)
    fireEvent.click(handoffItem())
    const cloud = screen.getByRole('menuitem', { name: /^Cloud/ }) as HTMLButtonElement
    expect(cloud.disabled).toBe(true)
    expect(cloud.textContent).toContain('no clone URL for repo')
  })

  it('hides handoff while the feature is disabled', () => {
    featureEnabled.value = false
    open()
    expect(screen.queryByRole('menuitem', { name: /Handoff/ })).toBeNull()
  })

  it('offers the machine that can take the session, and hands off on click', () => {
    state.repos = [
      repoWire(MAC, '/Users/mw/Source/other/podium', [
        '/Users/mw/Source/other/podium/.worktrees/issue-779',
      ]),
      repoWire(LUD, '/home/mgw/src/other/podium', []),
    ]
    state.machines = [machine(MAC), machine(LUD)]
    open()
    fireEvent.click(handoffItem())
    fireEvent.click(screen.getByRole('menuitem', { name: LUD }))
    expect(handoffSession).toHaveBeenCalledWith(asSessionId('s'), LUD)
  })

  it('still shows Handoff — with the reason — when the session cannot move at all', () => {
    // A shell session: no repos needed, the harness alone blocks it.
    open(meta({ agentKind: 'shell' }))
    const item = handoffItem()
    expect(item).toBeTruthy()
    expect((item as HTMLButtonElement).disabled).toBe(true)
    expect(item.textContent).toContain("Shell sessions can't be handed off")
  })

  it('offers the move from the project folder, and names the reason outside every repository', () => {
    state.repos = [
      repoWire(MAC, '/Users/mw/Source/other/podium', []),
      repoWire(LUD, '/home/mgw/podium', []),
    ]
    state.machines = [machine(MAC), machine(LUD)]
    open(meta({ cwd: '/Users/mw/Source/other/podium' }))
    fireEvent.click(handoffItem())
    fireEvent.click(screen.getByRole('menuitem', { name: LUD }))
    expect(handoffSession).toHaveBeenCalledWith(asSessionId('s'), LUD)
    cleanup()
    open(meta({ cwd: '/tmp/scratch' }))
    expect(handoffItem().textContent).toContain("Its folder isn't in a repository")
  })

  it('lists an ineligible machine with why it cannot take the session, not as a target', () => {
    state.repos = [
      repoWire(MAC, '/Users/mw/Source/other/podium', [
        '/Users/mw/Source/other/podium/.worktrees/issue-779',
      ]),
      repoWire(LUD, '/home/mgw/src/other/podium', []),
    ]
    state.machines = [machine(MAC), machine(LUD, { online: false })]
    open()
    fireEvent.click(handoffItem())
    const row = screen.getByRole('menuitem', { name: /ludovico/ })
    expect(row.textContent).toContain('offline')
    expect((row as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(row)
    expect(handoffSession).not.toHaveBeenCalled()
  })

  it('says so when no other machine has the repo', () => {
    state.repos = [
      repoWire(MAC, '/Users/mw/Source/other/podium', [
        '/Users/mw/Source/other/podium/.worktrees/issue-779',
      ]),
    ]
    state.machines = [machine(MAC)]
    open()
    fireEvent.click(handoffItem())
    expect(screen.getByText('No other machine has this repo')).toBeTruthy()
  })
})
