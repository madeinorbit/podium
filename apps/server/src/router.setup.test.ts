import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asWorkspaceId, firstAdminMemberId, type ServerReadiness } from '@podium/model'
import { LAYERED_KEYS, loadConfig, saveConfig } from '@podium/runtime/config'
import { encodeJoin } from '@podium/runtime/join'
import { readOrCreateLocalMachineId } from '@podium/runtime/local-machine'
import { loadSupervisorState } from '@podium/runtime/machine-supervisor'
import { type ParentRequest, setParentControlLink } from '@podium/runtime/parent-control'
import { confirmSetupEnrollment, prepareSetupEnrollment } from '@podium/runtime/setup-enrollment'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { desktopUpdaterEndpoint, InstanceService } from './modules/instance/service'
import { SuperagentService } from './modules/superagent'
import { SessionRegistry } from './relay'
import { RepoRegistry } from './repo-registry'
import { appRouter } from './router'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { HostedModeRefusal, type ServerMode, serverCapabilities } from './server-mode'
import { createServerReadiness } from './server-readiness'
import { OPERATOR, permissiveFixturePrincipal } from './test-support/capabilities'
import { openTestStore } from './test-support/open-test-store'
import { openTestIdentity } from './test-support/test-identity'

/**
 * ONE registry per test, memoised: `setup.complete`'s optional password is a CREDENTIAL ROW
 * on the calling account now, so a second `caller()` with its own store would be a different
 * instance and "keep the existing password" could not be expressed at all.
 */
let harness: Awaited<ReturnType<typeof makeHarness>> | undefined

function installSetupParent() {
  setParentControlLink({
    open: () => true,
    post: async () => {},
    request: async (requestId, raw) => {
      const request = raw as unknown as ParentRequest
      const enrollment = request.enrollment!
      return {
        requestId,
        kind: 'enrollment',
        ok: true,
        enrollment:
          enrollment.action === 'prepare'
            ? prepareSetupEnrollment(enrollment.agentExecution, false, process.env.PODIUM_STATE_DIR)
            : confirmSetupEnrollment(
                enrollment.setupRequestId!,
                enrollment.publicKey!,
                process.env.PODIUM_STATE_DIR,
              ),
        completedAt: new Date().toISOString(),
      }
    },
  })
}

/**
 * Every registry a test here made. They keep timers of their own (machine availability,
 * among others), so they are disposed when the file ends, before its stores close; a
 * timer over a closed store would reject with nobody awaiting it (POD-6994).
 */
const opened: SessionRegistry[] = []
afterAll(async () => {
  for (const registry of opened.splice(0)) await registry.dispose()
})

async function makeHarness(
  options: {
    mode?: ServerMode
    readiness?: () => ServerReadiness
    requestCoordinatorRestart?: () => void | Promise<void>
  } = {},
) {
  installSetupParent()
  const capabilities = serverCapabilities({ mode: options.mode })
  const store = await openTestStore(
    ':memory:',
    capabilities.hostMachine ? readOrCreateLocalMachineId() : null,
  )
  const { credentials } = await openTestIdentity(store)
  const registry = await SessionRegistry.create(store, undefined, {
    instanceId: 'default',
    installationId: 'setup-test-installation',
    memberCredentials: credentials,
    capabilities,
  })
  opened.push(registry)
  if (store.hostMachine) registry.gateway.attachDaemon(store.hostMachine.id, () => {})
  const repos = new RepoRegistry(registry, registry.sessionStore)
  const superagent = await SuperagentService.create(registry.modules, repos, registry.sessionStore)
  const users = registry.sessionStore.users
  return {
    registry,
    users,
    credentials,
    settings: registry.sessionStore.settings,
    caller: appRouter.createCaller({
      registry,
      repos,
      superagent,
      users,
      capability: OPERATOR,
      principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
        parentSessionOf: () => undefined,
      }),
      ...(options.readiness ? { readiness: options.readiness } : {}),
      ...(options.requestCoordinatorRestart
        ? { requestCoordinatorRestart: options.requestCoordinatorRestart }
        : {}),
    }),
  }
}

async function caller() {
  harness ??= await makeHarness()
  return harness.caller
}

/**
 * A caller that CAN restart its own process — the two context members POD-2766
 * added, which the default harness deliberately leaves unset so `activate`
 * refuses rather than claiming a restart nothing performed.
 */
async function activationHarness(opts: {
  readiness: () => ServerReadiness
  requestCoordinatorRestart?: () => void | Promise<void>
  handOffActivation?: () => Promise<'handed-off' | 'unavailable'>
}) {
  const store = await openTestStore(':memory:', readOrCreateLocalMachineId())
  const registry = await SessionRegistry.create(store, undefined, {
    instanceId: 'default',
    installationId: 'setup-test-installation',
  })
  opened.push(registry)
  registry.gateway.attachDaemon(registry.sessionStore.hostMachine!.id, () => {})
  const repos = new RepoRegistry(registry, registry.sessionStore)
  const superagent = await SuperagentService.create(registry.modules, repos, registry.sessionStore)
  const users = registry.sessionStore.users
  return appRouter.createCaller({
    registry,
    repos,
    superagent,
    users,
    capability: OPERATOR,
    principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
      parentSessionOf: () => undefined,
    }),
    readiness: opts.readiness,
    ...(opts.requestCoordinatorRestart
      ? { requestCoordinatorRestart: opts.requestCoordinatorRestart }
      : {}),
    ...(opts.handOffActivation ? { handOffActivation: opts.handOffActivation } : {}),
  })
}

const pendingOn = (stale: readonly ('mode' | 'persistence')[]): ServerReadiness => ({
  state: 'activation_pending',
  reason: 'restart_required',
  dataPlane: 'blocked',
  controlPlane: 'available',
  stale,
})

const READY: ServerReadiness = {
  state: 'ready',
  reason: null,
  dataPlane: 'available',
  controlPlane: 'available',
}

/** Does this password sign the first admin in: what "a password is set" means. */
async function adminPassword(password: string): Promise<boolean> {
  harness ??= await makeHarness()
  return await harness.credentials.verifyPassword(firstAdminMemberId(), password)
}

async function adminHasPassword(): Promise<boolean> {
  harness ??= await makeHarness()
  return await harness.credentials.hasPassword(firstAdminMemberId())
}

async function seedPassword(password: string): Promise<void> {
  harness ??= await makeHarness()
  await harness.credentials.setPassword(firstAdminMemberId(), password)
}

const priorStateDir = process.env.PODIUM_STATE_DIR!

describe('setup tRPC', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'podium-setuprtr-'))
    process.env.PODIUM_STATE_DIR = dir
    harness = undefined
    // NO TEST IN THIS FILE REACCHES THE NETWORK. `setup.connect`/`join` ask the
    // remote for its `appUrl` (PDM-34); left unstubbed that is a real DNS lookup
    // for whatever hostname a fixture invented. An unreachable remote is also
    // the self-hosted answer, so this default is the behaviour every case here
    // predates — the split-hosting cases override it with an answer.
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'))
  })
  afterEach(() => {
    setParentControlLink(undefined)
    process.env.PODIUM_STATE_DIR = priorStateDir
    harness = undefined
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  })

  it('has no host row before setup and confirms the enrolled key only after completion', async () => {
    const api = await caller()
    const machines = harness!.registry.modules.machines
    expect(
      await harness!.registry.sessionStore.machines.getMachine(machines.hostMachine!.id),
    ).toBeUndefined()
    await api.setup.complete({ publicUrl: 'https://setup.example', acknowledgeNoPassword: true })
    expect(await harness!.registry.sessionStore.machines.custodian(machines.hostMachine!.id)).toBe(
      firstAdminMemberId(),
    )
    expect(loadSupervisorState(dir).enrolledPublicKey).toBeTruthy()
  })

  /**
   * "SKIP FOR NOW" IS A FINISHED SETUP OF THIS MACHINE (POD-7924). The browser's
   * skip calls `setup.connect({ mode: 'all-in-one' })`, and on a fresh box that
   * saved the mode and nothing else: no host enrollment, so the same-machine
   * daemon flapped on "no machine credential; pair it first" for good.
   */
  it('connect to a host mode enrolls this machine and grants it to the caller', async () => {
    const api = await caller()
    const machines = harness!.registry.modules.machines
    await api.setup.connect({ mode: 'all-in-one' })
    expect(loadSupervisorState(dir).enrolledPublicKey).toBeTruthy()
    expect(await harness!.registry.sessionStore.machines.custodian(machines.hostMachine!.id)).toBe(
      firstAdminMemberId(),
    )
  })
  it('connect to client mode enrolls nothing', async () => {
    await (await caller()).setup.connect({ mode: 'client', serverUrl: 'ws://host:18787' })
    expect(loadSupervisorState(dir).enrolledPublicKey).toBeUndefined()
  })
  it('connect on a first run records the systemd choice on headless Linux (POD-7924)', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'linux' })
    vi.stubEnv('PODIUM_DESKTOP_SUPERVISED', '')
    try {
      await (await caller()).setup.connect({ mode: 'all-in-one' })
    } finally {
      Object.defineProperty(process, 'platform', platform)
      vi.unstubAllEnvs()
    }
    expect(loadConfig().persistence).toBe('systemd')
  })
  it('connect leaves the persistence answer of an already configured box alone', async () => {
    saveConfig({ mode: 'server', publicUrl: 'https://box.ts.net' })
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'linux' })
    vi.stubEnv('PODIUM_DESKTOP_SUPERVISED', '')
    try {
      await (await caller()).setup.connect({ mode: 'all-in-one' })
    } finally {
      Object.defineProperty(process, 'platform', platform)
      vi.unstubAllEnvs()
    }
    expect(loadConfig().persistence).toBeUndefined()
  })

  it('lists network options', async () => {
    expect((await (await caller()).setup.options()).map((o) => o.id)).toContain('tailscale-funnel')
  })
  it('returns the funnel command', async () => {
    expect(
      (await (await caller()).setup.commandFor({ option: 'tailscale-funnel', port: 18787 }))
        .command,
    ).toBe('tailscale funnel 18787')
  })
  it('rejects a bad URL on complete', async () => {
    await expect((await caller()).setup.complete({ publicUrl: 'nope' })).rejects.toThrow()
  })
  it('persists a normalized publicUrl + all-in-one mode after open mode is acknowledged', async () => {
    await (await caller()).setup.complete({
      publicUrl: 'https://box.ts.net/',
      acknowledgeNoPassword: true,
    })
    expect(loadConfig().publicUrl).toBe('https://box.ts.net')
    expect(loadConfig().mode).toBe('all-in-one')
  })
  it('a URL written by setup.complete prods the Connect publisher, and only when it changed (POD-4640)', async () => {
    installSetupParent()
    const store = await openTestStore(':memory:', readOrCreateLocalMachineId())
    const registry = await SessionRegistry.create(store, undefined, {
      instanceId: 'default',
      installationId: 'setup-test-installation',
    })
    opened.push(registry)
    registry.gateway.attachDaemon(registry.sessionStore.hostMachine!.id, () => {})
    const repos = new RepoRegistry(registry, registry.sessionStore)
    const superagent = await SuperagentService.create(
      registry.modules,
      repos,
      registry.sessionStore,
    )
    const publicUrlChanged = vi.fn()
    const api = appRouter.createCaller({
      registry,
      repos,
      superagent,
      users: registry.sessionStore.users,
      capability: OPERATOR,
      principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
        parentSessionOf: () => undefined,
      }),
      connect: { check: vi.fn(), publicUrlChanged },
    })
    await api.setup.complete({ publicUrl: 'https://a.example', acknowledgeNoPassword: true })
    expect(publicUrlChanged).toHaveBeenCalledTimes(1)
    await api.setup.complete({ publicUrl: 'https://a.example', acknowledgeNoPassword: true })
    expect(publicUrlChanged).toHaveBeenCalledTimes(1)
    await api.setup.complete({
      publicUrl: 'https://b.example',
      acknowledgeNoPassword: true,
      confirmUrlChange: true,
    })
    expect(publicUrlChanged).toHaveBeenCalledTimes(2)
  })
  it('info reports the current mode + publicUrl (for Settings → Access)', async () => {
    // appVersion is the baked build version ('dev' from source) [POD-838].
    const appVersion = process.env.PODIUM_APP_VERSION ?? 'dev'
    // Every layered value carries the LAYER that answered (PDM-26), so a control
    // can render disabled and name the variable holding it rather than offering
    // a write the environment overrides.
    expect(await (await caller()).setup.info()).toEqual({
      mode: null,
      modeSource: 'default',
      publicUrl: null,
      publicUrlSource: 'default',
      appUrl: null,
      appUrlSource: 'default',
      allowedOrigins: [],
      allowedOriginsSource: 'default',
      transcriptLake: 'on',
      transcriptLakeSource: 'default',
      networkOption: null,
      serverUrl: null,
      stableLink: null,
      appVersion,
    })
    await (await caller()).setup.complete({
      publicUrl: 'https://box.ts.net',
      networkOption: 'tailscale-serve',
      acknowledgeNoPassword: true,
    })
    expect(await (await caller()).setup.info()).toEqual({
      mode: 'all-in-one',
      modeSource: 'file',
      publicUrl: 'https://box.ts.net',
      publicUrlSource: 'file',
      appUrl: null,
      appUrlSource: 'default',
      allowedOrigins: [],
      allowedOriginsSource: 'default',
      transcriptLake: 'on',
      transcriptLakeSource: 'default',
      networkOption: 'tailscale-serve',
      serverUrl: null,
      stableLink: null,
      appVersion,
    })
  })
  it('complete with mode=server persists a reachable relay-only box', async () => {
    await (await caller()).setup.complete({
      publicUrl: 'https://relay.ts.net',
      mode: 'server',
      acknowledgeNoPassword: true,
    })
    expect(loadConfig().mode).toBe('server')
    expect(loadConfig().publicUrl).toBe('https://relay.ts.net')
  })
  it('sets the login password when one is supplied (network-exposed install)', async () => {
    await (await caller()).setup.complete({
      publicUrl: 'https://box.ts.net',
      password: 'launch-code',
    })
    expect(await adminPassword('launch-code')).toBe(true)
  })
  it('rejects a reachable setup without password acknowledgement', async () => {
    await expect(
      (await caller()).setup.complete({ publicUrl: 'https://box.ts.net' }),
    ).rejects.toThrow()
    expect(await adminHasPassword()).toBe(false)
  })
  it('keeps an existing password when the URL is set later (no re-ack needed)', async () => {
    await seedPassword('already-set')
    // No password + no ack must NOT throw once one is already configured — it's "keep current".
    await (await caller()).setup.complete({ publicUrl: 'https://relay.ts.net' })
    expect(loadConfig().publicUrl).toBe('https://relay.ts.net')
    expect(await adminPassword('already-set')).toBe(true) // unchanged
  })
  it('leaves auth open when no password is explicitly acknowledged', async () => {
    await (await caller()).setup.complete({
      publicUrl: 'https://box.ts.net',
      acknowledgeNoPassword: true,
    })
    expect(await adminHasPassword()).toBe(false)
  })
  /**
   * PDM-34: connect and join now ask the remote where its UI is. Nothing below
   * is about that answer — these are the pre-existing behaviours, and they must
   * be identical when the remote says nothing, which is every self-hosted
   * install and every offline test.
   */
  it('join applies a pasted join code as a daemon config', async () => {
    const code = encodeJoin({ v: 1, serverUrl: 'wss://relay', pairCode: 'P1', name: 'box' })
    expect(await (await caller()).setup.join({ code })).toEqual({ name: 'box' })
    expect(loadConfig().mode).toBe('daemon')
    expect(loadConfig().serverUrl).toBe('wss://relay')
  })
  it('join rejects a malformed code', async () => {
    await expect((await caller()).setup.join({ code: 'garbage!' })).rejects.toThrow()
  })
  it('connect persists client mode + server URL', async () => {
    await (await caller()).setup.connect({ mode: 'client', serverUrl: 'ws://host:18787' })
    expect(loadConfig().mode).toBe('client')
    expect(loadConfig().serverUrl).toBe('ws://host:18787')
  })
  it('connect persists server-only mode', async () => {
    await (await caller()).setup.connect({ mode: 'server' })
    expect(loadConfig().mode).toBe('server')
  })
  it('connect rejects client mode without a server URL', async () => {
    await expect((await caller()).setup.connect({ mode: 'client' })).rejects.toThrow()
  })

  /**
   * SPLIT HOSTING (PDM-34). The one fact a person pasting an API address or a
   * join token cannot know is that the UI is somewhere else — so the server is
   * asked, and the answer is persisted as `uiUrl` for the desktop shell to read
   * on its next launch.
   */
  describe('learning where the remote serves its UI', () => {
    const remoteAdvertises = (body: unknown) =>
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => body,
      } as Response)

    it('join records the joined server’s app host', async () => {
      const fetchMock = remoteAdvertises({ appUrl: 'https://app.meetpodium.com' })
      const code = encodeJoin({ v: 1, serverUrl: 'wss://api.meetpodium.com', pairCode: 'P1' })
      await (await caller()).setup.join({ code })
      expect(loadConfig().uiUrl).toBe('https://app.meetpodium.com')
      // Asked the server named in the TOKEN, over http(s), before writing anything.
      expect(String((fetchMock.mock.calls[0] as [URL])[0])).toBe(
        'https://api.meetpodium.com/version',
      )
    })

    it('connect records it for a client pointed at an API-only server', async () => {
      remoteAdvertises({ appUrl: 'https://app.meetpodium.com' })
      await (await caller()).setup.connect({
        mode: 'client',
        serverUrl: 'https://api.meetpodium.com',
      })
      expect(loadConfig().uiUrl).toBe('https://app.meetpodium.com')
    })

    it('leaves it unset when the remote serves its own UI', async () => {
      remoteAdvertises({ instanceId: 'i1' })
      await (await caller()).setup.connect({ mode: 'client', serverUrl: 'https://self.hosted' })
      expect(loadConfig()).not.toHaveProperty('uiUrl')
    })

    it('does not ask on behalf of a local mode, and clears a stale answer', async () => {
      const fetchMock = remoteAdvertises({ appUrl: 'https://app.meetpodium.com' })
      await (await caller()).setup.connect({
        mode: 'client',
        serverUrl: 'https://api.meetpodium.com',
      })
      fetchMock.mockClear()
      // Going back to a local all-in-one: there is no remote to ask, and the
      // previous deployment's app host must not survive the switch.
      await (await caller()).setup.connect({ mode: 'all-in-one' })
      expect(fetchMock).not.toHaveBeenCalled()
      expect(loadConfig()).not.toHaveProperty('uiUrl')
    })

    it('still joins when the remote cannot be reached', async () => {
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'))
      const code = encodeJoin({ v: 1, serverUrl: 'wss://relay', pairCode: 'P1', name: 'box' })
      expect(await (await caller()).setup.join({ code })).toEqual({ name: 'box' })
      expect(loadConfig().mode).toBe('daemon')
      expect(loadConfig()).not.toHaveProperty('uiUrl')
    })
  })
  it('reports the update channel (default stable)', async () => {
    expect(await (await caller()).setup.channel()).toMatchObject({
      channel: 'stable',
      envForced: false,
    })
  })
  it('reports the dev shell endpoint from the deployment public URL', async () => {
    saveConfig({
      ...loadConfig(),
      updateChannel: 'dev',
      publicUrl: 'https://podium.test/',
    })
    expect(await (await caller()).setup.channel()).toMatchObject({
      channel: 'dev',
      desktopUpdateEndpoint: 'https://podium.test/updates/feed/dev/latest.json',
    })
    expect(
      desktopUpdaterEndpoint('dev', 'http://127.0.0.1:18787'),
      'an all-in-one page origin must never become a native updater endpoint',
    ).toBeUndefined()
  })
  it('sets the update channel and persists it', async () => {
    // POD-1882: the mutation answers with the EFFECTIVE fleet default, not a bare
    // string, so the caller learns whether the environment overrode the write.
    expect(await (await caller()).setup.setChannel({ channel: 'edge' })).toMatchObject({
      channel: 'edge',
      envForced: false,
    })
    expect(await (await caller()).setup.channel()).toMatchObject({
      channel: 'edge',
      envForced: false,
    })
    expect(loadConfig().updateChannel).toBeUndefined()
    expect((await harness!.settings.getSettings()).deployment.updateChannel).toBe('edge')
  })

  describe('hosted workspace admin', () => {
    const restart = vi.fn()

    beforeEach(async () => {
      restart.mockClear()
      harness = await makeHarness({
        mode: 'hosted',
        readiness: () => pendingOn(['mode']),
        requestCoordinatorRestart: restart,
      })
      expect(harness.registry.sessionStore.hostMachine).toBeNull()
      saveConfig({
        mode: 'server',
        publicUrl: 'https://host.example.com',
        appUrl: 'https://app.example.com',
        serverUrl: 'wss://upstream.example.com',
        allowedOrigins: ['https://app.example.com'],
        networkOption: 'cloudflare-tunnel',
        updateChannel: 'dev',
        updateScope: 'all',
        transcriptLake: 'on',
      })
      vi.mocked(globalThis.fetch).mockClear()
    })
    afterEach(() => vi.unstubAllEnvs())

    async function expectHostRefusal(run: () => Promise<unknown>) {
      const path = join(dir, 'config.json')
      const before = readFileSync(path, 'utf8')
      const attempt = run()
      await expect(attempt).rejects.toBeInstanceOf(HostedModeRefusal)
      await expect(attempt).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        feature: 'host-setup',
      })
      expect(readFileSync(path, 'utf8')).toBe(before)
      expect(globalThis.fetch).not.toHaveBeenCalled()
      expect(restart).not.toHaveBeenCalled()
      expect(await adminHasPassword()).toBe(false)
    }

    it('refuses setup.complete before writing configuration or credentials', async () => {
      await expectHostRefusal(() =>
        harness!.caller.setup.complete({
          publicUrl: 'https://replacement.example.com',
          password: 'workspace-password',
          confirmUrlChange: true,
        }),
      )
    })

    it('refuses setup.join before probing or enrolling the host', async () => {
      const code = encodeJoin({ v: 1, serverUrl: 'wss://remote.example.com', pairCode: 'P1' })
      await expectHostRefusal(() => harness!.caller.setup.join({ code }))
    })

    it('refuses setup.connect before probing or repointing the host', async () => {
      await expectHostRefusal(() =>
        harness!.caller.setup.connect({
          mode: 'client',
          serverUrl: 'https://remote.example.com',
        }),
      )
    })

    it('refuses setup.activate even when a restart is available and pending', async () => {
      await expectHostRefusal(() => harness!.caller.setup.activate())
    })

    it('returns only workspace transcript preferences from setup.info', async () => {
      const settings = await harness!.settings.getSettings()
      await harness!.settings.setSettings({
        ...settings,
        transcripts: { ...settings.transcripts, mirror: false },
      })
      vi.stubEnv('PODIUM_TRANSCRIPT_LAKE', 'on')
      expect(await harness!.caller.setup.info()).toEqual({
        scope: 'workspace',
        transcriptLake: 'off',
        transcriptLakeSource: 'settings',
      })
    })

    it('returns only the workspace fleet channel from setup.channel', async () => {
      await harness!.settings.updateDeployment({ updateChannel: 'edge' })
      vi.stubEnv('PODIUM_UPDATE_CHANNEL', 'dev')
      expect(await harness!.caller.setup.channel()).toEqual({
        scope: 'workspace',
        channel: 'edge',
        envForced: false,
        channelSource: 'settings',
        configured: 'edge',
      })
    })

    it('returns only workspace keys and provenance from setup.provenance', async () => {
      await harness!.settings.updateDeployment({ updateChannel: 'edge' })
      vi.stubEnv('PODIUM_UPDATE_CHANNEL', 'dev')
      vi.stubEnv('PODIUM_AGENT_HOME', '/host/agent-home')
      vi.stubEnv('PODIUM_TELEMETRY', 'off')
      expect(await harness!.caller.setup.provenance()).toEqual({
        updateChannel: { source: 'settings' },
        transcriptLake: { source: 'default' },
        connectEnabled: { source: 'default' },
        telemetryUsage: { source: 'default' },
        telemetryCrash: { source: 'default' },
        authOpenMode: { source: 'default' },
        telemetryInstallId: { source: 'default' },
        telemetrySince: { source: 'default' },
      })
    })

    it('keeps setup.setChannel within its workspace and leaves host config intact', async () => {
      const store = harness!.registry.sessionStore
      const otherWorkspace = asWorkspaceId('ws_other')
      await store.database.provisionWorkspace(otherWorkspace)
      const other = await store.database.workspace(otherWorkspace)
      const beforeOther = await other.settings.getSettings()
      const beforeConfig = readFileSync(join(dir, 'config.json'), 'utf8')
      const refresh = vi
        .spyOn(harness!.registry.modules.updates, 'refreshTarget')
        .mockResolvedValue(true)
      vi.stubEnv('PODIUM_UPDATE_CHANNEL', 'dev')
      expect(await harness!.caller.setup.setChannel({ channel: 'edge' })).toEqual({
        scope: 'workspace',
        channel: 'edge',
        envForced: false,
        channelSource: 'settings',
        configured: 'edge',
      })
      expect((await harness!.settings.getSettings()).deployment.updateChannel).toBe('edge')
      expect(await other.settings.getSettings()).toEqual(beforeOther)
      expect(readFileSync(join(dir, 'config.json'), 'utf8')).toBe(beforeConfig)
      expect(refresh).toHaveBeenCalledExactlyOnceWith('edge')
    })

    it('keeps the static setup.options and setup.commandFor helpers available', async () => {
      expect(await harness!.caller.setup.options()).not.toHaveLength(0)
      expect(
        await harness!.caller.setup.commandFor({ option: 'tailscale-funnel', port: 18787 }),
      ).toMatchObject({ command: 'tailscale funnel 18787' })
    })
  })
})

/**
 * POD-2766 — SETTING A PASSWORD MUST NOT LOOK LIKE A RECONFIGURATION.
 *
 * The incident, end to end and in one place: `setup.complete` carries the login
 * password, so an operator setting one on a live box called it; it back-filled
 * `persistence`, which the running process compares against what it booted with;
 * readiness went `activation_pending`; the data plane closed; and login sits
 * behind the data plane, so the person who could restart it was locked out.
 *
 * These tests run the real command against a real config file and derive real
 * readiness from it — no stubbed diff — because the defect lived exactly in the
 * seam between the two.
 */
describe('a credential change does not trip the topology guard [POD-2766]', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'podium-activation-'))
    process.env.PODIUM_STATE_DIR = dir
    harness = undefined
  })
  afterEach(() => {
    setParentControlLink(undefined)
    process.env.PODIUM_STATE_DIR = priorStateDir
    harness = undefined
    rmSync(dir, { recursive: true, force: true })
  })

  /** Readiness for a process that booted with whatever is on disk RIGHT NOW —
   *  the honest way to model "the server was already running when this call
   *  arrived". */
  function readinessAsIfBootedNow() {
    const bootConfig = loadConfig()
    return createServerReadiness({ bootConfig, hasLiveAgentMachine: () => true })
  }

  it('leaves readiness untouched when only the password changes', async () => {
    // A CONTAINER, which is the shape that broke: it runs the binary directly, so
    // its config records no `persistence` — which at config v2 is an ANSWER
    // ("not headless-managed"), not a gap waiting to be filled.
    saveConfig({ mode: 'all-in-one', publicUrl: 'https://sandbox.example.com' })
    const readiness = readinessAsIfBootedNow()
    expect(readiness()).toMatchObject({ state: 'ready', dataPlane: 'available' })

    await (await caller()).setup.complete({
      publicUrl: 'https://sandbox.example.com',
      password: 'operator',
    })

    expect(await adminPassword('operator')).toBe(true)
    // THE ASSERTION THIS ISSUE EXISTS FOR.
    expect(readiness()).toMatchObject({ state: 'ready', dataPlane: 'available' })
    // And the reason it holds: the box's own answer about how it is supervised
    // was not overwritten by a call that had nothing to say about it.
    expect(loadConfig().persistence).toBeUndefined()
  })

  it('still records a persistence choice on a genuinely first run', async () => {
    // The back-fill is not deleted, only scoped. A box that has never chosen a
    // mode is choosing everything now, and the web setup cannot self-daemonize —
    // recording the choice for the next `podium` invocation is the whole point.
    // The back-fill is `systemd` only on a headless Linux box (POD-5983), so pin
    // that host shape rather than inherit whatever machine runs the test.
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'linux' })
    vi.stubEnv('PODIUM_DESKTOP_SUPERVISED', '')
    try {
      await (await caller()).setup.complete({
        publicUrl: 'https://box.ts.net',
        acknowledgeNoPassword: true,
      })
    } finally {
      Object.defineProperty(process, 'platform', platform)
      vi.unstubAllEnvs()
    }
    expect(loadConfig().persistence).toBe('systemd')
  })

  it('still blocks the data plane when a boot-relevant field really changes', async () => {
    // The guard is CORRECT and stays armed. This is the case it exists for: the
    // running process is all-in-one and the file now says server-only.
    saveConfig({ mode: 'all-in-one', publicUrl: 'https://box.ts.net' })
    const readiness = readinessAsIfBootedNow()
    await (await caller()).setup.complete({
      publicUrl: 'https://box.ts.net',
      mode: 'server',
      acknowledgeNoPassword: true,
    })
    expect(readiness()).toMatchObject({
      state: 'activation_pending',
      dataPlane: 'blocked',
      controlPlane: 'available',
      stale: ['mode'],
    })
  })
})

describe('setup.activate — the restart an operator can actually reach [POD-2766]', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'podium-activate-'))
    process.env.PODIUM_STATE_DIR = dir
    harness = undefined
  })
  afterEach(() => {
    setParentControlLink(undefined)
    process.env.PODIUM_STATE_DIR = priorStateDir
    harness = undefined
    rmSync(dir, { recursive: true, force: true })
  })

  it('restarts the process when the instance is activation-pending', async () => {
    const restart = vi.fn()
    const result = await (
      await activationHarness({
        readiness: () => pendingOn(['persistence']),
        requestCoordinatorRestart: restart,
      })
    ).setup.activate()
    expect(restart).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ state: 'restarting', stale: ['persistence'] })
  })

  it('refuses on a healthy instance, so it never becomes a remote bounce lever', async () => {
    const restart = vi.fn()
    await expect(
      (
        await activationHarness({
          readiness: () => READY,
          requestCoordinatorRestart: restart,
        })
      ).setup.activate(),
    ).rejects.toThrow(/nothing to activate/i)
    expect(restart).not.toHaveBeenCalled()
  })

  /**
   * THE RESTART IS AN ASK NOW, AND ITS REFUSAL IS THIS CALL'S REFUSAL (POD-3763).
   *
   * The installed shape's restart asks its supervisor over the private line and
   * reports machine-cannot-restart by rejecting. Left un-awaited — which it was
   * while the closure was synchronous and this parameter was typed `() => void`
   * — that rejection would escape as an unhandled rejection and this call would
   * answer "restarting" to an operator whose server is not going anywhere.
   */
  it('surfaces a restart the supervisor refused, instead of answering restarting', async () => {
    const restart = vi.fn(async () => {
      throw new Error('machine-cannot-restart: no supervising parent to hand over to (no-parent)')
    })
    await expect(
      (
        await activationHarness({
          readiness: () => pendingOn(['persistence']),
          requestCoordinatorRestart: restart,
        })
      ).setup.activate(),
    ).rejects.toThrow(/machine-cannot-restart/)
    expect(restart).toHaveBeenCalledTimes(1)
  })

  it('says so, rather than pretending, when the installation cannot restart itself', async () => {
    await expect(
      (await activationHarness({ readiness: () => pendingOn(['mode']) })).setup.activate(),
    ).rejects.toThrow(/cannot restart itself/i)
  })

  /**
   * THE TEMPORARY SETUP PROCESS (POD-7924). A `podium` started by hand after an
   * install without a terminal has no supervising parent, so it has no
   * coordinator restart. Its launcher can still hand the activation to a fresh
   * `podium restart`, which replaces this process with the managed install.
   */
  it('hands the activation to the launcher when no parent can restart it', async () => {
    const handOff = vi.fn(async () => 'handed-off' as const)
    const result = await (
      await activationHarness({
        readiness: () => pendingOn(['mode', 'persistence']),
        handOffActivation: handOff,
      })
    ).setup.activate()
    expect(handOff).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ state: 'restarting', stale: ['mode', 'persistence'] })
  })

  it('prefers the supervising parent over the launcher hand-off', async () => {
    const restart = vi.fn()
    const handOff = vi.fn(async () => 'handed-off' as const)
    await (
      await activationHarness({
        readiness: () => pendingOn(['persistence']),
        requestCoordinatorRestart: restart,
        handOffActivation: handOff,
      })
    ).setup.activate()
    expect(restart).toHaveBeenCalledTimes(1)
    expect(handOff).not.toHaveBeenCalled()
  })

  it('names the one command to run when nothing here can restart', async () => {
    await expect(
      (
        await activationHarness({
          readiness: () => pendingOn(['mode']),
          handOffActivation: async () => 'unavailable',
        })
      ).setup.activate(),
    ).rejects.toThrow(/run `podium restart` on the server/i)
  })

  it('refuses a member: a session must not let anyone drop everyone else transport', async () => {
    // The contract's `admin` floor, enforced in the service the way this family
    // enforces everything (see `setLoginRequired`, which verifies the caller's own
    // credential rather than leaning on the router).
    const restart = vi.fn()
    const service = new InstanceService({
      callerUserId: firstAdminMemberId(),
      users: {
        get: () => ({
          id: firstAdminMemberId(),
          displayName: 'Member',
          email: null,
          role: 'member',
          createdAt: '2026-01-01T00:00:00Z',
          disabledAt: null,
        }),
        writeProfile: () => {},
      },
      readiness: () => pendingOn(['persistence']),
      requestCoordinatorRestart: restart,
    })
    await expect(service.activate()).rejects.toThrow(/only an admin/i)
    expect(restart).not.toHaveBeenCalled()
  })
})

/**
 * POD-1882. Writing the fleet default is not just a config write: every machine
 * with no pin of its own re-resolves against it. The mutation must therefore not
 * answer — and clients must not be told — until the NEW channel's target has
 * loaded, or the projection ships a new channel beside the old channel's target
 * and nothing ever corrects it.
 */
describe('fleet default channel refresh ordering', () => {
  it('broadcasts only after the new channel target has resolved', async () => {
    const order: string[] = []
    let releaseTarget: (() => void) | undefined
    const refreshTarget = vi.fn(
      (_channel: string) =>
        new Promise<void>((resolve) => {
          order.push('refreshTarget:start')
          releaseTarget = () => {
            order.push('refreshTarget:done')
            resolve()
          }
        }),
    )
    const broadcast = vi.fn(() => {
      order.push('broadcast')
    })

    await caller()
    const service = new InstanceService({
      settings: harness!.settings,
      callerUserId: firstAdminMemberId(),
      onFleetChannelChanged: async (channel) => {
        await refreshTarget(channel)
        broadcast()
      },
    })

    const mutation = service.setChannel('edge')
    await vi.waitFor(() => expect(refreshTarget).toHaveBeenCalledWith('edge'))

    // The target is still loading, so nothing has been projected yet.
    expect(refreshTarget).toHaveBeenCalledWith('edge')
    expect(broadcast).not.toHaveBeenCalled()

    releaseTarget?.()
    const result = await mutation

    expect(order).toEqual(['refreshTarget:start', 'refreshTarget:done', 'broadcast'])
    expect(result.channel).toBe('edge')
  })

  it('refuses the write when the environment forces the channel', async () => {
    const prior = process.env.PODIUM_UPDATE_CHANNEL
    process.env.PODIUM_UPDATE_CHANNEL = 'dev'
    try {
      const onFleetChannelChanged = vi.fn(async () => {})
      const service = new InstanceService({
        callerUserId: firstAdminMemberId(),
        onFleetChannelChanged,
      })

      expect(service.channel()).toMatchObject({ channel: 'dev', envForced: true })
      await expect(service.setChannel('stable')).rejects.toThrow(/PODIUM_UPDATE_CHANNEL/)
      // A refused write must not have re-broadcast anything either.
      expect(onFleetChannelChanged).not.toHaveBeenCalled()
    } finally {
      if (prior === undefined) delete process.env.PODIUM_UPDATE_CHANNEL
      else process.env.PODIUM_UPDATE_CHANNEL = prior
    }
  })
})

/**
 * ONE provenance surface (PDM-26). The web reads this once and every settings
 * control asks it the same question, instead of a per-key `envForced` boolean
 * growing next to each accessor it can drift from.
 */
describe('instance provenance', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('names a layer for every layered key', () => {
    const provenance = new InstanceService({}).provenance()
    for (const key of LAYERED_KEYS) {
      expect(provenance[key]).toBeDefined()
      expect(['env', 'file', 'default']).toContain(provenance[key]?.source)
    }
  })

  it('reports env AND the variable to unset when one is set', () => {
    vi.stubEnv('PODIUM_UPDATE_CHANNEL', 'edge')
    vi.stubEnv('PODIUM_MODE', 'server')
    const provenance = new InstanceService({}).provenance()
    expect(provenance.updateChannel).toEqual({ source: 'env', env: 'PODIUM_UPDATE_CHANNEL' })
    expect(provenance.mode).toEqual({ source: 'env', env: 'PODIUM_MODE' })
  })

  it('reports file when config.json answered, and never leaks the value', () => {
    saveConfig({ ...loadConfig(), updateChannel: 'edge' })
    const provenance = new InstanceService({}).provenance()
    expect(provenance.updateChannel).toEqual({ source: 'file' })
  })

  it('channel() derives envForced from file provenance and reports the update scope', () => {
    saveConfig({ ...loadConfig(), updateChannel: 'edge' })
    vi.stubEnv('PODIUM_UPDATE_SCOPE', 'fleet-only')
    expect(new InstanceService({}).channel()).toMatchObject({
      envForced: true,
      channelSource: 'file',
      updateScope: 'fleet-only',
      updateScopeSource: 'env',
    })
  })

  it('refuses setup.connect and setup.join when the environment owns the mode', async () => {
    vi.stubEnv('PODIUM_MODE', 'server')
    const service = new InstanceService({ callerUserId: firstAdminMemberId() })
    // Both refuse BEFORE the remote is asked anything (PDM-34 made them async): a
    // deployment whose mode the environment owns must not even be probed.
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    await expect(service.connect({ mode: 'all-in-one' })).rejects.toThrow(/PODIUM_MODE/)
    await expect(service.join('anything')).rejects.toThrow(/PODIUM_MODE/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses setup.complete when the environment owns the public URL', async () => {
    vi.stubEnv('PODIUM_PUBLIC_URL', 'https://api.example')
    const service = new InstanceService({ callerUserId: firstAdminMemberId() })
    await expect(
      service.complete({ publicUrl: 'https://other.example', acknowledgeNoPassword: true }),
    ).rejects.toThrow(/PODIUM_PUBLIC_URL/)
  })
})
