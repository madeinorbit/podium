import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  machineHelloTranscript,
  machineRotationTranscript,
  SERVER_MOVE_CAPABILITY,
  wireSchemaDigest,
} from '@podium/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadConfig, saveConfig } from './config'
import { clearConnectivity, readConnectivityForTest, writeConnectivity } from './connectivity'
import { encodeJoin } from './join'
import {
  createMachineCredential,
  machinePublicKeyWire,
  readMachineCredential,
  verifyWithMachineKey,
} from './machine-credential'
import {
  claimSupervisorGeneration,
  createMachineSupervisorConnection,
  effectiveAssignment,
  fallbackAssignment,
  loadSupervisorState,
  PARENT_GENERATION_ENV,
  prepareTransferAssignment,
  readRoleOrigin,
  reconcileSupervisorAssignment,
  saveSupervisorState,
  TRANSFER_ASSIGNMENT_FILE,
  targetTransferRecovery,
  transferredAssignment,
} from './machine-supervisor'
import {
  applyJoin,
  applyLocalSetupDefault,
  applyMode,
  applyServerMoveToWorkspace,
  applyServerUrl,
} from './setup'
import { confirmSetupEnrollment, prepareSetupEnrollment } from './setup-enrollment'
import { applySourceDemotion } from './transfer-lifecycle'

const dirs: string[] = []

function stateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'podium-machine-supervisor-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('supervisor credential ownership', () => {
  it('keeps a previous rejection through status cleanup until this server acknowledges the existing credential', () => {
    class Socket extends EventTarget {
      static OPEN = 1
      static current: Socket
      readyState = 1
      sent: Array<{ v: number }> = []
      constructor() {
        super()
        Socket.current = this
      }
      send(raw: string) {
        this.sent.push(JSON.parse(raw))
      }
      close() {}
    }
    vi.stubGlobal('WebSocket', Socket)
    const dir = stateDir()
    const state = loadSupervisorState(dir)
    state.token = 'existing-test-token'
    state.registration = { serverUrl: 'wss://vps.example', state: 'rejected' }
    saveSupervisorState(dir, state)
    writeConnectivity(
      {
        serverUrl: 'wss://vps.example',
        state: 'unauthorized',
        processId: process.pid,
        appVersion: 'test',
        authorizationReason: 'peerHelloRejected: auth-failed',
      },
      dir,
    )
    clearConnectivity(dir)
    expect(readConnectivityForTest(dir)).toBeUndefined()
    expect(loadSupervisorState(dir)).toEqual(state)
    const service = {
      policy: 'disabled' as const,
      state: 'stopped' as const,
      observedAt: new Date().toISOString(),
    }
    const connection = createMachineSupervisorConnection({
      stateDir: dir,
      state,
      serverUrl: 'wss://vps.example',
      build: { appVersion: 'test' },
      deliveryCaps: [],
      report: () => ({ server: service, agentExecution: service }),
      onGrant: vi.fn(),
    })
    try {
      connection.start()
      expect(loadSupervisorState(dir).registration?.state).toBe('rejected')
      Socket.current.dispatchEvent(new Event('open'))
      Socket.current.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({ type: 'peerHelloOk', v: Socket.current.sent[0]?.v, caps: [] }),
        }),
      )
      expect(loadSupervisorState(dir).registration).toEqual({
        serverUrl: 'wss://vps.example',
        state: 'enrolled',
      })
    } finally {
      connection.close()
    }
  })

  it('attests never-enrolled client state without minting or changing its identity/key', () => {
    vi.useFakeTimers()
    const dir = stateDir()
    const state = loadSupervisorState(dir)
    reconcileSupervisorAssignment(state, { mode: 'client', serverUrl: 'wss://vps.example' }, dir)
    const service = {
      policy: 'disabled' as const,
      state: 'stopped' as const,
      observedAt: new Date().toISOString(),
    }
    const connection = createMachineSupervisorConnection({
      stateDir: dir,
      state,
      serverUrl: 'wss://vps.example',
      build: { appVersion: 'test' },
      deliveryCaps: [],
      report: () => ({ server: service, agentExecution: service }),
      onGrant: vi.fn(),
    })
    try {
      connection.start()
      expect(loadSupervisorState(dir)).toMatchObject({
        machineId: state.machineId,
        registration: { serverUrl: 'wss://vps.example', state: 'unregistered' },
      })
      expect(readMachineCredential(dir)).toBeUndefined()
      vi.advanceTimersByTime(600)
      expect(loadSupervisorState(dir).registration?.state).toBe('unregistered')
    } finally {
      connection.close()
    }
  })

  it.each([
    'legacy',
    'enrolled',
    'rejected',
  ] as const)('never treats %s history as fresh enrollment', (history) => {
    vi.useFakeTimers()
    const dir = stateDir()
    if (history === 'legacy') writeFileSync(join(dir, 'machine.id'), 'existing-machine')
    const state = loadSupervisorState(dir)
    reconcileSupervisorAssignment(state, { mode: 'client', serverUrl: 'wss://vps.example' }, dir)
    if (history !== 'legacy') {
      state.registration = { state: history, serverUrl: 'wss://vps.example' }
      saveSupervisorState(dir, state)
    }
    const service = {
      policy: 'disabled' as const,
      state: 'stopped' as const,
      observedAt: new Date().toISOString(),
    }
    const connection = createMachineSupervisorConnection({
      stateDir: dir,
      state,
      serverUrl: 'wss://vps.example',
      build: { appVersion: 'test' },
      deliveryCaps: [],
      report: () => ({ server: service, agentExecution: service }),
      onGrant: vi.fn(),
    })
    try {
      connection.start()
      expect(loadSupervisorState(dir).registration?.state).not.toBe('unregistered')
      expect(loadSupervisorState(dir).machineId).toBe(state.machineId)
      expect(readMachineCredential(dir)).toBeUndefined()
    } finally {
      connection.close()
    }
  })

  it.each([
    { token: false },
    { token: '' },
    { enrolledPublicKey: 42 },
    { setupEnrollment: { incomplete: true } },
    { registration: { state: 'unregistered' } },
    { assignment: { server: false } },
  ])('refuses corrupt enrollment before a generation write can erase it: %j', (corrupt) => {
    const dir = stateDir()
    const state = loadSupervisorState(dir)
    saveSupervisorState(dir, state)
    const path = join(dir, 'machine.json')
    const machine = JSON.parse(readFileSync(path, 'utf8'))
    Object.assign(machine.supervisor, corrupt)
    const raw = JSON.stringify(machine)
    writeFileSync(path, raw)
    expect(() => loadSupervisorState(dir)).toThrow(/invalid supervisor/)
    expect(readFileSync(path, 'utf8')).toBe(raw)
  })

  it('imports the exact enrolled daemon identity once before removing the legacy copy', () => {
    const dir = stateDir()
    const legacy = {
      machineId: 'm_legacy',
      token: 'machine-token',
      updatePubkey: 'pinned-update-key',
    }
    writeFileSync(join(dir, 'daemon.json'), JSON.stringify(legacy))

    expect(loadSupervisorState(dir)).toEqual(legacy)
    expect(JSON.parse(readFileSync(join(dir, 'machine.json'), 'utf8')).daemon).toEqual(legacy)
    expect(() => readFileSync(join(dir, 'daemon.json'))).toThrow()
    expect(statSync(join(dir, 'machine.json')).mode & 0o777).toBe(0o600)
  })

  it('keeps the supervisor identity when a stale daemon.json disagrees', () => {
    const dir = stateDir()
    writeFileSync(
      join(dir, 'supervisor.json'),
      JSON.stringify({ machineId: 'm_current', token: 'current-token' }),
    )
    writeFileSync(
      join(dir, 'daemon.json'),
      JSON.stringify({ machineId: 'm_legacy', token: 'legacy-token' }),
    )

    expect(loadSupervisorState(dir)).toEqual({ machineId: 'm_current', token: 'current-token' })
    const machine = JSON.parse(readFileSync(join(dir, 'machine.json'), 'utf8'))
    expect(machine.machineId).toBe('m_current')
    expect(machine.daemon).toEqual({ machineId: 'm_legacy', token: 'legacy-token' })
  })
})

describe('a 0.1.0 all-in-one state root (POD-5931)', () => {
  it('ignores a token-less daemon.json and can save supervisor state for the host', () => {
    // 0.1.0 wrote daemon.json with an unused machineId and no token; the host's row is
    // machine.id. Falling back to that section made every saveSupervisorState conflict.
    const dir = stateDir()
    writeFileSync(join(dir, 'machine.id'), 'host-row')
    writeFileSync(
      join(dir, 'daemon.json'),
      JSON.stringify({ machineId: 'unused-id', updatePubkey: 'k' }),
    )

    const state = loadSupervisorState(dir)
    expect(state).toEqual({ machineId: 'host-row' })
    saveSupervisorState(dir, { ...state, generation: 1 })
    expect(loadSupervisorState(dir)).toEqual({ machineId: 'host-row', generation: 1 })
  })
})

describe('supervisor service assignment', () => {
  it('preserves every supported local startup topology as the no-cache fallback', () => {
    expect(fallbackAssignment('server')).toEqual({ server: true, agentExecution: false })
    expect(fallbackAssignment('daemon')).toEqual({ server: false, agentExecution: true })
    expect(fallbackAssignment('all-in-one')).toEqual({ server: true, agentExecution: true })
    expect(fallbackAssignment('supervisor')).toEqual({ server: false, agentExecution: false })
  })

  it('repairs only the unfinished exact config write and consumes its authority', () => {
    const dir = stateDir()
    const state = loadSupervisorState(dir)
    state.assignment = { server: true, agentExecution: true }
    saveSupervisorState(dir, state)
    const prepared = join(dir, 'prepared.json')
    saveConfig({ mode: 'daemon', serverUrl: 'wss://new.example' }, prepared)
    const config = loadConfig(prepared)
    prepareTransferAssignment(config, prepared, dir)
    // A reader before rename cannot consume the writer's recovery record.
    reconcileSupervisorAssignment(state, {}, dir)
    expect(existsSync(join(dir, TRANSFER_ASSIGNMENT_FILE))).toBe(true)
    renameSync(prepared, join(dir, 'config.json'))
    expect(reconcileSupervisorAssignment(state, config, dir)).toEqual({
      server: false,
      agentExecution: true,
    })
    expect(loadSupervisorState(dir).assignment).toEqual({ server: false, agentExecution: true })
    expect(existsSync(join(dir, TRANSFER_ASSIGNMENT_FILE))).toBe(false)
    const intentional = { server: false, agentExecution: false }
    expect(
      reconcileSupervisorAssignment({ ...state, assignment: intentional }, config, dir),
    ).toEqual(intentional)
  })

  it('keeps the agents of a target the move makes the server', () => {
    const dir = stateDir()
    const state = loadSupervisorState(dir)
    state.assignment = { server: false, agentExecution: true }
    saveSupervisorState(dir, state)
    const prepared = join(dir, 'prepared.json')
    saveConfig({ mode: 'server', publicUrl: 'https://new.example' }, prepared)
    const config = loadConfig(prepared)
    prepareTransferAssignment(config, prepared, dir)
    renameSync(prepared, join(dir, 'config.json'))
    expect(reconcileSupervisorAssignment(state, config, dir)).toEqual({
      server: true,
      agentExecution: true,
    })
    expect(loadSupervisorState(dir).assignment).toEqual({ server: true, agentExecution: true })
    // A target that ran no agents runs none as the server either.
    expect(transferredAssignment({ server: false, agentExecution: false }, 'server')).toEqual({
      server: true,
      agentExecution: false,
    })
    // The machine that hands the server away becomes its mode's daemon.
    expect(transferredAssignment({ server: true, agentExecution: false }, 'daemon')).toEqual({
      server: false,
      agentExecution: true,
    })
  })

  it('hosts no server while its config names another one, whatever that server sends', () => {
    const dir = stateDir()
    const path = join(dir, 'config.json')
    // As a move leaves the old server's computer: a machine of the new server.
    saveConfig({ mode: 'daemon', serverUrl: 'wss://api.example', workspaceId: 'ws_a' }, path)
    const state = loadSupervisorState(dir)
    reconcileSupervisorAssignment(state, loadConfig(path), dir)
    // The new server still held the assignment from before the move and sent it.
    for (const agentExecution of [true, false]) {
      const sent = { ...state, assignment: { server: true, agentExecution } }
      const kept = { server: false, agentExecution }
      expect(reconcileSupervisorAssignment(sent, loadConfig(path), dir)).toEqual(kept)
      expect(loadSupervisorState(dir).assignment).toEqual(kept)
    }
  })

  it('recovers a box that already stored the server role, at its next start', () => {
    const dir = stateDir()
    const path = join(dir, 'config.json')
    saveConfig({ mode: 'daemon', serverUrl: 'wss://api.example', workspaceId: 'ws_a' }, path)
    const state = loadSupervisorState(dir)
    reconcileSupervisorAssignment(state, loadConfig(path), dir)
    // Written by a release that took what the server sent.
    saveSupervisorState(dir, { ...state, assignment: { server: true, agentExecution: true } })
    expect(reconcileSupervisorAssignment(loadSupervisorState(dir), loadConfig(path), dir)).toEqual({
      server: false,
      agentExecution: true,
    })
  })

  it.each(['all-in-one', 'server'] as const)('is the server again once its mode is %s', (mode) => {
    const dir = stateDir()
    const path = join(dir, 'config.json')
    saveConfig({ mode: 'daemon', serverUrl: 'wss://api.example', workspaceId: 'ws_a' }, path)
    const state = loadSupervisorState(dir)
    reconcileSupervisorAssignment(state, loadConfig(path), dir)
    saveConfig({ mode, publicUrl: 'https://again.example' }, path)
    const again = reconcileSupervisorAssignment(loadSupervisorState(dir), loadConfig(path), dir)
    expect(again).toEqual({ server: true, agentExecution: mode === 'all-in-one' })
    // And it takes the server role from its own server.
    const sent = { ...loadSupervisorState(dir), assignment: { server: true, agentExecution: true } }
    expect(reconcileSupervisorAssignment(sent, loadConfig(path), dir)).toEqual({
      server: true,
      agentExecution: true,
    })
  })

  it('does not let old backups or a superseded config transaction override later policy', () => {
    const dir = stateDir()
    const state = loadSupervisorState(dir)
    const intentional = { server: false, agentExecution: false }
    state.assignment = intentional
    for (const role of ['cutover', 'server-promotion']) {
      writeFileSync(
        join(dir, `config.json.backup-${role}-11111111-1111-4111-8111-111111111111`),
        '{}',
      )
    }
    const prepared = join(dir, 'prepared.json')
    saveConfig({ mode: 'server' }, prepared)
    const config = loadConfig(prepared)
    prepareTransferAssignment(config, prepared, dir)
    // Same bytes in a later setup are not the transfer's atomic config write.
    saveConfig(config, join(dir, 'config.json'))
    expect(reconcileSupervisorAssignment(state, config, dir)).toEqual(intentional)
    // A later setup's own mode is its topology; no backup adds the server to it.
    expect(reconcileSupervisorAssignment(state, { mode: 'daemon' }, dir)).toEqual(
      fallbackAssignment('daemon'),
    )
  })

  it('retains target recovery only until acknowledgement or endpoint finalization', () => {
    const dir = stateDir()
    const state = loadSupervisorState(dir)
    const root = join(dir, '.server-transfer', '11111111-1111-4111-8111-111111111111')
    mkdirSync(root, { recursive: true })
    const meta = {
      targetMachineId: state.machineId,
      publicUrl: 'https://new.example',
      state: 'promoted',
    }
    writeFileSync(join(root, 'state.json'), JSON.stringify(meta))
    const config = {
      mode: 'server' as const,
      serverUrl: 'wss://old.example',
      publicUrl: meta.publicUrl,
    }
    expect(targetTransferRecovery(state, config, dir)).toBe(true)
    expect(targetTransferRecovery(state, { ...config, serverUrl: undefined }, dir)).toBe(false)
    expect(
      targetTransferRecovery(state, { ...config, publicUrl: 'https://later.example' }, dir),
    ).toBe(false)
    writeFileSync(join(root, 'state.json'), JSON.stringify({ ...meta, acknowledged: true }))
    expect(targetTransferRecovery(state, config, dir)).toBe(false)
  })

  it('lets the local lockout subtract agents but never add or remove the server', () => {
    expect(
      effectiveAssignment({
        configured: { server: true, agentExecution: true },
        agentExecutionLockout: true,
      }),
    ).toEqual({ server: true, agentExecution: false })
    expect(
      effectiveAssignment({
        configured: { server: false, agentExecution: false },
        agentExecutionLockout: false,
      }),
    ).toEqual({ server: false, agentExecution: false })
  })
})

describe('a setup that changes the role outside a transfer (POD-5983)', () => {
  const VPS = 'pdm_' + 'v'.repeat(43)
  const OTHER = 'pdm_' + 'o'.repeat(43)
  const joined = { mode: 'daemon' as const, serverUrl: 'wss://vps.example', installationId: VPS }

  /** The desktop's first launch: all-in-one, enrolled with its own server. */
  function firstLocalLaunch(dir: string) {
    const request = prepareSetupEnrollment(true, true, dir)
    confirmSetupEnrollment(request.requestId, request.publicKey, dir)
    const state = loadSupervisorState(dir)
    state.updatePubkey = 'local-update-key'
    state.workspaceId = 'local-workspace'
    // What the parent persists at every start (b8f91e6ae1).
    state.assignment = reconcileSupervisorAssignment(state, { mode: 'all-in-one' }, dir)
    expect(state.assignment).toEqual({ server: true, agentExecution: true })
    saveSupervisorState(dir, state)
    writeConnectivity(
      { serverUrl: 'ws://localhost:18787', processId: 1, appVersion: 't', state: 'connected' },
      dir,
    )
    return state
  }

  it('adopts the normal local welcome to VPS client setup without presenting or replacing the local key', () => {
    vi.useFakeTimers()
    const dir = stateDir()
    vi.stubEnv('PODIUM_STATE_DIR', dir)
    expect(applyLocalSetupDefault()).toBe('applied')
    const request = loadSupervisorState(dir).setupEnrollment!
    confirmSetupEnrollment(request.requestId, request.publicKey, dir)
    const local = loadSupervisorState(dir)
    local.assignment = reconcileSupervisorAssignment(local, loadConfig(), dir)
    local.registration = { serverUrl: 'ws://localhost:18787', state: 'enrolled' }
    saveSupervisorState(dir, local)
    const originalKey = readFileSync(join(dir, 'machine.key'), 'utf8')
    const client = applyMode({
      mode: 'client',
      serverUrl: joined.serverUrl,
      identity: {
        installationId: VPS,
        installationPublicKey: 'local-fixture-server-key',
      },
    })
    const state = loadSupervisorState(dir)
    expect(reconcileSupervisorAssignment(state, client, dir)).toEqual({
      server: false,
      agentExecution: false,
    })
    expect(loadSupervisorState(dir)).toMatchObject({
      machineId: local.machineId,
      registration: { serverUrl: joined.serverUrl, state: 'unregistered' },
    })
    expect(loadSupervisorState(dir).enrolledPublicKey).toBeUndefined()
    expect(readFileSync(join(dir, 'machine.key'), 'utf8')).toBe(originalKey)

    const dial = vi.fn()
    vi.stubGlobal('WebSocket', dial)
    const service = {
      policy: 'disabled' as const,
      state: 'stopped' as const,
      observedAt: new Date().toISOString(),
    }
    const connection = createMachineSupervisorConnection({
      stateDir: dir,
      state,
      serverUrl: joined.serverUrl,
      build: { appVersion: 'test' },
      deliveryCaps: [],
      report: () => ({ server: service, agentExecution: service }),
      onGrant: vi.fn(),
    })
    try {
      connection.start()
      vi.advanceTimersByTime(2_000)
      expect(dial).not.toHaveBeenCalled()
      expect(readFileSync(join(dir, 'machine.key'), 'utf8')).toBe(originalKey)
      expect(loadSupervisorState(dir).registration?.state).toBe('unregistered')
      expect(reconcileSupervisorAssignment(loadSupervisorState(dir), client, dir)).toEqual({
        server: false,
        agentExecution: false,
      })
    } finally {
      connection.close()
    }
  })

  it('does not declare a new client target when the local enrolled key is missing', () => {
    const dir = stateDir()
    firstLocalLaunch(dir)
    rmSync(join(dir, 'machine.key'))
    const before = readFileSync(join(dir, 'machine.json'), 'utf8')
    expect(() =>
      reconcileSupervisorAssignment(loadSupervisorState(dir), { ...joined, mode: 'client' }, dir),
    ).toThrow('enrolled machine key unavailable')
    expect(readFileSync(join(dir, 'machine.json'), 'utf8')).toBe(before)
    expect(existsSync(join(dir, 'machine.key'))).toBe(false)
  })

  it('takes the joined role and drops the local server credential', () => {
    const dir = stateDir()
    firstLocalLaunch(dir)
    const state = loadSupervisorState(dir)
    expect(state.enrolledPublicKey).toBeDefined()

    expect(reconcileSupervisorAssignment(state, joined, dir)).toEqual({
      server: false,
      agentExecution: true,
    })
    for (const view of [state, loadSupervisorState(dir)]) {
      expect(view.assignment).toEqual({ server: false, agentExecution: true })
      expect(view.enrolledPublicKey).toBeUndefined()
      expect(view.setupEnrollment).toBeUndefined()
      expect(view.token).toBeUndefined()
      expect(view.updatePubkey).toBeUndefined()
      expect(view.workspaceId).toBeUndefined()
    }
    expect(JSON.parse(readFileSync(join(dir, 'machine.json'), 'utf8')).connectivity).toBeUndefined()
    expect(readRoleOrigin(dir)).toEqual({ mode: 'daemon', coordinator: VPS })
    // The machine keeps its identity and key: the pair code enrolls that key.
    expect(state.machineId).toBe(loadSupervisorState(dir).machineId)
    expect(readMachineCredential(dir)).toBeDefined()
  })

  it('repairs a box an older build left holding the local role under a joined config', () => {
    const dir = stateDir()
    firstLocalLaunch(dir)
    // No origin on disk: what every box set up before this change looks like.
    const raw = JSON.parse(readFileSync(join(dir, 'machine.json'), 'utf8'))
    delete raw.role
    writeFileSync(join(dir, 'machine.json'), JSON.stringify(raw))
    const state = loadSupervisorState(dir)
    expect(reconcileSupervisorAssignment(state, { ...joined, pairCode: 'ABCD-EFGH' }, dir)).toEqual(
      {
        server: false,
        agentExecution: true,
      },
    )
    expect(loadSupervisorState(dir).enrolledPublicKey).toBeUndefined()
  })

  it('keeps the pairing and a narrowed role across restarts and a URL rotation', () => {
    const dir = stateDir()
    const state = loadSupervisorState(dir)
    state.token = 'vps-token'
    state.assignment = { server: false, agentExecution: false }
    expect(reconcileSupervisorAssignment(state, joined, dir)).toEqual(state.assignment)
    const restarted = loadSupervisorState(dir)
    expect(reconcileSupervisorAssignment(restarted, joined, dir)).toEqual({
      server: false,
      agentExecution: false,
    })
    // `podium set-server` with a rotated tunnel URL that was never probed.
    const rotated = { mode: 'daemon' as const, serverUrl: 'wss://rotated.example' }
    expect(reconcileSupervisorAssignment(restarted, rotated, dir)).toEqual({
      server: false,
      agentExecution: false,
    })
    expect(loadSupervisorState(dir).token).toBe('vps-token')
    expect(readRoleOrigin(dir)).toEqual({ mode: 'daemon', coordinator: VPS })
  })

  it("follows the desktop's client to daemon switch on the same server", () => {
    const dir = stateDir()
    const state = loadSupervisorState(dir)
    const client = { mode: 'client' as const, serverUrl: joined.serverUrl, installationId: VPS }
    state.assignment = reconcileSupervisorAssignment(state, client, dir)
    expect(state.assignment).toEqual({ server: false, agentExecution: false })
    state.token = 'vps-token'
    saveSupervisorState(dir, state)
    expect(reconcileSupervisorAssignment(loadSupervisorState(dir), joined, dir)).toEqual({
      server: false,
      agentExecution: true,
    })
    expect(loadSupervisorState(dir).token).toBe('vps-token')
  })

  it('drops the credential when the machine joins a different server', () => {
    const dir = stateDir()
    const state = loadSupervisorState(dir)
    state.token = 'vps-token'
    reconcileSupervisorAssignment(state, joined, dir)
    saveSupervisorState(dir, state)
    const other = { ...joined, serverUrl: 'wss://other.example', installationId: OTHER }
    reconcileSupervisorAssignment(state, other, dir)
    expect(loadSupervisorState(dir).token).toBeUndefined()
    expect(readRoleOrigin(dir)).toEqual({ mode: 'daemon', coordinator: OTHER })
  })

  it('keeps the credential through a server transfer cutover', () => {
    const dir = stateDir()
    const state = firstLocalLaunch(dir)
    state.token = 'transferred-row-token'
    saveSupervisorState(dir, state)
    const prepared = join(dir, 'prepared.json')
    saveConfig(joined, prepared)
    const config = loadConfig(prepared)
    prepareTransferAssignment(config, prepared, dir)
    renameSync(prepared, join(dir, 'config.json'))
    expect(reconcileSupervisorAssignment(state, config, dir)).toEqual({
      server: false,
      agentExecution: true,
    })
    expect(loadSupervisorState(dir).token).toBe('transferred-row-token')
    expect(loadSupervisorState(dir).enrolledPublicKey).toBeDefined()
    expect(readRoleOrigin(dir)).toEqual({ mode: 'daemon', coordinator: VPS })
    // ...and the next start does not mistake the cutover for a new setup.
    expect(reconcileSupervisorAssignment(loadSupervisorState(dir), config, dir)).toEqual({
      server: false,
      agentExecution: true,
    })
    expect(loadSupervisorState(dir).token).toBe('transferred-row-token')
  })
})

/**
 * THE COMPUTER A SERVER LEFT JOINS ANOTHER SERVER (POD-9223). Podium Cloud advertises no
 * installation identity, so what names it as this machine's coordinator is the workspace.
 */
describe('a machine of a hosted workspace', () => {
  const OWN = 'pdm_' + 'w'.repeat(43)
  const OWN_KEY = `ed25519:${'k'.repeat(43)}`
  const hosted = {
    transferId: '7a5b8c1e-0000-4000-8000-000000009223',
    serverUrl: 'https://api.cloud.example',
    appUrl: 'https://app.cloud.example',
    workspaceId: 'ws_hosted',
  }
  const joinOwn = (identity?: { installationId: string; installationPublicKey: string }) =>
    applyJoin(
      encodeJoin({ v: 1, serverUrl: 'wss://own.example', pairCode: 'OWN-CODE' }),
      undefined,
      identity,
    )
  /** What the parent does at every start. */
  const start = (dir: string) => {
    const state = loadSupervisorState(dir)
    reconcileSupervisorAssignment(state, loadConfig(), dir)
    return state
  }

  function movedToHosted() {
    const dir = stateDir()
    vi.stubEnv('PODIUM_STATE_DIR', dir)
    expect(applyLocalSetupDefault()).toBe('applied')
    const request = loadSupervisorState(dir).setupEnrollment!
    confirmSetupEnrollment(request.requestId, request.publicKey, dir)
    start(dir)
    applySourceDemotion(hosted)
    const state = start(dir)
    state.updatePubkey = 'hosted-update-key'
    state.workspaceId = hosted.workspaceId
    state.registration = { serverUrl: 'wss://api.cloud.example', state: 'enrolled' }
    saveSupervisorState(dir, state)
    return dir
  }

  it('keeps its credential through the move and records the workspace it belongs to', () => {
    const dir = movedToHosted()
    const kept = start(dir)
    expect(kept.enrolledPublicKey).toBeDefined()
    // The local setup's own request stays, long confirmed.
    expect(kept.setupEnrollment).toBeDefined()
    expect(readRoleOrigin(dir)).toEqual({ mode: 'daemon', coordinator: 'workspace:ws_hosted' })
  })

  it.each([
    ['named', { installationId: OWN, installationPublicKey: OWN_KEY }, OWN],
    ['silent', undefined, 'remote'],
  ] as const)('joins a %s own server as a new one, without the cloud credential', (_, identity, coordinator) => {
    const dir = movedToHosted()
    joinOwn(identity)
    const state = start(dir)
    for (const view of [state, loadSupervisorState(dir)]) {
      expect(view.enrolledPublicKey).toBeUndefined()
      expect(view.setupEnrollment).toBeUndefined()
      expect(view.registration).toBeUndefined()
      expect(view.updatePubkey).toBeUndefined()
      expect(view.workspaceId).toBeUndefined()
    }
    expect(readRoleOrigin(dir)).toEqual({ mode: 'daemon', coordinator })
  })

  it('does so too when an earlier version wrote the role after the move', () => {
    const dir = movedToHosted()
    const raw = JSON.parse(readFileSync(join(dir, 'machine.json'), 'utf8'))
    raw.role = { mode: 'daemon', coordinator: 'remote' }
    writeFileSync(join(dir, 'machine.json'), JSON.stringify(raw))
    // The start of the version that knows better, still on Podium Cloud.
    expect(start(dir).enrolledPublicKey).toBeDefined()
    joinOwn({ installationId: OWN, installationPublicKey: OWN_KEY })
    expect(start(dir).enrolledPublicKey).toBeUndefined()
  })

  it('keeps the pairing over a changed address of the same workspace, not over another workspace', () => {
    const dir = movedToHosted()
    applyServerUrl('https://api2.cloud.example')
    expect(start(dir).enrolledPublicKey).toBeDefined()
    const token = (workspaceId: string) =>
      encodeJoin({ v: 1, serverUrl: 'wss://api.cloud.example', pairCode: 'C', workspaceId })
    applyServerUrl(token(hosted.workspaceId))
    expect(start(dir).enrolledPublicKey).toBeDefined()
    applyServerUrl(token('ws_other'))
    expect(start(dir).enrolledPublicKey).toBeUndefined()
  })

  it('a paired machine that follows its server to Podium Cloud keeps its credential', () => {
    const dir = stateDir()
    vi.stubEnv('PODIUM_STATE_DIR', dir)
    saveConfig({
      mode: 'daemon',
      serverUrl: 'wss://own.example',
      installationId: OWN,
      installationPublicKey: OWN_KEY,
    })
    const state = start(dir)
    state.token = 'imported-row-token'
    saveSupervisorState(dir, state)
    expect(readRoleOrigin(dir)?.coordinator).toBe(OWN)
    applyServerMoveToWorkspace(hosted.serverUrl, hosted.workspaceId)
    expect(start(dir).token).toBe('imported-row-token')
    expect(readRoleOrigin(dir)?.coordinator).toBe('workspace:ws_hosted')
    // ...and is a stranger to its old server's address afterwards.
    joinOwn({ installationId: OWN, installationPublicKey: OWN_KEY })
    expect(start(dir).token).toBeUndefined()
  })
})

describe('supervisor incarnation number', () => {
  it('counts up from the persisted number on every plain boot', () => {
    const dir = stateDir()
    const state = loadSupervisorState(dir)

    expect(claimSupervisorGeneration(state, dir, {})).toBe(1)
    expect(JSON.parse(readFileSync(join(dir, 'machine.json'), 'utf8')).supervisor.generation).toBe(
      1,
    )
    // A second boot reads what the first one left behind.
    expect(claimSupervisorGeneration(loadSupervisorState(dir), dir, {})).toBe(2)
    expect(claimSupervisorGeneration(loadSupervisorState(dir), dir, {})).toBe(3)
  })

  it('takes the number its predecessor handed it across a handover', () => {
    const dir = stateDir()
    claimSupervisorGeneration(loadSupervisorState(dir), dir, {})

    const successor = claimSupervisorGeneration(loadSupervisorState(dir), dir, {
      [PARENT_GENERATION_ENV]: '9',
    })
    expect(successor).toBe(9)
    // Persisted, so the next plain boot cannot land back on an older number.
    expect(claimSupervisorGeneration(loadSupervisorState(dir), dir, {})).toBe(10)
  })

  it('never goes backwards for a junk or stale inherited number', () => {
    const dir = stateDir()
    for (const value of ['', 'nonsense', '-2', '2.5']) {
      const dirty = stateDir()
      expect(
        claimSupervisorGeneration(loadSupervisorState(dirty), dirty, {
          [PARENT_GENERATION_ENV]: value,
        }),
      ).toBe(1)
    }
    saveSupervisorState(dir, { ...loadSupervisorState(dir), generation: 12 })
    expect(
      claimSupervisorGeneration(loadSupervisorState(dir), dir, { [PARENT_GENERATION_ENV]: '4' }),
    ).toBe(13)
  })

  it('keeps the number across an unrelated state write', () => {
    const dir = stateDir()
    const state = loadSupervisorState(dir)
    claimSupervisorGeneration(state, dir, {})
    saveSupervisorState(dir, { ...loadSupervisorState(dir), token: 'issued-later' })
    expect(loadSupervisorState(dir).generation).toBe(1)
  })
})

describe('informational supervisor space channel', () => {
  it('never checks on connect or grants, and a hanging preview cannot delay a later grant', async () => {
    class Socket extends EventTarget {
      static OPEN = 1
      static all: Socket[] = []
      readyState = 1
      sent: Array<Record<string, unknown>> = []
      constructor(readonly url: string) {
        super()
        Socket.all.push(this)
      }
      send(raw: string) {
        this.sent.push(JSON.parse(raw))
      }
      close() {}
      message(value: unknown) {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }))
      }
      accept() {
        this.dispatchEvent(new Event('open'))
        this.message({ type: 'peerHelloOk', v: this.sent[0]!.v, caps: [] })
      }
    }
    vi.stubGlobal('WebSocket', Socket)
    let finish!: (value: import('@podium/protocol').UpdateSpaceEstimate) => void
    const onSpaceCheck = vi.fn(
      () =>
        new Promise<import('@podium/protocol').UpdateSpaceEstimate>((resolve) => {
          finish = resolve
        }),
    )
    const onGrant = vi.fn()
    const service = {
      policy: 'enabled' as const,
      state: 'available' as const,
      observedAt: new Date().toISOString(),
    }
    const dir = stateDir()
    let serverUrl = 'ws://coordinator.example'
    const connection = createMachineSupervisorConnection({
      serverUrl: () => serverUrl,
      stateDir: dir,
      state: { ...loadSupervisorState(dir), token: 'secret' },
      build: { appVersion: 'test' },
      deliveryCaps: ['update.delivery.feed'],
      report: () => ({ server: service, agentExecution: service }),
      onGrant,
      onSpaceCheck,
    })
    try {
      connection.start()
      const socket = Socket.all[0]!
      socket.accept()
      expect(socket.url).toContain('/machine')
      expect(socket.sent[0]!.caps).toContain('update.space-check.v1')
      expect(onSpaceCheck).not.toHaveBeenCalled()
      const target = { version: 'next', critical: false, artifacts: {} }
      socket.message({ type: 'updateGrant', grantId: 'grant-first', target })
      expect(onGrant).toHaveBeenCalledTimes(1)
      expect(onSpaceCheck).not.toHaveBeenCalled()

      socket.message({
        type: 'updateSpaceCheck',
        requestId: 'preview',
        targetFingerprint: 'exact',
        target,
      })
      await vi.waitFor(() => expect(onSpaceCheck).toHaveBeenCalledTimes(1))
      socket.message({ type: 'updateGrant', grantId: 'grant-second', target })
      expect(onGrant).toHaveBeenCalledTimes(2)
      expect(onGrant.mock.calls[1]?.[0].grantId).toBe('grant-second')
      // A second preview is bounded too, and doesn't supersede or reject the grant.
      socket.message({
        type: 'updateSpaceCheck',
        requestId: 'busy',
        targetFingerprint: 'exact',
        target,
      })
      expect(socket.sent.at(-1)).toMatchObject({
        type: 'updateSpaceResult',
        requestId: 'busy',
        status: 'unknown',
      })
      connection.reconfigure()
      Socket.all[1]!.accept()
      expect(onSpaceCheck).toHaveBeenCalledTimes(1)
      finish({ status: 'low', checkedAt: 1, volumes: [] })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(Socket.all[1]!.sent.map((message) => message.type)).toEqual([
        'peerHello',
        'machineReport',
      ])
      expect(
        socket.sent.some(
          (message) => message.type === 'updateSpaceResult' && message.requestId === 'preview',
        ),
      ).toBe(false)
      serverUrl = 'ws://another-coordinator.example'
      Socket.all[1]!.message({
        type: 'updateSpaceCheck',
        requestId: 'stale-coordinator',
        targetFingerprint: 'exact',
        target,
      })
      await Promise.resolve()
      expect(onSpaceCheck).toHaveBeenCalledTimes(1)
    } finally {
      connection.close()
    }
  })
})

describe('supervisor refused as superseded', () => {
  /**
   * POD-3752. A server that has a NEWER parent incarnation attached closes this
   * socket without answering the handshake. That refusal is temporary — the
   * successor may still abort, and then this parent is the one that has to be
   * there — so it must leave the dialer retrying, exactly as any dropped
   * connection does, and never latch it shut the way a rejection frame does.
   */
  it('keeps dialing with backoff instead of giving up', () => {
    vi.useFakeTimers()
    class Socket extends EventTarget {
      static OPEN = 1
      static all: Socket[] = []
      readyState = 1
      sent: Array<Record<string, any>> = []
      constructor(readonly url: string) {
        super()
        Socket.all.push(this)
      }
      send(raw: string) {
        this.sent.push(JSON.parse(raw))
      }
      close() {}
      open() {
        this.dispatchEvent(new Event('open'))
      }
      /** No peerHelloOk, no peerHelloRejected: the server just goes away. */
      refuse() {
        this.dispatchEvent(new Event('close'))
      }
    }
    vi.stubGlobal('WebSocket', Socket)
    const dir = stateDir()
    const service = {
      policy: 'enabled' as const,
      state: 'available' as const,
      observedAt: new Date().toISOString(),
    }
    const connection = createMachineSupervisorConnection({
      serverUrl: 'ws://coordinator.example',
      stateDir: dir,
      state: { ...loadSupervisorState(dir), token: 'secret' },
      build: {
        appVersion: 'test',
        wireSchemaDigest: wireSchemaDigest(),
        supervisorGeneration: 4,
      },
      deliveryCaps: ['update.delivery.feed'],
      report: () => ({ server: service, agentExecution: service }),
      onGrant: vi.fn(),
    })
    try {
      connection.start()
      const first = Socket.all[0]!
      first.open()
      // The number this incarnation speaks for rides in every hello it sends.
      expect(first.sent[0]!.build.supervisorGeneration).toBe(4)
      first.refuse()
      vi.advanceTimersByTime(600)
      expect(Socket.all).toHaveLength(2)
      const second = Socket.all[1]!
      second.open()
      expect(second.sent[0]!.build.supervisorGeneration).toBe(4)
      second.refuse()
      vi.advanceTimersByTime(10_000)
      expect(Socket.all.length).toBeGreaterThan(2)
      const connectivity = JSON.parse(readFileSync(join(dir, 'machine.json'), 'utf8')).connectivity
      expect(connectivity).toMatchObject({ state: 'disconnected' })
    } finally {
      connection.close()
    }
  })
})

/**
 * POD-3765. The parent cedes this socket for the length of an outgoing handover
 * and takes it back if the handover is abandoned, so three things are
 * load-bearing in a way they were not when `close()` only ever ran on the way
 * out of the process: a ceded connection must put NOTHING on a socket the
 * transport has not torn down yet, must not dial again on its own, and must
 * come all the way back when the handover is abandoned.
 */
describe('supervisor socket ceded and taken back', () => {
  class Socket extends EventTarget {
    static OPEN = 1
    static all: Socket[] = []
    readyState = 1
    sent: Array<Record<string, any>> = []
    constructor(readonly url: string) {
      super()
      Socket.all.push(this)
    }
    send(raw: string) {
      this.sent.push(JSON.parse(raw))
    }
    /** The real transport delivers the close much later, if at all. */
    close() {}
    open() {
      this.dispatchEvent(new Event('open'))
    }
    message(value: unknown) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }))
    }
    accept() {
      this.open()
      this.message({ type: 'peerHelloOk', v: this.sent[0]!.v, caps: [] })
    }
    drop() {
      this.dispatchEvent(new Event('close'))
    }
  }

  function cededConnection(dir = stateDir()): ReturnType<typeof createMachineSupervisorConnection> {
    Socket.all = []
    vi.stubGlobal('WebSocket', Socket)
    const service = {
      policy: 'enabled' as const,
      state: 'available' as const,
      observedAt: new Date().toISOString(),
    }
    return createMachineSupervisorConnection({
      serverUrl: 'ws://coordinator.example',
      stateDir: dir,
      state: { ...loadSupervisorState(dir), token: 'secret' },
      build: { appVersion: 'test', wireSchemaDigest: wireSchemaDigest(), supervisorGeneration: 7 },
      deliveryCaps: ['update.delivery.feed'],
      report: () => ({
        server: service,
        agentExecution: service,
        topology: {
          persistence: 'systemd',
          legacyUnits: ['podium-daemon.service'],
          parentUnit: 'inactive',
        },
      }),
      onGrant: vi.fn(),
    })
  }

  it.each([
    true,
    false,
  ])('keeps an admission wait pending through an outage, then settles on a real handshake (%s)', async (accepted) => {
    vi.useFakeTimers()
    const connection = cededConnection()
    const admitted = connection.waitUntilConnected(null)
    let settled: boolean | undefined
    void admitted.then((value) => {
      settled = value
    })
    const bounded = connection.waitUntilConnected(10_000)
    try {
      connection.start()
      const first = Socket.all[0]
      if (!first) throw new Error('initial dial did not create a socket')
      first.open()
      first.drop()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(await bounded).toBe(false)
      expect(settled).toBeUndefined()
      const retry = Socket.all.at(-1)
      if (!retry || retry === first) throw new Error('outage did not redial')
      if (accepted) retry.accept()
      else {
        retry.open()
        retry.message({ type: 'peerHelloRejected', reason: 'auth-failed' })
      }
      await expect(admitted).resolves.toBe(accepted)
    } finally {
      connection.close()
    }
  })

  it('puts nothing on a live socket once it has been ceded', () => {
    vi.useFakeTimers()
    const connection = cededConnection()
    try {
      connection.start()
      const live = Socket.all[0]!
      live.accept()
      const spokenWhileAttached = live.sent.length
      expect(spokenWhileAttached, 'hello and the first report').toBe(2)
      expect(live.sent[1]).toMatchObject({
        type: 'machineReport',
        topology: {
          persistence: 'systemd',
          legacyUnits: ['podium-daemon.service'],
          parentUnit: 'inactive',
        },
      })

      connection.close()
      connection.report()
      connection.send({
        type: 'updateStatus',
        grantId: 'grant-1',
        targetVersion: '9.9.9',
        version: 'test',
        state: 'restarting',
      })

      expect(
        live.sent.length,
        'the successor owns this machine now; the socket is open but must stay silent',
      ).toBe(spokenWhileAttached)
    } finally {
      connection.close()
    }
  })

  /**
   * POD-3815, the WRITER half. `connectivity.json` is shared by every
   * incarnation of this machine's parent, so the outgoing one's last write is
   * what `podium status` reads until something else overwrites it — and after
   * an update the successor may not write for a whole reconnect interval.
   *
   * The refusal itself cannot be the trigger for staying quiet: a superseded
   * hello is closed WITHOUT a rejection frame (POD-3752), by design, so the
   * predecessor sees an ordinary dropped socket and nothing else. What it does
   * know is that it ceded the socket, and that is the fence: from the cede on,
   * this connection is not the machine's link and must not describe it.
   *
   * TWO INDEPENDENT GUARDS carry this, and the mutation round says so: neither
   * `close()` dropping the socket identity nor the `!closed` check in the close
   * listener kills this test on its own — only losing both does. That is a
   * property of the code, not a weakness of the test, and it is worth having
   * written down: whoever collapses those two guards into one has to keep this
   * green.
   */
  it('writes no connectivity for a socket that drops after the cede', () => {
    vi.useFakeTimers()
    const dir = stateDir()
    const connection = cededConnection(dir)
    try {
      connection.start()
      const live = Socket.all[0]!
      live.accept()
      expect(readConnectivityForTest(dir)?.state, 'the holder reports while it holds').toBe(
        'connected',
      )

      connection.close()
      // The transport delivers the close long after the cede — and on a fleet
      // mid-handover it may be the SERVER's refusal of an incarnation that is
      // already on its way out.
      live.drop()
      vi.advanceTimersByTime(60_000)

      expect(
        readConnectivityForTest(dir)?.state,
        'a ceded incarnation must not leave a phantom outage behind it',
      ).toBe('connected')
    } finally {
      connection.close()
    }
  })

  it('backs the machine link off for a suspension and stops for deletion', () => {
    vi.useFakeTimers()
    const dir = stateDir()
    const connection = cededConnection(dir)
    try {
      connection.start()
      Socket.all[0]!.dispatchEvent(Object.assign(new Event('close'), { code: 4451 }))
      expect(readConnectivityForTest(dir)?.state).toBe('suspended')
      connection.reconfigure()
      vi.advanceTimersByTime(599_999)
      expect(Socket.all).toHaveLength(1)
      vi.advanceTimersByTime(1)
      expect(Socket.all).toHaveLength(2)
      Socket.all[1]!.dispatchEvent(Object.assign(new Event('close'), { code: 4410 }))
      expect(readConnectivityForTest(dir)?.state).toBe('deleted')
      connection.reconfigure()
      vi.advanceTimersByTime(3_600_000)
      expect(Socket.all).toHaveLength(2)
    } finally {
      connection.close()
    }
  })

  it('stops dialing on close and says hello again on reconfigure', () => {
    vi.useFakeTimers()
    const connection = cededConnection()
    try {
      connection.start()
      Socket.all[0]!.open()
      // The server goes away mid-handover; ordinarily this arms a retry.
      Socket.all[0]!.drop()

      connection.close()
      vi.advanceTimersByTime(60_000)
      expect(Socket.all, 'a ceded socket never dials again on its own').toHaveLength(1)

      connection.reconfigure()
      expect(Socket.all, 'the abandoned handover has to put it back').toHaveLength(2)
      Socket.all[1]!.accept()
      expect(Socket.all[1]!.sent[0]!.build.supervisorGeneration).toBe(7)
    } finally {
      connection.close()
    }
  })
})

describe('supervisor endpoint reconfiguration', () => {
  it('renews same-endpoint credentials and rejects stale socket events after endpoint changes', () => {
    vi.useFakeTimers()
    class Socket extends EventTarget {
      static OPEN = 1
      static all: Socket[] = []
      readyState = 1
      sent: Array<Record<string, any>> = []
      constructor(readonly url: string) {
        super()
        Socket.all.push(this)
      }
      send(raw: string) {
        this.sent.push(JSON.parse(raw))
      }
      close() {} // The external transport may deliver close much later.
      open() {
        this.dispatchEvent(new Event('open'))
      }
      message(value: unknown) {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }))
      }
      accept() {
        this.open()
        this.message({ type: 'peerHelloOk', v: this.sent[0]!.v, caps: [] })
      }
    }
    vi.stubGlobal('WebSocket', Socket)
    const dir = stateDir()
    const state = loadSupervisorState(dir)
    let endpoint = 'ws://old.example'
    state.workspaceId = 'ws_test'
    let token = 'old-secret'
    state.token = token
    let acceptAssignment = true
    const service = {
      policy: 'enabled' as const,
      state: 'available' as const,
      observedAt: new Date().toISOString(),
    }
    const connection = createMachineSupervisorConnection({
      serverUrl: () => endpoint,
      stateDir: dir,
      state,
      build: { appVersion: 'test', wireSchemaDigest: wireSchemaDigest() },
      deliveryCaps: [SERVER_MOVE_CAPABILITY, 'update.delivery.feed'],
      report: () => ({ server: service, agentExecution: service }),
      acceptAssignment: () => acceptAssignment,
      onGrant: vi.fn(),
    })
    try {
      connection.start()
      const old = Socket.all[0]!
      old.accept()
      expect(old.url).toBe('ws://old.example/machine?workspace=ws_test')
      expect(old.sent[0]!.caps).toEqual([SERVER_MOVE_CAPABILITY, 'update.delivery.feed'])
      token = 'new-secret'
      state.token = token
      connection.reconfigure()
      const same = Socket.all[1]!
      expect(same.url).toBe(old.url)
      same.accept()
      expect(same.sent[0]!.credential).toEqual({
        kind: 'machineToken',
        token: 'new-secret',
        machineHint: state.machineId,
      })
      endpoint = 'ws://new.example'
      connection.reconfigure()
      const fresh = Socket.all[2]!
      fresh.accept()
      const assignment = { server: false, agentExecution: true }
      fresh.message({ type: 'serviceAssignment', assignment })
      old.message({
        type: 'serviceAssignment',
        assignment: { server: true, agentExecution: false },
      })
      same.dispatchEvent(new Event('close'))
      old.dispatchEvent(new Event('close'))
      vi.advanceTimersByTime(10_000)
      expect(Socket.all).toHaveLength(3)
      expect(loadSupervisorState(dir).assignment).toEqual(assignment)
      const connectivity = JSON.parse(readFileSync(join(dir, 'machine.json'), 'utf8')).connectivity
      expect(connectivity).toMatchObject({ serverUrl: endpoint, state: 'connected' })
      acceptAssignment = false
      fresh.message({
        type: 'serviceAssignment',
        assignment: { server: true, agentExecution: false },
      })
      expect(loadSupervisorState(dir).assignment).toEqual(assignment)
    } finally {
      connection.close()
    }
  })
})

describe('supervisor keypair enrollment and hello', () => {
  it('enrolls only its public key and signs a fresh connection challenge on reconnect', () => {
    vi.useFakeTimers()
    class Socket extends EventTarget {
      static OPEN = 1
      static all: Socket[] = []
      readyState = 1
      sent: Array<Record<string, any>> = []
      constructor(readonly url: string) {
        super()
        Socket.all.push(this)
      }
      send(raw: string) {
        this.sent.push(JSON.parse(raw))
      }
      close() {}
      open() {
        this.dispatchEvent(new Event('open'))
      }
      message(value: unknown) {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }))
      }
      drop() {
        this.dispatchEvent(new Event('close'))
      }
    }
    vi.stubGlobal('WebSocket', Socket)
    const dir = stateDir()
    const state = loadSupervisorState(dir)
    const service = {
      policy: 'enabled' as const,
      state: 'available' as const,
      observedAt: new Date().toISOString(),
    }
    const onPaired = vi.fn()
    const connection = createMachineSupervisorConnection({
      serverUrl: 'ws://coordinator.example',
      pairCode: 'PAIR-CODE',
      stateDir: dir,
      state,
      build: { appVersion: 'test' },
      deliveryCaps: [],
      report: () => ({ server: service, agentExecution: service }),
      onGrant: vi.fn(),
      onPaired,
    })
    try {
      connection.start()
      const first = Socket.all[0]!
      first.open()
      const key = readMachineCredential(dir)!
      const publicKey = machinePublicKeyWire(key)
      expect(first.sent[0]!.credential).toEqual({ kind: 'pairCode', code: 'PAIR-CODE', publicKey })
      expect(JSON.stringify(first.sent)).not.toContain(key.privateKey)
      first.message({
        type: 'peerHelloOk',
        v: first.sent[0]!.v,
        caps: [],
        enrolledPublicKey: publicKey,
      })
      expect(onPaired).toHaveBeenCalledOnce()
      expect(loadSupervisorState(dir).enrolledPublicKey).toBe(publicKey)
      expect(loadSupervisorState(dir).token).toBeUndefined()
      first.drop()
      vi.advanceTimersByTime(600)
      const second = Socket.all[1]!
      second.open()
      expect(second.sent[0]!.credential).toEqual({
        kind: 'machineKey',
        machineHint: state.machineId,
      })
      const challenge = {
        type: 'machineChallenge',
        machineId: state.machineId,
        installationId: 'installation',
        connectionId: 'connection',
        nonce: 'random-nonce',
        expiresAtMs: Date.now() + 30_000,
      }
      second.message(challenge)
      const credential = second.sent[1]!.credential
      expect(credential.kind).toBe('machineKey')
      expect(
        verifyWithMachineKey(
          publicKey,
          machineHelloTranscript(challenge),
          credential.proof.signature,
        ),
      ).toBe(true)
      expect(
        verifyWithMachineKey(
          publicKey,
          machineHelloTranscript({ ...challenge, connectionId: 'other' }),
          credential.proof.signature,
        ),
      ).toBe(false)
      second.message(challenge)
      expect(second.sent).toHaveLength(2)
    } finally {
      connection.close()
    }
  })
})

describe('supervisor credential rotation', () => {
  it.each([
    'keypair',
    'bearer',
    'ack-crash',
  ] as const)('retries the same pending key across %s interruption, then retires the old credential', (kind) => {
    vi.useFakeTimers()
    class Socket extends EventTarget {
      static OPEN = 1
      static all: Socket[] = []
      readyState = 1
      sent: Array<Record<string, any>> = []
      constructor(readonly url: string) {
        super()
        Socket.all.push(this)
      }
      send(raw: string) {
        this.sent.push(JSON.parse(raw))
      }
      close() {}
      open() {
        this.dispatchEvent(new Event('open'))
      }
      message(value: unknown) {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }))
      }
    }
    vi.stubGlobal('WebSocket', Socket)
    const dir = stateDir()
    const state = loadSupervisorState(dir)
    const old = kind !== 'bearer' ? createMachineCredential(dir) : undefined
    if (old) state.enrolledPublicKey = machinePublicKeyWire(old)
    else state.token = 'stage-1-bearer'
    saveSupervisorState(dir, state)
    const service = {
      policy: 'enabled' as const,
      state: 'available' as const,
      observedAt: new Date().toISOString(),
    }
    const makeConnection = () =>
      createMachineSupervisorConnection({
        serverUrl: 'ws://coordinator.example',
        stateDir: dir,
        state: loadSupervisorState(dir),
        build: { appVersion: 'test' },
        deliveryCaps: [],
        report: () => ({ server: service, agentExecution: service }),
        onGrant: vi.fn(),
      })
    let connection = makeConnection()
    try {
      connection.rotateCredential()
      const first = Socket.all[0]!
      first.open()
      const pending = readMachineCredential(dir)!
      const next = machinePublicKeyWire(pending.pendingRotation!)
      const challenge = {
        type: 'machineChallenge',
        machineId: state.machineId,
        installationId: 'installation',
        connectionId: 'first',
        nonce: 'nonce-first',
        expiresAtMs: Date.now() + 30_000,
      }
      first.message(challenge)
      const rotation = first.sent[1]!.credential.rotation
      const transcript = machineRotationTranscript(challenge, next, next)
      expect(rotation.newKeyId).toBe(next)
      expect(verifyWithMachineKey(next, transcript, rotation.newSignature)).toBe(true)
      if (old)
        expect(
          verifyWithMachineKey(machinePublicKeyWire(old), transcript, rotation.previous.signature),
        ).toBe(true)
      else expect(rotation.previous).toEqual({ kind: 'bearer-hash', token: 'stage-1-bearer' })
      expect(readMachineCredential(dir)).toEqual(pending)
      // Also exercise the crash window after the ack reference was saved but before key retirement.
      if (kind === 'ack-crash')
        saveSupervisorState(dir, { ...loadSupervisorState(dir), enrolledPublicKey: next })
      // Server committed, but the machine has not completed acknowledgement processing.
      connection.close()
      connection = makeConnection()
      connection.start()
      const retry = Socket.all[1]!
      retry.open()
      retry.message({ ...challenge, connectionId: 'retry', nonce: 'nonce-retry' })
      expect(retry.sent[1]!.credential.rotation.newKeyId).toBe(next)
      expect(readMachineCredential(dir)).toEqual(pending)
      retry.message({ type: 'peerHelloOk', v: retry.sent[0]!.v, caps: [], enrolledPublicKey: next })
      expect(readMachineCredential(dir)!.pendingRotation).toBeUndefined()
      expect(machinePublicKeyWire(readMachineCredential(dir)!)).toBe(next)
      expect(loadSupervisorState(dir).enrolledPublicKey).toBe(next)
      expect(loadSupervisorState(dir).token).toBeUndefined()
      connection.reconfigure()
      const fresh = Socket.all[2]!
      fresh.open()
      fresh.message({ ...challenge, connectionId: 'fresh', nonce: 'nonce-fresh' })
      expect(fresh.sent[1]!.credential.rotation).toBeUndefined()
      expect(
        verifyWithMachineKey(
          next,
          machineHelloTranscript({ ...challenge, connectionId: 'fresh', nonce: 'nonce-fresh' }),
          fresh.sent[1]!.credential.proof.signature,
        ),
      ).toBe(true)
    } finally {
      connection.close()
    }
  })
})

describe('retained credential recovery', () => {
  class Socket extends EventTarget {
    static OPEN = 1
    static all: Socket[] = []
    readyState = 1
    sent: Array<any> = []
    constructor() {
      super()
      Socket.all.push(this)
    }
    send(raw: string) {
      this.sent.push(JSON.parse(raw))
    }
    close() {}
    open() {
      this.dispatchEvent(new Event('open'))
    }
    message(value: unknown) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }))
    }
  }
  const service = {
    policy: 'disabled' as const,
    state: 'stopped' as const,
    observedAt: new Date().toISOString(),
  }
  function fixture(kind: 'key' | 'token' = 'key') {
    Socket.all = []
    vi.stubGlobal('WebSocket', Socket)
    const dir = stateDir(),
      state = loadSupervisorState(dir)
    const key = createMachineCredential(dir),
      publicKey = machinePublicKeyWire(key)
    if (kind === 'token') state.token = 'legacy-bearer'
    saveSupervisorState(dir, state)
    const base = {
      stateDir: dir,
      serverUrl: 'wss://vps.example',
      build: { appVersion: 'test' },
      deliveryCaps: [],
      report: () => ({ server: service, agentExecution: service }),
      onGrant: vi.fn(),
    }
    const prove = (socket: Socket) =>
      socket.message({
        type: 'machineChallenge',
        machineId: state.machineId,
        installationId: 'installation',
        connectionId: 'connection',
        nonce: 'nonce',
        expiresAtMs: Date.now() + 30_000,
      })
    const accept = (socket: Socket) =>
      socket.message({ type: 'peerHelloOk', v: socket.sent[0].v, caps: [] })
    const refuse = (socket: Socket) =>
      socket.message({ type: 'peerHelloRejected', reason: 'auth-failed' })
    return { dir, state, key, publicKey, base, prove, accept, refuse }
  }
  it('repairs a legacy missing receipt from the exact accepted signed challenge without a key receipt in the old server ACK', () => {
    const f = fixture()
    const ack = vi.fn()
    const connection = createMachineSupervisorConnection({
      ...f.base,
      state: f.state,
      pairCode: 'OLD-CODE',
      onPaired: ack,
    })
    try {
      connection.start()
      connection.start()
      expect(Socket.all).toHaveLength(1)
      const socket = Socket.all[0]!
      socket.open()
      expect(socket.sent[0].credential.kind).toBe('machineKey')
      f.prove(socket)
      f.accept(socket)
      expect(loadSupervisorState(f.dir)).toMatchObject({
        enrolledPublicKey: f.publicKey,
        registration: { state: 'enrolled', serverUrl: f.base.serverUrl },
      })
      expect(ack).toHaveBeenCalledOnce()
      expect(readMachineCredential(f.dir)).toEqual(f.key)
    } finally {
      connection.close()
    }
  })
  it('does not attest a disk key after a successful token hello', () => {
    const f = fixture('token')
    const connection = createMachineSupervisorConnection({ ...f.base, state: f.state })
    try {
      connection.start()
      const socket = Socket.all[0]!
      socket.open()
      f.accept(socket)
      expect(loadSupervisorState(f.dir).enrolledPublicKey).toBeUndefined()
      expect(loadSupervisorState(f.dir).token).toBe('legacy-bearer')
    } finally {
      connection.close()
    }
  })
  it('retains a durable ACK and exact code when code consumption is interrupted', () => {
    const f = fixture()
    const connection = createMachineSupervisorConnection({
      ...f.base,
      state: f.state,
      pairCode: 'COMMITTED-CODE',
      onPaired: () => {
        throw new Error('interrupted config write')
      },
    })
    connection.start()
    const first = Socket.all[0]!
    first.open()
    f.prove(first)
    f.accept(first)
    connection.close()
    expect(loadSupervisorState(f.dir).registration).toMatchObject({
      state: 'enrolled',
      pendingPairCode: 'COMMITTED-CODE',
    })
    const ack = vi.fn()
    const retry = createMachineSupervisorConnection({
      ...f.base,
      state: loadSupervisorState(f.dir),
      pairCode: 'COMMITTED-CODE',
      onPaired: ack,
    })
    try {
      retry.start()
      const next = Socket.all.at(-1)!
      next.open()
      f.prove(next)
      f.accept(next)
      expect(ack).toHaveBeenCalledOnce()
      expect(loadSupervisorState(f.dir).registration?.pendingPairCode).toBeUndefined()
    } finally {
      retry.close()
    }
  })
  it('tries existing credentials first, then one authorized code, and retains refusal across subsequent starts', () => {
    const f = fixture()
    f.state.registration = {
      serverUrl: f.base.serverUrl,
      state: 'rejected',
      recovery: { publicKey: f.publicKey },
    }
    saveSupervisorState(f.dir, f.state)
    const connection = createMachineSupervisorConnection({
      ...f.base,
      state: f.state,
      pairCode: 'NEW-CODE',
    })
    connection.start()
    const first = Socket.all[0]!
    first.open()
    expect(first.sent[0].credential.kind).toBe('machineKey')
    f.refuse(first)
    const pair = Socket.all[1]!
    pair.open()
    expect(pair.sent[0].credential.kind).toBe('pairCode')
    f.refuse(pair)
    connection.close()
    expect(loadSupervisorState(f.dir).registration).toMatchObject({
      state: 'rejected',
      pendingPairCode: 'NEW-CODE',
    })
    expect(loadSupervisorState(f.dir).registration?.recovery).toEqual({
      publicKey: f.publicKey,
      pairCode: 'NEW-CODE',
    })
    const retry = createMachineSupervisorConnection({
      ...f.base,
      state: loadSupervisorState(f.dir),
      pairCode: 'NEW-CODE',
    })
    try {
      retry.start()
      const next = Socket.all.at(-1)!
      next.open()
      const count = Socket.all.length
      f.refuse(next)
      expect(Socket.all).toHaveLength(count)
      expect(loadSupervisorState(f.dir).registration?.recovery).toEqual({
        publicKey: f.publicKey,
        pairCode: 'NEW-CODE',
      })
    } finally {
      retry.close()
    }
  })
  /** A computer that was a server, still holding its own setup's request (POD-9223). */
  function formerServer(confirmed: boolean) {
    const f = fixture()
    const request = prepareSetupEnrollment(true, true, f.dir)
    if (confirmed) confirmSetupEnrollment(request.requestId, request.publicKey, f.dir)
    const state = loadSupervisorState(f.dir)
    state.updatePubkey = 'old-server-update-key'
    saveSupervisorState(f.dir, state)
    const onPaired = vi.fn()
    const connection = createMachineSupervisorConnection({
      ...f.base,
      state,
      pairCode: 'NEW-CODE',
      onPaired,
    })
    return { ...f, connection, onPaired }
  }
  it('pairs again on a former server whose own setup was confirmed, and takes the key of the server it paired with', () => {
    const f = formerServer(true)
    try {
      f.connection.start()
      const first = Socket.all.at(-1)!
      first.open()
      expect(first.sent[0].credential.kind).toBe('machineKey')
      f.refuse(first)
      const pair = Socket.all.at(-1)!
      pair.open()
      expect(pair.sent[0]?.credential).toEqual({
        kind: 'pairCode',
        code: 'NEW-CODE',
        publicKey: f.publicKey,
      })
      pair.message({
        type: 'peerHelloOk',
        v: pair.sent[0].v,
        caps: [],
        enrolledPublicKey: f.publicKey,
        updatePubkey: 'new-server-update-key',
      })
      expect(f.onPaired).toHaveBeenCalledOnce()
      expect(loadSupervisorState(f.dir)).toMatchObject({
        enrolledPublicKey: f.publicKey,
        updatePubkey: 'new-server-update-key',
        registration: { state: 'enrolled' },
      })
    } finally {
      f.connection.close()
    }
  })
  it('refuses another update key when the machine was let in without pairing', () => {
    const f = formerServer(true)
    try {
      f.connection.start()
      const socket = Socket.all.at(-1)!
      socket.open()
      f.prove(socket)
      socket.message({
        type: 'peerHelloOk',
        v: socket.sent[0].v,
        caps: [],
        updatePubkey: 'new-server-update-key',
      })
      expect(f.onPaired).not.toHaveBeenCalled()
      expect(loadSupervisorState(f.dir).updatePubkey).toBe('old-server-update-key')
    } finally {
      f.connection.close()
    }
  })
  it('sends nothing while its own setup is not confirmed yet', () => {
    const f = formerServer(false)
    try {
      f.connection.start()
      expect(Socket.all).toHaveLength(0)
    } finally {
      f.connection.close()
    }
  })
  it('keeps a saved-code refusal recoverable after restart without reusing the failed authority', () => {
    const f = fixture()
    f.state.registration = {
      serverUrl: f.base.serverUrl,
      state: 'rejected',
      recovery: { publicKey: f.publicKey },
    }
    saveSupervisorState(f.dir, f.state)
    const connection = createMachineSupervisorConnection({
      ...f.base,
      state: f.state,
      pairCode: 'EXPIRED-CODE',
    })
    try {
      connection.start()
      const existing = Socket.all.at(-1)!
      existing.open()
      f.refuse(existing)
      const expired = Socket.all.at(-1)!
      expired.open()
      expect(expired.sent[0].credential.kind).toBe('pairCode')
      expired.message({
        type: 'peerHelloRejected',
        reason: 'auth-failed',
        message: 'invalid or expired code',
      })
    } finally {
      connection.close()
    }
    for (let boot = 0; boot < 3; boot++) {
      expect(loadSupervisorState(f.dir).registration).toMatchObject({
        state: 'rejected',
        pendingPairCode: 'EXPIRED-CODE',
        recovery: { publicKey: f.publicKey, pairCode: 'EXPIRED-CODE' },
      })
      const retry = createMachineSupervisorConnection({
        ...f.base,
        state: loadSupervisorState(f.dir),
        pairCode: 'EXPIRED-CODE',
      })
      try {
        const count = Socket.all.length
        retry.start()
        const existing = Socket.all.at(-1)!
        existing.open()
        expect(existing.sent[0].credential.kind).toBe('machineKey')
        f.refuse(existing)
        expect(Socket.all).toHaveLength(count + 1)
      } finally {
        retry.close()
      }
    }
    const ack = vi.fn()
    const relogin = createMachineSupervisorConnection({
      ...f.base,
      state: loadSupervisorState(f.dir),
      pairCode: 'RELOGIN-CODE',
      onPaired: ack,
    })
    try {
      relogin.start()
      const existing = Socket.all.at(-1)!
      existing.open()
      expect(existing.sent[0].credential.kind).toBe('machineKey')
      f.refuse(existing)
      const replacement = Socket.all.at(-1)!
      replacement.open()
      expect(replacement.sent[0].credential).toMatchObject({
        kind: 'pairCode',
        code: 'RELOGIN-CODE',
        publicKey: f.publicKey,
      })
      replacement.message({
        type: 'peerHelloOk',
        v: replacement.sent[0].v,
        caps: [],
        enrolledPublicKey: f.publicKey,
      })
      expect(ack).toHaveBeenCalledOnce()
      expect(loadSupervisorState(f.dir)).toMatchObject({
        machineId: f.state.machineId,
        enrolledPublicKey: f.publicKey,
        registration: { state: 'enrolled', serverUrl: f.base.serverUrl },
      })
      expect(readMachineCredential(f.dir)).toEqual(f.key)
    } finally {
      relogin.close()
    }
  })
  it('repairs an already persisted saved-code refusal request without retrying its code', () => {
    const f = fixture()
    f.state.registration = {
      serverUrl: f.base.serverUrl,
      state: 'rejected',
      pendingPairCode: 'EXPIRED-CODE',
    }
    saveSupervisorState(f.dir, f.state)
    const connection = createMachineSupervisorConnection({
      ...f.base,
      state: f.state,
      pairCode: 'EXPIRED-CODE',
    })
    try {
      connection.start()
      const existing = Socket.all.at(-1)!
      existing.open()
      expect(existing.sent[0].credential.kind).toBe('machineKey')
      f.refuse(existing)
      expect(Socket.all).toHaveLength(1)
      expect(loadSupervisorState(f.dir).registration).toEqual({
        serverUrl: f.base.serverUrl,
        state: 'rejected',
        pendingPairCode: 'EXPIRED-CODE',
        recovery: { publicKey: f.publicKey, pairCode: 'EXPIRED-CODE' },
      })
      expect(readMachineCredential(f.dir)).toEqual(f.key)
    } finally {
      connection.close()
    }
  })
})
