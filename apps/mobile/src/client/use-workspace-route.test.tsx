import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

const route = vi.hoisted(() => ({
  pathname: '/work',
  workspaceId: undefined as string | undefined,
  selected: 'ws_team' as string | undefined,
  setParams: vi.fn(),
}))
vi.mock('expo-router', () => ({
  router: { setParams: route.setParams },
  usePathname: () => route.pathname,
  useGlobalSearchParams: () => ({ workspaceId: route.workspaceId }),
}))
vi.mock('./server-profile-context', () => ({
  useServerProfile: () => ({ config: { workspaceId: route.selected } }),
}))

import { useWorkspaceRoute } from './use-workspace-route'

afterEach(() => {
  cleanup()
  route.setParams.mockClear()
  route.workspaceId = undefined
  route.selected = 'ws_team'
  route.pathname = '/work'
})

it('retains the selected workspace after the home redirect and later phone navigation', () => {
  const view = renderHook(useWorkspaceRoute)
  expect(route.setParams).toHaveBeenLastCalledWith({ workspaceId: 'ws_team' })
  route.workspaceId = 'ws_team'
  view.rerender()
  expect(route.setParams).toHaveBeenCalledTimes(1)
  route.pathname = '/session/s1'
  route.workspaceId = undefined
  view.rerender()
  expect(route.setParams).toHaveBeenCalledTimes(2)
  expect(route.setParams).toHaveBeenLastCalledWith({ workspaceId: 'ws_team' })
})

it('leaves self-hosted route parameters alone', () => {
  route.selected = undefined
  renderHook(useWorkspaceRoute)
  expect(route.setParams).not.toHaveBeenCalled()
})
