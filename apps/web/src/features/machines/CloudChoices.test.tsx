import '@podium/client-graph/synced-models'
import { fullDevice } from '@podium/client-graph/full-device-fixture'
import { MobxPool } from '@podium/client-graph/pool'
import type { SandboxChoiceOffer } from '@podium/model/browser'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { CloudChoices } from './CloudChoices'
import { CloudContext, CloudPlaces, useCloudPicker } from './cloud-place'

afterEach(cleanup)

let workspace: MobxPool
vi.mock('@/app/store-worklist-pool', () => ({ useWorklistPool: () => workspace }))
vi.mock('@/lib/use-persisted-ui-state', () => ({ usePersistedUiState: () => [{}, vi.fn()] }))
const client = {
  cloud: {
    capabilities: {
      query: async () => ({
        enabled: true,
        sizes: ['medium'],
        providers: [
          { id: 'a', name: 'Alpha', sizes: ['medium'], state: 'connected' },
          { id: 'b', name: 'Beta', sizes: ['medium'], state: 'connected' },
        ],
      }),
    },
  },
}
vi.mock('@podium/client-core/react', () => ({
  useRequestClient: () => client,
  useCommands: () => ({}),
}))

it('reflects an admin’s synced order change in an open picker', async () => {
  workspace = fullDevice(new MobxPool({ selectedIssueId: null, coarseNow: 0 }))
  render(
    <CloudPlaces>
      <Menu adding={false} />
    </CloudPlaces>,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Machine' }))
  await screen.findByRole('menuitem', { name: /Provider, Automatic.*Alpha first/ })
  act(() => {
    workspace.apply({
      type: 'update',
      rows: [
        {
          kind: 'instancePreferences',
          id: 'instance',
          value: { id: 'instance', sandboxProviderOrder: ['b'] } as never,
        },
      ],
    })
  })
  await screen.findByRole('menuitem', { name: /Provider, Automatic.*Beta first/ })
  cleanup()
  workspace.dispose()
})

function Menu({ adding, taskMachineId }: { adding: boolean; taskMachineId?: string }) {
  const picker = useCloudPicker()
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger>Machine</DropdownMenuTrigger>
      <DropdownMenuContent>
        <CloudChoices picker={picker} adding={adding} taskMachineId={taskMachineId} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

async function open(
  adding: boolean,
  sandboxChoices?: SandboxChoiceOffer[],
  multiple = false,
  taskMachineId?: string,
) {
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
          cloud: { purpose: 'sandbox', powerDesired: 'asleep', powerObserved: 'asleep' },
        } as never,
      },
    ],
  })
  render(
    <CloudContext.Provider
      value={{
        pool,
        last: {},
        remember: vi.fn(),
        capabilities: {
          enabled: true,
          sizes: ['medium'],
          sandboxChoices,
          providers: multiple
            ? [
                { id: 'first', name: 'First', sizes: ['medium'], state: 'at-capacity' },
                { id: 'small', name: 'Small only', sizes: ['small'], state: 'connected' },
                { id: 'down', name: 'Offline', sizes: ['medium'], state: 'unavailable' },
              ]
            : [],
        },
      }}
    >
      <Menu adding={adding} taskMachineId={taskMachineId} />
    </CloudContext.Provider>,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Machine' }))
  await screen.findByRole('menuitem', { name: /^Cloud/ })
}

it('offers placement for an agent when the task runs on an ordinary machine', async () => {
  await open(true, ['task', 'own'], true, 'local')
  expect(screen.getByRole('menuitem', { name: /Provider, Automatic/ })).toBeTruthy()
  expect(screen.getByRole('menuitem', { name: /Size, Medium/ })).toBeTruthy()
})

it('has no provider choice when joining the existing task sandbox', async () => {
  await open(true, ['task', 'own'], true, 'box')
  expect(screen.queryByRole('menuitem', { name: /Provider,/ })).toBeNull()
})

it('offers a full provider, explains the wait and disables incompatible choices', async () => {
  await open(false, undefined, true)
  fireEvent.click(screen.getByRole('menuitem', { name: /Provider, Automatic.*First/ }))
  expect(
    (await screen.findByRole('menuitem', { name: /Small only.*Medium/ })).getAttribute(
      'aria-disabled',
    ),
  ).toBe('true')
  expect(
    screen.getByRole('menuitem', { name: /Offline.*Unavailable/ }).getAttribute('aria-disabled'),
  ).toBe('true')
  fireEvent.click(screen.getByRole('menuitem', { name: /^First.*wait/ }))
  expect(screen.getByRole('menuitem', { name: /Provider, First/ })).toBeTruthy()
})

it('keeps new top-level tasks to a size even when a named sandbox exists', async () => {
  await open(false, ['task', 'own', 'parent', 'named'])
  expect(screen.queryByRole('menuitem', { name: /Provider,/ })).toBeNull()
  expect(screen.getByRole('menuitem', { name: /Size, Medium/ })).toBeTruthy()
  expect(screen.queryByRole('menuitem', { name: /Sandbox,/ })).toBeNull()
})

it.each([
  { choices: undefined },
  { choices: ['task'] as SandboxChoiceOffer[] },
])('hides sharing for an agent when only task placement is available ($choices)', async ({
  choices,
}) => {
  await open(true, choices)
  expect(screen.queryByRole('menuitem', { name: /Sandbox,/ })).toBeNull()
})

it('offers only the sharing choices the server accepts and describes the named sandbox', async () => {
  await open(true, ['task', 'named'])
  fireEvent.click(screen.getByRole('menuitem', { name: /Sandbox, This task/ }))
  fireEvent.click(await screen.findByRole('menuitem', { name: /Join Invoices.*Asleep/ }))
  expect(screen.getByText('Another sandbox')).toBeTruthy()
  expect(screen.queryByText('Its own')).toBeNull()
  expect(screen.getByRole('menuitem', { name: 'Sandbox, Join Invoices' })).toBeTruthy()
})
