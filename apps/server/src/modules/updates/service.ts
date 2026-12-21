import { createLogger } from '@podium/logger'
import type { MachineId, UpdateChannel } from '@podium/model'
import { asMachineId, resolveMachineChannel } from '@podium/model'
import type {
  ConvergenceState,
  UpdateGrantMessage,
  UpdateKeyRotation,
  UpdateStatusMessage,
  UpdateTarget,
} from '@podium/protocol'
import { isHeadlessPlatform, isProvablyNewer, targetPlatforms } from '@podium/protocol'
import { updateFingerprint } from '@podium/runtime/machine-update'
import { TRPCError } from '@trpc/server'
import {
  CHANNEL_ORDER,
  type ChannelCheckRecord,
  type ChannelTargets,
  TARGET_WITHDRAWN_TOKEN,
  type TargetChange,
} from './channel-targets'
import {
  describeGrantCause,
  type GrantCause,
  type GrantRecord,
  type RecordGrant,
} from './grant-cause'
import type { MachineFailureReason, UpdateRecoveryPersistence } from './recovery-store'
import {
  decideWave,
  IN_FLIGHT_STATES,
  isPackagedRolloutTarget,
  machineCanTakeTargetPlatform,
  machineCanUseTargetTrust,
  machineNeedsUpdate,
  offeredDeliveries,
  planWave,
  TERMINAL_STATES,
  type WaveMachine,
  type WaveRound,
} from './wave'

const log = createLogger('server:updates')

/**
 * The default cause, and deliberately the WEAKEST one: a wave continued from
 * inside a `fleet()` read because some machine's directory version proved the
 * canary while an operator authorization still stood. It is a default only
 * because {@link UpdatesService.fleet} is the caller that genuinely has nothing
 * more specific to say — every path a human or a background process reaches
 * states its own.
 */
const WAVE_CONTINUATION_CAUSE: GrantCause = {
  initiator: { kind: 'wave-continuation' },
  eligibility: 'an authorized wave widened after a machine proved this target',
}

export type ServerPlacement = { kind: 'fleet'; machineId: string } | { kind: 'external' }

/** An operation must not wait on a selected server whose guarded grant cannot start. */
export class CoordinatorGrantUnavailableError extends Error {
  constructor(
    readonly machineId: string,
    readonly reason: 'coordinator-handler-missing' | 'coordinator-handler-inactive',
    machineName = machineId,
  ) {
    super(
      `The update could not start on "${machineName}": this server's update handler is ` +
        `${reason === 'coordinator-handler-missing' ? 'missing' : 'inactive'}.`,
    )
    this.name = 'CoordinatorGrantUnavailableError'
  }
}

export interface UpdatesDeps {
  /** Only a deployment publishing its exact daemon build may grant on connection. */
  hostedDaemon?: {
    sourceDigest: string
    claimGrant(
      machineId: MachineId,
      candidate: UpdateGrantMessage,
    ): Promise<{ grant: UpdateGrantMessage; created: boolean }>
  }
  /** Synchronous checkpoint: execution authority must survive before dispatch. */
  recovery?: UpdateRecoveryPersistence
  /** A sealed transfer/recovery candidate may project, but never checkpoint or dispatch. */
  recoveryOnly?: boolean
  approvedTarget?(channel: UpdateChannel): Promise<UpdateTarget | undefined>
  /**
   * The targets this PROCESS publishes, one per channel (POD-8192). Shared by every workspace the
   * process holds; this service follows it from construction to {@link UpdatesService.dispose}.
   */
  targets: ChannelTargets
  machines(): Promise<readonly WaveMachine[]>
  channelFor?(machineId: MachineId): Promise<UpdateChannel | undefined>
  send(machineId: MachineId, message: UpdateGrantMessage): void
  now(): number
  nextGrantId(): string
  /** Current publisher key; never replaces a daemon pin on its word alone. */
  updatePubkey?(): string
  /**
   * The old-key-signed path to {@link updatePubkey} this workspace's machines are served at their
   * hello (`servedUpdateKeyRotations`), carried with each grant: the process that judges a grant
   * may not yet have followed it at a hello of its own (POD-9045).
   */
  updateKeyRotations?(): Promise<readonly UpdateKeyRotation[] | undefined>
  concurrency: number
  /**
   * The instance's fleet default channel, read PER CALL so a Settings write is
   * followed without a restart (the same discipline `MachinesService` uses for
   * it). Absent only in tests that state no fleet default; see
   * `resolveMachineChannel`.
   */
  fleetChannel?(): UpdateChannel | Promise<UpdateChannel>
  /**
   * IS THIS SERVER'S OWN BINARY OURS TO REPLACE? (PDM-26, `updateScope`)
   *
   * `false` under `fleet-only`: the deployment replaces the server out-of-band,
   * and the coordinator row is dropped from wave planning rather than held
   * `coordinator-last` — a hold nothing would ever take. Read per call, like
   * `fleetChannel`, so it follows a Settings write without a restart. Absent
   * means `all`, which is every self-hosted install.
   */
  coordinatorExcluded?(): boolean
  /**
   * Is a durable exclusive operation of this workspace (spec §3.0's `lifecycle` group) running,
   * and which version is it delivering on a channel? Read per call: the answer changes on every
   * transition. The process targets ask every workspace before a producer's publication lands
   * (see `TargetFollower.exclusiveOperation`). Absent means none ever runs here.
   */
  exclusiveOperationActive?(): Promise<boolean>
  exclusiveOperationVersion?(channel: UpdateChannel): Promise<string | undefined>
  /**
   * This workspace is the installation's (a self-hosted server): at construction its checkpoint
   * seeds the process's targets ({@link ChannelTargets.restore}). A workspace of a process that
   * holds many never does.
   */
  restoresTargets?: boolean
  /**
   * A packaged rollback may be reported before target resolution finishes.
   *
   * `Promise<void>`, NOT `void | Promise<void>` (rule 52b). The union was a
   * deliberate stop-short, not a design: the provider has returned a promise
   * since before this epic, and tightening the port meant editing `relay.ts`,
   * which the pass that widened it was fenced out of. The distinction matters
   * because a `void` slot ACCEPTS a promise-returning function — which is why
   * all three of this port's call sites were floating at the merge-base and
   * nothing in the type said so. A strict `Promise<void>` refuses the
   * synchronous spelling, so the compiler enumerates the callers. They defer through
   * {@link UpdatesService.notifyTargetChangedDeferred}, which handles rejection.
   */
  onTargetChanged?(channel: UpdateChannel): Promise<void>
  /**
   * THE DURABLE HALF OF "WHO AUTHORIZED THIS" (POD-2907).
   *
   * Every grant this service issues is handed here before it is sent. The
   * composition root appends it to the server's own event log, so the answer
   * outlives both the process the grant replaces and whatever log level the
   * operator happened to be running that day. Absent in tests that assert on
   * the record directly, and in embeddings with no store.
   */
  recordGrant?: RecordGrant
}

interface MachineConvergenceState {
  /** This terminal record has already released its wave slot in projection. */
  projectedCurrent?: boolean
  /** A supervisor grant keeps its health fence across legacy presence fallback. */
  requiresExecutionConfirmation?: boolean
  channel: UpdateChannel
  state: ConvergenceState
  version: string
  /** Present only when this state was correlated with an issued grant. */
  grantId?: string
  detail?: string
  reason?: MachineFailureReason
  lastReportAt?: number
  lastReportedState?: ConvergenceState
  targetVersion?: string
  /** Last reported progress within the phase, when the daemon reports one. */
  percent?: number
  phaseDetail?: string
}

interface PendingGrant {
  /** Freeze the exact descriptor, including same-version artifact replacements. */
  targetFingerprint: string
  channel: UpdateChannel
  grantId: string
  issuedAt: number
  /**
   * The exact frame last offered to the daemon, retained for re-delivery when a
   * link drops before any status report acknowledges this grant. Re-offering the
   * same grant id is idempotent on the daemon and cannot start a second update.
   */
  grant?: UpdateGrantMessage
  /** True once any machine status has been correlated with this grant. */
  acknowledged?: boolean
  /** Exact coordinator receipt survives reconstruction, including repair and trust metadata. */
  coordinatorGrant?: UpdateGrantMessage
}

/**
 * WHERE THE GRANT DEADLINE WENT (POD-2101, spec §3.3).
 *
 * This service used to hold a ten-minute deadline that aged a silent grant into
 * `stuck` — but only from inside `fleet()`, so it aged when somebody READ the
 * fleet and not when time passed. An update nobody was watching was an update
 * nothing was timing, which is the defect P4 names: deadlines fire on timers.
 *
 * The authority is now the operation's `machines` step, whose budget the engine
 * arms a real timer for (`UPDATE_STEP_DEADLINES`). What this service still owns
 * is ENDING a grant when told to: {@link abandonWait} for a specific verdict,
 * {@link reissueGrants} for the one automatic retry, and
 * {@link releaseInFlightGrants} when the operation that owned them terminates.
 */
export const GRANT_TIMED_OUT_DETAIL = 'The machine stopped reporting progress while updating.'

/** The one decision an explicit per-machine Apply can produce. */
export type MachineApplyOutcome =
  | { result: 'granted'; version: string }
  /** The machine is on the target or on a provably newer release. */
  | { result: 'already-current'; version: string }
  | { result: 'source-checkout' }
  | { result: 'offline' }
  | { result: 'unknown-machine' }
  | { result: 'no-target'; reason: string }
  | { result: 'in-flight'; state: ConvergenceState }
  | { result: 'legacy-instance-trust'; version: string }
  /**
   * THE TWO ANSWERS THAT ARE NOT ABOUT TODAY (POD-2783).
   *
   * A release's platform list is fixed when it is minted, from the fleet as it
   * stood then, so a machine that enrolled afterwards can never take that
   * release however many times a human presses Apply. `platform-not-published`
   * is the harder version: Podium builds nothing for that platform at all.
   * Both carry the platform, because a row that says "no" without saying what
   * it is is the sentence this issue exists to delete.
   */
  | { result: 'platform-not-in-release'; platform: string }
  | { result: 'platform-not-published'; platform: string }

export function legacyInstanceTrustMessage(machineName: string): string {
  return (
    `${machineName} predates channel-keyed update trust. It can receive this development feed, ` +
    'but its updater will verify it with the baked release key instead of the pinned instance ' +
    'key. Changing or rotating that key cannot make this build use its pin; use the supported ' +
    'host-local stranded-machine repair.'
  )
}

interface ChannelRolloutState {
  authorized: boolean
  canaryHealthy: boolean
  halted: boolean
}

const freshRollout = (): ChannelRolloutState => ({
  authorized: false,
  canaryHealthy: false,
  halted: false,
})

function stripUrlCredentials(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.username = ''
    parsed.password = ''
    parsed.search = ''
    parsed.hash = ''
    return parsed.href
  } catch {
    return url
  }
}

function stripArtifactCredentials<T extends { platforms: Record<string, { url: string }> }>(
  artifact: T,
): T {
  return {
    ...artifact,
    platforms: Object.fromEntries(
      Object.entries(artifact.platforms).map(([platform, asset]) => [
        platform,
        { ...asset, url: stripUrlCredentials(asset.url) },
      ]),
    ),
  }
}

/**
 * `/version` is unauthenticated. The standing channel target keeps the token
 * so a grant can fetch; the advertisement must not.
 */
function withoutArtifactCredentials(target: UpdateTarget): UpdateTarget {
  const artifacts = { ...target.artifacts }
  if (artifacts.headless) artifacts.headless = stripArtifactCredentials(artifacts.headless)
  if (artifacts.headlessAlternatives) {
    artifacts.headlessAlternatives = artifacts.headlessAlternatives.map(stripArtifactCredentials)
  }
  if (artifacts.desktop) artifacts.desktop = stripArtifactCredentials(artifacts.desktop)
  return { ...target, artifacts }
}

/**
 * Server-owned convergence orchestration. Each channel names a separate
 * authority: `dev` is signed by this coordinating source server, while `edge`
 * and `stable` retain release-feed trust. Machines are planned only against the
 * target selected by their persisted channel.
 *
 * ONE WORKSPACE'S FLEET (POD-8192). The target of each channel is the process's
 * ({@link ChannelTargets}), shared by every workspace it holds; this service keeps what that
 * workspace's machines did with it (rows, grants, rollouts, the checkpoint) and follows the
 * process's targets until it is disposed.
 */
export class UpdatesService {
  private readonly rollouts = new Map<UpdateChannel, ChannelRolloutState>()
  private readonly machineStates = new Map<string, MachineConvergenceState>()
  private readonly pendingGrants = new Map<string, PendingGrant>()
  // Outcome correlation only: retired grants own neither a wait nor a wave slot.
  // Keep at most the last supervised grant per machine, until superseded.
  private readonly retiredGrants = new Map<string, PendingGrant>()
  // Keep only target-named terminal boot reports until the feed resolves.
  // Uncorrelated progress remains discarded so rollback fencing is unchanged.
  private readonly terminalStatusesBeforeTarget = new Map<
    UpdateChannel,
    Map<string, UpdateStatusMessage>
  >()
  // Keep target-named terminal boot reports while a reconnecting machine is
  // absent from the live directory; replay them once it is visible again.
  private readonly terminalStatusesBeforeMachine = new Map<string, UpdateStatusMessage>()
  /** Reserved before planning, including when this host is not connected yet.
   * A missing/inactive operation handler holds the host; it never falls back to /grant. */
  private readonly coordinatorUpdates = new Map<
    string,
    { active(): boolean | Promise<boolean>; dispatch(grant: UpdateGrantMessage): void } | undefined
  >()

  reserveCoordinatorUpdate(machineId: string): void {
    if (!this.coordinatorUpdates.has(machineId)) this.coordinatorUpdates.set(machineId, undefined)
  }

  async handleCoordinatorUpdate(
    machineId: string,
    handler: { active(): boolean | Promise<boolean>; dispatch(grant: UpdateGrantMessage): void },
  ): Promise<void> {
    this.coordinatorUpdates.set(machineId, handler)
    const pending = this.pendingGrants.get(machineId)
    const grant = pending?.coordinatorGrant
    if (grant && (await handler.active()) && (await this.coordinatorGrantActive(machineId, grant)))
      handler.dispatch(grant)
  }

  /**
   * ASYNC because {@link approvedTarget} is. Unawaited, `approved` is a promise:
   * `!== undefined` is then always true, and `updateFingerprint` takes `unknown`,
   * so it happily fingerprints the promise -- `Object.entries` of one is empty,
   * giving the fingerprint of `{}`, which never matches a real target. The guard
   * compiled clean and refused every coordinator update.
   */
  async coordinatorUpdateApproved(channel: UpdateChannel, target: UpdateTarget): Promise<boolean> {
    this.assertPersistence()
    const approved = await this.approvedTarget(channel)
    return (
      !this.deps.recoveryOnly &&
      approved !== undefined &&
      updateFingerprint(approved) === updateFingerprint(target)
    )
  }

  /** The server step may run before its host presence arrives. It uses the
   * same durable issuer as the wave, after that step has drained the fleet. */
  async grantCoordinatorUpdate(
    machineId: string,
    channel: UpdateChannel,
    target: UpdateTarget,
    cause: GrantCause,
  ): Promise<boolean> {
    const machine = (await this.deps.machines()).find(
      (candidate) => candidate.id === machineId,
    ) ?? {
      id: machineId,
      version: '',
      state: 'current' as const,
      online: false,
      busy: false,
      coordinator: true,
      presenceSource: 'supervisor' as const,
    }
    return (await this.issueGrants(channel, target, [machine], [machineId], cause)).length > 0
  }

  async coordinatorGrantActive(machineId: string, grant: UpdateGrantMessage): Promise<boolean> {
    const pending = this.pendingGrants.get(machineId)
    if (
      pending === undefined ||
      !(await this.coordinatorUpdateApproved(pending.channel, grant.target)) ||
      pending.grantId !== grant.grantId ||
      pending.targetFingerprint !== updateFingerprint(grant.target)
    )
      return false
    const target = this.target(pending.channel)
    return target !== undefined && updateFingerprint(target) === pending.targetFingerprint
  }

  /**
   * EVERY ROUND OF GRANTS THIS PROCESS HAS ISSUED, PER CHANNEL (POD-2754).
   *
   * Append-only and in-memory, which is the whole reason it is not the durable
   * copy: a wave outlives this process — the coordinator replaces itself
   * halfway through one. {@link waveRounds} is what the update operation copies
   * into its own persisted record, and that record is what anybody reads
   * afterwards. This is only the buffer between the instant a round happens and
   * the next time the operation writes itself down.
   */
  private readonly waveHistory = new Map<UpdateChannel, WaveRound[]>()

  private lastGrantAuthority = 0
  private persistenceFailure: unknown

  /** The process's published targets (POD-8192): read here, changed there. */
  readonly targets: ChannelTargets
  private readonly unfollow: () => void
  /** The targets the checkpoint was planned against, until {@link followProcessTargets}. */
  private checkpointTargets = new Map<UpdateChannel, UpdateTarget>()

  constructor(private readonly deps: UpdatesDeps) {
    this.targets = deps.targets
    this.unfollow = deps.targets.follow({
      targetChanged: async (channel, change) => await this.targetChanged(channel, change),
      operationActive: async (channel) => await this.operationActive(channel),
      exclusiveOperation: async (channel) => {
        const [active, version] = await Promise.all([
          deps.exclusiveOperationActive?.() ?? Promise.resolve(false),
          deps.exclusiveOperationVersion?.(channel) ?? Promise.resolve(undefined),
        ])
        return { active, ...(version !== undefined ? { version } : {}) }
      },
    })
    const saved = deps.recovery?.read()
    if (!saved) return
    if (deps.restoresTargets) deps.targets.restore(saved)
    this.checkpointTargets = new Map(saved.targets)
    this.lastGrantAuthority = saved.lastGrantAuthority
    for (const [id, state] of saved.machines) {
      this.ensureFailureReason(state)
      this.machineStates.set(id, state)
    }
    for (const [id, grant] of saved.grants) this.pendingGrants.set(id, grant)
    for (const [id, grant] of saved.retiredGrants ?? []) this.retiredGrants.set(id, grant)
    // Execution proof is durable; permission to continue a wave is re-earned
    // by the operation engine. Construction never dispatches or writes.
    for (const [channel, rollout] of saved.rollouts) {
      this.rollouts.set(channel, { ...rollout, authorized: false })
    }
  }

  private assertPersistence(): void {
    if (this.persistenceFailure) throw this.persistenceFailure
  }

  private machineReason(
    message: UpdateStatusMessage,
    previous?: MachineFailureReason,
  ): MachineFailureReason {
    if (!message.detail && previous) return previous
    return {
      ...(message.reasonCode ? { code: message.reasonCode } : {}),
      message:
        message.detail ||
        `The machine reported ${message.state} without a reason; last phase: ${message.phaseDetail ?? 'unknown'}.`,
      source: message.detail ? 'machine' : 'coordinator',
      at: message.reportedAt ?? this.deps.now(),
    }
  }

  /** Upgrade old checkpoints and coordinator writers without changing their state contract. */
  private ensureFailureReason(state: MachineConvergenceState): void {
    if (state.reason || (state.state !== 'rejected' && state.state !== 'stuck')) return
    state.reason = {
      ...(state.detail?.startsWith(TARGET_WITHDRAWN_TOKEN) ? { code: TARGET_WITHDRAWN_TOKEN } : {}),
      message: state.detail ?? 'The update failed; no reason was recorded.',
      source: 'coordinator',
      at: this.deps.now(),
    }
  }

  private async persistRecovery(): Promise<void> {
    this.assertPersistence()
    if (!this.deps.recovery || this.deps.recoveryOnly) return
    try {
      await this.deps.recovery.write(() => {
        this.assertPersistence()
        for (const state of this.machineStates.values()) this.ensureFailureReason(state)
        return {
          format: 1,
          lastGrantAuthority: this.lastGrantAuthority,
          // The targets this workspace's machines are planned against; the api readers of the
          // machine records read their versions from this row.
          ...this.targets.snapshot(),
          machines: [...this.machineStates.entries()],
          grants: [...this.pendingGrants.entries()],
          retiredGrants: [...this.retiredGrants.entries()],
          rollouts: [...this.rollouts.entries()].map(([channel, rollout]) => [
            channel,
            { canaryHealthy: rollout.canaryHealthy, halted: rollout.halted },
          ]),
        }
      })
    } catch (error) {
      this.persistenceFailure = error instanceof Error ? error : new Error(String(error))
      throw this.persistenceFailure
    }
  }

  async approvedTarget(channel: UpdateChannel): Promise<UpdateTarget | undefined> {
    return await this.deps.approvedTarget?.(channel)
  }

  /**
   * The rounds this process has issued on this channel, oldest first. Callers
   * scope by target version and by their own start time; see {@link WaveRound}.
   */
  waveRounds(channel: UpdateChannel): readonly WaveRound[] {
    return this.waveHistory.get(channel) ?? []
  }

  async targetVersion(machineId?: MachineId): Promise<string | undefined> {
    return machineId === undefined
      ? this.target('dev')?.version
      : (await this.targetFor(machineId))?.version
  }

  /** The descriptor this process publishes for one channel, which this workspace plans against. */
  target(channel: UpdateChannel = 'dev'): UpdateTarget | undefined {
    return this.targets.target(channel)
  }

  /** Resolve a machine through its durable channel choice. */
  async targetFor(machineId: MachineId): Promise<UpdateTarget | undefined> {
    const channel = await this.channelForMachine(machineId)
    return channel ? this.target(channel) : undefined
  }

  /** Explain why a machine's selected authority cannot currently advertise a target. */
  async targetUnavailableReasonFor(machineId: MachineId): Promise<string | undefined> {
    const channel = await this.channelForMachine(machineId)
    if (!channel) return 'Machine is no longer registered.'
    return this.targets.targetUnavailableReasonForChannel(channel)
  }

  /**
   * ONE CHANNEL'S TARGET CHANGED IN THIS PROCESS (POD-8192): apply it to this workspace's machines.
   *
   * The process holds the target ({@link ChannelTargets}); what follows from a change is this
   * workspace's own: its rollout, its machines' rows and grants, its checkpoint, its clients.
   */
  private async targetChanged(channel: UpdateChannel, change: TargetChange): Promise<void> {
    switch (change.kind) {
      case 'confirmed':
        break
      case 'published': {
        this.startOver(channel)
        const version = this.target(channel)?.version
        if (version !== undefined) await this.replayTerminalStatuses(channel, version)
        await this.persistRecovery()
        break
      }
      case 'restated': {
        if (change.descriptorChanged) this.restate(channel)
        await this.persistRecovery()
        const version = this.target(channel)?.version
        if (version !== undefined) await this.replayTerminalStatuses(channel, version)
        break
      }
      case 'reapproved':
        this.rollouts.set(channel, freshRollout())
        await this.persistRecovery()
        break
      case 'withdrawn':
        this.withdraw(channel, change.reason)
        await this.persistRecovery()
        break
    }
    this.notifyTargetChangedDeferred(channel)
  }

  /** A different version on this channel: its wave starts over. */
  private startOver(channel: UpdateChannel): void {
    this.rollouts.set(channel, freshRollout())
    this.clearRetiredGrants(channel)
    for (const [machineId, state] of this.machineStates) {
      if (state.channel === channel) this.machineStates.delete(machineId)
    }
    for (const [machineId, pending] of this.pendingGrants) {
      if (pending.channel === channel) this.pendingGrants.delete(machineId)
    }
  }

  /** The same update with a new descriptor: the canary is unproven again. */
  private restate(channel: UpdateChannel): void {
    this.rollout(channel).canaryHealthy = false
    this.clearRetiredGrants(channel)
  }

  /**
   * THE WORKSPACE LOADS INTO A PROCESS WHOSE TARGETS MAY HAVE MOVED ON (POD-8192).
   *
   * Its checkpoint names the targets its rows and grants were planned against, written when it
   * was last loaded. Where the process now publishes something else for a channel, the same
   * reset a change would have made is made here, so the workspace never hands out the version
   * its checkpoint remembers: a different version starts the channel over, a new descriptor of
   * the same version restates it, a withdrawal ends its in-flight rows. One checkpoint write for
   * all channels; none when nothing differs. Called once by the registry's load; the
   * installation's workspace, which seeded the process from this checkpoint, finds nothing.
   */
  async followProcessTargets(): Promise<void> {
    const planned = this.checkpointTargets
    this.checkpointTargets = new Map()
    let changed = false
    for (const [channel, before] of planned) {
      const now = this.target(channel)
      if (now === undefined) {
        // A channel the process has not resolved yet offers nothing; its first resolve is a
        // change this workspace follows. A withdrawal is a verdict, applied now.
        if (this.targets.withdrawnTarget(channel) === undefined) continue
        this.withdraw(channel, this.targets.targetUnavailableReasonForChannel(channel) ?? '')
      } else if (updateFingerprint(now) === updateFingerprint(before)) {
        continue
      } else if (now.version === before.version) {
        this.restate(channel)
      } else {
        this.startOver(channel)
      }
      changed = true
    }
    if (changed) await this.persistRecovery()
  }

  /**
   * The channel can no longer advertise anything: its rollout and pending grants go, and its
   * in-flight rows end observably.
   */
  private withdraw(channel: UpdateChannel, reason: string): void {
    this.clearRetiredGrants(channel)
    this.rollouts.delete(channel)
    for (const [machineId, pending] of this.pendingGrants) {
      if (pending.channel === channel) this.pendingGrants.delete(machineId)
    }
    // Dropping the pending record alone would strand any machine mid-grant:
    // `onStatus` ignores reports once the target is gone, nothing ages a grant
    // that no longer exists, and the row would sit in granted/downloading
    // forever. End those rows observably instead, carrying the same reason the
    // read model shows, so the fleet says "this stopped, and here is why".
    for (const [machineId, state] of this.machineStates) {
      if (state.channel !== channel) continue
      if (state.state === 'current' || state.state === 'rejected' || state.state === 'stuck') {
        continue
      }
      this.machineStates.set(machineId, {
        ...state,
        state: 'stuck',
        detail: `${TARGET_WITHDRAWN_TOKEN}: ${reason}`,
        reason:
          state.reason?.source === 'machine'
            ? state.reason
            : {
                code: TARGET_WITHDRAWN_TOKEN,
                message: reason.replace(/^(?:update-withdrawn:\s*)+/, ''),
                source: 'coordinator',
                at: this.deps.now(),
              },
      })
    }
  }

  /** The workspace is unloaded (its registry disposed): it stops following the process. */
  dispose(): void {
    this.unfollow()
  }

  /** Observation must never continue an authorized wave through fleet(). */
  async observedFleet(): Promise<WaveMachine[]> {
    return (await this.project()).machines
  }

  /**
   * DELIBERATELY DEFERRED, AND THE REJECTION IS HANDLED (rule 51b).
   *
   * The fleet bridge restates deferred promises through operation serial queues.
   * A failed operation withdraws its target while holding its own queue, so
   * awaiting the bridge there waits for itself. Later feed refreshes then block
   * on that same queue, leaving an already-published build pending forever.
   *
   * Producers persist the target before scheduling this observation. Every
   * producer defers it, including async producers; failures remain visible in
   * the log. The bridge's writes still run through the engine's serial queues.
   */
  private notifyTargetChangedDeferred(channel: UpdateChannel): void {
    void this.deps.onTargetChanged?.(channel)?.catch((error) => {
      log.warn('target change notification failed', { channel, err: error })
    })
  }

  /**
   * Replay only terminal reports that name the target just resolved. Reports
   * for another release are stale and must not influence a later operation.
   */
  private async replayTerminalStatuses(
    channel: UpdateChannel,
    targetVersion: string,
  ): Promise<void> {
    await this.replayTerminalStatusesForKnownMachines()
    const deferred = this.terminalStatusesBeforeTarget.get(channel)
    if (!deferred) return
    this.terminalStatusesBeforeTarget.delete(channel)
    for (const [machineId, message] of deferred) {
      if (message.targetVersion === targetVersion) {
        await this.onStatus(asMachineId(machineId), message)
      }
    }
  }

  /**
   * Replay terminal reports held while a reconnecting machine was absent.
   * Once the directory has it again, exact target fencing still decides whether
   * the report may affect the operation.
   */
  private async replayTerminalStatusesForKnownMachines(): Promise<void> {
    if (this.terminalStatusesBeforeMachine.size === 0) return
    const machines = await this.deps.machines()
    for (const [machineId, message] of this.terminalStatusesBeforeMachine) {
      const machine = machines.find((candidate) => candidate.id === machineId)
      if (!machine) continue
      const target = this.target(await this.channelOf(machine))
      if (!target) continue
      this.terminalStatusesBeforeMachine.delete(machineId)
      if (message.targetVersion === target.version) {
        await this.onStatus(asMachineId(machineId), message)
      }
    }
  }

  /**
   * Refresh every channel this workspace actually uses, at human request, through the
   * process's rate-limited check ({@link ChannelTargets.check}).
   */
  async checkNow(): Promise<ChannelCheckRecord[]> {
    return await this.targets.check(await this.channelsInUse())
  }

  /**
   * The channels this instance is answerable for: the fleet default, plus every
   * channel some machine is actually pinned to. Refreshing anything else would
   * be work nobody asked for, and omitting a pinned channel would leave the one
   * machine that cares about it on a boot-time target.
   */
  async channelsInUse(): Promise<UpdateChannel[]> {
    const inUse = new Set<UpdateChannel>([await this.fleetDefaultChannel()])
    for (const machine of await this.deps.machines()) inUse.add(await this.channelOf(machine))
    return CHANNEL_ORDER.filter((channel) => inUse.has(channel))
  }

  /**
   * Is a convergence wave in flight on this channel?
   *
   * The scheduled refresh asks every workspace of the process before it re-resolves
   * ({@link ChannelTargets.operationActive}): replacing a target under a machine that is
   * mid-download would strand its grant against a descriptor the coordinator no longer
   * publishes (a new version clears the pending records for the channel).
   */
  async operationActive(channel: UpdateChannel): Promise<boolean> {
    for (const [machineId, pending] of this.pendingGrants) {
      if (pending.channel !== channel) continue
      const state = this.machineStates.get(machineId)
      // Completed supervisor records retain correlation for terminal replay,
      // not execution ownership. Only consumed, exact confirmation releases
      // the refresh fence; unconfirmed or replaced descriptors still hold it.
      const completed =
        state?.channel === channel &&
        state.state === 'current' &&
        state.projectedCurrent === true &&
        state.grantId === pending.grantId &&
        state.version === this.target(channel)?.version &&
        (await this.grantMatchesTarget(pending, channel, this.target(channel)))
      if (!completed) return true
    }
    for (const state of this.machineStates.values()) {
      if (state.channel === channel && IN_FLIGHT_STATES.has(state.state)) return true
    }
    return false
  }

  async onStatus(machineId: MachineId, message: UpdateStatusMessage): Promise<void> {
    this.assertPersistence()
    /** What the machine said, for every line below that has to quote it. */
    const reported = {
      state: message.state,
      version: message.version,
      ...(message.grantId ? { grantId: message.grantId } : {}),
      ...(message.targetVersion ? { targetVersion: message.targetVersion } : {}),
      ...(message.phaseDetail ? { phaseDetail: message.phaseDetail } : {}),
      ...(message.percent !== undefined ? { percent: message.percent } : {}),
      ...(message.detail ? { detail: message.detail } : {}),
    }
    const machine = (await this.deps.machines()).find((candidate) => candidate.id === machineId)
    if (!machine) {
      if (
        (message.state === 'rejected' ||
          message.state === 'stuck' ||
          (message.state === 'current' && message.phaseDetail === 'current' && message.grantId)) &&
        message.targetVersion !== undefined
      ) {
        this.terminalStatusesBeforeMachine.set(machineId, message)
        return
      }
      log.warn('update status dropped', { machineId, because: 'unknown-machine', ...reported })
      return
    }
    const channel = await this.channelOf(machine)
    const target = this.target(channel)
    const existing = this.machineStates.get(machineId)
    // An idle supervisor can refuse its daemon without an update grant or target.
    // A withdrawn target can also receive its exact grant's late failure report.
    const idleRefusal =
      message.state === 'current' &&
      message.reasonCode === 'daemon-refused' &&
      !message.grantId &&
      !this.pendingGrants.has(machineId)
    const withdrawnReport =
      !target &&
      (message.state === 'rejected' || message.state === 'stuck') &&
      existing?.channel === channel &&
      ((message.grantId !== undefined && message.grantId === existing.grantId) ||
        (message.targetVersion !== undefined && message.targetVersion === existing.targetVersion))
    if (idleRefusal || withdrawnReport) {
      this.machineStates.set(machineId, {
        ...existing,
        channel,
        state: message.state,
        version: message.version,
        lastReportAt: this.deps.now(),
        lastReportedState: message.state,
        ...(message.detail ? { detail: message.detail } : {}),
        reason: this.machineReason(message, existing?.reason),
      })
      await this.persistRecovery()
      return
    }
    if (!target) {
      if (
        (message.state === 'rejected' ||
          message.state === 'stuck' ||
          (message.state === 'current' && message.phaseDetail === 'current' && message.grantId)) &&
        message.targetVersion !== undefined
      ) {
        let deferred = this.terminalStatusesBeforeTarget.get(channel)
        if (!deferred) {
          deferred = new Map()
          this.terminalStatusesBeforeTarget.set(channel, deferred)
        }
        deferred.set(machineId, message)
        return
      }
      log.warn('update status dropped', {
        machineId,
        machine: machine.name,
        because: 'no-target',
        channel,
        ...reported,
      })
      return
    }

    const pending = this.pendingGrants.get(machineId)
    const pendingGrant = pending?.channel === channel ? pending : undefined
    const acknowledgedPending =
      pendingGrant !== undefined &&
      pendingGrant.acknowledged !== true &&
      message.grantId !== undefined &&
      message.grantId === pendingGrant.grantId
    if (acknowledgedPending) pendingGrant.acknowledged = true
    const retired = this.retiredGrants.get(machineId)
    const retiredGrant =
      pending === undefined &&
      retired?.channel === channel &&
      message.grantId === retired.grantId &&
      (await this.retiredGrantMatchesTarget(retired, channel, target))
        ? retired
        : undefined
    const executionGrant = pendingGrant ?? retiredGrant
    const requiresExecutionConfirmation =
      machine.presenceSource === 'supervisor' ||
      this.machineStates.get(machineId)?.requiresExecutionConfirmation === true
    // Retirement accepts only the executor's exact healthy result. Late progress
    // must not resurrect a wait, and no report may release a retired wave slot.
    const confirmedExecution =
      executionGrant !== undefined &&
      message.grantId === executionGrant.grantId &&
      message.targetVersion === target.version &&
      message.version === target.version &&
      message.state === 'current' &&
      message.phaseDetail === 'current' &&
      (await this.grantMatchesTarget(executionGrant, channel, target))
    // Ordinary progress carrying a grant id must belong to the current grant.
    // A packaged process can, however, be DOWN while the coordinator spends its
    // one retry and replaces that id. Its durable boot report is still the
    // machine's terminal truth for this SAME target, so accept that narrowly;
    // targetVersion prevents an old crash report poisoning a later release.
    const terminal = message.state === 'rejected' || message.state === 'stuck'
    const daemonRefused = message.state === 'current' && message.reasonCode === 'daemon-refused'
    const grantMismatch = message.grantId !== undefined && message.grantId !== pendingGrant?.grantId
    const previousReport = this.machineStates.get(machineId)
    // A CANCELED PREDECESSOR IS NOT ITS SUCCESSOR'S VERDICT (POD-6529). The
    // executor cancels an unfinished grant before it accepts the replacement,
    // so that cancellation always lands while the replacement is pending here.
    // A crash is `rejected`/`stuck` with another phase; only an executor cancel
    // carries `canceled`, whatever cause it was given.
    const supersededCancel =
      grantMismatch && pendingGrant !== undefined && message.phaseDetail === 'canceled'
    const recoveredTerminal =
      grantMismatch &&
      terminal &&
      !supersededCancel &&
      (message.targetVersion === target.version ||
        (previousReport?.channel === channel &&
          previousReport.grantId === message.grantId &&
          previousReport.targetVersion === target.version &&
          !pendingGrant))
    /**
     * A REPORT THIS SERVER CANNOT PLACE IS THE THING TO SAY OUT LOUD (POD-3170).
     *
     * `pendingGrants` is in-memory, so a coordinator that replaces itself
     * mid-wave comes back with none — and every frame the machines it granted
     * send about that grant lands here as a mismatch and is dropped. That is
     * the silence the flatblock investigation ran into: 6.5 minutes in which
     * the server said nothing whatsoever about a machine its own operation was
     * waiting on. Dropping the frame is still right; doing it without a trace
     * was not.
     */
    if (grantMismatch && !recoveredTerminal && !confirmedExecution) {
      log.warn('update status dropped', {
        machineId,
        machine: machine.name,
        because: supersededCancel ? 'superseded-cancel' : 'grant-mismatch',
        channel,
        knownGrantId: pendingGrant?.grantId,
        ...reported,
      })
      return
    }

    if (retired && !pending && !terminal && !confirmedExecution && !daemonRefused) return

    // The supervisor connects before parent.start(). Only the executor's terminal
    // report proves that this exact grant ran and all required roles passed boot
    // health; the hello's version and ordinary current heartbeats do not.
    // Once accepted, ordinary heartbeats cannot undo the execution verdict while
    // the directory catches up. A terminal failure can still supersede it.
    if (
      requiresExecutionConfirmation &&
      this.machineStates.get(machineId)?.state === 'current' &&
      message.state === 'current' &&
      !confirmedExecution &&
      !daemonRefused
    ) {
      if (acknowledgedPending) await this.persistRecovery()
      return
    }
    // An unsolicited current heartbeat cannot erase a supervised failure after
    // its pending grant has been retired.
    if (
      requiresExecutionConfirmation &&
      message.state === 'current' &&
      !executionGrant &&
      !daemonRefused
    )
      return
    const effectiveState =
      message.state === 'current' && pendingGrant !== undefined && !confirmedExecution
        ? message.version === target.version
          ? 'restarting'
          : 'granted'
        : message.state
    /**
     * A HEARTBEAT IS AN ORDINARY REPORT (POD-2101). The same state arriving
     * again with a new `percent` is accepted exactly like a phase change: it
     * replaces this machine's state, and the caller in `relay.ts` turns it into
     * the operation's progress event, which is what stamps `lastProgressAt` and
     * re-arms the step's deadline.
     *
     * REPLACED WHOLE, never merged. A percentage the newest frame did not carry
     * belongs to a phase that has ended, and a stale 62% sitting under
     * `restarting` is worse than no number at all on a contract whose subject is
     * liveness.
     */
    /**
     * THE PHASE TIMELINE, DURABLY, AND ONLY WHERE IT MOVES (POD-3170).
     *
     * A machine's phases were visible only in the live panel, so once an update
     * was over the question "how long did that machine spend downloading?" had
     * no answer anywhere — which is why attributing a seven-minute update meant
     * measuring an artifact route by hand.
     *
     * ON THE TRANSITION, not on the frame: the daemon heartbeats every two
     * seconds whether or not anything moved, and a line per heartbeat per
     * machine would bury the handful of instants that are the timeline. The
     * percentage rides along on the transition it was current for; the panel
     * remains where a live percentage is read.
     *
     * `sinceGrantMs` is the number the investigation actually needed, measured
     * from the instant recorded by `update grant issued` above.
     */
    const previous = this.machineStates.get(machineId)
    if (previous?.state !== effectiveState || previous?.version !== message.version) {
      log.info('update machine phase', {
        machineId,
        machine: machine.name,
        channel,
        ...reported,
        // AFTER the spread: `state` here is what this server RECORDED, which is
        // not always what the machine said — a `current` report against an
        // outstanding grant is read as `restarting`, and the difference between
        // those two readings is the whole of how a wave decides it is finished.
        state: effectiveState,
        reportedState: message.state,
        from: previous?.state,
        targetVersion: target.version,
        ...(pendingGrant
          ? { grantId: pendingGrant.grantId, sinceGrantMs: this.deps.now() - pendingGrant.issuedAt }
          : {}),
      })
    }
    this.machineStates.set(machineId, {
      channel,
      state: effectiveState,
      ...((retiredGrant && confirmedExecution) ||
      (previous?.state === 'current' && effectiveState === 'current' && previous.projectedCurrent)
        ? { projectedCurrent: true }
        : {}),
      // Exact proof also fences a legacy grant confirmed before supervisor presence
      // catches up; issuance transport does not change the grant authority.
      requiresExecutionConfirmation: requiresExecutionConfirmation || confirmedExecution,
      version: message.version,
      lastReportAt: this.deps.now(),
      lastReportedState: message.state,
      targetVersion: target.version,
      ...(terminal || daemonRefused
        ? { reason: this.machineReason(message, previous?.reason) }
        : {}),
      ...(pendingGrant && recoveredTerminal
        ? { grantId: pendingGrant.grantId }
        : message.grantId
          ? { grantId: message.grantId }
          : {}),
      ...(message.detail ? { detail: message.detail } : {}),
      ...(message.percent !== undefined ? { percent: message.percent } : {}),
      ...(message.phaseDetail ? { phaseDetail: message.phaseDetail } : {}),
    })

    const rollout = this.rollout(channel)
    if (pendingGrant !== undefined && (message.state === 'rejected' || message.state === 'stuck')) {
      this.retireGrant(machineId)
      if (!rollout.canaryHealthy) rollout.halted = true
    }
    await this.persistRecovery()
  }

  /**
   * Record the operator decision without issuing grants.
   *
   * Used when the development target is still an identity (no tarball). The
   * click is remembered so a later same-version setTarget that gains a
   * headless artifact can tick.
   */
  async markAuthorized(channel: UpdateChannel = 'dev'): Promise<void> {
    this.rollout(channel).authorized = true
    // A deliberate Apply/Try again is new authority. Terminal states are
    // intentionally sticky during automatic planning, but keeping them here
    // made the global retry a no-op after a failed canary.
    await this.clearMachineVerdicts(channel)
  }

  /**
   * FORGET WHAT A MACHINE SAID TO SOMEBODY ELSE'S DECISION (POD-2201).
   *
   * `rejected` and `stuck` are deliberately sticky: they are the machine's own
   * word, and everything that plans automatically — the wave planner, the
   * standing reconciliation — is required to leave them standing, or a refusal
   * becomes a grant re-issued on every reconnect forever.
   *
   * What clears them is a HUMAN deciding to try again, and there are two routes
   * to that decision: {@link authorizeMachine} for one row, and an operation's
   * `machines` step for the fleet. Both now clear through here, so the two agree
   * about what a retry means rather than one route inheriting a verdict the
   * other would have cleared.
   *
   * `machineIds` scopes it to the machines the decision was actually about; with
   * no list, every terminal machine on the channel. The rollout is un-halted,
   * because forgetting a verdict re-opens the wave that verdict stopped.
   *
   * WHETHER IT ALSO UN-PROVES THE CANARY IS THE CALLER'S TO SAY (POD-2220), and
   * the two routes answer differently on purpose. A wave that RE-OPENS starts by
   * proving a canary again — §6.2's soak is what makes an automatic fleet-wide
   * update safe, so a fleet-wide retry re-earns it rather than inheriting it.
   * But the proof is about the BUNDLE, not about the machine that carried it: a
   * human applying ONE row has decided about one row and has un-proved nothing,
   * and clearing the flag there charges every other machine on the channel a
   * soak it has already paid — the wave collapses to one machine at a time, and
   * grants nobody anything while that one row is in flight. So the single-row
   * route passes {@link keepCanaryProof}. It is never a way to SET the flag,
   * only to leave a proof that already stands where it is.
   *
   * Returns whose verdict was forgotten — a caller that changes nothing should
   * be able to see that it changed nothing.
   */
  async clearMachineVerdicts(
    channel: UpdateChannel,
    machineIds?: readonly string[],
    options: { keepCanaryProof?: boolean } = {},
  ): Promise<string[]> {
    const cleared = [...this.machineStates.entries()]
      .filter(
        ([machineId, state]) =>
          state.channel === channel &&
          TERMINAL_STATES.has(state.state) &&
          (machineIds === undefined || machineIds.includes(machineId)),
      )
      .map(([machineId]) => machineId)
    if (cleared.length === 0) return []
    const rollout = this.rollout(channel)
    rollout.halted = false
    if (!options.keepCanaryProof) rollout.canaryHealthy = false
    for (const machineId of cleared) {
      this.machineStates.delete(machineId)
      this.pendingGrants.delete(machineId)
    }
    await this.persistRecovery()
    return cleared
  }

  /** Record the operator decision for one authority and start its controlled wave. */
  async authorize(
    channel: UpdateChannel = 'dev',
    cause: GrantCause = WAVE_CONTINUATION_CAUSE,
  ): Promise<string[]> {
    await this.markAuthorized(channel)
    return await this.tick(channel, cause)
  }

  /**
   * TAKE THE AUTHORITY BACK, because the operation that held it has finished
   * (POD-2169, spec §3.2).
   *
   * `markAuthorized` is the operator's consent, and {@link fleet} acts on it
   * WITHOUT being asked to: a machine whose directory version proves the target
   * makes the canary healthy and continues the wave, from inside a read. That is
   * what stops the panel reaching "1 of N" and waiting for a second Apply while
   * an update is running — and it is exactly wrong once the operation is over.
   *
   * The failure it produces is not theoretical. A cancel marks the in-flight
   * machines `stuck`, but a grant already sent is never recalled and the daemon's
   * swap is crash-safe, so the machine finishes anyway and reconnects at the
   * target. The next read of `fleet()` — the Settings page, the panel's idle
   * poll, anything — then sees that proof, finds the consent still standing, and
   * GRANTS THE NEXT MACHINE: an update the user cancelled, continuing with no
   * operation, no deadline and no panel watching it.
   *
   * Withdrawn on every terminal outcome, `done` included. After a finished
   * operation, machines still behind require another human-started operation.
   * The reconciler only reports drift.
   *
   * With no channel, every channel: the caller is the operation ending, and an
   * operation is not the reason any channel's consent should outlive it.
   */
  withdrawAuthorization(channel?: UpdateChannel): void {
    const channels = channel ? [channel] : [...this.rollouts.keys()]
    for (const each of channels) {
      const rollout = this.rollouts.get(each)
      if (rollout) rollout.authorized = false
    }
  }

  /**
   * Authorize only the selected machine; changing one row never widens another
   * row's wave.
   *
   * The outcome is explicit rather than inferred from an empty grant list. An
   * empty list conflated already-current, offline, no-target, in-flight and
   * terminally-failed, which is why a retry after a failure reported an
   * internal coordinator message and could never issue anything: a `rejected`
   * or `stuck` machine stays excluded by the planner until a NEW target resets
   * it. A deliberate human Apply is exactly that reset, so it clears this
   * machine's terminal state before planning.
   */
  /**
   * Would these bytes be a bricked daemon rather than an update (POD-2783)?
   *
   * Asked on BOTH human paths, because the wave's own answer covers neither: a
   * per-row Apply plans a fleet of one and a Repair plans no wave at all, so a
   * gate that lived only in `decideWave` would leave the two buttons a human
   * actually presses granting a package for another architecture.
   */
  private platformRefusal(
    machine: WaveMachine,
    target: UpdateTarget,
  ): MachineApplyOutcome | undefined {
    const platform = machine.platform
    if (platform === undefined) return undefined
    if (machineCanTakeTargetPlatform(machine, targetPlatforms(target))) return undefined
    return isHeadlessPlatform(platform)
      ? { result: 'platform-not-in-release', platform }
      : { result: 'platform-not-published', platform }
  }

  /** A permanent verifier mismatch, distinct from whether bytes are deliverable. */
  private trustRefusal(
    machine: WaveMachine,
    target: UpdateTarget,
  ): MachineApplyOutcome | undefined {
    return machineCanUseTargetTrust(machine, target.trust)
      ? undefined
      : { result: 'legacy-instance-trust', version: target.version }
  }

  /**
   * A machine's daemon link began here. Re-offer a grant whose delivery was
   * lost before any acknowledgement, then run the ordinary hosted convergence.
   * The order matters: with a pending grant, re-delivery is the only offer and
   * convergence sees it in flight instead of minting a second update.
   */
  async handleMachineConnected(machineId: MachineId): Promise<void> {
    await this.redeliverPendingGrant(machineId)
    await this.convergeHostedDaemon(machineId)
  }

  /**
   * Re-deliver an unacknowledged pending grant on a fresh daemon link.
   *
   * A grant sent just before a link drop may never have reached the daemon at
   * all. Re-offering the SAME frame (same grant id) lets the daemon's runner
   * join it if it already received it, while the server keeps the pending state
   * and never starts two updates. Once any status correlates with the grant,
   * or a terminal/completed state removes it, it is never re-sent.
   *
   * Coordinator grants are dispatched by the operation handler that owns them
   * (`handleCoordinatorUpdate`), so they are deliberately not replayed here.
   */
  async redeliverPendingGrant(machineId: MachineId): Promise<boolean> {
    this.assertPersistence()
    if (this.deps.recoveryOnly) return false
    const pending = this.pendingGrants.get(machineId)
    if (!pending || pending.acknowledged || pending.coordinatorGrant !== undefined) return false
    const target = this.target(pending.channel)
    if (!target || !(await this.grantMatchesTarget(pending, pending.channel, target))) return false
    const machine = (await this.deps.machines()).find((candidate) => candidate.id === machineId)
    if (!machine || (await this.channelOf(machine)) !== pending.channel) return false
    const awaitingConfirmation =
      this.machineStates.get(machineId)?.requiresExecutionConfirmation === true
    if (
      !awaitingConfirmation &&
      (machine.version === target.version || isProvablyNewer(machine.version, target.version))
    ) {
      // The daemon already booted at (or beyond) the target before acknowledging;
      // there is nothing left to deliver.
      this.machineStates.delete(machineId)
      this.pendingGrants.delete(machineId)
      await this.persistRecovery()
      return false
    }
    let grant = pending.grant
    if (!grant && this.deps.hostedDaemon) {
      // Checkpoints written before the frame itself was retained still have the
      // hosted store's canonical frame under this exact target.
      const stored = await this.deps.hostedDaemon.claimGrant(machineId, {
        type: 'updateGrant',
        grantId: pending.grantId,
        issuedAt: pending.issuedAt,
        target,
        ...(this.deps.updatePubkey ? { updatePubkey: this.deps.updatePubkey() } : {}),
        ...(await this.grantRotations()),
      })
      grant = stored.grant
    }
    if (!grant || grant.grantId !== pending.grantId) return false
    if (pending.grant === undefined) {
      pending.grant = grant
      await this.persistRecovery()
    }
    this.deps.send(machineId, grant)
    return true
  }

  async convergeHostedDaemon(machineId: MachineId): Promise<void> {
    const deployment = this.deps.hostedDaemon
    if (!deployment || this.deps.recoveryOnly) return
    const state = this.machineStates.get(machineId)
    if (state && state.state !== 'current') return
    // Concurrent processes may both plan; the database chooses their shared grant.
    await this.authorizeMachine(machineId, {
      initiator: { kind: 'hosted-deployment', sourceDigest: deployment.sourceDigest },
      eligibility: 'the enrolled machine must run the deployed server’s matching daemon',
    })
  }

  /** Every grant states its authority and records it durably (POD-2907). */
  async authorizeMachine(machineId: MachineId, cause: GrantCause): Promise<MachineApplyOutcome> {
    // `project()`, because this issues a grant (POD-2180): a wave continued from
    // inside the lookup would move machines this row is not about, and then this
    // method would plan against the fleet as it was before that happened.
    const machine = (await this.project()).machines.find((candidate) => candidate.id === machineId)
    if (!machine) return { result: 'unknown-machine' }
    if (!isPackagedRolloutTarget(machine)) return { result: 'source-checkout' }
    const channel = await this.channelOf(machine)
    const target = this.target(channel)
    if (!target) {
      return {
        result: 'no-target',
        reason: (await this.targetUnavailableReasonFor(machineId)) ?? 'No target is available.',
      }
    }
    if (!machineNeedsUpdate(machine, target.version)) {
      return { result: 'already-current', version: machine.version }
    }
    // Before in-flight and before offline: this one does not clear when the
    // machine settles or reconnects, so answering it first is the difference
    // between "come back later" and the truth.
    const trustRefusal = this.trustRefusal(machine, target)
    if (trustRefusal) return trustRefusal
    const platformRefusal = this.platformRefusal(machine, target)
    if (platformRefusal) return platformRefusal
    if (IN_FLIGHT_STATES.has(machine.state)) {
      return { result: 'in-flight', state: machine.state }
    }
    if (!machine.online) return { result: 'offline' }

    // Retry path: forget the previous verdict for this machine so the planner
    // can consider it again, and un-halt the channel this row belongs to. THIS
    // ROW ONLY — a human applying one machine has decided about one machine,
    // and {@link clearMachineVerdicts} is where the fleet-wide route says the
    // same thing about its own set.
    //
    // `keepCanaryProof`, because one row is the whole decision (POD-2220). A
    // canary some OTHER machine proved for this target is still proved after
    // this click; un-proving it here would drop a running wave back to serial
    // and stall it outright until this machine answers.
    await this.clearMachineVerdicts(channel, [machineId], { keepCanaryProof: true })

    const planned: WaveMachine = { ...machine, state: 'current' }
    const selected = planWave({
      machines: [planned],
      targetVersion: target.version,
      concurrency: 1,
      canaryHealthy: true,
    })
    const issued = this.issueGrants(channel, target, [planned], selected, cause)
    return (await issued).includes(machineId)
      ? { result: 'granted', version: target.version }
      : { result: 'offline' }
  }

  /**
   * Re-deliver the selected machine's CURRENT target through the ordinary grant
   * protocol. Unlike Apply, equality is not success: replacing equal-version bytes
   * is the purpose of repair. Every schema, signature, progress, restart and rollback
   * guard below the grant remains unchanged.
   */
  async repairMachine(machineId: MachineId, cause: GrantCause): Promise<MachineApplyOutcome> {
    const machine = (await this.project()).machines.find((candidate) => candidate.id === machineId)
    if (!machine) return { result: 'unknown-machine' }
    if (!isPackagedRolloutTarget(machine)) return { result: 'source-checkout' }
    const channel = await this.channelOf(machine)
    const target = this.target(channel)
    if (!target) {
      return {
        result: 'no-target',
        reason: (await this.targetUnavailableReasonFor(machineId)) ?? 'No target is available.',
      }
    }
    if (isProvablyNewer(machine.version, target.version)) {
      return { result: 'already-current', version: machine.version }
    }
    const trustRefusal = this.trustRefusal(machine, target)
    if (trustRefusal) return trustRefusal
    const repairRefusal = this.platformRefusal(machine, target)
    if (repairRefusal) return repairRefusal
    if (IN_FLIGHT_STATES.has(machine.state)) {
      return { result: 'in-flight', state: machine.state }
    }
    if (!machine.online) return { result: 'offline' }
    await this.clearMachineVerdicts(channel, [machineId], { keepCanaryProof: true })
    const issued = this.issueGrants(channel, target, [machine], [machine.id], cause, true)
    return (await issued).includes(machineId)
      ? { result: 'granted', version: target.version }
      : { result: 'offline' }
  }

  async tick(
    channel: UpdateChannel = 'dev',
    cause: GrantCause = WAVE_CONTINUATION_CAUSE,
  ): Promise<string[]> {
    const target = this.target(channel)
    const rollout = this.rollout(channel)
    if (!target || rollout.halted) return []

    // THE PROJECTION, NOT THE READ MODEL (POD-2180). `fleet()` continues an
    // authorized wave from inside itself, so planning against what it returned
    // meant planning against a snapshot taken BEFORE the grants that read had
    // just issued — every widened machine selected, and granted, twice.
    // {@link project} is the same computation with that continuation removed,
    // which is what makes this method the only thing granting on this path.
    const { machines } = await this.project()
    const channelMachines: WaveMachine[] = []
    for (const machine of machines)
      if ((await this.channelOf(machine)) === channel) channelMachines.push(machine)
    const decision = decideWave({
      machines: channelMachines,
      targetVersion: target.version,
      concurrency: this.deps.concurrency,
      canaryHealthy: rollout.canaryHealthy,
      deliveries: offeredDeliveries(target),
      trust: target.trust,
      // …and never a machine this release contains no bytes for (POD-2783).
      platforms: targetPlatforms(target),
      // …and never this server itself when the deployment owns its binary.
      ...(this.deps.coordinatorExcluded?.() ? { coordinatorExcluded: true } : {}),
    })
    const selected = decision.selected
    /**
     * WHY THIS TICK GRANTED WHAT IT GRANTED — INCLUDING NOTHING (POD-2741).
     *
     * A tick that selects nobody is indistinguishable from a tick that never
     * ran, and both look exactly like a wave that has stopped. The gate has
     * twice recorded a rollout sitting at `[source:current, fleet-a:pending,
     * fleet-b:pending]` with no way to tell which of the two happened, because
     * every input this decision turns on — whether the canary is proved, what
     * each machine's convergence state is, whether it is online at this instant
     * — lives only in memory and is gone by the time anybody reads a log.
     */
    log.info('update wave tick', {
      channel,
      targetVersion: target.version,
      gate: decision.gate,
      canaryHealthy: rollout.canaryHealthy,
      concurrency: this.deps.concurrency,
      selected,
      held: decision.held,
      considered: channelMachines.map((machine) => ({
        machine: machine.name ?? machine.id,
        version: machine.version,
        state: machine.state,
        online: machine.online,
      })),
    })
    const issued = this.issueGrants(channel, target, channelMachines, selected, cause)
    /**
     * …AND THE SAME ANSWER SOMEWHERE A CHECK CAN READ IT (POD-2754).
     *
     * The log line above says all of this and says it to a human. The rollout
     * gate is not a human: it had to watch for the canary window instead, and
     * on a fast update that window is gone before the first sample. So a round
     * that actually granted something is written down too.
     *
     * ONLY WHEN GRANTS WENT OUT. A tick that selected nobody is answered by the
     * log line, and recording every one of them would bury the handful of rounds
     * that constitute the wave under hundreds that changed nothing.
     */
    if ((await issued).length > 0) {
      const granted = (await issued).map((machineId) => {
        const machine = channelMachines.find((candidate) => candidate.id === machineId)
        return { id: machineId, ...(machine?.name ? { name: machine.name } : {}) }
      })
      this.recordWaveRound(channel, {
        at: this.deps.now(),
        gate: decision.gate,
        targetVersion: target.version,
        granted,
        held: decision.held,
      })
    }
    return issued
  }

  /**
   * Append one round, keeping the buffer bounded.
   *
   * A wave is a handful of rounds; a coordinator that has been up for weeks has
   * served many waves. The cap is generous enough that no single wave can reach
   * it and small enough that the buffer cannot grow without limit — and dropping
   * the OLDEST is safe precisely because every consumer scopes to rounds newer
   * than its own start.
   */
  private recordWaveRound(channel: UpdateChannel, round: WaveRound): void {
    const rounds = this.waveHistory.get(channel) ?? []
    rounds.push(round)
    if (rounds.length > 200) rounds.splice(0, rounds.length - 200)
    this.waveHistory.set(channel, rounds)
  }

  /**
   * The fleet read model: the projection, plus the one wave continuation a read
   * is allowed to perform.
   *
   * WHY A READ GRANTS AT ALL. An installed daemon normally proves its new build
   * by reconnecting; supervised machines additionally require their exact
   * healthy executor verdict. The directory can refresh after that verdict, so
   * the read also reconciles the two facts. Without this continuation, the
   * panel can reach "1 of N" and wait for a second
   * Apply that should never be necessary.
   *
   * WHY IT IS TWO PROJECTIONS AND NOT ONE (POD-2180). The continuation issues
   * grants, and the snapshot taken before it is a description of the fleet that
   * stopped being true halfway through this method. Returning it told every
   * caller that the machines this call had just handed an update to were idle —
   * and `tick()`, one such caller, believed it and granted them again. The
   * second projection is the honest answer to "what is the fleet now", and the
   * work is one pass over the machine directory.
   */
  async fleet(): Promise<WaveMachine[]> {
    await this.replayTerminalStatusesForKnownMachines()
    const { machines, continuing } = await this.project()
    if (continuing.size === 0) return machines
    for (const channel of continuing) await this.tick(channel, WAVE_CONTINUATION_CAUSE)
    // The re-read cannot continue anything further: a machine is only ever
    // `continuing` because its directory version and applicable execution verdict
    // proved the target while a convergence record still stood. The projection
    // above consumed that transition. Retained supervised proof cannot release
    // the same slot twice. So this is a projection, not another wave round.
    return (await this.project()).machines
  }

  /** Consent and publication must still name the descriptor this grant executed. */
  private async grantMatchesTarget(
    pending: PendingGrant,
    channel: UpdateChannel,
    target: UpdateTarget | undefined,
  ): Promise<boolean> {
    const approved = await this.approvedTarget(channel)
    return (
      target !== undefined &&
      pending.channel === channel &&
      pending.targetFingerprint === updateFingerprint(target) &&
      (approved === undefined ||
        approved.version !== target.version ||
        pending.targetFingerprint === updateFingerprint(approved))
    )
  }

  private async retiredGrantMatchesTarget(
    grant: PendingGrant,
    channel: UpdateChannel,
    target: UpdateTarget | undefined,
  ): Promise<boolean> {
    const approved = await this.approvedTarget(channel)
    return (
      (await this.grantMatchesTarget(grant, channel, target)) &&
      (approved === undefined || grant.targetFingerprint === updateFingerprint(approved))
    )
  }

  private async executionMatchesTarget(
    machineId: string,
    channel: UpdateChannel,
  ): Promise<boolean> {
    const grant = this.pendingGrants.get(machineId) ?? this.retiredGrants.get(machineId)
    if (!grant || this.machineStates.get(machineId)?.grantId !== grant.grantId) return false
    return this.pendingGrants.has(machineId)
      ? await this.grantMatchesTarget(grant, channel, this.target(channel))
      : await this.retiredGrantMatchesTarget(grant, channel, this.target(channel))
  }

  private retireGrant(machineId: string): void {
    const grant = this.pendingGrants.get(machineId)
    if (grant && this.machineStates.get(machineId)?.requiresExecutionConfirmation) {
      this.retiredGrants.set(machineId, grant)
    }
    this.pendingGrants.delete(machineId)
  }

  private clearRetiredGrants(channel: UpdateChannel): void {
    for (const [machineId, grant] of this.retiredGrants) {
      if (grant.channel === channel) this.retiredGrants.delete(machineId)
    }
  }

  /**
   * The projection ALONE — every fact the read model reports, and not one grant
   * (POD-2180).
   *
   * `continuing` names the channels whose canary has just been proved by the
   * machine directory while an operator authorization still stands; acting on
   * that is {@link fleet}'s job, and deliberately not this method's. Everything
   * that plans a wave reads through here instead, so no caller can be handed a
   * snapshot that something granted against behind its back.
   *
   * The state it does write is reconciliation, not rollout: the directory proof
   * makes the canary healthy and consumes that machine's current transition.
   * Supervised records stay available for exact terminal replay and recovery.
   * Both are idempotent, both require the applicable startup proof, and
   * neither sends anything to a machine.
   */
  private async project(): Promise<{
    machines: WaveMachine[]
    continuing: Set<UpdateChannel>
  }> {
    this.assertPersistence()
    const channelsReadyToContinue = new Set<UpdateChannel>()
    // Promise.all, because three guards in this body read ASYNC predicates.
    // As a sync map they were `!promise`, which is always false: the supervisor
    // execution fence and the canary-health fence below could never fire.
    // Order is preserved, which is what WaveMachine[] requires.
    const fleet: WaveMachine[] = await Promise.all(
      (await this.deps.machines()).map(async (machine) => {
        const channel = await this.channelOf(machine)
        const targetVersion = this.target(channel)?.version
        const state = this.machineStates.get(machine.id)
        const currentState = state?.channel === channel ? state : undefined
        // A channel switch cannot reuse another authority's execution proof,
        // even when both channels publish the same version label.
        if (state?.requiresExecutionConfirmation && !currentState) {
          state.reason ??= {
            message: 'Update confirmation belongs to another channel.',
            source: 'coordinator',
            at: this.deps.now(),
          }
          return {
            ...machine,
            state: 'stuck',
            reason: state.reason,
            detail: 'Update confirmation belongs to another channel.',
          }
        }
        if (currentState?.state === 'current' && currentState.reason?.code === 'daemon-refused') {
          return {
            ...machine,
            state: 'current',
            reason: currentState.reason,
            detail: currentState.detail,
          }
        }
        // Legacy daemons announce after startup. A supervisor announces BEFORE
        // children start: preserve its grant (and failures) until onStatus accepts
        // exact healthy execution. Never let an early hello erase that fence.
        const pending = this.pendingGrants.get(machine.id)
        const awaitingSupervisorExecution =
          (machine.presenceSource === 'supervisor' ||
            currentState?.requiresExecutionConfirmation) &&
          currentState !== undefined &&
          (currentState.state !== 'current' ||
            !(await this.executionMatchesTarget(machine.id, channel)))
        const retired = this.retiredGrants.get(machine.id)
        if (
          (pending && !(await this.grantMatchesTarget(pending, channel, this.target(channel)))) ||
          (retired &&
            !(await this.retiredGrantMatchesTarget(retired, channel, this.target(channel))))
        ) {
          this.rollout(channel).canaryHealthy = false
        }
        if (
          targetVersion !== undefined &&
          machine.version === targetVersion &&
          !awaitingSupervisorExecution
        ) {
          if (currentState) {
            const rollout = this.rollout(channel)
            if (!currentState.projectedCurrent && rollout.authorized)
              channelsReadyToContinue.add(channel)
            rollout.canaryHealthy = true
            currentState.projectedCurrent = true
          }
          // Keep supervised terminal proof and exact descriptor correlation for
          // restart, repeated terminal replay, and same-version replacement.
          if (!currentState?.requiresExecutionConfirmation) {
            this.machineStates.delete(machine.id)
            this.pendingGrants.delete(machine.id)
          }
          return { ...machine, state: 'current', version: machine.version }
        }
        if (!currentState) {
          if (machine.state === 'rejected' || machine.state === 'stuck') {
            const fallback = { ...machine, channel }
            this.ensureFailureReason(fallback)
            return fallback
          }
          return { ...machine }
        }
        this.ensureFailureReason(currentState)
        // An accepted executor report and the directory must agree before either
        // fleet readers or explicit ticks can use it as running-version proof.
        if (currentState.requiresExecutionConfirmation && currentState.state === 'current') {
          return { ...machine, state: 'restarting' }
        }
        // NO AGEING HERE (POD-2101). Reading the fleet is not the passage of
        // time; the operation's step deadline is what ends a silent grant now.
        return {
          ...machine,
          state: currentState.state,
          // A retained grant cannot hide a version newer than this target. Equality still
          // waits for execution confirmation: a supervisor announces before children start.
          version:
            targetVersion !== undefined && isProvablyNewer(machine.version, targetVersion)
              ? machine.version
              : currentState.version,
          ...(currentState.detail ? { detail: currentState.detail } : {}),
          ...(currentState.reason ? { reason: currentState.reason } : {}),
          ...(currentState.percent !== undefined ? { percent: currentState.percent } : {}),
          ...(currentState.phaseDetail ? { phaseDetail: currentState.phaseDetail } : {}),
        }
      }),
    )

    await this.persistRecovery()
    return { machines: fleet, continuing: channelsReadyToContinue }
  }

  /**
   * Record that this coordinator gave up waiting for a machine.
   *
   * A wait that merely stops its timer is invisible: the operator sees a row
   * that never finishes and a coordinator that never restarts, with nothing
   * naming either. This writes the failure the fleet read model reports and the
   * dialog turns into retry guidance.
   */
  async abandonWait(machineIds: readonly string[], detail: string): Promise<string[]> {
    // Projected ONCE, outside the loop, and never through the read model: this
    // is cleanup, and a cleanup that continues a wave from inside its own lookup
    // is how the operation that just ended gets to grant one more machine
    // (POD-2180). Abandoning one machine does not change another's projection,
    // so one pass answers for all of them.
    const { machines } = await this.project()
    const abandoned: string[] = []
    for (const machineId of machineIds) {
      const machine = machines.find((candidate) => candidate.id === machineId)
      if (!machine || !IN_FLIGHT_STATES.has(machine.state)) continue
      const channel = await this.channelOf(machine)
      const previous = this.machineStates.get(machineId)
      const lastAt = previous?.lastReportAt ?? this.pendingGrants.get(machineId)?.issuedAt
      const silence =
        lastAt === undefined
          ? 'No report received'
          : `No report for ${Math.max(0, Math.floor((this.deps.now() - lastAt) / 1000))} s`
      const message = `${silence} after ${previous?.lastReportAt === undefined ? 'the update grant' : `it said ${previous.lastReportedState ?? previous.state}`}; last phase: ${previous?.phaseDetail ?? 'unknown'}. ${detail}`
      this.retireGrant(machineId)
      this.machineStates.set(machineId, {
        channel,
        state: 'stuck',
        requiresExecutionConfirmation:
          this.machineStates.get(machineId)?.requiresExecutionConfirmation ??
          machine.presenceSource === 'supervisor',
        version: machine.version,
        targetVersion: previous?.targetVersion ?? this.target(channel)?.version,
        ...(previous?.grantId ? { grantId: previous.grantId } : {}),
        ...(previous?.lastReportAt !== undefined ? { lastReportAt: previous.lastReportAt } : {}),
        reason:
          previous?.reason?.source === 'machine'
            ? previous.reason
            : {
                code: 'report-deadline',
                message,
                source: 'coordinator',
                at: this.deps.now(),
              },
        detail,
      })
      abandoned.push(machineId)
    }
    await this.persistRecovery()
    return abandoned
  }

  /**
   * RE-ISSUE THE GRANT for machines this coordinator is still waiting on — the
   * operation's ONE automatic retry after a stall (§3.3, POD-2101).
   *
   * It cannot be `tick()`: the wave planner deliberately excludes a machine it
   * believes is mid-grant, so the retry the engine bought would select nobody
   * and change nothing. Forgetting the in-flight record first is what makes the
   * machine selectable again, and re-granting is safe because the daemon's own
   * runner serializes: a repeat of the same grant id is ignored, and a newer one
   * cancels the delivery in flight before taking over.
   *
   * Offline machines are left alone. A grant cannot be delivered to a machine
   * that is not connected, and pretending otherwise would produce a fresh
   * deadline for a message nobody received.
   */
  async reissueGrants(
    channel: UpdateChannel,
    machineIds: readonly string[] | undefined,
    cause: GrantCause,
  ): Promise<string[]> {
    // `project()`, for the sharpest form of POD-2180: this selects on IN_FLIGHT
    // and then re-grants what it selects. Reading through `fleet()` would let
    // the read's own wave continuation hand a machine its first grant and this
    // method immediately cancel and re-issue it.
    const candidates: WaveMachine[] = []
    for (const machine of (await this.project()).machines) {
      if (
        isPackagedRolloutTarget(machine) &&
        machine.online &&
        IN_FLIGHT_STATES.has(machine.state) &&
        (machineIds === undefined || machineIds.includes(machine.id)) &&
        (await this.channelOf(machine)) === channel
      )
        candidates.push(machine)
    }
    const target = this.target(channel)
    if (!target || candidates.length === 0) return []

    const replanned: WaveMachine[] = []
    for (const machine of candidates) {
      if (machine.version === target.version) continue
      // A coordinator retry must join its held/committed transaction. Replacing
      // its authority here could cancel a preparation or race the outgoing process.
      if (this.pendingGrants.get(machine.id)?.coordinatorGrant) {
        replanned.push(machine)
        continue
      }
      this.machineStates.delete(machine.id)
      this.pendingGrants.delete(machine.id)
      replanned.push({ ...machine, state: 'current' })
    }
    if (replanned.length === 0) return []
    return this.issueGrants(
      channel,
      target,
      replanned,
      replanned.map((machine) => machine.id),
      cause,
    )
  }

  /**
   * Stop believing in every grant still in flight, because the operation that
   * owned them has finished (POD-2101).
   *
   * Without this the deletion of the poll-aged deadline would leave a permanent
   * lie: a daemon that vanished mid-download would stay `downloading` forever,
   * which excludes it from every future wave, keeps {@link operationActive}
   * true, and with it suppresses the scheduled target refresh for its channel.
   * The operation reaching a terminal state is exactly the moment nobody is
   * waiting for those grants any more.
   */
  async releaseInFlightGrants(detail: string = GRANT_TIMED_OUT_DETAIL): Promise<string[]> {
    // Projected, not read (POD-2180). The caller withdraws authorization before
    // reaching here precisely because this used to be able to grant from inside
    // its own lookup; that ordering still stands and is still right, but it is
    // no longer the only thing standing between a cancel and one more machine
    // being handed the update it cancelled.
    const inFlight = (await this.project()).machines
      .filter((machine) => IN_FLIGHT_STATES.has(machine.state))
      .map((machine) => machine.id)
    return await this.abandonWait(inFlight, detail)
  }

  /** Running directory proof plus the same execution fence used by fleet reads. */
  async machineBootedAtTarget(machineId: MachineId, targetVersion: string): Promise<boolean> {
    this.assertPersistence()
    const machine = (await this.deps.machines()).find((candidate) => candidate.id === machineId)
    if (machine?.online !== true || machine.version !== targetVersion) return false
    const channel = await this.channelOf(machine)
    const state = this.machineStates.get(machineId)
    if (state?.channel !== channel) return !state?.requiresExecutionConfirmation
    if (machine.presenceSource !== 'supervisor' && !state.requiresExecutionConfirmation) return true
    return state.state === 'current' && (await this.executionMatchesTarget(machineId, channel))
  }

  /**
   * Proof that the old daemon completed its side of the restart handoff.
   *
   * The normal proof is a target-version handshake. Across a wire boundary the
   * new daemon cannot make that handshake until the coordinator also restarts,
   * so waiting exclusively for it deadlocks both processes. A correlated
   * `restarting` report is emitted only after the artifact swap and pending
   * marker write; observing that same daemon disconnect then proves the old
   * process crossed the restart boundary without trusting an optimistic status
   * report as proof that the new process booted successfully.
   */
  async machineCrossedRestartBoundary(
    machineId: MachineId,
    targetVersion: string,
  ): Promise<boolean> {
    const machine = (await this.deps.machines()).find((candidate) => candidate.id === machineId)
    const state = this.machineStates.get(machineId)
    const pending = this.pendingGrants.get(machineId)
    return (
      machine?.online === false &&
      state?.state === 'restarting' &&
      pending !== undefined &&
      state.channel === pending.channel &&
      state.grantId === pending.grantId &&
      this.target(state.channel)?.version === targetVersion
    )
  }

  /**
   * THE ONE PLACE A GRANT LEAVES THIS SERVER — and, since POD-2907, the one
   * place a grant's AUTHORITY is written down. `cause` is required: a new call
   * site cannot compile without answering "on whose authority", which is the
   * half a log line can never enforce.
   */
  private async issueGrants(
    channel: UpdateChannel,
    target: UpdateTarget,
    machines: readonly WaveMachine[],
    selected: readonly string[],
    cause: GrantCause,
    repair = false,
  ): Promise<string[]> {
    this.assertPersistence()
    if (this.deps.recoveryOnly)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Update grants are disabled during recovery-only startup',
      })
    const issued: string[] = []
    for (const machineId of selected) {
      const machine = machines.find((candidate) => candidate.id === machineId)
      const skip = (reason: string) => {
        log.warn('update grant skipped', {
          machineId,
          ...(machine?.name ? { machine: machine.name } : {}),
          channel,
          targetVersion: target.version,
          fromVersion: machine?.version,
          state: machine?.state,
          online: machine?.online,
          coordinator: machine?.coordinator === true,
          presenceSource: machine?.presenceSource,
          reason,
          initiator: cause.initiator,
          ...(repair ? { repair: true } : {}),
        })
      }
      if (machine && isProvablyNewer(machine.version, target.version)) {
        skip('newer-than-target')
        continue
      }
      const coordinatorHandler = this.coordinatorUpdates.get(machineId)
      // Intrinsic guard: boot/reconnect can dispatch before an operation has
      // assembled its context. A supervisor coordinator never receives /grant.
      const coordinatorOwned =
        this.coordinatorUpdates.has(machineId) ||
        (machine?.coordinator === true && machine.presenceSource === 'supervisor')
      if (coordinatorOwned) {
        const unavailable = !coordinatorHandler
          ? 'coordinator-handler-missing'
          : !(await coordinatorHandler.active())
            ? 'coordinator-handler-inactive'
            : undefined
        if (unavailable) {
          skip(unavailable)
          // Boot/reconnect ticks may run before registration. A step explicitly
          // driving this selection has already registered its handler, or lacks
          // the required replacement hooks; waiting cannot repair that admission.
          // The server step already handles an unavailable grant and preserves
          // any earlier backup-preflight verdict. Only the machine wave waits.
          if (
            (cause.initiator.kind === 'operation' || cause.initiator.kind === 'operation-retry') &&
            cause.initiator.step === 'machines'
          )
            throw new CoordinatorGrantUnavailableError(machineId, unavailable, machine?.name)
          continue
        }
        if (!(await this.coordinatorUpdateApproved(channel, target))) {
          skip('coordinator-target-unapproved')
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'Coordinator update requires approval of the exact target.',
          })
        }
      }
      const pending = this.pendingGrants.get(machineId)
      if (
        coordinatorHandler &&
        pending?.coordinatorGrant &&
        pending.channel === channel &&
        pending.targetFingerprint === updateFingerprint(target) &&
        (pending.coordinatorGrant.repair === true) === repair
      ) {
        coordinatorHandler.dispatch(pending.coordinatorGrant)
        issued.push(machineId)
        continue
      }
      const grantId = this.deps.nextGrantId()
      this.lastGrantAuthority = Math.max(this.deps.now(), this.lastGrantAuthority + 1)
      let grant: UpdateGrantMessage = {
        type: 'updateGrant',
        grantId,
        issuedAt: this.lastGrantAuthority,
        ...(repair ? { repair: true } : {}),
        ...(['operator-apply', 'operator-repair'].includes(cause.initiator.kind)
          ? { retryRollback: true }
          : {}),
        target,
        ...(this.deps.updatePubkey ? { updatePubkey: this.deps.updatePubkey() } : {}),
        ...(await this.grantRotations()),
      }
      let created = true
      if (cause.initiator.kind === 'hosted-deployment') {
        const deployment = this.deps.hostedDaemon
        if (!deployment) throw new Error('hosted grant requires its deployment persistence')
        const stored = await deployment.claimGrant(asMachineId(machineId), grant)
        grant = stored.grant
        created = stored.created
        this.lastGrantAuthority = Math.max(this.lastGrantAuthority, grant.issuedAt ?? 0)
      }
      /**
       * BEFORE THE SEND, and that ordering is the difference between the two
       * halves this merges (POD-3170 + POD-2907).
       *
       * POD-3170 put `update grant issued` here for the instant a download is
       * measured against, and named the reason granting the coordinator is
       * special: "granting it is the event that ends this server: every line
       * after it belongs to a different process." Taken to its conclusion, the
       * line has to precede the send rather than follow it — the local
       * participant applies in-process, and a durable append that comes after
       * is an append the handover can beat.
       */
      if (created)
        this.recordGrant({
          at: this.deps.now(),
          grantId: grant.grantId,
          machineId,
          ...(machine?.name ? { machineName: machine.name } : {}),
          channel,
          targetVersion: target.version,
          ...(machine?.version ? { fromVersion: machine.version } : {}),
          initiator: cause.initiator,
          eligibility: cause.eligibility,
          ...(repair ? { repair: true } : {}),
          // ONE ANSWER TO "IS THIS THIS SERVER?" (POD-3170's `coordinator` flag on
          // the projection), rather than a second identity this module keeps for
          // itself. The planner holds this machine last for the same fact.
          handover: machine?.coordinator === true,
        })
      this.retiredGrants.delete(machineId)
      this.pendingGrants.set(machineId, {
        channel,
        grantId: grant.grantId,
        targetFingerprint: updateFingerprint(target),
        issuedAt: grant.issuedAt!,
        grant,
        acknowledged: false,
        ...(coordinatorHandler ? { coordinatorGrant: grant } : {}),
      })
      this.machineStates.set(machineId, {
        channel,
        state: 'granted',
        grantId: grant.grantId,
        targetVersion: target.version,
        requiresExecutionConfirmation: machine?.presenceSource === 'supervisor',
        version: machine?.version ?? '',
      })
      await this.persistRecovery()
      // Register correlation before dispatch: an in-process participant may
      // synchronously report its terminal replay from send().
      if (coordinatorHandler) coordinatorHandler.dispatch(grant)
      else this.deps.send(asMachineId(machineId), grant)
      issued.push(machineId)
    }
    return issued
  }

  /** The grant's rotation chain, when this server has a key and a chain to serve. */
  private async grantRotations(): Promise<{ updateKeyRotations?: UpdateKeyRotation[] }> {
    if (!this.deps.updatePubkey || !this.deps.updateKeyRotations) return {}
    const rotations = await this.deps.updateKeyRotations()
    return rotations && rotations.length > 0 ? { updateKeyRotations: [...rotations] } : {}
  }

  /**
   * ONE GRANT, ONE RECORD, ONE LINE.
   *
   * `update grant issued` is POD-3170's line — the instant a grant left this
   * process, which is what a download's duration is measured against — and it
   * carries POD-2907's authority fields rather than sitting beside a second
   * line saying the same thing about the same event. A reader tailing the
   * journal and a reader querying the event log a week later see the same
   * sentence.
   *
   * The line exists as well as the durable record because a row is the forensic
   * answer and a line is the live one — but the record is the one that has to
   * be there, so a sink that throws must not stop the grant it describes from
   * going out. A coordinator that cannot append a row still has to be able to
   * take an update.
   */
  private recordGrant(record: GrantRecord): void {
    log.info('update grant issued', {
      machineId: record.machineId,
      ...(record.machineName ? { machine: record.machineName } : {}),
      grantId: record.grantId,
      channel: record.channel,
      targetVersion: record.targetVersion,
      ...(record.fromVersion ? { fromVersion: record.fromVersion } : {}),
      ...(record.repair ? { repair: true } : {}),
      // POD-3170 spelled this `coordinator`; it is the same fact, and the field
      // name is kept so an existing journal query keeps matching.
      ...(record.handover ? { coordinator: true } : {}),
      initiator: record.initiator,
      eligibility: record.eligibility,
      because: describeGrantCause(record),
    })
    try {
      this.deps.recordGrant?.(record)
    } catch (error) {
      log.warn('could not durably record why a grant was issued', {
        grantId: record.grantId,
        err: error,
      })
    }
  }

  /**
   * Undefined means NOT REGISTERED — never "registered but unpinned" (POD-2100).
   *
   * Reading the projection's `channel` field raw conflated the two, so a real
   * machine with no pin was reported to its own operator as "no longer
   * registered". A registered machine always has a channel; that is what the
   * fleet default IS.
   */
  private async channelForMachine(machineId: MachineId): Promise<UpdateChannel | undefined> {
    const selected = await this.deps.channelFor?.(machineId)
    if (selected) return selected
    const machine = (await this.deps.machines()).find((candidate) => candidate.id === machineId)
    return machine ? await this.channelOf(machine) : undefined
  }

  /**
   * PUBLIC because it must be the only answer (POD-2100). The fleet read model
   * used to decide "is this a development machine?" with its own `?? 'dev'`, so
   * a machine with no pin could be counted into the dev wave here and resolved
   * to `stable` by the handler that grants it.
   */
  async channelOf(machine: WaveMachine): Promise<UpdateChannel> {
    // The fleet default is read only for a machine without a channel of its own: the
    // directory's rows already carry the resolved one (`MachinesService.listMachines`).
    if (machine.channel !== undefined) return resolveMachineChannel(machine.channel, undefined)
    return await this.fleetDefaultChannel()
  }

  /** The channel an unpinned machine follows: the settings row, read now (POD-8387). */
  async fleetDefaultChannel(): Promise<UpdateChannel> {
    return resolveMachineChannel(undefined, await this.deps.fleetChannel?.())
  }

  /**
   * WHICH CHANNEL THE GLOBAL PANEL'S UPDATE IS ABOUT (POD-2189).
   *
   * Both composition roots used to write `channel: 'dev'` as a literal, with a
   * comment calling it inherited behaviour — "the dev authority is what the
   * global panel has always converged". That was true of a development
   * coordinator and false of every shipped one: `DEFAULT_FLEET_UPDATE_CHANNEL`
   * is `stable`, so on a real installation `planInputFrom` resolved no target
   * and threw *no dev update target is published*. A stable-pinned fleet got no
   * operation at all — no panel, no history, no progress — and converged only
   * through the standing reconciler, silently. That was the shipping
   * configuration, not scaffolding for one.
   *
   * The answer is the HOST's own channel, because the global panel updates THIS
   * installation and the coordinator is the installation. It reuses
   * {@link UpdatesService.channelOf}, which POD-2100 made the single answer to
   * "which channel is this machine on", so this cannot disagree with the
   * authority that will actually grant. A host that is not in the directory yet
   * — first boot, before its own handshake — falls back to the fleet default,
   * which is the same question asked of a machine with no pin.
   *
   * STILL ONE CHANNEL PER OPERATION, which is what §8's mixed-channel row asks
   * for ("the plan is computed per channel authority"): machines pinned
   * elsewhere are scoped out at plan time and keep their own per-row action and
   * the standing reconciliation. What is fixed here is only *which* authority.
   */
  async operationChannel(serverPlacement: ServerPlacement): Promise<UpdateChannel> {
    const host =
      serverPlacement.kind === 'fleet'
        ? (await this.deps.machines()).find(
            (candidate) => candidate.id === serverPlacement.machineId,
          )
        : undefined
    return host ? await this.channelOf(host) : await this.fleetDefaultChannel()
  }

  /**
   * WHAT `/version` ADVERTISES — THE OFFER'S ONLY INPUT (POD-2212/POD-2222).
   *
   * The panel derives its whole offer from `server.target`: no target, no
   * offer, no button. That target used to be assembled at the composition root
   * as `devPublisher.publishTarget() ?? updates.target()` — and `target()`
   * defaults to `dev`, so BOTH halves asked the development authority. On an
   * installed host the publisher is disabled and the dev authority has nothing
   * to say, so `/version` carried no target and a stable installation looked
   * permanently up to date while a published release sat one fetch away.
   *
   * The live drive measured the disagreement inside one second: the operation
   * resolved stable `0.1.3` while `/version` advertised `dev+03a2892`. This is
   * that fix and only that fix — the READ asks {@link operationChannel}, the
   * same question the ACTION already asks, so the offer and the update it
   * starts can no longer name different versions.
   *
   * A source checkout's HEAD does not participate here: it is a pre-release
   * proposal until an admin builds and publishes it. Only the standing target
   * pulled from that channel's feed can become an offer.
   */
  async advertisedTarget(serverPlacement: ServerPlacement): Promise<UpdateTarget | undefined> {
    const channel = await this.operationChannel(serverPlacement)
    const raw = this.target(channel)
    return raw ? withoutArtifactCredentials(raw) : undefined
  }

  private rollout(channel: UpdateChannel): ChannelRolloutState {
    const current = this.rollouts.get(channel)
    if (current) return current
    const created = freshRollout()
    this.rollouts.set(channel, created)
    return created
  }
}
