import { driverContextFor, type Inventory } from '@podium/model'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
import {
  codexAppServerVersionProbe,
  grokAcpVersionProbe,
  opencode2VersionProbe,
  opencodeVersionProbe,
} from '../runtime/version-probe'

import type { DaemonContext } from './context'
import {
  driverCapabilityInventory,
  inventoryHandlers,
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
function makeCtx(): { ctx: DaemonContext; sent: DaemonMessage[] } {
  const sent: DaemonMessage[] = []
  const ctx = {
    send: (m: DaemonMessage) => sent.push(m),
    machineId: 'm-test',
    homeDir: `/fake/home/${seq++}`,
    agentRuntime: { inventory: () => buildInventory() },
    access: new SessionAccessStore({ markers: memoryMarkers() }),
  } as unknown as DaemonContext
  return { ctx, sent }
}

function makeRuntimeCtx(opencode2Executable?: string): {
  ctx: DaemonContext
  sent: DaemonMessage[]
  current: ReturnType<typeof vi.fn>
  refresh: ReturnType<typeof vi.fn>
  reprobe: ReturnType<typeof vi.fn>
} {
  const sent: DaemonMessage[] = []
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
  } as unknown as DaemonContext
  return { ctx, sent, current, refresh, reprobe }
}

describe('daemon inventory reporting (#222)', () => {
  beforeEach(() => buildInventory.mockReset().mockResolvedValue(INV))
  afterEach(() => vi.restoreAllMocks())

  it('sends an inventoryReport frame carrying the built inventory', async () => {
    const { ctx, sent } = makeCtx()
    await reportInventory(ctx)
    expect(sent).toEqual([
      {
        type: 'inventoryReport',
        machineId: 'm-test',
        inventory: withBaselineDrivers(INV, ctx.homeDir),
        descriptors: expect.any(Array),
      },
    ])
  })

  it('serves harness descriptors inside inventoryReport (POD-4475)', async () => {
    const { ctx, sent } = makeCtx()
    await reportInventory(ctx)
    const report = sent.find((m) => m.type === 'inventoryReport')
    expect(report?.descriptors?.find((d) => d.kind === 'claude-code')).toMatchObject({
      label: 'Claude Code',
      shortLabel: 'Claude',
      available: { installed: true, loggedIn: true },
    })
    // A harness the inventory probe never saw is still described (from the
    // registry), with availability honestly false.
    expect(report?.descriptors?.find((d) => d.kind === 'codex')).toMatchObject({
      label: 'Codex',
      available: { installed: false, loggedIn: false },
    })
  })

  it('re-probes the production runtime on reconnect instead of replaying its snapshot', async () => {
    const { ctx, sent, current, reprobe } = makeRuntimeCtx()
    await reportInventory(ctx)
    expect(reprobe).toHaveBeenCalledTimes(1)
    expect(current).not.toHaveBeenCalled()
    expect(sent).toEqual([
      {
        type: 'inventoryReport',
        machineId: 'm-runtime',
        inventory: withBaselineDrivers(INV, ctx.homeDir),
        descriptors: expect.any(Array),
      },
    ])
  })

  it('advertises OpenCode 2 only after probing the generation-resolved executable', async () => {
    const { ctx, sent } = makeRuntimeCtx('/agent-home/bin/opencode2')

    await reportInventory(ctx)

    // That installation, as a probe target (POD-6546), under the snapshot's env.
    expect(opencode2VersionProbe).toHaveBeenCalledWith(
      expect.objectContaining({ executable: '/agent-home/bin/opencode2' }),
      expect.any(Object),
    )
    expect(sent[0]).toMatchObject({
      inventory: {
        runtimeDrivers: expect.arrayContaining([
          expect.objectContaining({
            harness: 'opencode',
            id: 'opencode2-server',
            family: 'server',
          }),
        ]),
      },
    })
  })

  it('projects headless availability from the completed inventory without driver probes', async () => {
    const { ctx, sent } = makeCtx()
    buildInventory.mockResolvedValueOnce(HEADLESS_INV)

    await reportInventory(ctx)

    expect(gateHarnessVersion).toHaveBeenCalledWith(CODEX_VERSION_POLICY, 'codex-cli 0.101.0')
    expect(gateHarnessVersion).toHaveBeenCalledWith(GROK_ACP_VERSION_POLICY, 'grok 0.3.0')
    expect(gateHarnessVersion).toHaveBeenCalledWith(OPENCODE_VERSION_POLICY, '1.2.3')
    expect(codexAppServerVersionProbe).not.toHaveBeenCalled()
    expect(grokAcpVersionProbe).not.toHaveBeenCalled()
    expect(opencodeVersionProbe).not.toHaveBeenCalled()
    expect(sent.filter((message) => message.type === 'inventoryReport')).toEqual([
      {
        type: 'inventoryReport',
        machineId: 'm-test',
        inventory: {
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
        descriptors: expect.any(Array),
      },
    ])
  })

  it('routes inventoryRequest through the single-flight re-probe', async () => {
    const { ctx, refresh, reprobe } = makeRuntimeCtx()
    inventoryHandlers.inventoryRequest(ctx, { type: 'inventoryRequest' })
    await vi.waitFor(() => expect(reprobe).toHaveBeenCalledTimes(1))
    expect(refresh).not.toHaveBeenCalled()
  })

  it('caches: a second report (reconnect) re-sends without rebuilding', async () => {
    const { ctx, sent } = makeCtx()
    await reportInventory(ctx)
    await reportInventory(ctx)
    expect(buildInventory).toHaveBeenCalledTimes(1)
    expect(sent).toHaveLength(2)
  })

  it('does not cache a timeout, so a quieter reconnect can succeed', async () => {
    const { ctx, sent } = makeCtx()
    buildInventory.mockResolvedValueOnce(TIMED_OUT_INV).mockResolvedValueOnce(INV)

    await reportInventory(ctx)
    await reportInventory(ctx)

    expect(buildInventory).toHaveBeenCalledTimes(2)
    expect(sent).toEqual([
      {
        type: 'inventoryReport',
        machineId: 'm-test',
        inventory: withBaselineDrivers(TIMED_OUT_INV, ctx.homeDir),
        descriptors: expect.any(Array),
      },
      {
        type: 'inventoryReport',
        machineId: 'm-test',
        inventory: withBaselineDrivers(INV, ctx.homeDir),
        descriptors: expect.any(Array),
      },
    ])
  })

  it('inventoryRequest forces a rebuild', async () => {
    const { ctx } = makeCtx()
    await reportInventory(ctx) // seed the cache
    inventoryHandlers.inventoryRequest(ctx, { type: 'inventoryRequest' })
    await Promise.resolve() // let the void promise settle
    await vi.waitFor(() => expect(buildInventory).toHaveBeenCalledTimes(2))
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
      const { ctx, sent } = makeCtx()
      const stop = startInventoryRefresh(ctx, 100)
      await vi.advanceTimersByTimeAsync(100)
      expect(buildInventory).toHaveBeenCalledTimes(1)
      expect(sent).toEqual([
        {
          type: 'inventoryReport',
          machineId: 'm-test',
          inventory: withBaselineDrivers(INV, ctx.homeDir),
          descriptors: expect.any(Array),
        },
      ])
      stop()
      await vi.advanceTimersByTimeAsync(200)
      expect(buildInventory).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not publish a pre-credential probe after its forced rebuild', async () => {
    const { ctx, sent } = makeCtx()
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

    expect(sent).toEqual([
      {
        type: 'inventoryReport',
        machineId: 'm-test',
        inventory: withBaselineDrivers(INV, ctx.homeDir),
        descriptors: expect.any(Array),
      },
    ])
  })

  it('coalesces forced rebuilds behind an in-flight probe wave', async () => {
    const { ctx, sent } = makeCtx()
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
    expect(sent).toEqual([
      {
        type: 'inventoryReport',
        machineId: 'm-test',
        inventory: withBaselineDrivers(INV, ctx.homeDir),
        descriptors: expect.any(Array),
      },
    ])
  })

  it('a failed build is never cached, never throws, and the next call retries', async () => {
    const { ctx, sent } = makeCtx()
    buildInventory.mockRejectedValueOnce(new Error('probe blew up'))
    await expect(reportInventory(ctx)).resolves.toBeUndefined() // swallowed
    expect(sent).toHaveLength(0)
    await reportInventory(ctx) // retries because the failure wasn't cached
    expect(buildInventory).toHaveBeenCalledTimes(2)
    expect(sent).toHaveLength(1)
  })
})

describe('daemon model probe (POD-1466)', () => {
  const MODELS = { grok: [{ value: 'grok-4.5', label: 'grok-4.5' }] }

  beforeEach(() => probeModels.mockReset().mockResolvedValue(MODELS))
  afterEach(() => vi.restoreAllMocks())

  it('answers modelProbeRequest with the models of the host it runs on, by requestId', async () => {
    const { ctx, sent } = makeCtx()
    inventoryHandlers.modelProbeRequest(ctx, { type: 'modelProbeRequest', requestId: 'req-1' })
    await vi.waitFor(() =>
      expect(sent).toEqual([{ type: 'modelProbeResult', requestId: 'req-1', byAgent: MODELS }]),
    )
  })

  it('reads the claude login from the daemon own home, not the process home', async () => {
    const { ctx } = makeCtx()
    inventoryHandlers.modelProbeRequest(ctx, { type: 'modelProbeRequest', requestId: 'req-2' })
    await vi.waitFor(() => expect(probeModels).toHaveBeenCalled())
    // POD-6534: the probe is handed the account (asked for by kind), not a
    // bare homeDir; its home is still the daemon's own.
    const opts = probeModels.mock.calls[0]?.[0] as {
      accountFor: (kind: string) => { home: string }
    }
    expect(opts.accountFor('claude-code').home).toBe(ctx.homeDir)
  })

  // A silent daemon would only burn the server correlator's 20s timeout, and the
  // catalog would learn nothing either way — so a broken probe still ANSWERS.
  it('still answers, with an empty catalog, when the probe throws', async () => {
    const { ctx, sent } = makeCtx()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    probeModels.mockRejectedValueOnce(new Error('no cli'))
    inventoryHandlers.modelProbeRequest(ctx, { type: 'modelProbeRequest', requestId: 'req-3' })
    await vi.waitFor(() =>
      expect(sent).toEqual([{ type: 'modelProbeResult', requestId: 'req-3', byAgent: {} }]),
    )
  })
})

it('reports every installed harness version as quiet, timestamped machine data', async () => {
  const { ctx, sent } = makeCtx()
  buildInventory.mockResolvedValueOnce({
    ...INV,
    agents: [
      { kind: 'codex', installed: true, version: '0.154.0', login: { state: 'in' } },
      { kind: 'claude-code', installed: true, version: '2.1.50', login: { state: 'in' } },
    ],
  })
  await reportInventory(ctx)
  expect(sent.filter((message) => message.type === 'machineHarnessVersion')).toEqual([
    {
      type: 'machineHarnessVersion',
      harness: 'codex',
      version: '0.154.0',
      probedAt: expect.any(String),
    },
    {
      type: 'machineHarnessVersion',
      harness: 'claude-code',
      version: '2.1.50',
      probedAt: expect.any(String),
    },
  ])
  expect(
    sent.some((message) => message.type === 'machineDiagnostic' || message.type === 'spawnError'),
  ).toBe(false)
})

describe('one login per home (credential management §10, acceptance 5)', () => {
  beforeEach(() => buildInventory.mockReset().mockResolvedValue(INV))

  it.each([
    'legacy',
    'runtime',
  ] as const)('%s reports default first, then each home alongside managed install facts', async (source) => {
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { HomeRegistry } = await import('../homes/registry')
    const root = mkdtempSync(join(tmpdir(), 'podium-inventory-homes-'))
    try {
      const homes = new HomeRegistry({ root: join(root, 'homes') })
      const { home } = await homes.ensure(
        'cred_cccccccc-0000-4000-8000-0000000000c5',
        'claude-code',
      )
      const { ctx, sent } = source === 'runtime' ? makeRuntimeCtx() : makeCtx()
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
      const report = sent.find((frame) => frame.type === 'inventoryReport')
      const claude = report?.type === 'inventoryReport' ? report.inventory.agents[0] : undefined
      expect(claude?.logins?.map((login) => login.homeId)).toEqual(['default', home.homeId])
      expect(claude?.logins?.[0]?.state).toBe('in')
      if (source === 'runtime') expect(claude?.install?.managed?.paused).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
