import { modelCatalogFixture } from '@/test-support/model-catalog-mock'
import '@/test-support/mock-core-store-handle'
// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  EMPTY_FIRST_TASK_DRAFT,
  readFirstTaskDraft,
  serializeFirstTaskDraft,
} from '@podium/client-core/first-task-draft'
import { memoryStorage } from '@podium/client-core/replica'
import { openLegacyDeviceKeys } from '@podium/client-core/ui'
import { FIRST_TASK_ACTIVATION_DRAFT_KEY } from '@podium/client-core/ui-state'
import {
  asIssueId,
  asMachineId,
  asMutationId,
  asSessionId,
  type GitRepositoryWire,
  type SessionMeta,
} from '@podium/model'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TipContext } from '@/features/tips/tip-context'
import type { TipEngine } from '@/features/tips/tip-engine'
import type { TipMoment } from '@/features/tips/types'
import { ColdStartComposer } from './ColdStartComposer'

const styles = readFileSync(resolve(import.meta.dirname, '../../styles.css'), 'utf8')

const create = vi.fn()
const start = vi.fn()
const focusIssueSession = vi.fn(async () => null)
const setPanelMode = vi.fn()
const setSelectedIssueId = vi.fn()
const setSelectedWorktree = vi.fn()
const setPane = vi.fn()
const setView = vi.fn()
const setOpenIssueId = vi.fn()
const spawnDraftAgent = vi.fn((_args: Record<string, unknown>) => ({
  sessionId: asSessionId('optimistic-session'),
  issueId: asIssueId('optimistic-issue'),
  settled: Promise.resolve(true),
}))
const spawnIssueAgent = vi.fn((_args: Record<string, unknown>) => ({
  sessionId: asSessionId('optimistic-session'),
  issueId: asIssueId('optimistic-issue'),
  mutationId: asMutationId('optimistic-mutation'),
  settled: Promise.resolve(true),
  outcome: Promise.resolve<'started' | 'failed'>('started'),
  proposed: Promise.resolve(false),
}))
const uploadImage = vi.fn()
const uiValues = new Map<string, string>()
const uiListeners = new Set<(keys: ReadonlySet<string>) => void>()
const machineId = asMachineId('machine-a')
const initialRepo = {
  path: '/work/podium',
  name: 'podium',
  kind: 'repository' as const,
  branch: 'main',
  worktrees: [],
  machineId,
} as GitRepositoryWire

const store = {
  repos: [initialRepo],
  // No sessions, so `resolveDefaultAgent` falls through to the persisted
  // setting rather than to a most-recently-used harness.
  sessions: [] as SessionMeta[],
  machines: [
    {
      id: machineId,
      name: 'Studio Mac',
      hostname: 'studio',
      online: true,
      serviceAssignment: { server: false, agentExecution: true },
      availability: { epoch: 'boot-1', server: false, daemon: true, supervisor: true },
      lastSeenAt: new Date(0).toISOString(),
      inventory: {
        os: 'darwin' as const,
        arch: 'arm64' as const,
        agents: [{ kind: 'codex' as const, installed: true, login: { state: 'in' as const } }],
        tools: [],
      },
    },
  ],
  // A REAL ui-state, subscription and all: the composer SUBSCRIBES to its draft
  // key rather than seeding it (POD-1469), so a mock that only stores would show
  // nothing the operator typed.
  uiState: {
    get: (key: string) => uiValues.get(key) ?? null,
    set: (key: string, value: string | null) => {
      if (value === null) uiValues.delete(key)
      else uiValues.set(key, value)
      for (const listener of uiListeners) listener(new Set([key]))
    },
    subscribe: (listener: (keys: ReadonlySet<string>) => void) => {
      uiListeners.add(listener)
      return () => uiListeners.delete(listener)
    },
  },
  focusIssueSession,
  spawnDraftAgent,
  spawnIssueAgent,
  setPanelMode,
  setSelectedIssueId,
  setSelectedWorktree,
  setPane,
  setView,
  setOpenIssueId,
  trpc: {
    settings: {
      get: {
        query: vi.fn(async () => ({
          sessionDefaults: { agent: 'codex' },
          gitWorkflow: { defaultParentBranch: 'main' },
        })),
      },
    },
    issues: { create: { mutate: create }, start: { mutate: start } },
    sessions: { uploadImage: { mutate: uploadImage } },
  },
}

vi.mock('@/app/store', () => ({
  readFixture: (selector: (value: typeof store) => unknown) => selector(store),
}))

vi.mock('@/lib/ModelEffortPicker', () => ({
  ModelPicker: ({ onChange }: { onChange: (value: string) => void }) => (
    <button type="button" onClick={() => onChange('gpt-5.6-sol')}>
      Model
    </button>
  ),
  EffortPicker: ({ onChange }: { onChange: (value: string) => void }) => (
    <button type="button" onClick={() => onChange('high')}>
      Effort
    </button>
  ),
}))

afterEach(() => {
  cleanup()
  uiValues.clear()
  store.repos.splice(0, store.repos.length, initialRepo)
  store.sessions.splice(0)
  store.machines.splice(1)
  create.mockReset()
  start.mockReset()
  focusIssueSession.mockReset()
  focusIssueSession.mockResolvedValue(null)
  setPanelMode.mockClear()
  setSelectedIssueId.mockClear()
  setSelectedWorktree.mockClear()
  setPane.mockClear()
  setView.mockClear()
  spawnDraftAgent.mockReset()
  spawnDraftAgent.mockReturnValue({
    sessionId: asSessionId('optimistic-session'),
    issueId: asIssueId('optimistic-issue'),
    settled: Promise.resolve(true),
  })
  spawnIssueAgent.mockReset()
  spawnIssueAgent.mockReturnValue({
    sessionId: asSessionId('optimistic-session'),
    issueId: asIssueId('optimistic-issue'),
    mutationId: asMutationId('optimistic-mutation'),
    settled: Promise.resolve(true),
    outcome: Promise.resolve<'started' | 'failed'>('started'),
    proposed: Promise.resolve(false),
  })
  uploadImage.mockReset()
  // The server holds a new task's file and answers its ref (POD-2148).
  uploadImage.mockImplementation(async (input: { filename: string; mimeType: string }) => ({
    path: '',
    attachment: heldRef(input.filename, input.mimeType),
  }))
})

const heldRef = (filename: string, mediaType: string) => ({
  id: `up-${filename}`,
  filename,
  mediaType,
  kind: mediaType.startsWith('image/') ? ('image' as const) : ('file' as const),
})

/** The hidden `<input type=file>` the paperclip clicks — it has no accessible
 *  name by design, so it is reached the way the button reaches it. */
function fileInput(): HTMLInputElement {
  const input = document.querySelector('input[type=file]')
  if (!input) throw new Error('the composer has no file input')
  return input as HTMLInputElement
}

function attach(file: File): void {
  Object.defineProperty(fileInput(), 'files', { value: [file], configurable: true })
  fireEvent.change(fileInput())
}

async function waitForAttachment(name: string): Promise<void> {
  await waitFor(() => expect(screen.getByText(name)).toBeTruthy())
  await waitFor(() => expect(screen.queryByText('Uploading')).toBeNull())
}

function recentSession(cwd: string): SessionMeta {
  return {
    sessionId: asSessionId('recent-session'),
    agentKind: 'claude-code',
    title: 'Recent session',
    cwd,
    status: 'live',
    createdAt: '2026-08-20T00:00:00.000Z',
    activityAt: '2026-08-21T00:00:00.000Z',
    origin: { kind: 'spawn' },
    archived: false,
    busy: false,
    readAt: null,
    unread: false,
  } as unknown as SessionMeta
}

/* The headline's accessible name is the SENTENCE, not the sentence with the
 * project button's own label spliced into it. Both assertions below used to
 * read `Give Project: podium its first mission` — the trigger's
 * `aria-label="Project: podium"` leaking into the h2's computed name — and both
 * were already failing on main before this issue touched the file: the name
 * computation now takes the button's content, so the heading reads the way it
 * looks. The button keeps its own label when it is the focused thing, which is
 * where "Project:" is worth saying. */
describe('ColdStartComposer', () => {
  it('selects the project and machine by typing after tabbing into their fields', async () => {
    const user = userEvent.setup()
    const machineB = asMachineId('machine-b')
    store.repos.push(
      {
        ...initialRepo,
        path: '/work/beta',
        name: 'beta',
        originUrl: 'https://example.com/beta.git',
      } as GitRepositoryWire,
      {
        ...initialRepo,
        path: '/srv/beta',
        name: 'beta',
        machineId: machineB,
        originUrl: 'https://example.com/beta.git',
      } as GitRepositoryWire,
    )
    const primary = store.machines[0]
    if (!primary) throw new Error('missing fixture machine')
    store.machines.push({ ...primary, id: machineB, name: 'Build host' })
    uiValues.set('podium.firstTaskActivation.draft', JSON.stringify({ repoPath: '/work/podium' }))
    render(<ColdStartComposer first={false} />)
    // happy-dom does not apply the file input's Tailwind `hidden` class.
    fileInput().style.display = 'none'

    await user.tab()
    expect(screen.getByRole('button', { name: 'Project: podium' })).toBe(document.activeElement)
    await user.keyboard('be')
    expect(screen.getByRole('button', { name: 'Project: beta' })).toBe(document.activeElement)
    // Prompt, agent, model, effort, then machine.
    for (let step = 0; step < 5; step++) await user.tab()
    expect(screen.getByRole('button', { name: 'Studio Mac' })).toBe(document.activeElement)
    await user.keyboard('bu')
    expect(screen.getByRole('button', { name: 'Build host' })).toBe(document.activeElement)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(JSON.parse(uiValues.get('podium.firstTaskActivation.draft') ?? '{}')).toMatchObject({
      repoPath: '/work/beta',
      machineId: machineB,
    })
  })

  it.each([
    '/Users/bob/src/podium',
    'C:\\src\\podium',
    'C:/src/podium',
    '\\\\server\\share\\podium',
    'C:\\src\\podium\\',
  ])('names the originless repository in the heading by its folder: %s', (path) => {
    store.repos.splice(0, store.repos.length, { ...initialRepo, path })

    render(<ColdStartComposer first />)

    expect(screen.getByRole('heading', { name: /First task in podium/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Project: podium' })).toBeTruthy()
  })

  it('starts the prompt in a draft issue for the agent to name', async () => {
    render(<ColdStartComposer first />)

    expect(screen.getByRole('heading', { name: /First task in podium/ })).toBeTruthy()
    fireEvent.change(screen.getByLabelText('What do you want to work on?'), {
      target: { value: 'Ship the new onboarding\nKeep the empty state subtle.' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    fireEvent.click(screen.getByRole('button', { name: 'Effort' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start task' }))

    await waitFor(() =>
      expect(spawnDraftAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          issueId: expect.any(String),
          sessionId: expect.any(String),
          mutationId: expect.any(String),
          target: expect.objectContaining({
            path: '/work/podium',
            repoPath: '/work/podium',
            machineId: 'machine-a',
          }),
          firstPrompt: 'Ship the new onboarding\nKeep the empty state subtle.',
          agentKind: 'codex',
          model: 'gpt-5.6-sol',
          effort: 'high',
        }),
      ),
    )
    expect(spawnIssueAgent).not.toHaveBeenCalled()
    expect(setPanelMode).toHaveBeenCalledWith(asSessionId('optimistic-session'), 'chat')
    expect(setPane).toHaveBeenCalledWith('A', asSessionId('optimistic-session'))
  })

  /* The local issue/session identities are the route: navigation must happen in
   * the same click as the optimistic paint, without waiting for the create-and-
   * start response or for replica truth to publish the session row. */
  it('persists the reserved identities before dispatching create', () => {
    spawnDraftAgent.mockImplementationOnce((input) => {
      const saved = JSON.parse(uiValues.get('podium.firstTaskActivation.draft') ?? '{}') as Record<
        string,
        unknown
      >
      expect(saved.createIssueId).toBe(input.issueId)
      expect(saved.createSessionId).toBe(input.sessionId)
      expect(saved.createMutationId).toBe(input.mutationId)
      expect(saved.launchKind).toBe('draft')
      expect(saved.title).toBe('Crash-safe launch')
      return {
        issueId: asIssueId(String(input.issueId)),
        sessionId: asSessionId(String(input.sessionId)),
        settled: new Promise<boolean>(() => {}),
      }
    })
    render(<ColdStartComposer first={false} />)

    fireEvent.change(screen.getByLabelText('What do you want to work on?'), {
      target: { value: 'Crash-safe launch' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Start task' }))

    expect(spawnDraftAgent).toHaveBeenCalledTimes(1)
  })

  it('lands on the optimistic chat synchronously, without waiting for the server', () => {
    let settle: (started: boolean) => void = () => {}
    const settled = new Promise<boolean>((resolve) => {
      settle = resolve
    })
    spawnDraftAgent.mockReturnValue({
      sessionId: asSessionId('instant-session'),
      issueId: asIssueId('instant-issue'),
      settled,
    })
    render(<ColdStartComposer first={false} />)

    fireEvent.change(screen.getByLabelText('What do you want to work on?'), {
      target: { value: 'Ship the new onboarding' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Start task' }))

    expect(setSelectedIssueId).toHaveBeenCalledWith(asIssueId('instant-issue'))
    expect(setPanelMode).toHaveBeenCalledWith(asSessionId('instant-session'), 'chat')
    expect(setPane).toHaveBeenCalledWith('A', asSessionId('instant-session'))
    expect(setView).toHaveBeenCalledWith('workspace')
    expect(focusIssueSession).not.toHaveBeenCalled()
    expect(uiValues.has('podium.firstTaskActivation.draft')).toBe(true)
    settle(true)
  })

  it('keeps the written prompt available when the optimistic agent is rejected', async () => {
    spawnDraftAgent.mockImplementation((input) => {
      return {
        issueId: asIssueId(String(input.issueId)),
        sessionId: asSessionId(String(input.sessionId)),
        settled: Promise.resolve(false),
      }
    })
    render(<ColdStartComposer first={false} />)

    fireEvent.change(screen.getByLabelText('What do you want to work on?'), {
      target: { value: 'Do not lose this request' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Start task' }))

    await waitFor(() => expect(screen.getByText(/Couldn't start the agent/)).toBeTruthy())
    const saved = uiValues.get('podium.firstTaskActivation.draft') ?? ''
    expect(saved).toContain('Do not lose this request')
    const firstInput = spawnDraftAgent.mock.calls[0]?.[0]
    if (!firstInput) throw new Error('launch was not dispatched')
    expect(saved).toContain(String(firstInput.issueId))
    expect(saved).toContain(String(firstInput.sessionId))
    expect(saved).toContain(String(firstInput.mutationId))

    cleanup()
    render(<ColdStartComposer first={false} />)
    expect(screen.getByText(/Couldn't start the agent/)).toBeTruthy()
    expect(
      (screen.getByLabelText('What do you want to work on?') as HTMLTextAreaElement).value,
    ).toBe('Do not lose this request')
    fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
    expect(spawnDraftAgent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        issueId: firstInput.issueId,
        sessionId: firstInput.sessionId,
        mutationId: firstInput.mutationId,
        firstPrompt: 'Do not lose this request',
      }),
    )
  })

  it('adopts a persisted launch error that arrives after the recovery composer mounts', async () => {
    const draft = {
      repoPath: '/work/podium',
      machineId: 'machine-a',
      agent: 'codex',
      model: 'auto',
      effort: 'auto',
      title: 'Keep the late failure visible',
      description: '',
      launchKind: 'draft',
      pendingIssueId: '',
      createIssueId: 'iss_late-failure',
      createSessionId: 'late-failure-session',
      createMutationId: 'late-failure-mutation',
      startMutationId: '',
      attachmentPaths: [],
      launchError: '',
    }
    uiValues.set('podium.firstTaskActivation.draft', JSON.stringify(draft))
    render(<ColdStartComposer first={false} />)

    store.uiState.set(
      'podium.firstTaskActivation.draft',
      JSON.stringify({ ...draft, launchError: "Couldn't start the task." }),
    )

    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain("Couldn't start the task."),
    )
  })

  it('shows the task, not an absent session, when the start was filed as a proposal', async () => {
    let proposed: (value: boolean) => void = () => {}
    spawnIssueAgent.mockImplementationOnce((input) => ({
      issueId: asIssueId(String(input.issueId)),
      sessionId: asSessionId(String(input.sessionId)),
      mutationId: asMutationId(String(input.mutationId)),
      settled: Promise.resolve(true),
      outcome: Promise.resolve<'started' | 'failed'>('started'),
      proposed: new Promise<boolean>((resolve) => {
        proposed = resolve
      }),
    }))
    setOpenIssueId.mockClear()
    uiValues.set(
      'podium.firstTaskActivation.draft',
      JSON.stringify({
        repoPath: '/work/podium',
        machineId: 'machine-a',
        agent: 'codex',
        model: 'auto',
        effort: 'auto',
        title: 'A member files this',
        launchKind: 'issue',
        createIssueId: 'reserved-issue',
        createSessionId: 'reserved-session',
        createMutationId: 'reserved-mutation',
      }),
    )
    render(<ColdStartComposer first={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
    await waitFor(() => expect(setView).toHaveBeenLastCalledWith('workspace'))
    expect(setPane).toHaveBeenLastCalledWith('A', asSessionId('reserved-session'))
    expect(setOpenIssueId).not.toHaveBeenCalled()

    proposed(true)
    await waitFor(() => expect(setOpenIssueId).toHaveBeenCalledWith(asIssueId('reserved-issue')))
    expect(setPane).toHaveBeenLastCalledWith('A', null)
    expect(setView).toHaveBeenLastCalledWith('issues')
  })

  it('switches to reusable workspace wording when tasks already exist', () => {
    render(<ColdStartComposer first={false} />)
    expect(screen.getByRole('heading', { name: /New task in podium/ })).toBeTruthy()
  })

  it('deduplicates multi-machine repos and selects and lists them by recent use', () => {
    const machineB = asMachineId('machine-b')
    store.repos.splice(
      0,
      store.repos.length,
      {
        path: '/work/alpha',
        name: 'alpha',
        kind: 'repository',
        branch: 'main',
        worktrees: [],
        machineId,
        originUrl: 'https://example.com/acme/alpha.git',
      } as GitRepositoryWire,
      {
        path: '/work/beta',
        name: 'beta',
        kind: 'repository',
        branch: 'main',
        worktrees: [],
        machineId,
        originUrl: 'https://example.com/acme/beta.git',
      } as GitRepositoryWire,
      {
        path: '/srv/beta',
        name: 'beta',
        kind: 'repository',
        branch: 'main',
        worktrees: [],
        machineId: machineB,
        originUrl: 'https://example.com/acme/beta.git',
      } as GitRepositoryWire,
    )
    store.machines.push({
      ...store.machines[0]!,
      id: machineB,
      name: 'Build host',
      hostname: 'builder',
    })
    store.sessions.push(recentSession('/srv/beta'))

    render(<ColdStartComposer first={false} />)

    const picker = screen.getByRole('button', { name: 'Project: beta' })
    fireEvent.click(picker)
    const repoItems = screen.getAllByRole('menuitem').map((item) => item.textContent?.trim())
    expect(repoItems).toEqual(['beta', 'alpha'])
  })

  /* POD-1582. `reposToViews` drops nothing by `kind`, but `checkoutForMachine`
   * refuses a `worktree` — so a linked worktree registered as its own root,
   * with no registered parent to nest it under, rendered as a project that
   * could never launch. The list and the resolver answer to one predicate now. */
  it('leaves out a project no launch could resolve to a checkout', () => {
    store.repos.splice(0, store.repos.length, initialRepo, {
      path: '/work/stray-worktree',
      name: 'stray',
      kind: 'worktree',
      branch: 'feature',
      worktrees: [],
      machineId,
      originUrl: 'https://example.com/acme/stray.git',
    } as GitRepositoryWire)

    render(<ColdStartComposer first={false} />)

    fireEvent.click(screen.getByRole('button', { name: 'Project: podium' }))
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent?.trim())).toEqual([
      'podium',
    ])
  })

  it('queues an offline task with a prompt but refuses a plain session', () => {
    const host = store.machines[0]
    if (!host) throw new Error('Missing fixture machine')
    store.machines[0] = {
      ...host,
      online: false,
      availability: { ...host.availability, daemon: false, supervisor: false },
    }
    uiValues.set('podium.firstTaskActivation.draft', JSON.stringify({ agent: 'codex' }))
    try {
      render(<ColdStartComposer first={false} />)
      const start = screen.getByRole('button', { name: 'Start task' }) as HTMLButtonElement
      const prompt = screen.getByLabelText('What do you want to work on?')
      expect(screen.getByRole('button', { name: 'Agent' }).textContent).toContain('Codex')
      expect(start.disabled).toBe(true)
      fireEvent.change(prompt, { target: { value: 'Queue this task' } })
      expect(start.disabled).toBe(false)
      expect(
        screen.getByText('Studio Mac is offline. The agent starts when it is back.'),
      ).toBeTruthy()
      fireEvent.change(prompt, { target: { value: '   ' } })
      expect(start.disabled).toBe(true)
      expect(screen.getByText('Studio Mac is offline. Choose another machine.')).toBeTruthy()
      fireEvent.change(prompt, { target: { value: 'Queue this task' } })
      fireEvent.click(start)
      expect(spawnDraftAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          issueId: expect.any(String),
          target: expect.objectContaining({ machineId }),
          agentKind: 'codex',
          firstPrompt: 'Queue this task',
        }),
      )
    } finally {
      store.machines[0] = host
    }
  })

  /* POD-1582. Both dead ends reported `unavailable`, and the single message
   * sent this one to Settings → Agents, where nothing changes the outcome. The
   * agent is fine; there is no checkout on the machine that got selected — a
   * repo scanned without a machineId is the reachable way in, since the machine
   * list then falls back to every machine and none of them owns the path. */
  it('names the machine when the project has no checkout on it, not the agent setup', () => {
    const { machineId: _drop, ...homeless } = initialRepo
    store.repos.splice(0, store.repos.length, homeless as GitRepositoryWire)

    render(<ColdStartComposer first={false} />)

    expect(screen.queryByText(/Open Settings → Agents/)).toBeNull()
    expect(screen.getByText(/podium is not checked out on Studio Mac/)).toBeTruthy()
  })

  /* POD-1582. `selectedRepo` matches a draft whose repoPath is one of the
   * entry's machine-specific paths — that is how a draft written elsewhere
   * still finds its project. Reading that alias as a repo SWITCH wiped the
   * operator's model and effort on the first render after the draft loaded. */
  it('keeps model and effort when the draft names the project by an alias path', async () => {
    const machineB = asMachineId('machine-b')
    store.repos.splice(
      0,
      store.repos.length,
      {
        path: '/work/podium',
        name: 'podium',
        kind: 'repository',
        branch: 'main',
        worktrees: [],
        machineId,
        originUrl: 'https://example.com/acme/podium.git',
      } as GitRepositoryWire,
      {
        path: '/srv/podium',
        name: 'podium',
        kind: 'repository',
        branch: 'main',
        worktrees: [],
        machineId: machineB,
        originUrl: 'https://example.com/acme/podium.git',
      } as GitRepositoryWire,
    )
    const [primary] = store.machines as [(typeof store.machines)[number]]
    store.machines.push({ ...primary, id: machineB, name: 'Build host' })
    // The group's canonical path is /work/podium; this draft names the other one.
    uiValues.set(
      'podium.firstTaskActivation.draft',
      JSON.stringify({
        repoPath: '/srv/podium',
        machineId: machineB,
        agent: 'codex',
        model: 'gpt-5.6-sol',
        effort: 'high',
        title: 'Ship it',
      }),
    )

    render(<ColdStartComposer first={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start task' }))

    await waitFor(() => expect(spawnDraftAgent).toHaveBeenCalled())
    const input = spawnDraftAgent.mock.calls[0]?.[0]
    if (!input) throw new Error('launch was not dispatched')
    expect(input.model).toBe('gpt-5.6-sol')
    expect(input.effort).toBe('high')
    // …and the draft session is created in the checkout the prompt named, not in
    // whichever clone the scan happened to list first.
    expect(input.target).toEqual(expect.objectContaining({ repoPath: '/srv/podium' }))
  })

  /* POD-3911. Model and effort belong to the harness, not the project: picking
   * another repository used to put both back to Auto, so every project switch
   * silently undid the operator's choice. Only the harness and model pickers
   * reset them now. */
  it('keeps model and effort when the operator picks another project', async () => {
    store.repos.splice(
      0,
      store.repos.length,
      {
        path: '/work/alpha',
        name: 'alpha',
        kind: 'repository',
        branch: 'main',
        worktrees: [],
        machineId,
        originUrl: 'https://example.com/acme/alpha.git',
      } as GitRepositoryWire,
      {
        path: '/work/beta',
        name: 'beta',
        kind: 'repository',
        branch: 'main',
        worktrees: [],
        machineId,
        originUrl: 'https://example.com/acme/beta.git',
      } as GitRepositoryWire,
    )
    uiValues.set(
      'podium.firstTaskActivation.draft',
      JSON.stringify({
        repoPath: '/work/alpha',
        machineId,
        agent: 'codex',
        model: 'gpt-5.6-sol',
        effort: 'high',
        title: 'Ship it',
      }),
    )

    render(<ColdStartComposer first={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Project: alpha' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'beta' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Project: beta' })).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Start task' }))

    await waitFor(() => expect(spawnDraftAgent).toHaveBeenCalled())
    const input = spawnDraftAgent.mock.calls[0]?.[0]
    if (!input) throw new Error('launch was not dispatched')
    expect(input.target).toEqual(expect.objectContaining({ repoPath: '/work/beta' }))
    expect(input.model).toBe('gpt-5.6-sol')
    expect(input.effort).toBe('high')
  })

  /* POD-3911. A pill can outlive the machine that offered it: a saved draft, or a
   * project switch onto another host. The server refuses a chosen model it
   * cannot find, so the box puts the pill back to Auto first, and the launch
   * goes out without it instead of into that refusal. */
  it('launches on Auto when the machine no longer lists the draft model', async () => {
    modelCatalogFixture.current = {
      codex: [{ value: 'gpt-5.5', label: 'GPT-5.5', efforts: ['high'] }],
    }
    try {
      uiValues.set(
        'podium.firstTaskActivation.draft',
        JSON.stringify({
          repoPath: '/work/podium',
          machineId,
          agent: 'codex',
          model: 'gpt-4-retired',
          effort: 'high',
          title: 'Ship it',
        }),
      )
      render(<ColdStartComposer first={false} />)
      await waitFor(() =>
        expect(JSON.parse(uiValues.get('podium.firstTaskActivation.draft') ?? '{}').model).toBe(
          'auto',
        ),
      )
      fireEvent.click(screen.getByRole('button', { name: 'Start task' }))

      await waitFor(() => expect(spawnDraftAgent).toHaveBeenCalled())
      const input = spawnDraftAgent.mock.calls[0]?.[0]
      if (!input) throw new Error('launch was not dispatched')
      expect(input.model).toBeUndefined()
      expect(input.effort).toBeUndefined()
    } finally {
      modelCatalogFixture.current = {}
    }
  })

  it('keeps a model and effort the machine lists', async () => {
    modelCatalogFixture.current = {
      codex: [{ value: 'gpt-5.5', label: 'GPT-5.5', efforts: ['high'] }],
    }
    try {
      uiValues.set(
        'podium.firstTaskActivation.draft',
        JSON.stringify({
          repoPath: '/work/podium',
          machineId,
          agent: 'codex',
          model: 'gpt-5.5',
          effort: 'high',
          title: 'Ship it',
        }),
      )
      render(<ColdStartComposer first={false} />)
      fireEvent.click(screen.getByRole('button', { name: 'Start task' }))

      await waitFor(() => expect(spawnDraftAgent).toHaveBeenCalled())
      const input = spawnDraftAgent.mock.calls[0]?.[0]
      if (!input) throw new Error('launch was not dispatched')
      expect(input.model).toBe('gpt-5.5')
      expect(input.effort).toBe('high')
    } finally {
      modelCatalogFixture.current = {}
    }
  })

  /* POD-1169. A shrinkable agent chip SQUASHED instead of wrapping, so a
   * narrow pane lost the agent, model and effort controls silently rather than
   * moving them to a second line. `flex-none` plus a wrapping footer is the fix
   * and it is invisible in a jsdom render, so assert it directly. */
  it('keeps the agent chip unshrinkable, so a narrow pane wraps it whole', () => {
    render(<ColdStartComposer first={false} />)
    const chip = screen.getByRole('button', { name: 'Agent' }).parentElement
    expect(chip?.className).toContain('flex-none')
    expect(styles).toMatch(/\.cold-start-foot\s*\{[^}]*flex-wrap:\s*wrap/)
  })

  /* POD-1184. The deck scrolls when a pane is too short for it, and a scroll
   * container that CENTERS its overflowing content pushes half the overrun out
   * of the start edge, where scrolling cannot reach it: at a 1200×260 window
   * the sentence sat 59px above the scroller's top, project picker and all.
   * `justify-center` is therefore forbidden here — the centring is the body's
   * own `margin-block: auto`, which resolves to zero the moment free space
   * runs out. Neither half shows up in a happy-dom render, so assert both. */
  it('centres the deck without putting its top out of scroll reach', () => {
    render(<ColdStartComposer first={false} />)
    // The scroller is the body's own parent. POD-1669 split it out of
    // `.cold-start`, which keeps the container query and now carries the pane's
    // drop veil — a veil inside the scroller would be laid out against the
    // SCROLLED content and ride away on exactly the short panes that scroll.
    const scroller = document.querySelector('.cold-start-body')?.parentElement
    expect(scroller).toBeTruthy()
    expect(scroller?.className).toContain('overflow-y-auto')
    expect(scroller?.className).not.toContain('justify-center')
    expect(document.querySelector('.cold-start')?.className).not.toContain('overflow-y-auto')
    expect(styles).toMatch(/\.cold-start-body\s*\{[^}]*margin-block:\s*auto/)
  })

  /* POD-2079. The label names where the task lands, and the project pill in
   * it is the way to change that. */
  it('names the target project in the label, with the picker in it', () => {
    render(<ColdStartComposer first={false} />)
    const heading = screen.getByRole('heading', { name: /New task in podium/ })
    expect(heading.lastElementChild?.className).toContain('cold-start-project')
  })

  /* POD-2079. The word count only appears once there are words to count. */
  it('counts words once the prompt has any', () => {
    render(<ColdStartComposer first={false} />)
    expect(screen.queryByTestId('cold-start-words')).toBeNull()
    fireEvent.change(screen.getByLabelText('What do you want to work on?'), {
      target: { value: 'Keep the cart  for\n24 hours' },
    })
    expect(screen.getByTestId('cold-start-words').textContent).toBe('6 words')
  })

  /* POD-2079. The coordinator prompt is behind a link rather than on screen. */
  it('adds the coordinator prompt after what was written', () => {
    render(<ColdStartComposer first={false} />)
    const field = screen.getByLabelText('What do you want to work on?') as HTMLTextAreaElement
    fireEvent.change(field, { target: { value: 'Rebuild billing' } })
    fireEvent.click(screen.getByRole('button', { name: 'Try adding a coordinator prompt' }))
    expect(field.value).toBe(
      'Rebuild billing\n\nThis is a complex epic. You are the designated coordinator. Organize your work accordingly. Check with me on key decisions.',
    )
    expect(screen.queryByTestId('cold-start-coordinator')).toBeNull()
  })

  /* POD-2196. First Flights moment 1: the ghost demo is painted over the box
   * and never typed into it, so the draft the operator had is the one they get. */
  describe('first-prompt tip', () => {
    function renderWithTips(first: boolean) {
      const moments = new Map<string, () => TipMoment>()
      const engine = {
        register: (id: string, read: () => TipMoment) => {
          moments.set(id, read)
          return () => moments.delete(id)
        },
        refresh: () => {},
        // The GitHub star ask on a new prompt reads the seen-log too.
        log: { ready: true, enabled: true, isSeen: () => false },
      } as unknown as TipEngine
      render(
        <TipContext.Provider value={engine}>
          <ColdStartComposer first={first} />
        </TipContext.Provider>,
      )
      const moment = () => {
        const read = moments.get('first-prompt')
        if (!read) throw new Error('first-prompt is not registered')
        return read()
      }
      return { moment }
    }

    it('is active only for the first task, anchored on the composer box', () => {
      const { moment } = renderWithTips(true)
      expect(moment().active).toBe(true)
      expect(moment().cards.map(({ title }) => title)).toEqual(['Aim high.', 'Or start small.'])
      const anchor = moment().cards[0]?.anchor
      expect(screen.getByTestId('cold-start-field').getAttribute('data-tip-anchor')).toBe(anchor)
      cleanup()
      expect(renderWithTips(false).moment().active).toBe(false)
    })

    it('shows the demo without writing it into the draft, and restores the field', () => {
      const { moment } = renderWithTips(true)
      const field = screen.getByLabelText('What do you want to work on?') as HTMLTextAreaElement
      fireEvent.change(field, { target: { value: 'Half a thought' } })
      const stored = uiValues.get(FIRST_TASK_ACTIVATION_DRAFT_KEY)
      act(() => moment().cards[0]?.onShow?.())
      expect(screen.getByTestId('first-prompt-ghost')).toBeTruthy()
      expect(field.dataset.ghosted).toBe('true')
      expect(screen.getByTestId('cold-start-coordinator').closest('p')?.style.visibility).toBe(
        'hidden',
      )
      act(() => {
        moment().cards[0]?.onHide?.()
        moment().cards[1]?.onShow?.()
      })
      expect(screen.queryByTestId('first-prompt-ghost')).toBeNull()
      expect(field.dataset.ghosted).toBeUndefined()
      expect(field.value).toBe('Half a thought')
      expect(uiValues.get(FIRST_TASK_ACTIVATION_DRAFT_KEY)).toBe(stored)
      act(() => moment().cards[1]?.onHide?.())
      expect(screen.getByTestId('cold-start-coordinator').closest('p')?.style.visibility).toBe('')
    })

    it('focuses the composer from Write my task', () => {
      const { moment } = renderWithTips(true)
      const cta = moment().cards[1]?.cta
      expect(cta?.label).toBe('Write my task')
      act(() => cta?.onClick())
      expect(document.activeElement).toBe(screen.getByLabelText('What do you want to work on?'))
    })
  })

  /* POD-1203. The home box can be given a screenshot or a document, and the
   * whole point is that the agent receives it — a chip that only ever decorated
   * this screen would be worse than no affordance at all. */
  describe('attachments', () => {
    it('waits for uploads from shared web storage and reuses ready refs after removal', async () => {
      const storage = memoryStorage()
      const completed = heldRef('completed.png', 'image/png')
      storage.setItem(
        'podium.kernel-replica.uistate.v1',
        JSON.stringify({
          [FIRST_TASK_ACTIVATION_DRAFT_KEY]: serializeFirstTaskDraft({
            ...EMPTY_FIRST_TASK_DRAFT,
            repoPath: initialRepo.path,
            title: 'Keep the completed attachment',
            attachments: [
              { id: 'orphan', name: 'interrupted.pdf', previewUri: '', state: 'uploading' },
              {
                id: 'completed',
                name: completed.filename,
                previewUri: '',
                state: 'ready',
                ref: completed,
              },
            ],
          }),
        }),
      )
      // A cold restart opens the device's draft keys again.
      const device = openLegacyDeviceKeys({
        storage,
        keyPrefix: 'podium.kernel-replica',
        enumerateKeys: () => [],
      })
      store.uiState.set(
        FIRST_TASK_ACTIVATION_DRAFT_KEY,
        device.get(FIRST_TASK_ACTIVATION_DRAFT_KEY),
      )
      render(<ColdStartComposer first />)
      expect(screen.getByText('Uploading')).toBeTruthy()
      expect(screen.queryByText('Upload interrupted. Remove and attach the file again.')).toBeNull()
      expect(
        (screen.getByRole('button', { name: 'Start task' }) as HTMLButtonElement).disabled,
      ).toBe(true)
      fireEvent.click(screen.getByRole('button', { name: 'Remove interrupted.pdf' }))
      expect(
        (screen.getByRole('button', { name: 'Start task' }) as HTMLButtonElement).disabled,
      ).toBe(false)
      fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
      expect(spawnDraftAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          firstPrompt: 'Keep the completed attachment',
          attachments: [completed],
        }),
      )
      expect(uploadImage).not.toHaveBeenCalled()
    })

    it('keeps attachment writes on chip changes and does not rewrite them on prompt renders', async () => {
      const writes = vi.spyOn(store.uiState, 'set')
      try {
        const mounted = render(<ColdStartComposer first />)
        attach(new File(['bytes'], 'shot.png', { type: 'image/png' }))
        await waitForAttachment('shot.png')
        const before = readFirstTaskDraft(
          uiValues.get(FIRST_TASK_ACTIVATION_DRAFT_KEY) ?? null,
        ).attachments
        writes.mockClear()
        mounted.rerender(<ColdStartComposer first />)
        expect(writes).not.toHaveBeenCalled()
        fireEvent.change(screen.getByLabelText('What do you want to work on?'), {
          target: { value: 'Review the image' },
        })
        expect(writes).toHaveBeenCalledTimes(1)
        expect(
          readFirstTaskDraft(uiValues.get(FIRST_TASK_ACTIVATION_DRAFT_KEY) ?? null).attachments,
        ).toEqual(before)
      } finally {
        writes.mockRestore()
      }
    })

    it('holds the file on the server, not on the selected machine (POD-2148)', async () => {
      render(<ColdStartComposer first />)

      attach(new File(['bytes'], 'shot.png', { type: 'image/png' }))

      await waitForAttachment('shot.png')
      expect(uploadImage).toHaveBeenCalledWith(
        expect.objectContaining({ filename: 'shot.png', dataBase64: 'Ynl0ZXM=', pending: true }),
      )
      expect(uploadImage.mock.calls[0]?.[0]).not.toHaveProperty('machineId')
    })

    it('hands the held files to the task’s create while leaving its metadata to the agent', async () => {
      render(<ColdStartComposer first />)

      fireEvent.change(screen.getByLabelText('What do you want to work on?'), {
        target: { value: 'Match this mock' },
      })
      attach(new File(['bytes'], 'mock.png', { type: 'image/png' }))
      await waitForAttachment('mock.png')
      fireEvent.click(screen.getByRole('button', { name: 'Start task' }))

      await waitFor(() => expect(spawnDraftAgent).toHaveBeenCalled())
      const input = spawnDraftAgent.mock.calls[0]?.[0]
      if (!input) throw new Error('launch was not dispatched')
      expect(input.firstPrompt).toBe('Match this mock')
      expect(input.attachments).toEqual([heldRef('mock.png', 'image/png')])
      expect(input).not.toHaveProperty('draftArtifacts')
      expect(input).not.toHaveProperty('title')
      expect(input).not.toHaveProperty('description')
      expect(input).not.toHaveProperty('brief')
    })

    it('keeps the held files for an ambiguous launch retry', async () => {
      spawnDraftAgent.mockReturnValue({
        sessionId: asSessionId('attachment-session'),
        issueId: asIssueId('attachment-issue'),
        settled: Promise.resolve(false),
      })
      render(<ColdStartComposer first />)

      fireEvent.change(screen.getByLabelText('What do you want to work on?'), {
        target: { value: 'Review the attachment' },
      })
      attach(new File(['bytes'], 'retry.png', { type: 'image/png' }))
      await waitForAttachment('retry.png')
      fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
      await waitFor(() => expect(screen.getByText(/Couldn't start the agent/)).toBeTruthy())

      const firstAttachments = spawnDraftAgent.mock.calls[0]?.[0]?.attachments
      expect(firstAttachments).toEqual([heldRef('retry.png', 'image/png')])
      fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
      expect(spawnDraftAgent.mock.calls[1]?.[0]?.attachments).toEqual(firstAttachments)
      expect(spawnDraftAgent.mock.calls[1]?.[0]?.firstPrompt).toBe('Review the attachment')
    })

    it('restores the image chip after optimistic navigation unmounts a delayed failed launch', async () => {
      let fail!: (accepted: boolean) => void
      spawnDraftAgent.mockReturnValueOnce({
        sessionId: asSessionId('attachment-session'),
        issueId: asIssueId('attachment-issue'),
        settled: new Promise<boolean>((resolve) => {
          fail = resolve
        }),
      })
      const mounted = render(<ColdStartComposer first />)
      fireEvent.change(screen.getByLabelText('What do you want to work on?'), {
        target: { value: 'Review the attachment' },
      })
      attach(new File(['bytes'], 'retry.png', { type: 'image/png' }))
      await waitForAttachment('retry.png')
      const preview = screen.getByRole('img', { name: 'retry.png' }).getAttribute('src')
      expect(preview).toBeTruthy()
      setView.mockImplementationOnce(() => mounted.unmount())
      fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
      expect(screen.queryByLabelText('What do you want to work on?')).toBeNull()
      const first = spawnDraftAgent.mock.calls[0]?.[0]
      await act(async () => fail(false))
      render(<ColdStartComposer first />)
      expect(screen.getByText(/Couldn't start the agent/)).toBeTruthy()
      expect(
        (screen.getByLabelText('What do you want to work on?') as HTMLTextAreaElement).value,
      ).toBe('Review the attachment')
      expect(screen.getByRole('img', { name: 'retry.png' }).getAttribute('src')).toBe(preview)
      fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
      expect(spawnDraftAgent.mock.calls[1]?.[0]).toEqual(first)
      expect(uploadImage).toHaveBeenCalledTimes(1)
      await waitFor(() =>
        expect(
          readFirstTaskDraft(uiValues.get(FIRST_TASK_ACTIVATION_DRAFT_KEY) ?? null),
        ).toMatchObject({
          title: '',
          attachments: [],
          createMutationId: '',
        }),
      )
    })

    it.each([
      { settled: false, replacement: false },
      { settled: false, replacement: true },
      { settled: true, replacement: false },
      { settled: true, replacement: true },
    ])('keeps newer attachment edits after reopening before an old launch settles: %j', async ({
      settled,
      replacement,
    }) => {
      uploadImage.mockImplementation(async (input: { filename: string; mimeType: string }) => ({
        path: '',
        attachment: heldRef(input.filename, input.mimeType),
      }))
      let settle!: (accepted: boolean) => void
      spawnDraftAgent.mockReturnValueOnce({
        sessionId: asSessionId('old-session'),
        issueId: asIssueId('old-issue'),
        settled: new Promise<boolean>((resolve) => {
          settle = resolve
        }),
      })
      const mounted = render(<ColdStartComposer first />)
      fireEvent.change(screen.getByLabelText('What do you want to work on?'), {
        target: { value: 'Original prompt' },
      })
      attach(new File(['old bytes'], 'old.png', { type: 'image/png' }))
      await waitForAttachment('old.png')
      expect(screen.getByRole('img', { name: 'old.png' })).toBeTruthy()
      setView.mockImplementationOnce(() => mounted.unmount())
      fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
      expect(spawnDraftAgent).toHaveBeenCalledTimes(1)

      render(<ColdStartComposer first />)
      fireEvent.click(screen.getByRole('button', { name: 'Remove old.png' }))
      fireEvent.change(screen.getByLabelText('What do you want to work on?'), {
        target: { value: 'Newer prompt' },
      })
      if (replacement) {
        attach(new File(['new bytes'], 'new.png', { type: 'image/png' }))
        await waitForAttachment('new.png')
      }
      const current = uiValues.get(FIRST_TASK_ACTIVATION_DRAFT_KEY)
      expect(readFirstTaskDraft(current ?? null)).toMatchObject({
        title: 'Newer prompt',
        createMutationId: '',
        attachments: replacement ? [expect.objectContaining({ name: 'new.png' })] : [],
      })
      await act(async () => settle(settled))

      expect(uiValues.get(FIRST_TASK_ACTIVATION_DRAFT_KEY)).toBe(current)
      expect(screen.queryByRole('button', { name: 'Remove old.png' })).toBeNull()
      expect(
        (screen.getByLabelText('What do you want to work on?') as HTMLTextAreaElement).value,
      ).toBe('Newer prompt')
      expect(screen.queryByText(/Couldn't start the agent/)).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
      const next = spawnDraftAgent.mock.calls[1]?.[0]
      expect(next).toMatchObject({ firstPrompt: 'Newer prompt' })
      expect(next?.mutationId).not.toBe(spawnDraftAgent.mock.calls[0]?.[0]?.mutationId)
      expect(next?.attachments).toEqual(replacement ? [heldRef('new.png', 'image/png')] : undefined)
      expect(uploadImage).toHaveBeenCalledTimes(replacement ? 2 : 1)
    })

    it('refuses to launch until the browser has read the attachment bytes', async () => {
      render(<ColdStartComposer first />)

      fireEvent.change(screen.getByLabelText('What do you want to work on?'), {
        target: { value: 'Read this spec' },
      })
      attach(new File(['bytes'], 'spec.pdf', { type: 'application/pdf' }))

      const launch = () => screen.getByRole('button', { name: 'Start task' }) as HTMLButtonElement
      expect(launch().disabled).toBe(true)
      fireEvent.click(launch())
      expect(spawnDraftAgent).not.toHaveBeenCalled()

      await waitFor(() => expect(launch().disabled).toBe(false))
    })

    it('takes a document, not only a screenshot', async () => {
      render(<ColdStartComposer first />)

      fireEvent.change(screen.getByLabelText('What do you want to work on?'), {
        target: { value: 'Read the brief' },
      })
      attach(new File(['%PDF'], 'brief.pdf', { type: 'application/pdf' }))
      await waitForAttachment('brief.pdf')
      expect(screen.getByText('brief.pdf')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
      expect(spawnDraftAgent.mock.calls[0]?.[0]?.attachments).toEqual([
        heldRef('brief.pdf', 'application/pdf'),
      ])
    })

    /* THE DECK IS THE DROP TARGET, NOT THE WELL (POD-1669).
     *
     * Closed, the well is a 46px line adrift in a pane that is mostly air, so a
     * file dragged at "the box I am about to write in" lands on the document —
     * and the browser's default for a file dropped on a document is to NAVIGATE
     * to it. The gesture did not merely miss; it replaced the shell, the draft
     * and any launch in flight with a PDF in a tab. Both halves are guarded
     * here: the pane takes the file, and every drop is cancelled whether or not
     * it is taken. */
    describe('dropped on the deck', () => {
      const transfer = (files: File[]): unknown => ({
        files,
        types: ['Files'],
        items: files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })),
      })
      const deck = (): HTMLElement => screen.getByTestId('cold-start-deck')
      const well = (): HTMLElement => screen.getByTestId('cold-start-field')

      it('attaches a file dropped on the empty air beside the well', async () => {
        render(<ColdStartComposer first={false} />)

        const file = new File(['bytes'], 'shot.png', { type: 'image/png' })
        fireEvent.dragOver(deck(), { dataTransfer: transfer([file]) })
        // The answer to "will this land?" covers the same area as the question,
        // which takes a positioned pane to hang the veil on.
        expect(screen.getByText('Drop files to attach')).toBeTruthy()
        expect(deck().className).toContain('relative')
        fireEvent.drop(deck(), { dataTransfer: transfer([file]) })

        await waitForAttachment('shot.png')
        expect(uploadImage).toHaveBeenCalledWith(expect.objectContaining({ pending: true }))
        expect(well().textContent).toContain('shot.png')
        expect(screen.queryByText('Drop files to attach')).toBeNull()
      })

      it('cancels the browser default, so a stray drop cannot navigate the shell away', () => {
        render(<ColdStartComposer first={false} />)
        const file = new File(['bytes'], 'shot.png', { type: 'image/png' })
        // `fireEvent` returns false for a cancelled event; both halves of the
        // gesture have to be cancelled or the drop still reaches the document.
        expect(fireEvent.dragOver(deck(), { dataTransfer: transfer([file]) })).toBe(false)
        expect(fireEvent.drop(deck(), { dataTransfer: transfer([file]) })).toBe(false)
      })

      it('refuses files while a launch owns the box, and still swallows the drop', async () => {
        spawnDraftAgent.mockReturnValue({
          sessionId: asSessionId('busy-session'),
          issueId: asIssueId('busy-issue'),
          settled: new Promise<boolean>(() => {}),
        })
        render(<ColdStartComposer first={false} />)
        fireEvent.change(screen.getByLabelText('What do you want to work on?'), {
          target: { value: 'Ship the new onboarding' },
        })
        fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
        await waitFor(() => expect(spawnDraftAgent).toHaveBeenCalled())

        const file = new File(['bytes'], 'late.png', { type: 'image/png' })
        expect(fireEvent.drop(deck(), { dataTransfer: transfer([file]) })).toBe(false)
        expect(uploadImage).not.toHaveBeenCalled()
        expect(screen.queryByText('Drop files to attach')).toBeNull()
      })
    })
  })
})
