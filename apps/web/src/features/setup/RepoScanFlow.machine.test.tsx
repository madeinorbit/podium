import '@/test-support/mock-core-store-handle'
// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RepoScanFlow } from './RepoScanFlow'

const addRepo = vi.fn(async () => [])
const addMany = vi.fn(async () => ({ repos: [], failed: [] }))
const removeRepo = vi.fn(async () => [])
const scanMachine = vi.fn(async () => ({
  repos: [
    { path: '/home/vmi34/known', status: 'registered', alsoOn: [] },
    { path: '/home/vmi34/fresh', status: 'candidate', alsoOn: [] },
  ],
  diagnostics: [],
}))
// The browse response is git-aware (POD-855): each entry says whether it's a repo,
// and the browsed folder carries its own repo identity. `myrepo` is a repo; the
// home listing you land on is not.
const browse = vi.fn(async (input?: { path?: string; machineId?: string }) => {
  const path = input?.path ?? `/home/${input?.machineId ?? 'user'}`
  const isRepo = path.endsWith('/myrepo')
  return {
    path,
    homePath: `/home/${input?.machineId ?? 'user'}`,
    parentPath: '/home',
    entries: [
      { name: 'myrepo', path: `${path}/myrepo`, isRepo: true },
      { name: 'src', path: `${path}/src`, isRepo: false },
    ],
    ...(isRepo ? { isRepo: true, originUrl: 'git@github.com:lumenfall/myrepo.git' } : {}),
  }
})
// Folder browsing is the `dir.browse` machine query (POD-8022): the one tRPC query
// `machineQueries.ask`, answered here by `browse` with the machine and the request merged.
const ask = async (input: { machineId: string; kind: string; request: { path?: string } }) => ({
  ok: true as const,
  answer: await browse({ ...input.request, machineId: input.machineId }),
})
const createRepo = vi.fn(async () => ({ path: '/home/vmi34/planner', repos: [] }))
const createFolder = vi.fn(async () => ({ path: '/home/vmi34/projects' }))
const renameFolder = vi.fn(async () => ({ path: '/home/vmi34/renamed' }))
const refreshRepos = vi.fn(async () => undefined)
const uiValues = new Map<string, string>()
// POD-3911: publish the actual routed preference keys to the pool.
const uiListeners = new Set<(keys: ReadonlySet<string>) => void>()

const store = {
  machines: [
    {
      id: 'podium-host',
      name: 'podium-host',
      hostname: 'podium-host',
      online: true,
      serviceAssignment: { server: false, agentExecution: true },
      availability: { epoch: 'boot-1', server: false, daemon: true, supervisor: true },
      lastSeenAt: '2026-07-07T08:00:00.000Z',
    },
    {
      id: 'vmi34',
      name: 'vmi34',
      hostname: 'vmi34',
      online: true,
      serviceAssignment: { server: false, agentExecution: true },
      availability: { epoch: 'boot-1', server: false, daemon: true, supervisor: true },
      lastSeenAt: '2026-07-07T08:00:00.000Z',
    },
  ],
  trpc: {
    machineQueries: { ask: { query: ask } },
    repos: {
      add: { mutate: addRepo },
      addMany: { mutate: addMany },
      remove: { mutate: removeRepo },
      createRepo: { mutate: createRepo },
      createFolder: { mutate: createFolder },
      renameFolder: { mutate: renameFolder },
    },
    discovery: {
      scanMachine: { mutate: scanMachine },
      // The explicit rescan (POD-6644): its finds arrive as checkout records.
      refreshRepos: { mutate: refreshRepos },
    },
  },
  uiState: {
    get: (key: string) => uiValues.get(key) ?? null,
    set: (key: string, value: string | null) => {
      if (value === null) uiValues.delete(key)
      else uiValues.set(key, value)
      for (const listener of uiListeners) listener(new Set([key]))
    },
    subscribe: (listener: (keys: ReadonlySet<string>) => void) => {
      uiListeners.add(listener)
      return () => {
        uiListeners.delete(listener)
      }
    },
  },
}

vi.mock('@/app/store', () => {
  const useStore = () => store
  return {
    useStore,
    readFixture: (sel: (s: unknown) => unknown) => sel(useStore() as never),
  }
})

beforeEach(() => {
  vi.spyOn(console, 'error')
})

afterEach(() => {
  cleanup()
  const renderWarnings = vi
    .mocked(console.error)
    .mock.calls.filter(
      ([message]) =>
        String(message).includes('Cannot update a component') &&
        String(message).includes('while rendering a different component'),
    )
  try {
    expect(renderWarnings).toEqual([])
  } finally {
    uiValues.clear()
    vi.clearAllMocks()
    vi.mocked(console.error).mockRestore()
  }
})

describe('RepoScanFlow machine selection', () => {
  it('offers only real machines — no "this machine" server-filesystem option', async () => {
    render(<RepoScanFlow onClose={() => {}} onDone={() => {}} />)

    const select = (await screen.findByLabelText('Machine')) as HTMLSelectElement
    const options = [...select.querySelectorAll('option')]
    expect(options.map((o) => o.value)).toEqual(['podium-host', 'vmi34'])
    expect(options.some((o) => /this machine/i.test(o.textContent ?? ''))).toBe(false)
    expect(select.value).toBe('podium-host')
  })

  it('browses the DEFAULT machine through its daemon on open', async () => {
    render(<RepoScanFlow onClose={() => {}} onDone={() => {}} />)

    await waitFor(() =>
      expect(browse).toHaveBeenCalledWith({ includeHidden: false, machineId: 'podium-host' }),
    )
  })

  it('re-browses the newly selected machine as you navigate', async () => {
    render(<RepoScanFlow onClose={() => {}} onDone={() => {}} />)

    fireEvent.change(await screen.findByLabelText('Machine'), { target: { value: 'vmi34' } })
    await waitFor(() =>
      expect(browse).toHaveBeenCalledWith({ includeHidden: false, machineId: 'vmi34' }),
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Open folder src' }))
    await waitFor(() =>
      expect(browse).toHaveBeenCalledWith({
        path: '/home/vmi34/src',
        includeHidden: false,
        machineId: 'vmi34',
      }),
    )
  })

  it('offers familiar parent, back, and forward navigation', async () => {
    render(<RepoScanFlow onClose={() => {}} onDone={() => {}} />)

    fireEvent.change(await screen.findByLabelText('Machine'), { target: { value: 'vmi34' } })
    const back = screen.getByRole('button', { name: 'Back' }) as HTMLButtonElement
    const forward = screen.getByRole('button', { name: 'Forward' }) as HTMLButtonElement
    expect(back.disabled).toBe(true)
    expect(await screen.findByRole('button', { name: 'Open parent folder /home' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Open folder src' }))
    await waitFor(() => expect(back.disabled).toBe(false))
    fireEvent.click(back)
    await waitFor(() => expect(forward.disabled).toBe(false))
  })

  it('adds a discovered git repo directly without first navigating into it', async () => {
    const onClose = vi.fn()
    const onDone = vi.fn()
    render(<RepoScanFlow onClose={onClose} onDone={onDone} />)
    fireEvent.change(await screen.findByLabelText('Machine'), { target: { value: 'vmi34' } })

    // A discovered repo is directly addable; opening the folder remains a separate action.
    const add = await screen.findByRole('button', { name: 'Use repository myrepo' })
    fireEvent.click(add)
    await waitFor(() =>
      expect(addRepo).toHaveBeenCalledWith({ path: '/home/vmi34/myrepo', machineId: 'vmi34' }),
    )
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(1))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('scans from the browsed folder plus the machine (POD-855 atPath)', async () => {
    render(<RepoScanFlow onClose={() => {}} onDone={() => {}} />)

    fireEvent.change(await screen.findByLabelText('Machine'), { target: { value: 'vmi34' } })
    await screen.findByRole('button', { name: 'Open folder src' })
    fireEvent.click(screen.getByRole('button', { name: 'Scan this folder' }))

    await waitFor(() =>
      expect(scanMachine).toHaveBeenCalledWith({
        machineId: 'vmi34',
        deep: false,
        atPath: '/home/vmi34',
      }),
    )
  })

  it('commits the scan-results diff to the selected machine: addMany for adds, remove per removal', async () => {
    const onDone = vi.fn()
    render(<RepoScanFlow onClose={() => {}} onDone={onDone} />)

    fireEvent.change(await screen.findByLabelText('Machine'), { target: { value: 'vmi34' } })
    const dialog = screen.getByRole('dialog')
    fireEvent.click(await screen.findByRole('button', { name: 'Scan this folder' }))

    await screen.findByText('known', {}, { timeout: 5_000 })
    expect(screen.getByRole('dialog')).toBe(dialog)
    fireEvent.click(screen.getByText('known')) // registered → remove
    fireEvent.click(screen.getByText('fresh')) // candidate → add
    fireEvent.click(screen.getByRole('button', { name: 'Add 1 · Remove 1' }))

    await waitFor(() =>
      expect(addMany).toHaveBeenCalledWith({ paths: ['/home/vmi34/fresh'], machineId: 'vmi34' }),
    )
    expect(removeRepo).toHaveBeenCalledWith({ path: '/home/vmi34/known', machineId: 'vmi34' })
    expect(refreshRepos).toHaveBeenCalled()
    await waitFor(() => expect(onDone).toHaveBeenCalled())
  })

  it('keeps the typed-path fallback for adding a repo directly', async () => {
    const onClose = vi.fn()
    const onDone = vi.fn()
    render(<RepoScanFlow onClose={onClose} onDone={onDone} />)

    fireEvent.change(await screen.findByLabelText('Machine'), { target: { value: 'vmi34' } })
    fireEvent.change(screen.getByLabelText('Repo path on vmi34'), {
      target: { value: '/home/vmi34/podium' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Use repository' }))

    await waitFor(() =>
      expect(addRepo).toHaveBeenCalledWith({ path: '/home/vmi34/podium', machineId: 'vmi34' }),
    )
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(1))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('offers the browsed folder itself once you have navigated INTO a repo (POD-1236)', async () => {
    const onDone = vi.fn()
    render(<RepoScanFlow onClose={() => {}} onDone={onDone} />)
    fireEvent.change(await screen.findByLabelText('Machine'), { target: { value: 'vmi34' } })

    const use = screen.getByRole('button', { name: 'Use repository' }) as HTMLButtonElement
    expect(use.disabled).toBe(true) // home listing is not a repo — nothing to offer

    fireEvent.click(await screen.findByRole('button', { name: 'Open folder myrepo' }))
    const field = (await screen.findByLabelText('Repo path on vmi34')) as HTMLInputElement
    await waitFor(() => expect(field.placeholder).toBe('/home/vmi34/myrepo'))
    expect(use.disabled).toBe(false)

    // Typing takes over the offer, and clearing hands it back.
    fireEvent.change(field, { target: { value: 'relative/path' } })
    fireEvent.click(use)
    expect(await screen.findByText('Repo path must be absolute')).toBeTruthy()
    fireEvent.change(field, { target: { value: '' } })
    expect(use.disabled).toBe(false)

    fireEvent.click(use)
    await waitFor(() =>
      expect(addRepo).toHaveBeenCalledWith({ path: '/home/vmi34/myrepo', machineId: 'vmi34' }),
    )
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(1))
  })

  it('restores the onboarding machine and browsed folder after unmount', async () => {
    const first = render(<RepoScanFlow onboarding onClose={() => {}} onDone={() => {}} />)
    fireEvent.change(await screen.findByLabelText('Machine'), { target: { value: 'vmi34' } })
    fireEvent.click(screen.getByRole('button', { name: /^On this machine/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Open folder src' }))
    await waitFor(() =>
      expect(browse).toHaveBeenCalledWith({
        path: '/home/vmi34/src',
        includeHidden: false,
        machineId: 'vmi34',
      }),
    )
    first.unmount()
    browse.mockClear()

    render(<RepoScanFlow onboarding onClose={() => {}} onDone={() => {}} />)

    expect(((await screen.findByLabelText('Machine')) as HTMLSelectElement).value).toBe('vmi34')
    await waitFor(() =>
      expect(browse).toHaveBeenCalledWith({
        path: '/home/vmi34/src',
        includeHidden: false,
        machineId: 'vmi34',
      }),
    )
  })
  it('restores scan results and selections, then keeps the draft cleared after completion', async () => {
    const first = render(<RepoScanFlow onboarding onClose={() => {}} onDone={() => {}} />)
    fireEvent.change(await screen.findByLabelText('Machine'), { target: { value: 'vmi34' } })
    fireEvent.click(await screen.findByRole('button', { name: 'Scan this folder' }))
    fireEvent.click(await screen.findByText('known'))
    fireEvent.click(screen.getByText('fresh'))
    await screen.findByRole('button', { name: 'Add 1 · Remove 1' })
    first.unmount()
    scanMachine.mockClear()

    const onDone = vi.fn()
    const restored = render(<RepoScanFlow onboarding onClose={() => {}} onDone={onDone} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Add 1 · Remove 1' }))
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(2))
    expect(addMany).toHaveBeenCalledWith({ paths: ['/home/vmi34/fresh'], machineId: 'vmi34' })
    expect(scanMachine).not.toHaveBeenCalled()
    expect(uiValues.has('podium.localProjectIntake.draft')).toBe(false)

    // Keep the body mounted while another progress update commits. The save
    // effect must not undo finish's durable clear.
    fireEvent.click(screen.getByText('fresh'))
    restored.rerender(<RepoScanFlow onboarding onClose={() => {}} onDone={onDone} />)
    expect(uiValues.has('podium.localProjectIntake.draft')).toBe(false)
  })

  /**
   * POD-1295 — the route a machine with nothing on its disk never had. These
   * assert the WHOLE trip: the button opens a row, the row's name is what the
   * server is asked for, and creating a repository completes activation the way
   * picking an existing one does.
   */
  it('creates a repository in the browsed folder and completes activation', async () => {
    const onDone = vi.fn()
    render(<RepoScanFlow onClose={() => {}} onDone={onDone} />)
    fireEvent.change(await screen.findByLabelText('Machine'), { target: { value: 'vmi34' } })
    await screen.findByRole('button', { name: 'Open folder src' })

    fireEvent.click(screen.getByRole('button', { name: 'New repository' }))
    const field = await screen.findByLabelText('New repository name')
    fireEvent.change(field, { target: { value: '  flight-planner  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create repository' }))

    await waitFor(() =>
      expect(createRepo).toHaveBeenCalledWith({
        machineId: 'vmi34',
        parentPath: '/home/vmi34',
        name: 'flight-planner',
      }),
    )
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(1))
  })

  it('creates a plain folder and stays open, re-listing so it can be stepped into', async () => {
    const onDone = vi.fn()
    render(<RepoScanFlow onClose={() => {}} onDone={onDone} />)
    fireEvent.change(await screen.findByLabelText('Machine'), { target: { value: 'vmi34' } })
    await screen.findByRole('button', { name: 'Open folder src' })
    browse.mockClear()

    fireEvent.click(screen.getByRole('button', { name: 'New folder' }))
    fireEvent.change(await screen.findByLabelText('New folder name'), {
      target: { value: 'projects' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Create folder' }))

    await waitFor(() =>
      expect(createFolder).toHaveBeenCalledWith({
        machineId: 'vmi34',
        parentPath: '/home/vmi34',
        name: 'projects',
      }),
    )
    // A folder is not a repository, so nothing is registered and nothing finishes.
    await waitFor(() => expect(browse).toHaveBeenCalled())
    expect(onDone).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('renames a folder from its right-click menu', async () => {
    render(<RepoScanFlow onClose={() => {}} onDone={() => {}} />)
    fireEvent.change(await screen.findByLabelText('Machine'), { target: { value: 'vmi34' } })

    // Rename is a menu item, not a control sitting on every row: it is rare next
    // to "open" and "use", and a per-row button reads as an invitation.
    const row = await screen.findByRole('button', { name: 'Open folder src' })
    expect(screen.queryByRole('button', { name: 'Rename folder src' })).toBeNull()
    fireEvent.contextMenu(row)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename…' }))
    const field = await screen.findByLabelText('Rename folder src')
    fireEvent.change(field, { target: { value: 'sources' } })
    fireEvent.keyDown(field, { key: 'Enter' })

    await waitFor(() =>
      expect(renameFolder).toHaveBeenCalledWith({
        machineId: 'vmi34',
        parentPath: '/home/vmi34',
        currentName: 'src',
        name: 'sources',
      }),
    )
  })

  it('takes Escape as cancelling the name, not as closing the picker', async () => {
    const onClose = vi.fn()
    render(<RepoScanFlow onClose={onClose} onDone={() => {}} />)
    fireEvent.change(await screen.findByLabelText('Machine'), { target: { value: 'vmi34' } })
    await screen.findByRole('button', { name: 'Open folder src' })

    fireEvent.click(screen.getByRole('button', { name: 'New repository' }))
    const field = await screen.findByLabelText('New repository name')
    fireEvent.change(field, { target: { value: 'oops' } })
    fireEvent.keyDown(field, { key: 'Escape' })

    await waitFor(() => expect(screen.queryByLabelText('New repository name')).toBeNull())
    expect(createRepo).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeTruthy()
  })
  it('offers a repo row its own actions in the menu, and a plain folder fewer', async () => {
    render(<RepoScanFlow onClose={() => {}} onDone={() => {}} />)
    fireEvent.change(await screen.findByLabelText('Machine'), { target: { value: 'vmi34' } })

    fireEvent.contextMenu(await screen.findByRole('button', { name: 'Open folder myrepo' }))
    expect(await screen.findByRole('menuitem', { name: 'Use repository' })).toBeTruthy()
    // Escape belongs to the menu here, not to the dialog underneath it.
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(screen.getByRole('dialog')).toBeTruthy()

    fireEvent.contextMenu(screen.getByRole('button', { name: 'Open folder src' }))
    await screen.findByRole('menuitem', { name: 'Rename…' })
    expect(screen.queryByRole('menuitem', { name: 'Use repository' })).toBeNull()
  })
})
