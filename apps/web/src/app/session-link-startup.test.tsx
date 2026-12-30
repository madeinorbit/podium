import { asClientPrincipal } from '@podium/client-core/principal'
import { StoreProvider, useClientRuntime, useUiValue } from '@podium/client-core/react'
import type { ClientRuntime } from '@podium/client-core/runtime-root'
import { emptyWorkspace, openTab } from '@podium/client-core/values'
import type { MobxPool } from '@podium/client-graph'
import type { StartupPool } from '@podium/client-graph/host'
import { asSessionId, asUserId } from '@podium/model/browser'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { StartupWorkspaceGate } from '@/app/StartupWorkspaceGate'
import {
  attachWorklistPool,
  useStartupWorklistPool,
  useWorklistPool,
} from '@/app/store-worklist-pool'
import { openEmptyDevice } from '@/test-support/empty-device'
import * as startupScheduler from '../../../../packages/client-graph/src/host/startup-scheduler'
import {
  ISSUE,
  issueValue,
} from '../../../../packages/client-graph/src/test-support/device.test.fixture'
import { session as sessionValue } from '../../../../packages/sync/src/conformance/collection-server'
import { createSidebarFixture } from '../../test/sidebar-fixture'
import { usePaneSession } from '../features/terminal/use-session-pane-inputs'
import { PoolSidebarUnified } from '../features/worklist/pool-sidebar'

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
  history.replaceState(null, '', '/')
  full = null
  startup = null
  start = undefined
  errors.length = 0
})

it('keeps a linked pane through warm startup against a stored workspace focus', async () => {
  const old = 'old-session'
  const linked = '00000000-0000-4000-8000-000000000001'
  const extra = 'stored-extra'
  const oldIssue = 'iss-old'
  localStorage.clear()
  history.replaceState(null, '', `/workspace?pane=${linked}`)
  vi.spyOn(startupScheduler, 'afterStartupPaint').mockImplementation((task) => {
    start = task
    return () => {}
  })
  const fixture = createSidebarFixture(97, Date.parse('2026-10-05T12:00:00Z'), true, 'warm-viewer')
  device = await openEmptyDevice({
    world(server) {
      for (let at = 0; at < 97; at++) {
        const id = at === 0 ? oldIssue : `synthetic-${at}`
        server.put(
          ISSUE,
          id,
          issueValue(id, {
            title: `Synthetic task ${at}`,
            seq: 1000 + at,
            updatedAt: '2026-10-05T12:00:00Z',
            ...(at === 0 ? { worktreePath: '/synthetic-old' } : {}),
          }),
        )
        const sid = at === 0 ? old : at === 1 ? linked : `synthetic-session-${at}`
        server.put(
          'session',
          sid,
          sessionValue(sid, {
            ...(at === 1 ? {} : { issueId: id }),
            status: 'live',
            cwd: at === 0 ? '/synthetic-old' : '/synthetic-new',
            finalActivityAt: '2026-10-05T12:00:00Z',
          }) as Record<string, unknown>,
        )
      }
    },
  })
  const deviceStorage = device.facade.deviceStorage()
  let layout = openTab(emptyWorkspace(`mission:${oldIssue}`), old, { permanent: true })
  layout = openTab(layout, extra, { permanent: true })
  deviceStorage.storage.setItem(
    `${deviceStorage.keyPrefix}.ui.v1`,
    JSON.stringify({
      version: 1,
      selectedIssueId: oldIssue,
      selectedWorktree: '/synthetic-old',
      dockShells: { '/synthetic-old': old },
      workspaces: { [`mission:${oldIssue}`]: layout },
      devicePrefs: {
        'podium.worklist.viewport.v1': JSON.stringify({
          version: 1,
          sections: [{ key: 'synthetic-repo', ids: [oldIssue] }],
        }),
      },
    }),
  )
  device.rows.dispose()
  device.pool.dispose()
  render(
    <StoreProvider
      principal={asClientPrincipal(asUserId('warm-viewer'))}
      config={{ httpOrigin: 'http://offline.invalid', wsClientUrl: 'ws://offline.invalid' }}
      api={fixture.api}
      createReplicaFn={() => device!.facade}
      networkEnabled={false}
      onFatalError={(error) => {
        throw new Error(error)
      }}
      attachRuntime={(owner) => attachWorklistPool(owner, (error) => errors.push(error))}
    >
      <Probe />
      <StartupWorkspaceGate>
        <PaneProbe />
      </StartupWorkspaceGate>
      <PoolSidebarUnified />
    </StoreProvider>,
  )
  await waitFor(() => expect(startup).not.toBeNull())
  // Let the stored section prioritize and mount.
  await waitFor(() => expect(screen.getByTestId('startup-agent-pane')).toBeTruthy())
  expect(runtime.ui.paneA).toBe(linked)
  expect(window.location.search).toContain(`pane=${linked}`)
  await act(async () => {
    await start!()
  })
  await waitFor(() => expect(full).not.toBeNull())
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  expect(runtime.ui.paneA).toBe(linked)
  expect(runtime.ui.selectedIssueId).toBeNull()
  expect(runtime.ui.selectedWorktree).toBe('/synthetic-new')
  expect(window.location.search).toContain(`pane=${linked}`)
  expect(window.location.search).toContain('wt=%2Fsynthetic-new')
  expect(runtime.ui.workspaces['mission:iss-old']?.panes.p1?.tabs).toContain(extra)
  expect(runtime.ui.dockShells['/synthetic-old']).toBe(old)
  expect(errors).toEqual([])
})
