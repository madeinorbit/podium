import { mobileWorkView } from '@podium/client-graph/worklist/mobile'
/** Demo uses the same pool host and provider-owned fixture replica as the
 * product. These literal counts and connectivity expectations are the final
 * green demo controls, with only their legacy read arm retired. */

import { here } from '@podium/client-graph/lookup'
import type { MobxPool } from '@podium/client-graph/pool'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The demo never opens persisted storage. Mock the native CommonJS package so
// importing the shared composition root does not make Node parse RN's Flow
// entrypoint before the provider can select DemoProvider.
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getAllKeys: async () => [],
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  },
}))
// DemoProvider deliberately bypasses server selection. Model that production
// branch at its optional-profile seam without loading Expo Router's externalized
// CJS graph, whose direct React Native require bypasses Vite's web alias.
vi.mock('./ServerProfileGate', () => ({ useOptionalServerProfile: () => null }))

import { useIssues, useSessions } from '../../test/roster-hooks'
import { DEMO_ISSUES, DEMO_MACHINES, DEMO_SESSIONS, demoEnabled } from './demoData'
import { markFirstRoute } from './first-route'
import { useConnected, useMissionOpening } from './hooks'
import { MobileClientProvider } from './MobileClientProvider'
import { useMobilePoolProjection } from './mobile-pool'

/** The runtime opens a socket on start; nothing here is about the transport,
 *  and the real one takes the worker down with an unhandled error event. */
class SilentSocket {
  readyState = 0
  send(): void {}
  close(): void {}
  addEventListener(): void {}
  removeEventListener(): void {}
}

beforeEach(() => {
  ;(globalThis as { WebSocket?: unknown }).WebSocket = SilentSocket
  window.history.replaceState({}, '', '/?demo=1')
})

afterEach(() => {
  cleanup()
  window.history.replaceState({}, '', '/')
})

function DemoProbe() {
  const rowCount = useMobilePoolProjection(readRowCount, 0)
  const { screen: mission, resolved } = useMissionOpening('demo-issue-auth')
  const sessions = useSessions()
  const issues = useIssues()
  const connected = useConnected()
  const machines = useMobilePoolProjection(readMachines, '')
  return (
    <div>
      <span data-testid="sessions">{String(sessions.length)}</span>
      <span data-testid="issues">{String(issues.length)}</span>
      <span data-testid="slice-rows">{String(rowCount)}</span>
      <span data-testid="machines">{machines}</span>
      <span data-testid="connected">{String(connected)}</span>
      <span data-testid="mission-ready">{String(resolved && mission?.ready === true)}</span>
    </div>
  )
}

function readRowCount(pool: MobxPool) {
  return mobileWorkView(pool)
    .mobileSections()
    .sectionKeys.map((key) => mobileWorkView(pool).mobileSections().section(key))
    .reduce((count, section) => count + section.data.length, 0)
}

function readMachines(pool: MobxPool) {
  return DEMO_MACHINES.map(({ id }) => {
    const machine = here(pool.model('machine', id))
    return machine?.onlineKnown
      ? String(machine.online)
      : `unknown, live ${pool.live?.onlineOf(id)}`
  }).join()
}

async function mountDemo() {
  const result = render(
    <MobileClientProvider>
      <DemoProbe />
    </MobileClientProvider>,
  )
  await act(async () => {
    // The test mounts demo content without the app's launch overlay.
    markFirstRoute()
    await Promise.resolve()
    await Promise.resolve()
  })
  await waitFor(
    () => expect(screen.getByTestId('sessions').textContent).toBe(String(DEMO_SESSIONS.length)),
    // Pool attach is async by design (the graph arrives through a dynamic
    // import) and the demo slice publishes once it has attached, so first
    // paint waits on both. A shared-host CI worker can take seconds.
    { timeout: 15_000 },
  )
  return result
}

describe('demo fixtures under the real store', () => {
  it('is only ever entered deliberately', () => {
    expect(demoEnabled()).toBe(true)
    window.history.replaceState({}, '', '/')
    expect(demoEnabled()).toBe(false)
  })

  it('paints the fixture sessions and issues through the shared store', async () => {
    await mountDemo()
    expect(screen.getByTestId('sessions').textContent).toBe(String(DEMO_SESSIONS.length))
    expect(screen.getByTestId('issues').textContent).toBe(String(DEMO_ISSUES.length))
  })

  it('paints the fixture rows through the pool', async () => {
    await mountDemo()
    expect(Number(screen.getByTestId('slice-rows').textContent)).toBeGreaterThan(0)
  })

  it('shows its machines as online or away, never as reconnecting', async () => {
    await mountDemo()
    await waitFor(() => expect(screen.getByTestId('machines').textContent).toBe('true,false'))
  })

  it('opens the seeded mission without waiting for a nonexistent collection loader', async () => {
    await mountDemo()
    await waitFor(() => expect(screen.getByTestId('mission-ready').textContent).toBe('true'))
  })

  it('reads as connected, because there is no server it is failing to reach', async () => {
    await mountDemo()
    expect(screen.getByTestId('connected').textContent).toBe('true')
  })
})
