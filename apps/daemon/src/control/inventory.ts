import { homedir } from 'node:os'
import {
  type AcceptedDriverId,
  buildServedDescriptors,
  canonicalDriverId,
  contextCapabilityFor,
  declaredValue,
  gateHarnessVersion,
  HARNESS_KINDS,
  type HarnessContext,
  harnessServerAlternatives,
  harnessTerminalDriverId,
  harnessVersionPolicyFor,
  type MachineHarnessInventory,
  manifestFor,
  PROBEABLE_AGENTS,
  type ProbeableAgent,
  probeAllModels,
} from '@podium/harness'
import { compactSupported } from '@podium/harness/driver'
import { createLogger } from '@podium/logger'
import {
  type DriverCapabilitiesWire,
  HarnessId,
  type Inventory,
  type MachineModelLists,
} from '@podium/model'
import type {
  BuiltinHarnessKind,
  HarnessDescriptorWire,
  MachineHarnessDescriptorsReport,
  QueryParsedRequest,
} from '@podium/protocol'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import type { ReportValue } from '../db'
import {
  type HarnessManagementContext,
  managementAccountFor,
  managementContextFor,
  managementInventoryCacheKey,
  ownLoginContextFor,
  resolveManagementAccount,
  resolveManagementCredentialHome,
} from '../harness-management.js'
import { reportHarnessVersion, withHarnessVersionReporting } from '../harness-version-reporting'
import { withHomeLogins } from '../homes/logins'
import { homeModelProbe } from '../homes/probes'
import { isPodiumHome } from '../homes/registry'
import { QueryFailure, registerQueryKind } from '../machine-queries/kinds'
import { opencode2VersionProbe } from '../runtime/version-probe'
import { machineHomeFacts } from '../session-harness-context'
import type { DaemonContext } from './context'

const log = createLogger('daemon:inventory')

/**
 * Machine inventory reporting (#222; as machine reports since POD-8005): build
 * os/arch + per-harness install/version/login and SET it as the two value
 * reports `machineInventory` and `machineHarnessDescriptors`. An equal value
 * stores and sends nothing, so a probe that finds nothing new costs the server
 * nothing; the report mechanism sends a changed value once the link is up and
 * keeps it on the machine until the server saved it. The machine probes on its
 * own timer, link or no link (`startInventoryRefresh`), on every connect, after
 * installs, home and login changes, and on an explicit machine query. Never
 * throws and never rides the handshake path: a hung CLI probe cannot stall
 * reconnect.
 *
 * The build spawns up to five real CLIs for `--version`, so a definitive result
 * is cached inside one completed wave. Reconnects and explicit/periodic probes
 * re-probe it, while concurrent re-probes join the live wave so it can publish.
 * An inconclusive timeout is set but NOT cached: the next probe tries again.
 *
 * The cache is keyed by `(machineId, homeDir)` and holds `MachineHarnessInventory`
 * — a value that names the machine it describes. Not an instance-global "current
 * inventory": per ADR 1 Amendment 1 D13.5 this is a per-machine fact with
 * visibility class `owned-compute` inheriting its machine's scoping, so a
 * singleton here is what POD-1079 would have to unpick to scope it. (machineId
 * alone would do for a daemon, which serves one machine — homeDir stays in the key
 * because the tests boot daemons against fixture homes.)
 */
const inventoryCache = new Map<string, Promise<MachineHarnessInventory>>()
const inventoryInFlight = new Map<string, Promise<MachineHarnessInventory>>()
const inventoryRebuildQueued = new Map<string, Promise<boolean>>()

/** How often the machine looks at its own inventory once it settled. */
export const DEFAULT_INVENTORY_REFRESH_INTERVAL_MS = 60_000
/**
 * How often it looks in the first {@link FIRST_MINUTES_PROBE_WINDOW_MS} after the daemon starts: an
 * installer pairs first and installs the agents after, so each install shows within seconds.
 */
export const FIRST_MINUTES_PROBE_INTERVAL_MS = 10_000
export const FIRST_MINUTES_PROBE_WINDOW_MS = 3 * 60_000

/**
 * WHERE A PROBE'S RESULT GOES (POD-8005): the two value reports, and the daemon's readiness.
 * Absent (tests that only look at probing): nothing is reported.
 */
export interface InventoryReports {
  readonly inventory: Pick<ReportValue<Inventory>, 'set'>
  readonly descriptors: Pick<ReportValue<MachineHarnessDescriptorsReport>, 'set'>
  /**
   * A probe set its values, changed or not. The daemon's readiness waits for the first one after
   * a start, not for anything to be sent.
   */
  probed?(inventoryChanged: boolean): void
}

/** Set both values; an equal one stores nothing and is not sent. */
function setInventoryValues(
  ctx: Pick<HarnessManagementContext, 'inventoryValues'>,
  inventory: Inventory,
  descriptors: HarnessDescriptorWire[],
): boolean {
  const reports = ctx.inventoryValues
  if (!reports) return false
  const inventoryChanged = reports.inventory.set(inventory) !== undefined
  const descriptorsChanged = reports.descriptors.set({ descriptors }) !== undefined
  reports.probed?.(inventoryChanged)
  return inventoryChanged || descriptorsChanged
}

export function terminalRuntimeDriverInventory(): NonNullable<Inventory['runtimeDrivers']> {
  // Every manifest declares its terminal driver (required, never Declared),
  // so these rows are derived from the registry — a seventh harness reports
  // its terminal with no second edit here. (pi included: its manifest
  // declares generic-pty like the rest, and the daemon drives it through the
  // same terminal profile as every other harness.)
  return HARNESS_KINDS.flatMap((harness) => {
    const id = harnessTerminalDriverId(harness)
    return id === undefined ? [] : [{ harness, id, family: 'terminal' as const }]
  })
}

/** Product-facing projection of the bounded harness inventory wave. It reports
 * only concrete drivers this machine can select from the facts already observed. */
export function runtimeDriverInventory(
  inventory: Inventory,
  drivableAlternatives: readonly string[] = [],
): NonNullable<Inventory['runtimeDrivers']> {
  const versionFor = (kind: Inventory['agents'][number]['kind']): string | undefined => {
    const agent = inventory.agents.find((candidate) => candidate.kind === kind)
    return agent?.installed === true ? agent.version : undefined
  }
  // Read per call, not memoized at module scope: tests overlay manifests and
  // a cached map would keep answering for the registry as first imported.
  const alternativeById = new Map(
    harnessServerAlternatives().map((alternative) => [alternative.driverId, alternative]),
  )
  return [
    ...terminalRuntimeDriverInventory(),
    // Server drivers, read off each manifest (POD-4737): a harness without a
    // declared server (today cursor, pi) reports none; a harness without a
    // version policy (today Claude's SDK) reports unconditionally; a gated
    // harness reports only with a known-good version — exactly what the
    // per-harness gates did, with no harness named here. Both axes: most
    // harnesses declare their server on `runtime.server`, while Claude's
    // stream engine rides `runtime.embedded` (ADR 11) with the server family.
    ...HARNESS_KINDS.flatMap((harness) => {
      const runtime = manifestFor(harness)?.runtime
      const server = runtime?.server ? declaredValue(runtime.server) : undefined
      const embedded = runtime?.embedded ? declaredValue(runtime.embedded) : undefined
      const servers = [server, embedded].filter((spec) => spec !== undefined)
      const policy = harnessVersionPolicyFor(harness)
      if (policy !== undefined) {
        const version = versionFor(harness)
        if (
          version === undefined ||
          gateHarnessVersion(policy, version) === 'too-old' ||
          server?.supportsServerApi?.(version) === false
        )
          return []
      }
      return servers.map((server) => ({ harness, id: server.driverId, family: 'server' as const }))
    }),
    // Declared server alternatives admitted by probe (POD-4737 D1): each
    // alternative states its own probe binary, so a second alternative
    // anywhere reports with no edit here. Unknown ids never occur — the
    // caller resolves them against the same declarations — and are skipped.
    ...drivableAlternatives.flatMap((driverId) => {
      const alternative = alternativeById.get(driverId)
      return alternative
        ? [{ harness: alternative.harness, id: alternative.driverId, family: 'server' as const }]
        : []
    }),
  ]
}

/** Context has one machine source independent of launch-selection membership:
 * the context part of each driver's record in `driverCapabilities`, keyed by
 * canonical driver id, then by harness. Explicit-only headless mechanisms come
 * from the same manifests, without making them additional launcher options for
 * current or older clients. */
export function driverCapabilityInventory(
  drivers: NonNullable<Inventory['runtimeDrivers']>,
): NonNullable<Inventory['driverCapabilities']> {
  const mechanisms = [
    ...drivers.map((driver) => ({
      harness: driver.harness,
      driverId: canonicalDriverId(driver.id),
    })),
    ...HARNESS_KINDS.flatMap((harness) =>
      manifestFor(harness)?.headless.supported ? [{ harness, driverId: 'headless' }] : [],
    ),
  ]
  const catalog: NonNullable<Inventory['driverCapabilities']> = {}
  for (const { harness, driverId } of mechanisms) {
    const record = Object.hasOwn(catalog, driverId) ? catalog[driverId] : undefined
    const context: DriverCapabilitiesWire['context'] = record?.context ?? {}
    const key = HarnessId.parse(harness)
    // An alias and its canonical id, or an admitted and a declared headless
    // row, are one mechanism: the first statement stands.
    if (Object.hasOwn(context, key)) continue
    // Every key came from a manifest or the admitted inventory, not a client.
    const declared = contextCapabilityFor(harness, driverId as AcceptedDriverId)
    const compact = compactSupported(harness, driverId) ? { compact: true } : {}
    context[key] = declared.supported
      ? {
          capability: declared.value,
          // Inventory has no native session transport. Do not start a
          // harness to probe it, or confuse implementation with a sample.
          availability: {
            status: 'unavailable',
            reason: {
              code: 'not-probed',
              message: 'Native context availability requires an attributable session observation',
            },
          },
          ...compact,
        }
      : {
          availability: {
            status: 'unsupported',
            reason: { code: 'unsupported-implementation', message: declared.reason },
          },
          ...compact,
        }
    catalog[driverId] = record ?? { context }
  }
  return catalog
}

const inventoryProbeTimes = new WeakMap<Inventory, string>()

function reportHarnessInventory(
  ctx: Pick<DaemonContext, 'machineHarnessVersionReport'>,
  inventory: Inventory,
): void {
  // Replaying the same completed wave is not another probe.
  const probedAt = inventoryProbeTimes.get(inventory) ?? new Date().toISOString()
  inventoryProbeTimes.set(inventory, probedAt)
  for (const agent of inventory.agents) {
    if (agent.installed && agent.version) {
      reportHarnessVersion(ctx.machineHarnessVersionReport, agent.kind, agent.version, probedAt)
    }
  }
}

/**
 * MANAGEMENT OWNERSHIP (POD-4305 F12): executable/version/login reprobes and
 * model discovery are non-live harness-management services. They observe the
 * machine (CLIs, credential homes, generation snapshots) before any agent handle
 * can exist and must survive logged-out, uninstalled, zero-session and
 * multi-home states. Takes `HarnessManagementContext` so legacy turn-path
 * removal cannot delete this as "legacy control". Executable/version admission
 * (`gate*Version`, opencode2 drivable probe), credential-home isolation
 * (`resolveManagementCredentialHome`), per-home memoization
 * (`managementInventoryCacheKey`) and login PTY argv (resolved in
 * `control/session.ts` via `managementLoginCommandFor`) stay with the owner.
 * Shell/login exemption itself is POD-4278; no shell manifest/driver is added.
 */
async function probeInventory(
  ctx: HarnessManagementContext,
  opts: {
    rebuild?: boolean
    reprobe?: boolean
    /**
     * Send the snapshot as last observed, without a new probe wave: install
     * progress (POD-7471) reports twice a second and changes only the overlay.
     */
    settled?: boolean
    signal?: AbortSignal
  } = {},
): Promise<boolean> {
  opts.signal?.throwIfAborted()
  // The separator is a real NUL written as an ESCAPE, deliberately. NUL cannot
  // occur in a machineId or a path, so the composite key can never collide --
  // but a LITERAL NUL byte makes git, grep and `file` classify this module as
  // BINARY, and grep then reports nothing and exits 1 rather than erroring.
  // scripts/check-no-nul-bytes.ts exists for exactly this mistake and caught
  // this line. [POD-758]
  if (ctx.harnessRuntime) {
    try {
      // Every authenticated (re)connect must observe the machine again rather
      // than merely replaying the process-lifetime snapshot. reprobe() is
      // single-flight, so an initial boot wave or periodic tick joins rather
      // than supersedes the observation that is about to repair the server's
      // persisted inventory row.
      const snapshot = opts.settled
        ? (ctx.harnessRuntime.settled() ?? (await ctx.harnessRuntime.current()))
        : await (opts.rebuild ? ctx.harnessRuntime.refresh() : ctx.harnessRuntime.reprobe())
      opts.signal?.throwIfAborted()
      if (!ctx.harnessRuntime.isCurrent(snapshot)) return false
      // Declared server alternatives admitted by probe (POD-4737 D1): each
      // alternative states its own probe binary, resolved here and probed
      // with its family's probe — today the only declared alternative is
      // opencode2's, whose beta-pin semantics live in its family probe.
      // Version evaluation belongs to families (floors and pins differ per
      // CLI), so each alternative is probed with its own family's probe —
      // the same dispatch the spawn path shares through
      // defaultServerDriverAdmissionProbe.
      const drivableAlternatives: string[] = []
      for (const alternative of harnessServerAlternatives()) {
        opts.signal?.throwIfAborted()
        const executable = snapshot.commandEnvironment.resolve(alternative.executable)
        // That executable, in this generation, under the machine command env
        // (POD-6546): the verdict is cached for this installation only.
        const verdict =
          executable &&
          (await opencode2VersionProbe(
            { executable, version: '', generation: snapshot.commandEnvironment.generation },
            { env: snapshot.commandEnvironment.env },
          ))
        if (verdict && verdict.drivable) drivableAlternatives.push(alternative.driverId)
      }
      if (!ctx.harnessRuntime.isCurrent(snapshot)) return false
      const inventory = ctx.harnessInstalls?.inventory(snapshot.inventory) ?? snapshot.inventory
      const runtimeDrivers = runtimeDriverInventory(snapshot.inventory, drivableAlternatives)
      opts.signal?.throwIfAborted()
      const changed = setInventoryValues(
        ctx,
        {
          // One login per home, `default` first (credential management §10).
          ...(ctx.homes
            ? withHomeLogins(
                inventory,
                ctx.homes.list(),
                {
                  home:
                    resolveManagementCredentialHome(ctx) ?? snapshot.commandEnvironment.machineHome,
                  env: snapshot.commandEnvironment.env,
                },
                // The installs this wave found and the logins on each side: a
                // harness whose own login is the Podium home's reports that
                // home's login as its own (POD-7494, POD-7496).
                machineHomeFacts(ctx, snapshot),
              )
            : inventory),
          homePath: snapshot.commandEnvironment.machineHome,
          runtimeDrivers,
          driverCapabilities: driverCapabilityInventory(runtimeDrivers),
        },
        // Served descriptors (POD-4475): adapter DATA plus this machine's
        // availability, so clients render harnesses they never shipped.
        buildServedDescriptors(snapshot.inventory),
      )
      // Explicit unchanged checks must not write version-freshness timestamps on the server.
      if (changed || !opts.signal) reportHarnessInventory(ctx, snapshot.inventory)
      return changed
    } catch (err) {
      if (opts.signal) throw err
      log.warn('inventory report failed', { err })
    }
    return false
  }

  const key = managementInventoryCacheKey(ctx.machineId, ctx.homeDir)
  let pending: Promise<MachineHarnessInventory> | undefined
  try {
    // A refresh interval, credential install, or server request can arrive while
    // a loaded CLI is still consuming the entire probe budget. Coalesce those
    // forced rebuilds into one follow-up wave: dropping the request would leave a
    // newly installed credential invisible until the next periodic refresh.
    const active = inventoryInFlight.get(key)
    if ((opts.rebuild || opts.reprobe) && active) {
      let queued = inventoryRebuildQueued.get(key)
      if (!queued) {
        queued = (async () => {
          try {
            await active
          } catch {
            // The active reporter owns logging/eviction. A failed probe still
            // must yield to the queued forced rebuild.
          }
          // The reporter awaiting the same build registered first; let its
          // finally block clear inventoryInFlight before starting the next wave.
          await Promise.resolve()
          inventoryRebuildQueued.delete(key)
          return await probeInventory(ctx, {
            rebuild: true,
            ...(opts.signal ? { signal: opts.signal } : {}),
          })
        })()
        inventoryRebuildQueued.set(key, queued)
      }
      return await queued
    }
    pending = opts.rebuild || opts.reprobe ? undefined : inventoryCache.get(key)
    if (!pending) {
      if (!ctx.agentRuntime) throw new Error('machine runtime is not composed')
      pending = ctx.agentRuntime.inventory().then((inventory) => ({
        machineId: ctx.machineId,
        inventory,
      }))
      inventoryCache.set(key, pending)
      inventoryInFlight.set(key, pending)
    }
    const { inventory } = await pending
    // A forced rebuild queued while this probe was running means its facts are
    // already superseded (notably, they may predate a credential install).
    // Publish only the coalesced follow-up result.
    if (inventoryRebuildQueued.has(key)) return false
    // A credential install can force a rebuild while the initial handshake
    // probe is still shelling out to the agent CLIs. The old probe observed the
    // pre-copy auth files and may finish last; never let that superseded result
    // overwrite the newer logged-in inventory on the server.
    if (inventoryCache.get(key) !== pending) return false
    // Mirror the driver admission verdict: an unprobeable binary is a gap, not a
    // stable fact. Publish it honestly, then evict it so the next report retries
    // without requiring a daemon restart or waiting for the periodic refresh.
    const unprobeable =
      inventory.agents.some((agent) => agent.installed === null) ||
      inventory.tools.some((tool) => tool.installed === null)
    if (unprobeable) inventoryCache.delete(key)
    const runtimeDrivers = runtimeDriverInventory(inventory)
    opts.signal?.throwIfAborted()
    const changed = setInventoryValues(
      ctx,
      {
        ...(ctx.homes
          ? withHomeLogins(inventory, ctx.homes.list(), {
              home: resolveManagementCredentialHome(ctx) ?? homedir(),
              env: {},
            })
          : inventory),
        homePath: ctx.homeDir ?? homedir(),
        runtimeDrivers,
        driverCapabilities: driverCapabilityInventory(runtimeDrivers),
      },
      // Served descriptors (POD-4475): see the harnessRuntime path above.
      buildServedDescriptors(inventory),
    )
    if (changed || !opts.signal) reportHarnessInventory(ctx, inventory)
    return changed
  } catch (err) {
    // Evict only OUR failed build — a concurrent rebuild may have already stored
    // a fresh pending under this key; don't discard it.
    if (inventoryCache.get(key) === pending) inventoryCache.delete(key)
    if (opts.signal) throw err
    log.warn('inventory report failed', { err })
    return false
  } finally {
    if (inventoryInFlight.get(key) === pending) inventoryInFlight.delete(key)
  }
}

/** Autonomous probes keep their existing scheduling and error handling. */
export async function reportInventory(
  ctx: HarnessManagementContext,
  opts: { rebuild?: boolean; reprobe?: boolean; settled?: boolean } = {},
): Promise<void> {
  await probeInventory(ctx, opts)
}

/** Only running explicit probes live here. Concurrent askers share the observation. */
const refreshProbes = new WeakMap<
  HarnessManagementContext,
  Map<
    string,
    {
      pending: Promise<boolean>
      abort: AbortController
      askers: number
    }
  >
>()

/** An explicit probe answers after its changed reports are stored on the machine. */
export async function refreshInventory(
  ctx: HarnessManagementContext,
  request: QueryParsedRequest<typeof MACHINE_QUERY_KINDS.machineRefresh>,
  signal: AbortSignal,
): Promise<{ changed: boolean }> {
  signal.throwIfAborted()
  if (request.what.includes('inventory') && !ctx.inventoryValues)
    throw new QueryFailure('The machine inventory reports are unavailable.')
  let probes = refreshProbes.get(ctx)
  if (!probes) {
    probes = new Map()
    refreshProbes.set(ctx, probes)
  }
  const key = [...new Set(request.what)].sort().join(',')
  let probe = probes.get(key)
  if (!probe) {
    const abort = new AbortController()
    probe = {
      pending: (async () => {
        const inventoryChanged = request.what.includes('inventory')
          ? await withHarnessVersionReporting(undefined, () =>
              probeInventory(ctx, { rebuild: true, signal: abort.signal }),
            )
          : false
        abort.signal.throwIfAborted()
        const modelsChanged = request.what.includes('models')
          ? await ctx.machineModels?.refresh()
          : false
        if (request.what.includes('models') && !ctx.machineModels)
          throw new QueryFailure('The machine model reports are unavailable.')
        const quotaChanged = request.what.includes('quota')
          ? ((await ctx.quotaReporting?.sample()) ?? false)
          : false
        return inventoryChanged || modelsChanged === true || quotaChanged
      })(),
      abort,
      askers: 0,
    }
    probes.set(key, probe)
  }
  const running = probe
  running.askers += 1
  try {
    return {
      changed: await new Promise<boolean>((resolve, reject) => {
        const cancelled = () => reject(signal.reason)
        signal.addEventListener('abort', cancelled, { once: true })
        running.pending
          .then(resolve, reject)
          .finally(() => signal.removeEventListener('abort', cancelled))
      }),
    }
  } finally {
    running.askers -= 1
    if (running.askers === 0) {
      running.abort.abort()
      if (probes.get(key) === running) probes.delete(key)
    }
  }
}

registerQueryKind(MACHINE_QUERY_KINDS.machineRefresh, async (request, ctx) => {
  let changed = false
  const inventoryScopes = request.what.filter((what) => what !== 'checkouts')
  if (inventoryScopes.length > 0) {
    if (!ctx.refreshInventory) throw new QueryFailure('The machine inventory probe is unavailable.')
    changed = (await ctx.refreshInventory({ what: inventoryScopes }, ctx.signal)).changed
  }
  if (request.what.includes('checkouts')) {
    if (!ctx.refreshCheckouts) throw new QueryFailure('The machine checkout watch is unavailable.')
    ctx.signal.throwIfAborted()
    changed = (await ctx.refreshCheckouts()) || changed
  }
  return { changed }
})

/**
 * THE MACHINE WATCHES ITS OWN INVENTORY, link or no link (POD-8005): every
 * {@link FIRST_MINUTES_PROBE_INTERVAL_MS} for the first {@link FIRST_MINUTES_PROBE_WINDOW_MS} after
 * the daemon starts, then every `intervalMs`. Each look that finds nothing new stores and sends
 * nothing.
 */
export function startInventoryRefresh(
  ctx: HarnessManagementContext,
  intervalMs = DEFAULT_INVENTORY_REFRESH_INTERVAL_MS,
  settle: { readonly intervalMs: number; readonly windowMs: number } = {
    intervalMs: FIRST_MINUTES_PROBE_INTERVAL_MS,
    windowMs: FIRST_MINUTES_PROBE_WINDOW_MS,
  },
): () => void {
  const startedAt = Date.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  const schedule = (): void => {
    if (stopped) return
    const settling = Date.now() - startedAt < settle.windowMs
    timer = setTimeout(
      () => {
        void reportInventory(ctx, { reprobe: true }).finally(schedule)
      },
      settling ? settle.intervalMs : intervalMs,
    )
    timer.unref?.()
  }
  schedule()
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
}

/**
 * LIVE MODEL ENUMERATION FOR THIS MACHINE (POD-1466).
 *
 * The sibling of `reportInventory`, and it runs HERE for the same reason: which
 * models a harness offers is a fact about the host whose CLIs answered. The
 * server used to shell out on its own process for every machineId, so a remote
 * machine's picker was served the SERVER's models (or nothing).
 *
 * `MachineModels` calls this after the first inventory, on inventory changes,
 * daily and on explicit checks. Lists leave the machine only as a saved report.
 *
 * THE CLAUDE AUTH IS THIS HOST'S, and that is the point rather than a shortcut:
 * the models the picker should offer for a machine are the ones an agent running
 * ON that machine can actually reach. So the key comes from this host's
 * ANTHROPIC_API_KEY, else this host's Claude Code login. The server's
 * `apiKeys.anthropic` secret is deliberately NOT shipped down — a server-side
 * secret does not cross to a machine just to shorten a model list.
 *
 * ACCOUNT CONTEXT (POD-6534, F06): each CLI probe runs the installation's
 * verified executable under the ACCOUNT environment — account HOME, instance
 * selectors, foreign credentials stripped — the env the session child gets.
 * It used to run under the machine command env, so a probe named the
 * operator's HOME (and an ambient CODEX_HOME) while sessions ran as the
 * account. The Claude OAuth token comes from the account's credential folder.
 *
 * These contexts name the folders of the machine's own login: the
 * person's own folders, or the Podium home where that login lives there
 * (POD-7496). The harness package lists them contained (POD-7390), and a
 * listing leaves those folders unchanged.
 */
export function probeModelCatalog(
  ctx: HarnessManagementContext,
  signal: AbortSignal,
): Promise<MachineModelLists> {
  // Model discovery never writes separate version telemetry.
  return withHarnessVersionReporting(undefined, () => readModelCatalog(ctx, signal))
}

async function readModelCatalog(
  ctx: HarnessManagementContext,
  signal: AbortSignal,
): Promise<MachineModelLists> {
  signal.throwIfAborted()
  let byAgent: Awaited<ReturnType<typeof probeAllModels>> = {}
  let byHome: Awaited<ReturnType<typeof homeModelProbe>> = {}
  try {
    // MANAGEMENT CREDENTIAL HOME (POD-4305 F12): the probe must name the account
    // the child will run as — the provisioned native-account HOME when present —
    // never the operator's ambient HOME and never a server-side secret.
    const account = await resolveManagementAccount(ctx)
    signal.throwIfAborted()
    // Contexts for the CLI-probed harnesses, picked by the probeable set
    // itself (POD-4737) — Claude probes through its OAuth token, never a CLI,
    // so it takes an account (asked for by its own kind), not a context. A
    // harness this generation did not install gets no context and no probe.
    // No harness named here.
    // The machine's own login (POD-7496): where it is the Podium home, its
    // models are read there on Podium's install (`ownLoginContextFor`), and
    // Claude's through that home's login (`managementAccountFor`).
    const contexts: Partial<Record<ProbeableAgent, HarnessContext>> = {}
    if (account) {
      for (const kind of PROBEABLE_AGENTS) {
        const context = ownLoginContextFor(account, kind as BuiltinHarnessKind)
        if (context) contexts[kind] = context
      }
    }
    byAgent = await probeAllModels({
      contexts,
      ...(account ? { accountFor: (kind: string) => managementAccountFor(account, kind) } : {}),
      claude: {
        // DECISION (POD-6534), kept exactly as before: the Claude API key is
        // the DAEMON's own ANTHROPIC_API_KEY, not the account env's. The
        // account env strips that key (it is a foreignCredentialEnv for
        // Claude), so reading it there would silently switch every
        // API-key-billed machine to its OAuth login's model list. Whether the
        // list should follow the account's billing instead is a product
        // question for POD-6520; until it is answered, this read is pinned by
        // a test (account-scoped-operations.test.ts).
        ...(process.env.ANTHROPIC_API_KEY ? { apiKey: process.env.ANTHROPIC_API_KEY } : {}),
      },
    })
    signal.throwIfAborted()
    // Each Podium home's models, read in that home (credential management §10).
    // Sign-in folders only: the Podium home holds no login to read models with.
    const homes = (ctx.homes?.list() ?? []).filter((home) => !isPodiumHome(home))
    if (account && homes.length > 0) {
      byHome = await homeModelProbe(homes, {
        account: { home: account.home, env: account.machineEnv },
        context: (kind, side) => managementContextFor(account, kind as BuiltinHarnessKind, side),
      })
    }
  } catch (err) {
    signal.throwIfAborted()
    throw err
  }
  signal.throwIfAborted()
  return {
    byAgent,
    ...(Object.keys(byHome).length > 0 ? { byHome } : {}),
  }
}
