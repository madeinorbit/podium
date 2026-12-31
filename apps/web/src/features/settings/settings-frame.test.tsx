import { ServerCapabilitiesContext } from '@podium/client-core/react/server-capabilities'
import type { SettingsPage } from '@podium/client-core/ui-state'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { lazy, Suspense, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cloudServer } from '@/test-support/auth-capabilities'
import { SETTINGS_PAGES, searchSettings } from './page-definitions'
import { Row, useSettingsPermitted } from './sections/shared'
import { SettingsPageSection } from './settings-anchors'
import { SettingsFrame, SettingsPageActions, useSettingsFrame } from './settings-frame'

const admin = {
  status: 'ready' as const,
  sections: ['people', 'access', 'machines', 'instance', 'audit'],
  capabilities: { addMachine: true },
  retry: vi.fn(),
}
afterEach(cleanup)

function PageActions() {
  const { openTakeover } = useSettingsFrame()
  return (
    <SettingsPageActions>
      <button
        type="button"
        onClick={() =>
          openTakeover({
            title: 'Add project',
            description: 'Choose a repository.',
            content: <input aria-label="Repository URL" />,
          })
        }
      >
        Add project
      </button>
    </SettingsPageActions>
  )
}

function Harness({
  onClose = vi.fn(),
  cloud = false,
  concertmaster = false,
}: {
  onClose?: () => void
  cloud?: boolean
  concertmaster?: boolean
}) {
  const [page, setPage] = useState<SettingsPage>('agents')
  return (
    <SettingsFrame
      page={page}
      availability={{ cloud, memory: concertmaster, concertmaster }}
      viewer={admin}
      onPageChange={(next) => setPage(next ?? 'agents')}
      onClose={onClose}
    >
      {page === 'projects' && (
        <>
          <PageActions />
          <SettingsPageSection id="workflow">
            <Row
              label="Default base branch"
              description="New tasks branch from this in repositories without their own base branch."
            >
              <input aria-label="Default base branch" />
            </Row>
          </SettingsPageSection>
        </>
      )}
    </SettingsFrame>
  )
}

function ManageState() {
  return (
    <p>{useSettingsPermitted('records.instancePreferences.edit') ? 'Can manage' : 'Read only'}</p>
  )
}

function OpensDetail() {
  const { openTakeover } = useSettingsFrame()
  return (
    <>
      <ManageState />
      <button
        type="button"
        onClick={() => openTakeover({ title: 'Project detail', content: <ManageState /> })}
      >
        Open project
      </button>
    </>
  )
}

describe('settings frame', () => {
  it('omits unavailable pages and rows from the rail and settings search', () => {
    render(<Harness />)
    expect.soft(screen.queryByText('Memory')).toBeNull()
    expect.soft(screen.queryByText('Cloud') === null).toBe(true)
    for (const label of [
      'Use the git logins of my machines in my sandboxes',
      'Provider order',
      'Plan and limits',
      'What a Concertmaster gets',
    ]) {
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: label } })
      expect.soft(screen.queryByText(label) === null, label).toBe(true)
    }
  })

  it('keeps enabled sandbox and Concertmaster controls searchable', () => {
    render(<Harness cloud concertmaster />)
    expect(screen.getByText('Cloud')).toBeTruthy()
    for (const label of [
      'Use the git logins of my machines in my sandboxes',
      'Provider order',
      'Plan and limits',
      'What a Concertmaster gets',
    ]) {
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: label } })
      expect(screen.getByText(label)).toBeTruthy()
    }
  })

  it('keeps hosted plan usage searchable', () => {
    render(
      <ServerCapabilitiesContext.Provider value={cloudServer}>
        <Harness />
      </ServerCapabilitiesContext.Provider>,
    )
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Plan and limits' } })
    expect(screen.getByText('Plan and limits')).toBeTruthy()
  })

  it.each([true, false])('matches search to the visible server controls (hosted %s)', (hosted) => {
    render(
      hosted ? (
        <ServerCapabilitiesContext.Provider value={cloudServer}>
          <Harness />
        </ServerCapabilitiesContext.Provider>
      ) : (
        <Harness />
      ),
    )
    const input = screen.getByRole('searchbox')
    for (const label of [
      'Podium address',
      'Require sign-in',
      'Server-to-server links',
      'Add a network',
      'Update channel',
      'Repair this installation',
    ]) {
      fireEvent.change(input, { target: { value: label } })
      expect(Boolean(screen.queryByText(label)), label).toBe(!hosted)
    }
    fireEvent.change(input, { target: { value: 'Signed in now' } })
    expect(screen.getByText('Signed in now')).toBeTruthy()
  })

  it('gives a page opened inside a page the same permissions as the page', () => {
    render(
      <SettingsFrame
        page="projects"
        viewer={admin}
        onPageChange={vi.fn()}
        onClose={vi.fn()}
        controls={{ permitted: { 'records.instancePreferences.edit': true } }}
      >
        <OpensDetail />
      </SettingsFrame>,
    )
    expect(screen.getByText('Can manage')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Open project' }))
    const detail = screen.getByRole('region', { name: 'Project detail' })
    expect(within(detail).getByText('Can manage')).toBeTruthy()
  })

  it('describes the member directory without promising admin actions to members', () => {
    render(
      <SettingsFrame
        page="members"
        viewer={{ ...admin, sections: [] }}
        onPageChange={vi.fn()}
        onClose={vi.fn()}
      >
        <p>Member directory</p>
      </SettingsFrame>,
    )
    expect(screen.getByText('People who can sign in to this workspace.')).toBeTruthy()
    expect(screen.queryByText(/Open someone to change their role/)).toBeNull()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'pending invites' } })
    expect(screen.queryByRole('button', { name: 'Pending invites Members' })).toBeNull()
    // Adding a machine of one's own is a member capability (POD-6883), not an admin action.
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'add a machine' } })
    expect(screen.getByRole('button', { name: 'Add a machine Machines' })).toBeTruthy()
  })

  it('searches row help and keywords across pages, then focuses and highlights the row once', async () => {
    render(<Harness />)
    const input = screen.getByRole('searchbox', { name: 'Search settings' })
    fireEvent.change(input, { target: { value: 'unless the project sets' } })
    expect(screen.getByRole('heading', { name: 'Results' })).toBeTruthy()
    const result = screen.getByRole('button', { name: 'Default base branch Projects' })
    fireEvent.click(result)
    await waitFor(() =>
      expect(document.activeElement?.id).toBe('settings-workflow-default-base-branch'),
    )
    const target = document.getElementById('settings-workflow-default-base-branch')!
    expect(target.classList.contains('settings-search-highlight')).toBe(true)
    fireEvent.animationEnd(target)
    expect(target.classList.contains('settings-search-highlight')).toBe(false)
    expect((input as HTMLInputElement).value).toBe('')
    expect(screen.getByRole('button', { name: 'Projects' }).getAttribute('aria-current')).toBe(
      'page',
    )
  })

  it('focuses search with slash and supports keyboard selection without closing the sheet', async () => {
    const close = vi.fn()
    render(<Harness onClose={close} />)
    fireEvent.keyDown(window, { key: '/' })
    const input = screen.getByRole('searchbox')
    await waitFor(() => expect(document.activeElement).toBe(input))
    fireEvent.change(input, { target: { value: 'base branch' } })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() =>
      expect(document.activeElement?.id).toBe('settings-workflow-default-base-branch'),
    )
    expect(close).not.toHaveBeenCalled()
  })

  it('places page actions in the header and replaces the pane with a takeover', async () => {
    const close = vi.fn()
    render(<Harness onClose={close} />)
    fireEvent.click(screen.getByRole('button', { name: 'Projects' }))
    const action = await screen.findByRole('button', { name: 'Add project' })
    expect(action.closest('.settings-page-header')).toBeTruthy()
    fireEvent.click(action)
    const flow = screen.getByRole('region', { name: 'Add project' })
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(screen.getByRole('textbox', { name: 'Repository URL' })).toBeTruthy()
    fireEvent.keyDown(within(flow).getByRole('heading', { name: 'Add project' }), { key: 'Escape' })
    expect(screen.queryByRole('region', { name: 'Add project' })).toBeNull()
    expect(close).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Add project' }))
    fireEvent.keyDown(screen.getByRole('button', { name: 'Close settings' }), { key: 'Escape' })
    expect(screen.queryByRole('region', { name: 'Add project' })).toBeNull()
    expect(close).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Add project' }))
    fireEvent.click(
      within(screen.getByRole('region', { name: 'Add project' })).getByRole('button', {
        name: 'Projects',
      }),
    )
    expect(screen.queryByRole('textbox', { name: 'Repository URL' })).toBeNull()
  })

  it('does not steal slash from an editor', async () => {
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Projects' }))
    const input = screen.getByRole('textbox', { name: 'Default base branch' })
    act(() => input.focus())
    fireEvent.keyDown(input, { key: '/' })
    expect(document.activeElement).toBe(input)
  })
})

describe('settings search catalog', () => {
  it.each([
    ['sign in claude', 'Subscription logins on your machines', 'settings-section-credentials'],
    ['add an api key', 'Your credentials', 'settings-section-credentials'],
    ['let someone run agents', 'Let someone run agents on a machine', 'settings-section-machines'],
    ['adopt an unowned machine', 'Adopt an unowned machine', 'settings-section-machines'],
    ['pending invites', 'Pending invites', 'settings-section-pending-invites'],
    ['fleet default channel', 'Update channel', 'settings-updates-update-channel'],
    ['running version', 'Podium', 'settings-updates-podium'],
    ['check now', 'Last checked', 'settings-updates-last-checked'],
    ['repair payload', 'Repair this installation', 'settings-updates-repair-this-installation'],
  ])('routes %s to its current Updates row', (query, label, targetId) => {
    expect(searchSettings(query, SETTINGS_PAGES)).toContainEqual(
      expect.objectContaining({ label, targetId }),
    )
  })

  it('indexes labels, help and keywords independently of the rendered page', () => {
    expect(
      searchSettings('garbage collection', SETTINGS_PAGES).some(
        (r) => r.label === 'When a closed task’s worktree is old',
      ),
    ).toBe(true)
    expect(
      searchSettings('run queue', SETTINGS_PAGES).some(
        (r) => r.label === 'Pause sooner when load is above',
      ),
    ).toBe(true)
    expect(searchSettings('ntfy topic', SETTINGS_PAGES).some((r) => r.label === 'ntfy topic')).toBe(
      true,
    )
    for (const page of SETTINGS_PAGES)
      expect(searchSettings(page.label, [page]).length).toBeGreaterThan(0)
  })
})

it('waits for a lazy page before revealing its search target', async () => {
  type PageModule = { default: () => React.JSX.Element }
  let resolvePage: (module: PageModule) => void = () => {
    throw new Error('Page resolver is not ready')
  }
  const pending = new Promise<PageModule>((resolve) => {
    resolvePage = resolve
  })
  const Content = lazy(() => pending)
  function LazyHarness() {
    const [page, setPage] = useState<SettingsPage>('agents')
    return (
      <SettingsFrame
        page={page}
        viewer={admin}
        onPageChange={(next) => setPage(next ?? 'agents')}
        onClose={vi.fn()}
      >
        {page === 'projects' && (
          <Suspense fallback={<p>Loading project controls…</p>}>
            <Content />
          </Suspense>
        )}
      </SettingsFrame>
    )
  }
  render(<LazyHarness />)
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'parent branch' } })
  fireEvent.click(screen.getByRole('button', { name: 'Default base branch Projects' }))
  expect(screen.getByText('Loading project controls…')).toBeTruthy()
  await act(async () =>
    resolvePage({
      default: () => (
        <SettingsPageSection id="workflow">
          <Row label="Default base branch">
            <input />
          </Row>
        </SettingsPageSection>
      ),
    }),
  )
  await waitFor(() =>
    expect(document.activeElement?.id).toBe('settings-workflow-default-base-branch'),
  )
})
