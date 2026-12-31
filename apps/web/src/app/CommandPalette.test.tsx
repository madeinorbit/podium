// @vitest-environment happy-dom
import '@/test-support/mock-pool-store-handle'
import '@/test-support/mock-pool-fixture'
import '@/test-support/mock-command-launch'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { issueSearch } from '@podium/client-graph/issue-search'
import type { SessionMeta, UnbrandIds } from '@podium/model'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeIssue } from '@/lib/test-issue'
import { syncPoolFixture } from '@/test-support/pool-fixture'

/**
 * THIS SUITE EXISTS BECAUSE OF THE SETTINGS TDZ (see SettingsView.tsx's own
 * note): a module-scope initialisation order bug there took the WHOLE shell
 * down, typechecked clean, and was invisible to every unit test because none of
 * them imported the module. POD-745 gave the palette three new module-level
 * dependencies — SettingsView's tab list, RepoScanFlow, and RightDock's panel
 * list — so something has to actually MOUNT it.
 *
 * It also pins the grouping the redesign is for: the resting palette must not
 * be a list of agents, and per-kind groups must not share one cap.
 */

const fixture = vi.hoisted(() => ({
  sessions: [] as SessionMeta[],
  issues: [] as ReturnType<typeof makeIssue>[],
  paneA: null as string | null,
  enabledFeatures: new Set<string>(),
  adminSections: [] as string[],
  hasMemoryFacts: false,
  store: {
    trpc: {
      settings: { get: { query: vi.fn(async () => ({})) } },
      issues: { searchNormalized: { query: vi.fn(async () => ({ hits: [], next: null })) } },
      sessions: { handoff: { mutate: vi.fn() } },
    },
    repos: [],
    machines: [],
    pins: { issues: [], repos: [], sessions: [] },
    markIssueRead: vi.fn(),
    markIssueUnread: vi.fn(),
    markSessionRead: vi.fn(),
    markSessionUnread: vi.fn(),
    openIssueId: null as string | null,
    setPane: vi.fn(),
    setView: vi.fn(),
    setSettingsTab: vi.fn(),
    setSelectedWorktree: vi.fn(),
    setSelectedIssueId: vi.fn(),
    setOpenIssueId: vi.fn(),
    selectedIssueId: null,
    setSnooze: vi.fn(),
    clearSnooze: vi.fn(),
    hibernateSession: vi.fn(),
    resurrectSession: vi.fn(),
    selectedWorktree: null,
    spawnDraftAgent: vi.fn(),
    paletteOpen: true,
    setPaletteOpen: vi.fn(),
    closeIssue: vi.fn(async () => {}),
    deferIssue: vi.fn(async () => {}),
    undeferIssue: vi.fn(async () => {}),
    updateIssue: vi.fn(async () => {}),
    deleteIssue: vi.fn(async () => {}),
    restoreIssue: vi.fn(async () => {}),
    setIssueLabels: vi.fn(async () => {}),
  },
}))

vi.mock('./store', async () => {
  const actual = await vi.importActual<typeof import('./store')>('./store')
  return {
    ...actual,
    readFixture: (selector: (store: unknown) => unknown) =>
      selector({
        ...fixture.store,
        issues: fixture.issues,
        sessions: fixture.sessions,
        paneA: fixture.paneA,
      }),
  }
})
vi.mock('@/features/settings/admin-viewer', () => ({
  useAdminSections: () => ({
    status: 'ready',
    sections: fixture.adminSections,
    capabilities: { hasMemoryFacts: fixture.hasMemoryFacts },
    retry: vi.fn(),
  }),
}))
vi.mock('@/lib/use-feature', () => ({
  useFeaturesState: () => ({
    flags: Array.from(fixture.enabledFeatures, (id) => ({ id, listed: true, enabled: true })),
  }),
  useFeature: (id: string) => fixture.enabledFeatures.has(id),
}))
vi.mock('@/lib/hooks/use-session-guard', () => ({
  useSessionGuard: () => ({ guardedDelete: vi.fn(), guardedEnd: vi.fn(), guardedArchive: vi.fn() }),
}))

import { CommandPalette } from './CommandPalette'

const styles = readFileSync(resolve(import.meta.dirname, '../styles.css'), 'utf8')

function makeSession(
  over: Partial<UnbrandIds<SessionMeta>> & { sessionId: string; activityAt?: string },
): SessionMeta {
  return {
    agentKind: 'claude-code',
    title: 'agent',
    cwd: '/repo/wt',
    status: 'live',
    createdAt: '2026-08-01T00:00:00.000Z',
    activityAt: '2026-08-01T00:00:00.000Z',
    origin: 'user',
    archived: false,
    readAt: null,
    unread: false,
    ...over,
  } as unknown as SessionMeta
}

const groups = (): string[] =>
  screen.getAllByRole('group').map((g) => g.getAttribute('aria-label') ?? '')

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  fixture.sessions = []
  fixture.issues = []
  fixture.paneA = null
  fixture.enabledFeatures.clear()
  fixture.hasMemoryFacts = false
  fixture.adminSections = []
  fixture.store.openIssueId = null
})

describe('CommandPalette', () => {
  it('uses an untransformed viewport stage to center the card', () => {
    render(<CommandPalette />)
    const stage = screen.getByLabelText('Command palette')
    const stageRule = styles.match(/\.cmdk-panel\s*\{(?<body>[^}]*)\}/)?.groups?.body
    const drop = styles.match(/@keyframes cmdk-drop\s*\{(?<body>[\s\S]*?)\n\}/)?.groups?.body

    expect(stage.classList).toContain('inset-0')
    expect(stage.classList).not.toContain('left-1/2')
    expect(stage.classList).not.toContain('-translate-x-1/2')
    expect(stage.classList).not.toContain('data-open:animate-in')
    expect(stageRule).toContain('align-items: center;')
    expect(styles).toContain('.cmdk-surface')
    // The drop may translate the card, never the stage that places it.
    expect(drop).toContain('translateY(-9px)')
    expect(drop).not.toContain('translateX(-50%)')
  })

  it('mounts — every module it pulls in initialises', () => {
    render(<CommandPalette />)
    expect(screen.getByLabelText('Command palette')).toBeTruthy()
    expect(screen.getByRole('combobox')).toBeTruthy()
  })

  it('rests on Recent and Actions, not on a list of agents', () => {
    fixture.sessions = [
      makeSession({ sessionId: 's1', name: 'older agent', activityAt: '2026-08-01T00:00:00Z' }),
      makeSession({ sessionId: 's2', name: 'newer agent', activityAt: '2026-08-09T00:00:00Z' }),
    ]
    fixture.issues = [makeIssue({ id: 'i1', title: 'Merge lock lease expiry' })]
    render(<CommandPalette />)

    expect(groups()).toEqual(['Recent', 'Actions'])
    // The raw indexes are answers to a query and are not offered before one.
    expect(groups()).not.toContain('Agents')
    expect(groups()).not.toContain('Tasks')

    const recent = screen.getByRole('group', { name: 'Recent' })
    const rows = within(recent).getAllByRole('option')
    // Most recently active first, and tasks share the group with agents.
    expect(rows[0]?.textContent).toContain('newer agent')
    expect(rows.some((r) => r.textContent?.includes('Merge lock lease expiry'))).toBe(true)
  })

  it('splits a query across per-kind groups so one kind cannot take the list', () => {
    fixture.sessions = [makeSession({ sessionId: 's1', name: 'login agent' })]
    fixture.issues = [
      makeIssue({ id: 'i1', title: 'login page polish' }),
      makeIssue({ id: 'i2', title: 'fix login bug' }),
    ]
    render(<CommandPalette />)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'login' } })

    const labels = groups()
    expect(labels).toContain('Tasks')
    expect(labels).toContain('Agents')
    expect(labels).not.toContain('Recent')
  })

  it('marks exactly one row as the thing Enter will run', () => {
    fixture.issues = [makeIssue({ id: 'i1', title: 'Merge lock lease expiry' })]
    render(<CommandPalette />)
    const selected = screen
      .getAllByRole('option')
      .filter((o) => o.getAttribute('aria-selected') === 'true')
    expect(selected).toHaveLength(1)
    expect(selected[0]?.dataset.active).toBe('true')
  })

  it('resets selection for a new query even when the ordered results are unchanged', () => {
    fixture.issues = [
      makeIssue({ id: 'i1', title: 'login page polish' }),
      makeIssue({ id: 'i2', title: 'login bug' }),
    ]
    render(<CommandPalette />)
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'l' } })
    const rows = screen.getAllByRole('option')
    const order = rows.map((row) => row.getAttribute('data-command-id'))
    fireEvent.mouseMove(screen.getByRole('option', { name: /login bug/ }))
    expect(rows[0]?.getAttribute('aria-selected')).toBe('false')

    fireEvent.change(input, { target: { value: 'L' } })

    const updated = screen.getAllByRole('option')
    expect(updated.map((row) => row.getAttribute('data-command-id'))).toEqual(order)
    expect(updated[0]?.getAttribute('aria-selected')).toBe('true')
    expect(input.getAttribute('aria-activedescendant')).toBe(updated[0]?.id)
  })

  it('resets selection when result identities change with the same query and count', () => {
    fixture.enabledFeatures.add('workflows')
    const mounted = render(<CommandPalette />)
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'go to' } })
    const order = screen.getAllByRole('option').map((row) => row.getAttribute('data-command-id'))
    fireEvent.mouseMove(screen.getByRole('option', { name: 'Go to Tasks' }))
    expect(screen.getByRole('option', { name: 'Go to Tasks' }).getAttribute('aria-selected')).toBe(
      'true',
    )

    fixture.enabledFeatures.delete('workflows')
    fixture.enabledFeatures.add('automations')
    mounted.rerender(<CommandPalette />)

    const updated = screen.getAllByRole('option')
    expect(input.getAttribute('value')).toBe('go to')
    expect(updated).toHaveLength(order.length)
    expect(updated.map((row) => row.getAttribute('data-command-id'))).not.toEqual(order)
    expect(screen.getByRole('option', { name: 'Go to Automations' })).toBeTruthy()
    expect(updated[0]?.getAttribute('aria-selected')).toBe('true')
    expect(input.getAttribute('aria-activedescendant')).toBe(updated[0]?.id)
  })

  it('teaches its own keys in the footer, and what Escape does right now', () => {
    render(<CommandPalette />)
    expect(screen.getByText('close')).toBeTruthy()
    expect(screen.getByText('run')).toBeTruthy()
  })

  /**
   * POD-1114. Closing from the palette used to be the ONE route that skipped
   * the guard: the same pick from the right-click menu or the issue page showed
   * what was still unresolved first. The dialog has to survive the palette
   * closing on execute, which is why it is a sibling of it and not inside it.
   */
  it('raises the close guard instead of closing the task outright', () => {
    fixture.issues = [
      makeIssue({ id: 'i1', title: 'Merge lock lease expiry', childCount: 3, childDoneCount: 1 }),
      makeIssue({ id: 'child-open-1', parentId: 'i1', stage: 'in_progress' }),
      makeIssue({ id: 'child-open-2', parentId: 'i1', stage: 'in_progress' }),
      makeIssue({ id: 'child-done', parentId: 'i1', stage: 'done' }),
    ]
    fixture.store.openIssueId = 'i1'
    render(<CommandPalette />)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'set status done' } })

    const row = screen
      .getAllByRole('option')
      .find((option) => option.textContent?.includes('Set status · Done'))
    if (!row) throw new Error('expected a status close row on the task')
    fireEvent.click(row)

    // Nothing has closed yet — the dialog is standing where the close was.
    expect(fixture.store.closeIssue).not.toHaveBeenCalled()
    expect(screen.getByText('This issue still needs attention')).toBeTruthy()
    expect(within(screen.getByTestId('issue-close-concerns')).getByText('2 open sub-tasks'))

    fireEvent.click(screen.getByRole('button', { name: 'Close anyway' }))
    expect(fixture.store.closeIssue).toHaveBeenCalledWith('i1', 'done')
  })

  // POD-1278: the guard is raised only when it has something to list. On a tidy
  // task the row behaves like every other palette command — it runs.
  it('closes a tidy task on the row press, with no guard in between', () => {
    fixture.issues = [makeIssue({ id: 'i1', title: 'Merge lock lease expiry' })]
    fixture.store.openIssueId = 'i1'
    render(<CommandPalette />)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'set status done' } })

    const row = screen
      .getAllByRole('option')
      .find((option) => option.textContent?.includes('Set status · Done'))
    if (!row) throw new Error('expected a status close row on the task')
    fireEvent.click(row)

    expect(fixture.store.closeIssue).toHaveBeenCalledWith('i1', 'done')
    expect(screen.queryByTestId('issue-close-concerns')).toBeNull()
    expect(screen.queryByText('Close this issue?')).toBeNull()
  })
})

describe('settings page commands', () => {
  it('offers neither Memory command on a channel without the lab until the member has facts', () => {
    const { rerender } = render(<CommandPalette />)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Memory' } })
    expect(screen.queryByText('Go to Memory')).toBeNull()
    expect(screen.queryByText('Settings · Memory')).toBeNull()
    fixture.hasMemoryFacts = true
    rerender(<CommandPalette />)
    expect(screen.getByText('Go to Memory')).toBeTruthy()
    expect(screen.getByText('Settings · Memory')).toBeTruthy()
  })

  it('has one entry per page, including Notifications without its old flag', () => {
    fixture.adminSections = ['people', 'access', 'machines', 'instance', 'audit']
    render(<CommandPalette />)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Settings ·' } })
    const entries = screen
      .getAllByRole('option')
      .filter((entry) => entry.textContent?.includes('Settings ·'))
    expect(entries).toHaveLength(13)
    expect(entries.map((entry) => entry.textContent).join(' ')).toContain('Credentials')
    expect(entries.map((entry) => entry.textContent).join(' ')).toContain('Audit log')
    fireEvent.click(entries.find((entry) => entry.textContent?.includes('Agents'))!)
    expect(fixture.store.setSettingsTab).toHaveBeenCalledWith('agents')
  })

  it('offers members Machines, Projects, Members and Updates, with no admin pages', () => {
    render(<CommandPalette />)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Settings ·' } })
    const entries = screen
      .getAllByRole('option')
      .filter((entry) => entry.textContent?.includes('Settings ·'))
    expect(entries).toHaveLength(9)
    const labels = entries.map((entry) => entry.textContent).join(' ')
    for (const label of ['Machines', 'Projects', 'Members', 'Updates'])
      expect(labels).toContain(label)
    for (const label of ['Access', 'Audit log', 'Privacy', 'Labs'])
      expect(labels).not.toContain(`Settings · ${label}`)
  })
})

describe('palette device/server issue identities', () => {
  it('finds an absent archived issue by its server body match and keeps the shared model', async () => {
    fixture.issues = [makeIssue({ id: 'local-search', title: 'Needle local' })]
    render(<CommandPalette />)
    const pool = syncPoolFixture({
      ...fixture.store,
      issues: fixture.issues,
      sessions: [],
      paneA: null,
    } as never)
    const remote = makeIssue({
      id: 'remote-search',
      title: 'Historical task',
      archived: true,
      stage: 'done',
      closedReason: 'done',
    })
    // The server answers the hit; the device installs its record (the loader's part).
    const query = vi.fn(async () => {
      pool.apply({
        type: 'update',
        rows: [{ kind: 'issue' as const, id: remote.id, value: remote }],
      })
      return { hits: [{ id: remote.id }], next: null }
    })
    issueSearch(pool).bind(query)
    const hold = vi.spyOn(pool.collections, 'holdRecords')
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'needle' } })
    expect(screen.getByText('Needle local')).toBeTruthy()
    expect(screen.queryByText('Historical task')).toBeNull()
    await waitFor(() => expect(screen.getByText('Historical task')).toBeTruthy())
    expect(query).toHaveBeenCalledWith({ text: 'needle' })
    expect(hold).toHaveBeenCalledWith('issue', [remote.id])
    expect(pool.issueObject(remote.id).title).toBe('Historical task')
    fireEvent.click(screen.getByRole('option', { name: /Historical task/ }))
    expect(fixture.store.setOpenIssueId).toHaveBeenCalledWith(remote.id)
    hold.mockRestore()
  })

  it('shows device matches when the server is unavailable', async () => {
    fixture.issues = [makeIssue({ id: 'local-search', title: 'Needle offline' })]
    render(<CommandPalette />)
    const pool = syncPoolFixture({
      ...fixture.store,
      issues: fixture.issues,
      sessions: [],
      paneA: null,
    } as never)
    const query = vi.fn(async () => {
      throw new Error('offline')
    })
    issueSearch(pool).bind(query)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'needle' } })
    expect(screen.getByText('Needle offline')).toBeTruthy()
    await waitFor(() => expect(query).toHaveBeenCalledTimes(1))
    expect(screen.getByText('Needle offline')).toBeTruthy()
  })
})
