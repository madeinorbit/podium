import '@podium/client-graph/synced-models'
import { sandboxPreviewUnknown } from '@podium/client-core/cloud-place'
import { fullDevice } from '@podium/client-graph/full-device-fixture'
import { liveFixture } from '@podium/client-graph/live-fixture'
import { MobxPool } from '@podium/client-graph/pool'
import { sandboxes } from '@podium/client-graph/sandbox-view'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { CloudContext } from './cloud-place'
import { SandboxChip, TaskSandboxes } from './SandboxChip'

const query = vi.fn()
const submit = vi.fn(async () => ({
  outcome: 'applied',
  result: {},
  receipt: { feedId: 'f', epoch: 'e', seq: 1 },
  replayed: false,
}))
vi.mock('@podium/client-core/react', async (original) => ({
  ...(await original<typeof import('@podium/client-core/react')>()),
  useRequestClient: () => ({
    cloud: { deletePreview: { query } },
    sync: { submit: { mutate: submit } },
  }),
  useCommands: () => ({ sessions: {} }),
  useUi: () => ({}),
}))
vi.mock('@/app/header-data', () => ({ usePoolMachines: () => [] }))
vi.mock('@/lib/session-handoff', () => ({ useSessionHandoff: () => vi.fn() }))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

function renderBox(failureReason?: string) {
  const pool = fullDevice(new MobxPool({ selectedIssueId: null, coarseNow: 0 }))
  const live = liveFixture(pool)
  const machine = {
    id: 'box',
    name: 'Invoices',
    owned: true,
    use: 'granted',
    sandbox: true,
    cloud: {
      purpose: 'sandbox',
      size: 'medium',
      powerDesired: 'awake',
      powerObserved: 'awake',
      failureCode: failureReason ? 'save-failed' : null,
      failureReason,
      provider: 'boat',
    },
  }
  const update = (value: typeof machine) =>
    pool.apply({ type: 'update', rows: [{ kind: 'machine', id: 'box', value: value as never }] })
  update(machine)
  pool.apply({
    type: 'update',
    rows: [
      {
        kind: 'issue',
        id: 'task',
        value: {
          id: 'task',
          title: 'Export invoices',
          stage: 'in_progress',
          machineId: 'box',
        } as never,
      },
      {
        kind: 'session',
        id: 'agent',
        value: {
          sessionId: 'agent',
          issueId: 'task',
          machineId: 'box',
          status: 'live',
          name: 'Check layout',
          agentKind: 'codex',
        } as never,
      },
    ],
  })
  live.online('box', true)
  render(
    <CloudContext.Provider value={{ pool, last: {}, remember: vi.fn() }}>
      <SandboxChip sessionId="agent" />
    </CloudContext.Provider>,
  )
  return () =>
    update({ ...machine, cloud: { ...machine.cloud, failureCode: null, failureReason: undefined } })
}

async function askToDelete() {
  fireEvent.click(screen.getByRole('button', { name: /Cloud · Running/ }))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete sandbox' }))
  return within(await screen.findByRole('dialog'))
}

it('keeps saved work on the task without offering a deleted sandbox, then dates the restore', () => {
  const pool = fullDevice(new MobxPool({ selectedIssueId: null, coarseNow: 0 }))
  const live = liveFixture(pool)
  pool.apply({
    type: 'update',
    rows: [{ kind: 'issue', id: 'task', value: { id: 'task', machineId: 'box' } as never }],
  })
  const update = (power: string, savedWork?: string) =>
    act(() => {
      live.online('box', power === 'awake')
      pool.apply({
        type: 'update',
        rows: [
          {
            kind: 'machine',
            id: 'box',
            value: {
              id: 'box',
              owned: true,
              use: 'granted',
              cloud: {
                purpose: 'sandbox',
                powerObserved: power,
                powerDesired: power,
                savedAt: savedWork ? '2026-12-20T08:30:00Z' : undefined,
                savedWork,
              },
            } as never,
          },
        ],
      })
    })
  update('deleted', 'held')
  render(
    <CloudContext.Provider value={{ pool, last: {}, remember: vi.fn() }}>
      <TaskSandboxes issueId="task" />
    </CloudContext.Provider>,
  )
  expect(screen.getByText('Cloud · Deleted')).toBeTruthy()
  expect(screen.getByText('Your work is saved. Writing makes a new sandbox.')).toBeTruthy()
  expect(screen.queryByRole('button')).toBeNull()
  expect(sandboxes(pool).machines).toHaveLength(0)
  expect(sandboxes(pool).at('box')).toBeUndefined()
  update('deleted', 'previous')
  expect(screen.getByText(/Only the save from 2026-12-20 08:30 UTC/)).toBeTruthy()
  update('awake', 'restored')
  expect(screen.getByRole('button', { name: /Cloud · Running/ })).toBeTruthy()
  expect(screen.getByText('Restored from the save on 2026-12-20 08:30 UTC.')).toBeTruthy()
  update('deleted')
  expect(screen.queryByText(/Cloud · Deleted/)).toBeNull()
})

it('keeps the normal delete and local roster when no preview is available', async () => {
  query.mockRejectedValueOnce(new Error('offline'))
  renderBox()
  const dialog = await askToDelete()
  expect(await dialog.findByText(sandboxPreviewUnknown)).toBeTruthy()
  expect(dialog.queryByText(/Delete without saving/)).toBeNull()
  expect(dialog.getByText('Task · Export invoices')).toBeTruthy()
  expect(dialog.getByText('Agent · Check layout')).toBeTruthy()
  expect(submit).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name: 'Delete sandbox' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(submit).toHaveBeenCalledTimes(1)
  expect(submit).toHaveBeenCalledWith(
    expect.objectContaining({
      command: 'cloud.delete',
      input: { machineId: 'box' },
      confirmed: true,
    }),
  )
})

it.each([
  { work: [], warning: /could not check what would be lost/ },
  { work: ['invoices: 2 commits not pushed'], warning: /permanently lose/ },
])('requires a separate decision to discard after a failed save ($work)', async ({
  work,
  warning,
}) => {
  query.mockResolvedValueOnce({
    tasks: ['Export invoices'],
    agents: ['Check layout'],
    work,
    saved: false,
  })
  const reason = 'The sandbox could not be saved.'
  renderBox(reason)
  expect(screen.getByRole('alert').textContent).toBe(reason)
  const dialog = await askToDelete()
  if (!work.length) expect(await dialog.findByText(sandboxPreviewUnknown)).toBeTruthy()
  expect(dialog.queryByText(/All changes are pushed/)).toBeNull()
  expect(await dialog.findByRole('button', { name: 'Save and delete' })).toBeTruthy()
  fireEvent.click(dialog.getByRole('button', { name: 'Delete without saving…' }))
  expect(dialog.getByText(warning)).toBeTruthy()
  for (const line of work) expect(dialog.getByText(line)).toBeTruthy()
  expect(submit).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name: 'Delete without saving' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(submit).toHaveBeenCalledTimes(1)
  expect(submit).toHaveBeenCalledWith(
    expect.objectContaining({
      command: 'cloud.delete',
      input: { machineId: 'box', withoutSaving: true },
      confirmed: true,
    }),
  )
})

it('rechecks when a save succeeds during review and withdraws the discard option', async () => {
  const clean = { tasks: ['Export invoices'], agents: [], work: [], saved: true, current: true }
  query
    .mockResolvedValueOnce({ ...clean, current: false, saved: false, work: ['Old save'] })
    .mockResolvedValueOnce(clean)
  const saved = renderBox('The last save failed.')
  const dialog = await askToDelete()
  expect(await dialog.findByText('Last known work')).toBeTruthy()
  expect(dialog.getByText(sandboxPreviewUnknown)).toBeTruthy()
  fireEvent.click(dialog.getByRole('button', { name: 'Delete without saving…' }))
  expect(dialog.getByText(/could not check what would be lost/)).toBeTruthy()
  act(saved)
  expect(await dialog.findByText(/All changes are pushed/)).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(dialog.queryByText(/Delete without saving/)).toBeNull()
  expect(submit).not.toHaveBeenCalled()
})
