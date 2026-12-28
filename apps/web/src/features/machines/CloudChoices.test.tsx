import '@podium/client-graph/synced-models'
import { fullDevice } from '@podium/client-graph/full-device-fixture'
import { MobxPool } from '@podium/client-graph/pool'
import type { SandboxChoiceOffer } from '@podium/model/browser'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { CloudChoices } from './CloudChoices'
import { CloudContext, useCloudPicker } from './cloud-place'

afterEach(cleanup)

function Menu({ adding }: { adding: boolean }) {
  const picker = useCloudPicker()
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger>Machine</DropdownMenuTrigger>
      <DropdownMenuContent>
        <CloudChoices picker={picker} adding={adding} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

async function open(adding: boolean, sandboxChoices?: SandboxChoiceOffer[]) {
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
        capabilities: { enabled: true, sizes: ['medium'], sandboxChoices },
      }}
    >
      <Menu adding={adding} />
    </CloudContext.Provider>,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Machine' }))
  await screen.findByRole('menuitem', { name: /^Cloud/ })
}

it('keeps new top-level tasks to a size even when a named sandbox exists', async () => {
  await open(false, ['task', 'own', 'parent', 'named'])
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
