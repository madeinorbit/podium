import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { InputHTMLAttributes } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CloudContext } from '@/features/machines/cloud-place'
import { makeIssue } from '@/lib/test-issue'
import { modelCatalogFixture } from '@/test-support/model-catalog-mock'
import '@/test-support/mock-core-store-handle'
// POD-3911: settings requests need real pool records, not the legacy hand-mock.
import '@/test-support/mock-pool-fixture'
import '@/test-support/mock-command-launch'
import { NewIssueDialog } from './NewIssueDialog'

// Typed input so the assertions below can read back the payload create received.
const create = vi.fn(async (_input: Record<string, unknown>) => makeIssue({ id: 'new-issue' }))
const update = vi.fn(async () => ({}))
const heldFile = { id: 'held-1', filename: 'shot.png', mediaType: 'image/png', kind: 'image' }
const uploadImage = vi.fn(async (_input: Record<string, unknown>) => ({
  path: '',
  attachment: heldFile,
}))
/** Start work now is the pool's `issue.start` (POD-6421); `queued` is whether
 *  the start was durably queued. */
const { queued } = vi.hoisted(() => ({ queued: { ok: true } }))
const spawnIssueAgent = vi.fn((_input: Record<string, unknown>) => {
  const settled = Promise.resolve(queued.ok)
  return {
    sessionId: 'started-session',
    issueId: 'iss_started',
    mutationId: 'm-1',
    settled,
    outcome: settled.then((ok) => (ok ? 'started' : 'failed')),
    proposed: Promise.resolve(false),
  }
})
/** The one start the dialog asked for. */
const started = () => spawnIssueAgent.mock.calls[0]?.[0]
const { machines } = vi.hoisted(() => ({ machines: [] as Array<Record<string, unknown>> }))
const liveCatalog = {
  'claude-code': [{ value: 'reported-opus', label: 'Reported Opus', efforts: ['low', 'high'] }],
}

vi.mock('@/app/store', () => {
  const makeStore = () => ({
    repos: [
      {
        path: '/repo',
        originUrl: 'https://example.test/repo.git',
        branch: 'main',
        machineId: 'mine',
        worktrees: [
          { path: '/repo/.worktrees/feature-auth', branch: 'feature-auth' },
          { path: '/repo/.worktrees/bugfix-login', branch: 'bugfix-login' },
        ],
      },
      { path: '/other', branch: 'trunk', worktrees: [] },
      { path: '/repo/.worktrees/side', kind: 'worktree', branch: 'side', worktrees: [] },
    ],
    issues: [],
    machines,
    spawnIssueAgent,
    setSelectedIssueId: vi.fn(),
    setSelectedWorktree: vi.fn(),
    setPanelMode: vi.fn(),
    setPane: vi.fn(),
    setView: vi.fn(),
    trpc: {
      settings: {
        get: {
          query: vi.fn(async () => ({
            sessionDefaults: { agent: 'claude-code' },
            gitWorkflow: { defaultParentBranch: 'main' },
          })),
        },
      },
      issues: {
        create: { mutate: create },
        update: { mutate: update },
      },
      sessions: {
        uploadImage: { mutate: (input: Record<string, unknown>) => uploadImage(input) },
      },
    },
  })
  // Keep ports stable without reading suite spies while vi.mock is hoisted.
  let store: ReturnType<typeof makeStore> | undefined
  const useStore = () => (store ??= makeStore())
  // The selector-store hook reads slices off the same store shape.
  return {
    useStore,
    readFixture: (sel: (s: unknown) => unknown) => sel(useStore() as never),
  }
})

type CheckboxMockProps = {
  checked?: boolean
  onCheckedChange?: (checked: boolean) => void
} & InputHTMLAttributes<HTMLInputElement>

vi.mock('@/lib/hooks/use-is-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/components/ui/checkbox', () => ({
  Checkbox: ({ checked, onCheckedChange, ...props }: CheckboxMockProps) => (
    <input
      type="checkbox"
      checked={checked}
      onChange={(e) => onCheckedChange?.(e.currentTarget.checked)}
      {...props}
    />
  ),
}))

afterEach(() => {
  cleanup()
  create.mockClear()
  update.mockClear()
  uploadImage.mockClear()
  spawnIssueAgent.mockClear()
  queued.ok = true
  machines.length = 0
  modelCatalogFixture.current = {}
})

describe('NewIssueDialog start-work band', () => {
  it('clears both guarded fields after create-more and submits the next draft', async () => {
    render(<NewIssueDialog onClose={vi.fn()} />)
    const title = screen.getByLabelText('Title') as HTMLInputElement
    const description = screen.getByLabelText('Description') as HTMLTextAreaElement
    fireEvent.change(title, { target: { value: 'First task' } })
    fireEvent.change(description, { target: { value: 'First description' } })
    // Happy DOM does not toggle the hidden checkbox for Base UI's forwarded
    // PointerEvent. Activate that native input to exercise the same handler.
    fireEvent.click(screen.getByRole('switch').parentElement!.querySelector('input')!)
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() =>
      expect(spawnIssueAgent).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'First task' }),
      ),
    )
    await waitFor(() => {
      expect(title.value).toBe('')
      expect(description.value).toBe('')
      expect(document.activeElement).toBe(title)
    })
    fireEvent.change(title, { target: { value: 'Second task' } })
    fireEvent.change(description, { target: { value: 'Second description' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() =>
      expect(spawnIssueAgent).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          title: 'Second task',
          description: 'Second description',
        }),
      ),
    )
    expect(create).not.toHaveBeenCalled()
  })

  it('preselects the default agent and sends the one you pick', async () => {
    render(<NewIssueDialog onClose={vi.fn()} />)

    const agentTrigger = screen.getByRole('button', { name: 'Agent' })
    expect(agentTrigger.textContent).toContain('Claude Code')
    expect(agentTrigger.textContent).not.toContain('default')
    fireEvent.click(agentTrigger)
    expect(await screen.findByRole('menuitem', { name: 'Claude Code' })).toBeTruthy()
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Cursor' }))

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Cursor task' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    await waitFor(() =>
      expect(spawnIssueAgent).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Cursor task', agentKind: 'cursor' }),
      ),
    )
    // A picked agent is pinned on the task, not left on the configured one.
    expect(started()).not.toHaveProperty('inheritAgent')
    expect(create).not.toHaveBeenCalled()
  })

  it('starts on the configured agent when you pick none, painting it meanwhile', async () => {
    render(<NewIssueDialog onClose={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Default agent' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(spawnIssueAgent).toHaveBeenCalled())
    expect(started()).toEqual(
      expect.objectContaining({
        title: 'Default agent',
        description: '',
        agentKind: 'claude-code',
        inheritAgent: true,
        target: expect.objectContaining({ path: '/repo', repoPath: '/repo' }),
      }),
    )
    // Defaults stay off the start, as they stayed off the create.
    for (const key of ['model', 'effort', 'priority', 'stage'])
      expect(started()).not.toHaveProperty(key)
    expect(started()?.target).not.toHaveProperty('machineId')
  })

  it('carries the priority and the chosen stage on the start', async () => {
    const onClose = vi.fn()
    render(<NewIssueDialog onClose={onClose} initialStage="planning" />)
    fireEvent.click(screen.getByRole('button', { name: /P2/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /P1/ }))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Planned task' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(started()).toEqual(
      expect.objectContaining({ title: 'Planned task', priority: 1, stage: 'planning' }),
    )
    // The stage rides the start: no follow-up patch on a task that is not a row.
    expect(update).not.toHaveBeenCalled()
  })

  it('stays open and says so when the start could not be queued', async () => {
    queued.ok = false
    const onClose = vi.fn()
    render(<NewIssueDialog onClose={onClose} />)
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Not queued' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    expect(await screen.findByText("Couldn't start the task.")).toBeTruthy()
    expect(onClose).not.toHaveBeenCalled()
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Not queued')
  })

  it('hides harnesses missing on every repo host', async () => {
    machines.push({
      id: 'mine',
      name: 'mine',
      hostname: 'mine',
      online: true,
      inventory: {
        agents: [
          { kind: 'claude-code', installed: true, login: { state: 'in' } },
          { kind: 'cursor', installed: false, login: { state: 'unknown' } },
        ],
      },
    })
    render(<NewIssueDialog onClose={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Agent' }))
    expect(await screen.findByRole('menuitem', { name: 'Set up agents…' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: /Cursor/ })).toBeNull()
    const claude = screen.getByRole('menuitem', { name: 'Claude Code' })
    expect(claude.getAttribute('data-refused')).toBeNull()
  })

  it('collapses the band and files a bare ticket when start-now is off', async () => {
    render(<NewIssueDialog onClose={vi.fn()} />)

    // Chosen while the band is open…
    fireEvent.click(screen.getByRole('button', { name: 'Agent' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Cursor' }))

    const startNow = screen.getByRole('checkbox', { name: 'Start work now' }) as HTMLInputElement
    fireEvent.click(startNow)
    expect(startNow.checked).toBe(false)
    // …and gone with the band, which says so in as many words.
    expect(screen.queryByRole('button', { name: 'Agent' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Machine' })).toBeNull()
    expect(screen.getByText(/chosen when you start it/)).toBeTruthy()

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Deferred task' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(create).toHaveBeenCalled())
    expect(spawnIssueAgent).not.toHaveBeenCalled()
    expect(create.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ title: 'Deferred task', startNow: false }),
    )
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty('defaultAgent')
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty('machineId')
  })

  it('toggles the band with ⌥S', () => {
    render(<NewIssueDialog onClose={vi.fn()} />)

    expect(screen.getByRole('button', { name: 'Agent' })).toBeTruthy()
    fireEvent.keyDown(screen.getByLabelText('Title'), { code: 'KeyS', altKey: true })
    expect(screen.queryByRole('button', { name: 'Agent' })).toBeNull()
    fireEvent.keyDown(screen.getByLabelText('Title'), { code: 'KeyS', altKey: true })
    expect(screen.getByRole('button', { name: 'Agent' })).toBeTruthy()
  })

  it('lets you pick a model and passes it to the start', async () => {
    // (Effort is per-model and needs the live catalog, so the effort→create wiring is
    // covered in ModelEffortPicker.live.test.tsx; here we cover model selection.)
    // POD-3911: no static model list; the machine reports the choices.
    modelCatalogFixture.current = liveCatalog
    render(<NewIssueDialog onClose={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Reported Opus' }))

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Tune the model' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    // POD-3911: reported model IDs replace static aliases in the create payload.
    await waitFor(() =>
      expect(spawnIssueAgent).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Tune the model', model: 'reported-opus' }),
      ),
    )
  })

  it('resets a chosen model when the agent changes (model is agent-scoped)', async () => {
    // POD-3911: no static model list; reset a model from the live catalog.
    modelCatalogFixture.current = liveCatalog
    render(<NewIssueDialog onClose={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Reported Opus' }))
    // Switch agent → the model pill falls back to Auto (the report is agent-scoped).
    fireEvent.click(screen.getByRole('button', { name: 'Agent' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Cursor' }))

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Switched agent' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(spawnIssueAgent).toHaveBeenCalled())
    expect(started()).toEqual(expect.objectContaining({ agentKind: 'cursor' }))
    expect(started()).not.toHaveProperty('model')
  })

  it('offers only Auto without a reported catalog and no effort under Auto', async () => {
    render(<NewIssueDialog onClose={vi.fn()} />)
    // POD-3911: no static model list or effort ladder under an Auto model.
    const effort = screen.getByRole('button', { name: 'Effort' }) as HTMLButtonElement
    expect(effort.disabled).toBe(true)
    expect(effort.textContent).toContain('Auto')
    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    expect(await screen.findByRole('menuitem', { name: 'Auto' })).toBeTruthy()
    expect(screen.getAllByRole('menuitem')).toHaveLength(1)
    expect(
      screen.getByText('The model list is unavailable. Use Auto to let the agent choose a model.'),
    ).toBeTruthy()
  })

  it('scopes the header to repo and stage — branch, type, labels and assignee are gone', async () => {
    render(<NewIssueDialog onClose={vi.fn()} />)

    const repoButton = screen.getByRole('button', { name: 'repo' })
    expect(repoButton.querySelector('svg')).toBeTruthy()
    fireEvent.click(repoButton)
    expect(await screen.findByRole('menuitem', { name: 'repo' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: 'other' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'side' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'main (default)' })).toBeNull()

    fireEvent.keyDown(document.body, { key: 'Escape' })

    // The glyph carries its own label, so the stage pill's name doubles it.
    expect(screen.getByRole('button', { name: /Backlog/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'main (default)' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Labels' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Assignee' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'task' })).toBeNull()
  })

  it('keeps pasted URLs as plain description text and has no Linear control', async () => {
    render(<NewIssueDialog onClose={vi.fn()} />)

    expect(screen.queryByRole('button', { name: /Linear/ })).toBeNull()
    fireEvent.change(screen.getByLabelText('Description'), {
      target: { value: 'context: https://linear.app/acme/issue/ENG-412/fix-the-login' },
    })

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Context link' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(spawnIssueAgent).toHaveBeenCalled())
    expect(started()).toEqual(
      expect.objectContaining({
        description: 'context: https://linear.app/acme/issue/ENG-412/fix-the-login',
      }),
    )
    expect(started()).not.toHaveProperty('linear')
  })
})

it('offers the online name instead of stale offline rows in the new-task picker', async () => {
  const facts = {
    name: 'same laptop',
    hostname: 'same.local',
    serviceAssignment: { server: false, agentExecution: true },
    availability: { daemon: true },
    inventory: { agents: [{ kind: 'claude-code', installed: true, login: { state: 'in' } }] },
  }
  machines.push({ ...facts, id: 'mine', online: false }, { ...facts, id: 'fresh', online: true })
  render(<NewIssueDialog onClose={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'Machine' }))
  const row = await screen.findByRole('menuitem', { name: /^same laptop/ })
  expect(screen.getAllByRole('menuitem', { name: /^same laptop/ })).toHaveLength(1)
  expect(row.getAttribute('aria-disabled')).not.toBe('true')
  fireEvent.click(row)
  fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Online laptop task' } })
  fireEvent.click(screen.getByRole('button', { name: 'Create' }))
  await waitFor(() =>
    expect(spawnIssueAgent).toHaveBeenCalledWith(
      expect.objectContaining({ target: expect.objectContaining({ machineId: 'fresh' }) }),
    ),
  )
})

it('offers no Use option in the new-issue launch menu', async () => {
  render(<NewIssueDialog onClose={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'Model' }))
  fireEvent.change(await screen.findByPlaceholderText('Filter…'), {
    target: { value: 'my-custom-model' },
  })
  expect(screen.queryByRole('menuitem', { name: /Use / })).toBeNull()
})

it('offers Cloud first and starts there with the chosen size and an image harness', async () => {
  const remember = vi.fn()
  render(
    <CloudContext.Provider
      value={{
        last: {},
        remember,
        capabilities: {
          enabled: true,
          sizes: ['small', 'medium', 'large'],
          image: { harnesses: ['codex'] },
        },
      }}
    >
      <NewIssueDialog onClose={vi.fn()} />
    </CloudContext.Provider>,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Machine' }))
  const cloud = await screen.findByRole('menuitem', { name: /^Cloud/ })
  expect(screen.getAllByRole('menuitem')[0]).toBe(cloud)
  fireEvent.click(await screen.findByRole('menuitem', { name: /Size, Medium/ }))
  fireEvent.click(await screen.findByRole('menuitem', { name: /Large.*8 vCPU.*16 GB/ }))
  expect(remember).toHaveBeenCalledWith({ machineId: 'cloud', size: 'large' })
  expect(screen.getByRole('button', { name: 'Machine' }).textContent).toContain('Cloud · Large')
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
  fireEvent.click(screen.getByRole('button', { name: 'Agent' }))
  const codex = await screen.findByRole('menuitem', { name: 'Codex' })
  expect(codex.getAttribute('aria-description')).toContain('Uses your Codex login')
  fireEvent.click(codex)
  fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Check the build' } })
  fireEvent.click(screen.getByRole('button', { name: 'Create' }))
  await waitFor(() => expect(started()?.target).toMatchObject({ cloud: { size: 'large' } }))
  expect(started()?.target).not.toHaveProperty('machineId')
})

it('starts from Cloud settings with its default size without replacing the last machine', async () => {
  const remember = vi.fn()
  render(
    <CloudContext.Provider
      value={{
        last: { machineId: 'mine', size: 'small', defaultSize: 'large' },
        remember,
        capabilities: { enabled: true, sizes: ['small', 'medium', 'large'] },
      }}
    >
      <NewIssueDialog initialCloud onClose={vi.fn()} />
    </CloudContext.Provider>,
  )
  expect(screen.getByRole('button', { name: 'Machine' }).textContent).toContain('Cloud · Large')
  fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Run in a sandbox' } })
  fireEvent.click(screen.getByRole('button', { name: 'Create' }))
  await waitFor(() => expect(started()?.target).toMatchObject({ cloud: { size: 'large' } }))
  expect(started()?.target).not.toHaveProperty('machineId')
  expect(remember).not.toHaveBeenCalled()
})

describe('files on a new task', () => {
  const file = () => new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' })
  const pick = () =>
    fireEvent.change(screen.getByLabelText('Files to attach'), { target: { files: [file()] } })
  const createButton = () => screen.getByRole('button', { name: 'Create' }) as HTMLButtonElement

  it('holds Create until the upload is done, then starts the task with the file', async () => {
    let finish = () => {}
    uploadImage.mockImplementationOnce(
      async () =>
        await new Promise((resolve) => {
          finish = () => resolve({ path: '', attachment: heldFile })
        }),
    )
    render(<NewIssueDialog onClose={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'With a picture' } })
    pick()
    expect(await screen.findByText('shot.png')).toBeTruthy()
    await waitFor(() => expect(uploadImage).toHaveBeenCalled())
    expect(uploadImage.mock.calls[0]?.[0]).toMatchObject({ filename: 'shot.png', pending: true })
    expect(createButton().disabled).toBe(true)
    finish()
    await waitFor(() => expect(createButton().disabled).toBe(false))
    fireEvent.click(createButton())
    await waitFor(() => expect(spawnIssueAgent).toHaveBeenCalled())
    expect(started()).toMatchObject({ title: 'With a picture', attachments: [heldFile] })
  })

  it('files a task for later with a pasted file', async () => {
    render(<NewIssueDialog onClose={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'For later' } })
    fireEvent.click(screen.getByLabelText('Start work now'))
    fireEvent.paste(screen.getByLabelText('Description'), {
      clipboardData: { items: [{ kind: 'file', getAsFile: file }] },
    })
    await screen.findByText('shot.png')
    await waitFor(() => expect(createButton().disabled).toBe(false))
    fireEvent.click(createButton())
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ startNow: false, attachments: [heldFile] }),
      ),
    )
  })

  it('leaves a removed file off the task', async () => {
    render(<NewIssueDialog onClose={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Without' } })
    pick()
    fireEvent.click(await screen.findByRole('button', { name: 'Remove shot.png' }))
    fireEvent.click(createButton())
    await waitFor(() => expect(spawnIssueAgent).toHaveBeenCalled())
    expect(started()).not.toHaveProperty('attachments')
  })
})
