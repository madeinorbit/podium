import { ServerCapabilitiesContext } from '@podium/client-core/react/server-capabilities'
import { MACHINE_QUERY_KINDS, type Operation, type OperationStep } from '@podium/protocol'
import { cloudServer } from '@/test-support/auth-capabilities'
import '@/test-support/mock-pool-store-handle'
import { relativeTime } from '@podium/client-core/focus'
import type { MachineWire } from '@podium/model'
import { asMachineId } from '@podium/model'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NativeDesktopBridge } from '@/lib/nativeDesktop'
import { renderSettingsPool } from '@/test-support/mock-settings-pool-fixture'

const state = {
  machines: [] as MachineWire[],
  trpc: {} as import('@/app/trpc').Trpc,
  setSettingsTab: vi.fn(),
}
vi.mock('@/app/store', () => ({ readFixture: (read: (s: typeof state) => unknown) => read(state) }))
vi.mock('@/app/trpc', async (original) => ({
  ...(await original<typeof import('@/app/trpc')>()),
  makeTrpc: () =>
    new Proxy({}, { get: (_target, key) => (state.trpc as Record<PropertyKey, unknown>)[key] }),
}))
vi.mock('@/lib/workspace-request', async (original) => ({
  ...(await original<typeof import('@/lib/workspace-request')>()),
  workspaceFetch: vi.fn(async () => ({ ok: false })),
}))
vi.mock('@/lib/member-roster', () => ({
  useMemberRoster: () => ({
    currentMemberId: 'alice',
    members: [],
    nameOf: (id: string) => (id === 'bob' ? 'Bob' : 'Alice'),
  }),
}))
vi.mock('@/features/setup/RepoScanFlow', () => ({ RepoScanFlow: () => <div>Repository scan</div> }))

import { resetUpdateStatus, updateStatus } from '@/lib/update-status'
import { workspaceFetch } from '@/lib/workspace-request'
import { AdminViewerContext } from './admin-viewer'
import { MachinesPanel } from './MachinesPanel'
import { UNENCRYPTED_MACHINE_NOTE } from './machine-list'
import { SettingsOpening } from './SettingsOpening'
import { SettingsFrame } from './settings-frame'

const admin = {
  status: 'ready' as const,
  sections: ['machines', 'access', 'people', 'instance', 'audit'],
  capabilities: { addMachine: true },
  retry: vi.fn(),
}
type Viewer = 'grant' | 'admin' | 'member' | 'no-add'
function frame(ui: ReactElement, who: Viewer = 'admin') {
  const viewer =
    who === 'grant'
      ? { ...admin, capabilities: { ...admin.capabilities, hasImportGrant: true } }
      : who === 'admin'
        ? admin
        : { ...admin, sections: [], capabilities: { addMachine: who === 'member' } }
  return (
    <SettingsOpening>
      <AdminViewerContext.Provider value={viewer}>
        <SettingsFrame
          page="machines"
          viewer={viewer}
          onPageChange={state.setSettingsTab}
          onClose={vi.fn()}
        >
          {ui}
        </SettingsFrame>
      </AdminViewerContext.Provider>
    </SettingsOpening>
  )
}
function render(who: Viewer = 'admin') {
  const view = renderSettingsPool(frame(<MachinesPanel />, who))
  return { ...view, refresh: () => view.rerender(frame(<MachinesPanel />, who)) }
}
function machine(over: Partial<MachineWire> & { custodian?: string | null } = {}): MachineWire {
  return {
    id: asMachineId('m-1'),
    name: 'Build box',
    hostname: 'build.example',
    online: true,
    owned: true,
    transferable: true,
    supersedable: true,
    use: 'granted',
    custodian: 'alice',
    grants: [],
    appVersion: '0.5.0',
    versionState: 'current',
    ...over,
  } as MachineWire
}
function client(over: Record<string, unknown> = {}) {
  state.trpc = {
    machines: {
      pairingCode: {
        mutate: vi
          .fn()
          .mockResolvedValue({ code: 'ABCD-EFGH', joinCommand: 'podium join ABCD-EFGH' }),
      },
      ...over,
    },
    setup: {
      info: { query: vi.fn().mockResolvedValue({ publicUrl: 'https://podium.example.com' }) },
    },
    updates: {
      fleet: { query: vi.fn().mockResolvedValue({ machines: [], allMachines: [], behind: 0 }) },
    },
    operations: { active: { query: vi.fn().mockResolvedValue(null) } },
  } as unknown as import('@/app/trpc').Trpc
}
function open(name = 'Build box') {
  fireEvent.click(screen.getByRole('button', { name }))
}
function machineRow(name = 'Build box') {
  const button = screen.getByRole('button', { name })
  const row = button.closest<HTMLElement>('.settings-list-row')
  if (!row) throw new Error('Machine row is missing')
  return row
}
function detail(name = 'Build box') {
  return within(screen.getByRole('region', { name }))
}
function stubBridge(over: Partial<NativeDesktopBridge> = {}) {
  const bridge = {
    platform: 'macos',
    launchMode: 'client',
    minimize: vi.fn(),
    toggleMaximize: vi.fn(),
    close: vi.fn(),
    enableHosting: vi.fn().mockResolvedValue(undefined),
    ...over,
  } as NativeDesktopBridge
  ;(globalThis as { __PODIUM_DESKTOP__?: NativeDesktopBridge }).__PODIUM_DESKTOP__ = bridge
  return bridge
}
afterEach(() => {
  history.replaceState(null, '', '/')
  cleanup()
  resetUpdateStatus()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.clearAllMocks()
  state.machines = []
  ;(globalThis as { __PODIUM_DESKTOP__?: NativeDesktopBridge }).__PODIUM_DESKTOP__ = undefined
  ;(window as unknown as { __PODIUM_RESTART__?: () => void }).__PODIUM_RESTART__ = undefined
})

describe('machine list and detail routing', () => {
  it('opens detail without a second dialog and returns to the list', () => {
    client()
    state.machines = [machine()]
    render()
    expect(machineRow('Build box').textContent).toContain('Looked after by you')
    expect(screen.getByText(/0 sessions.*memory/)).toBeTruthy()
    expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull()
    open()
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveProperty('value', 'Build box')
    expect(screen.getByRole('heading', { name: 'Who else can run agents here' })).toBeTruthy()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    fireEvent.click(detail().getByRole('button', { name: 'Machines' }))
    expect(screen.getByRole('button', { name: 'Build box' })).toBeTruthy()
  })
  it('members see only machines they look after or can use, with other machines read-only', () => {
    client()
    state.machines = [
      machine({ id: asMachineId('own'), name: 'Mine' }),
      machine({
        id: asMachineId('shared'),
        name: 'Shared',
        owned: false,
        transferable: false,
        custodian: 'bob',
      }),
      machine({
        id: asMachineId('see'),
        name: 'Visibility only',
        owned: false,
        transferable: false,
        use: 'denied',
      }),
    ]
    render('member')
    expect(screen.getByText('The computers you look after or may run agents on.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Visibility only' })).toBeNull()
    // A member may bring their own machine (POD-6883): offered by capability, not role.
    expect(screen.getByRole('button', { name: 'Add machine' })).toBeTruthy()
    open('Shared')
    expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Find repositories' })).toBeNull()
    expect(screen.queryByRole('button', { name: /apply update/i })).toBeNull()
  })
  it('links a machine behind its target to Updates', () => {
    client()
    state.machines = [machine({ versionState: 'behind' })]
    render()
    open()
    fireEvent.click(detail().getByRole('button', { name: 'Update' }))
    expect(state.setSettingsTab).toHaveBeenCalledWith('updates')
  })
})

it('offers only own machines without an import grant or a cloud move link', () => {
  client()
  state.machines = [machine()]
  render()
  open('Move server')
  expect(screen.queryAllByText(/Podium Cloud/)).toHaveLength(0)
  fireEvent.click(screen.getByRole('radio', { name: 'Build box' }))
  expect(screen.getByLabelText('The new server’s web address')).toBeTruthy()
})

it('offers a cloud move when the server holds a grant', () => {
  client()
  render('grant')
  open('Move server')
  expect(screen.getByRole('radio', { name: 'Podium Cloud' })).toBeTruthy()
})

it('directs a cloud move to the API address shown with the grant', () => {
  history.replaceState(null, '', '/settings/machines?move=cloud')
  client()
  render()
  expect(screen.getByRole('radio', { name: 'Podium Cloud' })).toHaveProperty('checked', true)
  expect(window.location.search).not.toContain('move=cloud')
  expect(
    screen.getByRole('textbox', {
      name: 'Podium Cloud API address',
      description: /beside your import grant.*account page URL/,
    }),
  ).toBeTruthy()
  expect(screen.getByLabelText('Import grant')).toHaveProperty('type', 'password')
})

describe('add machine choices', () => {
  it('hosted desktop adds this computer with the normal workspace command and no host settings', async () => {
    client()
    const bridge = stubBridge()
    renderSettingsPool(
      <ServerCapabilitiesContext.Provider value={cloudServer}>
        {frame(<MachinesPanel />)}
      </ServerCapabilitiesContext.Provider>,
    )
    expect(screen.queryByText('Host sessions on this device')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Add this computer' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create command' }))
    expect(await screen.findByText('podium join ABCD-EFGH')).toBeTruthy()
    expect(state.trpc.setup.info.query).not.toHaveBeenCalled()
    expect(bridge.enableHosting).not.toHaveBeenCalled()
    expect(screen.queryByText(/change address|open access|other machine$/i)).toBeNull()
  })

  it.each([
    false,
    true,
  ])('gates move recovery, host machine roles and network search (hosted %s)', (hosted) => {
    client()
    const status = updateStatus()
    vi.spyOn(status, 'watch').mockReturnValue(() => {})
    status.noteOperation({
      id: 'recovery',
      kind: 'server-move',
      state: 'waiting',
      awaiting: [{ id: 'server-move-recovery' }],
    })
    state.machines = [machine({ serviceAssignment: { server: true, agentExecution: true } })]
    const panel = frame(<MachinesPanel />)
    renderSettingsPool(
      hosted ? (
        <ServerCapabilitiesContext.Provider value={cloudServer}>
          {panel}
        </ServerCapabilitiesContext.Provider>
      ) : (
        panel
      ),
    )
    expect(Boolean(screen.queryByLabelText(/Server move progress/))).toBe(!hosted)
    expect(Boolean(screen.queryByText('Check the new server'))).toBe(!hosted)
    expect(Boolean(screen.queryByText('Server'))).toBe(!hosted)
    open()
    expect(Boolean(screen.queryByText('This machine also runs the Podium server.'))).toBe(!hosted)
    if (hosted) expect(state.trpc.setup.info.query).not.toHaveBeenCalled()
    fireEvent.input(screen.getByLabelText('Search settings'), {
      target: { value: 'trusted networks' },
    })
    expect(Boolean(screen.queryByText('Add a network'))).toBe(!hosted)
  })

  it('explains automatic recovery for offline machines before and during a cloud move', () => {
    history.replaceState(null, '', '/settings/machines?move=cloud')
    client()
    const status = updateStatus()
    vi.spyOn(status, 'watch').mockReturnValue(() => {})
    state.machines = [machine({ online: false })]
    render()

    expect(screen.getByText(/offline machines.*follow automatically/i)).toBeTruthy()
    cleanup()
    history.replaceState(null, '', '/')
    status.noteOperation({
      id: 'offline-move',
      kind: 'server-move',
      state: 'running',
      details: { hosted: { origin: 'https://cloud.example' }, offlineMachineIds: ['m-1'] },
    })
    render()
    expect(screen.getByText(/Build box: offline.*follow automatically/)).toBeTruthy()
  })

  const cutover: OperationStep = { id: 'cutover', state: 'running', title: 'Switching servers' }
  const switching: Operation = {
    id: 'moving',
    state: 'running',
    kind: 'server-move',
    steps: [cutover],
    details: { hosted: { origin: 'https://cloud.example' } },
  }

  it('says why the switch is open, and what pressing the button did', async () => {
    client()
    state.machines = [machine({ name: 'Studio' })]
    const open: Operation = {
      ...switching,
      state: 'waiting',
      steps: [{ ...cutover, state: 'stalled' }],
      awaiting: [{ id: 'server-move-recovery' }],
      details: {
        targetMachineId: 'm-1',
        newServer: { state: 'failed', ageMs: 5, error: 'the port is taken' },
      },
    }
    vi.mocked(state.trpc.operations.active.query).mockResolvedValue(open)
    const mutate = vi.fn(async () => ({ handled: true, result: { outcome: 'checking' } }))
    Object.assign(state.trpc.operations, { settleAsk: { mutate } })
    render()
    await screen.findByText('The new server on Studio did not start.')
    expect(screen.getByText('Reason: the port is taken')).toBeTruthy()
    vi.mocked(state.trpc.operations.active.query).mockResolvedValue({
      ...open,
      state: 'running',
      steps: [cutover],
      awaiting: [],
      details: {
        targetMachineId: 'm-1',
        newServer: { state: 'starting', ageMs: 0, runningMs: 4_000, quietMs: 0, failedStarts: 0 },
      },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Check the new server' }))
    await screen.findByText(/Checked: Studio has not taken over yet/)
    await screen.findByText(/The new server on Studio is starting/)
    expect(screen.queryByRole('button', { name: 'Check the new server' })).toBeNull()
  })

  it('shows the moved notice even while tRPC is waiting for the retired server', async () => {
    client()
    vi.mocked(state.trpc.operations.active.query).mockResolvedValue(switching)
    render()
    await screen.findByText('Switching servers')
    const status = updateStatus()
    vi.mocked(state.trpc.operations.active.query).mockReturnValue(new Promise(() => {}))
    const response = Response.json(
      { error: 'workspace-moved', movedTo: 'https://cloud.example' },
      { status: 410 },
    )
    Object.defineProperty(response, 'url', { value: `${status.httpOrigin}/version` })
    vi.mocked(workspaceFetch).mockResolvedValueOnce(response)
    void status.refresh()
    await screen.findByText('This workspace moved to Podium Cloud')
    expect(screen.queryByText('Switching servers')).toBeNull()
    expect(status.cadence).toBeNull()
  })

  it('shows the refusal across a restart and reload until another move starts', async () => {
    client()
    const active = vi.mocked(state.trpc.operations.active.query)
    active.mockResolvedValue(switching)
    const failed: Operation = {
      ...switching,
      state: 'failed',
      steps: [{ ...cutover, state: 'failed' }],
      error: { code: 'constraint-violation', message: 'Import refused.' },
    }
    const history = vi.fn(async ({ kind }) => (kind === 'server-move' ? [failed] : []))
    state.trpc.operations.history = { query: history } as typeof state.trpc.operations.history
    render()
    await screen.findByText('Switching servers')
    active.mockRejectedValueOnce(new Error('restarting')).mockResolvedValue(null)
    await act(() => updateStatus().refresh())
    expect(screen.getByText('Switching servers').getAttribute('aria-current')).toBe('step')
    await act(() => updateStatus().refresh())
    expect(screen.getByText(/The move stopped.*serving the workspace again/)).toBeTruthy()
    expect(screen.getByText('Import refused.')).toBeTruthy()
    expect(screen.getByText('Switching servers').getAttribute('data-operation-state')).toBe(
      'failed',
    )
    cleanup()
    resetUpdateStatus()
    render()
    await screen.findByText('Import refused.')
    active.mockResolvedValue({ ...switching, id: 'next' })
    await act(() => updateStatus().refresh())
    expect(screen.queryByText('Import refused.')).toBeNull()
  })

  it('shows the transcript pre-copy and its verified set before the workspace upload', () => {
    client()
    const status = updateStatus()
    vi.spyOn(status, 'watch').mockReturnValue(() => {})
    const operation = {
      id: 'moving',
      state: 'running',
      kind: 'server-move',
      steps: [{ id: 'transcripts', state: 'running', title: 'Copying transcripts' }],
      details: { bytesCopied: 1048576, totalBytes: 4194304 },
    } as NonNullable<typeof status.operation>
    status.noteOperation(operation)
    render()
    expect(screen.getByText('Copying transcripts').getAttribute('aria-current')).toBe('step')
    expect(screen.getByText('Sent 1.0 MB of 4.0 MB')).toBeTruthy()
    act(() =>
      status.noteOperation({ ...operation, details: { hosted: { transcriptFilesScanned: 3 } } }),
    )
    expect(screen.getByText('Checked 3 transcript files')).toBeTruthy()
    const transcripts = { files: 4, bytes: 4194304, sha256: 'a'.repeat(64) }
    act(() => status.noteOperation({ ...operation, details: { transcripts } }))
    expect(screen.getByText('Verified 4 transcript files · 4.0 MB')).toBeTruthy()
    expect(screen.getByText(`SHA-256 ${transcripts.sha256}`)).toBeTruthy()
  })

  it('updates workspace bytes and parts while the source is paused', () => {
    client()
    const status = updateStatus()
    vi.spyOn(status, 'watch').mockReturnValue(() => {})
    const upload = (sent: number) =>
      ({
        id: 'moving',
        state: 'running',
        kind: 'server-move',
        steps: [{ id: 'fence', state: 'running', title: 'Uploading the workspace' }],
        details: {
          bytesCopied: sent * 1048576,
          totalBytes: 4194304,
          partsSent: sent,
          totalParts: 4,
        },
      }) as NonNullable<typeof status.operation>
    status.noteOperation(upload(1))
    render()
    expect(screen.getByText('Uploading the workspace').getAttribute('aria-current')).toBe('step')
    expect(screen.getByText('Sent 1.0 MB of 4.0 MB · 1 of 4 parts')).toBeTruthy()
    act(() => {
      status.noteOperation(upload(2))
    })
    expect(screen.getByText('Sent 2.0 MB of 4.0 MB · 2 of 4 parts')).toBeTruthy()
  })

  it('offers Add machine by the viewer capability alone', () => {
    client()
    render('member')
    expect(screen.getByRole('button', { name: 'Add machine' })).toBeTruthy()
    cleanup()
    client()
    render('no-add')
    expect(screen.queryByRole('button', { name: 'Add machine' })).toBeNull()
    expect(screen.getByText('Ask an admin to let you run agents on one.')).toBeTruthy()
  })
  it('a member mints a code for a machine of their own', async () => {
    client()
    render('member')
    fireEvent.click(screen.getByRole('button', { name: 'Add machine' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create command' }))
    await waitFor(() => expect(state.trpc.machines.pairingCode.mutate).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('podium join ABCD-EFGH')).toBeTruthy()
  })
  it('mints only after the login choice, which stays fixed while the command is shown', async () => {
    client()
    render()
    fireEvent.click(screen.getByRole('button', { name: 'Add machine' }))
    const mint = state.trpc.machines.pairingCode.mutate
    expect(mint).not.toHaveBeenCalled()
    await userEvent.click(screen.getByText('Copy agent logins from your other machines'))
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false')
    expect(mint).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Create command' }))
    await waitFor(() =>
      expect(mint).toHaveBeenCalledWith({ copyAgentCredentials: false, podiumManaged: false }),
    )
    expect(await screen.findByText('podium join ABCD-EFGH')).toBeTruthy()
    expect(screen.getByRole('switch').getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Change choice' }))
    expect(screen.queryByText('podium join ABCD-EFGH')).toBeNull()
    expect(mint).toHaveBeenCalledTimes(1)
  })
  it('shows the move refusal inline and lets the member retry pairing', async () => {
    client()
    const message =
      'The server is being moved. Changes are refused until the move ends; reading still works.'
    state.trpc.machines.pairingCode.mutate = vi
      .fn()
      .mockRejectedValueOnce(new Error(message))
      .mockResolvedValueOnce({ code: 'ABCD-EFGH', joinCommand: 'podium join ABCD-EFGH' })
    render()
    fireEvent.click(screen.getByRole('button', { name: 'Add machine' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create command' }))
    expect((await screen.findByRole('alert')).textContent).toContain(message)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('podium join ABCD-EFGH')).toBeTruthy()
    expect(screen.queryByText(message)).toBeNull()
  })
  it('links a missing public address to Access', async () => {
    client()
    state.trpc.setup.info.query = vi.fn().mockResolvedValue({ publicUrl: null })
    state.trpc.machines.pairingCode.mutate = vi
      .fn()
      .mockResolvedValue({ code: 'ABCD-EFGH', joinCommand: null })
    render()
    fireEvent.click(screen.getByRole('button', { name: 'Add machine' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create command' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Access' }))
    expect(state.setSettingsTab).toHaveBeenCalledWith('access')
  })
})

describe('machine actions', () => {
  it('adopts an unowned machine only with projected authority', async () => {
    const mutate = vi.fn().mockResolvedValue([])
    client({ adopt: { mutate } })
    state.machines = [
      machine({ unowned: true, custodian: null, owned: false, use: 'denied', adoptable: true }),
    ]
    render()
    expect(screen.getByText('Nobody looks after it')).toBeTruthy()
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Adopt it' }))
    await waitFor(() => expect(mutate).toHaveBeenCalledWith({ id: 'm-1' }))
  })
  it('keeps a refused removal inline for retry and returns to the list on success', async () => {
    const mutate = vi
      .fn()
      .mockRejectedValueOnce(new Error('Machine is still the server'))
      .mockResolvedValue([])
    client({ revoke: { mutate } })
    state.machines = [machine()]
    render()
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove machine' }))
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'Machine is still the server',
    )
    expect(state.machines[0]?.revokedAt).toBeUndefined()
    expect(screen.getByRole('button', { name: 'Remove machine' })).toHaveProperty('disabled', false)
    fireEvent.click(screen.getByRole('button', { name: 'Remove machine' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove machine' })).toBeNull())
    expect(mutate).toHaveBeenCalledTimes(2)
    expect(mutate).toHaveBeenLastCalledWith({ id: 'm-1' })
    expect(screen.getByRole('button', { name: 'Build box' })).toBeTruthy()
  })
  it('requires an eligible replacement and preserves refusal for retry', async () => {
    const mutate = vi
      .fn()
      .mockRejectedValueOnce(new Error('Replacement retired'))
      .mockResolvedValue([])
    client({ supersede: { mutate } })
    state.machines = [
      machine(),
      machine({ id: asMachineId('new'), name: 'New box' }),
      machine({ id: asMachineId('retired'), name: 'Retired', revokedAt: 'now' }),
    ]
    render()
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Replace…' }))
    expect(screen.queryByRole('button', { name: 'Replace machine' })).toBeNull()
    fireEvent.click(screen.getByLabelText('Replacement machine'))
    const options = await screen.findAllByRole('option')
    expect(options.map((option) => option.textContent).join(' ')).not.toContain('Retired')
    fireEvent.click(screen.getByRole('option', { name: /New box/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Replace machine' }))
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Replacement retired')
    expect(mutate).toHaveBeenCalledWith({ id: 'm-1', replacementId: 'new' })
    expect(screen.getByText(/cancels its access grants and queued work/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Replace machine' }))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Replace machine' })).toBeNull(),
    )
    expect(mutate).toHaveBeenCalledTimes(2)
  })
  it('enables the paired offline device from its detail and stays busy while restarting', async () => {
    client()
    const bridge = stubBridge({ machineId: asMachineId('m-1') })
    const restart = vi.fn(() => new Promise<void>(() => {}))
    ;(window as unknown as { __PODIUM_RESTART__?: () => void }).__PODIUM_RESTART__ = restart
    state.machines = [machine({ online: false })]
    render()
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Enable' }))
    await waitFor(() => expect(restart).toHaveBeenCalled())
    expect(state.trpc.machines.pairingCode.mutate).toHaveBeenCalledTimes(1)
    expect(bridge.enableHosting).toHaveBeenCalledWith('ABCD-EFGH')
    expect(screen.getByRole('button', { name: 'Enabling…' })).toHaveProperty('disabled', true)
  })
})

describe('machine presence and service states', () => {
  it('keeps offline last-seen answers at thirty-second precision and releases its clock', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    const lastSeenAt = new Date(30_000).toISOString()
    client()
    state.machines = [machine({ online: false, lastSeenAt })]
    const view = render()
    await act(async () => {})
    const label = (at: number) => `Offline · Last seen ${relativeTime(lastSeenAt, at)}`
    expect(screen.getByText(label(100_000))).toBeTruthy()
    act(() => vi.advanceTimersByTime(29_999))
    expect(screen.getByText(label(100_000))).toBeTruthy()
    act(() => vi.advanceTimersByTime(1))
    expect(screen.getByText(label(130_000))).toBeTruthy()
    view.unmount()
    resetUpdateStatus()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('distinguishes healthy, deliberately disabled, degraded and offline machines', () => {
    const observedAt = '2026-08-26T12:00:00.000Z'
    const stopped = { policy: 'disabled' as const, state: 'stopped' as const, observedAt }
    client()
    state.machines = [
      machine({
        id: asMachineId('healthy'),
        name: 'Healthy',
        serviceAssignment: { server: false, agentExecution: true },
        services: {
          server: stopped,
          agentExecution: { policy: 'enabled', state: 'available', observedAt },
        },
      }),
      machine({
        id: asMachineId('disabled'),
        name: 'Agents off',
        serviceAssignment: { server: false, agentExecution: false },
        services: { server: stopped, agentExecution: stopped },
      }),
      machine({
        id: asMachineId('agent-degraded'),
        name: 'Agent degraded',
        serviceAssignment: { server: false, agentExecution: true },
        services: {
          server: stopped,
          agentExecution: {
            policy: 'enabled',
            state: 'refused',
            reason: 'daemon configuration refused',
            observedAt,
          },
        },
      }),
      machine({
        id: asMachineId('server-degraded'),
        name: 'Server degraded',
        serviceAssignment: { server: true, agentExecution: false },
        services: {
          server: { policy: 'enabled', state: 'stopped', reason: 'server exited', observedAt },
          agentExecution: stopped,
        },
      }),
      machine({
        id: asMachineId('offline'),
        name: 'Offline box',
        online: false,
        lastSeenAt: observedAt,
      }),
    ]
    render()
    expect(within(machineRow('Healthy')).getByText('Online')).toBeTruthy()
    expect(within(machineRow('Agents off')).getByText('Online · Agent hosting off')).toBeTruthy()
    expect(within(machineRow('Agent degraded')).getByText('Online · Degraded: agents')).toBeTruthy()
    expect(
      within(machineRow('Server degraded')).getByText('Online · Degraded: server'),
    ).toBeTruthy()
    expect(within(machineRow('Offline box')).getByText(/Offline · Last seen/)).toBeTruthy()
    open('Agents off')
    expect(detail('Agents off').getByText('Disabled on this machine')).toBeTruthy()
    fireEvent.click(detail('Agents off').getByRole('button', { name: 'Machines' }))
    open('Agent degraded')
    expect(detail('Agent degraded').getByText('daemon configuration refused')).toBeTruthy()
    fireEvent.click(detail('Agent degraded').getByRole('button', { name: 'Machines' }))
    open('Server degraded')
    expect(detail('Server degraded').getByText('server exited')).toBeTruthy()
  })

  it.each([
    { reason: 'inventory pending', label: 'inventory pending' },
    // Older daemons repeated the diagnostic count in the recovery reason.
    { reason: '2 quarantined', label: 'recovering bindings' },
    { reason: 'retrying handshake', label: 'retrying handshake' },
  ])('keeps recovery reason $reason distinct from online', ({ reason, label }) => {
    client()
    state.machines = [
      machine({ daemonReadiness: { state: 'recovering', reason, quarantinedBindings: 2 } }),
    ]
    render()
    expect(screen.getByText(`Not ready · ${label}`)).toBeTruthy()
    expect(screen.queryByText('Online')).toBeNull()
    open()
    expect(detail().getByText('2 quarantined')).toBeTruthy()
    expect(detail().queryByText(/Restart Podium on this machine/)).toBeNull()
  })

  it.each([
    '',
    '2 quarantined',
  ])('keeps a ready machine online with one quarantine diagnostic (reason: %s)', (reason) => {
    client()
    state.machines = [
      machine({ daemonReadiness: { state: 'ready', reason, quarantinedBindings: 2 } }),
    ]
    render()
    expect(within(machineRow()).getByText('Online')).toBeTruthy()
    expect(screen.queryByText(/Not ready/)).toBeNull()
    open()
    expect(detail().getAllByText('2 quarantined')).toHaveLength(1)
    expect(detail().queryByText(/Restart Podium on this machine/)).toBeNull()
  })
})

describe('a machine whose connection is not encrypted', () => {
  it('warns on that machine and on no machine with a local or encrypted link', () => {
    client()
    state.machines = [
      { ...machine({ id: asMachineId('remote'), name: 'Remote box' }), linkKind: 'plain' },
      { ...machine({ id: asMachineId('local'), name: 'Local box' }), linkKind: 'local' },
      { ...machine({ id: asMachineId('tls'), name: 'TLS box' }), linkKind: 'encrypted' },
      // The link kind is a condition fact beside the record, as the pool seeds it.
    ] as unknown as MachineWire[]
    render()
    const remote = within(machineRow('Remote box'))
    expect(remote.getByText('Not encrypted')).toBeTruthy()
    expect(remote.getByText(UNENCRYPTED_MACHINE_NOTE)).toBeTruthy()
    expect(UNENCRYPTED_MACHINE_NOTE).toContain('wss')
    for (const name of ['Local box', 'TLS box']) {
      expect(within(machineRow(name)).queryByText('Not encrypted'), name).toBeNull()
      expect(within(machineRow(name)).queryByText(UNENCRYPTED_MACHINE_NOTE), name).toBeNull()
    }
  })
})

describe('host-this-device and paired-device hosting', () => {
  it('shows neither the hosting card nor this-computer pill outside the desktop shell', () => {
    client()
    state.machines = [machine()]
    render()
    expect(screen.queryByRole('button', { name: 'Host sessions on this device' })).toBeNull()
    expect(screen.queryByText('this computer')).toBeNull()
  })
  it('shows the unchanged hosting card for an unpaired desktop device', () => {
    client()
    stubBridge({ machineId: undefined })
    state.machines = [machine({ id: asMachineId('another-machine') })]
    render()
    expect(screen.getByRole('button', { name: 'Host sessions on this device' })).toBeTruthy()
    expect(screen.queryByText('this computer')).toBeNull()
  })
  it('marks a paired offline device and offers Enable in detail instead of the card', () => {
    client()
    stubBridge({ machineId: asMachineId('m-1') })
    state.machines = [
      machine({ online: false }),
      machine({ id: asMachineId('another-machine'), name: 'Another box' }),
    ]
    render()
    expect(screen.queryByRole('button', { name: 'Host sessions on this device' })).toBeNull()
    expect(screen.getByText('this computer')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Enable' })).toBeNull()
    open()
    expect(detail().getByRole('button', { name: 'Enable' })).toBeTruthy()
  })
  it('marks a paired online device without offering Enable', () => {
    client()
    stubBridge({ machineId: asMachineId('m-1') })
    state.machines = [machine({ online: true })]
    render()
    expect(screen.getByText('this computer')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Host sessions on this device' })).toBeNull()
    open()
    expect(detail().queryByRole('button', { name: 'Enable' })).toBeNull()
  })
  it('shows manual relaunch guidance when the native restart is refused', async () => {
    client()
    stubBridge({ machineId: asMachineId('m-1') })
    ;(window as unknown as { __PODIUM_RESTART__?: () => unknown }).__PODIUM_RESTART__ = vi
      .fn()
      .mockRejectedValue(new Error('process.restart not allowed'))
    state.machines = [machine({ online: false })]
    render()
    open()
    fireEvent.click(detail().getByRole('button', { name: 'Enable' }))
    expect(await detail().findByText(/quit and reopen the app/i)).toBeTruthy()
    expect(detail().getByRole('button', { name: 'Enable' })).toHaveProperty('disabled', false)
  })
  it('shows a pairing failure and re-enables the standalone hosting action', async () => {
    const mutate = vi.fn().mockRejectedValue(new Error('pairing is disabled on this server'))
    client({ pairingCode: { mutate } })
    stubBridge({ machineId: undefined })
    render()
    fireEvent.click(screen.getByRole('button', { name: 'Host sessions on this device' }))
    expect(await screen.findByText('pairing is disabled on this server')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Host sessions on this device' })).toHaveProperty(
      'disabled',
      false,
    )
  })
})

function versionControl(name = 'Build box') {
  return within(detail(name).getByRole('group', { name: 'Podium version' }))
}
function versionClient(appVersion: string, allMachines: unknown[] = []) {
  client()
  state.trpc.setup.info.query = vi.fn().mockResolvedValue({ publicUrl: null, appVersion })
  state.trpc.updates.fleet.query = vi
    .fn()
    .mockResolvedValue({ machines: [], allMachines, behind: 0 })
}
const inventory = (podiumVersion: string) => ({
  os: 'linux' as const,
  arch: 'x64' as const,
  podiumVersion,
  agents: [],
  tools: [],
})

describe('machine version offers in detail', () => {
  it('keeps waiting offers quiet while showing a current online machine refusal', async () => {
    const behind = {
      appVersion: '0.4.1',
      inventory: inventory('0.4.1'),
      targetVersion: '0.5.0',
      versionState: 'behind' as const,
    }
    state.machines = [machine(behind)]
    versionClient('0.5.0')
    const waiting = render()
    open()
    const pending = await versionControl().findByRole('button', { name: 'Update' })
    expect(pending.className).not.toContain('warning')
    expect(detail().getByText(/waiting to be accepted/)).toBeTruthy()
    waiting.unmount()
    resetUpdateStatus()
    state.machines = [
      machine({ ...behind, online: true, appVersion: '0.5.0', versionState: 'current' }),
    ]
    versionClient('0.5.0', [
      {
        id: 'm-1',
        version: '0.4.1',
        state: 'current',
        reason: {
          code: 'daemon-refused',
          message: 'Daemon refused to start: address already in use.',
          source: 'machine',
          at: 1000,
        },
        online: true,
        busy: false,
      },
    ])
    render()
    open()
    const reason = await detail().findByText('Daemon refused to start: address already in use.')
    expect(reason.className).toContain('text-warning')
    expect(detail().getByText('reported by the machine')).toBeTruthy()
    expect(versionControl().getByText('0.5.0')).toBeTruthy()
    expect(detail().queryByText(/waiting to be accepted/)).toBeNull()
  })
  it('shows the daemon version and offers Updates when a legacy machine is behind the server', async () => {
    state.machines = [
      machine({ appVersion: '0.4.1', versionState: undefined, inventory: inventory('0.4.1') }),
    ]
    versionClient('0.5.0')
    render()
    open()
    expect(versionControl().getByText('0.4.1')).toBeTruthy()
    expect(await versionControl().findByRole('button', { name: 'Update' })).toBeTruthy()
  })
  it('does not offer Updates for a legacy machine on the server version', async () => {
    state.machines = [
      machine({ appVersion: '0.5.0', versionState: undefined, inventory: inventory('0.5.0') }),
    ]
    versionClient('0.5.0')
    render()
    open()
    await act(async () => {})
    expect(versionControl().getByText('0.5.0')).toBeTruthy()
    expect(versionControl().queryByRole('button', { name: 'Update' })).toBeNull()
  })
  it('does not offer Updates for a current selected channel when the server build differs', async () => {
    state.machines = [
      machine({
        appVersion: '0.1.3-edge.1',
        inventory: inventory('0.1.3-edge.1'),
        updateChannel: 'edge',
        targetVersion: '0.1.3-edge.1',
        versionState: 'current',
      }),
    ]
    versionClient('dev+7de565e')
    render()
    open()
    await act(async () => {})
    expect(versionControl().getByText('0.1.3-edge.1')).toBeTruthy()
    expect(versionControl().queryByRole('button', { name: 'Update' })).toBeNull()
  })
  it('offers Updates for a machine behind its selected channel when the server build differs', async () => {
    state.machines = [
      machine({
        appVersion: '0.4.1',
        inventory: inventory('0.4.1'),
        updateChannel: 'stable',
        targetVersion: '0.5.0',
        versionState: 'behind',
      }),
    ]
    versionClient('dev+7de565e')
    render()
    open()
    expect(await versionControl().findByRole('button', { name: 'Update' })).toBeTruthy()
  })
  it('does not invent legacy update offers for dev or unreported versions', async () => {
    state.machines = [
      machine({
        id: asMachineId('dev'),
        name: 'Dev box',
        appVersion: 'dev',
        versionState: undefined,
        inventory: inventory('dev'),
      }),
      machine({
        id: asMachineId('old'),
        name: 'Unreported box',
        appVersion: undefined,
        versionState: undefined,
      }),
    ]
    versionClient('0.5.0')
    render()
    open('Dev box')
    await act(async () => {})
    expect(versionControl('Dev box').getByText('dev')).toBeTruthy()
    expect(versionControl('Dev box').queryByRole('button', { name: 'Update' })).toBeNull()
    fireEvent.click(detail('Dev box').getByRole('button', { name: 'Machines' }))
    open('Unreported box')
    await act(async () => {})
    expect(versionControl('Unreported box').getByText('Not reported')).toBeTruthy()
    expect(versionControl('Unreported box').queryByRole('button', { name: 'Update' })).toBeNull()
  })
})

describe('retained adoption, removal and replacement behavior', () => {
  it('withholds Adopt it without affirmative adoption authority', () => {
    client()
    state.machines = [
      machine({ unowned: true, custodian: null, owned: false, adoptable: undefined }),
    ]
    render()
    open()
    expect(detail().getByText('Nobody looks after this machine')).toBeTruthy()
    expect(detail().queryByRole('button', { name: 'Adopt it' })).toBeNull()
  })
  it('shows adoption errors, re-enables Adopt it and permits retry', async () => {
    const mutate = vi
      .fn()
      .mockRejectedValueOnce(new Error('machine already has an owner'))
      .mockResolvedValue([])
    client({ adopt: { mutate } })
    state.machines = [machine({ unowned: true, custodian: null, owned: false, adoptable: true })]
    render()
    open()
    fireEvent.click(detail().getByRole('button', { name: 'Adopt it' }))
    expect(await detail().findByRole('alert')).toHaveProperty(
      'textContent',
      'machine already has an owner',
    )
    expect(detail().getByRole('button', { name: 'Adopt it' })).toHaveProperty('disabled', false)
    fireEvent.click(detail().getByRole('button', { name: 'Adopt it' }))
    await waitFor(() => expect(mutate).toHaveBeenCalledTimes(2))
    expect(mutate).toHaveBeenLastCalledWith({ id: 'm-1' })
    await waitFor(() => expect(detail().queryByRole('alert')).toBeNull())
  })
  it('retains the removed machine and renders the server-authoritative removed state', async () => {
    const mutate = vi.fn().mockResolvedValue([])
    client({ revoke: { mutate } })
    state.machines = [machine()]
    const view = render()
    open()
    fireEvent.click(detail().getByRole('button', { name: 'Remove' }))
    fireEvent.click(detail().getByRole('button', { name: 'Remove machine' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Build box' })).toBeTruthy())
    state.machines = [
      machine({
        revokedAt: '2026-09-17T12:00:00.000Z',
        online: false,
        lastSeenAt: '2026-09-17T11:00:00.000Z',
      }),
    ]
    view.refresh()
    const retained = within(machineRow('Build box'))
    expect(retained.getByText('Removed')).toBeTruthy()
    expect(retained.queryByText(/Offline · Last seen/)).toBeNull()
    open()
    expect(detail().queryByRole('button', { name: 'Remove' })).toBeNull()
    expect(detail().queryByRole('button', { name: /apply update/i })).toBeNull()
    expect(detail().queryByRole('textbox', { name: 'Name' })).toBeNull()
  })
  it('keeps the replacement pointer visible for the retained retired identity', () => {
    client()
    state.machines = [
      machine({
        revokedAt: '2026-09-17T12:00:00.000Z',
        online: false,
        supersededBy: asMachineId('replacement'),
      }),
    ]
    render()
    open()
    expect(detail().getByText('Replaced by replacement')).toBeTruthy()
    expect(detail().getByText('Replaced')).toBeTruthy()
    expect(detail().queryByRole('button', { name: 'Replace…' })).toBeNull()
  })
  it('does not offer Replace without the projected replacement authority', () => {
    client()
    state.machines = [machine({ transferable: true, supersedable: undefined })]
    render()
    open()
    expect(detail().getByRole('textbox', { name: 'Name' })).toBeTruthy()
    expect(detail().queryByRole('button', { name: 'Replace…' })).toBeNull()
  })
})

describe('Check again now', () => {
  it('shows the shared offline sentence as soon as the machine query refuses', async () => {
    const savedCommand = vi.fn()
    client({ reprobe: { mutate: savedCommand } })
    const ask = vi
      .fn()
      .mockResolvedValue({ ok: false, reason: 'machine-offline', message: 'offline' })
    Object.assign(state.trpc, { machineQueries: { ask: { query: ask } } })
    state.machines = [machine({ online: false })]
    render()
    open()
    fireEvent.click(detail().getByRole('button', { name: 'Check again now' }))
    await waitFor(() =>
      expect(detail().getByRole('alert').textContent).toBe(
        'Build box is offline. Start Podium on it and try again.',
      ),
    )
    expect(ask).toHaveBeenCalledWith(
      {
        machineId: 'm-1',
        kind: MACHINE_QUERY_KINDS.machineRefresh.kind,
        request: { what: ['inventory'] },
      },
      { signal: expect.any(AbortSignal) },
    )
    expect(savedCommand).not.toHaveBeenCalled()
    expect(detail().getByRole('button', { name: 'Check again now' }).hasAttribute('disabled')).toBe(
      false,
    )
  })

  it('keeps the query pending until the probe finishes and reports unchanged', async () => {
    client()
    let answer!: (result: unknown) => void
    const refresh = vi.fn(
      () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    )
    const ask = vi.fn((request: { kind: string }) => {
      // The detail also reads browser sign-ins on open. Only the inventory
      // refresh is held by this test's pending response.
      if (request.kind === MACHINE_QUERY_KINDS.desktopSignInSummary.kind)
        return Promise.resolve({ ok: true, answer: { state: 'not-installed' } })
      expect(request.kind).toBe(MACHINE_QUERY_KINDS.machineRefresh.kind)
      return refresh()
    })
    Object.assign(state.trpc, { machineQueries: { ask: { query: ask } } })
    state.machines = [machine()]
    render()
    open()
    fireEvent.click(detail().getByRole('button', { name: 'Check again now' }))
    expect(detail().getByRole('button', { name: 'Checking…' }).hasAttribute('disabled')).toBe(true)
    await act(async () => answer({ ok: true, answer: { changed: false } }))
    expect(detail().getByText('Everything is up to date.')).toBeTruthy()
    expect(refresh).toHaveBeenCalledOnce()
  })
})
