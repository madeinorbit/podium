import '@podium/client-graph/synced-models'
import { fullDevice } from '@podium/client-graph/full-device-fixture'
import { MobxPool } from '@podium/client-graph/pool'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { CloudContext } from './cloud-place'
import { SandboxChip } from './SandboxChip'

const submit = vi.fn(async () => ({
  outcome: 'applied',
  result: {},
  receipt: { feedId: 'f', epoch: 'e', seq: 1 },
  replayed: false,
}))
vi.mock('@podium/client-core/react', async (original) => ({
  ...(await original<typeof import('@podium/client-core/react')>()),
  useRequestClient: () => ({ cloud: {}, sync: { submit: { mutate: submit } } }),
  useCommands: () => ({ sessions: {} }),
  useUi: () => ({}),
}))
vi.mock('@/app/header-data', () => ({ usePoolMachines: () => [] }))
vi.mock('@/lib/session-handoff', () => ({ useSessionHandoff: () => vi.fn() }))

afterEach(cleanup)

it('warns and deletes the selected sandbox on confirmation without cloud.deletePreview', async () => {
  const pool = fullDevice(new MobxPool({ selectedIssueId: null, coarseNow: 0 }))
  pool.apply({
    type: 'update',
    rows: [
      {
        kind: 'machine',
        id: 'box',
        value: {
          id: 'box',
          name: 'Invoices',
          owned: true,
          use: 'granted',
          sandbox: true,
          cloud: {
            purpose: 'sandbox',
            size: 'medium',
            powerDesired: 'asleep',
            powerObserved: 'asleep',
          },
        } as never,
      },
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
  render(
    <CloudContext.Provider value={{ pool, last: {}, remember: vi.fn() }}>
      <SandboxChip sessionId="agent" />
    </CloudContext.Provider>,
  )
  fireEvent.click(screen.getByRole('button', { name: /Cloud · Asleep/ }))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete sandbox' }))
  const dialog = within(await screen.findByRole('dialog'))
  expect((await dialog.findByRole('alert')).textContent).toBe(
    'Work that is not pushed is lost. Push it first if you need it.',
  )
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
