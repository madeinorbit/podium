/**
 * Settings → Connections is reachable from the Settings navigation, and a
 * connection's home-issue link leaves Settings for that issue (POD-6317
 * acceptance 4). Mounted through the shipping `SettingsView`, so the tab table,
 * the lazy section import and the `openIssue` wiring are all the real ones.
 */
import { withKeyedInputs } from '@podium/client-core/test-support/keyed-inputs'
import type { RoutedUiState } from '@podium/client-core/ui-state'
import { MobxPool } from '@podium/client-graph'
import { attachPreferenceSource } from '@podium/client-graph/preference-source'
import { createPoolProjection } from '@podium/client-graph/runtime-pool'
import { normalizeSettings } from '@podium/runtime'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useMemo, useSyncExternalStore } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { attachSettingsSource } from '../../test-support/settings-source.test.fixture'

const seam = vi.hoisted(() => ({
  pool: undefined as MobxPool | undefined,
  // biome-ignore lint/suspicious/noExplicitAny: a test double of the store handle
  owner: undefined as any,
}))
vi.mock('@/app/store-worklist-pool', () => ({
  useWorklistPool: () => seam.pool,
  useWorklistPoolProjection: <T,>(read: (pool: MobxPool) => T) => {
    const projection = useMemo(() => createPoolProjection(seam.pool as MobxPool, read), [read])
    return useSyncExternalStore(projection.subscribe, projection.getSnapshot)
  },
}))
vi.mock('./stable-access', () => ({
  useSettingsClient: () => seam.owner,
  useSettingsTrpc: () => seam.owner.trpc,
}))
vi.mock('@/app/store', () => ({
  // biome-ignore lint/suspicious/noExplicitAny: a test double of the runtime selector
  useRuntimeSelector: (read: (state: any) => unknown) => read(seam.owner),
}))
vi.mock('@/lib/use-feature', () => ({ useFeature: () => false, invalidateFeatures() {} }))

import { SETTINGS_GROUPS, SettingsView } from './SettingsView'

afterEach(() => {
  cleanup()
  seam.pool?.dispose()
  vi.restoreAllMocks()
})

it('lists Connections under Your preferences, opens it, and links each connection to its home issue', async () => {
  expect(
    SETTINGS_GROUPS.find((g) => g.surface === 'your-preferences')?.tabs.map((t) => t.key),
  ).toContain('connections')

  const values = new Map<string, string>()
  const ui = {
    get: (key: string) => values.get(key) ?? null,
    set: (key: string, value: string | null) => {
      if (value === null) values.delete(key)
      else values.set(key, value)
    },
    subscribe: () => () => {},
  } as unknown as RoutedUiState
  const state = { machines: [], repos: [], settingsTab: 'connections', sessions: [] }
  const owner = withKeyedInputs({
    getSnapshot: () => state as object,
    ui,
    subscribe: () => () => {},
  })
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: Date.now() })
  seam.pool = pool
  attachSettingsSource(pool, owner)
  attachPreferenceSource(pool, ui)
  const settings = normalizeSettings({})
  const setOpenIssueId = vi.fn()
  const setView = vi.fn()
  const setSettingsTab = vi.fn()
  seam.owner = {
    trpc: {
      settings: {
        get: { query: async () => settings },
        viewer: { query: async () => ({ permitted: {} }) },
        secretPresence: { query: async () => [] },
      },
      accounts: { list: { query: async () => [] } },
      assistantConnections: {
        list: {
          query: async () => ({
            connections: [
              {
                id: 'acn_chatgpt',
                clientId: 'client-chatgpt',
                clientName: 'ChatGPT',
                homeIssueId: 'iss_home',
                repos: null,
                agentProfileId: null,
                createdAt: '2026-10-28T09:00:00.000Z',
                lastUsedAt: null,
              },
            ],
            repoPaths: ['/repo/podium'],
          }),
        },
      },
      agentProfiles: { list: { query: async () => [] } },
    },
    uiState: ui,
    setSettingsTab,
    setOpenIssueId,
    setView,
  }

  render(<SettingsView onClose={() => {}} />)

  // The nav entry, and that it switches to this tab.
  const nav = await screen.findByRole('button', { name: 'Connections' })
  fireEvent.click(nav)
  expect(setSettingsTab).toHaveBeenCalledWith('connections')

  // The section is mounted on its tab, and the link leaves Settings for the issue.
  const row = (await screen.findByText('ChatGPT')).closest(
    '[data-testid="assistant-connection"]',
  ) as HTMLElement
  fireEvent.click(within(row).getByTestId('connection-home-issue'))
  expect(setOpenIssueId).toHaveBeenCalledWith('iss_home')
  expect(setView).toHaveBeenCalledWith('issues')
})
