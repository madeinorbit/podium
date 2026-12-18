import { withKeyedInputs } from '@podium/client-core/test-support/keyed-inputs'
// @vitest-environment happy-dom

import { LOADING } from '@podium/client-graph'
import { fullDevice } from '@podium/client-graph/full-device-fixture'
import { screenOptions } from '@podium/client-graph/host'
import { MissionScreen } from '@podium/client-graph/mission-screen'
import { createRuntimeWorklistPool } from '@podium/client-graph/runtime-pool'
// @vitest-environment happy-dom
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { autorun, observable, runInAction } from 'mobx'
import { afterEach, expect, it, vi } from 'vitest'
import { startScenarioEngine } from '../../../../tests/worklist/shared/src/scenarios'
import { FlightDeckWaterfall } from './FlightDeckWaterfall'
import { poolBackedScreens } from './pool-screens'
import { NOW, waterfallFixture } from './waterfall-view.test.fixture'

const state = vi.hoisted(() => ({ pool: null as unknown, now: 0 }))
const owner = withKeyedInputs({
  getSnapshot: () => ({
    get coarseNow() {
      return state.now
    },
    uiState: { get: () => null, set: () => {} },
    trpc: { sessions: { activityHistory: { query: async () => ({ sessions: {} }) } } },
  }),
  subscribe: () => () => {},
})
vi.mock('@podium/client-core/react', async (original) => {
  const { fixtureRuntimeHooks } = await import('@podium/client-core/test-support/command-hooks')
  return {
    ...(await original<typeof import('@podium/client-core/react')>()),
    ...fixtureRuntimeHooks(() => owner),
    ...(await import('@podium/client-core/test-support/react')).fixtureUiHooks(() => owner),
  }
})
vi.mock('./store', () => ({
  readFixture: (read: (store: typeof owner.access) => unknown) => read(owner.access),
}))
vi.mock('./store-worklist-pool', () => ({
  useWorklistPool: () => state.pool,
  useWorklistPoolProjection: (read: (pool: unknown) => unknown, empty: unknown) =>
    state.pool ? read(state.pool) : empty,
}))
afterEach(() => {
  cleanup()
  state.pool = null
  vi.restoreAllMocks()
})

it('opens a full fixture mission in Waterfall without throwing the loading sentinel', async () => {
  const ctx = await startScenarioEngine(1, { seed: 4443 })
  const handle = createRuntimeWorklistPool(ctx.engine, screenOptions(poolBackedScreens, ctx.engine))
  // This scenario seeds every row and has no CollectionLoader.
  fullDevice(handle.pool)
  const screen = new MissionScreen(handle.pool, ctx.targets.visibleRootId)
  state.pool = handle.pool
  state.now = ctx.corpus.fixedNow
  const stop = autorun(() => void screen.ready)
  try {
    // Match the mission opening seam: header ready, no Waterfall reads warmed.
    // A large mission derives its rows over a few tasks before it settles
    // (POD-7168), so each turn lets a task run.
    for (let turn = 0; turn < 40 && !screen.ready; turn++) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      handle.pool.hydrate()
    }
    expect(screen.ready).toBe(true)
    const ui = render(waterfall(screen))
    await waitFor(() => {
      handle.pool.hydrate()
      expect(ui.container.querySelector('.waterfall-issue-open')).not.toBeNull()
    })
    expect(ui.container.textContent).not.toContain(String(LOADING))
  } finally {
    cleanup()
    stop()
    screen.close()
    handle.dispose()
    ctx.dispose()
  }
}, 60_000)

function waterfall(screen: MissionScreen, isFolded = () => false) {
  const scrollRef = { current: null as HTMLElement | null }
  return (
    <div
      ref={(node) => {
        scrollRef.current = node
        if (node) Object.defineProperty(node, 'clientHeight', { value: 192, configurable: true })
      }}
    >
      <FlightDeckWaterfall
        screen={screen}
        scrollRef={scrollRef}
        display="compact"
        focusedIssueId={null}
        activeSessionId={null}
        renameTarget={null}
        isFolded={isFolded}
        onToggle={() => {}}
        onSelectIssue={() => {}}
        onSelectSession={() => {}}
        onIssueMenu={() => {}}
        onStatusPick={() => {}}
        onRenameIssue={() => {}}
        onRenameDone={() => {}}
      />
    </div>
  )
}

it.each([
  'spine',
  'row',
] as const)('shows loading and recovers when the %s reader settles', async (seam) => {
  const f = await waterfallFixture(3)
  state.pool = f.pool
  state.now = NOW
  const gate = observable({ loading: true })
  const rootRow = f.screen.rootRow
  const read =
    seam === 'spine'
      ? vi.spyOn(f.screen, 'rootRow', 'get').mockImplementation(() => {
          if (gate.loading) throw LOADING
          return rootRow
        })
      : null
  const pending = () => {
    if (gate.loading) throw LOADING
    return false
  }
  try {
    const ui = render(waterfall(f.screen, seam === 'row' ? pending : undefined))
    await waitFor(() =>
      expect(ui.getAllByRole('status')[0]?.textContent).toContain('Loading timeline'),
    )
    expect(ui.container.querySelector('.waterfall-issue-open')).toBeNull()
    await act(async () =>
      runInAction(() => {
        gate.loading = false
      }),
    )
    await waitFor(() => expect(ui.container.querySelector('.waterfall-issue-open')).not.toBeNull())
    expect(ui.queryByRole('status')).toBeNull()
  } finally {
    cleanup()
    read?.mockRestore()
    f.close()
  }
})
