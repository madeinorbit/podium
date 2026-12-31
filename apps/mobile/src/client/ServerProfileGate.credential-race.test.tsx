import {
  hostedOrigins,
  offlineProfileStatus,
  singleServerProfile,
} from '@podium/client-core/accounts'
import { preflightServer } from '@podium/client-core/accounts/pairing'
import { CLIENT_WIRE_VERSION, formatPodiumLink, PODIUM_SCHEME } from '@podium/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { type ReactNode, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { accountCapabilities, passwordCapabilities } from '../test-support/auth-capabilities'
import type { ServerProfileContextValue } from './server-profile-context'
import type { ServerProfileState } from './server-profiles'

const seams = vi.hoisted(() => ({
  activeContext: null as ServerProfileContextValue | null,
  alert: vi.fn(),
  announce: vi.fn(),
  claimPairing: vi.fn(),
  credentials: new Map<string, string>(),
  deleteCredential: vi.fn<(profileId: string) => Promise<void>>(),
  erase: vi.fn(async () => {}),
  erasePrincipal: vi.fn(async (_principal: string) => {}),
  durableProfiles: null as ServerProfileState | null,
  getCredential: vi.fn<(profileId: string) => Promise<string | null>>(),
  getInitialUrl: vi.fn<() => Promise<string | null>>(),
  linkListener: null as ((event: { url: string }) => void) | null,
  loadProfiles: vi.fn<() => Promise<ServerProfileState>>(),
  logout: vi.fn(),
  hostedBegin: vi.fn(),
  hostedRedeem: vi.fn(),
  hostedCancel: vi.fn(),
  authStatus: vi.fn(),
  accountWorkspaces: vi.fn(),
  signInOptions: vi.fn(),
  parsePairing: vi.fn(),
  pollPairing: vi.fn(),
  preflight: vi.fn(),
  probeAuth: vi.fn(),
  purgeCredentials: vi.fn<(profileIds: string[]) => Promise<void>>(),
  router: { replace: vi.fn() },
  runtime: [] as Array<{ origin: string | null; bearer: string | null }>,
  saveProfiles: vi.fn<(state: ServerProfileState) => Promise<void>>(),
  setCredential: vi.fn<(profileId: string, bearer: string) => Promise<void>>(),
  socket: [] as Array<{ origin: string | null; bearer: string | null }>,
  renders: [] as Array<{ profileId: string; origin: string; bearer: string | null }>,
}))

vi.mock('expo-haptics', () => ({
  selectionAsync: vi.fn(),
  notificationAsync: vi.fn(async () => {}),
  NotificationFeedbackType: { Success: 'success' },
}))
// Settings imports clipboard controls, whose iOS paste view needs a native host.
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn(async () => true) }))
vi.mock('expo-router', () => ({ router: seams.router, useRouter: () => seams.router }))
vi.mock('react-native', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-native')>()
  return {
    ...actual,
    Platform: { ...actual.Platform, OS: 'ios' },
    Alert: { ...actual.Alert, alert: seams.alert },
    AccessibilityInfo: {
      ...actual.AccessibilityInfo,
      announceForAccessibility: seams.announce,
    },
    Linking: {
      getInitialURL: seams.getInitialUrl,
      addEventListener: vi.fn((_event: string, listener: (event: { url: string }) => void) => {
        seams.linkListener = listener
        return { remove: vi.fn() }
      }),
      openSettings: vi.fn(),
    },
    TextInput: ({
      accessibilityLabel,
      onChangeText,
      onSubmitEditing,
      placeholder,
      value,
    }: {
      accessibilityLabel?: string
      onChangeText?(value: string): void
      onSubmitEditing?(): void
      placeholder?: string
      value?: string
    }) => (
      <input
        aria-label={accessibilityLabel}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChangeText?.(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') onSubmitEditing?.()
        }}
      />
    ),
  }
})
vi.mock('../components/PairingScanner', () => ({ PairingScanner: () => null }))
vi.mock('../components/KeyboardAvoidingRoot', () => ({
  KeyboardAvoidingRoot: ({ children }: { children: ReactNode }) => children,
}))
vi.mock('../components/PressableScale', () => ({
  PressableScale: ({
    accessibilityLabel,
    children,
    onPress,
  }: {
    accessibilityLabel?: string
    children?: ReactNode
    onPress?(): void
  }) => (
    <button type="button" aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
}))
vi.mock('./launch-ready', () => ({
  LaunchReadyView: ({ children }: { children: ReactNode }) => children,
}))
vi.mock('./pairing', () => ({
  claimMobilePairing: seams.claimPairing,
  forgetMobilePairingClaim: vi.fn(),
  normalizeManualServer: (origin: string) => origin,
  parsePairingLink: seams.parsePairing,
  pollMobilePairing: seams.pollPairing,
  preflightServer: seams.preflight,
}))
vi.mock('./profile-credentials', () => ({
  deleteProfileCredential: seams.deleteCredential,
  getProfileCredential: seams.getCredential,
  purgeOrphanedProfileCredentials: seams.purgeCredentials,
  setProfileCredential: seams.setCredential,
}))
vi.mock('./server-profiles', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./server-profiles')>()
  return {
    ...actual,
    loadServerProfiles: seams.loadProfiles,
    saveServerProfiles: seams.saveProfiles,
  }
})
vi.mock('./native-websocket', () => ({
  configureNativeWebSocketCredential: (origin: string | null, bearer: string | null) => {
    seams.socket.push({ origin, bearer })
  },
  installNativeWebSocketAuthentication: vi.fn(),
}))
vi.mock('./override-lifecycle', () => ({
  clearLocalCredentialSurfaces: vi.fn(),
  preflightNativeOverride: vi.fn(),
}))
vi.mock('./trpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./trpc')>()
  return {
    ...actual,
    envServer: () => null,
    setActiveServerRuntime: (
      config: Parameters<typeof actual.setActiveServerRuntime>[0],
      bearer: string | null,
    ) => {
      actual.setActiveServerRuntime(config, bearer)
      seams.runtime.push({ origin: config?.httpOrigin ?? null, bearer })
    },
  }
})
vi.mock('./auth', () => ({
  logout: seams.logout,
  fetchAuthStatus: seams.authStatus,
  fetchSignInOptions: seams.signInOptions,
  probeAuth: seams.probeAuth,
  workspaceSettingsUrl: async () => undefined,
  accountWorkspaces: seams.accountWorkspaces,
}))
vi.mock('./account-data', () => ({ mobileAccountEraser: { erase: seams.erasePrincipal } }))
vi.mock('./shell', () => ({ useMobileShell: () => ({ eraseLocalData: seams.erase }) }))
vi.mock('./hooks', () => ({
  useHttpOrigin: () => 'https://a.example',
  useConnected: () => true,
}))
vi.mock('./connected-devices', () => ({ useConnectedDevices: () => null }))
vi.mock('../screens/settings-readers', () => ({
  useSettingsData: () => null,
  useSettingsMachineStatus: () => null,
  // Nothing unsynced: sign-out proceeds without the confirmation (POD-6292).
  useSettingsUnsyncedChangeCount: () => 0,
}))
vi.mock('../components/Screen', () => ({
  Screen: ({ children }: { children: ReactNode }) => children,
}))
vi.mock('../components/OutboxRecoveryPanel', () => ({ OutboxRecoveryPanel: () => null }))
vi.mock('../hooks/useContentBottomInset', () => ({ useContentBottomInset: () => 0 }))
vi.mock('./hosted-sign-in-runtime', () => ({
  hostedSignIn: {
    redeem: seams.hostedRedeem,
    cancel: seams.hostedCancel,
    begin: seams.hostedBegin,
  },
}))

import { SettingsServersScreen } from '../screens/SettingsScreen'
import { AuthGate } from './AuthGate'
import { textKey } from './hosted-move'
import {
  captureMobileHandoffUrl,
  consumePendingMobileHandoff,
  pendingMobileHandoffSnapshot,
} from './mobile-handoff'
import { installMobileMetadataStorage, mobileMetadataStorage } from './mobile-metadata-storage'
import { ReadinessGate } from './ReadinessGate'
import {
  resetInitialNativeLinkConsumptionForTests,
  ServerProfileGate,
  useServerProfile,
} from './ServerProfileGate'
import * as trpc from './trpc'

function ProfileProbe() {
  const context = useServerProfile()
  seams.activeContext = context
  seams.renders.push({
    profileId: context.profile.id,
    origin: context.config.httpOrigin,
    bearer: context.bearer,
  })
  return null
}

function successfulPreflight(origin: string) {
  const instanceId =
    origin === 'https://a.example'
      ? 'instance-a'
      : origin === 'https://pair.example'
        ? 'pair-instance'
        : 'instance-b'
  return {
    ok: true as const,
    httpOrigin: origin,
    wsClientUrl: `${origin.replace('https:', 'wss:')}/client`,
    instanceId,
    mode: 'protected' as const,
    transport: 'trusted-https' as const,
  }
}

function handoffLink(origin: string, instanceId: string, session = 'session-private-id'): string {
  return formatPodiumLink(PODIUM_SCHEME, {
    kind: 'session',
    session,
    search: `?origin=${encodeURIComponent(origin)}&instance=${encodeURIComponent(instanceId)}`,
  })
}

const PAIRING_SECRET = 'pairing-secret-must-not-survive'
const PAIRING_LINK = `podium://pair?url=${encodeURIComponent(`https://pair.example/mobile#pair=${PAIRING_SECRET}`)}`

const passwordGate = {
  kind: 'login',
  status: {
    needsAuth: true,
    authed: false,
    userId: null,
    capabilities: passwordCapabilities,
    prompt: 'password',
  },
} as const

function storedProfiles() {
  return {
    activeProfileId: 'profile-a',
    profiles: [
      {
        id: 'profile-a',
        name: 'Server A',
        httpOrigin: 'https://a.example',
        instanceId: 'instance-a',
        mode: 'protected' as const,
        transport: 'trusted-https' as const,
        userId: 'user:a',
        syncBoundaryId: 'installation-a',
        memberId: 'user:a',
        createdAt: '2026-08-01T00:00:00.000Z',
        updatedAt: '2026-08-01T00:00:00.000Z',
      },
      {
        id: 'profile-b',
        name: 'Server B',
        httpOrigin: 'https://b.example',
        instanceId: 'instance-b',
        mode: 'protected' as const,
        transport: 'trusted-https' as const,
        userId: 'user:b',
        syncBoundaryId: 'installation-b',
        memberId: 'user:b',
        createdAt: '2026-08-01T00:00:00.000Z',
        updatedAt: '2026-08-01T00:00:00.000Z',
      },
    ],
  }
}

async function mountActiveProfileA() {
  render(
    <ServerProfileGate>
      <ProfileProbe />
    </ServerProfileGate>,
  )
  await waitFor(() => {
    expect(seams.activeContext?.profile.id).toBe('profile-a')
    expect(seams.activeContext?.bearer).toBe('token-a')
  })
}

beforeEach(() => {
  trpc.setActiveServerRuntime(undefined, null)
  // The gate retries durable removal intents before selecting a saved server.
  const metadata = new Map<string, string>()
  installMobileMetadataStorage({
    getItem: async (key) => metadata.get(key) ?? null,
    setItem: async (key, value) => {
      metadata.set(key, value)
    },
  })
  resetInitialNativeLinkConsumptionForTests()
  consumePendingMobileHandoff(pendingMobileHandoffSnapshot().id)
  seams.activeContext = null
  seams.hostedRedeem
    .mockReset()
    .mockResolvedValue({ server: 'https://cloud.example', token: 'cloud-token' })
  seams.signInOptions.mockReset().mockResolvedValue({ capabilities: accountCapabilities })
  seams.hostedBegin.mockReset()
  seams.hostedCancel.mockReset().mockResolvedValue(undefined)
  seams.accountWorkspaces.mockReset().mockResolvedValue([{ id: 'ws_cloud', slug: 'cloud' }])
  seams.authStatus.mockReset().mockResolvedValue({
    syncBoundaryId: 'ws_cloud',
    authed: true,
    needsAuth: true,
    userId: 'user:cloud',
    capabilities: passwordCapabilities,
    prompt: 'password',
  })
  seams.alert.mockReset()
  seams.announce.mockReset()
  seams.getInitialUrl.mockReset()
  seams.getInitialUrl.mockResolvedValue(null)
  seams.linkListener = null
  seams.durableProfiles = storedProfiles()
  seams.loadProfiles.mockReset()
  seams.loadProfiles.mockImplementation(async () => seams.durableProfiles!)
  seams.parsePairing.mockReset()
  seams.parsePairing.mockReturnValue({
    source: 'custom-scheme',
    envelope: {
      v: 2,
      kind: 'mobile-client',
      mode: 'pair',
      serverUrl: 'https://pair.example',
      pairCode: '0123456789abcdef0123456789abcdef',
      expiresAt: '2099-01-01T00:00:00.000Z',
      instanceId: 'pair-instance',
    },
  })
  seams.credentials.clear()
  seams.credentials.set('profile-a', 'token-a')
  seams.credentials.set('profile-b', 'token-b')
  seams.runtime.length = 0
  seams.socket.length = 0
  seams.renders.length = 0
  seams.preflight.mockReset()
  seams.preflight.mockImplementation(async (origin: string, workspaceId?: string) => ({
    ...successfulPreflight(origin),
    workspaceId,
  }))
  seams.probeAuth
    .mockReset()
    .mockImplementation(async (_origin: string, bearer: string | null) =>
      bearer ? { kind: 'ready', auth: { kind: 'ready' } } : passwordGate,
    )
  seams.claimPairing.mockReset()
  seams.claimPairing.mockResolvedValue({
    claimToken: 'claim-token',
    phrase: ['safe', 'profile', 'handoff'],
  })
  seams.pollPairing.mockReset()
  seams.pollPairing.mockResolvedValue({
    status: 'paired',
    bearer: 'token-c',
    userId: 'user:c',
  })
  seams.purgeCredentials.mockReset()
  seams.purgeCredentials.mockResolvedValue(undefined)
  seams.router.replace.mockReset()
  seams.logout.mockReset()
  seams.logout.mockResolvedValue(undefined)
  seams.erase.mockClear()
  seams.erasePrincipal.mockClear()
  seams.saveProfiles.mockReset()
  seams.saveProfiles.mockImplementation(async (state) => {
    seams.durableProfiles = state
  })
  seams.getCredential.mockReset()
  seams.getCredential.mockImplementation(
    async (profileId) => seams.credentials.get(profileId) ?? null,
  )
  seams.setCredential.mockReset()
  seams.setCredential.mockImplementation(async (profileId, bearer) => {
    seams.credentials.set(profileId, bearer)
  })
  seams.deleteCredential.mockReset()
  seams.deleteCredential.mockImplementation(async (profileId) => {
    seams.credentials.delete(profileId)
  })
})

afterEach(() => {
  cleanup()
  trpc.setActiveServerRuntime(undefined, null)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it.each([
  'active',
  'suspended',
  'deleted',
])('checks a saved %s hosted workspace on native cold start', async (state) => {
  // The directory confirms the workspace is gone even after the gate
  // remounts without a credential. The phone must only clear it once.
  if (state === 'deleted') seams.accountWorkspaces.mockResolvedValue([])
  const profile = seams.durableProfiles!.profiles[0]!
  profile.workspaceId = 'workspace'
  seams.preflight.mockImplementation((origin, id, savedProfile) =>
    preflightServer(origin, id, { native: true, savedProfile }),
  )
  const auth = await vi.importActual<typeof import('./auth')>('./auth')
  seams.probeAuth.mockImplementation(auth.probeAuth)
  const requests: Array<[string, string | null, string | null]> = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    const authorization = headers.get('authorization')
    requests.push([new URL(url).pathname, headers.get('Podium-Workspace-Id'), authorization])
    if (url.endsWith('/version'))
      return Response.json({
        instanceId: profile.instanceId,
        wireVersion: CLIENT_WIRE_VERSION,
        minSupportedVersion: CLIENT_WIRE_VERSION,
      })
    if (!authorization)
      return state === 'active'
        ? Response.json({ needsAuth: true, authed: false })
        : Response.json({ error: 'workspace_not_found' }, { status: 404 })
    if (state === 'suspended')
      return Response.json({ error: 'workspace_suspended', reason: 'billing' }, { status: 403 })
    if (state === 'deleted') return Response.json({ error: 'workspace_deleted' }, { status: 410 })
    return Response.json({
      needsAuth: true,
      authed: true,
      userId: profile.userId,
      memberId: profile.memberId,
      syncBoundaryId: profile.syncBoundaryId,
    })
  })
  render(
    <ServerProfileGate>
      <AuthGate>
        <div>APP-READY</div>
      </AuthGate>
    </ServerProfileGate>,
  )
  if (state === 'deleted') {
    await waitFor(() =>
      expect(seams.erasePrincipal).toHaveBeenCalledExactlyOnceWith(
        JSON.stringify([profile.syncBoundaryId, profile.memberId]),
      ),
    )
    await waitFor(() => expect(seams.deleteCredential).toHaveBeenCalledExactlyOnceWith('profile-a'))
    expect(seams.durableProfiles?.profiles.find((row) => row.id === 'profile-a')).toMatchObject({
      httpOrigin: profile.httpOrigin,
      signedOut: true,
    })
    expect(seams.credentials.get('profile-b')).toBe('token-b')
    expect(screen.queryByText('APP-READY')).toBeNull()
  } else {
    await screen.findByText(state === 'active' ? 'APP-READY' : 'This workspace is suspended.')
    expect(seams.erasePrincipal).not.toHaveBeenCalled()
    expect(seams.deleteCredential).not.toHaveBeenCalled()
  }
  expect(requests.slice(0, 3)).toEqual([
    ['/version', 'workspace', null],
    ['/auth/status', 'workspace', null],
    ['/auth/status', 'workspace', 'Bearer token-a'],
  ])
  expect(seams.erase).not.toHaveBeenCalled()
})

it('keeps the manual server address labelled before and after editing', async () => {
  seams.durableProfiles = { activeProfileId: null, profiles: [] }
  render(
    <ServerProfileGate>
      <ProfileProbe />
    </ServerProfileGate>,
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Enter server address' }))
  const address = screen.getByRole<HTMLInputElement>('textbox', { name: 'Server address' })
  expect(address.value).toBe('')
  expect(address.placeholder).toBe('https://podium.example')

  for (const value of ['https://first.example', 'https://other.example', '']) {
    fireEvent.change(address, { target: { value } })
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Server address' }).value).toBe(
      value,
    )
  }
})

describe('Add server cancellation preserves the presenter', () => {
  // Like NativeTabs, this navigator starts at Work when it mounts. The real
  // Servers screen and its unsaved rename must survive setup presentation.
  function PresentingNavigation() {
    const [route, setRoute] = useState<'work' | 'servers'>('work')
    return route === 'servers' ? (
      <SettingsServersScreen />
    ) : (
      <button type="button" onClick={() => setRoute('servers')}>
        Open Servers
      </button>
    )
  }

  it.each([
    'welcome',
    'address',
  ])('returns to Servers after repeated %s cancellation', async (step) => {
    render(
      <ServerProfileGate>
        <ProfileProbe />
        <AuthGate>
          <PresentingNavigation />
        </AuthGate>
      </ServerProfileGate>,
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Open Servers' }))
    fireEvent.change(screen.getByLabelText('Server name'), {
      target: { value: 'Unsaved server name' },
    })
    const runtimeKey = seams.activeContext?.runtimeKey
    expect(runtimeKey).toBeDefined()
    const savedProfiles = seams.durableProfiles
    const credentialReads = seams.getCredential.mock.calls.length

    for (let entry = 0; entry < 2; entry += 1) {
      fireEvent.click(screen.getByRole('button', { name: 'Add server' }))
      await screen.findByText('Welcome to Podium')
      if (step === 'address') {
        fireEvent.click(screen.getByRole('button', { name: 'Enter server address' }))
        expect(
          (screen.getByPlaceholderText('https://podium.example') as HTMLInputElement).value,
        ).toBe('')
        fireEvent.change(screen.getByPlaceholderText('https://podium.example'), {
          target: { value: 'https://unused.example' },
        })
      }
      fireEvent.click(screen.getByRole('button', { name: 'Cancel server setup' }))

      const name = await screen.findByLabelText('Server name')
      expect((name as HTMLInputElement).value).toBe('Unsaved server name')
      expect(screen.queryByRole('button', { name: 'Open Servers' })).toBeNull()
      expect(screen.queryByText('Welcome to Podium')).toBeNull()
      expect(screen.queryByPlaceholderText('https://podium.example')).toBeNull()
      expect(seams.activeContext?.runtimeKey).toBe(runtimeKey)
      expect(seams.activeContext?.profile.id).toBe('profile-a')
      expect(seams.activeContext?.bearer).toBe('token-a')
      expect(seams.durableProfiles).toEqual(savedProfiles)
      expect(seams.credentials.get('profile-a')).toBe('token-a')
      expect(seams.getCredential).toHaveBeenCalledTimes(credentialReads)
      expect(seams.setCredential).not.toHaveBeenCalled()
      expect(seams.deleteCredential).not.toHaveBeenCalled()
      expect(seams.logout).not.toHaveBeenCalled()
      expect(seams.router.replace).not.toHaveBeenCalled()
    }
  })

  it('keeps first-run address Back inside setup without a cancel exit', async () => {
    seams.durableProfiles = { activeProfileId: null, profiles: [] }
    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Enter server address' }))
    expect(screen.queryByRole('button', { name: 'Cancel server setup' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByText('Welcome to Podium')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Cancel server setup' })).toBeNull()
    expect(seams.activeContext).toBeNull()
  })
})

it('logs out on native without a browser location and returns to the saved server sign-in screen', async () => {
  render(
    <ServerProfileGate>
      <ProfileProbe />
      <AuthGate>
        <SettingsServersScreen />
      </AuthGate>
    </ServerProfileGate>,
  )
  const logout = await screen.findByRole('button', { name: 'Log out' })
  // React Native defines window but has no location under it.
  vi.spyOn(window, 'location', 'get').mockReturnValue(undefined as unknown as Location)
  fireEvent.click(logout)

  await screen.findByRole('button', { name: 'Log in' })
  expect(seams.logout).toHaveBeenCalledWith('https://a.example', 'token-a', undefined)
  expect(seams.erase).toHaveBeenCalledTimes(1)
  expect(seams.credentials.has('profile-a')).toBe(false)
  expect(seams.durableProfiles?.profiles[0]?.signedOut).toBe(true)
  expect(seams.activeContext?.bearer).toBeNull()
  expect(seams.alert).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: 'Log out' })).toBeNull()
})

it('clears a failed manual server check when Back returns to Welcome', async () => {
  seams.durableProfiles = { activeProfileId: null, profiles: [] }
  seams.preflight.mockResolvedValue({
    ok: false,
    kind: 'insecure-lan',
    title: 'LAN HTTP refused',
    detail: 'Use a trusted HTTPS address.',
  })
  render(
    <ServerProfileGate>
      <ProfileProbe />
    </ServerProfileGate>,
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Enter server address' }))
  fireEvent.change(screen.getByPlaceholderText('https://podium.example'), {
    target: { value: 'http://192.168.1.20:18787' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Check server' }))
  await screen.findByText(/LAN HTTP refused/)
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))

  expect(screen.getByText('Welcome to Podium')).toBeTruthy()
  expect(screen.queryByText(/LAN HTTP refused/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Enter server address' }))
  expect(screen.queryByText(/LAN HTTP refused/)).toBeNull()
})

describe('pre-sign-in server choices', () => {
  function mountPasswordGate() {
    return render(
      <ServerProfileGate>
        <ProfileProbe />
        <AuthGate>
          <div>Authenticated workspace</div>
        </AuthGate>
      </ServerProfileGate>,
    )
  }

  function expectCredentialsUntouched() {
    expect(seams.setCredential).not.toHaveBeenCalled()
    expect(seams.deleteCredential).not.toHaveBeenCalled()
    expect(seams.logout).not.toHaveBeenCalled()
    expect(seams.erase).not.toHaveBeenCalled()
  }

  it('returns a fresh phone to setup after connecting to a protected server without a password', async () => {
    seams.durableProfiles = { activeProfileId: null, profiles: [] }
    seams.credentials.clear()
    mountPasswordGate()

    fireEvent.click(await screen.findByRole('button', { name: 'Enter server address' }))
    fireEvent.change(screen.getByPlaceholderText('https://podium.example'), {
      target: { value: 'https://a.example' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Check server' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Connect' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Change server' }))
    const saved = structuredClone(seams.durableProfiles)
    const writes = seams.saveProfiles.mock.calls.length

    expect(screen.getByText('Choose a server')).toBeTruthy()
    expect(screen.queryByText('Authenticated workspace')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Add server' }))
    await screen.findByText('Welcome to Podium')
    fireEvent.click(screen.getByRole('button', { name: 'Enter server address' }))
    fireEvent.change(screen.getByPlaceholderText('https://podium.example'), {
      target: { value: 'https://b.example' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel server setup' }))
    await screen.findByRole('button', { name: 'Log in' })

    expect(seams.durableProfiles).toEqual(saved)
    expect(seams.saveProfiles).toHaveBeenCalledTimes(writes)
    expect(seams.credentials.size).toBe(0)
    expectCredentialsUntouched()
    expect(screen.queryByText('Authenticated workspace')).toBeNull()
  })

  it.each([
    'Cancel server selection',
    'Switch to Server A',
  ])('keeps healthy profiles and credentials when leaving the chooser with %s', async (cancel) => {
    seams.probeAuth.mockResolvedValue(passwordGate)
    mountPasswordGate()
    fireEvent.click(await screen.findByRole('button', { name: 'Change server' }))
    const saved = structuredClone(seams.durableProfiles)
    const credentials = new Map(seams.credentials)
    seams.saveProfiles.mockClear()

    expect(screen.getByRole('button', { name: 'Switch to Server B' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: cancel }))
    await screen.findByRole('button', { name: 'Change server' })

    expect(seams.durableProfiles).toEqual(saved)
    expect(seams.credentials).toEqual(credentials)
    expect(seams.saveProfiles).not.toHaveBeenCalled()
    expectCredentialsUntouched()
    expect(screen.queryByText('Authenticated workspace')).toBeNull()
  })

  it('keeps both saved credentials when canceling setup from a refused saved sign-in', async () => {
    seams.probeAuth.mockResolvedValue(passwordGate)
    mountPasswordGate()
    fireEvent.click(await screen.findByRole('button', { name: 'Change server' }))
    const saved = structuredClone(seams.durableProfiles)
    const credentials = new Map(seams.credentials)
    seams.saveProfiles.mockClear()

    fireEvent.click(screen.getByRole('button', { name: 'Add server' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel server setup' }))
    await screen.findByRole('button', { name: 'Change server' })

    expect(seams.durableProfiles).toEqual(saved)
    expect(seams.credentials).toEqual(credentials)
    expect(seams.saveProfiles).not.toHaveBeenCalled()
    expectCredentialsUntouched()
    expect(screen.queryByText('Authenticated workspace')).toBeNull()
  })

  it('switches from a password gate to a healthy saved server using its own credential', async () => {
    seams.credentials.delete('profile-a')
    mountPasswordGate()
    fireEvent.click(await screen.findByRole('button', { name: 'Change server' }))
    fireEvent.click(screen.getByRole('button', { name: 'Switch to Server B' }))

    await screen.findByText('Authenticated workspace')
    expect(seams.durableProfiles?.activeProfileId).toBe('profile-b')
    expect(seams.durableProfiles?.profiles).toHaveLength(2)
    expect(seams.activeContext?.bearer).toBe('token-b')
    expect(seams.preflight).toHaveBeenCalledWith('https://b.example', undefined)
    expect(seams.credentials).toEqual(new Map([['profile-b', 'token-b']]))
    expectCredentialsUntouched()
    expect(seams.runtime).not.toContainEqual({
      origin: 'https://a.example',
      bearer: 'token-b',
    })
  })

  it('reports a refused switch without removing the current or healthy saved profile', async () => {
    seams.credentials.delete('profile-a')
    mountPasswordGate()
    fireEvent.click(await screen.findByRole('button', { name: 'Change server' }))
    const saved = structuredClone(seams.durableProfiles)
    seams.preflight.mockResolvedValue({
      ...successfulPreflight('https://b.example'),
      instanceId: 'another-installation',
    })
    fireEvent.click(screen.getByRole('button', { name: 'Switch to Server B' }))

    await waitFor(() => expect(seams.alert).toHaveBeenCalled())
    await screen.findByRole('button', { name: 'Change server' })
    expect(seams.alert.mock.calls[0]?.[0]).toBe('Could not switch safely')
    expect(seams.durableProfiles).toEqual(saved)
    expect(seams.credentials.get('profile-b')).toBe('token-b')
    expectCredentialsUntouched()
    expect(screen.queryByText('Authenticated workspace')).toBeNull()
  })
})

describe('handoff profile selection', () => {
  it.each([
    { url: 'podium://issue/POD-1710', navigation: true },
    { url: 'podium://sessions/POD-1710-A', navigation: true },
    { url: 'podium://inspect/private-id', navigation: false },
    { url: handoffLink('https://missing.example', 'missing-instance'), navigation: false },
  ])('withholds the cold $url anchor stack until saved-profile activation finishes', async ({
    url,
    navigation,
  }) => {
    // Native has neither a browser location nor a development server override.
    vi.spyOn(window, 'location', 'get').mockReturnValue(undefined as unknown as Location)
    vi.stubGlobal('__PODIUM_SERVER__', undefined)
    vi.stubEnv('EXPO_PUBLIC_PODIUM_SERVER', '')
    expect(() => trpc.readServerConfig()).toThrow('native server profile has not been selected')
    const readConfig = vi.spyOn(trpc, 'readServerConfig')
    const fetch = vi.fn(async () =>
      Response.json({ state: 'ready', reason: null, dataPlane: 'available' }),
    )
    vi.stubGlobal('fetch', fetch)

    let resolveInitialUrl = (_url: string | null) => {}
    const initialUrl = new Promise<string | null>((resolve) => {
      resolveInitialUrl = resolve
    })
    let resolvePreflight = (_result: ReturnType<typeof successfulPreflight>) => {}
    const preflight = new Promise<ReturnType<typeof successfulPreflight>>((resolve) => {
      resolvePreflight = resolve
    })
    let resolveCredential = (_bearer: string | null) => {}
    const credential = new Promise<string | null>((resolve) => {
      resolveCredential = resolve
    })
    seams.getInitialUrl.mockReturnValue(initialUrl)
    seams.preflight.mockReturnValue(preflight)
    seams.getCredential.mockReturnValue(credential)

    // Expo Router requests the Work anchor before profile restoration resolves.
    // Keep the real readiness/auth gates above that eagerly requested stack.
    render(
      <ServerProfileGate>
        <ReadinessGate>
          <AuthGate>
            <ProfileProbe />
            <div>WORK ANCHOR</div>
          </AuthGate>
        </ReadinessGate>
      </ServerProfileGate>,
    )
    expect(screen.queryByText('WORK ANCHOR')).toBeNull()
    expect(readConfig).not.toHaveBeenCalled()

    await act(async () => resolveInitialUrl(url))
    await waitFor(() => expect(seams.preflight).toHaveBeenCalledTimes(1))
    expect(seams.preflight).toHaveBeenCalledWith('https://a.example', undefined)
    expect(readConfig).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
    expect(screen.queryByText('WORK ANCHOR')).toBeNull()

    await act(async () => resolvePreflight(successfulPreflight('https://a.example')))
    await waitFor(() => expect(seams.getCredential).toHaveBeenCalledWith('profile-a'))
    expect(readConfig).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
    expect(pendingMobileHandoffSnapshot().profileSelected).toBe(false)
    expect(screen.queryByText('WORK ANCHOR')).toBeNull()

    await act(async () => resolveCredential('token-a'))
    expect(await screen.findByText('WORK ANCHOR')).toBeTruthy()
    expect(fetch).toHaveBeenCalledWith('https://a.example/readiness', expect.anything())
    expect(seams.renders.length).toBeGreaterThan(0)
    expect(
      seams.renders.every((row) => row.profileId === 'profile-a' && row.bearer === 'token-a'),
    ).toBe(true)
    if (navigation) {
      expect(pendingMobileHandoffSnapshot().profileSelected).toBe(true)
      expect(seams.router.replace).not.toHaveBeenCalled()
    } else {
      expect(pendingMobileHandoffSnapshot().request).toBeNull()
      expect(seams.router.replace).toHaveBeenCalledExactlyOnceWith('/work')
    }
    expect(seams.parsePairing).not.toHaveBeenCalled()
  })

  it('captures a cold ordinary navigation link without invoking pairing', async () => {
    seams.getInitialUrl.mockResolvedValue(
      formatPodiumLink(PODIUM_SCHEME, { kind: 'issue', issue: 'POD-1710' }),
    )
    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )

    await waitFor(() => expect(pendingMobileHandoffSnapshot().profileSelected).toBe(true))
    expect(pendingMobileHandoffSnapshot().request).toEqual({
      kind: 'navigation',
      target: { kind: 'issue', issue: 'POD-1710' },
    })
    expect(seams.parsePairing).not.toHaveBeenCalled()
    expect(seams.router.replace).not.toHaveBeenCalled()
  })

  it.each([
    'cold',
    'warm',
  ])('opens Work for a %s unsupported path with neutral copy', async (delivery) => {
    const url = 'podium://inspect/private-id'
    if (delivery === 'cold') {
      seams.getInitialUrl.mockResolvedValue(url)
      render(
        <ServerProfileGate>
          <ProfileProbe />
        </ServerProfileGate>,
      )
    } else {
      await mountActiveProfileA()
      act(() => seams.linkListener?.({ url }))
    }

    await waitFor(() => {
      expect(seams.activeContext?.profile.id).toBe('profile-a')
      expect(seams.activeContext?.bearer).toBe('token-a')
      expect(seams.announce).toHaveBeenCalledWith('Opened Work because this link is not supported.')
    })
    expect(seams.router.replace.mock.calls).toEqual([['/work']])
    expect(pendingMobileHandoffSnapshot().request).toBeNull()
    expect(seams.durableProfiles?.activeProfileId).toBe('profile-a')
    expect(seams.parsePairing).not.toHaveBeenCalled()
    expect(screen.queryByText(/does not identify a saved server/)).toBeNull()
  })

  it.each([
    'cold',
    'warm',
  ])('leaves a %s mission link on the native chat route', async (delivery) => {
    const url = 'podium://mission/iss_one/session-one'
    if (delivery === 'cold') {
      seams.getInitialUrl.mockResolvedValue(url)
      render(
        <ServerProfileGate>
          <ProfileProbe />
        </ServerProfileGate>,
      )
    } else {
      await mountActiveProfileA()
      act(() => seams.linkListener?.({ url }))
    }
    await waitFor(() => expect(seams.activeContext?.profile.id).toBe('profile-a'))
    expect(pendingMobileHandoffSnapshot().request).toBeNull()
    expect(seams.parsePairing).not.toHaveBeenCalled()
    expect(seams.router.replace).not.toHaveBeenCalled()
  })

  it('keeps a newer mission link on A after a pending handoff switch to B settles', async () => {
    await mountActiveProfileA()
    let releaseProfileB = () => {}
    const profileBReleased = new Promise<void>((resolve) => {
      releaseProfileB = resolve
    })
    let reportProfileBStarted = () => {}
    const profileBStarted = new Promise<void>((resolve) => {
      reportProfileBStarted = resolve
    })
    seams.preflight.mockImplementation(async (origin: string) => {
      if (origin === 'https://b.example') {
        reportProfileBStarted()
        await profileBReleased
      }
      return successfulPreflight(origin)
    })

    act(() => {
      seams.linkListener?.({
        url: handoffLink('https://b.example', 'instance-b', 'older-session-on-b'),
      })
    })
    await profileBStarted
    const olderRequestId = pendingMobileHandoffSnapshot().id

    act(() => {
      seams.linkListener?.({ url: 'podium://mission/mission-on-a/seat-on-a' })
    })
    expect(pendingMobileHandoffSnapshot().id).toBeGreaterThan(olderRequestId)
    expect(pendingMobileHandoffSnapshot().request).toBeNull()

    await act(async () => {
      releaseProfileB()
      await profileBReleased
    })

    await waitFor(() => {
      expect(seams.activeContext?.profile.id).toBe('profile-a')
      expect(seams.activeContext?.bearer).toBe('token-a')
    })
    expect(seams.durableProfiles?.activeProfileId).toBe('profile-a')
    expect(seams.preflight.mock.calls.map(([origin]) => origin)).toEqual([
      'https://a.example',
      'https://b.example',
      'https://a.example',
    ])
    expect(seams.renders.some((row) => row.profileId === 'profile-b')).toBe(false)
    expect(
      [...seams.runtime, ...seams.socket].some((row) => row.origin === 'https://b.example'),
    ).toBe(false)
    expect(seams.parsePairing).not.toHaveBeenCalled()
    expect(seams.router.replace).not.toHaveBeenCalled()
    expect(screen.queryByText('Opening the matching saved server.')).toBeNull()
  })

  it('handles a mixed-case Podium scheme on cold launch like a warm link', async () => {
    const link = formatPodiumLink(PODIUM_SCHEME, { kind: 'issue', issue: 'POD-1710' })
    seams.getInitialUrl.mockResolvedValue(link.replace(/^podium:/, 'PoDiUm:'))

    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )

    await waitFor(() => expect(pendingMobileHandoffSnapshot().profileSelected).toBe(true))
    expect(pendingMobileHandoffSnapshot().request).toEqual({
      kind: 'navigation',
      target: { kind: 'issue', issue: 'POD-1710' },
    })
    expect(seams.parsePairing).not.toHaveBeenCalled()
  })

  it('handles a mixed-case Podium scheme on warm delivery like cold launch', async () => {
    await mountActiveProfileA()
    const link = formatPodiumLink(PODIUM_SCHEME, {
      kind: 'session',
      session: 'POD-1710-A',
    })

    act(() => {
      seams.linkListener?.({
        url: link.replace(/^podium:/, 'PoDiUm:'),
      })
    })

    await waitFor(() => expect(pendingMobileHandoffSnapshot().profileSelected).toBe(true))
    expect(pendingMobileHandoffSnapshot().request).toEqual({
      kind: 'navigation',
      target: { kind: 'session', session: 'POD-1710-A' },
    })
    expect(seams.parsePairing).not.toHaveBeenCalled()
  })

  it('keeps a warm event authoritative over an older deferred initial URL', async () => {
    let resolveInitialUrl = (_url: string | null) => {}
    const initialUrlResolved = new Promise<string | null>((resolve) => {
      resolveInitialUrl = resolve
    })
    seams.getInitialUrl.mockImplementation(() => initialUrlResolved)
    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )
    await waitFor(() => expect(seams.linkListener).not.toBeNull())

    act(() => {
      seams.linkListener?.({
        url: handoffLink('https://b.example', 'instance-b', 'newer-warm-session'),
      })
    })
    await act(async () => {
      resolveInitialUrl(PAIRING_LINK)
      await initialUrlResolved
    })

    await waitFor(() => expect(seams.activeContext?.profile.id).toBe('profile-b'))
    expect(pendingMobileHandoffSnapshot()).toMatchObject({
      profileSelected: true,
      request: {
        kind: 'destination',
        destination: { sessionId: 'newer-warm-session' },
      },
    })
    expect(seams.parsePairing).not.toHaveBeenCalled()
    expect(seams.getInitialUrl).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(pendingMobileHandoffSnapshot())).not.toContain(PAIRING_SECRET)
  })

  it('resolves a cold initial handoff before releasing the previously active profile', async () => {
    seams.getInitialUrl.mockResolvedValue(
      handoffLink('https://b.example', 'instance-b', 'cold-session-on-b'),
    )

    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )

    await waitFor(() => expect(seams.activeContext?.profile.id).toBe('profile-b'))
    expect(seams.preflight.mock.calls.map(([origin]) => origin)).toEqual(['https://b.example'])
    expect(seams.getCredential).not.toHaveBeenCalledWith('profile-a')
    expect([...seams.runtime, ...seams.socket]).not.toContainEqual({
      origin: 'https://a.example',
      bearer: 'token-a',
    })
  })

  it('fails a cold unmatched handoff to Work and restores the saved active profile', async () => {
    seams.getInitialUrl.mockResolvedValue(
      handoffLink('https://missing.example', 'missing-instance', 'unavailable-session'),
    )

    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )

    await waitFor(() => {
      expect(seams.activeContext?.profile.id).toBe('profile-a')
      expect(seams.activeContext?.bearer).toBe('token-a')
    })
    expect(pendingMobileHandoffSnapshot().request).toBeNull()
    expect(seams.router.replace).toHaveBeenCalledWith('/work')
    expect(seams.router.replace.mock.calls.map(([route]) => route)).toEqual(['/work'])
    expect(seams.preflight.mock.calls.map(([origin]) => origin)).toEqual(['https://a.example'])
    expect(seams.getInitialUrl).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(seams.announce).toHaveBeenCalledWith(
        'Opened Work because the matching saved server is unavailable.',
      ),
    )
  })

  it('reselects a warm handoff that arrives while stored startup is pending', async () => {
    let releaseProfileA = () => {}
    const profileAReleased = new Promise<void>((resolve) => {
      releaseProfileA = resolve
    })
    let reportProfileAStarted = () => {}
    const profileAStarted = new Promise<void>((resolve) => {
      reportProfileAStarted = resolve
    })
    seams.preflight.mockImplementation(async (origin: string) => {
      if (origin === 'https://a.example') {
        reportProfileAStarted()
        await profileAReleased
      }
      return successfulPreflight(origin)
    })
    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )
    await profileAStarted

    act(() => {
      seams.linkListener?.({
        url: handoffLink('https://b.example', 'instance-b', 'warm-session-on-b'),
      })
      releaseProfileA()
    })

    await waitFor(() => expect(seams.activeContext?.profile.id).toBe('profile-b'))
    expect(seams.preflight.mock.calls.map(([origin]) => origin)).toEqual([
      'https://a.example',
      'https://b.example',
    ])
    expect(seams.getCredential).not.toHaveBeenCalledWith('profile-a')
    expect([...seams.runtime, ...seams.socket]).not.toContainEqual({
      origin: 'https://a.example',
      bearer: 'token-a',
    })
  })

  it('selects another exact saved profile before an authenticated client mounts', async () => {
    await mountActiveProfileA()
    const link = formatPodiumLink(PODIUM_SCHEME, {
      kind: 'session',
      session: 'session-on-b',
      search: '?origin=https%3A%2F%2Fb.example&instance=instance-b',
    })

    act(() => {
      expect(captureMobileHandoffUrl(link)).toBe(true)
    })

    await waitFor(() => expect(seams.activeContext?.profile.id).toBe('profile-b'))
    expect(seams.preflight).toHaveBeenCalledWith('https://b.example', undefined)
    expect(seams.saveProfiles).toHaveBeenCalledWith(
      expect.objectContaining({ activeProfileId: 'profile-b' }),
    )
    expect(pendingMobileHandoffSnapshot().request).not.toBeNull()
    expect(pendingMobileHandoffSnapshot().profileSelected).toBe(true)
    expect([...seams.runtime, ...seams.socket]).not.toContainEqual({
      origin: 'https://b.example',
      bearer: 'token-a',
    })
  })

  it('re-evaluates the latest handoff after an older profile switch settles', async () => {
    await mountActiveProfileA()
    let releaseProfileB = () => {}
    const profileBReleased = new Promise<void>((resolve) => {
      releaseProfileB = resolve
    })
    let reportProfileBStarted = () => {}
    const profileBStarted = new Promise<void>((resolve) => {
      reportProfileBStarted = resolve
    })
    seams.preflight.mockImplementation(async (origin: string) => {
      if (origin === 'https://b.example') {
        reportProfileBStarted()
        await profileBReleased
      }
      return successfulPreflight(origin)
    })

    act(() => {
      captureMobileHandoffUrl(
        formatPodiumLink(PODIUM_SCHEME, {
          kind: 'session',
          session: 'older-session-on-b',
          search: '?origin=https%3A%2F%2Fb.example&instance=instance-b',
        }),
      )
    })
    await profileBStarted

    act(() => {
      captureMobileHandoffUrl(
        formatPodiumLink(PODIUM_SCHEME, {
          kind: 'session',
          session: 'newer-session-on-a',
          search: '?origin=https%3A%2F%2Fa.example&instance=instance-a',
        }),
      )
    })
    const newerRequestId = pendingMobileHandoffSnapshot().id
    expect(pendingMobileHandoffSnapshot()).toMatchObject({
      id: newerRequestId,
      profileSelected: false,
      request: {
        kind: 'destination',
        destination: { sessionId: 'newer-session-on-a' },
      },
    })

    await act(async () => {
      releaseProfileB()
      await profileBReleased
    })

    await waitFor(() => expect(seams.activeContext?.profile.id).toBe('profile-a'))
    await waitFor(() => expect(pendingMobileHandoffSnapshot().profileSelected).toBe(true))
    expect(pendingMobileHandoffSnapshot()).toMatchObject({
      id: newerRequestId,
      request: {
        kind: 'destination',
        destination: { sessionId: 'newer-session-on-a' },
      },
    })
    expect(seams.preflight.mock.calls.map(([origin]) => origin)).toEqual([
      'https://a.example',
      'https://b.example',
      'https://a.example',
    ])
  })

  it('releases a newer same-profile handoff after a null-bearer switch is refused', async () => {
    seams.credentials.delete('profile-a')
    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )
    await waitFor(() => {
      expect(seams.activeContext?.profile.id).toBe('profile-a')
      expect(seams.activeContext?.bearer).toBeNull()
    })
    const originalContext = seams.activeContext
    let releaseProfileB = () => {}
    const profileBReleased = new Promise<void>((resolve) => {
      releaseProfileB = resolve
    })
    seams.preflight.mockImplementation(async (origin: string) => {
      await profileBReleased
      return { ...successfulPreflight(origin), instanceId: 'replacement-b' }
    })
    act(() => {
      captureMobileHandoffUrl(handoffLink('https://b.example', 'instance-b', 'older-session-on-b'))
    })
    await waitFor(() =>
      expect(seams.preflight).toHaveBeenCalledWith('https://b.example', undefined),
    )

    act(() => {
      captureMobileHandoffUrl(handoffLink('https://a.example', 'instance-a', 'newer-session-on-a'))
    })
    const newerRequestId = pendingMobileHandoffSnapshot().id
    expect(pendingMobileHandoffSnapshot().profileSelected).toBe(false)
    await act(async () => {
      releaseProfileB()
      await profileBReleased
    })

    await waitFor(() => expect(pendingMobileHandoffSnapshot().profileSelected).toBe(true))
    expect(pendingMobileHandoffSnapshot()).toMatchObject({
      id: newerRequestId,
      request: { kind: 'destination', destination: { sessionId: 'newer-session-on-a' } },
    })
    // Credential release wakes the handoff even when the memoized context stays identical.
    expect(seams.activeContext).toBe(originalContext)
    expect(seams.durableProfiles?.activeProfileId).toBe('profile-a')
    expect(seams.getCredential).not.toHaveBeenCalledWith('profile-b')
    expect(seams.credentials.get('profile-b')).toBe('token-b')
    expect(seams.router.replace).not.toHaveBeenCalled()
  })

  it('clears a cold-start activation failure after the handoff profile verifies', async () => {
    seams.preflight.mockImplementation(async (origin: string) => {
      if (origin === 'https://a.example') {
        return {
          ok: false as const,
          kind: 'not-podium' as const,
          title: 'Not a Podium server',
          detail: 'The saved server identity could not be verified.',
          transport: 'trusted-https' as const,
        }
      }
      return successfulPreflight(origin)
    })
    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )
    await waitFor(() =>
      expect(seams.preflight).toHaveBeenCalledWith('https://a.example', undefined),
    )
    expect(seams.activeContext).toBeNull()

    act(() => {
      captureMobileHandoffUrl(
        formatPodiumLink(PODIUM_SCHEME, {
          kind: 'session',
          session: 'session-on-b',
          search: '?origin=https%3A%2F%2Fb.example&instance=instance-b',
        }),
      )
    })

    await waitFor(() => expect(seams.activeContext?.profile.id).toBe('profile-b'))
    expect(seams.activeContext?.bearer).toBe('token-b')
    expect(pendingMobileHandoffSnapshot().profileSelected).toBe(true)
  })
})

describe('pairing supersedes handoff intent', () => {
  it('restores the saved profile when cold initial pairing is canceled', async () => {
    seams.getInitialUrl.mockResolvedValue(PAIRING_LINK)
    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )

    const cancel = await screen.findByLabelText('Cancel server setup')
    expect(seams.getCredential).not.toHaveBeenCalledWith('profile-a')
    fireEvent.click(cancel)

    await waitFor(() => {
      expect(seams.activeContext?.profile.id).toBe('profile-a')
      expect(seams.activeContext?.bearer).toBe('token-a')
    })
    expect(pendingMobileHandoffSnapshot().request).toBeNull()
    expect(seams.preflight).toHaveBeenCalledWith('https://a.example', undefined)
    expect(seams.getInitialUrl).toHaveBeenCalledTimes(1)
  })

  it('retires a pending handoff before parsing a newer pairing secret', async () => {
    await mountActiveProfileA()
    act(() => {
      captureMobileHandoffUrl(handoffLink('https://a.example', 'instance-a'))
    })
    const handoffId = pendingMobileHandoffSnapshot().id
    seams.router.replace.mockClear()

    act(() => {
      seams.linkListener?.({ url: PAIRING_LINK })
    })

    expect(pendingMobileHandoffSnapshot()).toMatchObject({
      id: expect.any(Number),
      request: null,
      profileSelected: false,
    })
    expect(pendingMobileHandoffSnapshot().id).toBeGreaterThan(handoffId)
    // The router never held the pairing link (app/+native-intent.ts), and a
    // root replace would remount this gate and lose the pairing (POD-6913).
    expect(seams.router.replace).not.toHaveBeenCalled()
    expect(seams.parsePairing).toHaveBeenCalledWith(PAIRING_LINK)
    // The router never routes a pairing link (+native-intent), and navigating
    // here remounted the root layout and wiped the gate's pairing state.
    expect(seams.router.replace).not.toHaveBeenCalledWith('/')
    expect(JSON.stringify(pendingMobileHandoffSnapshot())).not.toContain(PAIRING_SECRET)
  })

  it('does not publish a pairing completion superseded during its profile save', async () => {
    await mountActiveProfileA()
    seams.logout.mockRejectedValueOnce(new Error('revocation unavailable'))
    let releasePairingSave = () => {}
    const pairingSaveReleased = new Promise<void>((resolve) => {
      releasePairingSave = resolve
    })
    let reportPairingSaveStarted = () => {}
    const pairingSaveStarted = new Promise<void>((resolve) => {
      reportPairingSaveStarted = resolve
    })
    seams.saveProfiles.mockImplementation(async (state) => {
      const active = state.profiles.find((profile) => profile.id === state.activeProfileId)
      if (active?.httpOrigin === 'https://pair.example') {
        seams.durableProfiles = state
        reportPairingSaveStarted()
        await pairingSaveReleased
        throw new Error('pair profile storage failed')
      }
      seams.durableProfiles = state
    })
    act(() => {
      seams.linkListener?.({ url: PAIRING_LINK })
    })
    fireEvent.click(await screen.findByLabelText('Request approval'))
    await pairingSaveStarted

    act(() => {
      seams.linkListener?.({
        url: handoffLink('https://b.example', 'instance-b', 'newest-session-on-b'),
      })
    })
    await act(async () => {
      releasePairingSave()
      await pairingSaveReleased
    })

    await waitFor(() => {
      expect(seams.activeContext?.profile.id).toBe('profile-b')
      expect(seams.activeContext?.bearer).toBe('token-b')
      expect(pendingMobileHandoffSnapshot().profileSelected).toBe(true)
    })
    expect(seams.durableProfiles?.activeProfileId).toBe('profile-b')
    expect([...seams.credentials.values()]).not.toContain('token-c')
    expect(seams.logout).toHaveBeenCalledWith('https://pair.example', 'token-c', undefined)
    expect(seams.alert).toHaveBeenCalledWith(
      'Phone session still active',
      'A superseded phone session could not be revoked. Revoke it from Settings → Account on the server.',
    )
    expect(JSON.stringify(seams.alert.mock.calls)).not.toContain('token-c')
    expect(pendingMobileHandoffSnapshot()).toMatchObject({
      request: {
        kind: 'destination',
        destination: { sessionId: 'newest-session-on-b' },
      },
    })
  })

  it('does not publish an offline save superseded during its profile write', async () => {
    await mountActiveProfileA()
    seams.preflight.mockImplementation(async (origin: string) => {
      if (origin === 'https://offline.example') {
        return {
          ok: false as const,
          kind: 'unreachable' as const,
          title: 'Server unavailable',
          detail: 'Try again when this phone can reach the server.',
          transport: 'trusted-https' as const,
        }
      }
      return successfulPreflight(origin)
    })
    let releaseOfflineSave = () => {}
    const offlineSaveReleased = new Promise<void>((resolve) => {
      releaseOfflineSave = resolve
    })
    let reportOfflineSaveStarted = () => {}
    const offlineSaveStarted = new Promise<void>((resolve) => {
      reportOfflineSaveStarted = resolve
    })
    seams.saveProfiles.mockImplementation(async (state) => {
      const active = state.profiles.find((profile) => profile.id === state.activeProfileId)
      if (active?.httpOrigin === 'https://offline.example') {
        seams.durableProfiles = state
        reportOfflineSaveStarted()
        await offlineSaveReleased
        return
      }
      seams.durableProfiles = state
    })
    seams.parsePairing.mockImplementationOnce(() => {
      throw new Error('Use a server address instead.')
    })
    act(() => {
      seams.linkListener?.({ url: PAIRING_LINK })
    })
    fireEvent.click(await screen.findByLabelText('Enter server address'))
    fireEvent.change(screen.getByPlaceholderText('https://podium.example'), {
      target: { value: 'https://offline.example' },
    })
    fireEvent.click(screen.getByLabelText('Check server'))
    fireEvent.click(await screen.findByLabelText('Save for later'))
    await offlineSaveStarted

    act(() => {
      seams.linkListener?.({
        url: handoffLink('https://a.example', 'instance-a', 'newest-session-on-a'),
      })
    })
    await act(async () => {
      releaseOfflineSave()
      await offlineSaveReleased
    })

    await waitFor(() => {
      expect(seams.activeContext?.profile.id).toBe('profile-a')
      expect(pendingMobileHandoffSnapshot().profileSelected).toBe(true)
    })
    expect(seams.durableProfiles?.activeProfileId).toBe('profile-a')
    expect(seams.durableProfiles?.profiles).not.toContainEqual(
      expect.objectContaining({ httpOrigin: 'https://offline.example' }),
    )
  })

  it('waits for cold handoff rollback before recovering from pairing cancellation', async () => {
    seams.getInitialUrl.mockResolvedValue(
      handoffLink('https://b.example', 'instance-b', 'cold-session-on-b'),
    )
    let releaseProfileBSave = () => {}
    const profileBSaveReleased = new Promise<void>((resolve) => {
      releaseProfileBSave = resolve
    })
    let reportProfileBSaveStarted = () => {}
    const profileBSaveStarted = new Promise<void>((resolve) => {
      reportProfileBSaveStarted = resolve
    })
    seams.saveProfiles.mockImplementation(async (state) => {
      if (state.activeProfileId === 'profile-b') {
        // Model a store whose durable value becomes observable before its
        // completion promise settles.
        seams.durableProfiles = state
        reportProfileBSaveStarted()
        await profileBSaveReleased
        return
      }
      seams.durableProfiles = state
    })
    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )
    await profileBSaveStarted

    act(() => {
      seams.linkListener?.({ url: PAIRING_LINK })
    })
    fireEvent.click(await screen.findByLabelText('Cancel server setup'))
    expect(seams.durableProfiles?.activeProfileId).toBe('profile-b')

    await act(async () => {
      releaseProfileBSave()
      await profileBSaveReleased
    })

    await waitFor(() => {
      expect(seams.activeContext?.profile.id).toBe('profile-a')
      expect(seams.activeContext?.bearer).toBe('token-a')
    })
    expect(seams.durableProfiles?.activeProfileId).toBe('profile-a')
    expect(seams.getCredential).not.toHaveBeenCalledWith('profile-b')
    expect([...seams.runtime, ...seams.socket]).not.toContainEqual({
      origin: 'https://b.example',
      bearer: 'token-b',
    })
  })

  it('keeps a pairing credential durable when pairing completes during cold startup purge', async () => {
    let releasePurge = () => {}
    const purgeReleased = new Promise<void>((resolve) => {
      releasePurge = resolve
    })
    let reportPurgeStarted = () => {}
    const purgeStarted = new Promise<void>((resolve) => {
      reportPurgeStarted = resolve
    })
    seams.purgeCredentials.mockImplementation(async (profileIds) => {
      reportPurgeStarted()
      await purgeReleased
      for (const profileId of seams.credentials.keys()) {
        if (!profileIds.includes(profileId)) seams.credentials.delete(profileId)
      }
    })
    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )
    await purgeStarted
    await waitFor(() => expect(seams.linkListener).not.toBeNull())

    act(() => {
      seams.linkListener?.({ url: PAIRING_LINK })
    })
    fireEvent.click(await screen.findByLabelText('Request approval'))

    await waitFor(() => {
      const durableActive = seams.durableProfiles?.profiles.find(
        (profile) => profile.id === seams.durableProfiles?.activeProfileId,
      )
      expect(durableActive?.httpOrigin).toBe('https://pair.example')
    })
    expect(seams.setCredential).not.toHaveBeenCalledWith(expect.any(String), 'token-c')

    await act(async () => {
      releasePurge()
      await purgeReleased
    })

    await waitFor(() => {
      expect(seams.activeContext?.config.httpOrigin).toBe('https://pair.example')
      expect(seams.activeContext?.bearer).toBe('token-c')
    })
    const durableActive = seams.durableProfiles?.profiles.find(
      (profile) => profile.id === seams.durableProfiles?.activeProfileId,
    )
    expect(durableActive).toMatchObject({
      instanceId: 'pair-instance',
      userId: 'user:c',
    })
    expect(seams.credentials.get(durableActive?.id ?? '')).toBe('token-c')
    expect(seams.purgeCredentials).toHaveBeenCalledWith(['profile-a', 'profile-b'])
  })

  it('lets pairing completion own a still-draining cold handoff startup', async () => {
    seams.getInitialUrl.mockResolvedValue(
      handoffLink('https://b.example', 'instance-b', 'cold-session-on-b'),
    )
    let releaseProfileBSave = () => {}
    const profileBSaveReleased = new Promise<void>((resolve) => {
      releaseProfileBSave = resolve
    })
    let reportProfileBSaveStarted = () => {}
    const profileBSaveStarted = new Promise<void>((resolve) => {
      reportProfileBSaveStarted = resolve
    })
    seams.saveProfiles.mockImplementation(async (state) => {
      if (state.activeProfileId === 'profile-b') {
        seams.durableProfiles = state
        reportProfileBSaveStarted()
        await profileBSaveReleased
        return
      }
      seams.durableProfiles = state
    })
    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )
    await profileBSaveStarted

    act(() => {
      seams.linkListener?.({ url: PAIRING_LINK })
    })
    fireEvent.click(await screen.findByLabelText('Request approval'))

    await act(async () => {
      releaseProfileBSave()
      await profileBSaveReleased
    })

    await waitFor(() => {
      expect(seams.activeContext?.config.httpOrigin).toBe('https://pair.example')
      expect(seams.activeContext?.bearer).toBe('token-c')
    })
    const durableActive = seams.durableProfiles?.profiles.find(
      (profile) => profile.id === seams.durableProfiles?.activeProfileId,
    )
    expect(durableActive).toMatchObject({
      httpOrigin: 'https://pair.example',
      instanceId: 'pair-instance',
      userId: 'user:c',
    })
    expect(seams.getCredential).not.toHaveBeenCalledWith('profile-b')
    expect([...seams.runtime, ...seams.socket]).not.toContainEqual({
      origin: 'https://b.example',
      bearer: 'token-b',
    })
  })

  it('lets an offline profile save own a still-draining cold handoff startup', async () => {
    seams.getInitialUrl.mockResolvedValue(
      handoffLink('https://b.example', 'instance-b', 'cold-session-on-b'),
    )
    seams.preflight.mockImplementation(async (origin: string) => {
      if (origin === 'https://offline.example') {
        return {
          ok: false as const,
          kind: 'unreachable' as const,
          title: 'Server unavailable',
          detail: 'Try again when this phone can reach the server.',
          transport: 'trusted-https' as const,
        }
      }
      return successfulPreflight(origin)
    })
    let releaseProfileBSave = () => {}
    const profileBSaveReleased = new Promise<void>((resolve) => {
      releaseProfileBSave = resolve
    })
    let reportProfileBSaveStarted = () => {}
    const profileBSaveStarted = new Promise<void>((resolve) => {
      reportProfileBSaveStarted = resolve
    })
    seams.saveProfiles.mockImplementation(async (state) => {
      if (state.activeProfileId === 'profile-b') {
        seams.durableProfiles = state
        reportProfileBSaveStarted()
        await profileBSaveReleased
        return
      }
      seams.durableProfiles = state
    })
    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )
    await profileBSaveStarted

    seams.parsePairing.mockImplementationOnce(() => {
      throw new Error('Use a server address instead.')
    })
    act(() => {
      seams.linkListener?.({ url: PAIRING_LINK })
    })
    fireEvent.click(await screen.findByLabelText('Enter server address'))
    fireEvent.change(screen.getByPlaceholderText('https://podium.example'), {
      target: { value: 'https://offline.example' },
    })
    fireEvent.click(screen.getByLabelText('Check server'))
    fireEvent.click(await screen.findByLabelText('Save for later'))

    await act(async () => {
      releaseProfileBSave()
      await profileBSaveReleased
    })

    await waitFor(() => expect(screen.getByText('Server saved for later')).toBeTruthy())
    const durableActive = seams.durableProfiles?.profiles.find(
      (profile) => profile.id === seams.durableProfiles?.activeProfileId,
    )
    expect(durableActive).toMatchObject({ httpOrigin: 'https://offline.example' })
    expect(seams.getCredential).not.toHaveBeenCalledWith('profile-b')
    expect([...seams.runtime, ...seams.socket]).not.toContainEqual({
      origin: 'https://b.example',
      bearer: 'token-b',
    })

    seams.preflight.mockImplementation(async (origin: string) => successfulPreflight(origin))
    fireEvent.click(screen.getByLabelText('Retry safely'))
    await waitFor(() => {
      expect(seams.activeContext?.config.httpOrigin).toBe('https://offline.example')
      expect(seams.activeContext?.profile.id).toBe(durableActive?.id)
    })
    expect(seams.getInitialUrl).toHaveBeenCalledTimes(1)
  })

  it('rolls back a late switch save before recovering from pairing cancellation', async () => {
    await mountActiveProfileA()
    let releaseProfileBSave = () => {}
    const profileBSaveReleased = new Promise<void>((resolve) => {
      releaseProfileBSave = resolve
    })
    let reportProfileBSaveStarted = () => {}
    const profileBSaveStarted = new Promise<void>((resolve) => {
      reportProfileBSaveStarted = resolve
    })
    seams.saveProfiles.mockImplementation(async (state) => {
      if (state.activeProfileId === 'profile-b') {
        reportProfileBSaveStarted()
        await profileBSaveReleased
      }
      seams.durableProfiles = state
    })

    act(() => {
      captureMobileHandoffUrl(handoffLink('https://b.example', 'instance-b'))
    })
    await profileBSaveStarted
    act(() => {
      seams.linkListener?.({ url: PAIRING_LINK })
    })
    fireEvent.click(await screen.findByLabelText('Cancel server setup'))

    await act(async () => {
      releaseProfileBSave()
      await profileBSaveReleased
    })

    await waitFor(() => {
      expect(seams.activeContext?.profile.id).toBe('profile-a')
      expect(seams.activeContext?.bearer).toBe('token-a')
    })
    expect(pendingMobileHandoffSnapshot().request).toBeNull()
    expect(seams.durableProfiles?.activeProfileId).toBe('profile-a')
    expect(seams.saveProfiles.mock.calls.at(-1)?.[0]).toMatchObject({
      activeProfileId: 'profile-a',
    })
    expect([...seams.runtime, ...seams.socket]).not.toContainEqual({
      origin: 'https://b.example',
      bearer: 'token-b',
    })
  })

  it('lets pairing completion durably win over an older blocked switch save', async () => {
    await mountActiveProfileA()
    let releaseProfileBSave = () => {}
    const profileBSaveReleased = new Promise<void>((resolve) => {
      releaseProfileBSave = resolve
    })
    let reportProfileBSaveStarted = () => {}
    const profileBSaveStarted = new Promise<void>((resolve) => {
      reportProfileBSaveStarted = resolve
    })
    seams.saveProfiles.mockImplementation(async (state) => {
      if (state.activeProfileId === 'profile-b') {
        reportProfileBSaveStarted()
        await profileBSaveReleased
      }
      seams.durableProfiles = state
    })

    act(() => {
      captureMobileHandoffUrl(handoffLink('https://b.example', 'instance-b'))
    })
    await profileBSaveStarted
    act(() => {
      seams.linkListener?.({ url: PAIRING_LINK })
    })
    fireEvent.click(await screen.findByLabelText('Request approval'))

    await act(async () => {
      releaseProfileBSave()
      await profileBSaveReleased
    })

    await waitFor(() => {
      expect(seams.activeContext?.config.httpOrigin).toBe('https://pair.example')
      expect(seams.activeContext?.bearer).toBe('token-c')
    })
    const durableActive = seams.durableProfiles?.profiles.find(
      (profile) => profile.id === seams.durableProfiles?.activeProfileId,
    )
    expect(durableActive).toMatchObject({
      httpOrigin: 'https://pair.example',
      instanceId: 'pair-instance',
      userId: 'user:c',
    })
    expect(seams.saveProfiles.mock.calls.at(-1)?.[0].activeProfileId).toBe(durableActive?.id)
    expect(pendingMobileHandoffSnapshot().request).toBeNull()
    expect(JSON.stringify(seams.durableProfiles)).not.toContain(PAIRING_SECRET)
  })
})

describe('profile credential completion races', () => {
  it('restores offline access only after a fresh verified identity follows expiry', async () => {
    await mountActiveProfileA()
    const other = seams.durableProfiles!.profiles[1]
    await act(async () => {
      await seams.activeContext!.updateCredential(null)
    })
    const retired = seams.durableProfiles!.profiles[0]!
    expect(retired).toMatchObject({
      signedOut: true,
      userId: 'user:a',
      syncBoundaryId: 'installation-a',
      memberId: 'user:a',
    })
    expect(seams.credentials.has('profile-a')).toBe(false)
    expect(offlineProfileStatus(retired)).toBeUndefined()
    expect(seams.durableProfiles!.profiles[1]).toEqual(other)

    await act(async () => {
      await seams.activeContext!.updateCredential('fresh-token-a')
    })
    expect(seams.activeContext!.profile.signedOut).toBe(true)
    await act(async () => {
      await seams.activeContext!.recordUser('user:a', {
        syncBoundaryId: 'installation-a',
        memberId: 'user:a',
      })
    })
    expect(seams.durableProfiles!.profiles[0]!.signedOut).toBeUndefined()
    expect(offlineProfileStatus(seams.durableProfiles!.profiles[0]!)).toMatchObject({
      authed: true,
      memberId: 'user:a',
      syncBoundaryId: 'installation-a',
    })
    expect(seams.activeContext!.bearer).toBe('fresh-token-a')
  })

  it('merges a delayed A principal record before handoff activates B', async () => {
    await mountActiveProfileA()
    const recordUserA = seams.activeContext!.recordUser
    let releaseRecord = () => {}
    const recordReleased = new Promise<void>((resolve) => {
      releaseRecord = resolve
    })
    let reportRecordStarted = () => {}
    const recordStarted = new Promise<void>((resolve) => {
      reportRecordStarted = resolve
    })
    seams.saveProfiles.mockImplementation(async (state) => {
      const profileA = state.profiles.find((profile) => profile.id === 'profile-a')
      if (state.activeProfileId === 'profile-a' && profileA?.userId === 'user:a-late') {
        seams.durableProfiles = state
        reportRecordStarted()
        await recordReleased
        return
      }
      seams.durableProfiles = state
    })
    const recording = recordUserA('user:a-late', {
      syncBoundaryId: 'installation-a',
      memberId: 'user:a-late',
    }).then(
      () => null,
      (error: unknown) => error,
    )
    await recordStarted

    act(() => {
      seams.linkListener?.({
        url: handoffLink('https://b.example', 'instance-b', 'session-on-b'),
      })
    })
    await act(async () => {
      releaseRecord()
      await recordReleased
    })
    const recordError = await recording

    await waitFor(() => {
      expect(seams.activeContext?.profile.id).toBe('profile-b')
      expect(seams.activeContext?.bearer).toBe('token-b')
    })
    expect(recordError).toBeNull()
    expect(seams.durableProfiles?.activeProfileId).toBe('profile-b')
    expect(
      seams.durableProfiles?.profiles.find((profile) => profile.id === 'profile-a')?.userId,
    ).toBe('user:a-late')
    expect([...seams.runtime, ...seams.socket]).not.toContainEqual({
      origin: 'https://a.example',
      bearer: 'token-b',
    })
  })

  it('completes a delayed principal record without disrupting a same-profile handoff', async () => {
    await mountActiveProfileA()
    const recordUserA = seams.activeContext!.recordUser
    let releaseRecord = () => {}
    const recordReleased = new Promise<void>((resolve) => {
      releaseRecord = resolve
    })
    let reportRecordStarted = () => {}
    const recordStarted = new Promise<void>((resolve) => {
      reportRecordStarted = resolve
    })
    seams.saveProfiles.mockImplementation(async (state) => {
      const profileA = state.profiles.find((profile) => profile.id === 'profile-a')
      if (profileA?.userId === 'user:a-late') {
        seams.durableProfiles = state
        reportRecordStarted()
        await recordReleased
        return
      }
      seams.durableProfiles = state
    })
    const recording = recordUserA('user:a-late', {
      syncBoundaryId: 'installation-a',
      memberId: 'user:a-late',
    })
    await recordStarted

    act(() => {
      seams.linkListener?.({
        url: handoffLink('https://a.example', 'instance-a', 'same-profile-session'),
      })
    })
    await act(async () => {
      releaseRecord()
      await Promise.all([recordReleased, recording])
    })

    await waitFor(() => {
      expect(pendingMobileHandoffSnapshot().profileSelected).toBe(true)
      expect(seams.activeContext?.profile.id).toBe('profile-a')
      expect(seams.activeContext?.bearer).toBe('token-a')
    })
    expect(
      seams.durableProfiles?.profiles.find((profile) => profile.id === 'profile-a')?.userId,
    ).toBe('user:a-late')
    expect(seams.activeContext?.profile.userId).toBe('user:a-late')
    await act(async () => {
      await seams.activeContext!.updateCredential('post-handoff-token-a')
    })
    expect(seams.activeContext?.bearer).toBe('post-handoff-token-a')
  })

  it('preserves a queued principal merge when pairing becomes active', async () => {
    await mountActiveProfileA()
    const recordUserA = seams.activeContext!.recordUser
    let releaseRecord = () => {}
    const recordReleased = new Promise<void>((resolve) => {
      releaseRecord = resolve
    })
    let reportRecordStarted = () => {}
    const recordStarted = new Promise<void>((resolve) => {
      reportRecordStarted = resolve
    })
    seams.saveProfiles.mockImplementation(async (state) => {
      const profileA = state.profiles.find((profile) => profile.id === 'profile-a')
      if (state.activeProfileId === 'profile-a' && profileA?.userId === 'user:a-late') {
        seams.durableProfiles = state
        reportRecordStarted()
        await recordReleased
        return
      }
      seams.durableProfiles = state
    })
    const recording = recordUserA('user:a-late', {
      syncBoundaryId: 'installation-a',
      memberId: 'user:a-late',
    })
    await recordStarted

    act(() => {
      seams.linkListener?.({ url: PAIRING_LINK })
    })
    fireEvent.click(await screen.findByLabelText('Request approval'))
    await act(async () => {
      releaseRecord()
      await Promise.all([recordReleased, recording])
    })

    await waitFor(() => {
      expect(seams.activeContext?.config.httpOrigin).toBe('https://pair.example')
      expect(seams.activeContext?.bearer).toBe('token-c')
    })
    expect(
      seams.durableProfiles?.profiles.find((profile) => profile.id === 'profile-a')?.userId,
    ).toBe('user:a-late')
  })

  it('preserves a queued principal merge when an offline profile is saved', async () => {
    await mountActiveProfileA()
    const recordUserA = seams.activeContext!.recordUser
    seams.preflight.mockImplementation(async (origin: string) => {
      if (origin === 'https://offline.example') {
        return {
          ok: false as const,
          kind: 'unreachable' as const,
          title: 'Server unavailable',
          detail: 'Try again when this phone can reach the server.',
          transport: 'trusted-https' as const,
        }
      }
      return successfulPreflight(origin)
    })
    let releaseRecord = () => {}
    const recordReleased = new Promise<void>((resolve) => {
      releaseRecord = resolve
    })
    let reportRecordStarted = () => {}
    const recordStarted = new Promise<void>((resolve) => {
      reportRecordStarted = resolve
    })
    seams.saveProfiles.mockImplementation(async (state) => {
      const profileA = state.profiles.find((profile) => profile.id === 'profile-a')
      if (state.activeProfileId === 'profile-a' && profileA?.userId === 'user:a-late') {
        seams.durableProfiles = state
        reportRecordStarted()
        await recordReleased
        return
      }
      seams.durableProfiles = state
    })
    const recording = recordUserA('user:a-late', {
      syncBoundaryId: 'installation-a',
      memberId: 'user:a-late',
    })
    await recordStarted

    seams.parsePairing.mockImplementationOnce(() => {
      throw new Error('Use a server address instead.')
    })
    act(() => {
      seams.linkListener?.({ url: PAIRING_LINK })
    })
    fireEvent.click(await screen.findByLabelText('Enter server address'))
    fireEvent.change(screen.getByPlaceholderText('https://podium.example'), {
      target: { value: 'https://offline.example' },
    })
    fireEvent.click(screen.getByLabelText('Check server'))
    fireEvent.click(await screen.findByLabelText('Save for later'))
    await act(async () => {
      releaseRecord()
      await Promise.all([recordReleased, recording])
    })

    await waitFor(() => expect(screen.getByText('Server saved for later')).toBeTruthy())
    const durableActive = seams.durableProfiles?.profiles.find(
      (profile) => profile.id === seams.durableProfiles?.activeProfileId,
    )
    expect(durableActive?.httpOrigin).toBe('https://offline.example')
    expect(
      seams.durableProfiles?.profiles.find((profile) => profile.id === 'profile-a')?.userId,
    ).toBe('user:a-late')
  })

  it('rebinds credential ownership after a same-profile handoff', async () => {
    await mountActiveProfileA()
    const priorUpdateCredential = seams.activeContext!.updateCredential
    const linkListener = seams.linkListener

    act(() => {
      seams.linkListener?.({
        url: handoffLink('https://a.example', 'instance-a', 'same-profile-session'),
      })
    })
    await waitFor(() => {
      expect(pendingMobileHandoffSnapshot().profileSelected).toBe(true)
      expect(seams.activeContext?.updateCredential).not.toBe(priorUpdateCredential)
    })

    await expect(priorUpdateCredential('late-token-a')).rejects.toMatchObject({
      name: 'StaleCredentialOwnerError',
    })
    expect(seams.credentials.get('profile-a')).toBe('token-a')
    const refreshCredential = seams.activeContext?.updateCredential
    if (!refreshCredential) throw new Error('Expected an active credential callback')
    await act(async () => {
      await refreshCredential('refreshed-token-a')
    })
    expect(seams.credentials.get('profile-a')).toBe('refreshed-token-a')
    expect(seams.activeContext?.bearer).toBe('refreshed-token-a')
    expect(seams.activeContext?.updateCredential).not.toBe(refreshCredential)

    await expect(refreshCredential(null)).rejects.toMatchObject({
      name: 'StaleCredentialOwnerError',
    })
    expect(seams.deleteCredential).not.toHaveBeenCalled()
    await act(async () => {
      await seams.activeContext?.updateCredential(null)
    })
    expect(seams.credentials.has('profile-a')).toBe(false)
    expect(seams.activeContext?.bearer).toBeNull()
    expect(seams.activeContext?.profile.signedOut).toBe(true)
    expect(seams.credentials.get('profile-b')).toBe('token-b')
    expect(seams.linkListener).toBe(linkListener)
    expect(seams.runtime.at(-1)).toEqual({ origin: 'https://a.example', bearer: null })
    expect(seams.socket.at(-1)).toEqual({ origin: 'https://a.example', bearer: null })
  })

  it('rebinds credential ownership after pairing is opened and canceled', async () => {
    await mountActiveProfileA()
    const priorUpdateCredential = seams.activeContext!.updateCredential

    act(() => {
      seams.linkListener?.({ url: PAIRING_LINK })
    })
    fireEvent.click(await screen.findByLabelText('Cancel server setup'))
    await waitFor(() => {
      expect(seams.activeContext?.updateCredential).not.toBe(priorUpdateCredential)
    })

    await act(async () => {
      await seams.activeContext!.updateCredential('post-cancel-token-a')
    })
    expect(seams.credentials.get('profile-a')).toBe('post-cancel-token-a')
    expect(seams.activeContext?.bearer).toBe('post-cancel-token-a')
  })

  it('rolls back an A login write that becomes stale while B is activating', async () => {
    await mountActiveProfileA()
    const updateA = seams.activeContext!.updateCredential
    const switchToB = seams.activeContext!.switchProfile
    let releaseLateWrite = () => {}
    const lateWriteReleased = new Promise<void>((resolve) => {
      releaseLateWrite = resolve
    })
    let reportLateWriteStarted = () => {}
    const lateWriteStarted = new Promise<void>((resolve) => {
      reportLateWriteStarted = resolve
    })
    seams.setCredential.mockImplementation(async (profileId, bearer) => {
      seams.credentials.set(profileId, bearer)
      if (profileId === 'profile-a' && bearer === 'late-token-a') {
        reportLateWriteStarted()
        await lateWriteReleased
      }
    })

    const lateLogin = updateA('late-token-a').then(
      () => null,
      (error: unknown) => error,
    )
    await lateWriteStarted
    const switching = switchToB('profile-b')
    releaseLateWrite()

    let lateLoginError: unknown
    await act(async () => {
      ;[lateLoginError] = await Promise.all([lateLogin, switching])
    })

    expect(lateLoginError).toMatchObject({ name: 'StaleCredentialOwnerError' })
    expect(seams.credentials.get('profile-a')).toBe('token-a')
    expect(seams.credentials.get('profile-b')).toBe('token-b')
    expect(seams.activeContext?.profile.id).toBe('profile-b')
    expect(seams.activeContext?.bearer).toBe('token-b')
    expect(seams.renders).not.toContainEqual({
      profileId: 'profile-b',
      origin: 'https://b.example',
      bearer: 'late-token-a',
    })
    expect([...seams.runtime, ...seams.socket]).not.toContainEqual({
      origin: 'https://b.example',
      bearer: 'late-token-a',
    })
  })

  it('refuses a late A expiry without clearing B or publishing an A/B pairing', async () => {
    await mountActiveProfileA()
    const expireA = seams.activeContext!.updateCredential

    await act(async () => {
      await seams.activeContext!.switchProfile('profile-b')
    })
    const deletesBeforeExpiry = seams.deleteCredential.mock.calls.length
    await expect(expireA(null)).rejects.toMatchObject({ name: 'StaleCredentialOwnerError' })

    expect(seams.deleteCredential).toHaveBeenCalledTimes(deletesBeforeExpiry)
    expect(seams.credentials.get('profile-b')).toBe('token-b')
    expect(seams.activeContext?.profile.id).toBe('profile-b')
    expect(seams.activeContext?.bearer).toBe('token-b')
    expect(seams.renders).not.toContainEqual({
      profileId: 'profile-b',
      origin: 'https://b.example',
      bearer: 'token-a',
    })
    expect([...seams.runtime, ...seams.socket]).not.toContainEqual({
      origin: 'https://b.example',
      bearer: 'token-a',
    })
  })
})

describe('hosted sign-in profile activation', () => {
  const link = `podium://signed-in?code=hoff_${'B'.repeat(27)}&challenge=${'a'.repeat(64)}`
  const retired = 'https://previous.example'
  const privateApi = 'https://private.example.ts.net:7444'
  const workspaceId = 'ws_cloud'
  const pending = {
    ...singleServerProfile(privateApi, workspaceId),
    id: 'pending',
    pendingMoveFrom: retired,
  }
  function resumeMove() {
    seams.durableProfiles = { activeProfileId: pending.id, profiles: [pending] }
    return render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )
  }

  it('recovers a saved private move via Cloud even if iOS restarts during sign-in', async () => {
    const saved = JSON.stringify({
      memberId: 'member-a',
      workspaceId,
      drafts: ['Only mine'],
      queued: [],
    })
    const storage = mobileMetadataStorage()
    await storage.setItem(textKey(privateApi, workspaceId, 'member-a'), saved)
    await storage.setItem(textKey(privateApi, workspaceId, 'other'), 'unrelated')
    const view = resumeMove()
    await screen.findByText('app.podium.do')
    expect(screen.queryByText(privateApi)).toBeNull()
    expect(screen.queryByText(retired)).toBeNull()
    fireEvent.click(screen.getByText('Sign in to Podium Cloud'))
    await waitFor(() =>
      expect(seams.hostedBegin).toHaveBeenCalledExactlyOnceWith(
        hostedOrigins.api,
        hostedOrigins.signIn,
        workspaceId,
      ),
    )
    expect(seams.signInOptions).not.toHaveBeenCalled()
    expect(seams.preflight).not.toHaveBeenCalled()
    expect(seams.erasePrincipal).not.toHaveBeenCalled()
    expect(seams.durableProfiles?.profiles).toEqual([pending])
    view.unmount()
    seams.getInitialUrl.mockResolvedValue(link)
    seams.hostedRedeem.mockResolvedValue({
      server: hostedOrigins.api,
      workspaceId,
      token: 'new-session',
    })
    seams.authStatus.mockResolvedValue({
      authed: true,
      needsAuth: true,
      userId: 'account-a',
      memberId: 'member-a',
      syncBoundaryId: workspaceId,
    })
    resumeMove()
    await waitFor(() => expect(seams.activeContext?.bearer).toBe('new-session'))
    expect(seams.activeContext?.config.workspaceId).toBe(workspaceId)
    expect(seams.durableProfiles?.profiles).toMatchObject([
      { httpOrigin: hostedOrigins.api, workspaceId },
    ])
    expect(seams.credentials.has(pending.id)).toBe(false)
    expect(seams.accountWorkspaces).not.toHaveBeenCalled()
    expect(await storage.getItem(textKey(hostedOrigins.api, workspaceId, 'member-a'))).toBe(saved)
    expect(await storage.getItem(textKey(hostedOrigins.api, workspaceId, 'other'))).toBeNull()
    expect(seams.authStatus).toHaveBeenCalledWith(hostedOrigins.api, 'new-session', workspaceId)
  })

  it('opens the current Cloud site on the first move and retries without erasing twice', async () => {
    await mountActiveProfileA()
    await act(async () =>
      seams.activeContext?.offerHostedMove?.({
        profileId: 'profile-a',
        notice: { source: 'https://a.example', movedTo: privateApi, workspaceId },
        text: { memberId: 'user:a', workspaceId, drafts: ['Keep this'], queued: [] },
      }),
    )
    seams.hostedBegin.mockRejectedValueOnce(new Error('offline'))
    fireEvent.click(await screen.findByText('Sign in to Podium Cloud'))
    await screen.findByText('Could not finish the move. Try again.')
    fireEvent.click(screen.getByText('Sign in to Podium Cloud'))
    await waitFor(() => expect(seams.hostedBegin).toHaveBeenCalledTimes(2))
    expect(seams.hostedBegin.mock.calls).toEqual(
      Array(2).fill([hostedOrigins.api, hostedOrigins.signIn, workspaceId]),
    )
    expect(seams.erasePrincipal).toHaveBeenCalledTimes(1)
    expect(seams.signInOptions).not.toHaveBeenCalled()
    expect(seams.credentials.get('profile-b')).toBe('token-b')
  })

  it('keeps the advertised private destination available by explicit choice', async () => {
    resumeMove()
    fireEvent.click(await screen.findByText('Use a private server instead'))
    expect(screen.getByText(privateApi)).toBeTruthy()
    expect(seams.signInOptions).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Open browser again'))
    await waitFor(() =>
      expect(seams.hostedBegin).toHaveBeenCalledExactlyOnceWith(
        privateApi,
        'https://accounts.example/account/sign-in',
        workspaceId,
      ),
    )
    expect(seams.signInOptions).toHaveBeenCalledExactlyOnceWith(privateApi)
  })

  it('keeps the previous account intact when the destination cannot advertise a sign-in page', async () => {
    await mountActiveProfileA()
    seams.signInOptions.mockResolvedValue({})
    await act(async () =>
      seams.activeContext?.offerHostedMove?.({
        profileId: 'profile-a',
        notice: {
          source: 'https://a.example',
          movedTo: 'https://api.example',
          workspaceId: 'ws_cloud',
        },
        text: { memberId: 'user:a', workspaceId: 'ws_cloud', drafts: [], queued: [] },
      }),
    )
    fireEvent.click(await screen.findByText('Switch and sign in'))
    await screen.findByText('Could not finish the move. Try again.')
    expect(seams.signInOptions).toHaveBeenCalledExactlyOnceWith('https://api.example')
    expect(seams.credentials.get('profile-a')).toBe('token-a')
    expect(seams.erasePrincipal).not.toHaveBeenCalled()
    expect(seams.hostedBegin).not.toHaveBeenCalled()
  })
  it('confirms a move once and opens the hosted feed with only the new sign-in', async () => {
    await mountActiveProfileA()
    const source = 'https://a.example'
    const movedTo = 'https://cloud.example'
    const workspaceId = 'ws_cloud'
    const move = {
      profileId: 'profile-a',
      notice: { source, movedTo, workspaceId },
      text: { memberId: 'user:a', workspaceId, drafts: ['Keep this'], queued: [] },
    }
    await act(async () =>
      seams.activeContext?.offerHostedMove?.({
        ...move,
        notice: { ...move.notice, source: movedTo },
      }),
    )
    expect(screen.queryByText('Switch and sign in')).toBeNull()
    await act(async () => seams.activeContext?.offerHostedMove?.(move))
    const button = await screen.findByText('Switch and sign in')
    expect(seams.credentials.get('profile-a')).toBe('token-a')
    expect(seams.hostedBegin).not.toHaveBeenCalled()
    fireEvent.click(button)
    await waitFor(() =>
      expect(seams.hostedBegin).toHaveBeenCalledExactlyOnceWith(
        movedTo,
        'https://accounts.example/account/sign-in',
        workspaceId,
      ),
    )
    expect(seams.credentials.has('profile-a')).toBe(false)
    expect(seams.credentials.get('profile-b')).toBe('token-b')
    expect(seams.erasePrincipal).toHaveBeenCalledWith(JSON.stringify(['installation-a', 'user:a']))
    seams.hostedRedeem.mockResolvedValue({ server: movedTo, workspaceId, token: 'new-session' })
    seams.preflight.mockResolvedValue({ ...successfulPreflight(movedTo), workspaceId })
    seams.authStatus.mockResolvedValue({
      authed: true,
      needsAuth: true,
      userId: 'user:a',
      syncBoundaryId: workspaceId,
    })
    await act(async () => seams.linkListener!({ url: link }))
    await waitFor(() => expect(seams.activeContext?.bearer).toBe('new-session'))
    expect(seams.activeContext?.config.workspaceId).toBe(workspaceId)
    expect(seams.activeContext?.profile.syncBoundaryId).toBeUndefined()
    expect(seams.preflight.mock.calls.filter(([origin]) => origin === source)).toHaveLength(1)
    expect(seams.runtime).not.toContainEqual({ origin: movedTo, bearer: 'token-a' })
  })
  it('says where the workspace went on a cold start without a sign-in here, and signs in there (POD-9208)', async () => {
    const movedTo = 'https://cloud.example'
    seams.credentials.delete('profile-a')
    seams.preflight.mockResolvedValue({
      ok: false,
      kind: 'not-podium',
      title: 'Not a Podium server',
      detail: 'The server answered /version with HTTP 410.',
      transport: 'trusted-https',
      move: { source: 'https://a.example', movedTo, workspaceId: 'ws_cloud' },
    })
    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )
    fireEvent.click(await screen.findByText('Switch and sign in'))
    expect(screen.queryByText('Not a Podium server')).toBeNull()
    expect(screen.queryByText(/drafts and queued messages/)).toBeNull()
    await waitFor(() =>
      expect(seams.hostedBegin).toHaveBeenCalledExactlyOnceWith(
        movedTo,
        'https://accounts.example/account/sign-in',
        'ws_cloud',
      ),
    )
    expect(seams.credentials.get('profile-b')).toBe('token-b')
    expect(seams.erasePrincipal).not.toHaveBeenCalled()
  })
  it('lets the account choose before workspace requests or credential storage', async () => {
    seams.accountWorkspaces.mockResolvedValue([
      { id: 'ws_other', slug: 'other' },
      { id: 'ws_cloud', slug: 'team' },
      { id: 'ws_soon', slug: 'soon', status: 'pending' },
      { id: 'ws_gone', slug: 'gone', state: { level: 'deleting' } },
    ])
    seams.getInitialUrl.mockResolvedValue(link)
    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )
    const choose = await screen.findByText('team')
    expect(screen.queryByText('gone')).toBeNull()
    expect(screen.getByText(/Awaiting provisioning/)).toBeTruthy()
    expect(seams.accountWorkspaces).toHaveBeenCalledWith('https://cloud.example', 'cloud-token')
    expect(seams.authStatus).not.toHaveBeenCalled()
    expect(seams.setCredential).not.toHaveBeenCalled()
    fireEvent.click(choose)
    await waitFor(() => expect(seams.activeContext?.config.workspaceId).toBe('ws_cloud'))
    expect(seams.activeContext?.profile.name).toBe('team')
    expect(seams.preflight).toHaveBeenCalledWith(
      'https://cloud.example',
      'ws_cloud',
      undefined,
      true,
    )
    expect(seams.authStatus).toHaveBeenCalledWith(
      'https://cloud.example',
      'cloud-token',
      'ws_cloud',
    )
  })
  it('revokes an unused account session on cancelling an empty directory', async () => {
    seams.accountWorkspaces.mockResolvedValue([])
    seams.durableProfiles = { activeProfileId: null, profiles: [] }
    seams.getInitialUrl.mockResolvedValue(link)
    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )
    await screen.findByText('No workspaces yet.')
    fireEvent.click(screen.getByText('Cancel'))
    await screen.findByText('Welcome to Podium')
    await waitFor(() => expect(seams.logout).toHaveBeenCalledTimes(1))
    expect(seams.setCredential).not.toHaveBeenCalled()
  })
  it('shows a visible refusal for a mismatched account workspace', async () => {
    seams.accountWorkspaces.mockResolvedValue([{ id: 'ws_wrong', slug: 'other' }])
    seams.getInitialUrl.mockResolvedValue(link)
    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )
    await screen.findByText('Could not finish sign-in. Start sign-in again.')
    expect(seams.setCredential).not.toHaveBeenCalled()
    expect(seams.logout).toHaveBeenCalledWith('https://cloud.example', 'cloud-token', 'ws_wrong')
  })
  it('leaves the loading screen if the phone cannot save the hosted credential', async () => {
    seams.getInitialUrl.mockResolvedValue(link)
    seams.setCredential.mockRejectedValueOnce(new Error('Storage unavailable'))
    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )
    await screen.findByText('Could not finish sign-in. Start sign-in again.')
    expect(screen.queryByText('Finishing sign-in…')).toBeNull()
    expect(seams.logout).toHaveBeenCalledTimes(1)
    expect(seams.credentials.get('profile-a')).toBe('token-a')
  })
  it('receives a cold callback and saves the bearer beside pairing credentials', async () => {
    seams.getInitialUrl.mockResolvedValue(link)
    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )
    await waitFor(() => expect(seams.activeContext?.bearer).toBe('cloud-token'))
    expect(seams.activeContext?.profile.httpOrigin).toBe('https://cloud.example')
    expect(seams.activeContext?.profile.userId).toBe('user:cloud')
    expect(seams.credentials.get('profile-a')).toBe('token-a')
    expect(seams.credentials.get(seams.activeContext!.profile.id)).toBe('cloud-token')
    expect(seams.parsePairing).not.toHaveBeenCalled()
    expect(seams.router.replace).not.toHaveBeenCalledWith('/')
    expect(JSON.stringify(seams.durableProfiles)).not.toContain('cloud-token')
    expect(
      seams.runtime.some(
        (row) => row.origin === 'https://cloud.example' && row.bearer === 'cloud-token',
      ),
    ).toBe(true)
  })
  it('receives a warm callback without passing it to pairing', async () => {
    await mountActiveProfileA()
    await act(async () => seams.linkListener!({ url: link }))
    await waitFor(() => expect(seams.activeContext?.bearer).toBe('cloud-token'))
    expect(seams.hostedRedeem).toHaveBeenCalledTimes(1)
    expect(seams.parsePairing).not.toHaveBeenCalled()
  })
  it('never saves a late hosted session after a newer pairing link', async () => {
    let resolve!: (value: { server: string; token: string }) => void
    seams.hostedRedeem.mockReturnValue(
      new Promise((r) => {
        resolve = r
      }),
    )
    await mountActiveProfileA()
    await act(async () => seams.linkListener!({ url: link }))
    await waitFor(() => expect(seams.hostedRedeem).toHaveBeenCalled())
    await act(async () => seams.linkListener!({ url: PAIRING_LINK }))
    await act(async () => resolve({ server: 'https://cloud.example', token: 'cloud-token' }))
    expect([...seams.credentials.values()]).not.toContain('cloud-token')
    expect(seams.hostedCancel).toHaveBeenCalled()
    expect(seams.logout).toHaveBeenCalledWith('https://cloud.example', 'cloud-token', undefined)
  })
  it('keeps existing credentials when redemption is refused', async () => {
    seams.hostedRedeem.mockRejectedValue(new Error('expired'))
    await mountActiveProfileA()
    await act(async () => seams.linkListener!({ url: link }))
    await screen.findByText('Could not finish sign-in. Start sign-in again.')
    expect(seams.credentials.get('profile-a')).toBe('token-a')
    expect(seams.setCredential).not.toHaveBeenCalled()
  })
  it('refuses an account without workspace membership before storing its bearer', async () => {
    seams.authStatus.mockResolvedValue({
      authed: false,
      needsAuth: true,
      userId: null,
      capabilities: accountCapabilities,
      denied: 'not_workspace_member',
    })
    seams.getInitialUrl.mockResolvedValue(link)
    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )
    await screen.findByText('This account is not a member of this workspace.')
    expect(screen.queryByText('Could not finish sign-in. Start sign-in again.')).toBeNull()
    expect(screen.getByRole('button', { name: 'Use another account' })).toBeTruthy()
    expect(seams.setCredential).not.toHaveBeenCalled()
    expect(seams.logout).toHaveBeenCalledWith('https://cloud.example', 'cloud-token', 'ws_cloud')
    expect([...seams.credentials.values()]).not.toContain('cloud-token')
    expect(seams.credentials.has('profile-a')).toBe(true)
  })
})

it('ignores duplicate OS delivery after a hosted callback succeeds', async () => {
  const link = `podium://signed-in?code=hoff_${'B'.repeat(27)}&challenge=${'a'.repeat(64)}`
  await mountActiveProfileA()
  await act(async () => seams.linkListener!({ url: link }))
  await waitFor(() => expect(seams.activeContext?.bearer).toBe('cloud-token'))
  await act(async () => seams.linkListener!({ url: link }))
  expect(seams.hostedRedeem).toHaveBeenCalledTimes(1)
  expect(seams.activeContext?.bearer).toBe('cloud-token')
  expect(screen.queryByText('Welcome to Podium')).toBeNull()
})

describe.each([
  'button',
  'Return',
] as const)('pairing links in the address field with %s', (action) => {
  function submit() {
    if (action === 'Return') {
      fireEvent.keyDown(screen.getByPlaceholderText('https://podium.example'), { key: 'Enter' })
    } else {
      fireEvent.click(screen.getByLabelText('Check server'))
    }
  }

  async function openManualEntry() {
    seams.durableProfiles = { activeProfileId: null, profiles: [] }
    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )
    fireEvent.click(await screen.findByLabelText('Enter server address'))
  }

  it('pairs from a pasted pairing link instead of refusing it as a non-origin', async () => {
    await openManualEntry()
    let finishCheck!: (result: ReturnType<typeof successfulPreflight>) => void
    seams.preflight.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishCheck = resolve
        }),
    )
    const pasted = `https://pair.example/mobile#pair=${PAIRING_SECRET}`
    fireEvent.change(screen.getByPlaceholderText('https://podium.example'), {
      target: { value: ` ${pasted} ` },
    })
    act(() => {
      submit()
      submit()
    })
    expect(seams.preflight).toHaveBeenCalledExactlyOnceWith('https://pair.example', undefined)
    expect(seams.parsePairing).toHaveBeenCalledWith(pasted)
    expect(seams.parsePairing).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Checking server and transport…')).toBeTruthy()
    expect(screen.queryByText(/origin only/)).toBeNull()
    await act(async () => finishCheck(successfulPreflight('https://pair.example')))
    expect(await screen.findByRole('button', { name: 'Request approval' })).toBeTruthy()
  })

  it('shows why a pasted link is invalid and stays on the address step', async () => {
    await openManualEntry()
    seams.parsePairing.mockImplementationOnce(() => {
      throw new Error('This pairing code has expired. Create a new code on your computer.')
    })
    fireEvent.change(screen.getByPlaceholderText('https://podium.example'), {
      target: { value: PAIRING_LINK },
    })
    submit()
    expect(await screen.findByText(/This pairing code has expired/)).toBeTruthy()
    expect(screen.getByPlaceholderText('https://podium.example')).toBeTruthy()
    expect(seams.preflight).not.toHaveBeenCalled()

    submit()
    expect(await screen.findByRole('button', { name: 'Request approval' })).toBeTruthy()
    expect(screen.queryByText(/This pairing code has expired/)).toBeNull()
  })
})

describe('pairing links on a fresh install (POD-2364)', () => {
  async function mountWelcome() {
    seams.durableProfiles = { activeProfileId: null, profiles: [] }
    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )
    await screen.findByLabelText('Enter server address')
  }

  it('checks the server a warm pairing link names while the welcome screen is up', async () => {
    await mountWelcome()
    act(() => {
      seams.linkListener?.({ url: PAIRING_LINK })
    })
    await waitFor(() =>
      expect(seams.preflight.mock.calls.map(([origin]) => origin)).toContain(
        'https://pair.example',
      ),
    )
    expect(seams.parsePairing).toHaveBeenCalledWith(PAIRING_LINK)
  })

  it('shows why a warm pairing link was refused', async () => {
    await mountWelcome()
    seams.parsePairing.mockImplementationOnce(() => {
      throw new Error('This is not a valid Podium app link.')
    })
    act(() => {
      seams.linkListener?.({ url: PAIRING_LINK })
    })
    expect(await screen.findByText('This is not a valid Podium app link.')).toBeTruthy()
  })

  it('shows why the linked server could not be reached', async () => {
    await mountWelcome()
    seams.preflight.mockResolvedValueOnce({
      ok: false,
      kind: 'unreachable',
      transport: 'trusted-https',
      title: 'Server unreachable',
      detail: 'Check the address.',
    })
    act(() => {
      seams.linkListener?.({ url: PAIRING_LINK })
    })
    expect(await screen.findByText(/Server unreachable/)).toBeTruthy()
  })
})

describe('repeated pairing link refusals', () => {
  it('shows the same refusal again after the person moved on', async () => {
    seams.durableProfiles = { activeProfileId: null, profiles: [] }
    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )
    await screen.findByLabelText('Enter server address')
    seams.parsePairing.mockImplementation(() => {
      throw new Error('This is not a valid Podium app link.')
    })
    act(() => {
      seams.linkListener?.({ url: PAIRING_LINK })
    })
    expect(await screen.findByText('This is not a valid Podium app link.')).toBeTruthy()
    // A server check clears the error; the same bad link arriving later must
    // show it again rather than being dropped as an unchanged value.
    fireEvent.click(screen.getByLabelText('Enter server address'))
    fireEvent.change(screen.getByPlaceholderText('https://podium.example'), {
      target: { value: 'https://b.example' },
    })
    fireEvent.click(screen.getByLabelText('Check server'))
    await waitFor(() =>
      expect(screen.queryByText('This is not a valid Podium app link.')).toBeNull(),
    )
    act(() => {
      seams.linkListener?.({ url: `${PAIRING_LINK}&again=1` })
    })
    expect(await screen.findByText('This is not a valid Podium app link.')).toBeTruthy()
  })
})

describe('non-pairing app links (POD-2364)', () => {
  it('never opens pairing setup for an ordinary app link', async () => {
    await mountActiveProfileA()
    act(() => {
      seams.linkListener?.({ url: 'podium:///settings' })
    })
    await waitFor(() => expect(seams.activeContext?.profile.id).toBe('profile-a'))
    expect(seams.parsePairing).not.toHaveBeenCalled()
    expect(screen.queryByLabelText('Enter server address')).toBeNull()
    expect(screen.queryByLabelText('Scan pairing code')).toBeNull()
  })
})

/**
 * A replace at the root remounts the root layout, this gate included: on the
 * Android emulator a cold pairing link opened setup and lost it 50 ms later,
 * and no pairing request reached the server (POD-6913). The router never holds
 * a pairing link (app/+native-intent.ts), so the gate must not move it.
 */
describe('a pairing link leaves the router alone (POD-6913)', () => {
  it('opens setup from a cold pairing link without a router replace', async () => {
    seams.router.replace.mockClear()
    seams.getInitialUrl.mockResolvedValue(PAIRING_LINK)
    render(
      <ServerProfileGate>
        <ProfileProbe />
      </ServerProfileGate>,
    )
    await screen.findByLabelText('Cancel server setup')
    expect(seams.parsePairing).toHaveBeenCalledWith(PAIRING_LINK)
    expect(seams.router.replace).not.toHaveBeenCalled()
  })

  it('opens setup from a warm pairing link without a router replace', async () => {
    await mountActiveProfileA()
    seams.router.replace.mockClear()
    act(() => {
      seams.linkListener?.({ url: PAIRING_LINK })
    })
    await screen.findByLabelText('Cancel server setup')
    expect(seams.router.replace).not.toHaveBeenCalled()
  })
})
