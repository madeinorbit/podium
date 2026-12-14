import { NAVIGATION_LOADING } from '@podium/client-core/navigation-provider'
import { asClientPrincipal } from '@podium/client-core/principal'
import { StoreProvider, useClientRuntime, useUiValue } from '@podium/client-core/react'
import type { ClientRuntime } from '@podium/client-core/runtime-root'
import { UI_STATE_KEYS } from '@podium/client-core/ui-state'
import type { MobxPool } from '@podium/client-graph'
import { fullDevice } from '@podium/client-graph/full-device-fixture'
import type { StartupPool } from '@podium/client-graph/host'
import { LOADING } from '@podium/client-graph/loading'
import * as runtimePool from '@podium/client-graph/runtime-pool'
import { worklistView } from '@podium/client-graph/worklist/view-model'
import { asSessionId, asUserId } from '@podium/model/browser'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { StartupWorkspaceGate } from '@/app/StartupWorkspaceGate'
import {
  attachWorklistPool,
  useStartupWorklistPool,
  useWorklistPool,
} from '@/app/store-worklist-pool'
import { openEmptyDevice } from '@/test-support/empty-device'
import * as startupScheduler from '../../../../../packages/client-graph/src/host/startup-scheduler'
import {
  ISSUE,
  issueValue,
} from '../../../../../packages/client-graph/src/test-support/device.test.fixture'
import { session as sessionValue } from '../../../../../packages/sync/src/conformance/collection-server'
import { createSidebarFixture } from '../../../test/sidebar-fixture'
import { usePaneSession } from '../terminal/use-session-pane-inputs'
import { PoolSidebarUnified } from './pool-sidebar'

let runtime: ClientRuntime
let full: MobxPool | null = null
let startup: StartupPool | null = null
let start: (() => Promise<void>) | undefined
const errors: Error[] = []
let device: Awaited<ReturnType<typeof openEmptyDevice>> | undefined

function Probe() {
  runtime = useClientRuntime()
  full = useWorklistPool()
  startup = useStartupWorklistPool()
  return null
}
function PaneProbe() {
  const pane = useUiValue('paneA')
  const session = usePaneSession(pane ? asSessionId(pane) : undefined)
  return <div data-testid="startup-agent-pane">{session?.sessionId ?? 'empty'}</div>
}
afterEach(() => {
  cleanup()
  device?.dispose()
  device = undefined
  vi.restoreAllMocks()
  localStorage.clear()
  full = null
  startup = null
  start = undefined
  errors.length = 0
})

async function open(priority = false, remembered: 'warm' | 'fresh' | 'stale' = 'warm') {
  localStorage.clear()
  history.replaceState(null, '', '/')
  vi.spyOn(startupScheduler, 'afterStartupPaint').mockImplementation((task) => {
    start = task
    return () => {}
  })
  const fixture = createSidebarFixture(97, Date.parse('2026-10-05T12:00:00Z'), true, 'warm-viewer')
  if (priority) {
    device = await openEmptyDevice({
      world(server) {
        for (let at = 0; at < 97; at++) {
          const id = `synthetic-${at}`
          server.put(ISSUE, id, issueValue(id, { title: `Synthetic task ${at}`, seq: 1000 + at }))
          server.put(
            'session',
            `synthetic-session-${at}`,
            sessionValue(`synthetic-session-${at}`, { issueId: id, status: 'live' }) as Record<
              string,
              unknown
            >,
          )
        }
      },
    })
    device.rows.dispose()
    device.pool.dispose()
  }
  render(
    <StoreProvider
      principal={asClientPrincipal(asUserId('warm-viewer'))}
      config={{ httpOrigin: 'http://offline.invalid', wsClientUrl: 'ws://offline.invalid' }}
      api={fixture.api}
      createReplicaFn={() => device?.facade ?? fixture.replica}
      networkEnabled={false}
      onFatalError={(error) => {
        throw new Error(error)
      }}
      attachRuntime={(owner) => {
        if (remembered !== 'fresh')
          owner.ui.setDevicePref(
            UI_STATE_KEYS.worklistViewport,
            JSON.stringify({
              version: 1,
              sections: [
                {
                  key: 'synthetic-repo',
                  ids: remembered === 'warm' ? ['synthetic-0', 'synthetic-1'] : ['missing-task'],
                },
              ],
            }),
          )
        return attachWorklistPool(owner, (error) => errors.push(error))
      }}
    >
      <Probe />
      <StartupWorkspaceGate>
        <PaneProbe />
      </StartupWorkspaceGate>
      <PoolSidebarUnified />
    </StoreProvider>,
  )
  if (remembered === 'warm') await screen.findByText('Synthetic task 0')
  else await waitFor(() => expect(start).toBeDefined())
  return fixture
}

it.each([
  'fresh',
  'stale',
] as const)('prepares a %s workspace before publishing the complete worklist', async (remembered) => {
  // This resident fixture supplies every collection, including empty ones.
  const create = runtimePool.createRuntimeWorklistPool
  vi.spyOn(runtimePool, 'createRuntimeWorklistPool').mockImplementation((...args) => {
    const handle = create(...args)
    fullDevice(handle.pool)
    return handle
  })
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    return new DOMRect(0, 0, 400, this.dataset.windowRow ? 48 : 800)
  })
  await open(false, remembered)
  expect(full).toBeNull()
  expect(screen.queryByText('Synthetic task 0')).toBeNull()
  await act(async () => {
    await start!()
  })
  await screen.findByText('Only responsive target')
  expect(full!.tables.issue.size).toBe(97)
  expect(full!.issueObject('synthetic-0').title).toBe('Synthetic task 0')
  expect(screen.queryByTestId('worklist-startup')).toBeNull()
  expect(errors).toEqual([])
})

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

it('opens an addressed agent pane before background hydration and keeps it mounted at handoff', async () => {
  await open(true)
  expect(full).toBeNull()
  const presentation = vi
    .spyOn(worklistView(startup!.pool).knownRow('synthetic-1')!, 'ready', 'get')
    .mockReturnValue(LOADING)
  fireEvent.click(screen.getByText('Synthetic task 1'))
  await waitFor(() =>
    expect(screen.getByTestId('startup-agent-pane').textContent).toBe('synthetic-session-1'),
  )
  expect(presentation).not.toHaveBeenCalled()
  presentation.mockRestore()
  expect(full).toBeNull()
  expect(startup!.pool.tables.session.size).toBeLessThan(97)
  expect(screen.getByTestId('worklist-startup')).toBeTruthy()
  const pane = screen.getByTestId('startup-agent-pane')
  fireEvent.click(screen.getByText('Synthetic task 0'))
  expect(screen.getByTestId('startup-agent-pane')).toBe(pane)
  await waitFor(() =>
    expect(screen.getByTestId('startup-agent-pane').textContent).toBe('synthetic-session-0'),
  )
  const providers = vi.spyOn(runtime, 'setNavigationProvider')
  await act(async () => {
    await start!()
  })
  await waitFor(() => expect(full).not.toBeNull())
  expect(screen.getByTestId('startup-agent-pane')).toBe(pane)
  expect(screen.getByTestId('startup-agent-pane').textContent).toBe('synthetic-session-0')
  expect(
    providers.mock.calls.map(([provider]) => provider.missionRoot('synthetic-0')),
  ).not.toContain(NAVIGATION_LOADING)
  expect(errors).toEqual([])
})
