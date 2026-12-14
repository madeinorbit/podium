import type { MachinePresenceSource, UpdateChannel } from '@podium/model'
import {
  type ConvergenceState,
  DAEMON_WIRE_VERSION,
  isProvablyNewer,
  MIN_DAEMON_WIRE_VERSION,
  type UpdateTrustRoot,
  versionSupport,
  type WireVersionRange,
} from '@podium/protocol'

import type { MachineFailureReason } from './recovery-store'

export interface WaveMachine {
  id: string
  name?: string
  channel?: UpdateChannel
  version: string
  state: ConvergenceState
  online: boolean
  /** Busy is only a canary preference; sessions survive the restart. */
  busy: boolean
  detail?: string
  reason?: MachineFailureReason
  /**
   * How far this machine's current phase has got, as its last heartbeat said
   * (POD-2101). Absent for a daemon that predates progress reporting, or for a
   * delivery whose length nothing declared — never a manufactured zero.
   */
  percent?: number
  /** The phase that percentage is about — `downloading`, and nothing else now. */
  phaseDetail?: string
  /**
   * Whether this daemon owns a packaged install that a fleet grant can replace.
   * Absent for older reports and therefore deliberately eligible: uncertainty
   * must stay visible rather than silently dropping a machine from a wave.
   */
  installKind?: string
  /**
   * How this machine can take delivery, as its daemon reported at handshake
   * (`deliveryCaps` in apps/daemon/src/build-report.ts): an INSTALLED machine
   * offers `update.delivery.feed`, and a machine running from SOURCE offers no
   * delivery at all — it has no install directory to swap. Absent for a machine
   * that has never reported a build.
   */
  deliveryCaps?: readonly string[]
  /**
   * Which compatibility-window presence path owns this row. Supervisor reports
   * are authoritative: an empty capability list is an explicit inability to
   * take delivery, while an old daemon's absent/empty list remains unknown.
   */
  presenceSource?: MachinePresenceSource
  /** Display-only explanation for an explicit lack of delivery capability. */
  deliveryUnavailableReason?: string
  /**
   * WHICH BYTES THIS MACHINE COULD EVEN RUN (POD-2783), in the release
   * manifest's own vocabulary — `darwin-aarch64`, `linux-x86_64` — derived from
   * the os/arch its daemon reported at handshake through `platformTargetFor`,
   * which is the same function the mint keys the manifest by.
   *
   * Absent for a machine that has never reported an inventory, and absent means
   * ELIGIBLE for the reason absent `deliveryCaps` does: a machine that has not
   * said what it is must stay visible rather than be silently stranded.
   */
  platform?: string
  /**
   * DOES THIS SERVER'S OWN COORDINATOR RUN HERE (POD-3170)?
   *
   * True for exactly one machine — the host whose parent supervises the process
   * planning this round. Replacing it is not one machine's update among several:
   * it takes down the socket every other grant went out on, the artifact route
   * every other machine is downloading from, and the in-memory grant bookkeeping
   * that would let the successor notice. See {@link decideWave}.
   *
   * Absent means "not the coordinator", which is the safe direction: a fleet
   * whose composition root never states this simply plans as it did before.
   */
  coordinator?: boolean
}

/** Explicit source checkouts are operators of their files, not package consumers. */
export function isPackagedRolloutTarget(machine: Pick<WaveMachine, 'installKind'>): boolean {
  return machine.installKind !== 'source'
}

/** Ordinary updates never downgrade an orderable version. Unorderable labels still converge on a mismatch. */
export function machineNeedsUpdate(
  machine: Pick<WaveMachine, 'version'>,
  targetVersion: string,
): boolean {
  return machine.version !== targetVersion && !isProvablyNewer(machine.version, targetVersion)
}

/**
 * WHAT A TARGET CAN ACTUALLY BE DELIVERED AS.
 *
 * `headless` plus every `headlessAlternatives` entry, because the daemon's own
 * planner considers exactly that set (`planConvergence`).
 */
export function offeredDeliveries(target: {
  artifacts: {
    headless?: { delivery: string }
    headlessAlternatives?: readonly { delivery: string }[]
  }
}): string[] {
  return [
    ...(target.artifacts.headless ? [target.artifacts.headless.delivery] : []),
    ...(target.artifacts.headlessAlternatives ?? []).map((artifact) => artifact.delivery),
  ]
}

/**
 * WHETHER THIS MACHINE HAS SAID IT CANNOT TAKE A FLEET DELIVERY AT ALL.
 *
 * A supervisor's report is authoritative, so its empty list is a refusal. A legacy
 * daemon's EXPLICIT empty list is one too (POD-5931): release 0.1.0's daemon reported
 * `[]` exactly when it ran inside the desktop app, whose shell installs it, and every
 * other daemon then and since lists at least one delivery. Granting that daemon a
 * target is a guaranteed refusal that failed the whole update for everyone, and it
 * hid the one path that works — the desktop page installing the app update. Only an
 * absent list (a daemon that never reported) stays unknown, and unknown means yes.
 */
export function machineRefusesDelivery(
  machine: Pick<WaveMachine, 'deliveryCaps' | 'presenceSource'>,
): boolean {
  if (machine.presenceSource === 'supervisor') return (machine.deliveryCaps?.length ?? 0) === 0
  return machine.presenceSource === 'legacy-daemon' && machine.deliveryCaps?.length === 0
}

/** The sentence a refusing machine's row carries; see {@link machineRefusesDelivery}. */
export function deliveryRefusalReason(
  machine: Pick<WaveMachine, 'presenceSource' | 'deliveryUnavailableReason'>,
): string {
  if (machine.deliveryUnavailableReason) return machine.deliveryUnavailableReason
  return machine.presenceSource === 'legacy-daemon'
    ? 'updates when its Podium app updates'
    : 'cannot take delivery'
}

/**
 * WHETHER THIS MACHINE COULD TAKE THIS TARGET AT ALL — asked BEFORE granting.
 *
 * The daemon already answers this for itself and reports `cannot:
 * unsupported-delivery`. Asking only there means the fleet learns by FAILING:
 * the operator clicks Update, watches one machine converge, and then gets "The
 * machines do not support this update's delivery method" from the next one.
 *
 * Measured on the live fleet when this was written: two machines ran from
 * source (caps `[update.delivery.git]`) and one was installed (caps
 * `[feed, bundle]`). A `dev+<sha>` target with no packed tarball offered git
 * ALONE, so the installed machine could never take it — but a source machine
 * reporting `current` ticked the wave, which granted that machine the target
 * anyway. The plan already refused to wave such a machine
 * (`machineCanTakeTargetNow`); nothing enforced it where grants are issued.
 *
 * THOSE CAP SETS ARE HISTORY, and the predicate is not. `bundle` and `git` are
 * retired (spec §1, disposition 5): an installed machine reports
 * `[update.delivery.feed]` and a source machine reports no delivery at all, so
 * the fleet's shapes have changed while the question has not. A source machine
 * is now exactly the case this guard was written for — it can take nothing, and
 * granting it a feed target would send it a quarter-gigabyte download it has
 * nowhere to install.
 *
 * A packaged machine that cannot take the current delivery is simply not selected.
 * Source checkouts are excluded earlier because they are not packaged rollout
 * targets; an unknown install kind remains eligible so uncertainty stays visible.
 *
 * UNKNOWN CAPS MEAN YES. A machine that has never reported a build predates the
 * report or has not handshaken yet; refusing it would silently strand it
 * forever, which is worse than the failure this prevents.
 *
 * `supervised` is deliberately irrelevant here. Desktop payloads now live in
 * Application Support and the shell is only their crash supervisor, so their
 * reported feed capability is authoritative exactly like an installed VPS.
 *
 */
export function machineCanTakeDelivery(
  machine: Pick<WaveMachine, 'deliveryCaps' | 'presenceSource'>,
  deliveries?: readonly string[],
): boolean {
  if (machineRefusesDelivery(machine)) return false
  if (machine.deliveryCaps === undefined || machine.deliveryCaps.length === 0) return true
  // Omitted means the caller is not asking the caps question. An empty list is
  // the opposite: a target that offers nothing, which nobody can take.
  if (deliveries === undefined) return true
  if (deliveries.length === 0) return false
  return deliveries.some((delivery) =>
    machine.deliveryCaps?.includes(`update.delivery.${delivery}`),
  )
}

/**
 * WHETHER THIS DAEMON CAN HONOUR THE TARGET'S TRUST ROOT (POD-2932).
 *
 * `update.delivery.bundle` and delivery-keyed trust were retired together. A
 * daemon that still advertises that retired capability chooses its verifier by
 * delivery kind, so a feed artifact on the development channel is inevitably
 * checked against the baked release key instead of its pinned instance key.
 * Downloading it can only waste bytes and end in a false tampering alarm.
 *
 * This is deliberately a separate predicate from {@link machineCanTakeDelivery}:
 * the affected daemon really can receive a feed; it cannot honour `trust:
 * instance` for one. Unknown capabilities remain eligible, and release-trusted
 * targets remain compatible with every build. A new positive capability would
 * be cleaner for future builds but cannot be advertised retroactively by the
 * already-deployed, trust-capable builds between this retirement and today.
 */
export function machineCanUseTargetTrust(
  machine: Pick<WaveMachine, 'deliveryCaps'>,
  trust?: UpdateTrustRoot,
): boolean {
  if (trust !== 'instance') return true
  return !machine.deliveryCaps?.includes('update.delivery.bundle')
}

/**
 * WHETHER THIS RELEASE CONTAINS ANYTHING THIS MACHINE COULD RUN (POD-2783).
 *
 * The sibling of {@link machineCanTakeDelivery}, asked for the same reason and
 * at the same moment: BEFORE granting, so the fleet does not learn by failing.
 *
 * THE CASE IT EXISTS FOR IS PERMANENT, WHICH IS WHAT MAKES IT DIFFERENT. A
 * release's platform list is fixed when it is minted, from the machines that
 * were registered at that instant plus the publishing host
 * (`fleetHeadlessPlatforms`). A machine that enrols AFTERWARDS is not in that
 * list and never will be — the release is immutable. So this is not a transient
 * state that a retry, a reconnect, or an operator clears: the machine simply
 * has to wait for the next release, and being offered this one in the meantime
 * is an action that cannot succeed. A human found it by connecting a Mac to a
 * Linux-only fleet on their first try.
 *
 * The daemon's planner refuses exactly this and reports `unsupported-platform`,
 * so asking only there is the same defect POD-2004 fixed for delivery kinds one
 * axis over — and the answers cannot drift, because both sides read the target's
 * platform keys through `targetPlatforms` in `@podium/protocol`.
 *
 * UNKNOWN PLATFORM MEANS YES, matching the caps rule above. Omitting
 * `platforms` means the caller is not asking the platform question at all; an
 * EMPTY list is the opposite — a release with no bytes for anybody, which no
 * machine that has named itself can take.
 */
export function machineCanTakeTargetPlatform(
  machine: Pick<WaveMachine, 'platform'>,
  platforms?: readonly string[],
): boolean {
  if (machine.platform === undefined) return true
  if (platforms === undefined) return true
  return platforms.includes(machine.platform)
}

/** A grant has been issued and the machine has not yet reported a verdict. */
export const IN_FLIGHT_STATES: ReadonlySet<ConvergenceState> = new Set([
  'granted',
  'downloading',
  'restarting',
])
/** The machine reported (or was aged into) a verdict only a human can clear. */
export const TERMINAL_STATES: ReadonlySet<ConvergenceState> = new Set(['rejected', 'stuck'])

const IN_FLIGHT = IN_FLIGHT_STATES
const TERMINAL_FAILURE = TERMINAL_STATES

/**
 * WHY A MACHINE IS NOT IN THIS ROUND — the closed set (POD-2754).
 *
 * Every filter {@link decideWave} applies has exactly one of these names, so a
 * machine left out of a round is left out for a reason a reader can classify
 * rather than for no recorded reason at all. `canary-gated` is the one that
 * carries this rollout's whole safety promise: the machine was eligible, and the
 * only thing keeping it back was that nothing had yet proved this bundle.
 */
export type WaveExclusion =
  | 'source-checkout'
  | 'offline'
  | 'already-current'
  | 'newer-than-target'
  | 'in-flight'
  | 'terminal-verdict'
  | 'unsupported-delivery'
  /** The daemon chooses trust by delivery kind and cannot use its instance pin for a feed. */
  | 'legacy-instance-trust'
  /** The release carries no bytes for this machine's platform, and never will. */
  | 'unsupported-platform'
  | 'canary-gated'
  /** Eligible, and deliberately after the rest of the fleet — see {@link decideWave}. */
  | 'coordinator-last'
  | 'wave-full'

/** One machine this round did not grant, and the single reason it did not. */
export interface WaveHold {
  id: string
  name?: string
  reason: WaveExclusion
}

/**
 * WHAT ONE PASS OF THE PLANNER DECIDED, INCLUDING ABOUT THE MACHINES IT PASSED
 * OVER (POD-2754).
 *
 * `planWave` answered with the selection alone, which is enough to ACT on and
 * not enough to be held to afterwards: "one machine was granted" and "one
 * machine was granted while two others were deliberately held for want of a
 * proved canary" are the same list. The second is the fact the rollout gate is
 * about, and it is only a fact if the holds are stated alongside the grants.
 *
 * `gate` says which of the planner's two modes produced this: `canary` while
 * nothing has proved the bundle, `widen` once something has.
 */
export interface WaveDecision {
  gate: 'canary' | 'widen'
  selected: string[]
  held: WaveHold[]
}

/**
 * ONE ROUND OF GRANTS, WRITTEN DOWN WHEN IT HAPPENS (POD-2754).
 *
 * A wave's shape is a sequence of transient states, and the gate that checks it
 * used to try to CATCH one — sampling the fleet every hundred milliseconds and
 * hoping a sample landed inside the window where exactly one machine was in
 * flight. On a fast update that window closes before the first sample, so a
 * correct rollout read as one that never gated at all. A sampling observer
 * cannot prove a transient fact; only a record can.
 *
 * So this is the record: every round that actually handed a machine an update,
 * what it granted, and every machine it held back with the reason. The canary
 * stage is then a fact anyone can read afterwards — the first round of an
 * operation's wave granted one machine and held the others `canary-gated` —
 * rather than a moment somebody had to be looking at.
 */
export interface WaveRound {
  /** Server clock at the instant the grants went out. */
  at: number
  gate: 'canary' | 'widen'
  /** The version this round was granting; a round is only about one target. */
  targetVersion: string
  granted: { id: string; name?: string }[]
  held: WaveHold[]
}

const hold = (machine: WaveMachine, reason: WaveExclusion): WaveHold => ({
  id: machine.id,
  ...(machine.name ? { name: machine.name } : {}),
  reason,
})

/**
 * Why this machine can take no grant at all right now — independent of the
 * canary gate and of how full the round is, which are the two reasons a
 * PERFECTLY ELIGIBLE machine still waits.
 */
function ineligibility(
  machine: WaveMachine,
  ctx: {
    targetVersion: string
    deliveries?: readonly string[]
    platforms?: readonly string[]
    trust?: UpdateTrustRoot
  },
): WaveExclusion | undefined {
  if (!isPackagedRolloutTarget(machine)) return 'source-checkout'
  if (machine.version === ctx.targetVersion) return 'already-current'
  if (!machineNeedsUpdate(machine, ctx.targetVersion)) return 'newer-than-target'
  if (IN_FLIGHT.has(machine.state)) return 'in-flight'
  if (TERMINAL_FAILURE.has(machine.state)) return 'terminal-verdict'
  if (!machine.online) return 'offline'
  // Never hand a machine an update it has already told us it cannot take,
  // applying the same predicate to canary selection and every later wave.
  if (!machineCanTakeDelivery(machine, ctx.deliveries)) return 'unsupported-delivery'
  if (!machineCanUseTargetTrust(machine, ctx.trust)) return 'legacy-instance-trust'
  // …and never one built before this machine existed. Delivery first because it
  // is the coarser fact: a machine that can take no delivery at all is not made
  // any more eligible by the release happening to carry its platform.
  if (!machineCanTakeTargetPlatform(machine, ctx.platforms)) return 'unsupported-platform'
  return undefined
}

export function decideWave(ctx: {
  machines: readonly WaveMachine[]
  targetVersion: string
  concurrency: number
  canaryHealthy: boolean
  /** How the target can be delivered; omitted means "do not filter on it". */
  deliveries?: readonly string[]
  /** Which platforms the target carries bytes for; omitted means "do not filter". */
  platforms?: readonly string[]
  /** Which key the target requires; absent means the baked release key. */
  trust?: UpdateTrustRoot
  /**
   * THE COORDINATOR IS NOT OURS TO REPLACE (PDM-26, `updateScope: 'fleet-only'`).
   *
   * Distinct from the `coordinator-last` hold below, and the difference is the
   * point: holding says "this machine goes at the end", excluding says "this
   * machine is not part of this rollout at all". Under `fleet-only` the
   * deployment replaces the server binary out-of-band — a container image, a CI
   * deploy — so a HELD coordinator would sit in the plan forever waiting for a
   * step nothing will ever take, and a fleet whose only machine is the
   * coordinator would report a finished rollout that did nothing.
   */
  coordinatorExcluded?: boolean
}): WaveDecision {
  const gate = ctx.canaryHealthy ? 'widen' : 'canary'
  const inFlight = ctx.machines.filter((machine) => IN_FLIGHT.has(machine.state)).length
  const held: WaveHold[] = []
  let eligible: WaveMachine[] = []
  for (const machine of ctx.machines) {
    const reason = ineligibility(machine, ctx)
    if (reason) held.push(hold(machine, reason))
    else eligible.push(machine)
  }

  /**
   * THE COORDINATOR GOES LAST (POD-3170).
   *
   * Every other machine in a round takes its bytes over a socket this server
   * holds, from an artifact route this server serves, and is tracked by a
   * pending-grant map that lives in this process's memory. So granting the
   * coordinator ALONGSIDE them is not one more machine converging in parallel:
   * it is this server agreeing to disappear in the middle of their deliveries.
   *
   * MEASURED, TWICE, ON THE LIVE FLEET in one morning. A widen round selected
   * `flatblock` and `ludovico` together at 09:54:17.058Z; `ludovico` runs the
   * coordinator, so its parent completed the swap at 09:54:19.764Z and handed
   * over at 09:54:19.897Z — 2.8 s after the remote grant went out, against a
   * download that takes 4.3 s. `flatblock` reattached to the successor at
   * 09:54:30.068Z still on the old version, with no grant recorded on either
   * side, and nothing granted it again until the machines step's silence
   * deadline fired at 10:00:51.241Z. 394 s of an update whose work took 13.5 s.
   * The dev.30→31 round an hour earlier did the identical thing for 399 s.
   *
   * HOLDING DRAINS, so this cannot deadlock. Only a machine that could be
   * granted RIGHT NOW holds the coordinator back — every permanent way of not
   * converging (offline, a verdict a human must clear, a release with no bytes
   * for that platform, a source checkout) is already an ineligibility above,
   * and an ineligible machine is not a delivery anyone is waiting on. A fleet
   * whose only machine is the coordinator is never held at all.
   *
   * It also puts the canary somewhere better: a bundle proved on a remote
   * machine is proved without risking the server that has to watch the proof.
   */
  const withoutCoordinator = eligible.filter((machine) => machine.coordinator !== true)
  if (ctx.coordinatorExcluded === true) {
    // Not held, not reported: this deployment's server is simply not a machine
    // this planner can act on. It is deliberately absent from `held` too — a
    // hold is something a human can wait out, and this one never resolves.
    eligible = withoutCoordinator
  } else if (withoutCoordinator.length !== eligible.length) {
    const othersConverging =
      withoutCoordinator.length > 0 ||
      ctx.machines.some((machine) => machine.coordinator !== true && IN_FLIGHT.has(machine.state))
    if (othersConverging) {
      for (const machine of eligible) {
        if (machine.coordinator === true) held.push(hold(machine, 'coordinator-last'))
      }
      eligible = withoutCoordinator
    }
  }

  if (eligible.length === 0) return { gate, selected: [], held }

  if (!ctx.canaryHealthy) {
    // A canary is already in flight: everything eligible waits on its verdict,
    // which is the same reason as below and deliberately named the same.
    const idle = eligible.filter((machine) => !machine.busy)
    const pool = idle.length > 0 ? idle : eligible
    const canary = inFlight > 0 ? undefined : [...pool].sort((a, b) => a.id.localeCompare(b.id))[0]
    for (const machine of eligible) {
      if (machine.id !== canary?.id) held.push(hold(machine, 'canary-gated'))
    }
    return { gate, selected: canary ? [canary.id] : [], held }
  }

  const room = Math.max(0, ctx.concurrency - inFlight)
  const ordered = [...eligible].sort((a, b) => a.id.localeCompare(b.id))
  for (const machine of ordered.slice(room)) held.push(hold(machine, 'wave-full'))
  return { gate, selected: ordered.slice(0, room).map((machine) => machine.id), held }
}

/** The selection alone, for every caller that acts on it rather than records it. */
export function planWave(ctx: {
  machines: readonly WaveMachine[]
  targetVersion: string
  concurrency: number
  canaryHealthy: boolean
  deliveries?: readonly string[]
  platforms?: readonly string[]
  trust?: UpdateTrustRoot
  coordinatorExcluded?: boolean
}): string[] {
  return decideWave(ctx).selected
}

/** Publish-time fence: coordinator-last requires the running server to serve the target daemons. */
export function targetDaemonWireRefusal(target: {
  daemonWire?: WireVersionRange
}): string | undefined {
  if (!target.daemonWire) return undefined // Legacy manifests predate range declarations.
  if (versionSupport(target.daemonWire, DAEMON_WIRE_VERSION, MIN_DAEMON_WIRE_VERSION) === 'ok')
    return undefined
  return `Target daemon wire range ${target.daemonWire.min}–${target.daemonWire.max} does not overlap running server range ${MIN_DAEMON_WIRE_VERSION}–${DAEMON_WIRE_VERSION}.`
}
