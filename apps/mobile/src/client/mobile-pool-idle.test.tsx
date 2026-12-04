import { asClientPrincipal } from '@podium/client-core/principal'
import { StoreProvider, useClientRuntime } from '@podium/client-core/react'
import { createMemoryRouterWindow } from '@podium/client-core/router'
import type { ClientRuntime } from '@podium/client-core/runtime-root'
import type { MobxPool } from '@podium/client-graph'
import { omitGone } from '@podium/client-graph/lookup'
import { asSessionId, asUserId } from '@podium/model'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { observer } from 'mobx-react-lite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createHeaderFixture } from '../../../web/test/header-fixture'
import { useSessionContextSessions } from '../../test/roster-hooks'
import { markFirstRoute } from './first-route'
import { attachMobilePool, useMobilePool } from './mobile-pool'
import { useSessionContextSession } from './use-session-context'

beforeEach(() => localStorage.clear())
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})
const sid = asSessionId('synthetic-session-0')

it.each([
  1, 4,
])('enables phone idle work at its real pool startup and keeps whole lists asleep at %sx', async (scale) => {
  const data = createHeaderFixture(12 * scale, 12 * scale)
  let runtime: ClientRuntime | undefined,
    pool: MobxPool | null = null
  const failures: (Error | string)[] = []
  const Surface = observer(function Surface() {
    runtime = useClientRuntime() as ClientRuntime
    pool = useMobilePool()
    const row = useSessionContextSession(sid),
      draft = runtime.drafts.get(sid)
    const sessions = useSessionContextSessions()
    return (
      <output data-testid="phone">
        {row?.name || row?.title}|{draft}|{sessions.length}
      </output>
    )
  })
  const view = render(
    <StoreProvider
      principal={asClientPrincipal(asUserId('operator'))}
      config={{ httpOrigin: 'http://offline.invalid', wsClientUrl: 'ws://offline.invalid' }}
      api={data.api}
      createReplicaFn={() => data.newReplica()}
      networkEnabled={false}
      routerWindow={createMemoryRouterWindow()}
      onFatalError={(error) => failures.push(error)}
      attachRuntime={(owner) => {
        data.bindHub(owner.services.connection.hub, undefined, owner.live)
        return attachMobilePool(owner, (error) => failures.push(error))
      }}
    >
      <Surface />
    </StoreProvider>,
  )
  // This idle-work fixture starts after the app's launch reveal.
  act(() => markFirstRoute())
  await waitFor(
    () => expect(omitGone(pool?.row('mobileSessionReader', 'reader'))).toBeTypeOf('object'),
    {
      timeout: 10000,
    },
  )
  await waitFor(() =>
    expect(view.getByTestId('phone').textContent).toBe(`Synthetic agent 0||${12 * scale + 2}`),
  )

  const wholeRows = vi.spyOn(runtime!.replica, 'rows')
  const check = async (name: string, action: () => void) => {
    await act(async () => {
      action()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(wholeRows.mock.calls, name).toEqual([])
    expect(runtime, name).not.toHaveProperty('getSnapshot')
    expect(runtime, name).not.toHaveProperty('legacyFoldStats')
  }
  await check('heartbeat', () =>
    data.patch('session', sid, { lastActiveAt: new Date().toISOString() }),
  )
  await check('agent phase', () =>
    data.patch('session', sid, {
      agentState: { phase: 'working', since: new Date().toISOString() },
    }),
  )
  await check('session rename', () => data.patch('session', sid, { name: 'Phone pool name' }))
  expect(view.getByTestId('phone').textContent).toBe(`Phone pool name||${12 * scale + 2}`)
  await check('issue rename', () =>
    data.patch('issueProjection', 'synthetic-0', { title: 'Phone issue title' }),
  )
  await check('issue stage', () =>
    data.patch('issueProjection', 'synthetic-0', { stage: 'review' }),
  )
  await check('draft write', () => runtime!.commands.sessions.setSessionDraft(sid, 'Phone draft'))
  await waitFor(() =>
    expect(view.getByTestId('phone').textContent).toBe(
      `Phone pool name|Phone draft|${12 * scale + 2}`,
    ),
  )
  await check('parked session', () => data.patch('session', sid, { status: 'hibernated' }))
  await check('worktree selection', () =>
    runtime!.ui.setSelectedWorktree('/synthetic/project/guests'),
  )
  expect(runtime!.ui.selectedWorktree).toBe('/synthetic/project/guests')
  await check('worktree fallback', () => runtime!.ui.setSelectedWorktree('/synthetic/missing'))
  expect(runtime!.ui.selectedWorktree).toBe('/synthetic/project')
  await check('session switch', () => runtime!.ui.navigateToSession('synthetic-session-2'))
  await check('session cwd move', () =>
    data.patch('session', 'synthetic-session-2', { cwd: '/synthetic/project/guests' }),
  )
  await check('session rehome', () =>
    data.patch('session', 'synthetic-session-2', { issueId: 'synthetic-1' }),
  )
  const record = {
    ...data.records.get(`session:${sid}`)!,
    entityId: 'synthetic-added',
    value: {
      ...(data.records.get(`session:${sid}`)!.value as object),
      sessionId: 'synthetic-added',
      issueId: undefined,
    },
  }
  await check('session arrival', () => {
    data.records.set('session:synthetic-added', record)
    data.replica.onKernelEvent({ type: 'upserted', record, readmitted: false })
  })
  expect(view.getByTestId('phone').textContent).toBe(
    `Phone pool name|Phone draft|${12 * scale + 3}`,
  )
  await check('session removal', () => {
    data.records.delete('session:synthetic-added')
    data.replica.onKernelEvent({ type: 'removed', entity: 'session', entityId: 'synthetic-added' })
  })
  expect(view.getByTestId('phone').textContent).toBe(
    `Phone pool name|Phone draft|${12 * scale + 2}`,
  )
  expect(failures).toEqual([])
})
