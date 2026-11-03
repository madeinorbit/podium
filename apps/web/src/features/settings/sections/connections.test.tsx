import '@/test-support/mock-request-pool.test.fixture'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ASSISTANT_DOCS_URL,
  type AssistantConnectionsApi,
  type ConnectionRow,
  ConnectionsSection,
} from './connections'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const CHATGPT = {
  id: 'acn_chatgpt',
  clientId: 'client-chatgpt',
  clientName: 'ChatGPT',
  homeIssueId: 'iss_home_chatgpt',
  repos: null,
  agentProfileId: null,
  createdAt: '2026-10-28T09:00:00.000Z',
  lastUsedAt: null,
} as unknown as ConnectionRow

const CLAUDE = {
  ...CHATGPT,
  id: 'acn_claude',
  clientId: 'client-claude',
  clientName: 'Claude',
  homeIssueId: 'iss_home_claude',
  repos: ['/repo/site'],
  agentProfileId: 'prof_reviewer',
  lastUsedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
} as unknown as ConnectionRow

const REPOS = ['/repo/podium', '/repo/site']
const PROFILES = [{ id: 'prof_reviewer', name: 'reviewer' }]

function fakeApi(initial: ConnectionRow[]) {
  let rows = initial
  const api = {
    list: vi.fn(async () => ({ connections: rows, repoPaths: REPOS })),
    profiles: vi.fn(async () => PROFILES),
    update: vi.fn(async (input: Parameters<AssistantConnectionsApi['update']>[0]) => {
      rows = rows.map((row) =>
        row.id === input.id
          ? ({
              ...row,
              ...(input.repos !== undefined ? { repos: input.repos } : {}),
              ...(input.agentProfile !== undefined ? { agentProfileId: input.agentProfile } : {}),
            } as ConnectionRow)
          : row,
      )
      return {}
    }),
    revoke: vi.fn(async (input: { id: string }) => {
      rows = rows.filter((row) => row.id !== input.id)
      return {}
    }),
  } satisfies AssistantConnectionsApi
  return api as typeof api & AssistantConnectionsApi
}

function renderSection(api: AssistantConnectionsApi) {
  const onOpenIssue = vi.fn()
  render(<ConnectionsSection api={api} onOpenIssue={onOpenIssue} />)
  return { onOpenIssue }
}

const rowOf = async (name: string) =>
  (await screen.findByText(name)).closest('[data-testid="assistant-connection"]') as HTMLElement

function choose(trigger: HTMLElement, name: string) {
  fireEvent.click(trigger)
  const option = screen.getByRole('option', { name })
  fireEvent.pointerDown(option)
  fireEvent.pointerUp(option)
  fireEvent.click(option)
}

describe('Settings → Connections', () => {
  it('lists each connection: name, connected since, last used, its policy, and a link to its home issue', async () => {
    const api = fakeApi([CHATGPT, CLAUDE])
    const { onOpenIssue } = renderSection(api)

    const chatgpt = await rowOf('ChatGPT')
    expect(chatgpt.textContent).toContain('Connected')
    expect(chatgpt.textContent).toContain('not used yet')
    expect(chatgpt.textContent).toContain('All repos · Your default profile')

    const claude = await rowOf('Claude')
    expect(claude.textContent).toContain('last used 2h ago')
    expect(claude.textContent).toContain('site · reviewer')

    fireEvent.click(within(claude).getByTestId('connection-home-issue'))
    expect(onOpenIssue).toHaveBeenCalledWith('iss_home_claude')
  })

  it('shows the empty state with a pointer to the docs', async () => {
    renderSection(fakeApi([]))
    expect(await screen.findByText('No assistants connected')).toBeTruthy()
    const link = screen.getByRole('link', { name: /How to connect an assistant/ })
    expect(link.getAttribute('href')).toBe(ASSISTANT_DOCS_URL)
    expect(link.getAttribute('target')).toBe('_blank')
  })

  it('says so when the list cannot load, and tries again', async () => {
    const api = fakeApi([CHATGPT])
    api.list.mockRejectedValueOnce(new Error('offline'))
    renderSection(api)
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Couldn’t load your connections',
    )
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }))
    expect(await screen.findByText('ChatGPT')).toBeTruthy()
  })

  it('edits the repo allowlist and the agent profile, and saves both', async () => {
    const api = fakeApi([CHATGPT])
    renderSection(api)
    const row = await rowOf('ChatGPT')
    fireEvent.click(within(row).getByRole('button', { name: 'Edit' }))
    const editor = within(row).getByTestId('connection-editor')

    // Default: every repo. Narrowing starts from all of them checked.
    expect(
      (within(editor).getByLabelText('All repos you can use') as HTMLInputElement).checked,
    ).toBe(true)
    fireEvent.click(within(editor).getByLabelText('Only these repos'))
    fireEvent.click(within(editor).getByRole('checkbox', { name: /^site/ }))
    choose(within(editor).getByTestId('connection-profile'), 'reviewer')
    fireEvent.click(within(editor).getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(api.update).toHaveBeenCalledWith({
        id: 'acn_chatgpt',
        repos: ['/repo/podium'],
        agentProfile: 'prof_reviewer',
      }),
    )
    // The list is read again, and the row shows what was saved.
    await waitFor(() => expect(within(row).queryByTestId('connection-editor')).toBeNull())
    await waitFor(() => expect(row.textContent).toContain('podium · reviewer'))
  })

  it('will not save an allowlist with no repo, and Cancel discards the edit', async () => {
    const api = fakeApi([CHATGPT])
    renderSection(api)
    const row = await rowOf('ChatGPT')
    fireEvent.click(within(row).getByRole('button', { name: 'Edit' }))
    const editor = within(row).getByTestId('connection-editor')
    fireEvent.click(within(editor).getByLabelText('Only these repos'))
    fireEvent.click(within(editor).getByRole('checkbox', { name: /^podium/ }))
    fireEvent.click(within(editor).getByRole('checkbox', { name: /^site/ }))
    expect(within(editor).getByText('Pick at least one repo.')).toBeTruthy()
    expect(
      (within(editor).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    fireEvent.click(within(editor).getByRole('button', { name: 'Cancel' }))
    expect(within(row).queryByTestId('connection-editor')).toBeNull()
    expect(api.update).not.toHaveBeenCalled()
  })

  it('confirms a revoke: it stops the assistant at once, while closing its issue only pauses it', async () => {
    const api = fakeApi([CHATGPT, CLAUDE])
    renderSection(api)
    const row = await rowOf('ChatGPT')
    fireEvent.click(within(row).getByRole('button', { name: 'Revoke' }))
    const confirm = within(row).getByTestId('connection-revoke-confirm')
    expect(confirm.textContent).toContain('It stops at once')
    expect(confirm.textContent).toContain('To pause ChatGPT instead, close its issue')

    // Cancel changes nothing.
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    expect(within(row).queryByTestId('connection-revoke-confirm')).toBeNull()
    expect(api.revoke).not.toHaveBeenCalled()

    fireEvent.click(within(row).getByRole('button', { name: 'Revoke' }))
    fireEvent.click(screen.getByRole('button', { name: 'Revoke ChatGPT' }))
    await waitFor(() => expect(api.revoke).toHaveBeenCalledWith({ id: 'acn_chatgpt' }))
    await waitFor(() => expect(screen.queryByText('ChatGPT')).toBeNull())
    expect(screen.getByText('Claude')).toBeTruthy()
  })

  it('keeps the confirmation open and says why when a revoke fails', async () => {
    const api = fakeApi([CHATGPT])
    api.revoke.mockRejectedValueOnce(new Error('server unreachable'))
    renderSection(api)
    const row = await rowOf('ChatGPT')
    fireEvent.click(within(row).getByRole('button', { name: 'Revoke' }))
    fireEvent.click(screen.getByRole('button', { name: 'Revoke ChatGPT' }))
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Couldn’t revoke the connection. server unreachable',
    )
    expect(within(row).getByTestId('connection-revoke-confirm')).toBeTruthy()
  })
})
