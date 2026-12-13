import { httpsRequiredRefusal } from '@podium/protocol'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { Platform } from 'react-native'
import { afterEach, expect, it, vi } from 'vitest'

const local = vi.hoisted(() => ({
  workspaceId: undefined as string | undefined,
  identity: undefined as
    | { syncBoundaryId: string; memberId: string; workspaceId: string }
    | undefined,
  erase: vi.fn(async (_key: string) => {}),
  removeWebPrincipal: vi.fn(async (_key: string) => {}),
  updateCredential: vi.fn(async (_token: string | null) => {}),
  removeProfile: vi.fn(async () => {}),
}))
vi.mock('./account-data', () => ({ mobileAccountEraser: { erase: local.erase } }))
vi.mock('./browser-accounts', () => ({
  mobileBrowserAccounts: () => ({
    profiles: {
      loadServerProfiles: async () => ({ profiles: local.identity ? [local.identity] : [] }),
    },
    removePrincipal: local.removeWebPrincipal,
  }),
}))
vi.mock('./server-profile-context', () => ({
  useServerProfile: () => ({
    activation: 'verified',
    config: { httpOrigin: 'https://a.example', workspaceId: local.workspaceId },
    bearer: null,
    profile: { id: 'single-server', name: 'A', mode: 'protected', ...local.identity },
    removeProfile: local.removeProfile,
    updateCredential: local.updateCredential,
  }),
}))
vi.mock('./demoData', () => ({ demoEnabled: () => false }))
vi.mock('./launch-ready', () => ({
  LaunchReadyView: ({ children }: { children: ReactNode }) => children,
}))
vi.mock('../screens/LoginScreen', () => ({
  LoginScreen: ({ notice }: { notice?: string }) => (
    <div>{notice ? `SIGN IN · ${notice}` : 'SIGN IN'}</div>
  ),
}))
vi.mock('../components/PressableScale', () => ({
  PressableScale: ({ children, onPress }: { children: ReactNode; onPress: () => void }) => (
    <button type="button" onClick={onPress}>
      {children}
    </button>
  ),
}))

import { passwordCapabilities } from '../test-support/auth-capabilities'
import { AuthGate } from './AuthGate'
import { clearSignedOutNotice, noteSignedOut } from './signed-out-notice'
import { mobileWorkspace } from './workspace-access'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  clearSignedOutNotice()
  local.identity = undefined
  local.workspaceId = undefined
  vi.clearAllMocks()
})

it('4410 erases the phone member learned after the gate mounted', async () => {
  const prior = Platform.OS
  ;(Platform as { OS: string }).OS = 'ios'
  local.workspaceId = 'ws-a'
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        needsAuth: true,
        authed: true,
        userId: 'member',
        memberId: 'member',
        syncBoundaryId: 'ws-a',
      }),
    ),
  )
  try {
    const view = render(
      <AuthGate>
        <div>WORKSPACE</div>
      </AuthGate>,
    )
    await screen.findByText('WORKSPACE')
    local.identity = { syncBoundaryId: 'ws-a', memberId: 'member', workspaceId: 'ws-a' }
    view.rerender(
      <AuthGate>
        <div>WORKSPACE</div>
      </AuthGate>,
    )
    act(() => mobileWorkspace.closed('deleted'))
    await waitFor(() =>
      expect(local.erase).toHaveBeenCalledExactlyOnceWith(JSON.stringify(['ws-a', 'member'])),
    )
    expect(local.updateCredential).toHaveBeenCalledWith(null)
    expect(local.removeProfile).not.toHaveBeenCalled()
  } finally {
    ;(Platform as { OS: string }).OS = prior
  }
})

it.each([
  'ios',
  'web',
] as const)('the %s gate erases a held workspace on 410 and keeps the saved server', async (os) => {
  const prior = Platform.OS
  ;(Platform as { OS: string }).OS = os
  local.identity = { syncBoundaryId: 'ws-a', memberId: 'member', workspaceId: 'ws-a' }
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ error: 'workspace_deleted' }, { status: 410 })),
  )
  try {
    render(
      <AuthGate>
        <div>WORKSPACE</div>
      </AuthGate>,
    )
    await screen.findByText('This workspace was deleted.')
    await waitFor(() =>
      expect(os === 'web' ? local.removeWebPrincipal : local.erase).toHaveBeenCalledExactlyOnceWith(
        JSON.stringify(['ws-a', 'member']),
      ),
    )
    expect(local.removeProfile).not.toHaveBeenCalled()
    if (os === 'web') expect(local.updateCredential).not.toHaveBeenCalled()
    else expect(local.updateCredential).toHaveBeenCalledWith(null)
    expect(screen.queryByText('WORKSPACE')).toBeNull()
  } finally {
    ;(Platform as { OS: string }).OS = prior
  }
})

it.each([
  true,
  false,
])('the phone gate confirms 404 against the hosted list (still listed: %s)', async (listed) => {
  const prior = Platform.OS
  ;(Platform as { OS: string }).OS = 'ios'
  local.identity = { syncBoundaryId: 'ws-a', memberId: 'member', workspaceId: 'ws-a' }
  const request = vi.fn(async (url: string) =>
    url.endsWith('/platform/workspaces')
      ? Response.json(listed ? [{ id: 'ws-a' }] : [{ id: 'ws-b' }])
      : url.endsWith('/platform/sign-in-options')
        ? Response.json({ capabilities: passwordCapabilities, prompt: 'password' })
        : Response.json({ error: 'workspace_not_found' }, { status: 404 }),
  )
  vi.stubGlobal('fetch', request)
  try {
    render(
      <AuthGate>
        <div>WORKSPACE</div>
      </AuthGate>,
    )
    if (listed) {
      await screen.findByText('This account is not a member of this workspace.')
      expect(local.erase).not.toHaveBeenCalled()
      expect(local.updateCredential).not.toHaveBeenCalled()
    } else {
      await screen.findByText('This account is not a member of this workspace.')
      expect(local.erase).toHaveBeenCalledExactlyOnceWith(JSON.stringify(['ws-a', 'member']))
      expect(local.updateCredential).toHaveBeenCalledWith(null)
    }
    expect(local.removeProfile).not.toHaveBeenCalled()
  } finally {
    ;(Platform as { OS: string }).OS = prior
  }
})

it('shows the server HTTPS guidance and next step on a phone instead of sign-in', async () => {
  const guidance = httpsRequiredRefusal('https://podium.example')
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(guidance, { status: 400 })),
  )
  render(
    <AuthGate>
      <div>WORKSPACE</div>
    </AuthGate>,
  )
  await screen.findByText('Connect with HTTPS')
  expect(screen.getByText(guidance.message)).toBeTruthy()
  expect(screen.getByText('https://podium.example')).toBeTruthy()
  expect(screen.getByText('HTTPS setup instructions')).toBeTruthy()
  expect(screen.queryByText('SIGN IN')).toBeNull()
  expect(screen.queryByText('WORKSPACE')).toBeNull()
})

it('fails closed on a mobile HTTP auth refusal instead of opening a stale workspace', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 403 })),
  )
  render(
    <AuthGate>
      <div>WORKSPACE</div>
    </AuthGate>,
  )
  await screen.findByText('The server refused your account request.')
  expect(screen.queryByText('WORKSPACE')).toBeNull()
  expect(screen.queryByText('SIGN IN')).toBeNull()
})

it('keeps a blocked server out of the mobile password screen', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        needsAuth: true,
        authed: false,
        userId: null,
        readiness: { dataPlane: 'blocked' },
      }),
    ),
  )
  render(
    <AuthGate>
      <div>WORKSPACE</div>
    </AuthGate>,
  )
  await screen.findByText('The server is still starting.')
  expect(screen.queryByText('SIGN IN')).toBeNull()
  expect(screen.queryByText('WORKSPACE')).toBeNull()
})

it('admits a verified mobile account with the same identity used by the web gate', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        needsAuth: true,
        authed: true,
        userId: 'alice',
        memberId: 'alice',
        syncBoundaryId: 'installation-a',
      }),
    ),
  )
  render(
    <AuthGate>
      <div>WORKSPACE</div>
    </AuthGate>,
  )
  await screen.findByText('WORKSPACE')
})

it('keeps a signed-out protected account at sign-in before navigation can mount', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        needsAuth: true,
        authed: false,
        userId: null,
        capabilities: passwordCapabilities,
        prompt: 'password',
      }),
    ),
  )
  render(
    <AuthGate>
      <div>WORKSPACE</div>
    </AuthGate>,
  )
  await screen.findByText('SIGN IN')
  expect(screen.queryByText('WORKSPACE')).toBeNull()
})

it('says on the sign-in screen why the server ended this phone’s sign-in (POD-6910)', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        needsAuth: true,
        authed: false,
        userId: null,
        capabilities: passwordCapabilities,
        prompt: 'password',
      }),
    ),
  )
  // Another profile's ended sign-in is not this one's.
  noteSignedOut('another-profile', 'signed-out')
  const { unmount } = render(
    <AuthGate>
      <div>WORKSPACE</div>
    </AuthGate>,
  )
  expect(await screen.findByText('SIGN IN')).toBeTruthy()
  unmount()
  noteSignedOut('single-server', 'access-ended')
  render(
    <AuthGate>
      <div>WORKSPACE</div>
    </AuthGate>,
  )
  expect(
    await screen.findByText('SIGN IN · You no longer have access to this server.'),
  ).toBeTruthy()
  expect(screen.queryByText('WORKSPACE')).toBeNull()
})
