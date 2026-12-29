import '@/test-support/mock-request-pool.test.fixture'
import { ServerCapabilitiesContext } from '@podium/client-core/react/server-capabilities'
import {
  type AssistantConnectionId,
  asAssistantConnectionId,
  asMachineId,
  asRepoId,
} from '@podium/model/browser'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cloudServer } from '@/test-support/auth-capabilities'
import { SettingsFrame } from '../settings-frame'
import type { AlertsChange, ConnectionAlerts } from './connection-alerts-view'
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
  name,
  clientName: name,
  repos: null,
  agentProfileId: null,
  defaults: { machine: null, agent: null, model: null, effort: null },
  createdAt: '2026-10-28T09:00:00.000Z',
  lastUsedAt: null,
  allTasks: false,
  paused: false,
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
    choices: vi.fn(async () => [
      {
        id: asMachineId('m-desk'),
        name: 'desk',
        online: true,
        agents: [{ id: 'codex', name: 'Codex', models: [] }],
      },
    ]),
    update: vi.fn(
      async ({
        id,
        name,
        repos,
        agentProfile,
        defaults,
        allTasks,
        paused,
      }: Parameters<ConnectionsApi['update']>[0]) => {
        const row = rows.find((each) => each.id === id)
        if (!row) throw new Error('unknown assistant connection')
        const next: Connection = {
          ...row,
          ...(name === undefined ? {} : { name: name?.trim() || row.clientName }),
          ...(repos === undefined ? {} : { repos: repos && [...repos] }),
          ...(agentProfile === undefined ? {} : { agentProfileId: agentProfile }),
          ...(defaults === null
            ? { defaults: { machine: null, agent: null, model: null, effort: null } }
            : {}),
          ...(allTasks === undefined ? {} : { allTasks }),
          ...(paused === undefined ? {} : { paused }),
        }
        rows = rows.map((each) => (each.id === id ? next : each))
        return next
      },
    ),
    revoke: vi.fn(async ({ id }: { id: AssistantConnectionId }) => {
      rows = rows.filter((each) => each.id !== id)
    }),
  }
}

function open(api: ConnectionsApi) {
  render(
    <ServerCapabilitiesContext.Provider value={{ ...cloudServer, assistantAddress: ADDRESS }}>
      <SettingsFrame
        page="connections"
        viewer={{ status: 'ready', sections: [], retry: vi.fn() }}
        onPageChange={vi.fn()}
        onClose={vi.fn()}
      >
        <ConnectionsSection api={api} />
      </SettingsFrame>
    </ServerCapabilitiesContext.Provider>,
  )
}

const rowOf = async (name: string) =>
  (await screen.findByText(name)).closest('[data-testid="assistant-connection"]') as HTMLElement
const detailOf = async (name: string) => {
  fireEvent.click(within(await rowOf(name)).getByRole('button', { name }))
  return within(await screen.findByRole('region', { name }))
}

afterEach(cleanup)

describe('Settings → Connections', () => {
  it('gives the address to paste, also while nothing is connected', async () => {
    open(fakeApi([]))
    expect(await screen.findByText(/No assistants connected yet/)).toBeTruthy()
    expect((screen.getByRole('textbox', { name: 'Address' }) as HTMLInputElement).value).toBe(
      ADDRESS,
    )
  })

  it('calls it by the person’s name for it, with the registered one beside it', async () => {
    const api = fakeApi([connection('Cursor')])
    open(api)
    expect((await rowOf('Cursor')).textContent).not.toContain('Registered as')
    const detail = await detailOf('Cursor')
    const field = detail.getByRole('textbox', { name: 'Name' })
    expect(detail.getByText(/It registered as Cursor/)).toBeTruthy()
    fireEvent.change(field, { target: { value: 'Grok bot' } })
    fireEvent.blur(field)
    const id = asAssistantConnectionId('acn-Cursor')
    await waitFor(() => expect(api.update).toHaveBeenLastCalledWith({ id, name: 'Grok bot' }))
    // The open pane is titled with it at once.
    const renamed = within(await screen.findByRole('region', { name: 'Grok bot' }))
    expect(renamed.getByText('Pause Grok bot')).toBeTruthy()
    expect(renamed.getByText(/It registered as Cursor/)).toBeTruthy()
    cleanup()
    open(api)
    expect((await rowOf('Grok bot')).textContent).toContain('Registered as Cursor')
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
    expect(
      await detail.findByText(/can’t see or start tasks until you allow a project/),
    ).toBeTruthy()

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

  it('widens an assistant from the tasks it started to all of them, and back', async () => {
    const api = fakeApi([connection('ChatGPT')])
    open(api)
    const detail = await detailOf('ChatGPT')
    const id = asAssistantConnectionId('acn-ChatGPT')
    expect(
      detail.getByText(
        /only the tasks it started and read their conversations.*goes to the company behind it/,
      ),
    ).toBeTruthy()
    fireEvent.click(detail.getByRole('button', { name: 'All my tasks' }))
    await waitFor(() => expect(api.update).toHaveBeenLastCalledWith({ id, allTasks: true }))
    expect(
      await detail.findByText(
        /all your tasks in this workspace and read.*goes to the company behind it/,
      ),
    ).toBeTruthy()
    fireEvent.click(detail.getByRole('button', { name: 'Only tasks it started' }))
    await waitFor(() => expect(api.update).toHaveBeenLastCalledWith({ id, allTasks: false }))
  })

  it('says what it remembers in plain words, and forgets it', async () => {
    const defaults = {
      machine: { id: 'm-desk', name: 'desk' },
      agent: { id: 'codex', name: 'Codex' },
      model: { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra' },
      effort: 'high',
    }
    const api = fakeApi([connection('Grok', { defaults })])
    open(api)
    const words = 'GPT-6.3-Astra (Codex), effort high, on desk'
    expect((await rowOf('Grok')).textContent).toContain(`Uses ${words}`)
    const detail = await detailOf('Grok')
    expect(detail.getByText(/Grok uses GPT-6.3-Astra \(Codex\)/)).toBeTruthy()
    expect(detail.getByRole('combobox', { name: 'Machine' }).textContent).toContain('desk')
    fireEvent.click(detail.getByRole('button', { name: 'Forget all' }))
    const id = asAssistantConnectionId('acn-Grok')
    await waitFor(() => expect(api.update).toHaveBeenLastCalledWith({ id, defaults: null }))
    expect(await detail.findByText(/Nothing yet\. Tell Grok/)).toBeTruthy()
  })

  it('pauses and resumes one assistant, and the list says which is paused', async () => {
    const api = fakeApi([connection('ChatGPT'), connection('Claude', { paused: true })])
    open(api)
    expect((await rowOf('Claude')).textContent).toContain('Paused')
    expect((await rowOf('ChatGPT')).textContent).not.toContain('Paused')
    const detail = await detailOf('ChatGPT')
    const id = asAssistantConnectionId('acn-ChatGPT')
    const pause = detail.getByRole('switch', { name: 'Pause ChatGPT' })
    fireEvent.click(pause)
    await waitFor(() => expect(api.update).toHaveBeenLastCalledWith({ id, paused: true }))
    expect(await detail.findByText(/is refused until you resume it/)).toBeTruthy()
    fireEvent.click(pause)
    await waitFor(() => expect(api.update).toHaveBeenLastCalledWith({ id, paused: false }))
    expect(await detail.findByText(/is refused while paused/)).toBeTruthy()
  })

  it('sets where it is told about its tasks, tests that, and never shows the key', async () => {
    const id = asAssistantConnectionId('acn-Grok')
    let alerts: ConnectionAlerts = {
      available: true,
      on: false,
      url: null,
      hasKey: false,
      stopped: null,
      last: null,
    }
    const change = vi.fn(async (_id: AssistantConnectionId, { key, ...rest }: AlertsChange) => {
      alerts = { ...alerts, ...rest, ...(key === undefined ? {} : { hasKey: key !== null }) }
      return alerts
    })
    const test = vi.fn(async () => {
      const result = 'The server refused the key (401).'
      alerts = { ...alerts, last: { at: at(0), ok: false, result } }
    })
    open({ ...fakeApi([connection('Grok')]), alerts: { read: async () => alerts, change, test } })
    const detail = await detailOf('Grok')
    const address = await detail.findByRole('textbox', { name: 'Webhook address' })
    expect(detail.queryByRole('switch', { name: 'Tell Grok' })).toBeNull()
    fireEvent.change(address, { target: { value: 'https://hooks.example/1' } })
    fireEvent.blur(address)
    fireEvent.click(await detail.findByRole('switch', { name: 'Tell Grok' }))
    await waitFor(() => expect(change).toHaveBeenLastCalledWith(id, { on: true }))
    expect(change).toHaveBeenCalledWith(id, { url: 'https://hooks.example/1' })

    fireEvent.click(detail.getByRole('button', { name: 'Send a test' }))
    expect(await detail.findByText(/refused the key/, {}, { timeout: 4_000 })).toBeTruthy()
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
