import { createLogger, describeError } from '@podium/logger'
import type { UpdateChannel } from '@podium/model'
import type { UpdateTarget } from '@podium/protocol'
import { isProvablyNewer } from '@podium/protocol'
import { resolveUpdateFeedPolling } from '@podium/runtime/config'
import { updateFingerprint } from '@podium/runtime/machine-update'
import { TRPCError } from '@trpc/server'
import { ReleasePublicationPendingError } from './feed-errors'
import type { UpdateRecoverySnapshot } from './recovery-store'
import { type ChannelFeed, resolveReleaseTarget } from './release-target'
import { targetDaemonWireRefusal } from './wave'

const log = createLogger('server:updates')

/**
 * THE VERSION THIS SERVER BUILD OFFERS, PER CHANNEL: PROCESS STATE (POD-8192).
 *
 * A release feed answers the same for every workspace a process holds, and a source host's
 * `dev` identity is the installation's, so the published target of a channel is one fact per
 * process. What one workspace's machines did with it (their convergence rows, grants, rollouts)
 * is that workspace's, in its own {@link UpdatesService}. Each of those follows this object:
 * every change of a channel's target is handed to each follower, which applies it to its own
 * machines, so a hosted process publishes one target and keeps each workspace's fleet apart.
 */

/** What one channel's last release-target lookup produced. */
export type ChannelCheckOutcome = { status: 'ok' } | { status: 'unavailable'; reason: string }

/**
 * One channel's refresh bookkeeping — the answer to "when did this instance last
 * ask, and what did it hear?".
 *
 * Without it a boot-time failure is indistinguishable from a target that was
 * checked a minute ago and genuinely has nothing published, which is exactly the
 * state Settings has to be able to describe ("checked 2 h ago"). Spec §9.2 makes
 * the cadence part of the contract: shown, not implied.
 */
export interface ChannelCheckRecord {
  channel: UpdateChannel
  checkedAt: number
  outcome: ChannelCheckOutcome
}

/**
 * How one channel's target changed, as a follower must apply it to its own machines.
 *
 * - `published`: a different version; the channel's wave starts over.
 * - `restated`: the same update with a new descriptor (a `dev+` identity gaining its bytes);
 *   proof made for it stands, unless the descriptor itself changed.
 * - `withdrawn`: the channel can no longer advertise anything; in-flight rows end.
 * - `reapproved`: a withdrawn version offered again by a human.
 * - `confirmed`: a resolve found the standing descriptor; nothing to apply, only to say.
 */
export type TargetChange =
  | { kind: 'published' }
  | { kind: 'restated'; descriptorChanged: boolean }
  | { kind: 'withdrawn'; reason: string }
  | { kind: 'reapproved' }
  | { kind: 'confirmed' }

/** One workspace's update state, following this process's targets. */
export interface TargetFollower {
  /** Apply one change to this workspace's machines, checkpoint it, then tell its clients. */
  targetChanged(channel: UpdateChannel, change: TargetChange): Promise<void>
  /** Has this workspace a grant in flight on the channel? It holds the scheduled refresh. */
  operationActive(channel: UpdateChannel): Promise<boolean>
  /**
   * Is a durable exclusive operation of this workspace (spec §3.0's `lifecycle` group) running,
   * and which version is it delivering on this channel? Only the installation's `update` and
   * `server-move` kinds use the group, so on a process without an installation every follower
   * answers no.
   *
   * SINGLE-FLIGHT'S OTHER HALF (P6, POD-2098). Refusing a second `updates.start` is not enough:
   * a new version can be PUBLISHED mid-update by the release feed's refresh or by the
   * development publisher, and it must wait its turn rather than mutate the running wave.
   *
   * THE VERSION IS THE OTHER HALF OF "IT IS NOT A NEW VERSION" (POD-2228). A descriptor for the
   * version already published may land mid-operation, because a `dev+` identity gaining its
   * tarball is the same update acquiring its bytes. A successor process has no target in memory,
   * so asking memory alone read the publication the ADOPTED operation was waiting for as a rival
   * version, queued it and never applied it. The operation carries its target in
   * `details.target`, so it knows the answer even when this process has forgotten it.
   */
  exclusiveOperation(channel: UpdateChannel): Promise<{ active: boolean; version?: string }>
}

export interface ChannelTargetsDeps {
  now(): number
  /** Without an installation key every advertised target must use the baked release key. */
  readonly instanceSigningKey?: boolean
  /**
   * Pull one channel's target from its feed. EVERY channel, `dev` included
   * (spec §1): dev used to be excluded here because its target was pushed by
   * the publisher, and that exclusion is what made it the one channel whose
   * resolution path nothing else exercised.
   */
  resolveTarget?(channel: UpdateChannel, previous?: UpdateTarget): Promise<UpdateTarget>
  feedPollingEnabled?(): boolean
  /**
   * Does THIS server also mint targets for this channel? True for `dev` on a
   * source host, false everywhere else. See {@link ChannelTargets.resolvedMayReplace}
   * for what it decides and why it is not simply "never go backwards".
   */
  locallyPublished?(channel: UpdateChannel): boolean
  /** Overridable only so tests can exercise the forced-check window. */
  forcedCheckIntervalMs?: number
}

/** Rendering order for {@link ChannelTargets.channelChecks}; not a priority. */
export const CHANNEL_ORDER: readonly UpdateChannel[] = ['dev', 'edge', 'stable']

/**
 * How often a human-driven check may actually reach the release feed. Two
 * clients with the panel open, or one impatient person, must not turn a button
 * into a request loop; inside the window the recorded outcome is returned
 * unchanged, which is the honest answer ("this is what we know, as of then").
 */
const FORCED_CHECK_INTERVAL_MS = 30_000

/**
 * The stable token that fronts a stuck detail written by {@link
 * ChannelTargets.setTargetUnavailable} (POD-2241).
 *
 * The reason itself is free prose composed by the development publisher
 * ("Building the development bundle for dev+abc…", or a pack failure's public
 * reason), and free prose is precisely what no reader can classify: before this
 * token, a machine ended by a WITHDRAWN target read as `machine-unreachable`,
 * so the operator was sent to go and check a machine that was never the problem
 * and that had done nothing wrong.
 *
 * Only the per-machine detail is tokenized. The channel's own
 * `unavailableReason` — what Settings shows for the target — stays the bare
 * sentence, because there it is the whole answer rather than one machine's
 * verdict.
 */
export const TARGET_WITHDRAWN_TOKEN = 'update-withdrawn'

function hasHeadlessBytes(target: UpdateTarget): boolean {
  return target.artifacts.headless !== undefined
}

export class ChannelTargets {
  private readonly targets = new Map<UpdateChannel, UpdateTarget>()
  private readonly withdrawnTargets = new Map<
    UpdateChannel,
    { target: UpdateTarget; reason: string; withdrawnAt: number }
  >()
  private readonly unavailableReasons = new Map<UpdateChannel, string>()
  private readonly checks = new Map<UpdateChannel, ChannelCheckRecord>()
  /** One shared resolve per channel, for EVERY caller of `refreshTarget` (POD-2153). */
  private readonly incompleteFeeds = new Set<UpdateChannel>()
  private readonly refreshesInFlight = new Map<UpdateChannel, Promise<boolean>>()
  /** Versions published while an exclusive operation held the group (§3.2). */
  private readonly nextTargets = new Map<UpdateChannel, UpdateTarget>()
  private readonly followers = new Set<TargetFollower>()

  constructor(private readonly deps: ChannelTargetsDeps) {}

  private assertTrust(target: UpdateTarget): void {
    if (this.deps.instanceSigningKey === false && target.trust !== 'release') {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'this server offers release-trust update targets only',
      })
    }
  }

  /**
   * Seed this process from the installation's checkpoint, once, at boot.
   *
   * Only a self-hosted installation's workspace restores: it is the coordinator that replaces
   * itself halfway through a wave, and its successor must recognise the target its grants were
   * issued against. A process holding many workspaces resolves from the feed instead; one
   * workspace's row (written whenever it was last loaded) is never offered to the others.
   * A channel this process already knows (resolved, published or withdrawn) is left alone.
   */
  restore(saved: Pick<UpdateRecoverySnapshot, 'targets' | 'withdrawnTargets'>): void {
    const known = (channel: UpdateChannel) =>
      this.targets.has(channel) || this.withdrawnTargets.has(channel)
    const withdrawals = (saved.withdrawnTargets ?? []).filter(([channel]) => !known(channel))
    const targets = saved.targets.filter(([channel]) => !known(channel))
    for (const [channel, withdrawal] of withdrawals) {
      this.assertTrust(withdrawal.target)
      this.withdrawnTargets.set(channel, withdrawal)
      this.unavailableReasons.set(channel, withdrawal.reason)
    }
    for (const [channel, target] of targets) {
      this.assertTrust(target)
      this.targets.set(channel, target)
    }
  }

  /** A workspace's update state follows; the returned function stops it (at its disposal). */
  follow(follower: TargetFollower): () => void {
    this.followers.add(follower)
    return () => {
      this.followers.delete(follower)
    }
  }

  /** The checkpointed form of this process's targets, written into each workspace's row. */
  snapshot(): Pick<UpdateRecoverySnapshot, 'targets' | 'withdrawnTargets'> {
    return {
      targets: [...this.targets.entries()],
      withdrawnTargets: [...this.withdrawnTargets.entries()],
    }
  }

  /**
   * Every follower applies the change; one failing does not stop the others, and the first
   * failure is the caller's (a self-hosted server has one follower, so it fails as before).
   */
  private async announce(channel: UpdateChannel, change: TargetChange): Promise<void> {
    let failure: { error: unknown } | undefined
    for (const follower of [...this.followers]) {
      try {
        await follower.targetChanged(channel, change)
      } catch (error) {
        if (failure)
          log.warn('a workspace failed to follow a target change', { channel, err: error })
        else failure = { error }
      }
    }
    if (failure) throw failure.error
  }

  /** The immutable descriptor currently published for one authority channel. */
  target(channel: UpdateChannel = 'dev'): UpdateTarget | undefined {
    return this.targets.get(channel)
  }

  /**
   * The version published for one channel (POD-3858).
   *
   * A target IS a per-channel fact; `listMachines` resolves each machine's channel itself and
   * asks this once per channel.
   */
  targetVersionForChannel(channel: UpdateChannel): string | undefined {
    return this.target(channel)?.version
  }

  /**
   * Why one channel cannot currently advertise a target — the other half of
   * {@link targetVersionForChannel}, and `undefined` when it can.
   *
   * Note what it cannot say, and does not need to: "Machine is no longer
   * registered." A channel is not a machine, so a caller holding a channel has
   * already answered that question.
   */
  targetUnavailableReasonForChannel(channel: UpdateChannel): string | undefined {
    if (this.target(channel)) return undefined
    return (
      this.withdrawnTargets.get(channel)?.reason ??
      this.unavailableReasons.get(channel) ??
      `${channel} target has not been resolved by this coordinator.`
    )
  }

  /**
   * Retract a channel's target and say why, in words a client may see.
   *
   * Withdrawing is the point: a `dev` target for an older commit must not keep
   * being served once this HEAD cannot produce one, or the fleet converges on a
   * version that no longer describes the source server. Machines already
   * converged are untouched — this removes the offer, it does not roll anything
   * back.
   */
  async setTargetUnavailable(channel: UpdateChannel, reason: string): Promise<void> {
    this.unavailableReasons.set(channel, reason)
    this.targets.delete(channel)
    // A queued version on a channel that can no longer advertise anything is not
    // waiting its turn, it is stale. Publishing it later would offer an update
    // this coordinator has just said it cannot produce.
    this.nextTargets.delete(channel)
    await this.announce(channel, { kind: 'withdrawn', reason })
  }

  /** Failed versions stay withdrawn until replaced or explicitly reapproved. */
  async withdrawFailedTarget(
    channel: UpdateChannel,
    target: UpdateTarget,
    reason: string,
  ): Promise<void> {
    const detail = `${TARGET_WITHDRAWN_TOKEN}: Target ${target.version} withdrawn. ${reason}`
    this.withdrawnTargets.set(channel, { target, reason: detail, withdrawnAt: this.deps.now() })
    await this.setTargetUnavailable(channel, detail)
  }

  /** Retained for drift reporting only; this descriptor is not an offer or grant. */
  withdrawnTarget(channel: UpdateChannel): UpdateTarget | undefined {
    return this.withdrawnTargets.get(channel)?.target
  }

  /** Called only by the human operation-start mutation, never by feed refresh. */
  async reapproveTarget(channel: UpdateChannel): Promise<void> {
    const withdrawal = this.withdrawnTargets.get(channel)
    if (!withdrawal) return
    const offered = await this.deps.resolveTarget?.(channel)
    if (offered?.version !== withdrawal.target.version) return
    this.assertTrust(offered)
    // A publication or another withdrawal may have arrived while resolving.
    if (this.withdrawnTargets.get(channel) !== withdrawal) return
    this.withdrawnTargets.delete(channel)
    // Preserve terminal rows for this exact target. A new target clears them.
    this.targets.set(channel, offered)
    this.unavailableReasons.delete(channel)
    await this.announce(channel, { kind: 'reapproved' })
  }

  setTarget(channel: UpdateChannel, target: UpdateTarget): Promise<void>
  /** Compatibility form for fixtures and the existing development publisher. */
  setTarget(target: UpdateTarget): Promise<void>
  async setTarget(
    channelOrTarget: UpdateChannel | UpdateTarget,
    maybeTarget?: UpdateTarget,
  ): Promise<void> {
    const { channel, target } = this.refuseUnusable(channelOrTarget, maybeTarget)
    await this.setTargetResolved(channel, target, { active: false })
  }

  /**
   * A producer's publication (the release feed's refresh, the development publisher): it waits
   * its turn while an exclusive operation holds the group ({@link TargetFollower.exclusiveOperation}).
   */
  async setTargetFromProducer(channel: UpdateChannel, target: UpdateTarget): Promise<void>
  async setTargetFromProducer(target: UpdateTarget): Promise<void>
  async setTargetFromProducer(
    channelOrTarget: UpdateChannel | UpdateTarget,
    maybeTarget?: UpdateTarget,
  ): Promise<void> {
    const { channel, target } = this.refuseUnusable(channelOrTarget, maybeTarget)
    let active = false
    let version: string | undefined
    for (const follower of [...this.followers]) {
      const operation = await follower.exclusiveOperation(channel)
      active ||= operation.active
      version ??= operation.version
    }
    await this.setTargetResolved(channel, target, {
      active,
      ...(version !== undefined ? { version } : {}),
    })
  }

  private refuseUnusable(
    channelOrTarget: UpdateChannel | UpdateTarget,
    maybeTarget?: UpdateTarget,
  ): { channel: UpdateChannel; target: UpdateTarget } {
    const channel = typeof channelOrTarget === 'string' ? channelOrTarget : 'dev'
    const target = typeof channelOrTarget === 'string' ? maybeTarget : channelOrTarget
    if (!target)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: `missing ${channel} update target`,
      })
    const wireRefusal = targetDaemonWireRefusal(target)
    if (wireRefusal) {
      this.unavailableReasons.set(channel, wireRefusal)
      this.recordCheck(channel, { status: 'unavailable', reason: wireRefusal })
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: wireRefusal })
    }
    return { channel, target }
  }

  private async setTargetResolved(
    channel: UpdateChannel,
    target: UpdateTarget,
    operation: { active: boolean; version?: string },
  ): Promise<void> {
    this.assertTrust(target)
    const withdrawal = this.withdrawnTargets.get(channel)
    if (withdrawal?.target.version === target.version) return
    // Re-publishing the same label replaces its artifact descriptor without
    // invalidating the proof already made for that target: a dev+ identity
    // gaining its packed tarball is the SAME update acquiring its bytes it is
    // about to deliver, and the running operation is waiting for exactly that.
    //
    // TWO WITNESSES, because after a restart only the second one exists
    // (POD-2228): the version this coordinator has published, and the version
    // the running operation is delivering. A successor's `targets` map is empty,
    // so asking memory alone made the adopted operation's own package look like
    // a rival publication - queued, never applied, and blocking the channel.
    //
    // WHAT IS GONE (POD-2098, spec section 3.2/10.2): this used to also `tick()` an
    // authorized wave from here, which made publishing a descriptor a way to
    // start granting. Sequencing is the operation's job now.
    if (this.isSameUpdate(channel, target.version, operation.version)) {
      const standing = this.targets.get(channel)
      if (standing && hasHeadlessBytes(standing) && !hasHeadlessBytes(target)) return
      this.withdrawnTargets.delete(channel)
      this.unavailableReasons.delete(channel)
      const descriptorChanged =
        standing !== undefined && updateFingerprint(standing) !== updateFingerprint(target)
      this.targets.set(channel, target)
      await this.announce(channel, { kind: 'restated', descriptorChanged })
      return
    }

    if (operation.active) {
      this.nextTargets.set(channel, target)
      return
    }

    this.withdrawnTargets.delete(channel)
    this.unavailableReasons.delete(channel)
    this.targets.set(channel, target)
    await this.announce(channel, { kind: 'published' })
  }

  /**
   * Is this arriving version the update already under way on this channel —
   * rather than a rival publication? See {@link TargetFollower.exclusiveOperation}.
   */
  private isSameUpdate(
    channel: UpdateChannel,
    version: string,
    exclusiveVersion?: string,
  ): boolean {
    if (this.targets.get(channel)?.version === version) return true
    return exclusiveVersion === version
  }

  /**
   * The version waiting its turn on this channel, if one was published while an
   * operation held the group. Read by the fleet model and by the panel: "0.4.4
   * will be offered when this update finishes" is a true sentence the old design
   * had no way to say.
   */
  nextTarget(channel: UpdateChannel): UpdateTarget | undefined {
    return this.nextTargets.get(channel)
  }

  /**
   * Publish everything that was queued — called on an operation's TERMINAL
   * transition, whatever the outcome.
   *
   * It re-creates the OFFER, not an operation (§3.2). The human decision that
   * started the finished operation was about the version that operation carried;
   * it is not consent to install whatever landed while it ran.
   */
  async publishNextTargets(): Promise<UpdateChannel[]> {
    const published: UpdateChannel[] = []
    for (const [channel, target] of [...this.nextTargets]) {
      this.nextTargets.delete(channel)
      // Guarded, not asserted: if something else already moved this channel
      // onto that version, re-applying it would reset a wave for no reason.
      if (this.targets.get(channel)?.version === target.version) continue
      await this.setTargetResolved(channel, target, { active: false })
      published.push(channel)
    }
    return published
  }

  /**
   * Refresh one selected authority without turning a failed lookup into a stale grant.
   *
   * SINGLE-FLIGHT PER CHANNEL, and it lives HERE rather than at any call site
   * (POD-2153). Every production caller — the boot resolve and the periodic tick,
   * a channel change, the fleet handlers, the `machine.update` effect, the forced
   * check — reaches this method, in this process, for every workspace it holds.
   *
   * The duplicate feed request is the lesser half. The greater half is that every
   * one of these paths ends in {@link setTarget}, which is last-writer-wins by
   * COMPLETION order, not request order: a slow resolve that started first can
   * land after a fresh one and overwrite a newer target with a staler one. Sharing
   * one promise per channel removes the overlap that makes the ordering question
   * exist at all, so the guard cannot be reintroduced by adding another caller.
   */
  async refreshTargetForPolling(channel: UpdateChannel): Promise<boolean | 'incomplete'> {
    const ok = await this.refreshTarget(channel)
    return ok ? true : this.incompleteFeeds.has(channel) ? 'incomplete' : false
  }

  async refreshTarget(channel: UpdateChannel): Promise<boolean> {
    const inFlight = this.refreshesInFlight.get(channel)
    if (inFlight) return inFlight

    const refresh = this.resolveIntoTarget(channel).finally(() => {
      // Identity-checked so a slot re-taken by a later caller is never deleted by
      // an earlier one settling; `finally` also covers the failure path, or one
      // unreachable second would pin the channel shut for the life of the process.
      if (this.refreshesInFlight.get(channel) === refresh) {
        this.refreshesInFlight.delete(channel)
      }
    })
    this.refreshesInFlight.set(channel, refresh)
    return refresh
  }

  /**
   * MAY A FRESHLY PULLED TARGET REPLACE THE STANDING ONE?
   *
   * Normally yes, unconditionally, and that is load bearing: the server is
   * authority, so a channel that moves BACKWARDS — a bad release withdrawn, an
   * edge tag repointed — must be able to roll the fleet back. A resolver that
   * only ever moved forward would make rollback structurally impossible, which
   * is the same reasoning `planConvergence` is built on.
   *
   * THE ONE EXCEPTION IS A CHANNEL THIS SERVER ALSO PUBLISHES INTO. On a source
   * host, `dev` has two producers for the length of this transition: the feed
   * (what has been RELEASED) and the local publisher's identity (what this
   * checkout IS, spec §6 step 1, until POD-2507 turns it into a release
   * proposal). When HEAD moves without a release they disagree, and they
   * disagree in a knowable direction — the identity is a mint on the same
   * lineage, so it is PROVABLY newer. Letting the daily refresh pull the last
   * release over it would walk the read model back to a previous commit every
   * time the tick fired, which is exactly what `devIdentityTarget`'s "never
   * advertise an older commit's" rule existed to prevent.
   *
   * So: never regress a channel whose targets this server also mints. Rollback
   * on such a channel is not lost — it is the publisher's to perform, by
   * publishing the version it wants, which is the only actor that could know.
   *
   * THE PREDICATE ASKS ABOUT THE CANDIDATE, NOT ABOUT THE STANDING TARGET, and
   * that direction is the whole fail-closed posture. `isProvablyNewer` answers
   * false for two different situations — behind, and UNORDERABLE — so asking
   * "is the standing one newer?" and inverting would ACCEPT an unorderable
   * answer, which is a feed that has been hand-edited or corrupted saying
   * something this server cannot reason about. Asking "is the candidate
   * provably newer?" holds in both cases, which is the conservative reading of
   * not knowing. (Written the other way round first; the unorderable arm below
   * is what caught it.)
   */
  private resolvedMayReplace(channel: UpdateChannel, resolved: UpdateTarget): boolean {
    if (this.deps.locallyPublished?.(channel) !== true) return true
    const standing = this.target(channel)
    if (!standing || standing.version === resolved.version) return true
    return isProvablyNewer(resolved.version, standing.version)
  }

  /** True only when this attempt resolved a complete, current target. */
  private async resolveIntoTarget(channel: UpdateChannel): Promise<boolean> {
    // NO SPECIAL CASE FOR `dev` ANY MORE (spec §1). It used to branch here and
    // merely REPORT on whatever the publisher had pushed, because there was no
    // dev feed to ask. There is one now, so every channel takes the same three
    // lines below — which is the point of the convergence: the resolve path
    // production uses is exercised many times a day rather than at release.
    this.incompleteFeeds.delete(channel)
    if (this.deps.feedPollingEnabled?.() === false && !this.deps.locallyPublished?.(channel)) {
      const reason = 'Release feed polling is disabled for this instance.'
      if (!this.target(channel)) this.unavailableReasons.set(channel, reason)
      this.recordCheck(channel, { status: 'unavailable', reason })
      return false
    }
    if (!this.deps.resolveTarget) {
      const reason = `${channel} target resolver is not configured.`
      this.unavailableReasons.set(channel, reason)
      this.recordCheck(channel, { status: 'unavailable', reason })
      return false
    }
    try {
      const previous = this.target(channel)
      const resolved = previous
        ? await this.deps.resolveTarget(channel, previous)
        : await this.deps.resolveTarget(channel)
      // An unchanged advertisement has no publication or recovery work to do.
      if (
        previous &&
        previous.version === resolved.version &&
        updateFingerprint(previous) === updateFingerprint(resolved)
      ) {
        this.unavailableReasons.delete(channel)
        this.recordCheck(channel, { status: 'ok' })
        // Adoption can restore this descriptor before a participant comes
        // online. Observers still need the resolved fleet fact even when the
        // descriptor itself requires no publication or recovery write.
        await this.announce(channel, { kind: 'confirmed' })
        return true
      }
      // setTarget clears any recorded unavailable reason, which is what stops a
      // failed boot-time resolve from being pinned as the eternal truth for the
      // life of the process.
      if (this.resolvedMayReplace(channel, resolved))
        await this.setTargetFromProducer(channel, resolved)
      this.recordCheck(channel, { status: 'ok' })
      return true
    } catch (error) {
      if (error instanceof ReleasePublicationPendingError) this.incompleteFeeds.add(channel)
      const reason = describeError(error)
      // The reason shown to clients describes the ABSENCE of a target, so a
      // failed lookup that leaves a previously-good target standing must not
      // manufacture one. The CHECK still failed, and says so — those are two
      // different questions and this is where they stopped being one.
      if (!this.target(channel)) this.unavailableReasons.set(channel, reason)
      this.recordCheck(channel, { status: 'unavailable', reason })
      return false
    }
  }

  /**
   * Refresh these channels at human request, at most once per channel per
   * {@link FORCED_CHECK_INTERVAL_MS} for the whole process.
   *
   * Inside the window the recorded outcome comes back unchanged rather than an
   * error or a silent no-op: the caller asked "what is the state of things", and
   * a thirty-second-old answer is a true answer to that question.
   */
  async check(channels: readonly UpdateChannel[]): Promise<ChannelCheckRecord[]> {
    const window = this.deps.forcedCheckIntervalMs ?? FORCED_CHECK_INTERVAL_MS
    const results: ChannelCheckRecord[] = []
    for (const channel of channels) {
      const cached = this.checks.get(channel)
      if (cached && this.deps.now() - cached.checkedAt < window) {
        results.push(cached)
        continue
      }
      // Plain `refreshTarget`: the coalescing is the method's own, so a forced
      // check shares one resolve with a boot, a tick or a fleet handler — not just
      // with another forced check. The rate window above is untouched and remains
      // the user-facing semantic: inside it, the recorded outcome comes straight back.
      await this.refreshTarget(channel)
      const record = this.checks.get(channel)
      if (record) results.push(record)
    }
    return results
  }

  /** Per-channel refresh bookkeeping, for the fleet read model. */
  channelChecks(): ChannelCheckRecord[] {
    return CHANNEL_ORDER.map((channel): ChannelCheckRecord | undefined => {
      const withdrawal = this.withdrawnTargets.get(channel)
      return withdrawal
        ? {
            channel,
            checkedAt: withdrawal.withdrawnAt,
            outcome: { status: 'unavailable', reason: withdrawal.reason },
          }
        : this.checks.get(channel)
    }).filter((record): record is ChannelCheckRecord => record !== undefined)
  }

  /**
   * Is a convergence wave in flight on this channel in any workspace of this process?
   *
   * The scheduled refresh asks before it re-resolves: replacing a target under a
   * machine that is mid-download would strand its grant against a descriptor the
   * coordinator no longer publishes (a new version clears the pending records for
   * the channel). A skipped tick costs at most one day of staleness; a yanked
   * target costs the update.
   */
  async operationActive(channel: UpdateChannel): Promise<boolean> {
    for (const follower of [...this.followers]) {
      if (await follower.operationActive(channel)) return true
    }
    return false
  }

  private recordCheck(channel: UpdateChannel, outcome: ChannelCheckOutcome): void {
    this.checks.set(channel, { channel, checkedAt: this.deps.now(), outcome })
  }
}

/**
 * THE PROCESS'S TARGETS, RESOLVED FROM THE RELEASE FEED: one per server process, opened where the
 * process starts (`startServer`), or by a registry built alone (tests, scripts) for itself.
 */
export function openChannelTargets(deps: {
  now(): number
  readonly instanceSigningKey?: boolean
  /**
   * The installation's own `dev` feed, read PER RESOLVE: none on a process without an
   * installation, none on an installed server that publishes nothing.
   */
  devChannelFeed(): ChannelFeed | undefined
}): ChannelTargets {
  return new ChannelTargets({
    now: deps.now,
    ...(deps.instanceSigningKey === undefined
      ? {}
      : { instanceSigningKey: deps.instanceSigningKey }),
    // An operator setting (environment, then config.json): the process's, read per call.
    feedPollingEnabled: () => resolveUpdateFeedPolling(),
    // EVERY channel through one resolver (spec §1). `dev` needs this
    // installation's own feed descriptor, which only the composition root can
    // state; without one the resolver refuses `dev` by name rather than
    // resolving something else.
    resolveTarget: async (channel, previous) =>
      await resolveReleaseTarget(channel, {
        ...(previous ? { previous } : {}),
        ...(channel === 'dev' ? { feed: deps.devChannelFeed() } : {}),
      }),
    // `dev` on a source host is the one channel this server both PUBLISHES
    // into and PULLS from, so a refresh must not walk its own newer identity
    // back to the last release. Asked per call, because a server becomes a
    // publisher (or stops being one) only across a restart but the fleet's
    // registration does not.
    locallyPublished: (channel) => channel === 'dev' && deps.devChannelFeed() !== undefined,
  })
}
