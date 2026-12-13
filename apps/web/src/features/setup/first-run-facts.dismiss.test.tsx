import { poolFixtureStore } from '@/test-support/pool-issue-fixture'
import '@/test-support/mock-pool-fixture'
import '@/test-support/mock-pool-store-handle'
// @vitest-environment happy-dom
import { ONBOARDING_CHECKLIST_DISMISSED_KEY, uiStateRoute } from '@podium/client-core/ui-state'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

/**
 * The checklist is put away per PERSON (POD-8556): a per-user layout row that
 * follows them to every device, not a flag in this browser.
 */
const fixture = vi.hoisted(() => {
  const rows = new Map<string, string>()
  const listeners = new Set<(keys: ReadonlySet<string>) => void>()
  return {
    rows,
    uiState: {
      get: (key: string) => rows.get(key) ?? null,
      set: (key: string, value: string | null) => {
        if (value === null) rows.delete(key)
        else rows.set(key, value)
        for (const listener of listeners) listener(new Set([key]))
      },
      subscribe: (listener: (keys: ReadonlySet<string>) => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    reset: () => {
      rows.clear()
      listeners.clear()
    },
  }
})

vi.mock('@/app/store', () => ({
  readFixture: (selector: (store: unknown) => unknown) =>
    selector(
      poolFixtureStore({
        uiState: fixture.uiState,
        trpc: {},
        httpOrigin: 'https://local.example',
        issues: [],
        selectedIssueId: null,
        selectedWorktree: null,
        workspaces: {},
        paneA: null,
        paneB: null,
        split: false,
        focusedPane: 'A',
      }),
    ),
}))

vi.mock('@/app/store-worklist-pool', async () => ({
  ...(await import('@/test-support/pool-fixture')).fixturePoolHooks,
}))

import { useChecklistDismissed } from './first-run-facts'

beforeEach(() => fixture.reset())
afterEach(cleanup)

it('routes the dismissal to the per-user layout, not this device', () => {
  expect(uiStateRoute(ONBOARDING_CHECKLIST_DISMISSED_KEY).home).toBe('per-user-replicated')
})

it('stays put away on the next mount, and un-dismissing leaves no row', () => {
  const first = renderHook(() => useChecklistDismissed())
  expect(first.result.current[0]).toBe(false)
  act(() => first.result.current[1](true))
  expect(first.result.current[0]).toBe(true)
  expect(fixture.rows.get('podium.onboarding.checklistDismissed')).toBe('true')
  first.unmount()

  const again = renderHook(() => useChecklistDismissed())
  expect(again.result.current[0]).toBe(true)
  act(() => again.result.current[1](false))
  expect(fixture.rows.has('podium.onboarding.checklistDismissed')).toBe(false)
})
