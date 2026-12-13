import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { driverContextFor, HOME_HARNESS_KINDS, type Inventory } from '@podium/model'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import {
  type DaemonMessage,
  MACHINE_REPORT_KINDS,
  type MachineHarnessVersionReport,
} from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reportHarnessProbe, withHarnessVersionReporting } from '../harness-version-reporting'
import { MachineQueryRunner, machineQueryKinds } from '../machine-queries'
import { memoryMarkers, SessionAccessStore } from './access'

// The machine runtime owns the real CLI probe. This fake keeps the test on the
// report/cache/rebuild behavior and proves the handler enters through that root.
const buildInventory = vi.fn<() => Promise<Inventory>>()
// Same reasoning for the model probe (POD-1466): it shells out to grok/cursor/
// opencode/codex and calls the Anthropic models API. The mock records the OPTIONS
// it was handed, because "which home did it read the claude login from" is the
// part of the daemon's wiring worth pinning.
const probeModels = vi.fn<(opts: unknown) => Promise<Record<string, unknown[]>>>()
vi.mock('@podium/harness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@podium/harness')>()),
  probeAllModels: (opts: unknown) => probeModels(opts),
  // The fixture versions below are older than the real policies admit; the
  // mock admits exactly those strings so the tests pin the projection shape
  // (which rows appear) rather than the policies' floors.
  gateHarnessVersion: vi.fn((_policy: unknown, output: string) =>
    output === 'codex-cli 0.101.0' || output === 'grok 0.3.0' || output === '1.2.3'
      ? 'verified'
      : 'too-old',
  ),
}))
vi.mock('../runtime/version-probe', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../runtime/version-probe')>()),
  codexAppServerVersionProbe: vi.fn(() => new Promise(() => {})),
  grokAcpVersionProbe: vi.fn(() => new Promise(() => {})),
  opencodeVersionProbe: vi.fn(() => new Promise(() => {})),
  opencode2VersionProbe: vi.fn(async () => ({ drivable: true })),
}))

import {
  AGENT_MANIFESTS,
  CODEX_VERSION_POLICY,
  GROK_ACP_VERSION_POLICY,
  gateHarnessVersion,
  HARNESS_KINDS,
  OPENCODE_VERSION_POLICY,
} from '@podium/harness'
import { daemonDatabaseIdentity, machineReportsOf } from '../db'
import {
  fakeReportServerState,
  loopbackReportServer,
  type ReceivedFrame,
} from '../fixtures/report-server'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from '../fixtures/report-store'
import { HomeRegistry } from '../homes/registry'
import { MachineModels } from '../machine-models'
import { MachineReportSender } from '../machine-reports/sender'
import {
  codexAppServerVersionProbe,
  grokAcpVersionProbe,
  opencode2VersionProbe,
  opencodeVersionProbe,
} from '../runtime/version-probe'
import {
  type RecordedInventoryReports,
  recordInventoryReports,
} from '../test-support/inventory-reports'
import type { DaemonContext } from './context'
import {
  DEFAULT_INVENTORY_REFRESH_INTERVAL_MS,
  driverCapabilityInventory,
  FIRST_MINUTES_PROBE_INTERVAL_MS,
  FIRST_MINUTES_PROBE_WINDOW_MS,
  probeModelCatalog,
  refreshInventory,
  reportInventory,
  runtimeDriverInventory,
  startInventoryRefresh,
  terminalRuntimeDriverInventory,
} from './inventory'

const INV: Inventory = {
  os: 'linux',
  arch: 'x64',
  agents: [{ kind: 'claude-code', installed: true, login: { state: 'in' } }],
  tools: [{ name: 'gh', installed: false }],
}
const withBaselineDrivers = (inventory: Inventory, homePath = '/home/u'): Inventory => ({
  ...inventory,
  homePath,
  runtimeDrivers: runtimeDriverInventory(inventory),
  driverCapabilities: driverCapabilityInventory(runtimeDriverInventory(inventory)),
})
const HEADLESS_INV: Inventory = {
  ...INV,
  agents: [
    ...INV.agents,
    { kind: 'codex', installed: true, version: 'codex-cli 0.101.0', login: { state: 'in' } },
    { kind: 'grok', installed: true, version: 'grok 0.3.0', login: { state: 'in' } },
    { kind: 'opencode', installed: true, version: '1.2.3', login: { state: 'in' } },
  ],
}
const LOGGED_OUT_INV: Inventory = {
  ...INV,
  agents: [{ kind: 'claude-code', installed: true, login: { state: 'out' } }],
}

const TIMED_OUT_INV: Inventory = {
  ...INV,
  agents: [
    {
      kind: 'claude-code',
      installed: null,
      probeError: { reason: 'timed-out', timeoutMs: 60_000 },
      login: { state: 'in' },
    },
  ],
}

describe('terminalRuntimeDriverInventory', () => {
  /**
   * Stated literally, not derived (POD-4737): the report tests below spread
   * terminalRuntimeDriverInventory() into their expectations, so they compare
   * the function with itself and stay green when a harness's row goes missing
   * (verified: dropping Codex's row keeps them 18/18). These six literal rows
   * — one generic-pty terminal per shipped harness, registry order — turn red
   * the moment the reader stops reporting one. Test files are outside the
   * vendor-boundary lint, so the literals are allowed here.
   */
  it('reports one generic-pty terminal row per shipped harness', () => {
    expect(terminalRuntimeDriverInventory()).toEqual([
      { harness: 'claude-code', id: 'generic-pty', family: 'terminal' },
      { harness: 'codex', id: 'generic-pty', family: 'terminal' },
      { harness: 'grok', id: 'generic-pty', family: 'terminal' },
      { harness: 'opencode', id: 'generic-pty', family: 'terminal' },
      { harness: 'cursor', id: 'generic-pty', family: 'terminal' },
      { harness: 'pi', id: 'generic-pty', family: 'terminal' },
      { harness: 'antigravity', id: 'generic-pty', family: 'terminal' },
    ])
  })
})

describe('machine context inventory', () => {
  afterEach(() => vi.restoreAllMocks())
  it('nests support by canonical driver, then harness, without starting a native probe', () => {
    const capability = { summary: 'passive' as const, detail: 'on-demand' as const }
    const probe = vi.fn(async () => ({ status: 'available' as const }))
    vi.spyOn(AGENT_MANIFESTS.codex.runtime.context, 'forDriver').mockImplementation((driver) =>
      driver === 'generic-pty'
        ? { supported: true, value: { capability, probe, bind: vi.fn() } }
        : { supported: false, reason: 'Synthetic driver has no context implementation' },
    )
    vi.spyOn(AGENT_MANIFESTS.cursor.runtime.context, 'forDriver').mockReturnValue({
      supported: false,
      reason: 'Synthetic harness has no context implementation',
    })
    const catalog = driverCapabilityInventory(runtimeDriverInventory(HEADLESS_INV))
    // Two harnesses on the shared terminal driver keep separate entries.
    expect(driverContextFor(catalog, 'generic-pty', 'codex')).toEqual({
      capability,
      availability: {
        status: 'unavailable',
        reason: {
          code: 'not-probed',
          message: 'Native context availability requires an attributable session observation',
        },
      },
    })
    expect(driverContextFor(catalog, 'generic-pty', 'cursor')).toEqual({
      availability: {
        status: 'unsupported',
        reason: {
          code: 'unsupported-implementation',
          message: 'Synthetic harness has no context implementation',
        },
      },
    })
    expect(Object.keys(catalog['generic-pty']?.context ?? {})).toEqual(
      terminalRuntimeDriverInventory().map((row) => row.harness),
    )
    // Compaction on request is its own declaration (POD-7657): codex's
    // app-server compacts even where context observation is declined.
    expect(catalog['codex-app-server']?.context).toEqual({
      codex: {
        availability: {
          status: 'unsupported',
          reason: {
            code: 'unsupported-implementation',
            message: 'Synthetic driver has no context implementation',
          },
        },
        compact: true,
      },
    })
    // The old flat row shape is gone, not kept beside the record.
    expect(Object.values(catalog).every((record) => Object.keys(record).join() === 'context')).toBe(
      true,
    )
    expect(probe).not.toHaveBeenCalled()
  })

  it('covers every declared headless mechanism without changing launch inventory bytes', () => {
    const capability = { summary: 'passive' as const, detail: 'on-demand' as const }
    const declared = HARNESS_KINDS.filter((harness) => AGENT_MANIFESTS[harness].headless.supported)
    for (const harness of declared)
      vi.spyOn(AGENT_MANIFESTS[harness].runtime.context, 'forDriver').mockReturnValue({
        supported: true,
        value: { capability, probe: vi.fn(), bind: vi.fn() },
      })
    const drivers = runtimeDriverInventory(HEADLESS_INV)
    const launchBytes = JSON.stringify(drivers)
    const catalog = driverCapabilityInventory(drivers)
    expect(declared.length).toBeGreaterThan(1)
    expect(Object.keys(catalog.headless?.context ?? {})).toEqual(declared)
    for (const harness of declared)
      expect(driverContextFor(catalog, 'headless', harness)?.capability).toBe(capability)
    expect(JSON.stringify(drivers)).toBe(launchBytes)
    expect(drivers.some((row) => row.id === 'headless')).toBe(false)
    expect(drivers.every((row) => !Object.hasOwn(row, 'context'))).toBe(true)
  })

  it('states an admitted headless row once beside the declared ones', () => {
    const catalog = driverCapabilityInventory([
      { harness: 'codex', id: 'headless', family: 'server' },
    ])
    const declared = HARNESS_KINDS.filter((harness) => AGENT_MANIFESTS[harness].headless.supported)
    expect(Object.keys(catalog.headless?.context ?? {}).sort()).toEqual(
      [...new Set(['codex', ...declared])].sort(),
    )
  })

  it('canonicalizes inventory driver aliases at the authority boundary', () => {
    const catalog = driverCapabilityInventory([
      { harness: 'claude-code', id: 'claude-pty', family: 'terminal' },
      { harness: 'claude-code', id: 'generic-pty', family: 'terminal' },
    ])
    expect(Object.hasOwn(catalog, 'claude-pty')).toBe(false)
    expect(Object.keys(catalog['generic-pty']?.context ?? {})).toEqual(['claude-code'])
  })

  it('keeps the Antigravity terminal decline through the same generic entry', () => {
    const catalog = driverCapabilityInventory(terminalRuntimeDriverInventory())
    expect(driverContextFor(catalog, 'generic-pty', 'antigravity')).toMatchObject({
      availability: { status: 'unsupported', reason: { code: 'unsupported-implementation' } },
    })
    expect(driverContextFor(catalog, 'generic-pty', 'antigravity')?.capability).toBeUndefined()
  })
})

let seq = 0
/** A ctx that only wires what reportInventory touches, with a fresh homeDir per
 *  test so the module-global cache never bleeds across cases. */
function makeCtx(): {
  ctx: DaemonContext
  sent: DaemonMessage[]
  recorded: RecordedInventoryReports
  versions: MachineHarnessVersionReport[]
} {
  const versions: MachineHarnessVersionReport[] = []
  const sent: DaemonMessage[] = []
  const recorded = recordInventoryReports()
  const ctx = {
    send: (m: DaemonMessage) => sent.push(m),
    machineId: 'm-test',
    homeDir: `/fake/home/${seq++}`,
    agentRuntime: { inventory: () => buildInventory() },
    access: new SessionAccessStore({ markers: memoryMarkers() }),
    inventoryValues: recorded.reports,
    machineHarnessVersionReport: {
      set: (body: MachineHarnessVersionReport) => versions.push(body),
    },
  } as unknown as DaemonContext
  return { ctx, sent, recorded, versions }
}

function makeRuntimeCtx(opencode2Executable?: string): {
  ctx: DaemonContext
  sent: DaemonMessage[]
  recorded: RecordedInventoryReports
  current: ReturnType<typeof vi.fn>
  refresh: ReturnType<typeof vi.fn>
  reprobe: ReturnType<typeof vi.fn>
} {
  const sent: DaemonMessage[] = []
  const recorded = recordInventoryReports()
  const snapshot = {
    inventory: withBaselineDrivers(INV),
    commandEnvironment: {
      machineHome: '/home/u',
      env: {},
      resolve: (name: string) => (name === 'opencode2' ? opencode2Executable : undefined),
    },
  }
  const current = vi.fn(async () => snapshot)
  const refresh = vi.fn(async () => snapshot)
  const reprobe = vi.fn(async () => snapshot)
  const ctx = {
    send: (message: DaemonMessage) => sent.push(message),
    machineId: 'm-runtime',
    agentRuntime: { inventory: async () => INV },
    harnessRuntime: {
      current,
      refresh,
      reprobe,
      isCurrent: (candidate: unknown) => candidate === snapshot,
    },
    access: new SessionAccessStore({ markers: memoryMarkers() }),
    inventoryValues: recorded.reports,
  } as unknown as DaemonContext
  return { ctx, sent, recorded, current, refresh, reprobe }
}

describe('daemon inventory reporting (#222)', () => {
  beforeEach(() => buildInventory.mockReset().mockResolvedValue(INV))
  afterEach(() => vi.restoreAllMocks())

  it('sets the machineInventory value to the built inventory', async () => {
    const { ctx, sent, recorded } = makeCtx()
    await reportInventory(ctx)
    expect(recorded.inventories).toEqual([withBaselineDrivers(INV, ctx.homeDir)])
    expect(recorded.probes()).toBe(1)
    // No inventory frame: the value report is the one path (POD-8005).
    expect(sent).toEqual([])
  })

  it('sets the served harness descriptors as their own value (POD-4475)', async () => {
    const { ctx, recorded } = makeCtx()
    await reportInventory(ctx)
    const descriptors = recorded.descriptors[0]
    expect(descriptors?.find((d) => d.kind === 'claude-code')).toMatchObject({
      label: 'Claude Code',
      shortLabel: 'Claude',
      available: { installed: true, loggedIn: true },
    })
    // A harness the inventory probe never saw is still described (from the
    // registry), with availability honestly false.
    expect(descriptors?.find((d) => d.kind === 'codex')).toMatchObject({
      label: 'Codex',
      available: { installed: false, loggedIn: false },
    })
  })

  it('re-probes the production runtime on reconnect instead of replaying its snapshot', async () => {
    const { ctx, recorded, current, reprobe } = makeRuntimeCtx()
    await reportInventory(ctx)
    expect(reprobe).toHaveBeenCalledTimes(1)
    expect(current).not.toHaveBeenCalled()
    expect(recorded.inventories).toEqual([withBaselineDrivers(INV, '/home/u')])
  })

  it('advertises OpenCode 2 only after probing the generation-resolved executable', async () => {
    const { ctx, recorded } = makeRuntimeCtx('/agent-home/bin/opencode2')

    await reportInventory(ctx)

    // That installation, as a probe target (POD-6546), under the snapshot's env.
    expect(opencode2VersionProbe).toHaveBeenCalledWith(
      expect.objectContaining({ executable: '/agent-home/bin/opencode2' }),
      expect.any(Object),
    )
    expect(recorded.inventories[0]).toMatchObject({
      runtimeDrivers: expect.arrayContaining([
        expect.objectContaining({
          harness: 'opencode',
          id: 'opencode2-server',
          family: 'server',
        }),
      ]),
    })
  })

  it('projects headless availability from the completed inventory without driver probes', async () => {
    const { ctx, recorded } = makeCtx()
    buildInventory.mockResolvedValueOnce(HEADLESS_INV)

    await reportInventory(ctx)

    expect(gateHarnessVersion).toHaveBeenCalledWith(CODEX_VERSION_POLICY, 'codex-cli 0.101.0')
    expect(gateHarnessVersion).toHaveBeenCalledWith(GROK_ACP_VERSION_POLICY, 'grok 0.3.0')
    expect(gateHarnessVersion).toHaveBeenCalledWith(OPENCODE_VERSION_POLICY, '1.2.3')
    expect(codexAppServerVersionProbe).not.toHaveBeenCalled()
    expect(grokAcpVersionProbe).not.toHaveBeenCalled()
    expect(opencodeVersionProbe).not.toHaveBeenCalled()
    expect(recorded.inventories).toEqual([
      {
        ...HEADLESS_INV,
        homePath: ctx.homeDir,
        runtimeDrivers: [
          ...terminalRuntimeDriverInventory(),
          { harness: 'claude-code', id: 'claude-sdk', family: 'server' },
          { harness: 'codex', id: 'codex-app-server', family: 'server' },
          { harness: 'grok', id: 'grok-acp', family: 'server' },
          { harness: 'opencode', id: 'opencode-server', family: 'server' },
        ],
        driverCapabilities: driverCapabilityInventory(runtimeDriverInventory(HEADLESS_INV)),
      },
    ])
  })

  it('an explicit inventory query forces a new wave and stores its values before answering', async () => {
    const { ctx, recorded, refresh, reprobe } = makeRuntimeCtx()
    await expect(
      refreshInventory(ctx, { what: ['inventory'] }, new AbortController().signal),
    ).resolves.toEqual({ changed: true })
    expect(refresh).toHaveBeenCalledOnce()
    expect(reprobe).not.toHaveBeenCalled()
    expect(recorded.inventories).toHaveLength(1)
  })

  it('caches: a second probe (reconnect) sets again without rebuilding', async () => {
    const { ctx, recorded } = makeCtx()
    await reportInventory(ctx)
    await reportInventory(ctx)
    expect(buildInventory).toHaveBeenCalledTimes(1)
    expect(recorded.inventories).toHaveLength(2)
  })

  it('does not cache a timeout, so a quieter reconnect can succeed', async () => {
    const { ctx, recorded } = makeCtx()
    buildInventory.mockResolvedValueOnce(TIMED_OUT_INV).mockResolvedValueOnce(INV)

    await reportInventory(ctx)
    await reportInventory(ctx)

    expect(buildInventory).toHaveBeenCalledTimes(2)
    expect(recorded.inventories).toEqual([
      withBaselineDrivers(TIMED_OUT_INV, ctx.homeDir),
      withBaselineDrivers(INV, ctx.homeDir),
    ])
  })

  it('an inventory query forces a rebuild of the cached fallback inventory', async () => {
    const { ctx } = makeCtx()
    await reportInventory(ctx)
    await refreshInventory(ctx, { what: ['inventory'] }, new AbortController().signal)
    expect(buildInventory).toHaveBeenCalledTimes(2)
  })

  it('an explicit reprobe refreshes the cached fallback inventory', async () => {
    const { ctx } = makeCtx()
    await reportInventory(ctx)
    await reportInventory(ctx, { reprobe: true })
    expect(buildInventory).toHaveBeenCalledTimes(2)
  })

  it('periodically rebuilds inventory and stops cleanly', async () => {
    vi.useFakeTimers()
    try {
      const { ctx, recorded } = makeCtx()
      const stop = startInventoryRefresh(ctx, 100, { intervalMs: 100, windowMs: 0 })
      await vi.advanceTimersByTimeAsync(100)
      expect(buildInventory).toHaveBeenCalledTimes(1)
      expect(recorded.inventories).toEqual([withBaselineDrivers(INV, ctx.homeDir)])
      stop()
      await vi.advanceTimersByTimeAsync(200)
      expect(buildInventory).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('looks every 10 s for the first 3 minutes after the start, then every minute', async () => {
    vi.useFakeTimers()
    try {
      const { ctx } = makeCtx()
      const stop = startInventoryRefresh(ctx)
      await vi.advanceTimersByTimeAsync(FIRST_MINUTES_PROBE_WINDOW_MS)
      expect(buildInventory).toHaveBeenCalledTimes(
        FIRST_MINUTES_PROBE_WINDOW_MS / FIRST_MINUTES_PROBE_INTERVAL_MS,
      )
      buildInventory.mockClear()
      await vi.advanceTimersByTimeAsync(DEFAULT_INVENTORY_REFRESH_INTERVAL_MS * 3)
      expect(buildInventory).toHaveBeenCalledTimes(3)
      stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not publish a pre-credential probe after its forced rebuild', async () => {
    const { ctx, recorded } = makeCtx()
    let resolveStale!: (inventory: Inventory) => void
    let resolveFresh!: (inventory: Inventory) => void
    buildInventory
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveStale = resolve
        }),
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveFresh = resolve
        }),
      )

    const stale = reportInventory(ctx)
    const fresh = reportInventory(ctx, { rebuild: true })
    expect(buildInventory).toHaveBeenCalledTimes(1)
    resolveStale(LOGGED_OUT_INV)
    await vi.waitFor(() => expect(buildInventory).toHaveBeenCalledTimes(2))
    resolveFresh(INV)
    await Promise.all([stale, fresh])

    expect(recorded.inventories).toEqual([withBaselineDrivers(INV, ctx.homeDir)])
  })

  it('coalesces forced rebuilds behind an in-flight probe wave', async () => {
    const { ctx, recorded } = makeCtx()
    let resolveStale!: (inventory: Inventory) => void
    let resolveFresh!: (inventory: Inventory) => void
    buildInventory
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveStale = resolve
        }),
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveFresh = resolve
        }),
      )

    const initial = reportInventory(ctx)
    const firstForced = reportInventory(ctx, { rebuild: true })
    const secondForced = reportInventory(ctx, { rebuild: true })
    expect(buildInventory).toHaveBeenCalledTimes(1)

    resolveStale(LOGGED_OUT_INV)
    await vi.waitFor(() => expect(buildInventory).toHaveBeenCalledTimes(2))
    resolveFresh(INV)
    await Promise.all([initial, firstForced, secondForced])

    expect(buildInventory).toHaveBeenCalledTimes(2)
    expect(recorded.inventories).toEqual([withBaselineDrivers(INV, ctx.homeDir)])
  })

  it('a failed build is never cached, never throws, and the next call retries', async () => {
    const { ctx, recorded } = makeCtx()
    buildInventory.mockRejectedValueOnce(new Error('probe blew up'))
    await expect(reportInventory(ctx)).resolves.toBeUndefined() // swallowed
    expect(recorded.inventories).toHaveLength(0)
    expect(recorded.probes()).toBe(0)
    await reportInventory(ctx) // retries because the failure wasn't cached
    expect(buildInventory).toHaveBeenCalledTimes(2)
    expect(recorded.inventories).toHaveLength(1)
  })
})

describe('daemon model probe (POD-1466)', () => {
  const MODELS = { grok: [{ value: 'grok-4.5', label: 'grok-4.5' }] }

  beforeEach(() => probeModels.mockReset().mockResolvedValue(MODELS))
  afterEach(() => vi.restoreAllMocks())

  it('returns the models of the machine it runs on', async () => {
    const { ctx } = makeCtx()
    await expect(probeModelCatalog(ctx, new AbortController().signal)).resolves.toEqual({
      byAgent: MODELS,
    })
  })

  it('reads the claude login from the daemon own home, not the process home', async () => {
    const { ctx } = makeCtx()
    await probeModelCatalog(ctx, new AbortController().signal)
    await vi.waitFor(() => expect(probeModels).toHaveBeenCalled())
    // POD-6534: the probe is handed the account (asked for by kind), not a
    // bare homeDir; its home is still the daemon's own.
    const opts = probeModels.mock.calls[0]?.[0] as {
      accountFor: (kind: string) => { home: string }
    }
    expect(opts.accountFor('claude-code').home).toBe(ctx.homeDir)
  })

  // The machine-owned reporter keeps the last list when this primitive fails.
  it('rejects a failed probe so no model value is replaced', async () => {
    const { ctx, sent } = makeCtx()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    probeModels.mockRejectedValueOnce(new Error('no cli'))
    await expect(probeModelCatalog(ctx, new AbortController().signal)).rejects.toThrow('no cli')
    expect(sent).toEqual([])
  })
})

it('reports every installed harness version as quiet, timestamped machine data', async () => {
  const { ctx, sent, versions } = makeCtx()
  buildInventory.mockResolvedValueOnce({
    ...INV,
    agents: [
      { kind: 'codex', installed: true, version: '0.154.0', login: { state: 'in' } },
      { kind: 'claude-code', installed: true, version: '2.1.50', login: { state: 'in' } },
    ],
  })
  await reportInventory(ctx)
  expect(versions).toEqual([
    {
      harness: 'codex',
      version: '0.154.0',
      probedAt: expect.any(String),
    },
    {
      harness: 'claude-code',
      version: '2.1.50',
      probedAt: expect.any(String),
    },
  ])
  expect(sent.some((message) => message.type === 'spawnError')).toBe(false)
})

describe('one login per home (credential management §10, acceptance 5)', () => {
  beforeEach(() => buildInventory.mockReset().mockResolvedValue(INV))

  it.each([
    'legacy',
    'runtime',
  ] as const)('%s reports default first, then each home alongside managed install facts', async (source) => {
    const root = mkdtempSync(join(tmpdir(), 'podium-inventory-homes-'))
    try {
      const homes = new HomeRegistry({ root: join(root, 'homes') })
      const { home } = await homes.ensure(
        'cred_cccccccc-0000-4000-8000-0000000000c5',
        'claude-code',
      )
      const { ctx, recorded } = source === 'runtime' ? makeRuntimeCtx() : makeCtx()
      Object.assign(ctx, { homes, homeDir: join(root, 'person') })
      if (source === 'runtime')
        Object.assign(ctx, {
          harnessInstalls: {
            inventory: (inventory: Inventory): Inventory => ({
              ...inventory,
              agents: inventory.agents.map((agent) => ({
                ...agent,
                install: { managed: { paused: true } },
              })),
            }),
          },
        })
      await reportInventory(ctx)
      const claude = recorded.inventories[0]?.agents[0]
      expect(claude?.logins?.map((login) => login.homeId)).toEqual(['default', home.homeId])
      expect(claude?.logins?.[0]?.state).toBe('in')
      if (source === 'runtime') expect(claude?.install?.managed?.paused).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('the inventory as two value reports (POD-8005)', () => {
  const dirs: string[] = []
  beforeEach(() => {
    buildInventory.mockReset()
  })
  afterEach(() => {
    releaseTestReportStores()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  /** Every harness installed and signed in, with five Podium homes each: a large machine. */
  async function largeMachine() {
    const dir = mkdtempSync(join(tmpdir(), 'podium-inventory-reports-'))
    dirs.push(dir)
    const homes = new HomeRegistry({ root: join(dir, 'homes') })
    for (let n = 0; n < 5; n++) {
      for (const kind of HOME_HARNESS_KINDS) {
        await homes.ensure(`cred_cccccccc-0000-4000-8000-00000000000${n}`, kind)
      }
    }
    buildInventory.mockResolvedValue({
      ...INV,
      agents: HARNESS_KINDS.map((kind) => ({
        kind,
        installed: true,
        version: '1.2.3',
        path: `/usr/local/bin/${kind}`,
        login: { state: 'in' as const, account: 'person@example.com' },
      })),
      tools: [{ name: 'gh', installed: true, version: 'gh version 2.40.0', path: '/usr/bin/gh' }],
    })
    const reports = testReportStore(join(dir, 'db'))
    const { store, kinds } = machineReportsOf(reports)
    const { ctx, sent } = makeCtx()
    Object.assign(ctx, {
      homes,
      homeDir: join(dir, 'person'),
      inventoryValues: {
        inventory: kinds.machineInventory,
        descriptors: kinds.machineHarnessDescriptors,
      },
    })
    return {
      ctx,
      sent,
      kinds,
      waiting: () => store.waiting().count,
      issued: () => store.position().issued,
    }
  }

  it('two probes of one machine give equal values: the second stores and sends nothing', async () => {
    const { ctx, waiting } = await largeMachine()
    await reportInventory(ctx, { rebuild: true })
    expect(waiting()).toBe(2)
    await reportInventory(ctx, { rebuild: true })
    await reportInventory(ctx, { reprobe: true })
    expect(buildInventory).toHaveBeenCalledTimes(3)
    expect(waiting()).toBe(2)
  })

  it('only a changed inventory schedules another model probe', async () => {
    const { ctx, kinds } = await largeMachine()
    const probe = vi.fn(async () => ({ byAgent: { codex: [] } }))
    const models = new MachineModels({ report: kinds.machineModels, probe })
    if (!ctx.inventoryValues) throw new Error('fixture inventory reports missing')
    ctx.inventoryValues.probed = (changed) => models.inventoryProbed(changed)
    try {
      await reportInventory(ctx, { rebuild: true })
      await vi.waitFor(() => expect(kinds.machineModels.values()).toHaveLength(1))
      expect(probe).toHaveBeenCalledTimes(1)
      await reportInventory(ctx, { rebuild: true })
      expect(probe).toHaveBeenCalledTimes(1)
      const inventory = await buildInventory()
      buildInventory.mockResolvedValue({
        ...inventory,
        agents: inventory.agents.map((agent) =>
          agent.kind === 'codex' ? { ...agent, login: { state: 'out' as const } } : agent,
        ),
      })
      await reportInventory(ctx, { rebuild: true })
      await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2))
    } finally {
      models.close()
    }
  })

  it('an inventory query answers true for a changed report, then false without a report or version frame', async () => {
    const { ctx, issued, waiting, sent } = await largeMachine()
    const request = { what: ['inventory' as const] }
    const started = performance.now()
    await expect(refreshInventory(ctx, request, new AbortController().signal)).resolves.toEqual({
      changed: true,
    })
    console.info(
      `All-harness inventory refresh fixture: ${(performance.now() - started).toFixed(1)} ms`,
    )
    expect(waiting()).toBe(2)
    const inventory = await buildInventory.mock.results[0]?.value
    if (!inventory) throw new Error('the fixture did not probe')
    buildInventory.mockImplementation(async () => {
      reportHarnessProbe('codex', 'codex-cli 1.2.3')
      return inventory
    })
    sent.length = 0
    const before = issued()
    await expect(
      withHarnessVersionReporting(ctx.machineHarnessVersionReport, () =>
        refreshInventory(ctx, request, new AbortController().signal),
      ),
    ).resolves.toEqual({ changed: false })
    expect(sent).toEqual([])
    expect(issued()).toBe(before)
    expect(buildInventory).toHaveBeenCalledTimes(2)
  })

  it('two simultaneous queries both answer after one probe and leave nothing running', async () => {
    const { ctx, waiting } = await largeMachine()
    const inventory = await buildInventory()
    buildInventory.mockClear()
    let release!: () => void
    buildInventory.mockImplementation(
      () =>
        new Promise<Inventory>((resolve) => {
          release = () => resolve(inventory)
        }),
    )
    const sent: DaemonMessage[] = []
    const runner = new MachineQueryRunner({
      kinds: machineQueryKinds,
      send: (frame) => sent.push(frame),
      context: () => ({
        homeDir: ctx.homeDir,
        sessions: ctx.sessions,
        workerClient: ctx.workerClient,
        refreshInventory: (request, signal) => refreshInventory(ctx, request, signal),
      }),
    })
    const ids = [randomUUID(), randomUUID()]
    for (const id of ids)
      runner.onQuery({
        type: 'machineQuery',
        id,
        kind: MACHINE_QUERY_KINDS.machineRefresh.kind,
        request: { what: ['inventory'] },
        timeoutMs: 130_000,
      })
    await vi.waitFor(() => expect(buildInventory).toHaveBeenCalledTimes(1))
    expect(sent).toEqual([])
    release()
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    for (const id of ids)
      expect(sent).toContainEqual({
        type: 'machineQueryAnswer',
        id,
        ok: true,
        answer: { changed: true },
      })
    expect(buildInventory).toHaveBeenCalledTimes(1)
    expect(waiting()).toBe(2)
    expect(runner.inFlight).toBe(0)
  })

  it('a lost link cancels the observation before reports are stored; a fresh query works', async () => {
    const { ctx, waiting } = await largeMachine()
    const inventory = await buildInventory()
    let release!: () => void
    buildInventory.mockImplementationOnce(
      () =>
        new Promise<Inventory>((resolve) => {
          release = () => resolve(inventory)
        }),
    )
    const controller = new AbortController()
    const pending = refreshInventory(ctx, { what: ['inventory'] }, controller.signal)
    const refused = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort()
    await refused
    release()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(waiting()).toBe(0)
    buildInventory.mockResolvedValue(inventory)
    await expect(
      refreshInventory(ctx, { what: ['inventory'] }, new AbortController().signal),
    ).resolves.toEqual({ changed: true })
  })

  it('a changed login is a changed value, and only the inventory changes', async () => {
    const { ctx, waiting } = await largeMachine()
    await reportInventory(ctx, { rebuild: true })
    const before = waiting()
    const changed = await buildInventory()
    buildInventory.mockResolvedValue({
      ...changed,
      agents: changed.agents.map((agent) =>
        agent.kind === 'codex' ? { ...agent, login: { state: 'out' as const } } : agent,
      ),
    })
    await reportInventory(ctx, { rebuild: true })
    // The newest value per key waits: still one inventory and one descriptor list.
    expect(waiting()).toBe(before)
  })

  it('stays well inside the declared largest bodies', async () => {
    const { ctx } = await largeMachine()
    const recorded = recordInventoryReports()
    Object.assign(ctx, { inventoryValues: recorded.reports })
    await reportInventory(ctx, { rebuild: true })
    const inventoryBytes = Buffer.byteLength(JSON.stringify(recorded.inventories[0]))
    const descriptorBytes = Buffer.byteLength(
      JSON.stringify({ descriptors: recorded.descriptors[0] }),
    )
    expect(inventoryBytes).toBeLessThan(MACHINE_REPORT_KINDS.machineInventory.maxBytes / 4)
    expect(descriptorBytes).toBeLessThan(
      MACHINE_REPORT_KINDS.machineHarnessDescriptors.maxBytes / 4,
    )
  })
})

describe('the inventory reaches the server only as reports (POD-8005)', () => {
  const dirs: string[] = []
  beforeEach(() => buildInventory.mockReset().mockResolvedValue(INV))
  afterEach(() => {
    vi.useRealTimers()
    releaseTestReportStores()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  const tempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-inventory-link-'))
    dirs.push(dir)
    return dir
  }

  /**
   * A daemon on its own database in `dir`, its one report sender linked to the fake server of
   * `fixtures/report-server.ts`. The server only answers the report handshake and saves batches:
   * it never asks for anything.
   */
  function linkedMachine(dir: string, server = fakeReportServerState()) {
    const reports = testReportStore(join(dir, 'db'))
    const { store, kinds } = machineReportsOf(reports)
    const sent: ReceivedFrame[] = []
    let linked = false
    const sender: MachineReportSender = new MachineReportSender({
      store,
      databaseId: daemonDatabaseIdentity(reports.db).databaseId,
      send: loopbackReportServer(server, sent, () => sender),
      linked: () => linked,
    })
    const { ctx } = makeCtx()
    Object.assign(ctx, {
      homeDir: join(dir, 'home'),
      inventoryValues: {
        inventory: kinds.machineInventory,
        descriptors: kinds.machineHarnessDescriptors,
      },
    })
    return {
      ctx,
      reports,
      store,
      sent,
      async flush(): Promise<void> {
        for (let i = 0; i < 4; i++) {
          await sender.idle()
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
      },
      setLinked(up: boolean): void {
        linked = up
        if (up) sender.linkUp()
        else sender.linkDown()
      },
      /** The inventories the server saved, in order. */
      saved: (): Inventory[] =>
        sent
          .filter((frame) => frame.type === 'machineInventory')
          .map((frame) => {
            const { type: _type, seq: _seq, ...body } = frame as { type: string; seq: number }
            return body as unknown as Inventory
          }),
      /** Every frame the server received that is not part of the report mechanism. */
      others: (): ReceivedFrame[] =>
        sent.filter(
          (frame) =>
            !frame.type.startsWith('machineReports') &&
            frame.type !== 'machineInventory' &&
            frame.type !== 'machineHarnessDescriptors',
        ),
    }
  }

  const withCodex = (installed: boolean): Inventory => ({
    ...INV,
    agents: [...INV.agents, { kind: 'codex', installed, login: { state: 'unknown' } }],
  })

  it('an agent installed while the link was down is saved after the reconnect, unasked', async () => {
    const m = linkedMachine(tempDir())
    buildInventory.mockResolvedValue(withCodex(false))
    m.setLinked(true)
    await reportInventory(m.ctx, { rebuild: true })
    await m.flush()
    expect(
      m
        .saved()
        .at(-1)
        ?.agents.find((a) => a.kind === 'codex')?.installed,
    ).toBe(false)

    m.setLinked(false)
    buildInventory.mockResolvedValue(withCodex(true))
    // The machine's own look while the link is down: stored, not sent.
    await reportInventory(m.ctx, { reprobe: true })
    await m.flush()
    expect(m.saved()).toHaveLength(1)
    // The inventory waits, and the descriptors with it: the install changes what is served.
    expect(m.store.waiting().count).toBeGreaterThan(0)

    m.setLinked(true)
    await m.flush()
    expect(m.saved()).toHaveLength(2)
    expect(
      m
        .saved()
        .at(-1)
        ?.agents.find((a) => a.kind === 'codex')?.installed,
    ).toBe(true)
    expect(m.store.waiting().count).toBe(0)
    // The server sent nothing but its report answers; the daemon sent nothing else.
    expect(m.others()).toEqual([])
  })

  it('a daemon restarted on an unchanged machine sends no inventory report', async () => {
    const dir = tempDir()
    const server = fakeReportServerState()
    const first = linkedMachine(dir, server)
    first.setLinked(true)
    await reportInventory(first.ctx, { rebuild: true })
    await first.flush()
    expect(first.saved()).toHaveLength(1)
    first.setLinked(false)
    closeTestReportStore(first.reports)

    // The same database, the same server: a restart.
    const second = linkedMachine(dir, server)
    second.setLinked(true)
    await reportInventory(second.ctx, { rebuild: true })
    await second.flush()
    expect(buildInventory).toHaveBeenCalledTimes(2)
    expect(second.saved()).toEqual([])
    expect(second.sent.filter((frame) => frame.type === 'machineHarnessDescriptors')).toEqual([])
    expect(second.store.waiting().count).toBe(0)
  })

  it('an unchanged probe sends nothing; a changed login, install or home is sent at once', async () => {
    const dir = tempDir()
    const m = linkedMachine(dir)
    const homes = new HomeRegistry({ root: join(dir, 'homes') })
    Object.assign(m.ctx, { homes })
    m.setLinked(true)
    const probe = async (): Promise<void> => {
      await reportInventory(m.ctx, { rebuild: true })
      await m.flush()
    }
    await probe()
    expect(m.saved()).toHaveLength(1)
    await probe()
    expect(m.saved()).toHaveLength(1)

    // A login: the harness signed out.
    const signedOut: Inventory = {
      ...INV,
      agents: INV.agents.map((agent) => ({ ...agent, login: { state: 'out' as const } })),
    }
    buildInventory.mockResolvedValue(signedOut)
    await probe()
    expect(m.saved()).toHaveLength(2)
    expect(m.saved().at(-1)?.agents[0]?.login?.state).toBe('out')

    // An install: codex appeared.
    buildInventory.mockResolvedValue({
      ...signedOut,
      agents: [...signedOut.agents, { kind: 'codex', installed: true, login: { state: 'in' } }],
    })
    await probe()
    expect(m.saved()).toHaveLength(3)
    expect(
      m
        .saved()
        .at(-1)
        ?.agents.find((a) => a.kind === 'codex')?.installed,
    ).toBe(true)

    // A home: a Podium home for claude was added.
    const { home } = await homes.ensure('cred_cccccccc-0000-4000-8000-0000000000c7', 'claude-code')
    await probe()
    expect(m.saved()).toHaveLength(4)
    expect(
      m
        .saved()
        .at(-1)
        ?.agents.find((a) => a.kind === 'claude-code')
        ?.logins?.map((login) => login.homeId),
    ).toContain(home.homeId)

    // Nothing changed since: nothing more is sent.
    await probe()
    expect(m.saved()).toHaveLength(4)
    expect(m.others()).toEqual([])
  })

  it('an agent installed 30 s after the start is saved within 15 s, by the machine alone', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const m = linkedMachine(tempDir())
    buildInventory.mockResolvedValue(withCodex(false))
    m.setLinked(true)
    await reportInventory(m.ctx, { rebuild: true })
    const stop = startInventoryRefresh(m.ctx)
    try {
      await vi.advanceTimersByTimeAsync(30_001)
      await m.flush()
      expect(m.saved()).toHaveLength(1)
      buildInventory.mockResolvedValue(withCodex(true))
      await vi.advanceTimersByTimeAsync(15_000)
      await m.flush()
      expect(
        m
          .saved()
          .at(-1)
          ?.agents.find((a) => a.kind === 'codex')?.installed,
      ).toBe(true)
      expect(m.others()).toEqual([])
    } finally {
      stop()
    }
  })

  it('an idle machine costs nothing: an hour with no change stores and sends no report', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const m = linkedMachine(tempDir())
    m.setLinked(true)
    await reportInventory(m.ctx, { rebuild: true })
    await m.flush()
    const stop = startInventoryRefresh(m.ctx)
    try {
      const batches = () => m.sent.filter((frame) => frame.type === 'machineReports').length
      const before = batches()
      expect(m.saved()).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(60 * 60_000)
      await m.flush()
      // It looked (every 10 s, then every minute) and found nothing new.
      expect(buildInventory.mock.calls.length).toBeGreaterThan(60)
      expect(batches()).toBe(before)
      expect(m.store.waiting().count).toBe(0)
    } finally {
      stop()
    }
  })
})
