import { ServerCapabilitiesContext } from '@podium/client-core/react/server-capabilities'
import { cloudServer } from '@/test-support/auth-capabilities'
import '@/test-support/mock-request-pool.test.fixture'
import type {
  DeviceSignInView,
  MobilePairStartResponse,
  MobilePairStatusResponse,
} from '@podium/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { observable, runInAction } from 'mobx'
import { toast } from 'sonner'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createMobilePairingApi,
  type MobilePairingApi,
  mobileServerUrl,
  PhonePairingFlow,
  SignedInDevicesSection,
} from './connected-devices'

function ConnectedDevicesSection({
  api,
  onOpenAccess,
}: {
  api: MobilePairingApi
  onOpenAccess?: () => void
}) {
  return (
    <>
      <PhonePairingFlow api={api} onOpenAccess={onOpenAccess} />
      <SignedInDevicesSection api={api} />
    </>
  )
}

const sync = observable({ unsyncedChangeCount: 0 as number | null })
vi.mock('../readers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../readers')>()),
  useSettingsUnsyncedChangeCount: () => sync.unsyncedChangeCount,
}))

vi.mock('qrcode.react', () => ({
  QRCodeSVG: ({ value }: { value: string }) => <span data-testid="pairing-qr" data-value={value} />,
}))

afterEach(() => {
  cleanup()
  sync.unsyncedChangeCount = 0
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const HTTPS_TRANSPORT = {
  grade: 'https',
  title: 'Server says HTTPS is ready',
  guidance: 'Use this exact server-provided HTTPS guidance.',
} as const

function pairStart(overrides: Partial<Extract<MobilePairStartResponse, { mode: 'pair' }>> = {}) {
  const fixture = {
    mode: 'pair',
    pairingId: 'request-safe-id',
    envelope: 'ephemeral-envelope',
    pairingUrl: 'https://canonical.example/mobile#pair=ephemeral-envelope',
    canonicalOrigin: 'https://canonical.example',
    transport: HTTPS_TRANSPORT,
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    instanceId: 'podium-instance',
    ...overrides,
  } satisfies MobilePairStartResponse
  return fixture
}

function openStart(overrides: Partial<Extract<MobilePairStartResponse, { mode: 'open' }>> = {}) {
  const fixture = {
    mode: 'open',
    mobileUrl: 'http://open.example/mobile',
    canonicalOrigin: 'http://open.example',
    transport: {
      grade: 'insecure',
      title: 'Open server on HTTP',
      guidance: 'This URL is allowed only because the server has no login.',
    },
    instanceId: 'open-instance',
    ...overrides,
  } satisfies MobilePairStartResponse
  return fixture
}

function pendingStatus(): MobilePairStatusResponse {
  return {
    state: 'pending',
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
  } satisfies MobilePairStatusResponse
}

function claimedStatus(): MobilePairStatusResponse {
  return {
    state: 'claimed',
    deviceId: 'device-safe-id',
    deviceName: 'Sam’s iPhone',
    platform: 'ios',
    delivery: 'native',
    phrase: ['velvet', 'orbit', 'pine'],
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
  } satisfies MobilePairStatusResponse
}

function mobileSession(overrides: Partial<DeviceSignInView> = {}): DeviceSignInView {
  return {
    id: 'a'.repeat(24),
    kind: 'phone',
    deviceName: 'Travel phone',
    platform: 'android',
    lastSeenAt: new Date(Date.now() - 60_000).toISOString(),
    createdAt: new Date(Date.now() - 86_400_000).toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    current: false,
    ...overrides,
  }
}

function pairingApi(start: MobilePairStartResponse = pairStart()): MobilePairingApi {
  return {
    auth: {
      mobilePairingStart: { mutate: vi.fn().mockResolvedValue(start) },
      mobilePairingStatus: { query: vi.fn().mockResolvedValue(pendingStatus()) },
      mobilePairingApprove: { mutate: vi.fn().mockResolvedValue({ ok: true }) },
      mobilePairingDeny: { mutate: vi.fn().mockResolvedValue({ ok: true }) },
      mobileSessions: { query: vi.fn().mockResolvedValue([]) },
      revokeMobileSession: { mutate: vi.fn().mockResolvedValue({ ok: true }) },
    },
  } satisfies MobilePairingApi
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

it('counts pairing seconds and expires between polling ticks', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(100_000)
  const api = pairingApi(pairStart({ expiresAt: new Date(102_250).toISOString() }))
  const view = render(<ConnectedDevicesSection api={api} />)
  await act(async () => {})
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pair a phone' }))
  })
  expect(screen.getByText('Expires in 3s')).toBeTruthy()
  act(() => vi.advanceTimersByTime(999))
  expect(screen.getByText('Expires in 3s')).toBeTruthy()
  act(() => vi.advanceTimersByTime(1))
  expect(screen.getByText('Expires in 2s')).toBeTruthy()
  await act(async () => {
    vi.advanceTimersByTime(1_250)
  })
  expect(screen.getByText('Pairing code expired')).toBeTruthy()
  expect(screen.queryByTestId('pairing-qr')).toBeNull()
  view.unmount()
  expect(vi.getTimerCount()).toBe(0)
})

describe('mobile pairing REST adapter', () => {
  it('parses the current start contract and binds the reviewed REST paths', async () => {
    const start = pairStart()
    const sessions = [mobileSession()]
    const responses = [start, pendingStatus(), { signIns: sessions }, { ok: true }]
    const fetchMock = vi
      .fn()
      .mockImplementation(() => Promise.resolve(jsonResponse(responses.shift())))
    vi.stubGlobal('fetch', fetchMock)
    const api = createMobilePairingApi('https://podium.example')

    await api.auth.mobilePairingStart.mutate()
    await api.auth.mobilePairingStatus.query({ pairingId: start.pairingId })
    await api.auth.mobileSessions.query()
    await api.auth.revokeMobileSession.mutate({ id: sessions[0]!.id })

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://podium.example/auth/mobile-pair/start',
      'https://podium.example/auth/mobile-pair/status',
      'https://podium.example/auth/client-sessions',
      'https://podium.example/auth/client-sessions/revoke',
    ])
    for (const [, init] of fetchMock.mock.calls) {
      expect(init?.credentials).toBe('include')
      expect(init?.referrerPolicy).toBe('no-referrer')
    }
  })

  it('refuses a list with an invalid public revocation id', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({
          signIns: [mobileSession({ id: '' }), mobileSession({ id: 'b'.repeat(24) })],
        }),
      ),
    )

    await expect(
      createMobilePairingApi('https://podium.example').auth.mobileSessions.query(),
    ).rejects.toThrow()
  })
})

describe('ConnectedDevicesSection', () => {
  it('hosted phone pairing does not direct members to network settings', async () => {
    render(
      <ServerCapabilitiesContext.Provider value={cloudServer}>
        <ConnectedDevicesSection api={pairingApi(openStart())} onOpenAccess={vi.fn()} />
      </ServerCapabilitiesContext.Provider>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Pair a phone' }))
    expect(await screen.findByText(/pairing is temporarily unavailable/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Open Access settings' })).toBeNull()
  })

  it('uses the server canonical origin and readiness for the credential QR', async () => {
    const api = pairingApi()
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })

    render(<ConnectedDevicesSection api={api} />)
    fireEvent.click(screen.getByRole('button', { name: 'Pair a phone' }))

    const qr = await screen.findByTestId('pairing-qr')
    expect(qr.getAttribute('data-value')).toBe(
      'https://canonical.example/mobile#pair=ephemeral-envelope',
    )

    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }))
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        'https://canonical.example/mobile#pair=ephemeral-envelope',
      ),
    )
    expect(await screen.findByText(/temporary pairing secret copied/i)).toBeTruthy()
  })

  it('links to Access instead of rendering an HTTP pairing QR, including open mode', async () => {
    const api = pairingApi(openStart())
    const onOpenAccess = vi.fn()
    render(<ConnectedDevicesSection api={api} onOpenAccess={onOpenAccess} />)
    fireEvent.click(screen.getByRole('button', { name: 'Pair a phone' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Open Access settings' }))
    expect(onOpenAccess).toHaveBeenCalledOnce()
    expect(screen.queryByTestId('pairing-qr')).toBeNull()
    expect(api.auth.mobilePairingStatus.query).not.toHaveBeenCalled()
  })

  it('shows the requesting device, accessible phrase, announcement, and focus', async () => {
    const api = pairingApi()
    vi.mocked(api.auth.mobilePairingStatus.query).mockResolvedValue(claimedStatus())

    render(<ConnectedDevicesSection api={api} />)
    fireEvent.click(screen.getByRole('button', { name: 'Pair a phone' }))

    expect(await screen.findByText('Sam’s iPhone wants to connect')).toBeTruthy()
    expect(
      screen.getByRole('group', { name: 'Verification phrase: velvet orbit pine' }),
    ).toBeTruthy()
    expect(
      screen.getByText(/Sam’s iPhone wants to connect. Verification phrase: velvet orbit pine./),
    ).toBeTruthy()
    const flowRegion = screen.getByRole('region', { name: 'Phone pairing status' })
    await waitFor(() => expect(document.activeElement).toBe(flowRegion))

    fireEvent.click(screen.getByRole('button', { name: 'Approve phone' }))
    expect(await screen.findByText('Phone approved')).toBeTruthy()
    expect(api.auth.mobilePairingApprove.mutate).toHaveBeenCalledWith({
      pairingId: 'request-safe-id',
    })
  })

  it('keeps polling a claimed grant and recovers from expiry or restart', async () => {
    const api = pairingApi()
    vi.mocked(api.auth.mobilePairingStatus.query)
      .mockResolvedValueOnce(claimedStatus())
      .mockResolvedValue({ state: 'expired' } satisfies MobilePairStatusResponse)

    render(<ConnectedDevicesSection api={api} />)
    fireEvent.click(screen.getByRole('button', { name: 'Pair a phone' }))

    expect(await screen.findByText('Pairing code expired')).toBeTruthy()
    expect(screen.getByText(/timed out or been cleared by a server restart/i)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Create a new code' })).toBeTruthy()
  })

  it('clears the temporary link from local UI state after a phone claims it', async () => {
    const api = pairingApi()
    vi.mocked(api.auth.mobilePairingStatus.query).mockResolvedValue(claimedStatus())

    render(<ConnectedDevicesSection api={api} />)
    fireEvent.click(screen.getByRole('button', { name: 'Pair a phone' }))

    expect(await screen.findByText('Sam’s iPhone wants to connect')).toBeTruthy()
    expect(screen.queryByTestId('pairing-qr')).toBeNull()
    expect(screen.queryByText(/ephemeral-envelope/)).toBeNull()
  })

  it.each([
    [409, /Set the address this phone can reach/],
    [400, /works only over trusted HTTPS/],
    [401, /sign-in is no longer authorized/],
  ] as const)('maps start HTTP %s to safe actionable copy', async (status, expected) => {
    const openNetwork = vi.fn()
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.endsWith('/auth/client-sessions'))
        return Promise.resolve(jsonResponse({ signIns: [] }))
      return Promise.resolve(jsonResponse({ error: 'pairCode=do-not-render-this' }, status))
    })
    vi.stubGlobal('fetch', fetchMock)

    render(
      <ConnectedDevicesSection
        api={createMobilePairingApi('https://podium.example')}
        onOpenAccess={openNetwork}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Pair a phone' }))

    expect(await screen.findByText(expected)).toBeTruthy()
    expect(screen.getAllByText(expected)).toHaveLength(1)
    expect(screen.queryByText(/do-not-render-this/i)).toBeNull()
    if (status === 400 || status === 409) {
      expect(screen.queryByRole('button', { name: /new code|try again/i })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Open Access settings' }))
      expect(openNetwork).toHaveBeenCalledOnce()
    } else {
      expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Open Access settings' })).toBeNull()
    }
  })

  it('distinguishes a network failure without reflecting arbitrary error text', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.endsWith('/auth/client-sessions')) {
        return Promise.resolve(jsonResponse({ signIns: [] }))
      }
      return Promise.reject(new TypeError('pairCode=do-not-render-this'))
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<ConnectedDevicesSection api={createMobilePairingApi('https://podium.example')} />)
    fireEvent.click(screen.getByRole('button', { name: 'Pair a phone' }))

    expect(await screen.findByText(/Couldn’t reach this server/)).toBeTruthy()
    expect(screen.getAllByText(/Couldn’t reach this server/)).toHaveLength(1)
    expect(screen.queryByText(/do-not-render-this/i)).toBeNull()
  })

  it('classifies malformed server URLs as invalid responses, not network failures', async () => {
    const api = pairingApi(
      pairStart({
        pairingUrl: 'not a URL',
      }),
    )

    render(<ConnectedDevicesSection api={api} />)
    fireEvent.click(screen.getByRole('button', { name: 'Pair a phone' }))

    expect(await screen.findByText(/unexpected pairing response/i)).toBeTruthy()
    expect(screen.queryByText(/Couldn’t reach this server/)).toBeNull()
  })

  it('refuses a credential-bearing HTTP QR even when the typed payload is otherwise complete', async () => {
    const api = pairingApi(
      pairStart({
        pairingUrl: 'http://canonical.example/mobile#pair=ephemeral-envelope',
      }),
    )

    render(<ConnectedDevicesSection api={api} />)
    fireEvent.click(screen.getByRole('button', { name: 'Pair a phone' }))

    expect(await screen.findByText(/unexpected pairing response/i)).toBeTruthy()
    expect(screen.queryByTestId('pairing-qr')).toBeNull()
  })

  it('reports a successful open-tab request without weakening noopener', async () => {
    const open = vi.fn().mockReturnValue(null)
    vi.stubGlobal('open', open)
    render(
      <ConnectedDevicesSection
        api={pairingApi(
          openStart({
            mobileUrl: 'https://open.example/mobile',
            canonicalOrigin: 'https://open.example',
            transport: HTTPS_TRANSPORT,
          }),
        )}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Pair a phone' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Open on this device' }))

    expect(open).toHaveBeenCalledWith(
      'https://open.example/mobile',
      '_blank',
      'noopener,noreferrer',
    )
    expect(screen.getByText('Opened the mobile page in a new tab.')).toBeTruthy()
  })

  it('cancels explicitly and visibly cancels an active grant on exit', async () => {
    const explicitApi = pairingApi()
    const { unmount } = render(<ConnectedDevicesSection api={explicitApi} />)
    fireEvent.click(screen.getByRole('button', { name: 'Pair a phone' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel code' }))
    expect(await screen.findByText('Pairing code cancelled')).toBeTruthy()
    expect(explicitApi.auth.mobilePairingDeny.mutate).toHaveBeenCalledWith({
      pairingId: 'request-safe-id',
    })
    unmount()

    const cancellationNotice = vi.spyOn(toast, 'success')
    const exitApi = pairingApi()
    const mounted = render(<ConnectedDevicesSection api={exitApi} />)
    fireEvent.click(screen.getByRole('button', { name: 'Pair a phone' }))
    await screen.findByTestId('pairing-qr')
    mounted.unmount()
    expect(exitApi.auth.mobilePairingDeny.mutate).toHaveBeenCalledWith({
      pairingId: 'request-safe-id',
    })
    await waitFor(() =>
      expect(cancellationNotice).toHaveBeenCalledWith('Pairing code cancelled.', expect.anything()),
    )
  })

  it('marks this device and signs it out immediately when there are no unsynced changes', async () => {
    const api = pairingApi()
    vi.mocked(api.auth.mobileSessions.query).mockResolvedValue([
      mobileSession({ current: true, deviceName: 'This browser' }),
    ])
    render(<ConnectedDevicesSection api={api} />)
    expect(await screen.findByText('This browser')).toBeTruthy()
    expect(screen.getByText('This device')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() =>
      expect(api.auth.revokeMobileSession.mutate).toHaveBeenCalledWith({ id: 'a'.repeat(24) }),
    )
  })

  it.each([
    'browser',
    'desktop',
    'phone',
  ] as const)('names linked client apps only in a browser confirmation (%s)', async (kind) => {
    const api = pairingApi()
    vi.mocked(api.auth.mobileSessions.query).mockResolvedValue([
      mobileSession({ kind, current: true, deviceName: 'Current client app' }),
    ])
    sync.unsyncedChangeCount = 1
    render(<SignedInDevicesSection api={api} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }))
    const confirmation = screen.getByRole('form', { name: 'Sign out anyway' })
    const warning = 'Also signs out the desktop app and phones you signed in from this browser.'
    if (kind === 'browser') expect(confirmation.textContent).toContain(warning)
    else expect(confirmation.textContent).not.toContain(warning)
    expect(api.auth.revokeMobileSession.mutate).not.toHaveBeenCalled()
  })

  it('guards current-device revocation with the sign-out warning without blocking other devices', async () => {
    const api = pairingApi()
    const currentId = 'c'.repeat(24)
    vi.mocked(api.auth.mobileSessions.query).mockResolvedValue([
      mobileSession({ id: currentId, current: true, deviceName: 'This browser' }),
      mobileSession(),
    ])
    sync.unsyncedChangeCount = 2
    render(<ConnectedDevicesSection api={api} />)
    await screen.findByText('This browser')
    fireEvent.click(screen.getAllByRole('button', { name: 'Sign out' })[0] as HTMLButtonElement)
    expect(screen.getByText('2 changes in this client app haven’t synced yet')).toBeTruthy()
    expect(api.auth.revokeMobileSession.mutate).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(api.auth.revokeMobileSession.mutate).not.toHaveBeenCalled()

    act(() =>
      runInAction(() => {
        sync.unsyncedChangeCount = null
      }),
    )
    const [current, other] = screen.getAllByRole<HTMLButtonElement>('button', { name: 'Sign out' })
    if (!current || !other) throw new Error('Expected both device controls')
    expect(current.disabled).toBe(true)
    expect(other.disabled).toBe(false)
    fireEvent.click(current)
    expect(screen.queryByRole('form', { name: 'Sign out anyway' })).toBeNull()
    fireEvent.click(other)
    await waitFor(() =>
      expect(api.auth.revokeMobileSession.mutate).toHaveBeenCalledWith({
        id: 'a'.repeat(24),
      }),
    )
    await waitFor(() => expect(screen.queryByText('Travel phone')).toBeNull())

    act(() =>
      runInAction(() => {
        sync.unsyncedChangeCount = 1
      }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(screen.getByText('1 change in this client app hasn’t synced yet')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Sign out anyway' }))
    await waitFor(() =>
      expect(api.auth.revokeMobileSession.mutate).toHaveBeenLastCalledWith({
        id: currentId,
      }),
    )
    expect(api.auth.revokeMobileSession.mutate).toHaveBeenCalledTimes(2)
  })

  it('cancels a code minted after the pairing takeover has already closed', async () => {
    const api = pairingApi()
    let finish: ((answer: MobilePairStartResponse) => void) | undefined
    vi.mocked(api.auth.mobilePairingStart.mutate).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve
      }),
    )
    const view = render(<PhonePairingFlow api={api} autoStart />)
    await act(async () => {})
    view.unmount()
    await act(async () => {
      finish?.(pairStart())
    })
    expect(api.auth.mobilePairingDeny.mutate).toHaveBeenCalledWith({ pairingId: 'request-safe-id' })
  })

  it('ignores a stale session load after a newer request has settled', async () => {
    let resolveStale: ((sessions: DeviceSignInView[]) => void) | undefined
    const staleApi = pairingApi()
    vi.mocked(staleApi.auth.mobileSessions.query).mockReturnValue(
      new Promise((resolve) => {
        resolveStale = resolve
      }),
    )
    const currentApi = pairingApi()
    vi.mocked(currentApi.auth.mobileSessions.query).mockResolvedValue([])

    const view = render(<ConnectedDevicesSection api={staleApi} />)
    view.rerender(<ConnectedDevicesSection api={currentApi} />)
    expect(await screen.findByText('No devices are signed in to your account.')).toBeTruthy()

    await act(async () => {
      resolveStale?.([mobileSession()])
      await Promise.resolve()
    })
    expect(screen.queryByText('Travel phone')).toBeNull()
  })

  it('lists browser and desktop sign-ins beside phones, this device first (POD-6701)', async () => {
    const api = pairingApi()
    const laptopId = 'c'.repeat(24)
    vi.mocked(api.auth.mobileSessions.query).mockResolvedValue([
      mobileSession({
        id: laptopId,
        kind: 'browser',
        deviceName: 'Firefox on Linux',
        platform: 'linux',
        current: true,
      }),
      mobileSession({
        id: 'd'.repeat(24),
        kind: 'desktop',
        deviceName: 'Podium desktop on macOS',
        platform: 'macos',
      }),
      mobileSession(),
    ])

    render(<ConnectedDevicesSection api={api} />)
    expect(await screen.findByText('Firefox on Linux')).toBeTruthy()
    expect(screen.getByText(/Browser · Linux/)).toBeTruthy()
    expect(screen.getByText('Podium desktop on macOS')).toBeTruthy()
    expect(screen.getByText(/Desktop app · macOS/)).toBeTruthy()
    expect(screen.getByText(/Phone · Android/)).toBeTruthy()
    expect(screen.getAllByRole('button', { name: 'Sign out' })).toHaveLength(3)
    fireEvent.click(screen.getAllByRole('button', { name: 'Sign out' })[0]!)
    await waitFor(() =>
      expect(api.auth.revokeMobileSession.mutate).toHaveBeenCalledWith({ id: laptopId }),
    )
  })

  it('remotely revokes only the selected device', async () => {
    const api = pairingApi()
    const travelId = 'a'.repeat(24)
    const workId = 'b'.repeat(24)
    vi.mocked(api.auth.mobileSessions.query).mockResolvedValue([
      mobileSession({ id: travelId }),
      mobileSession({
        id: workId,
        deviceName: 'Work phone',
        platform: 'ios',
        current: false,
      }),
    ])

    render(<ConnectedDevicesSection api={api} />)
    expect(await screen.findByText('Travel phone')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: 'Sign out' })[0]!)

    await waitFor(() => expect(screen.queryByText('Travel phone')).toBeNull())
    expect(screen.getByText('Work phone')).toBeTruthy()
    expect(api.auth.revokeMobileSession.mutate).toHaveBeenCalledWith({ id: travelId })
  })
})

describe('mobileServerUrl', () => {
  it('keeps open mode URL-only even if the input carried navigation state', () => {
    expect(mobileServerUrl('https://podium.example?source=test#old')).toBe(
      'https://podium.example/mobile',
    )
  })
})
