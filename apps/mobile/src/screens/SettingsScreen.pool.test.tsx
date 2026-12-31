import { storeStats } from '@podium/client-core/perf'
import { asClientPrincipal } from '@podium/client-core/principal'
import { StoreProvider, useClientRuntime } from '@podium/client-core/react'
import {
  legacyServerCapabilities,
  ServerCapabilitiesContext,
} from '@podium/client-core/react/server-capabilities'
import { createMemoryRouterWindow } from '@podium/client-core/router'
import type { ClientRuntime } from '@podium/client-core/runtime-root'
import type { MobxPool } from '@podium/client-graph'
import { settingsView } from '@podium/client-graph/settings-views'
import type { HostMetricsWire } from '@podium/model'
import { asUserId } from '@podium/model'
import type { DeviceSignInView } from '@podium/protocol'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { type ReactNode, useEffect, useState } from 'react'
import { Alert, Platform } from 'react-native'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { referenceState } from '../../../../tests/worklist/diagnostics/reference-state'
import { insideReader, measureWork } from '../../../../tests/worklist/harness/src/work-meter'
import { createHeaderFixture } from '../../../web/test/header-fixture'
import type { AuthStatus } from '../client/auth'
import { AuthStatusContext } from '../client/auth-context'
import { markFirstRoute } from '../client/first-route'
import type { MobilePool } from '../client/mobile-pool'
import { accountCapabilities, cloudServer } from '../test-support/auth-capabilities'

const seams = vi.hoisted(() => ({
  host: undefined as MobilePool | undefined,
  logout: vi.fn(async () => {}),
  erase: vi.fn(async () => {}),
  credential: vi.fn(async () => {}),
  add: vi.fn(),
  rename: vi.fn(async () => {}),
  remove: vi.fn(async () => {}),
  switch: vi.fn(async () => {}),
  back: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
  devices: [] as DeviceSignInView[],
  reloadDevices: () => {},
  readDevices: vi.fn(),
  revoke: vi.fn(async (_origin: string, _bearer: string | null, _id: string) => {}),
}))
vi.mock('../client/mobile-pool', async (importOriginal) => {
  const real = await importOriginal<typeof import('../client/mobile-pool')>()
  return {
    ...real,
    useMobilePool: () => seams.host!.host.usePool(),
    useMobilePoolProjection: <T,>(...args: Parameters<MobilePool['host']['usePoolProjection']>) =>
      seams.host!.host.usePoolProjection(...args) as T,
  }
})
vi.mock('expo-router', () => ({
  useRouter: () => ({ back: seams.back, replace: seams.replace, push: seams.push }),
  useFocusEffect: (effect: () => void | (() => void)) => useEffect(effect, [effect]),
}))
vi.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  impactAsync: async () => {},
}))
vi.mock('expo-clipboard', () => ({
  setStringAsync: async () => {},
  getStringAsync: async () => '',
  isPasteButtonAvailable: false,
  ClipboardPasteButton: () => null,
}))
vi.mock('../client/auth', () => ({ logout: seams.logout }))
vi.mock('../client/shell', () => ({ useMobileShell: () => ({ eraseLocalData: seams.erase }) }))
vi.mock('../client/ServerProfileGate', () => ({
  useServerProfile: () => ({
    profile: {
      id: 'phone',
      name: 'Phone',
      httpOrigin: 'http://offline.invalid',
      workspaceId: 'workspace',
    },
    profiles: [
      { id: 'phone', name: 'Phone', httpOrigin: 'http://offline.invalid', transport: 'https' },
      {
        id: 'other',
        name: 'Other server',
        httpOrigin: 'https://other.invalid',
        transport: 'https',
      },
    ],
    bearer: 'synthetic-credential',
    isEphemeralOverride: false,
    beginAddServer: seams.add,
    switchProfile: seams.switch,
    renameProfile: seams.rename,
    removeProfile: seams.remove,
    updateCredential: seams.credential,
  }),
}))
vi.mock('../client/connected-devices-api', () => ({
  readConnectedDevices: async () => {
    seams.readDevices()
    return seams.devices
  },
  revokeConnectedDevice: seams.revoke,
}))
vi.mock('../client/connected-devices', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../client/connected-devices')>()),
  useConnectedDevices: () => {
    const feed = awaitedDevicesHook()
    seams.reloadDevices = feed.reload
    return feed
  },
}))
// Obtain the real focus-owned feed while retaining its reload seam for the probe.
const { useConnectedDevices: awaitedDevicesHook } = await vi.importActual<
  typeof import('../client/connected-devices')
>('../client/connected-devices')
vi.mock('../lib/build-stamp', () => ({
  useBuildStamp: () => ({ text: 'synthetic.invalid\nserver 1 · app 1', reload() {} }),
}))
vi.mock('../hooks/useContentBottomInset', () => ({ useContentBottomInset: () => 0 }))
vi.mock('../components/Screen', () => ({
  Screen: ({ children, onBack }: { children: ReactNode; onBack: () => void }) => (
    <div>
      <button type="button" onClick={onBack}>
        Done
      </button>
      {children}
    </div>
  ),
}))
vi.mock('../components/Icon', () => ({ Icon: () => null }))
const {
  SettingsScreen,
  SettingsDevicesScreen,
  SettingsMachinesScreen,
  SettingsServersScreen,
  SettingsVersionScreen,
} = await import('./SettingsScreen')
const { SettingsOpening } = await import('./settings-opening')
const { createMobilePool, useMobilePool } = await import('../client/mobile-pool')

beforeEach(() => {
  // This settings fixture opens after launch and does not mount LaunchBoundary.
  markFirstRoute()
  vi.clearAllMocks()
  seams.devices = []
  ;(Platform as { OS: string }).OS = 'ios'
})
afterEach(() => {
  cleanup()
  ;(Platform as { OS: string }).OS = 'web'
  storeStats.enable(false)
  storeStats.reset()
  vi.restoreAllMocks()
})

async function mount(
  count = 8,
  scale?: number,
  status: AuthStatus | null = null,
  server = legacyServerCapabilities,
) {
  seams.host = createMobilePool(false)
  const data = createHeaderFixture(count, count),
    errors: string[] = [],
    seen: unknown[] = []
  const scaledMachines = scale
    ? Array.from({ length: 16 * scale }, (_, i) => ({
        id: `host-${String(i).padStart(4, '0')}`,
        name: `Host ${i + 1}`,
        hostname: `host-${i}`,
        online: true,
        lastSeenAt: '2026-10-06T10:00:00Z',
      }))
    : null
  // Machines are records; online is the live condition (POD-6644).
  if (scaledMachines) data.putMachinesAndRepos({ machines: scaledMachines })
  // Include archived, deleted and draft rows in the count, and resume twins in
  // the session summary; count parity must not inherit worklist filtering.
  const issue = data.records.get('issueProjection:synthetic-0')!
  data.records.set('issueProjection:synthetic-0', {
    ...issue,
    value: {
      ...(issue.value as object),
      archived: true,
      deletedAt: '2026-10-01',
      isDraftVessel: true,
    },
  })
  const twin = data.records.get('session:synthetic-session-0')!
  data.records.set('session:synthetic-session-0', {
    ...twin,
    value: {
      ...(twin.value as object),
      status: 'exited',
      stoppedAt: '2026-10-01T00:00:00Z',
      resume: { kind: 'codex.thread', value: 'synthetic-twin' },
    },
  })
  const newer = data.records.get('session:synthetic-session-1')!
  data.records.set('session:synthetic-session-1', {
    ...newer,
    value: {
      ...(newer.value as object),
      resume: { kind: 'codex.thread', value: 'synthetic-twin' },
    },
  })
  let runtime!: ClientRuntime
  let show!: (shown: boolean) => void
  function Surface() {
    runtime = useClientRuntime() as ClientRuntime
    const [shown, setShown] = useState(true)
    show = setShown
    seen.push(useMobilePool())
    return shown ? (
      <SettingsOpening>
        <MeasuredSettings />
      </SettingsOpening>
    ) : null
  }
  function MeasuredSettings() {
    // The home screen and its three pushed screens, mounted together so one
    // pass covers every row they split between them.
    return insideReader('phone.SettingsScreen', () => (
      <>
        {SettingsScreen()}
        {SettingsDevicesScreen()}
        {SettingsServersScreen()}
        {SettingsVersionScreen()}
        {/* The website keeps its machines on a page of their own. */}
        {Platform.OS === 'web' ? SettingsMachinesScreen() : null}
      </>
    ))
  }
  storeStats.enable()
  storeStats.reset()
  const view = render(
    <StoreProvider
      principal={asClientPrincipal(asUserId('operator'))}
      config={{ httpOrigin: 'http://offline.invalid', wsClientUrl: 'ws://offline.invalid' }}
      api={data.api}
      createReplicaFn={() => data.newReplica()}
      networkEnabled={false}
      routerWindow={createMemoryRouterWindow()}
      onFatalError={(error) => errors.push(error)}
      attachRuntime={(owner) => {
        data.bindHub(owner.services.connection.hub, undefined, owner.live)
        // This phone fixture starts offline with its saved records.
        owner.live.setConnection({ state: 'offline', since: 0 })
        return seams.host!.host.attach(owner, (error) => errors.push(error.message))
      }}
    >
      <AuthStatusContext.Provider value={status}>
        <ServerCapabilitiesContext.Provider value={server}>
          <Surface />
        </ServerCapabilitiesContext.Provider>
      </AuthStatusContext.Provider>
    </StoreProvider>,
  )
  await waitFor(
    () => {
      expect(dataLine(view.container)).toBe(
        `${referenceState(runtime).sessions.length.toLocaleString('en-US')} sessions · ${count.toLocaleString('en-US')} tasks`,
      )
    },
    { timeout: 5000 },
  )
  await act(async () => {
    data.publishMachines()
    data.publishMetrics(0)
  })
  await waitFor(() => expect(view.getByText('Host 1')).toBeTruthy())
  if (scaledMachines) {
    const machines = scaledMachines
    const template = data.inputs().metrics[0]!
    const hosts = machines.map((row) => ({
      ...template,
      machineId: row.id,
      hostname: row.hostname,
    }))
    await act(async () => {
      ;(
        runtime.services.connection.hub as unknown as {
          emit(kind: string, value: unknown): void
        }
      ).emit('machines', machines)
      data.publishHostMetrics(hosts as HostMetricsWire[])
    })
  }
  return { data, view, runtime, errors, seen, show }
}

it('hosted phone settings keep workspace devices and machine status without host guidance', async () => {
  seams.devices = [
    {
      id: 'host',
      kind: 'host',
      deviceName: 'Host recovery',
      current: false,
      createdAt: '2026-01-01',
      expiresAt: '2099-01-01',
      lastSeenAt: null,
      platform: 'linux',
    },
    {
      id: 'phone',
      kind: 'phone',
      deviceName: 'Podium/1 CFNetwork/1 Darwin/1',
      current: true,
      createdAt: '2026-01-01',
      expiresAt: '2099-01-01',
      lastSeenAt: null,
      platform: 'unknown',
    },
  ]
  const { view } = await mount(
    8,
    undefined,
    {
      needsAuth: true,
      authed: true,
      userId: asUserId('operator'),
      capabilities: accountCapabilities,
    },
    cloudServer,
  )
  expect(view.container.textContent).toContain('Podium Cloud')
  expect(view.getByText('Manage organisations')).toBeTruthy()
  expect(view.getByText('Visible fleet')).toBeTruthy()
  expect(view.getByText('Podium for iOS')).toBeTruthy()
  expect(view.getByText('Active now')).toBeTruthy()
  expect(view.container.textContent).not.toMatch(/Unknown ·|CFNetwork/)
  expect(view.container.textContent).not.toMatch(
    /Server build|Host recovery|network, host|your server/i,
  )
})

it('measures phone settings and its real device feed at 1x and 4x', async () => {
  for (const scale of [1, 4]) {
    seams.devices = Array.from({ length: 8 * scale }, (_, i) => ({
      id: `device-${i}`,
      kind: 'phone',
      deviceName: `Phone ${i}`,
      platform: 'ios',
      lastSeenAt: '2026-10-06T10:00:00Z',
      createdAt: '2026-10-01T10:00:00Z',
      expiresAt: '2026-11-01T10:00:00Z',
      current: false,
    }))
    const current = await mount(24 * scale, scale)
    await act(async () => current.show(false))
    const retained = current.seen.at(-1) as MobxPool
    expect(retained).toBeTruthy()
    const record = async (action: string, run: () => void) => {
      const measured = await measureWork(
        async () => {
          await act(async () => run())
          for (let i = 0; i < 8; i++)
            await act(async () => {
              await Promise.resolve()
            })
        },
        { pool: retained },
      )
      console.log(
        'SETTINGS_WORK',
        JSON.stringify({ scale, tab: 'phone', action, ...measured.work }),
      )
      if (action === 'heartbeat') expect(measured.work.rows).toBeLessThanOrEqual(8)
    }
    await record('open', () => current.show(true))
    await record('setting', () =>
      fireEvent.change(current.view.getByLabelText('Server name'), {
        target: { value: 'Renamed phone' },
      }),
    )
    await record('device', () => {
      seams.devices = seams.devices.map((row, i) =>
        i === 0 ? { ...row, deviceName: 'Updated phone' } : row,
      )
      seams.reloadDevices()
    })
    await record('repository', () =>
      current.data.patch('repo', 'synthetic-repo', { name: 'Renamed repo' }),
    )
    const cursor = vi.spyOn(current.runtime.replica, 'getCursor').mockReturnValue(42)
    await record('heartbeat', () =>
      current.data.replica.onKernelEvent({
        type: 'cursor',
        cursor: { feedId: 'synthetic', epoch: 'one', seq: 42 },
        watermarkOnly: true,
      }),
    )
    expect(rowValue(current.view.container, 'Sync cursor')).toBe('42')
    expect(rowValue(current.view.container, 'Visible fleet')).toBe(
      `${16 * scale} of ${16 * scale} visible machines online`,
    )
    expect(rowValue(current.view.container, 'Updates')).toBe(
      `${16 * scale} without a comparable build`,
    )
    expect(current.view.queryByText('Host 13')).toBeNull()
    expect(rowValue(current.view.container, 'More machines')).toBe(`${16 * scale - 12} · see Pulse`)
    expect(current.errors).toEqual([])
    cursor.mockRestore()
    current.view.unmount()
  }
}, 30_000)
/** The server card's "N sessions · N tasks" line. */
function dataLine(container: HTMLElement): string | undefined {
  return container.querySelector('[aria-label="Data on this phone"]')?.textContent ?? undefined
}
function rowValue(container: HTMLElement, label: string): string | undefined {
  return (
    [...container.querySelectorAll('div')].find(
      (node) => node.children.length === 2 && node.children[0]?.textContent === label,
    )?.children[1]?.textContent ?? undefined
  )
}
it('renders the same Settings through the real no-pool to attached-pool transition', async () => {
  const enabled = await mount()
  // The only edited expectation is the explicitly retired pilot row.
  expect(enabled.view.container.innerHTML).toMatchSnapshot('last green pilot-ON Settings')
  expect(enabled.seen[0]).toBeNull()
  expect(enabled.seen.some((pool) => pool !== null)).toBe(true)
  expect(enabled.errors).toEqual([])
})

it('uses zero legacy selectors and issue models while relevant updates still paint', async () => {
  const enabled = await mount()
  const pool = enabled.seen.findLast((pool) => pool !== null) as MobxPool
  const count = vi.spyOn(settingsView(pool), 'sessionCount')
  await act(async () => {
    enabled.data.activity(1)
    enabled.data.publishMachines()
    enabled.data.publishMetrics(2)
    // A rename is a change of each machine's record (POD-6644).
    const machines = referenceState(enabled.runtime).machines
    enabled.data.putMachinesAndRepos({
      machines: machines.map((machine) => ({
        ...machine,
        name: `${machine.name} updated`,
      })) as never,
    })
  })
  await waitFor(() => expect(enabled.view.getByText('Host 1 updated')).toBeTruthy())
  expect(count).not.toHaveBeenCalled()
  expect(dataLine(enabled.view.container)).toMatch(/ · 8 tasks$/)
  expect(enabled.errors).toEqual([])
})

it('keeps server controls and logout on their existing owners', async () => {
  const alert = vi.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
    buttons?.find((button) => button.style === 'destructive')?.onPress?.()
  })
  {
    const current = await mount()
    const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {})
    // A root tab and native pushes on iOS: no Screen hands out a dismiss handler.
    for (const done of current.view.getAllByText('Done')) fireEvent.click(done)
    fireEvent.click(current.view.getByLabelText('Version'))
    fireEvent.click(current.view.getByLabelText('Where you’re signed in'))
    const servers = current.view.getByRole('button', { name: 'Servers' })
    expect(servers.textContent).toBe('Servers')
    fireEvent.click(servers)
    expect(seams.push).toHaveBeenLastCalledWith('/settings/servers')
    expect(seams.add).not.toHaveBeenCalled()
    fireEvent.click(current.view.getByRole('button', { name: 'Add server' }))
    fireEvent.click(current.view.getByLabelText('Switch to Other server'))
    fireEvent.change(current.view.getByLabelText('Server name'), {
      target: { value: 'Renamed phone' },
    })
    fireEvent.click(current.view.getByLabelText('Rename server'))
    await act(async () => fireEvent.click(current.view.getByLabelText('Log out')))
    expect(seams.logout).toHaveBeenLastCalledWith(
      'http://offline.invalid',
      'synthetic-credential',
      'workspace',
    )
    expect(seams.erase).toHaveBeenCalled()
    expect(seams.credential).toHaveBeenLastCalledWith(null)
    expect(reload).not.toHaveBeenCalled()
    expect(Alert.alert).not.toHaveBeenCalled()
    expect(current.view.getByText('Logged out')).toBeTruthy()
    expect(alert).not.toHaveBeenCalled()
    await act(async () => fireEvent.click(current.view.getByLabelText('Remove Phone')))
    expect(seams.remove).toHaveBeenLastCalledWith('phone')
    expect(seams.replace).toHaveBeenLastCalledWith('/')
    expect(current.errors).toEqual([])
    current.view.unmount()
  }
  expect(seams.back).not.toHaveBeenCalled()
  expect(seams.add).toHaveBeenCalledTimes(1)
  expect(seams.push.mock.calls.map(([href]) => href)).toEqual([
    '/settings/version',
    '/settings/devices',
    '/settings/servers',
  ])
  expect(seams.switch).toHaveBeenCalledWith('other')
  expect(seams.rename).toHaveBeenCalledWith('phone', 'Renamed phone')
})

it('keeps unsynced phone changes until sign-out is explicitly confirmed', async () => {
  const alert = vi.spyOn(Alert, 'alert').mockImplementation(() => {})
  const current = await mount()
  await act(async () => {
    await current.runtime.services.outbox.queue.enqueue('issueUpdate', {
      id: 'synthetic-0',
      patch: { title: 'Offline edit' },
    })
  })
  await waitFor(() => expect(rowValue(current.view.container, 'Queued sends')).toBe('1'))
  fireEvent.click(current.view.getByLabelText('Log out'))
  expect(seams.logout).not.toHaveBeenCalled()
  expect(seams.erase).not.toHaveBeenCalled()
  expect(seams.credential).not.toHaveBeenCalled()
  expect(alert).toHaveBeenLastCalledWith(
    'Sign out with unsynced changes?',
    "1 change on this device hasn't synced yet and will be lost.",
    expect.any(Array),
  )
  const buttons = alert.mock.calls.at(-1)?.[2] ?? []
  expect(buttons.find((button) => button.text === 'Wait')?.style).toBe('cancel')
  await act(async () => buttons.find((button) => button.text === 'Wait')?.onPress?.())
  expect(seams.erase).not.toHaveBeenCalled()
  expect(current.runtime.services.outbox.queue.size()).toBe(1)
  fireEvent.click(current.view.getByLabelText('Log out'))
  await act(async () =>
    alert.mock.calls
      .at(-1)?.[2]
      ?.find((button) => button.text === 'Sign out anyway')
      ?.onPress?.(),
  )
  await waitFor(() => expect(seams.erase).toHaveBeenCalledOnce())
  expect(seams.logout).toHaveBeenCalledOnce()
  expect(seams.credential).toHaveBeenLastCalledWith(null)
  expect(current.errors).toEqual([])
})

it('shares the device inventory between summary and detail and refreshes on demand', async () => {
  await mount()
  expect(seams.readDevices).toHaveBeenCalledTimes(1)
  await act(async () => seams.reloadDevices())
  expect(seams.readDevices).toHaveBeenCalledTimes(2)
})

it('account device management omits phone pairing instructions', async () => {
  const current = await mount(8, undefined, {
    needsAuth: true,
    authed: true,
    userId: asUserId('operator'),
    prompt: 'email-password',
    capabilities: accountCapabilities,
  })
  expect(current.view.getByRole('link', { name: 'Manage all account devices' })).toBeTruthy()
  expect(current.view.container.textContent).not.toContain('Pairing')
  expect(current.view.getByText(/Manage device sign-ins in your account/)).toBeTruthy()
  expect(current.errors).toEqual([])
})

it('signs out another device from the website, after a question', async () => {
  seams.devices = [
    { id: 'this', deviceName: 'This iPhone', current: true },
    { id: 'lost', deviceName: 'Lost laptop', current: false },
  ].map((device) => ({
    ...device,
    kind: 'browser' as const,
    platform: 'web' as const,
    lastSeenAt: '2026-10-06T10:00:00Z',
    createdAt: '2026-10-01T10:00:00Z',
    expiresAt: '2026-11-01T10:00:00Z',
  }))
  const alert = vi.spyOn(Alert, 'alert').mockImplementation(() => {})
  const current = await mount()
  // The iOS app leaves revocation to the desktop.
  expect(current.view.queryByLabelText('Sign out Lost laptop')).toBeNull()
  current.view.unmount()
  ;(Platform as { OS: string }).OS = 'web'
  const web = await mount()
  expect(web.view.queryByLabelText('Sign out This iPhone')).toBeNull()
  fireEvent.click(await web.view.findByLabelText('Sign out Lost laptop'))
  expect(seams.revoke).not.toHaveBeenCalled()
  const press = (label: string) =>
    alert.mock.calls
      .at(-1)?.[2]
      ?.find((button) => button.text === label)
      ?.onPress?.()
  const reads = seams.readDevices.mock.calls.length
  await act(async () => press('Sign out'))
  expect(seams.revoke).toHaveBeenLastCalledWith(
    'http://offline.invalid',
    'synthetic-credential',
    'lost',
  )
  await waitFor(() => expect(seams.readDevices.mock.calls.length).toBe(reads + 1))
  seams.revoke.mockRejectedValueOnce(new Error('offline'))
  fireEvent.click(web.view.getByLabelText('Sign out Lost laptop'))
  await act(async () => press('Sign out'))
  expect(alert.mock.calls.at(-1)?.[0]).toBe('Couldn’t sign it out')
})
