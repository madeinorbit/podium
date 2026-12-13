import { asClientPrincipal } from '@podium/client-core/principal'
import { StoreProvider, useClientRuntime, useUiValue } from '@podium/client-core/react'
import type { ClientRuntime } from '@podium/client-core/runtime-root'
import { UI_STATE_KEYS } from '@podium/client-core/ui-state'
import type { MobxPool } from '@podium/client-graph'
import type { StartupPool } from '@podium/client-graph/host'
import { asSessionId, asUserId } from '@podium/model/browser'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import {
  attachWorklistPool,
  useStartupWorklistPool,
  useWorklistPool,
} from '@/app/store-worklist-pool'
import * as startupScheduler from '../../../../../packages/client-graph/src/host/startup-scheduler'
import { createSidebarFixture } from '../../../test/sidebar-fixture'
import { usePaneSession } from '../terminal/use-session-pane-inputs'
import { PoolSidebarUnified } from './pool-sidebar'

let runtime: ClientRuntime
let full: MobxPool | null = null
let startup: StartupPool | null = null
let start: (() => Promise<void>) | undefined
const errors: Error[] = []

function Probe() {
  runtime = useClientRuntime()
  full = useWorklistPool()
  startup = useStartupWorklistPool()
  const pane = useUiValue('paneA')
  const session = usePaneSession(pane ? asSessionId(pane) : undefined)
  return <div data-testid="startup-agent-pane">{session?.sessionId ?? 'empty'}</div>
}
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.clear()
  full = null
  startup = null
  start = undefined
  errors.length = 0
})

async function open() {
  localStorage.clear()
  history.replaceState(null, '', '/')
  vi.spyOn(startupScheduler, 'afterStartupPaint').mockImplementation((task) => {
    start = task
    return () => {}
  })
  const fixture = createSidebarFixture(97, Date.parse('2026-10-05T12:00:00Z'), true, 'warm-viewer')
  render(
    <StoreProvider
      principal={asClientPrincipal(asUserId('warm-viewer'))}
      config={{ httpOrigin: 'http://offline.invalid', wsClientUrl: 'ws://offline.invalid' }}
      api={fixture.api}
      createReplicaFn={() => fixture.replica}
      networkEnabled={false}
      onFatalError={(error) => {
        throw new Error(error)
      }}
      attachRuntime={(owner) => {
        owner.ui.setDevicePref(
          UI_STATE_KEYS.worklistViewport,
          JSON.stringify({
            version: 1,
            sections: [{ key: 'synthetic-repo', ids: ['synthetic-0', 'synthetic-1'] }],
          }),
        )
        return attachWorklistPool(owner, (error) => errors.push(error))
      }}
    >
      <Probe />
      <PoolSidebarUnified />
    </StoreProvider>,
  )
  await screen.findByText('Synthetic task 0')
  return fixture
}

it('paints current cached records and accepts selection before the complete graph, without partial progress', async () => {
  const fixture = await open()
  const firstPool = startup!.pool
  const firstModel = firstPool.issueObject('synthetic-0')
  expect(full).toBeNull()
  expect(firstPool.tables.issue.size).toBe(2)
  expect(screen.getAllByText('Loading activity…')).toHaveLength(2)
  expect(screen.getByText('SYN-1000')).toBeTruthy()
  fireEvent.click(screen.getByText('Synthetic task 1'))
  expect(runtime.ui.selectedIssueId).toBe('synthetic-1')
  await act(async () => {
    fixture.patch('issueProjection', 'synthetic-1', { title: 'Current incoming title' })
  })
  await screen.findByText('Current incoming title')
  await act(async () => {
    await start!()
  })
  await waitFor(() => expect(full).toBe(firstPool))
  expect(full!.issueObject('synthetic-0')).toBe(firstModel)
  expect(full!.issueObject('synthetic-1').title).toBe('Current incoming title')
  expect(runtime.ui.selectedIssueId).toBe('synthetic-1')
  expect(screen.queryByText('Loading activity…')).toBeNull()
  expect(errors).toEqual([])
})

it('does not continue the queued startup after its runtime is retired', async () => {
  await open()
  const retired = startup!.pool
  const queued = start!
  cleanup()
  await act(async () => {
    await queued()
  })
  expect(retired.tables.issue.size).toBe(0)
  expect(errors).toEqual([])
})

it('opens the agent pane for a task clicked during warm startup (POD-8782)', async () => {
  await open()
  expect(full).toBeNull()
  fireEvent.click(screen.getByText('Synthetic task 1'))
  await act(async () => {
    await start!()
  })
  await waitFor(() => expect(full).not.toBeNull())
  await waitFor(() => {
    expect(screen.getByTestId('startup-agent-pane').textContent).toBe('synthetic-session-1')
  })
  expect(runtime.ui.paneA).toBe('synthetic-session-1')
})
