import { HOSTED_SIGN_IN_KEY, rememberSignedInReplica } from '@podium/client-core/accounts'
import {
  preparePrincipalNamespace,
  REPLICA_KEY_PREFIX,
  replicaNamespaceKey,
} from '@podium/client-core/replica'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cloudServer } from '../test-support/auth-capabilities'

// AsyncStorage's CommonJS entry loads Flow-typed React Native under vitest. On the phone web it IS
// localStorage: read the markers the producer wrote there.
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getAllKeys: async () => Object.keys(window.localStorage),
    multiGet: async (keys: readonly string[]) =>
      keys.map((key) => [key, window.localStorage.getItem(key)] as const),
  },
}))

vi.mock('./launch-ready', () => ({
  LaunchReadyView: ({ children }: { children: ReactNode }) => children,
}))
vi.mock('../components/AsciiWordmark', () => ({ AsciiWordmark: () => null }))
vi.mock('../components/PressableScale', () => ({
  PressableScale: ({
    children,
    onPress,
    disabled,
  }: {
    children: ReactNode
    onPress(): void
    disabled?: boolean
  }) => (
    <button type="button" onClick={onPress} disabled={disabled}>
      {children}
    </button>
  ),
}))

import {
  mobileWorkspaceUrl,
  rememberedWorkspaceId,
  rememberWorkspaceName,
} from './hosted-workspace-address'
import { ReadinessGate } from './ReadinessGate'
import { activeServerHttpOrigin, setActiveServerRuntime, setServerLogScope } from './trpc'

const api = 'https://api.example'
const app = 'https://app.example'
const ready = {
  state: 'ready',
  reason: null,
  dataPlane: 'available',
  server: { capabilities: cloudServer },
}
const workspace = { id: 'ws_team', slug: 'team', status: 'active' }
let directory: () => Response
let request: ReturnType<typeof vi.fn>

beforeEach(() => {
  setActiveServerRuntime(undefined, null)
  vi.stubGlobal('__PODIUM_SERVER__', api)
  vi.stubGlobal('__PODIUM_SAME_SITE__', true)
  window.history.replaceState({}, '', `${window.location.origin}/mobile/`)
  vi.spyOn(window.location, 'href', 'get').mockImplementation(
    () => app + window.location.pathname + window.location.search + window.location.hash,
  )
  directory = () => Response.json({ error: 'unauthorized' }, { status: 401 })
  request = vi.fn(async (input: string) => {
    if (input === `${api}/readiness`) return Response.json(ready)
    if (input === `${api}/platform/sign-in-options`)
      return Response.json({ capabilities: { accountUrl: `${app}/account` } })
    if (input === `${api}/platform/workspaces`) return directory()
    throw new Error(`Unexpected request: ${input}`)
  })
  vi.stubGlobal('fetch', request)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  setServerLogScope('', false)
  setActiveServerRuntime(undefined, null)
  window.localStorage.clear()
  window.history.replaceState({}, '', '/')
})

function open() {
  return render(
    <ReadinessGate>
      <div>WORKSPACE DATA</div>
    </ReadinessGate>,
  )
}

it('offers account sign-in before any workspace auth probe or phone navigation', async () => {
  const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {})
  rememberSignedInReplica('["ws_team","mem_alice"]')
  open()
  fireEvent.click(await screen.findByRole('button', { name: 'Continue with Podium Cloud' }))
  // Nobody is signed in: no workspace of the last person opens offline.
  expect(window.localStorage.getItem(HOSTED_SIGN_IN_KEY)).toBeNull()
  expect(assign).toHaveBeenCalledWith(`${app}/account/sign-in?returnTo=%2Fmobile%2F`)
  expect(screen.queryByText('WORKSPACE DATA')).toBeNull()
  expect(screen.queryByText(/HTTPS|server override|setup/i)).toBeNull()
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    `${api}/readiness`,
    `${api}/platform/sign-in-options`,
    `${api}/platform/workspaces`,
  ])
  expect(activeServerHttpOrigin()).toBeUndefined()
  const options = request.mock.calls[1]?.[1] as RequestInit
  const account = request.mock.calls[2]?.[1] as RequestInit
  expect(options.credentials).toBe('omit')
  expect(account.credentials).toBe('include')
  expect(account.cache).toBe('no-store')
  expect(account.headers).toBeUndefined()
})

it('lists the account workspaces after cookie return and opens the phone with an immutable ID', async () => {
  const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {})
  window.history.replaceState(
    {},
    '',
    `${window.location.origin}/mobile/session/s1?tab=files#recent`,
  )
  directory = () =>
    Response.json([
      workspace,
      { id: 'ws_pending', slug: 'next', status: 'pending' },
      { id: 'ws_deleted', slug: 'old', status: 'deleted' },
      { id: 'ws_deleting', slug: 'removing', state: { level: 'deleting' } },
    ])
  open()
  fireEvent.click(await screen.findByRole('button', { name: 'team' }))
  expect(assign).toHaveBeenCalledWith(
    `${app}/mobile/session/s1?tab=files&workspaceId=ws_team#recent`,
  )
  expect(
    screen.getByRole('button', { name: 'next · Awaiting provisioning' }).hasAttribute('disabled'),
  ).toBe(true)
  expect(screen.queryByText('old')).toBeNull()
  expect(screen.queryByText('removing')).toBeNull()
  expect(screen.queryByText('WORKSPACE DATA')).toBeNull()
})

it('resolves a workspace slug before mounting the app or dropping its query', async () => {
  const replace = vi.spyOn(window.location, 'replace').mockImplementation(() => {})
  window.history.replaceState({}, '', `${window.location.origin}/mobile/?workspace=team`)
  directory = () => Response.json([workspace])
  open()
  await waitFor(() => expect(replace).toHaveBeenCalledWith(`${app}/mobile/?workspaceId=ws_team`))
  // The same link offline goes by this answer.
  expect(rememberedWorkspaceId('team')).toBe('ws_team')
  expect(screen.queryByText('WORKSPACE DATA')).toBeNull()
})

it('preserves the shared invitation redirect before account discovery', async () => {
  const replace = vi.spyOn(window.location, 'replace').mockImplementation(() => {})
  window.history.replaceState({}, '', `${window.location.origin}/mobile/#invite=example-invitation`)
  open()
  await waitFor(() => expect(replace).toHaveBeenCalled())
  const target = new URL(String(replace.mock.calls[0]?.[0]))
  expect(target.pathname).toBe('/')
  expect(target.searchParams.get('desktop')).toBe('1')
  expect(target.hash).toBe('#invite=example-invitation')
  expect(target.search).not.toContain('example-invitation')
  expect(request).toHaveBeenCalledTimes(1)
})

it('keeps an unavailable requested workspace in account selection', async () => {
  const replace = vi.spyOn(window.location, 'replace').mockImplementation(() => {})
  window.history.replaceState({}, '', `${window.location.origin}/mobile/?workspace=other`)
  directory = () => Response.json([workspace])
  open()
  await screen.findByText('Your workspaces')
  expect(replace).not.toHaveBeenCalled()
  expect(screen.getByText('Choose an available workspace for this account.')).toBeTruthy()
})

it('requests a browser account switch only from Use another account', async () => {
  const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {})
  directory = () => Response.json([])
  open()
  fireEvent.click(await screen.findByRole('button', { name: 'Use another account' }))
  expect(assign).toHaveBeenCalledWith(
    `${app}/account/sign-in?returnTo=%2Fmobile%2F&switchAccount=1`,
  )
})

it('offers workspace management when the account has no workspaces', async () => {
  directory = () => Response.json([])
  open()
  await screen.findByText('No workspaces yet.')
  expect(screen.getByText('Manage workspaces')).toBeTruthy()
})

it('retries a directory failure without misreading it as sign-out or HTTPS', async () => {
  directory = () => Response.json({}, { status: 503 })
  open()
  await screen.findByRole('alert')
  expect(screen.queryByRole('button', { name: 'Continue with Podium Cloud' })).toBeNull()
  directory = () => Response.json([workspace])
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByRole('button', { name: 'team' })
})

it('passes an explicitly selected workspace to the existing auth gate', async () => {
  window.history.replaceState({}, '', `${window.location.origin}/mobile/?workspaceId=ws_team`)
  open()
  await screen.findByText('WORKSPACE DATA')
  expect(request).toHaveBeenCalledTimes(1)
  expect(activeServerHttpOrigin()).toBe(api)
})

it('keeps self-hosted startup independent of the cloud account directory', async () => {
  request.mockImplementation(async () =>
    Response.json({ state: 'ready', reason: null, dataPlane: 'available' }),
  )
  open()
  await screen.findByText('WORKSPACE DATA')
  expect(request).toHaveBeenCalledTimes(1)
})

it('replaces a slug with an ID while preserving the mobile screen', () => {
  expect(
    mobileWorkspaceUrl(`${app}/mobile/session/s1?workspace=team&tab=files#recent`, 'ws_team'),
  ).toBe(`${app}/mobile/session/s1?tab=files&workspaceId=ws_team#recent`)
})

// POD-9211. The page is the browser's saved copy, and nothing answers.
function holdOffline(...workspaces: string[]) {
  for (const syncBoundaryId of workspaces) {
    rememberSignedInReplica(
      replicaNamespaceKey({ syncBoundaryId, memberId: `mem_${syncBoundaryId}` }),
    )
    preparePrincipalNamespace({
      storage: window.localStorage,
      enumerateKeys: () => Object.keys(window.localStorage),
      basePrefix: REPLICA_KEY_PREFIX,
      principal: replicaNamespaceKey({ syncBoundaryId, memberId: `mem_${syncBoundaryId}` }),
    })
  }
  request.mockRejectedValue(new TypeError('Failed to fetch'))
  return vi.spyOn(window.location, 'replace').mockImplementation(() => {})
}

it('offline: the bare phone address opens on the one workspace this browser holds', async () => {
  const replace = holdOffline('ws_team')
  window.history.replaceState({}, '', `${window.location.origin}/mobile`)
  open()
  await waitFor(() => expect(replace).toHaveBeenCalledWith(`${app}/mobile?workspaceId=ws_team`))
  expect(screen.queryByText('WORKSPACE DATA')).toBeNull()
})

it('offline: an address with the workspace id opens it, whatever else is held', async () => {
  const replace = holdOffline('ws_team', 'ws_home')
  window.history.replaceState({}, '', `${window.location.origin}/mobile?workspaceId=ws_home`)
  open()
  expect(await screen.findByText('WORKSPACE DATA')).toBeTruthy()
  expect(replace).not.toHaveBeenCalled()
})

it('offline: a workspace name opens what the directory last said it was, and no other', async () => {
  rememberWorkspaceName('home', 'ws_home')
  const replace = holdOffline('ws_team', 'ws_home')
  window.history.replaceState({}, '', `${window.location.origin}/mobile?workspace=home`)
  open()
  await waitFor(() => expect(replace).toHaveBeenCalledWith(`${app}/mobile?workspaceId=ws_home`))
  cleanup()
  replace.mockClear()
  window.history.replaceState({}, '', `${window.location.origin}/mobile?workspace=unknown`)
  open()
  expect(await screen.findByText('Cannot reach this Podium server')).toBeTruthy()
  expect(replace).not.toHaveBeenCalled()
})
