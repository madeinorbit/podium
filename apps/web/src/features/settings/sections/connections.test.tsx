import '@/test-support/mock-request-pool.test.fixture'
import { ServerCapabilitiesContext } from '@podium/client-core/react/server-capabilities'
import {
  type AssistantConnectionId,
  asAssistantConnectionId,
  asIssueId,
  asRepoId,
} from '@podium/model/browser'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useWorklistPool } from '@/app/store-worklist-pool'
import { makeIssue } from '@/lib/test-issue'
import { cloudServer } from '@/test-support/auth-capabilities'
import { SettingsFrame } from '../settings-frame'
import { ConnectionsSection } from './connections'
import type { Connection, ConnectionsApi } from './connections-view'

vi.mock('sonner', () => ({ toast: vi.fn() }))

const ADDRESS = 'https://api.example/assistant/mcp'
const HOUR = 60 * 60 * 1000
const at = (offset: number): string => new Date(Date.now() + offset).toISOString()
const PODIUM = asRepoId('repo-podium')
const SITE = asRepoId('repo-site')

const connection = (name: string, over: Partial<Connection> = {}): Connection => ({
  id: asAssistantConnectionId(`acn-${name}`),
  clientId: `client-${name}`,
  clientName: name,
  homeIssueId: asIssueId(`iss-${name}`),
  repos: null,
  agentProfileId: null,
  createdAt: '2026-10-28T09:00:00.000Z',
  lastUsedAt: null,
  signIn: { state: 'active', until: at(30 * 24 * HOUR) },
  ...over,
})

function fakeApi(initial: readonly Connection[]) {
  let rows = initial
  return {
    list: vi.fn(async () => ({
      connections: [...rows],
      repos: [
        { id: PODIUM, name: 'podium' },
        { id: SITE, name: 'site' },
      ],
    })),
    profiles: vi.fn(async () => [{ id: 'prof-review', name: 'Reviewer' }]),
    update: vi.fn(async ({ id, repos, agentProfile }: Parameters<ConnectionsApi['update']>[0]) => {
      const row = rows.find((each) => each.id === id)
      if (!row) throw new Error('unknown assistant connection')
      const next: Connection = {
        ...row,
        ...(repos === undefined ? {} : { repos: repos && [...repos] }),
        ...(agentProfile === undefined ? {} : { agentProfileId: agentProfile }),
      }
      rows = rows.map((each) => (each.id === id ? next : each))
      return next
    }),
    revoke: vi.fn(async ({ id }: { id: AssistantConnectionId }) => {
      rows = rows.filter((each) => each.id !== id)
    }),
  }
}

function open(api: ConnectionsApi) {
  const onOpenIssue = vi.fn()
  render(
    <ServerCapabilitiesContext.Provider value={{ ...cloudServer, assistantAddress: ADDRESS }}>
      <SettingsFrame
        page="connections"
        viewer={{ status: 'ready', sections: [], retry: vi.fn() }}
        onPageChange={vi.fn()}
        onClose={vi.fn()}
      >
        <ConnectionsSection api={api} onOpenIssue={onOpenIssue} />
      </SettingsFrame>
    </ServerCapabilitiesContext.Provider>,
  )
  return { onOpenIssue }
}

const rowOf = async (name: string) =>
  (await screen.findByText(name)).closest('[data-testid="assistant-connection"]') as HTMLElement
const detailOf = async (name: string) => {
  fireEvent.click(within(await rowOf(name)).getByRole('button', { name }))
  return within(await screen.findByRole('region', { name }))
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Settings → Connections', () => {
  it('gives the address to paste, also while nothing is connected', async () => {
    open(fakeApi([]))
    expect(await screen.findByText(/No assistants connected yet/)).toBeTruthy()
    expect((screen.getByRole('textbox', { name: 'Address' }) as HTMLInputElement).value).toBe(
      ADDRESS,
    )
  })

  it('says when each was last used and when it must be reconnected', async () => {
    open(
      fakeApi([
        connection('ChatGPT'),
        connection('Claude', { lastUsedAt: at(-2 * HOUR), repos: [SITE] }),
      ]),
    )
    expect((await rowOf('ChatGPT')).textContent).toContain('Not used yet')
    const claude = (await rowOf('Claude')).textContent
    expect(claude).toContain('Last used 2h ago')
    expect(claude).toMatch(/reconnect after .+ if unused/)
    expect(claude).toContain('site')
    expect(claude).not.toContain('Reconnect needed')
  })

  it('never shows a connection as working once its sign-in is over', async () => {
    open(
      fakeApi([
        connection('Claude', { signIn: { state: 'ended' }, lastUsedAt: at(-40 * 24 * HOUR) }),
        connection('Grok', { signIn: { state: 'active', until: at(-1000) } }),
      ]),
    )
    for (const name of ['Claude', 'Grok']) {
      const text = (await rowOf(name)).textContent
      expect(text).toContain('Reconnect needed')
      expect(text).not.toContain('if unused')
    }
    const detail = await detailOf('Claude')
    expect(detail.getByText(/Its sign-in has ended.*Connect it again from Claude/)).toBeTruthy()
  })

  it('limits the projects, remembers the choice, and keeps changes in order', async () => {
    const api = fakeApi([connection('ChatGPT')])
    open(api)
    const detail = await detailOf('ChatGPT')
    const id = asAssistantConnectionId('acn-ChatGPT')
    fireEvent.click(detail.getByRole('button', { name: 'Only some' }))
    const site = await detail.findByRole('switch', { name: 'site' })
    expect(api.update).toHaveBeenLastCalledWith({ id, repos: [PODIUM, SITE] })

    // Two switches at once: the second change starts from what the first one left.
    fireEvent.click(site)
    fireEvent.click(detail.getByRole('switch', { name: 'podium' }))
    await waitFor(() => expect(api.update).toHaveBeenLastCalledWith({ id, repos: [] }))
    expect(await detail.findByText(/can’t start tasks until you allow a project/)).toBeTruthy()

    fireEvent.click(await detail.findByRole('switch', { name: 'site' }))
    await waitFor(() => expect(api.update).toHaveBeenLastCalledWith({ id, repos: [SITE] }))
    fireEvent.click(detail.getByRole('button', { name: 'All' }))
    await waitFor(() => expect(api.update).toHaveBeenLastCalledWith({ id, repos: null }))
    await waitFor(() => expect(detail.queryByRole('switch', { name: 'site' })).toBeNull())
    fireEvent.click(detail.getByRole('button', { name: 'Only some' }))
    await waitFor(() => expect(api.update).toHaveBeenLastCalledWith({ id, repos: [SITE] }))
  })

  it('revokes only after a confirmation, and says why when it fails', async () => {
    const api = fakeApi([connection('ChatGPT'), connection('Claude')])
    open(api)
    const detail = await detailOf('ChatGPT')
    fireEvent.click(detail.getByRole('button', { name: 'Revoke…' }))
    expect(api.revoke).not.toHaveBeenCalled()
    api.revoke.mockRejectedValueOnce(new Error('server unreachable'))
    fireEvent.click(detail.getByRole('button', { name: 'Revoke ChatGPT' }))
    expect((await detail.findByRole('alert')).textContent).toContain('server unreachable')

    fireEvent.click(detail.getByRole('button', { name: 'Revoke ChatGPT' }))
    await waitFor(() => expect(screen.queryByText('ChatGPT')).toBeNull())
    expect(await rowOf('Claude')).toBeTruthy()
  })

  it('opens the task its tasks are filed under, and says when closing it paused the assistant', async () => {
    const task = (name: string, stage: string) => ({
      kind: 'issue' as const,
      id: `iss-${name}`,
      value: makeIssue({ id: `iss-${name}`, title: `${name} tasks`, stage } as never) as never,
    })
    // The mocked module hands out the test's one pool.
    useWorklistPool()?.apply({
      type: 'update',
      rows: [task('ChatGPT', 'backlog'), task('Claude', 'done')],
    })
    const { onOpenIssue } = open(fakeApi([connection('ChatGPT'), connection('Claude')]))
    expect((await rowOf('Claude')).textContent).toContain('Paused')
    expect((await rowOf('ChatGPT')).textContent).not.toContain('Paused')
    const detail = await detailOf('ChatGPT')
    fireEvent.click(detail.getByRole('button', { name: /ChatGPT tasks/ }))
    expect(onOpenIssue).toHaveBeenCalledWith('iss-ChatGPT')
  })

  it('reads again when the person comes back from the assistant’s window', async () => {
    const api = fakeApi([])
    open(api)
    await screen.findByText(/No assistants connected yet/)
    api.list.mockResolvedValueOnce({ connections: [connection('ChatGPT')], repos: [] })
    act(() => void window.dispatchEvent(new Event('focus')))
    expect(await rowOf('ChatGPT')).toBeTruthy()
  })

  it('says so when the list cannot load, and tries again', async () => {
    const api = fakeApi([connection('ChatGPT')])
    api.list.mockRejectedValueOnce(new Error('offline'))
    open(api)
    expect((await screen.findByRole('alert')).textContent).toContain('Couldn’t load')
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }))
    expect(await rowOf('ChatGPT')).toBeTruthy()
  })
})
