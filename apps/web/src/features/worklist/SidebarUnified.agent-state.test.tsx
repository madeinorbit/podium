// @vitest-environment happy-dom

/**
 * THE SIDEBAR FOLLOWS THE ACTIVITY FEED (POD-9450): a running agent's state reaches its rows
 * without a write to its record, and one agent's change draws the rows that show it (its task's, or
 * the parent its task is folded into), no other. The runtime, the pool and the rows are the shipping ones; only the server is absent,
 * so the test hands the LiveStore the frames the server would send.
 */

import { feedAgent } from '@podium/client-core/demo'
import { knownReading } from '@podium/client-core/live'
import { asClientPrincipal } from '@podium/client-core/principal'
import { StoreProvider, useClientRuntime } from '@podium/client-core/react'
import type { ClientRuntime } from '@podium/client-core/runtime-root'
import type { AgentState } from '@podium/model'
import { asUserId } from '@podium/model/browser'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { attachWorklistPool, useWorklistPool } from '@/app/store-worklist-pool'
import { ConfirmProvider } from '@/lib/hooks/use-confirm'
import { createSidebarFixture } from '../../../test/sidebar-fixture'
import { SidebarUnified } from './SidebarUnified'

const commits = vi.hoisted(() => new Map<string, number>())
vi.mock('./WorkRowShell', async (importOriginal) => {
  const original = await importOriginal<typeof import('./WorkRowShell')>()
  const { useLayoutEffect } = await import('react')
  return {
    ...original,
    WorkRowShell: (props: Parameters<typeof original.WorkRowShell>[0]) => {
      const id = props.domMark
      useLayoutEffect(() => {
        if (id) commits.set(id, (commits.get(id) ?? 0) + 1)
      })
      return <original.WorkRowShell {...props} />
    },
  }
})
vi.mock('@/features/mobile-handoff/MobilePromoCard', () => ({ MobilePromoCard: () => null }))

const NOW = Date.parse('2026-12-29T12:00:00Z')
const iso = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString()
const USER = asUserId('agent-state')
let runtime: ClientRuntime
let pool: ReturnType<typeof useWorklistPool> = null

function Capture() {
  runtime = useClientRuntime() as ClientRuntime
  pool = useWorklistPool()
  return null
}

const idle: AgentState = { state: 'idle', since: iso(60), outcome: 'done' }
const working: AgentState = { state: 'working', since: iso(5), turnStartedAt: iso(5) }
const entry = (index: number, agent: AgentState, activityAt = iso(60)) => ({
  id: `synthetic-session-${index}`,
  activityAt,
  busy: false,
  live: true,
  agent: feedAgent(agent),
})
const update = (...changed: ReturnType<typeof entry>[]) =>
  act(async () => runtime.live.applyActivityFeed([{ kind: 'update', changed, removed: [] }]))

async function mount(count: number) {
  localStorage.clear()
  window.history.replaceState(null, '', '/')
  pool = null
  const fixture = createSidebarFixture(count, NOW, true, USER)
  // 0 > 2 > 3, folded into the row of 0; and 1, 4, 5 … beside it.
  fixture.patch('issueProjection', 'synthetic-2', { parentId: 'synthetic-0' })
  fixture.patch('issueProjection', 'synthetic-3', { parentId: 'synthetic-2' })
  for (let index = 0; index < count; index++)
    fixture.patch('session', `synthetic-session-${index}`, { machineId: 'machine' })
  render(
    <StoreProvider
      principal={asClientPrincipal(USER)}
      config={{ httpOrigin: 'http://offline.invalid', wsClientUrl: 'ws://offline.invalid' }}
      api={fixture.api}
      createReplicaFn={() => fixture.replica}
      networkEnabled={false}
      onFatalError={(message) => {
        throw new Error(message)
      }}
      attachRuntime={(owner) =>
        attachWorklistPool(owner, (error) => {
          throw error
        })
      }
    >
      <ConfirmProvider>
        <Capture />
        <SidebarUnified />
      </ConfirmProvider>
    </StoreProvider>,
  )
  await waitFor(() => expect(pool).not.toBeNull())
  await waitFor(() => expect(screen.getByText('Synthetic task 0')).toBeTruthy())
  await act(async () => {
    runtime.live.applyTopic(
      'machine.condition',
      'machine',
      knownReading({ online: true, since: null }, NOW),
    )
    runtime.live.applyActivityFeed([
      { kind: 'snapshot', entries: Array.from({ length: count }, (_, n) => entry(n, idle)) },
    ])
  })
  commits.clear()
  return fixture
}

const phaseOf = (id: string) =>
  document
    .querySelector(`[data-issue-row="${id}"]`)
    ?.closest('[data-testid="unified-issue-row"]')
    ?.querySelector('[data-phase]')
    ?.getAttribute('data-phase')

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

it('draws only the row of the agent whose state changed, or the parent that holds it', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  await mount(12)
  expect(phaseOf('synthetic-0')).not.toBe('working')

  await update(entry(3, working))
  expect(phaseOf('synthetic-0')).toBe('working')
  expect([...commits.keys()]).toEqual(['synthetic-0'])

  commits.clear()
  await update(entry(1, { ...working, state: 'blocked', need: { kind: 'permission' } }))
  expect(phaseOf('synthetic-1')).toBe('waiting')
  expect([...commits.keys()]).toEqual(['synthetic-1'])
})

it('draws nothing for a tick of activity that changes no state and no order', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  await mount(12)
  await update(entry(3, working, iso(29.5)))
  commits.clear()
  // Seconds later, still in the same minute, the agent writes on.
  for (let second = 1; second <= 5; second++)
    await update(entry(3, working, iso(29.5 - second / 60)))
  expect(Object.fromEntries(commits)).toEqual({})
})
