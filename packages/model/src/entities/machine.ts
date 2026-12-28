import { z } from 'zod'
import { ContextAvailability, ContextCapability } from '../context'
import { MachineIdField, RepoIdField, SessionIdField } from '../ids'
import {
  boundedArray,
  boundedRecord,
  WIRE_ANSWER_LIST_MAX,
  WIRE_FRAME_LIST_MAX,
  WIRE_RECORD_KEYS_MAX,
  WIRE_SHORT_LIST_MAX,
} from '../wire-bounds'
import { AgentKind, DriverFamilyWire, HarnessAgent, HarnessId, USAGE_HARNESS_KINDS } from './agent'
import { LoopMinuteWire } from './loop'

// ---------------------------------------------------------------------------
// Harness + tool inventory (was messages/inventory.ts)
// ---------------------------------------------------------------------------
// Machine inventory (#222): what a daemon's host can actually run. Built by the
// daemon (packages/harness buildInventory) and pushed AFTER the handshake
// authenticates — never inside pair/hello, which must stay fast and pre-auth.

/** External provider account identifier; it is not a Podium entity id. */
const ProviderAccountIdField = z.string().optional()

/** The probe answered no installation question before its shared budget expired. */
export const AgentProbeError = z.object({
  reason: z.literal('timed-out'),
  timeoutMs: z.number().int().positive(),
})
export type AgentProbeError = z.infer<typeof AgentProbeError>

/** Human-facing duration for an inconclusive inventory verdict. */
export function probeTimeoutDescription(error?: AgentProbeError): string {
  if (!error) return 'timed out'
  const seconds = Math.ceil(error.timeoutMs / 1000)
  return `timed out after ${seconds}s`
}

/** `USE` — the login in one harness home on a machine (credential management
 *  §10). `homeId` is `default` for the harness's own directory, else the Podium
 *  home `<credentialId>:<harness>`. */
export const HomeLogin = z.object({
  homeId: z.string().min(1),
  state: z.enum(['in', 'out', 'unknown']),
  identity: z
    .object({
      fingerprint: z.string().min(1),
      email: z.string().optional(),
      providerAccountId: ProviderAccountIdField,
    })
    .optional(),
  freshness: z.number().optional(),
})
export type HomeLogin = z.infer<typeof HomeLogin>

/** One installation of a harness the inventory verified (managed installs §8). */
const HarnessInstallVersion = z.object({
  /** Absolute path the version and identity probe ran. */
  path: z.string().min(1),
  /** What the CLI printed for its version; absent when it printed none. */
  version: z.string().optional(),
})

/**
 * A managed install's live progress (POD-7471): `download` while the vendor is
 * asked and the release fetched (bytes when a file streams; `totalBytes` when
 * the vendor names the size), `verify` while Podium checks the binary from
 * outside, `setup` while it publishes the release and readies the Podium home.
 */
export const HarnessInstallProgress = z.object({
  phase: z.enum(['download', 'verify', 'setup']),
  receivedBytes: z.number().int().nonnegative().optional(),
  totalBytes: z.number().int().positive().optional(),
})
export type HarnessInstallProgress = z.infer<typeof HarnessInstallProgress>

/**
 * `USE` — the two installs of one harness (docs/design/harness-managed-installs.md
 * §6.1 and §8): the person's own and Podium's. Present only when Podium has
 * managed this harness on the machine (the install ledger has a row for it), so
 * a machine with only the person's install reports what it always did, and an
 * older daemon or server simply has no `install`. The updater fills
 * `latest`, `lastCheckAt`, `paused`, `lastError` and `failingSince` once it runs.
 */
export const AgentInstallWire = z.object({
  /** The person's own install (command path, then the adapter's known folders). */
  external: HarnessInstallVersion.optional(),
  managed: z
    .object({
      /** The release a Podium home runs: the ledger's current, or its previous
       *  when the current one failed its probe. Absent when neither passed. */
      active: HarnessInstallVersion.extend({
        /** The release folder's number. */
        release: z.number().int().positive(),
      }).optional(),
      /** The ledger's current release, when it failed its probe and `active` is
       *  the previous one (or nothing). */
      currentFailed: z
        .object({ release: z.number().int().positive(), version: z.string().min(1) })
        .optional(),
      /** The release Podium can go back to. */
      previousVersion: z.string().optional(),
      /** The vendor's newest version, as last seen. */
      latest: z.string().optional(),
      /** When the vendor was last asked. */
      lastCheckAt: z.string().optional(),
      /** A requested installation is filling a new release. */
      installing: z
        .object({
          version: z.string().optional(),
          /** Where the install is; absent from daemons that report no progress. */
          progress: HarnessInstallProgress.optional(),
        })
        .optional(),
      /** Removal waits for the last running session; homes are kept. */
      removingAt: z.string().optional(),
      /** A person paused updates. */
      paused: z.boolean(),
      /** Its updater cannot be stopped; Podium installed it once and leaves updates to the vendor. */
      vendorUpdated: z.boolean().optional(),
      /** The last failed check or install. */
      lastError: z
        .object({ at: z.string(), message: z.string(), version: z.string().optional() })
        .optional(),
      /** First failure of the current run of failed checks or installs. */
      failingSince: z.string().optional(),
    })
    .optional(),
  /** The install ledger was lost or damaged and rebuilt from the release folders. */
  ledgerRebuilt: z.object({ at: z.string(), reason: z.enum(['missing', 'damaged']) }).optional(),
})
export type AgentInstallWire = z.infer<typeof AgentInstallWire>

/** `USE` — one agent CLI's install + login status on the daemon's machine.
 *  Use-gated: `login.account` names a person, and the install set describes what
 *  the owner's hardware can run. */
export const AgentInventory = z.object({
  kind: HarnessAgent,
  /** `null` means the bounded version probe timed out, so presence is unknown. */
  installed: z.boolean().nullable(),
  /** Why presence is unknown. Absent when the probe reached a definitive answer. */
  probeError: AgentProbeError.optional(),
  /** Parsed from `<cli> --version`; absent unless definitely installed. */
  version: z.string().optional(),
  /** Resolved binary path when installed (may be a bare PATH name). */
  path: z.string().optional(),
  login: z.object({
    /** 'unknown' for kinds with no credential detector (opencode, cursor). */
    state: z.enum(['in', 'out', 'unknown']),
    /** Email / account label when known (claude, codex, grok). */
    account: z.string().optional(),
    identity: z
      .object({
        fingerprint: z.string().min(1),
        email: z.string().optional(),
        providerAccountId: ProviderAccountIdField,
      })
      .optional(),
    freshness: z.number().optional(),
  }),
  /**
   * One entry per home of this harness on the machine (credential management
   * §10): `default` for the harness's own directory (the same answer as
   * `login`), then each home Podium created. Absent from daemons without homes.
   */
  logins: boundedArray(HomeLogin, WIRE_SHORT_LIST_MAX).optional(),
  /**
   * The person's install and Podium's, side by side (managed installs §8).
   * Absent unless Podium manages this harness here. `installed`, `version` and
   * `path` above keep naming the person's install when there is one, else
   * Podium's.
   */
  install: AgentInstallWire.optional(),
  /**
   * Programs this harness needs here for one use and does not find on PATH
   * (POD-7375). Claude Code on Linux needed bubblewrap to run on a credential
   * Podium passes in, until the credential went in on a pipe (POD-7378); no
   * harness declares one now. Absent when nothing is missing.
   */
  missingPrerequisites: boundedArray(
    z.object({
      /** The executable looked for (`bwrap`). */
      executable: z.string().min(1),
      /** The package a person installs (`bubblewrap`). */
      package: z.string().min(1),
      /** The use that needs it. */
      neededFor: z.enum(['passed-in-credential']),
      /** What happens without it, and how to install it, for the person. */
      message: z.string().min(1),
    }),
    WIRE_SHORT_LIST_MAX,
  ).optional(),
  /** Adapter admission for an explicit install on this machine. */
  management: z
    .object({
      installable: z.boolean(),
      /** Stable copy key. Unknown keys use generic person-facing copy. */
      reasonCode: z.string().optional(),
      /** Vendor install URL or command, declared by the adapter. */
      manualInstall: z.string().optional(),
      manualInstallKind: z.enum(['command', 'url']).optional(),
      /** Old daemon diagnostic; clients must not display it. */
      reason: z.string().optional(),
      homeVariable: z.string().optional(),
      updateNotice: z.string().optional(),
    })
    .optional(),
})
export type AgentInventory = z.infer<typeof AgentInventory>

/** `USE` — a non-harness CLI the host may carry. `gh` (#214) is the first
 *  consumer: its credential-propagation form needs to know a machine has gh on
 *  PATH. */
export const ToolInventory = z.object({
  name: z.string(),
  /** `null` means the bounded version probe timed out, so presence is unknown. */
  installed: z.boolean().nullable(),
  /** Why presence is unknown. Absent when the probe reached a definitive answer. */
  probeError: AgentProbeError.optional(),
  /** Parsed from `<name> --version`; absent unless definitely installed. */
  version: z.string().optional(),
  /** Resolved binary path when installed (may be a bare PATH name). */
  path: z.string().optional(),
})
export type ToolInventory = z.infer<typeof ToolInventory>

/** One harness's context mechanism on one driver. A declaration is distinct
 *  from native admission: `capability` is absent when the implementation
 *  declines, and `availability` keeps its unsupported reason. */
export const DriverContextWire = z.object({
  capability: ContextCapability.optional(),
  availability: ContextAvailability,
  /** This driver compacts this harness's context on request (POD-7657).
   *  Absent on older daemons and for drivers that cannot: no action offered. */
  compact: z.boolean().optional(),
})
export type DriverContextWire = z.infer<typeof DriverContextWire>

/** One driver's machine-level facts, independent of any session. `context` is
 *  keyed by open harness id, so several harnesses sharing one driver id
 *  (`generic-pty`, `headless`) each keep their own entry. */
export const DriverCapabilitiesWire = z.object({
  context: boundedRecord(HarnessId, DriverContextWire, WIRE_RECORD_KEYS_MAX),
})
export type DriverCapabilitiesWire = z.infer<typeof DriverCapabilitiesWire>

/** `USE` — the whole inventory is use-gated detail: it is the answer to "what
 *  can I run on your hardware, and as whom", which §3.1.4 M2 calls a
 *  code-execution boundary rather than a privacy one. */
export const Inventory = z.object({
  /** Node's platform name. `win32` is newer than the other two: a server older than it
   *  rejects a Windows daemon's inventory, which only a Windows machine ever sends. */
  os: z.enum(['linux', 'darwin', 'win32']),
  arch: z.enum(['x64', 'arm64']),
  /** Absent until #221 ships `podium --version`. */
  podiumVersion: z.string().optional(),
  /** The daemon user's real home. Absent on daemons predating this field. */
  homePath: z.string().min(1).optional(),
  /** All 5 HarnessAgent kinds, present or not. */
  agents: boundedArray(AgentInventory, WIRE_FRAME_LIST_MAX),
  /** Concrete runtime drivers admitted by this daemon's manifest and live
   * version/auth gates. Optional for older daemons; terminal drivers are
   * included so API consumers can distinguish a complete report. */
  runtimeDrivers: boundedArray(
    z.object({
      harness: HarnessAgent,
      id: z.string().min(1),
      family: DriverFamilyWire,
    }),
    WIRE_FRAME_LIST_MAX,
  ).optional(),
  /** What each driver this daemon knows can do, keyed by canonical driver id.
   * A session names only its bound driver; clients look the rest up here,
   * through the session's machine. Not `runtimeDrivers`: that list is what a
   * launcher may offer, while this also answers for explicit-only drivers such
   * as `headless`. Absent from older inventories, and a missing driver or
   * harness entry means unknown, never "unsupported". */
  driverCapabilities: boundedRecord(
    z.string().min(1),
    DriverCapabilitiesWire,
    WIRE_RECORD_KEYS_MAX,
  ).optional(),
  /** Non-harness CLIs (currently just `gh` for #214). Defaulted so an
   *  inventory_json blob persisted before this field parses back cleanly. */
  tools: boundedArray(ToolInventory, WIRE_FRAME_LIST_MAX).default([]),
})
export type Inventory = z.infer<typeof Inventory>

/** One harness's context entry in a machine's `driverCapabilities`.
 *  `undefined` is unknown: an older inventory, a driver or harness it does not
 *  report, or no identity to look up. `driverId` must already be canonical.
 *  Only own keys resolve, so a wire key never reaches a prototype member. */
export function driverContextFor(
  drivers: Inventory['driverCapabilities'],
  driverId: string | undefined,
  harness: string | undefined,
): DriverContextWire | undefined {
  if (!drivers || !driverId || !harness || !Object.hasOwn(drivers, driverId)) return undefined
  const context: Readonly<Partial<Record<string, DriverContextWire>>> | undefined =
    drivers[driverId]?.context
  return context && Object.hasOwn(context, harness) ? context[harness] : undefined
}

/** The headed driver is selected from the destination's admitted inventory. */
export function terminalRuntimeDriver(
  machine: { inventory?: Inventory } | undefined,
  harness?: AgentKind,
): NonNullable<Inventory['runtimeDrivers']>[number] | undefined {
  return machine?.inventory?.runtimeDrivers?.find(
    (driver) =>
      driver.family === 'terminal' && (harness === undefined || driver.harness === harness),
  )
}

// ---------------------------------------------------------------------------
// Machine identity + health (was messages/host.ts)
// ---------------------------------------------------------------------------

// Memory state of a daemon host. "Available" is the kernel's estimate of memory
// applications can still allocate without swapping (Linux MemAvailable) — used is
// total − available, NOT total − free, so page cache doesn't read as pressure.
// Swap travels alongside but is never folded into the headline number.
const byteCount = z.number().int().nonnegative()

/** `SEE` — pure health/liveness. */
export const HostMemoryWire = z.object({
  totalBytes: byteCount,
  availableBytes: byteCount,
  swapTotalBytes: byteCount,
  swapFreeBytes: byteCount,
})
export type HostMemoryWire = z.infer<typeof HostMemoryWire>

/**
 * `SEE` — one filesystem's capacity sample, `df`'s three columns and the path
 * they were read from. Used and available are BOTH carried because they do not
 * add up to the total: a Linux filesystem keeps a root-only reserve (5% by
 * default) that is neither in use nor available to the operator, and folding it
 * into either number would make the panel disagree with `df` on the same box.
 * The percentage is used ÷ (used + available), which is `df`'s Use% exactly.
 */
export const HostDiskWire = z.object({
  /** The directory sampled — the daemon host's home, where worktrees live. */
  path: z.string(),
  totalBytes: byteCount,
  usedBytes: byteCount,
  availableBytes: byteCount,
})
export type HostDiskWire = z.infer<typeof HostDiskWire>

/**
 * `SEE` — pure health/liveness. Kernel load averages plus logical core count so
 * clients and the server can form load-per-core without a second sample.
 * Optional on the metrics frame: a daemon predating the field must keep parsing.
 * macOS loadavg has different semantics (runnable + uninterruptible wait) but is
 * still directionally right for pressure.
 */
export const HostLoadWire = z.object({
  one: z.number().nonnegative(),
  five: z.number().nonnegative(),
  fifteen: z.number().nonnegative(),
  cpuCount: z.number().int().positive(),
})
export type HostLoadWire = z.infer<typeof HostLoadWire>

/** Live recovery observation; never persisted as evidence for a later connection. */
export const DaemonReadiness = z.object({
  state: z.enum(['attached', 'recovering', 'ready']),
  reason: z.string(),
  quarantinedBindings: z.number().int().nonnegative(),
})
export type DaemonReadiness = z.infer<typeof DaemonReadiness>

/** `SEE` — health/liveness sample, plus the machine identity it is about. */
export const HostMetricsWire = z.object({
  daemonReadiness: DaemonReadiness.optional(),
  /** Bindings withheld from new work pending server confirmation. */
  quarantinedBindings: z.number().int().nonnegative().optional(),
  hostname: z.string(),
  machineId: MachineIdField.optional(), // server-filled before broadcast
  name: z.string().optional(), // server-filled before broadcast
  sampledAt: z.string(), // ISO 8601
  memory: HostMemoryWire,
  /** Kernel load averages + core count. Optional for mixed-version fleets. */
  load: HostLoadWire.optional(),
  /** Volume capacity, sampled at most once a minute. Absent on older daemons
   * or when the filesystem cannot be measured; never an empty-disk reading. */
  disk: HostDiskWire.optional(),
  /** Protected/ineligible idle-live sessions above the convergence target.
   *  ON THE §3.1.2 OPEN BOUNDARY: this is a session COUNT, and whether counts
   *  are an existence leak is deliberately undecided. Marked `SEE` because it is
   *  health-shaped; whoever draws the projection may move it to `USE`. */
  idleCapUnmet: z.number().int().nonnegative().optional(),
  /**
   * Client terminals on this machine that nobody is watching — what could be
   * reclaimed under pressure WITHOUT touching a session (spec §5: attachments
   * are pure convenience and go first, the session engine is untouched).
   *
   * A COUNT, on the same §3.1.2 boundary and for the same reason as
   * `idleCapUnmet` above: health-shaped, `SEE`, and whether counts are an
   * existence leak stays deliberately undecided. It names no session — which is
   * also all the pressure policy needs, since the machine picks WHICH to close
   * (it holds the ages and the viewer state; the server holds the threshold).
   * Optional for mixed-version fleets: absent means a daemon that predates
   * attachments, not a machine with none.
   */
  reclaimableAttachments: z.number().int().nonnegative().optional(),
  /**
   * What this machine's AGENT SESSIONS are using, against the aggregate
   * throttle their slice carries (POD-2413; spec §6).
   *
   * `memory` above is the whole host, which cannot say WHOSE pressure it is: a
   * browser and a fleet of runaway agents produce the same number, and only one
   * of them is fixed by parking a session. This pair is the attributable
   * signal — the sessions slice's `memory.current` and its `MemoryHigh` — so
   * the reclaim policy can act on evidence about sessions rather than on a
   * host-wide proxy.
   *
   * `SEE`, and no session is named: an aggregate is exactly what the policy
   * needs, since the machine picks which session to give back. Optional for
   * mixed-version fleets and for every host without cgroups.
   */
  sessionsMemory: z
    .object({
      currentBytes: byteCount,
      highBytes: byteCount,
      /**
       * PSI `full avg10` for the slice: the share of the last ten seconds in
       * which EVERY runnable session task was blocked on memory at once.
       *
       * THIS is the pressure signal; the two byte counts are context. cgroup
       * `memory.current` counts reclaimable page cache and the kernel only
       * reclaims at the high line, so a build-heavy slice sits pinned at its
       * watermark with memory genuinely free — acting on "current >= high"
       * would park sessions on a host under no pressure at all. `full` rather
       * than `some` for the same reason at one remove: some-stalling is what an
       * ordinary parallel build does all the time. Optional: a kernel without
       * PSI reports nothing rather than a zero.
       */
      stalledPct: z.number().nonnegative().optional(),
    })
    .optional(),
  /**
   * WHAT THIS MACHINE'S DAEMON EVENT LOOP DID IN ITS LAST COMPLETE MINUTE
   * (loop-profile-levels design §7.1).
   *
   * It rides on THIS frame rather than on a channel of its own because the
   * frame already exists, already arrives from every daemon, and is already
   * scoped to the machine the record is about. A second push would be a second
   * thing to authenticate, a second thing to reconnect, and a second thing to
   * forget to send.
   *
   * THE SAME MINUTE REPEATS UP TO FOUR TIMES. This push runs every 15 s and the
   * accounting closes a minute every 60 s, so consecutive frames carry the same
   * record. That redundancy is deliberate and belongs on the SENDER: the
   * receiver can collapse two identical minutes by `at` and can never recover
   * one that a reconnect ate. The server keeps the newest per machine BY `at`,
   * never by arrival — samples from a machine whose clock or link reordered
   * them must not be able to install an older minute over a newer one.
   *
   * Absent below level `accounting`, absent before the daemon's first minute
   * completes, and absent from an older daemon — which is why it is optional
   * and why the parser here was widened in the same change that taught the
   * daemon to send it. Never forwarded to clients: the server strips it when it
   * tags the sample, since the web app renders none of it and it is by far the
   * largest field on this frame.
   */
  loop: LoopMinuteWire.optional(),
})
export type HostMetricsWire = z.infer<typeof HostMetricsWire>

/** `SEE` for everything except `inventory` and `harnessVersions`, which are `USE`. The machine's
 *  existence, name and liveness are the whole content of §3.1.4 M1's `see`
 *  verb; `inventory` is what a principal with `see` but not `use` must not
 *  learn, and it is a single field so the projection split is a field drop. */
/** One principal's live USE verdict for a visible machine. */
export const MachineUseDecision = z.enum(['granted', 'denied'])
export type MachineUseDecision = z.infer<typeof MachineUseDecision>

/** Desired services on a fleet machine. Availability is observed independently;
 * neither enrollment nor historical component data proves a live daemon. */
export const MachineComponent = z.enum(['daemon', 'server'])
export type MachineComponent = z.infer<typeof MachineComponent>

/** The server-owned service assignment for one enrolled machine. */
export const MachineServiceAssignment = z.object({
  server: z.boolean(),
  agentExecution: z.boolean(),
})
export type MachineServiceAssignment = z.infer<typeof MachineServiceAssignment>

/**
 * One supervisor observation. Policy says whether the service is intended to
 * run; state says what the parent actually observed in this boot. Keeping them
 * separate lets the fleet distinguish a deliberate disable from a refused or
 * crashed assigned service.
 */
export const MachineServiceStatus = z.object({
  policy: z.enum(['enabled', 'disabled']),
  state: z.enum(['starting', 'available', 'refused', 'stopped']),
  reason: z.string().optional(),
  observedAt: z.string(),
})
export type MachineServiceStatus = z.infer<typeof MachineServiceStatus>

export const MachineTopology = z.object({
  persistence: z.enum(['systemd', 'detached', 'unmanaged']),
  legacyUnits: z.array(z.string()),
  parentUnit: z.enum(['active', 'inactive', 'absent']),
})
export type MachineTopology = z.infer<typeof MachineTopology>

export const MachineServiceReport = z.object({
  server: MachineServiceStatus,
  agentExecution: MachineServiceStatus,
  /** True when the local disable-only lockout subtracted agent execution. */
  agentExecutionLockout: z.boolean().optional(),
  /** Display-only local crash-owner fact; no server policy may depend on it. */
  crashOwner: z.string().optional(),
  topology: MachineTopology.optional(),
})
export type MachineServiceReport = z.infer<typeof MachineServiceReport>

/** Which compatibility-window path currently represents this machine. */
export const MachinePresenceSource = z.enum(['supervisor', 'legacy-daemon'])
export type MachinePresenceSource = z.infer<typeof MachinePresenceSource>

/**
 * The update authority selected for one managed machine.
 *
 * `dev` is the coordinating source server's exact signed git/bundle target.
 * `edge` and `stable` are release targets whose artifacts must verify against
 * Podium's baked release key. The value is an authority choice, not a build
 * identity: a machine may still report its previous release while converging.
 */
export const UpdateChannel = z.enum(['dev', 'edge', 'stable'])
export type UpdateChannel = z.infer<typeof UpdateChannel>

/**
 * The channel an instance follows when nothing anywhere has chosen one.
 *
 * The SAME value `resolveUpdateChannel()` falls back to in @podium/runtime, and
 * deliberately the only place that literal is written on the server side of the
 * fence: @podium/runtime is the lower layer and cannot be imported by the model,
 * so the two are stated independently and the pair is asserted by a test rather
 * than by hope.
 */
export const DEFAULT_FLEET_UPDATE_CHANNEL: UpdateChannel = 'stable'

/**
 * THE ONE PLACE A MACHINE'S UPDATE CHANNEL IS DECIDED (POD-2100).
 *
 * A machine's channel is its own pin when it has one, and the instance's fleet
 * default when it does not — that is the whole rule, and it belongs in one
 * function because the alternative shipped: `UpdatesService.channelOf` defaulted
 * an unpinned machine to `dev` while the fleet handlers defaulted it to
 * `stable`, so the same machine resolved to two different authorities depending
 * on which code path asked. Two answers to "which channel is this machine on" is
 * not a rounding error; it decides which target gets granted.
 *
 * `fleetDefault` is passed rather than read so that no layer below the
 * composition root reaches for config, and so a test can state a fleet default
 * instead of mutating the environment.
 */
export function resolveMachineChannel(
  pinned: UpdateChannel | null | undefined,
  fleetDefault: UpdateChannel | null | undefined,
): UpdateChannel {
  return pinned ?? fleetDefault ?? DEFAULT_FLEET_UPDATE_CHANNEL
}

export const MachineHarnessVersion = z.object({
  harness: z.string(),
  version: z.string(),
  firstSeen: z.string(),
  lastSeen: z.string(),
  /** Derived at read time from the current harness policy, never an admission input. */
  verifiedThrough: z.string().optional(),
  unverified: z.boolean().optional(),
})
export type MachineHarnessVersion = z.infer<typeof MachineHarnessVersion>

export const MachineWire = z.object({
  /** Retained audit identity; revoked machines cannot execute or receive control. */
  revokedAt: z.string().nullable().optional(),
  /** Explicit admin-selected replacement; never inferred from display names. */
  supersededBy: MachineIdField.nullable().optional(),
  supersedable: z.boolean().optional(),
  daemonReadiness: DaemonReadiness.optional(),
  /** USE: harness installation history is hidden without execution consent. */
  harnessVersions: z.array(MachineHarnessVersion).optional(),
  /** THE machine id itself — and the site that made ADR 1 Amendment 2 D16.2 an
   *  ORDERING constraint rather than a preference: while the server upserted this
   *  row with the constant `'local'`, branding here would have minted a well-typed
   *  `MachineId` for a sentinel at its source. POD-318 retired the constant (the row
   *  carries the id minted in `<stateDir>/machine.id`) and `MachineId` refuses both
   *  literals, so the brand lands. */
  id: MachineIdField,
  name: z.string(),
  hostname: z.string(),
  online: z.boolean(),
  lastSeenAt: z.string(), // ISO 8601
  /** The live path selected by compatibility-window arbitration. */
  presenceSource: MachinePresenceSource.optional(),
  /** Last supervisor report, retained while offline. */
  services: MachineServiceReport.optional(),
  /** Server intent, distinct from what the current boot is actually running. */
  serviceAssignment: MachineServiceAssignment.optional(),
  availability: z
    .object({
      epoch: z.string(),
      server: z.boolean(),
      daemon: z.boolean(),
      supervisor: z.boolean(),
    })
    .optional(),
  /** The authenticated viewer's live `USE` decision. Absent only on unscoped internal lists. */
  use: MachineUseDecision.optional(),
  /** SEE: whether the authenticated viewer is the personal grantee; never an owner id. */
  owned: z.boolean().optional(),
  /** SEE: owner or admin custody authority after agent narrowing. Absent means not evaluated. */
  transferable: z.boolean().optional(),
  /** Explicit absence of a personal grantee; nobody may use this machine. */
  unowned: z.boolean().optional(),
  /** Viewer may adopt this unowned machine. Absent means not evaluated. */
  adoptable: z.boolean().optional(),
  /** Whether this machine was paired as a Podium-managed host. */ podiumManaged: z
    .boolean()
    .optional(),
  /** A sandbox a start made, never offered as a machine (POD-9344). */
  sandbox: z.literal(true).optional(),
  /** SEE: compatibility projection of desired assignment; never attachment evidence. */
  components: z.array(MachineComponent).optional(),
  /** `USE` — see {@link Inventory}. */
  inventory: Inventory.optional(),
  /**
   * The channel this machine will actually update from — its own pin when it has
   * one, otherwise the instance's fleet default. Read this to say what a machine
   * DOES; read `updateChannelOverride` to say what an operator CHOSE (POD-1882).
   */
  updateChannel: UpdateChannel.optional(),
  /**
   * The operator's per-machine pin, or `null` for "follows the fleet default".
   * Null is meaningful, so this is nullable rather than merely absent.
   */
  updateChannelOverride: UpdateChannel.nullable().optional(),
  /** Peer-asserted build label; absent/null until the daemon reports one. */
  appVersion: z.string().nullable().optional(),
  /** Peer-asserted protocol schema digest; informational only. */
  wireSchemaDigest: z.string().nullable().optional(),
  /** Whether the daemon runs an installed bundle or a source checkout. */
  installKind: z.string().nullable().optional(),
  /** Delivery and feature capabilities offered in the daemon's last authenticated hello. */
  deliveryCaps: z.array(z.string()).optional(),
  /** Whether this row can receive the current server under the server-move wire contract. */
  serverMoveEligibility: z
    .object({
      eligible: z.boolean(),
      reason: z.enum(['current-server', 'offline', 'unsupported']).optional(),
    })
    .optional(),
  /** When the server last accepted the build report. */
  buildReportedAt: z.string().nullable().optional(),
  /** Derived relative state; never persisted. */
  versionState: z.enum(['unreported', 'current', 'behind', 'ahead']).optional(),
  /** The selected channel's currently advertised target label, when available. */
  targetVersion: z.string().nullable().optional(),
  /** Why the selected authority currently has no trusted target. */
  targetUnavailableReason: z.string().nullable().optional(),
})
export type MachineWire = z.infer<typeof MachineWire>

// ---------------------------------------------------------------------------
// Memory attribution (was messages/host.ts)
// ---------------------------------------------------------------------------
// Who owns the used memory. Agents are attributed by process tree (the session's
// PTY/durable-host subtree); projects by working directory under a controlled root.
// Sizes are PSS where readable (shared pages divided fairly), RSS otherwise.

/** `USE` — ON THE §3.1.2 OPEN BOUNDARY: this is literally a machine session
 *  list, one of the named-but-undecided existence-leak cases. Marked `USE`
 *  because it names sessions running on someone else's hardware. */
export const AgentMemoryWire = z.object({
  sessionId: SessionIdField,
  bytes: z.number().int().nonnegative(),
  processCount: z.number().int().nonnegative(),
})
export type AgentMemoryWire = z.infer<typeof AgentMemoryWire>

/** `USE` — `root` and `topProcesses[].name` describe what is checked out and
 *  running on the owner's machine. */
export const ProjectMemoryWire = z.object({
  root: z.string(),
  bytes: z.number().int().nonnegative(),
  processCount: z.number().int().nonnegative(),
  topProcesses: boundedArray(
    z.object({ name: z.string(), bytes: z.number().int().nonnegative() }),
    WIRE_FRAME_LIST_MAX,
  ),
})
export type ProjectMemoryWire = z.infer<typeof ProjectMemoryWire>

// ---------------------------------------------------------------------------
// Token usage + plan quota (was messages/host.ts)
// ---------------------------------------------------------------------------

/** `USE` — token-usage harvest from harness transcripts (ccusage-style, in-house
 *  so it feeds the same wire). Hourly buckets keep the payload small while
 *  supporting 5h/weekly windows and per-day analytics. */
export const UsageBucketWire = z.object({
  /** Bucket start, ISO 8601, truncated to the hour. */
  hour: z.string(),
  model: z.string(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheCreationTokens: z.number().int().nonnegative(),
  /** Subset of cacheCreationTokens written with Anthropic's 1-hour TTL.
   * Optional so a new client can still read buckets from an older daemon. */
  cacheCreation1hTokens: z.number().int().nonnegative().optional(),
  messages: z.number().int().nonnegative(),
})
export type UsageBucketWire = z.infer<typeof UsageBucketWire>

/**
 * Merge hourly usage buckets by `(hour, model)`. A single bucket per pair is the
 * wire contract: the cost sheet's model table must never print one twice.
 */
export function mergeBuckets(buckets: UsageBucketWire[]): UsageBucketWire[] {
  const merged = new Map<string, UsageBucketWire>()
  for (const b of buckets) {
    const key = `${b.hour}|${b.model}`
    const seen = merged.get(key)
    if (!seen) {
      merged.set(key, { ...b })
      continue
    }
    seen.inputTokens += b.inputTokens
    seen.outputTokens += b.outputTokens
    seen.cacheReadTokens += b.cacheReadTokens
    seen.cacheCreationTokens += b.cacheCreationTokens
    seen.cacheCreation1hTokens = (seen.cacheCreation1hTokens ?? 0) + (b.cacheCreation1hTokens ?? 0)
    seen.messages += b.messages
  }
  return [...merged.values()].sort((a, b) => a.hour.localeCompare(b.hour))
}

/**
 * `USE` — one transcript file's usage, with the file kept as the key.
 *
 * The bucket set above answers "what did this host spend, by hour and model" and
 * deliberately forgets which session each record came from. That erasure is what
 * makes per-task cost impossible without a second walk of the same 4GB, so this
 * shape carries the one fact the fold discards: the PATH the records were read
 * from. The server turns a path into a session (and therefore an issue) with one
 * indexed lookup per FILE — never per record, which is the whole reason
 * attribution is affordable at all.
 *
 * TWO FOLDS, ON PURPOSE. `windowModels` covers the records inside the requested
 * window and is what the usage sheet's by-task section reads; `models` covers the
 * whole file and is what the durable per-session row stores, because "what did
 * this task cost" outlives any window. Sending the underlying hour buckets
 * is additionally needed to isolate usage by run owner on shared machines.
 * Those buckets stay server-side until their transcript has an owner.
 */
export const UsageModelTotalWire = z.object({
  model: z.string(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheCreationTokens: z.number().int().nonnegative(),
  cacheCreation1hTokens: z.number().int().nonnegative().optional(),
  messages: z.number().int().nonnegative(),
})
export type UsageModelTotalWire = z.infer<typeof UsageModelTotalWire>

export const UsageSourceWire = z.object({
  /** Absolute path of the transcript this usage was read from. */
  path: z.string(),
  /** Which harness wrote it. Derived from {@link USAGE_HARNESS_KINDS} — the
   *  FLOOR mark keys off this and nothing else. */
  harness: z.enum(USAGE_HARNESS_KINDS),
  /** Bytes of this file consumed so far — the incremental cursor, exact. */
  scannedBytes: z.number().int().nonnegative(),
  firstTsMs: z.number().int().nonnegative(),
  lastTsMs: z.number().int().nonnegative(),
  /** Every record in the file, folded by model. */
  models: boundedArray(UsageModelTotalWire, WIRE_FRAME_LIST_MAX),
  /** The subset at or after the scan's `sinceMs`, folded by model. */
  windowModels: boundedArray(UsageModelTotalWire, WIRE_FRAME_LIST_MAX),
  /** Per-file hourly buckets let the server filter by the run's human before
   * merging. Optional for old daemons; their aggregate cannot be disclosed on
   * a multi-member instance without this attribution. */
  windowBuckets: boundedArray(UsageBucketWire, WIRE_ANSWER_LIST_MAX).optional(),
})
export type UsageSourceWire = z.infer<typeof UsageSourceWire>

// ── Agent plan-quota (rate-limit windows). Distinct from UsageBucketWire, which
// is transcript-harvested token-cost analytics. Quota is the share of each rolling
// plan window consumed + when it resets, read live from each agent's own usage
// endpoint on the daemon host. Providers may add/remove scoped windows over time.

/** `USE` — the owner's plan capacity. */
export const QuotaWindowWire = z.object({
  key: z.string().min(1),
  label: z.string(),
  usedPercent: z.number(), // 0..100
  resetsAt: z.string(), // ISO 8601 ('' when unknown)
  // 0 when a provider reports a new limit without enough metadata to infer its
  // rolling duration. The UI still shows it, but omits the pace marker.
  windowMinutes: z.number().int().nonnegative(),
  // Set when the provider scopes this limit to one model (Claude's
  // `weekly_scoped` + `scope.model`). Such a window is extra capacity for that
  // model alone: spending it drops the model, not the harness, which falls back
  // onto the unscoped pool. Absent means the window gates all work.
  scopeModel: z.string().optional(),
  /** An independent model-family pool. Its windows constrain that pool;
   * exhausting it does not exhaust a different pool on the same account. */
  pool: z.string().optional(),
})
export type QuotaWindowWire = z.infer<typeof QuotaWindowWire>

/** `USE` — `account.email` / `account.plan` name the machine owner's
 *  subscription. §3.1.4 M2's unresolved billing question ("server-injected
 *  material IS separable and should plausibly bill the delegating human") lands
 *  on this schema; it is a per-feature call, not settled here. */
export const AgentQuotaWire = z.object({
  agent: AgentKind,
  /** The Podium home this quota is for (credential management §10); absent
   *  for the harness's own directory. */
  homeId: z.string().optional(),
  status: z.enum(['ok', 'unauthenticated', 'expired', 'error']),
  account: z.object({ email: z.string().optional(), plan: z.string().optional() }).optional(),
  windows: boundedArray(QuotaWindowWire, WIRE_SHORT_LIST_MAX),
  /** The account's native AI-credit balance, separate from plan windows. */
  credits: z.object({ remaining: z.number().finite().nonnegative() }).optional(),
  error: z.string().optional(),
  fetchedAt: z.string(), // ISO 8601
})
export type AgentQuotaWire = z.infer<typeof AgentQuotaWire>

/** `USE` — the last quota the machine reported, available with its link down. */
export const MachineQuotaWire = z.object({
  machineId: MachineIdField,
  machineName: z.string(),
  hostname: z.string(),
  agents: boundedArray(AgentQuotaWire, WIRE_FRAME_LIST_MAX),
  /** When the server saved this reading. Its age stays visible while offline. */
  reportedAt: z.string().datetime().optional(),
})
export type MachineQuotaWire = z.infer<typeof MachineQuotaWire>

// ── Quota HISTORY. The wires above are the live reading; these are the record of
// what each window came to before it reset. Nothing upstream keeps that record —
// no provider reports a window id, a start, or a prior period — so it exists only
// because this server samples and folds.

/**
 * The identity a quota window belongs to. Rate limits are per-ACCOUNT, not per
 * machine: two machines signed into one account share a pool, and keying history
 * by machine would double-count it. Falls back to the machine when the provider
 * reports no email, so two machines we cannot prove share an account are never
 * merged.
 */
export function quotaAccountKey(
  agent: AgentKind,
  email: string | undefined,
  machineId: string,
): string {
  return email ? `${agent}::${email}` : `${agent}::machine:${machineId}`
}

/**
 * `USE` — one concrete run of a rolling quota window, from its start to the reset
 * that ended it. This is the unit the history chart is made of: "how well did I
 * use my quota" has exactly one honest answer per instance, `peakPercent`.
 *
 * PEAK, NOT LAST. The closing sample is always stale by up to one sampling
 * interval, so a window still climbing when it rolled over would be understated
 * by its final reading. The peak is stable against a missed last sample.
 *
 * NO PROVIDER REPORTS A WINDOW START. `startedAt` is derived as
 * `resetsAt - windowMinutes`, and is absent when the provider reports no duration
 * (`windowMinutes: 0`, a legitimate value meaning "unknown").
 */
export const QuotaWindowHistoryWire = z.object({
  accountKey: z.string().min(1),
  agent: AgentKind,
  /** `session` · `weekly-all` · `weekly-scoped:model:fable` · `weekly` … */
  windowKey: z.string().min(1),
  label: z.string(),
  scopeModel: z.string().optional(),
  /** Plan tier at the time. A percentage of one pool is NOT comparable to a
   *  percentage of another, so a change here segments the series. */
  plan: z.string().optional(),
  resetsAt: z.string(),
  startedAt: z.string().optional(),
  windowMinutes: z.number().int().nonnegative(),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
  firstPercent: z.number(),
  peakPercent: z.number(),
  lastPercent: z.number(),
  sampleCount: z.number().int().nonnegative(),
  /** True once `now` is past `resetsAt`: the window is over and its peak is final. */
  closed: z.boolean(),
  /** First seen more than one sampling interval after the window started, so its
   *  early life was never watched and the peak may understate what was spent. */
  partial: z.boolean(),
  /** `live` — sampled by this server. `backfill` — recovered from harness files on
   *  the daemon host, which only Codex and Grok write. */
  source: z.enum(['live', 'backfill']),
})
export type QuotaWindowHistoryWire = z.infer<typeof QuotaWindowHistoryWire>

// ---------------------------------------------------------------------------
// Repos, worktrees and directory browsing (was messages/discovery.ts)
// ---------------------------------------------------------------------------
// These are per-machine facts in the fullest sense: §3.1.4 M1 gives "what is
// checked out on it" as the canonical example of what `see` must NOT reveal.

/** `USE` — a worktree is a per-(branch, machine) materialization. */
export const GitWorktreeWire = z.object({
  path: z.string(),
  branch: z.string().optional(),
  headSha: z.string().optional(),
  /** ON THE §3.1.2 OPEN BOUNDARY: "whether a worktree is in use" is one of the
   *  named-but-undecided existence questions. */
  locked: z.boolean().optional(),
  prunable: z.boolean().optional(),
})
export type GitWorktreeWire = z.infer<typeof GitWorktreeWire>

/** `USE` — the machine's repos and prefixes. */
export const GitRepositoryWire = z.object({
  path: z.string(),
  kind: z.enum(['repository', 'worktree', 'bare']),
  branch: z.string().optional(),
  headSha: z.string().optional(),
  originUrl: z.string().optional(),
  // Always present on the wire; defaults to [] so producers may omit it safely.
  worktrees: boundedArray(GitWorktreeWire, WIRE_ANSWER_LIST_MAX).default([]),
  /** Server-stamped on scanReposAll(); the daemon never sets this. It used to be
   *  carved out of the brand because `repos.machine_id` DEFAULTED to `'__local__'`
   *  and the database manufactured that sentinel for any insert omitting the column
   *  — POD-318 dropped the default and every writer names a real machine. */
  machineId: MachineIdField.optional(),
  /** Server-stamped stable repo identity (#74); the daemon never sets this. */
  repoId: RepoIdField.optional(),
})
export type GitRepositoryWire = z.infer<typeof GitRepositoryWire>

/** `USE` — carries filesystem paths from the scanned machine. */
export const GitDiscoveryDiagnosticWire = z.object({
  severity: z.enum(['warning', 'error']),
  path: z.string(),
  message: z.string(),
})
export type GitDiscoveryDiagnosticWire = z.infer<typeof GitDiscoveryDiagnosticWire>

// Directory browsing (POD-814). The repo picker browses the
// SELECTED machine's disk through its daemon. The server host's own filesystem is
// never the browse target: users pick a machine, and in hub-only mode
// (mode=server) the hub may run no daemon at all.

/** `USE` — a listing of the owner's disk; §3.1.4 M1 puts "read/write files"
 *  squarely in the `use` verb. */
export const DirectoryEntryWire = z.object({
  name: z.string(),
  path: z.string(),
  /** This subfolder is itself a git repo (has a `.git`) — the browser badges it
   *  (POD-855). Cheap: one stat per entry on the daemon. Optional
   *  for back-compat; an older daemon omits it and the browser shows no badge. */
  isRepo: z.boolean().optional(),
})
export type DirectoryEntryWire = z.infer<typeof DirectoryEntryWire>

/** `USE` — see {@link DirectoryEntryWire}. */
export const DirectoryListingWire = z.object({
  /** The resolved directory that was listed (realpath of the requested path). */
  path: z.string(),
  /** The browsed machine's $HOME — the picker's "Home" button target. */
  homePath: z.string(),
  /** null at the filesystem root, where there is nowhere further up. */
  parentPath: z.string().nullable(),
  // Always present on the wire; defaults to [] so producers may omit it safely.
  entries: boundedArray(DirectoryEntryWire, WIRE_ANSWER_LIST_MAX).default([]),
  /** The browsed folder ITSELF is a git repo — the picker only lets you add a repo
   *  (POD-855), so this gates the "Add repo" button. Optional for
   *  back-compat with pre-POD-855 daemons. */
  isRepo: z.boolean().optional(),
  /** The browsed repo's origin URL when it has one — the picker names the add
   *  target from it (repoNameFromOrigin), falling back to the folder name. */
  originUrl: z.string().optional(),
})
export type DirectoryListingWire = z.infer<typeof DirectoryListingWire>
