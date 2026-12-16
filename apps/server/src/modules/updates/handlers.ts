import { createLogger } from '@podium/logger'
import { asMachineId, type MachineId, mintDeviceId, type UpdateChannel } from '@podium/model'
import type { ConvergenceState, MobileWebIdentity, Operation } from '@podium/protocol'
import { buildsDiffer, isProvablyNewer, targetPlatforms } from '@podium/protocol'
import { stateDir } from '@podium/runtime/config'
import { TRPCError } from '@trpc/server'
import { serverBuildSourceDigest, serverBuildVersion } from '../../build-version'
import { attributionOf, type CommandPrincipal } from '../../command-principal'
import { SELF_HOSTED_CAPABILITIES } from '../../server-mode'
import type { EffectRow } from '../../store/effects'
import type { Context } from '../../trpc'
import type { UpdateBackupStore } from '../../update-backup-control'
import { type FamilyState, familyState } from '../derived-family'
import { awaitEffect } from '../effects/await'
import { localRefreshOf } from '../local-refresh'
import type { OperationsModule } from '../operations'
import {
  linkedOperationId,
  type OperationStartPlan,
  operationIdForEffect,
} from '../operations/effects'
import {
  NOT_AVAILABLE_ON_THIS_SERVER,
  SELF_HOSTED_ONLY_MESSAGE,
} from '../operations/instance-effect-kinds'
import { LIFECYCLE_EXCLUSION_GROUP } from '../operations/lifecycle'
import { legacyTransferInProgress } from '../server-transfer/journal'
import { refusalAsTrpcError, submitFromRoute } from '../sync-write/route-adapter'
import type { ChannelCheckRecord } from './channel-targets'
import { UPDATE_EFFECT_KIND, updateEffectTarget } from './effect-target'
import type { PrepareCoordinatorUpdate } from './installed-restart'
import {
  fleetCanTakeTargetNow,
  planInputFrom,
  planUpdateOperation,
  UPDATE_OPERATION_KIND,
  UPDATE_STEP_MACHINES,
  type UpdateOperationContext,
  type UpdatePlanInput,
  type UpdateSurface,
} from './operation'
import { ReleaseApprovalRefusal } from './release-approval'
import type { ServerPlacement, UpdatesService } from './service'
import type { UpdateRollout } from './update-rollout'
import {
  isPackagedRolloutTarget,
  machineCanTakeTargetPlatform,
  machineCanUseTargetTrust,
  machineNeedsUpdate,
  type WaveMachine,
} from './wave'

const log = createLogger('server:updates')

export function serverPlacementOf(request: {
  serverPlacement?: Context['serverPlacement']
}): ServerPlacement {
  if (!request.serverPlacement) throw new Error('Server placement is not configured for updates')
  return request.serverPlacement
}

const IN_FLIGHT: ReadonlySet<ConvergenceState> = new Set(['granted', 'downloading', 'restarting'])
const FAILED: ReadonlySet<ConvergenceState> = new Set(['rejected', 'stuck'])

/**
 * ASKED, NOT ASSUMED (POD-2100). This used to default an unpinned machine to
 * `dev` on its own, so a machine the grant path resolved to the fleet default
 * could still be counted into the authority wave the dialog reports on.
 * `channelOf` is now the single resolution site for everyone.
 */
async function isOnChannel(
  updates: UpdatesService,
  machine: WaveMachine,
  channel: UpdateChannel,
): Promise<boolean> {
  return (await updates.channelOf(machine)) === channel
}

/**
 * ONE WEBSITE, TWO DISTS (POD-1980).
 *
 * `podium-web` builds the desktop shell and the phone export in one run, and
 * `artifacts.web.digest` names one commit for both. So the website has an
 * identity only when both halves agree on it — otherwise a phone left on last
 * week's export reads as current because the desktop half is fresh.
 *
 * Answering `undefined` while the phone lags is what makes "is the website
 * behind" one question with one answer. It is deliberately NOT what the dest
 * tarball gate waits on: that gate protects the bytes it packs, and it packs
 * `apps/web/dist` only. Comparing the phone against the desktop rather than
 * against the expected commit is deliberate and equivalent — a desktop half that
 * is itself behind already fails the caller's `=== expected`.
 *
 * An ABSENT phone dist is not behind: an installation that never exported one
 * has nothing to rebuild, and reading its silence as staleness would leave
 * Update offering work forever.
 */
export function websiteDigestReader(
  readDesktop: (() => string | undefined) | undefined,
  readPhone: (() => MobileWebIdentity) | undefined,
): (() => string | undefined) | undefined {
  if (!readDesktop) return undefined
  if (!readPhone) return readDesktop
  return () => {
    const desktop = readDesktop()
    if (desktop === undefined) return undefined
    const phone = readPhone()
    return phone.present && phone.digest !== desktop ? undefined : desktop
  }
}

export interface UpdateFleetMachine {
  id: MachineId
  name?: string
  version: string
  state: ConvergenceState
  online: boolean
  busy: boolean
  detail?: string
  reason?: WaveMachine['reason']
}

export interface UpdateFleetBlocker {
  id: MachineId
  name?: string
  reason: 'legacy-instance-trust'
}

export interface UpdateFleetSnapshot {
  /** Running coordinator version; additive so an older web bundle can ignore it. */
  appVersion?: string
  /** Running coordinator source identity; authoritative when comparing build labels. */
  sourceDigest?: string
  /** Served desktop-web checkout identity. A digest is comparison evidence, not display copy. */
  servedWebDigest?: string
  /** Served phone bundle identity, absent when this installation has no phone export. */
  servedMobileWeb?: MobileWebIdentity
  targetVersion: string | null
  total: number
  behind: number
  converging: number
  failed: number
  /** Machines that are behind but cannot safely join this wave without host-local repair. */
  blocked?: number
  /** Kept separate from the grantable machine set: visible, but never authorized. */
  blockers?: UpdateFleetBlocker[]
  preparation?: {
    webReady: boolean
    bundleReady: boolean
    failureDetail?: string
  }
  machines: UpdateFleetMachine[]
  /**
   * Every registered machine, whatever its channel. `machines` above is the
   * dev-authority wave the global dialog accounts for; Settings needs one row
   * per machine so an edge/stable row can show its own convergence.
   */
  allMachines: UpdateFleetMachine[]
  /**
   * When each channel in use was last checked and what came back (POD-2100).
   * ADDITIVE and tolerant of absence per the frozen-contract law (spec P8): an
   * old bundle rendering a new server ignores it, and a channel that has never
   * been checked has no entry rather than a fabricated one.
   */
  channelChecks: ChannelCheckRecord[]
  /** Whether the server would accept the update action represented by this snapshot. */
  startability?: UpdateStartability
  /**
   * The durable operation currently converging this fleet, if one is (POD-2098).
   *
   * ADDITIVE, and deliberately only an id: this payload is the OLD read model
   * and it stays exactly as it was, so the current dialog and Settings do not
   * change. The id is the thread from here to `operations.active`, which the
   * update panel picks up in its own issue. An old bundle ignores it (P8).
   */
  operationId?: string
  operation?: { id: string; failureReason?: string }
  /**
   * A version published while the operation ran, waiting its turn (§3.2). Shown
   * so "0.4.4 arrived and will be offered when this finishes" is sayable rather
   * than a target that silently changes underneath the panel.
   */
  nextTargetVersion?: string
}

/**
 * SCOPED TO THE OPERATION'S AUTHORITY, WHICH IS THE HOST'S (POD-2222/POD-2212).
 *
 * This was dev-scoped, and that was POD-2100's decision with a stated reason:
 * edge and stable machines carry their own per-row targets, so comparing them
 * against the DEV target would invent behind places the global action could not
 * grant. The reason was right; its premise expired. POD-2189 made the global
 * action's authority the HOST's own channel, and this read model was not moved
 * with it — so on a stable installation the offer and the action stopped
 * describing the same wave. `targetVersion` was null and `total`/`behind` were
 * zero while a published stable release sat one fetch away, which is why a
 * stable installation was never OFFERED an update at all.
 *
 * The widening is exactly one channel wide, and the invariant it preserves is
 * the one POD-2100 was protecting: the set counted here is the set
 * `updates.start` would grant, because both ask
 * {@link UpdatesService.operationChannel}. Machines pinned elsewhere are still
 * left out of these counts and still keep their own per-row target, action and
 * standing reconciliation — they remain in `allMachines`, which is where
 * Settings renders them.
 */
export async function fleetSnapshot(
  updates: UpdatesService,
  serverPlacement: ServerPlacement,
): Promise<UpdateFleetSnapshot> {
  const channel = await updates.operationChannel(serverPlacement)
  const allMachines = (await updates.fleet()).map((machine) => ({
    ...machine,
    id: asMachineId(machine.id),
  }))
  // `allMachines` remains the complete Settings inventory. The operation-facing
  // projection is narrower: a source checkout has no packaged install to swap.
  // Only the explicit source fact excludes; old/unknown reports stay visible.
  const target = updates.target(channel)
  /**
   * …AND NOT A MACHINE THIS RELEASE CONTAINS NOTHING FOR (POD-2783).
   *
   * The invariant above is that this set is the set `updates.start` would
   * grant. A release's platform list is fixed when it is minted, from the fleet
   * that existed at that instant, so a machine that enrolled afterwards is not
   * in it and never will be — the plan defers it, and counting it `behind` here
   * is what put a button in front of a human whose Mac could never take the
   * bytes behind it. The refusal they then got was correct; the offer was not.
   *
   * It stays in `allMachines`, which is the Settings inventory — the same split
   * a source checkout gets. This is about what may be OFFERED.
   */
  // Each machine's channel, asked once: the offer and the blockers below count the same set.
  const onChannel = new Set<string>()
  for (const machine of allMachines)
    if (await isOnChannel(updates, machine, channel)) onChannel.add(machine.id)
  const machines = allMachines.filter(
    (machine) =>
      onChannel.has(machine.id) &&
      isPackagedRolloutTarget(machine) &&
      (target === undefined ||
        ((machine.version === target.version || machineNeedsUpdate(machine, target.version)) &&
          machineCanUseTargetTrust(machine, target.trust) &&
          machineCanTakeTargetPlatform(machine, targetPlatforms(target)))),
  )
  const targetVersion = target?.version
  const blockers: UpdateFleetBlocker[] =
    target?.trust === 'instance' && targetVersion !== undefined
      ? allMachines
          .filter(
            (machine) =>
              onChannel.has(machine.id) &&
              isPackagedRolloutTarget(machine) &&
              machineNeedsUpdate(machine, targetVersion) &&
              !machineCanUseTargetTrust(machine, target.trust),
          )
          .map((machine) => ({
            id: machine.id,
            ...(machine.name ? { name: machine.name } : {}),
            reason: 'legacy-instance-trust' as const,
          }))
      : []
  // PER MACHINE, not per target (POD-2195): a fleet that can take git delivery
  // is converging on a bare `dev+<sha>` identity right now, and zeroing its live
  // counts for the want of a tarball nobody is waiting for made Settings say
  // nothing was happening while a machine fetched.
  const grantable = target !== undefined && fleetCanTakeTargetNow(target, machines)
  const behind = targetVersion
    ? machines.filter((machine) => machineNeedsUpdate(machine, targetVersion)).length
    : 0

  return {
    targetVersion: targetVersion ?? null,
    total: machines.length,
    behind,
    converging: grantable ? machines.filter((machine) => IN_FLIGHT.has(machine.state)).length : 0,
    failed: grantable ? machines.filter((machine) => FAILED.has(machine.state)).length : 0,
    blocked: blockers.length,
    blockers,
    machines,
    allMachines,
    channelChecks: updates.targets.channelChecks(),
  }
}

/**
 * THE UPDATE OPERATION'S CONTEXT, assembled from the request (POD-2098).
 *
 * Deliberately built here rather than at composition time: half of it (the
 * publisher, the redeploy request, the served stamps) is optional plumbing the
 * tRPC context already carries, and the OTHER half — `report` — needs the
 * engine, which is what turns a runner's "I handed this out" into a persisted
 * transition. Boot assembles the same shape from the same pieces (`server.ts`),
 * which is the point of it being a plain object and not a service.
 */
export function updateOperationContext(input: {
  updates: UpdatesService
  operations: OperationsModule
  channel: UpdateChannel
  appVersion: () => string
  sourceDigest?: () => string | undefined
  serverInstallKind?: 'installed' | 'source'
  serverPlacement: ServerPlacement
  desktopSupervised?: boolean
  surface?: UpdateSurface
  onlyMachines?: readonly string[]
  retryOf?: string
  servedWebDigest?: () => string | undefined
  servedMobileWeb?: () => MobileWebIdentity
  prepareCoordinatorUpdate?: PrepareCoordinatorUpdate
  preflightDatabaseBackup: NonNullable<UpdateOperationContext['preflightDatabaseBackup']>
  seedDatabaseBackup?: UpdateOperationContext['seedDatabaseBackup']
  discardDatabaseBackupSeed?: UpdateOperationContext['discardDatabaseBackupSeed']
  latestDatabaseSnapshot?: UpdateOperationContext['latestDatabaseSnapshot']
  legacyTransferActive?: () => boolean
  requestCoordinatorRestart?: () => void | Promise<void>
  requestWebRebuild?: () => void
  requestDestBundle?: () => Promise<unknown>
  preparation?: () => {
    webReady: boolean
    bundleReady: boolean
    failureDetail?: string
  }
}): UpdateOperationContext {
  // ONE WEBSITE, TWO DISTS: the operation's `web` step is about the WEBSITE, so
  // it reads the same combined answer the old path did (POD-1980).
  const website = websiteDigestReader(input.servedWebDigest, input.servedMobileWeb)
  return {
    updates: input.updates,
    channel: input.channel,
    appVersion: input.appVersion,
    ...(input.sourceDigest ? { sourceDigest: input.sourceDigest } : {}),
    ...(input.serverInstallKind ? { serverInstallKind: input.serverInstallKind } : {}),
    serverPlacement: input.serverPlacement,
    ...(input.desktopSupervised ? { desktopSupervised: true } : {}),
    ...(input.surface ? { surface: input.surface } : {}),
    ...(input.onlyMachines ? { onlyMachines: input.onlyMachines } : {}),
    ...(input.retryOf ? { retryOf: input.retryOf } : {}),
    ...(website ? { servedWebDigest: website } : {}),
    ...(input.prepareCoordinatorUpdate
      ? { prepareCoordinatorUpdate: input.prepareCoordinatorUpdate }
      : {}),
    preflightDatabaseBackup: input.preflightDatabaseBackup,
    ...(input.seedDatabaseBackup ? { seedDatabaseBackup: input.seedDatabaseBackup } : {}),
    ...(input.discardDatabaseBackupSeed
      ? { discardDatabaseBackupSeed: input.discardDatabaseBackupSeed }
      : {}),
    ...(input.latestDatabaseSnapshot
      ? { latestDatabaseSnapshot: input.latestDatabaseSnapshot }
      : {}),
    ...(input.legacyTransferActive ? { legacyTransferActive: input.legacyTransferActive } : {}),
    // `…Locked`, and AWAITED: a runner is invoked from inside the operation's
    // chain, so queueing here would be waiting for ourselves — and the server
    // step has to have its preflight receipt durable before it asks this process to
    // restart, which is the one thing this port exists for.
    recordOperationDetails: async (operationId, patch) => {
      await input.operations.engine.recordDetailsLocked(operationId, patch)
    },
    ...(input.requestCoordinatorRestart
      ? { requestCoordinatorRestart: input.requestCoordinatorRestart }
      : {}),
    ...(input.requestWebRebuild ? { requestWebRebuild: input.requestWebRebuild } : {}),
    ...(input.requestDestBundle ? { requestDestBundle: input.requestDestBundle } : {}),
    ...(input.preparation ? { preparation: input.preparation } : {}),
    report: (operationId, stepId, patch) => {
      void input.operations.engine.recordProgress(operationId, stepId, patch)
    },
    // The other half of the same seam (POD-2173): `report` is how a watcher
    // says something, and this is how it learns to stop.
    stepActive: async (operationId, stepId) =>
      await input.operations.engine.watching(operationId, stepId),
  }
}

/**
 * WHAT AN UPDATE NEEDS FROM THE SERVER IT RUNS IN (POD-6358): the modules, the
 * database's backup hooks and the process's own ports (publisher, restart
 * request, served stamps). A request carries them on its tRPC context; the
 * update effect's executor gets them from the route that created its record,
 * or from the server's boot (`server.ts`), so a record from any client can run.
 */
export interface UpdateStartPorts {
  readonly updates: UpdatesService
  readonly operations: OperationsModule
  readonly store: UpdateBackupStore
  readonly serverPlacement: ServerPlacement
  readonly serverInstallKind?: Context['serverInstallKind']
  readonly desktopSupervised?: boolean
  readonly servedWebDigest?: Context['servedWebDigest']
  readonly servedMobileWeb?: Context['servedMobileWeb']
  readonly prepareCoordinatorUpdate?: Context['prepareCoordinatorUpdate']
  readonly requestCoordinatorRestart?: Context['requestCoordinatorRestart']
  readonly requestWebRebuild?: Context['requestWebRebuild']
  readonly requestDestBundle?: Context['requestDestBundle']
  readonly updatePreparation?: Context['updatePreparation']
}

/** A request's update ports, read off family state. */
export function updateStartPortsOfState(state: FamilyState): UpdateStartPorts {
  const rollout = updateRolloutOf(state)
  return {
    updates: rollout.updates,
    operations: rollout.operations,
    store: state.updateBackup ?? state.store,
    serverPlacement: serverPlacementOf(state),
    ...(state.serverInstallKind ? { serverInstallKind: state.serverInstallKind } : {}),
    ...(state.desktopSupervised ? { desktopSupervised: true } : {}),
    ...(state.servedWebDigest ? { servedWebDigest: state.servedWebDigest } : {}),
    ...(state.servedMobileWeb ? { servedMobileWeb: state.servedMobileWeb } : {}),
    ...(state.prepareCoordinatorUpdate
      ? { prepareCoordinatorUpdate: state.prepareCoordinatorUpdate }
      : {}),
    ...(state.requestCoordinatorRestart
      ? { requestCoordinatorRestart: state.requestCoordinatorRestart }
      : {}),
    ...(state.requestWebRebuild ? { requestWebRebuild: state.requestWebRebuild } : {}),
    ...(state.requestDestBundle ? { requestDestBundle: state.requestDestBundle } : {}),
    ...(state.updatePreparation ? { updatePreparation: state.updatePreparation } : {}),
  }
}

/** A request's update ports, read off its tRPC context. */
export function updateStartPortsOf(ctx: Context): UpdateStartPorts {
  return updateStartPortsOfState(familyState(ctx))
}

async function contextFor(
  state: FamilyState,
  extra: {
    onlyMachines?: readonly string[]
    retryOf?: string
    surface?: UpdateSurface
  } = {},
  options: { includeDatabaseSnapshot?: boolean } = {},
): Promise<UpdateOperationContext> {
  return await contextFromPorts(updateStartPortsOfState(state), extra, options)
}

async function contextFromPorts(
  ports: UpdateStartPorts,
  extra: {
    onlyMachines?: readonly string[]
    retryOf?: string
    surface?: UpdateSurface
  } = {},
  options: { includeDatabaseSnapshot?: boolean } = {},
): Promise<UpdateOperationContext> {
  return updateOperationContext({
    updates: ports.updates,
    operations: ports.operations,
    // THE HOST'S OWN CHANNEL, not the literal `'dev'` this used to write
    // (POD-2189): on a shipped installation every machine resolves to `stable`,
    // so a hardcoded dev authority meant `planInputFrom` threw and the fleet got
    // no operation at all. A machine pinned elsewhere still keeps its own
    // per-row action (POD-2100).
    channel: await ports.updates.operationChannel(ports.serverPlacement),
    appVersion: serverBuildVersion,
    sourceDigest: serverBuildSourceDigest,
    ...(ports.serverInstallKind ? { serverInstallKind: ports.serverInstallKind } : {}),
    serverPlacement: ports.serverPlacement,
    ...(ports.desktopSupervised ? { desktopSupervised: true } : {}),
    ...extra,
    // The server step's only pre-restart database work: room for the
    // successor's boot backup, which is the recovery point (POD-6255).
    preflightDatabaseBackup: async () => ports.store.preflightUpdateBackup(),
    // Off the gap (POD-7576): the bytes of that backup, copied while serving.
    seedDatabaseBackup: async (target) => {
      await ports.store.seedUpdateBackup(target)
    },
    discardDatabaseBackupSeed: () => ports.store.discardUpdateBackupSeed(),
    // Snapshot DISCOVERY is now metadata + `stat` (POD-3068), so it is cheap
    // enough for a request; it is still gated to the confirmed-operation path
    // because a polled startability preview has no use for restore guidance.
    ...(options.includeDatabaseSnapshot
      ? { latestDatabaseSnapshot: () => ports.store.latestDatabaseSnapshot() }
      : {}),
    legacyTransferActive: () => legacyTransferInProgress(stateDir()),
    ...(ports.servedWebDigest ? { servedWebDigest: ports.servedWebDigest } : {}),
    ...(ports.servedMobileWeb ? { servedMobileWeb: ports.servedMobileWeb } : {}),
    ...(ports.prepareCoordinatorUpdate
      ? { prepareCoordinatorUpdate: ports.prepareCoordinatorUpdate }
      : {}),
    ...(ports.requestCoordinatorRestart
      ? { requestCoordinatorRestart: ports.requestCoordinatorRestart }
      : {}),
    ...(ports.requestWebRebuild ? { requestWebRebuild: ports.requestWebRebuild } : {}),
    ...(ports.requestDestBundle ? { requestDestBundle: ports.requestDestBundle } : {}),
    ...(ports.updatePreparation ? { preparation: ports.updatePreparation } : {}),
  })
}

/**
 * WHETHER AN UPDATE CAN START, AND WITH WHAT (§6.3, POD-6358): the update
 * effect's answer before any operation exists. A refusal is the sentence the
 * old route threw as PRECONDITION_FAILED, and its record ends `failed` with it.
 */
export async function updateStartPlan(
  ports: UpdateStartPorts,
  extra: {
    onlyMachines?: readonly string[]
    retryOf?: string
    surface?: UpdateSurface
  } = {},
): Promise<OperationStartPlan<UpdateOperationContext>> {
  const context = await contextFromPorts(ports, extra, { includeDatabaseSnapshot: true })
  const updates = ports.updates
  // A repeated click follows the existing operation with its frozen target.
  if (await ports.operations.engine.active(LIFECYCLE_EXCLUSION_GROUP))
    return { context, createdBy: 'user' }
  const check = await updates.targets.reapproveTarget(context.channel)
  if (check.status === 'unavailable') {
    return { refused: { code: UPDATE_PRECONDITION, message: check.reason } }
  }
  if (!updates.target(context.channel)) {
    return {
      refused: {
        code: UPDATE_PRECONDITION,
        message: missingTargetReason(context.channel, ports.updatePreparation?.().failureDetail),
      },
    }
  }
  const verdict = updateStartability(await planInputFrom(context))
  if (!verdict.startable) return { refused: { code: UPDATE_PRECONDITION, message: verdict.reason } }
  return { context, createdBy: 'user' }
}

/** The error code of an update that could not start; the old route's PRECONDITION_FAILED. */
export const UPDATE_PRECONDITION = 'precondition'

/**
 * The preconditions that must refuse BEFORE an operation exists (§6.3).
 *
 * "Never show an internal precondition as an error" cuts both ways: the panel
 * must not render one, and the server must not manufacture an operation that
 * exists only to fail with one. A refusal here is the same sentence the old
 * `startUpdate` produced, so the current dialog's copy is unchanged.
 */
export type UpdateStartability = { startable: true } | { startable: false; reason: string }

export function updateStartability(input: UpdatePlanInput): UpdateStartability {
  const plan = planUpdateOperation(input)
  if (plan.steps.length === 0 && (plan.awaiting ?? []).length === 0) {
    if ((plan.deferred ?? []).length > 0) {
      const onlyLegacyTrust = plan.deferred?.every(
        (place) => place.reason === 'legacy-instance-trust',
      )
      return {
        startable: false,
        reason: onlyLegacyTrust
          ? 'This development update is not offered because every affected machine predates ' +
            'channel-keyed update trust. Those updaters receive the feed but verify it with the ' +
            'baked release key instead of their pinned instance key; use the supported host-local repair.'
          : 'No online machine can apply this update right now.',
      }
    }
    return {
      startable: false,
      reason: 'Podium is already at this version everywhere.',
    }
  }
  const expectedWeb = input.target.artifacts.web?.digest
  const webBehind =
    !isProvablyNewer(input.appVersion, input.target.version) &&
    expectedWeb !== undefined &&
    input.servedWebDigest !== expectedWeb
  const serverBehind = buildsDiffer(
    { version: input.appVersion, digest: input.sourceDigest },
    { version: input.target.version, digest: input.target.artifacts.web?.digest },
  )
  if (webBehind && !serverBehind && !input.canRebuildWeb && !input.canPrepare) {
    return {
      startable: false,
      reason: 'This Podium installation cannot rebuild its web app automatically.',
    }
  }
  return { startable: true }
}

export function assertUpdateStartable(input: UpdatePlanInput): void {
  const verdict = updateStartability(input)
  if (verdict.startable) return
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: verdict.reason,
  })
}

const CHANNEL_PROSE: Record<UpdateChannel, string> = {
  stable: 'stable',
  edge: 'edge',
  dev: 'development',
}

/**
 * WHY THERE IS NOTHING TO UPDATE TO, in a sentence the person who asked can use
 * (§6.3, POD-2197).
 *
 * "No update target is configured." is the internal precondition §6.3 set out to
 * make unreachable: it describes this server's bookkeeping and offers no next
 * action. Two things are actually true when a target is missing, and they are
 * different sentences. Either the publisher REFUSED and knows why — a dirty
 * checkout, a website not built for HEAD — in which case its own words are the
 * whole answer, including what to do about it. Or nothing has been published on
 * this channel at all, which is an ordinary state of the world and sayable as
 * one.
 *
 * Observed live (POD-2194): a checkout with two uncommitted changes produced the
 * useful sentence in `preparation.failureDetail` and the useless one at the
 * caller.
 */
export function missingTargetReason(channel: UpdateChannel, failureDetail?: string): string {
  if (failureDetail !== undefined && failureDetail.length > 0) return failureDetail
  return `Nothing has been published on the ${CHANNEL_PROSE[channel] ?? channel} channel yet.`
}

/**
 * UPDATING THE INSTANCE IS AN ADMIN'S (POD-6358). An update restarts the server
 * and every machine on it, for everyone. `updates.start`, `retry`, `converge`,
 * `repairPayload` (re-delivery to any machine) and `repairCompatibility` (a
 * server restart) had no role check at all, so any signed-in member could run
 * them. Asked first, so a member's refusal says nothing about which updates
 * exist.
 */
export function assertMayUpdate(request: { principal?: CommandPrincipal }): void {
  if (request.principal?.kind === 'user' && request.principal.capability.role === 'admin') return
  throw new TRPCError({
    code: 'FORBIDDEN',
    message: 'Only an administrator can update Podium.',
  })
}

/**
 * Server updates and their rollout run only on a self-hosted server (POD-8160, operator option
 * c; POD-8408): a hosted installation is updated by its deployment, so the fleet's panel, a
 * check and the fleet's channel refuse there before any machine process is asked.
 */
export function assertServerUpdatesHere(state: Pick<FamilyState, 'capabilities'>): void {
  if ((state.capabilities ?? SELF_HOSTED_CAPABILITIES).serverUpdates) return
  throw new TRPCError({ code: 'PRECONDITION_FAILED', message: SELF_HOSTED_ONLY_MESSAGE })
}

/**
 * The self-hosted server's update rollout (`update-rollout.ts`), which its installation hands to
 * the requests it serves; refused with the self-hosted-only answer where there is none.
 */
export function updateRolloutOf(
  state: Pick<FamilyState, 'capabilities' | 'updateRollout'>,
): UpdateRollout {
  assertServerUpdatesHere(state)
  if (state.updateRollout) return state.updateRollout
  throw new TRPCError({ code: 'PRECONDITION_FAILED', message: SELF_HOSTED_ONLY_MESSAGE })
}

/** How long the old route waits for its record to name its operation. */
export const UPDATE_START_WAIT_MS = 60_000

/**
 * START ONE UPDATE (§3.2, P6) — the single-flight entry point, as an adapter
 * (POD-6358). The click is an effect record (`server.update`) created through
 * `sync.submit` as this caller; the Operations engine of the machine process is
 * its executor, with the ports that process bound at its start. The route waits
 * until the record names its operation and answers from the rows, so it runs in
 * any server process, an api-only one included (POD-8127). Where the `update`
 * kind is not registered (a hosted installation) it is refused at once with
 * {@link SELF_HOSTED_ONLY_MESSAGE}.
 *
 * A second caller is not told "no": its record follows the operation that is
 * already running, which is what makes two tabs pressing Update render the same
 * panel instead of one of them seeing an error about the other.
 */
export async function startUpdateOperation(
  ctx: Context,
  extra: {
    onlyMachines?: readonly string[]
    retryOf?: string
    surface?: UpdateSurface
  } = {},
): Promise<{
  operationId: string
  operation: Operation | null
  alreadyRunning: boolean
}> {
  assertMayUpdate(ctx)
  const state = familyState(ctx)
  const hostMachine = state.store.hostMachine
  if (hostMachine === null) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: SELF_HOSTED_ONLY_MESSAGE })
  }
  const id = mintDeviceId('eff_')
  const { reply, cause } = await submitFromRoute(ctx, {
    command: 'effects.create',
    input: {
      id,
      kind: UPDATE_EFFECT_KIND,
      target: updateEffectTarget(hostMachine.id),
      input: {
        ...(extra.surface ? { surface: extra.surface } : {}),
        ...(extra.onlyMachines ? { onlyMachines: [...extra.onlyMachines] } : {}),
        ...(extra.retryOf ? { retryOf: extra.retryOf } : {}),
      },
    },
  })
  if (reply.outcome !== 'applied') {
    if (cause !== undefined) throw cause
    throw refusalAsTrpcError('updates.start', reply.refusal)
  }
  const row = await awaitEffect(
    { repo: state.store.effects, localRefresh: localRefreshOf(state.store) },
    id,
    (r) => linkedOperationId(r) !== undefined,
    UPDATE_START_WAIT_MS,
  )
  const operationId = row === undefined ? undefined : linkedOperationId(row)
  if (operationId !== undefined) {
    return {
      operationId,
      operation: (await state.store.operations.get(operationId))?.operation ?? null,
      alreadyRunning: operationId !== operationIdForEffect(id),
    }
  }
  throw startFailure(id, row)
}

/** A record that ended, or never got going, without naming an operation. */
function startFailure(id: string, row: EffectRow | undefined): TRPCError {
  if (row?.status === 'failed' && row.error !== undefined) {
    const precondition =
      row.error.code === UPDATE_PRECONDITION ||
      row.error.code === 'no-operation-kind' ||
      row.error.code === NOT_AVAILABLE_ON_THIS_SERVER
    return new TRPCError({
      code: precondition ? 'PRECONDITION_FAILED' : 'INTERNAL_SERVER_ERROR',
      message: row.error.message,
    })
  }
  if (row === undefined || row.status === 'pending' || row.status === 'running') {
    return new TRPCError({
      code: 'TIMEOUT',
      message: `The update request ${id} has not started yet; its status shows on every device.`,
    })
  }
  return new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    message: `The update request ended ${row.status}${row.error ? `: ${row.error.message}` : ''}.`,
  })
}

/**
 * WHY EACH MACHINE ON THE CHANNEL IS, OR IS NOT, IN THIS WAVE.
 *
 * The plan already records two of the three verdicts: a machine it will update
 * is a place on the machines step, and a machine it will not is a `deferred`
 * entry carrying `offline` or `cannot-take-delivery`. The third is the one that
 * has cost the most and is written down nowhere — a machine judged ALREADY AT
 * THE TARGET simply never appears, because `behind` filtered it out before
 * either list was built.
 *
 * That silence is the same shape as POD-2732: a coordinator sat four days
 * without installing because "already current" and "never considered" look
 * identical from outside. The local participant now logs its own convergence
 * decisions for exactly that reason; this is the fleet-level half of it.
 *
 * Read off the plan the engine actually produced rather than recomputed, so
 * this line cannot drift from the decision it describes.
 */
export function logWaveDecision(
  updates: UpdatesService,
  channel: UpdateChannel,
  operation: Operation | undefined,
): void {
  if (!operation) return
  try {
    describeWaveDecision(updates, channel, operation)
  } catch (error) {
    // A diagnostic must never be able to fail an update. The whole point of
    // this line is the case where something is already wrong.
    log.warn('could not describe the update wave decision', {
      operationId: operation.id,
      err: error,
    })
  }
}

async function describeWaveDecision(
  updates: UpdatesService,
  channel: UpdateChannel,
  operation: Operation,
): Promise<void> {
  const target = updates.target(channel)
  if (!target) return
  const waved = new Set(
    (operation.steps ?? [])
      .filter((step) => step.id === UPDATE_STEP_MACHINES)
      .flatMap((step) => (step.places ?? []).map((place) => place.id)),
  )
  const deferredReason = new Map(
    (operation.deferred ?? []).map((place) => [place.id, place.reason]),
  )
  const decisions = (await updates.fleet())
    .filter((machine) => isPackagedRolloutTarget(machine))
    .map((machine) => ({
      machine: machine.name ?? machine.id,
      version: machine.version,
      online: machine.online,
      verdict: waved.has(machine.id)
        ? 'waved'
        : (deferredReason.get(machine.id) ??
          (machine.version === target.version ? 'already-at-target' : 'not-on-this-channel')),
    }))
  log.info('update wave decision', {
    operationId: operation.id,
    channel,
    targetVersion: target.version,
    decisions,
  })
}

/** The fleet read model used by the dialog and Settings. */
export async function updateFleet(state: FamilyState): Promise<UpdateFleetSnapshot> {
  const rollout = updateRolloutOf(state)
  const updates = rollout.updates
  const fleet = await fleetSnapshot(updates, serverPlacementOf(state))
  const preparation = state.updatePreparation?.()
  const active = await rollout.operations.engine.active(LIFECYCLE_EXCLUSION_GROUP)
  // The queued version belongs to the same authority as the counts above: a dev
  // publication is not what a stable host is waiting its turn for (POD-2222).
  const hostChannel = await updates.operationChannel(serverPlacementOf(state))
  const queued = updates.targets.nextTarget(hostChannel)
  const target = updates.target(hostChannel)
  const startability = target
    ? updateStartability(await planInputFrom(await contextFor(state)))
    : {
        startable: false as const,
        reason:
          updates.targets.targetUnavailableReasonForChannel(hostChannel) ??
          missingTargetReason(hostChannel, preparation?.failureDetail),
      }
  let servedWebDigest: string | undefined
  let servedMobileWeb: MobileWebIdentity | undefined
  try {
    servedWebDigest = state.servedWebDigest?.()
  } catch {
    servedWebDigest = undefined
  }
  try {
    servedMobileWeb = state.servedMobileWeb?.()
  } catch {
    servedMobileWeb = undefined
  }
  const operationRow =
    active?.kind === UPDATE_OPERATION_KIND
      ? active
      : (await rollout.operations.engine.history(UPDATE_OPERATION_KIND, 1))[0]
  const operation = operationRow?.operation
  const failedStep = operation?.steps?.find((step) => step.state === 'failed')
  const failure = failedStep?.error ?? operation?.error
  const sourceDigest = serverBuildSourceDigest()
  return {
    ...fleet,
    appVersion: serverBuildVersion(),
    ...(sourceDigest ? { sourceDigest } : {}),
    ...(servedWebDigest ? { servedWebDigest } : {}),
    ...(servedMobileWeb ? { servedMobileWeb } : {}),
    startability,
    ...(preparation ? { preparation } : {}),
    ...(active?.kind === UPDATE_OPERATION_KIND ? { operationId: active.id } : {}),
    ...(operation
      ? {
          operation: {
            id: operation.id,
            ...(failure
              ? {
                  failureReason:
                    failure.message ??
                    failure.detail ??
                    'The update failed without a recorded reason.',
                }
              : {}),
          },
        }
      : {}),
    ...(queued ? { nextTargetVersion: queued.version } : {}),
  }
}

/**
 * THE UPDATE PANEL'S FOUR PLAIN COMMANDS (ADR 12 D8, POD-6419).
 *
 * Approving a development release, checking the release feed now, re-delivering
 * a machine's payload and rebuilding the web app write nothing synced: an update
 * proposal is a request answer (ADR 12 D1), and the grant and restart state is
 * the server's own. So they take the plain command path: the front door
 * (exposure, the member floor, the action's role, then the parse) and a plain
 * handler that cannot write synced data. Their routes are their real doors.
 * Each handler keeps the administrator check and the words it always had.
 * Starting and retrying an update are effect records (POD-6358).
 */
/** Read policy: a non-admin sees absence, not a control they cannot use. */
export async function releaseProposalFor(request: {
  principal: CommandPrincipal
  releaseProposal?: Context['releaseProposal']
}) {
  if (request.principal.kind === 'system' || request.principal.capability.role !== 'admin')
    return null
  return (await request.releaseProposal?.()) ?? null
}

/** Write policy: re-check admin grade and derive attribution from the transport. */
export async function approveReleaseProposal(
  ctx: Context,
  expected: { headSha: string; version: string },
) {
  if (ctx.capability.role !== 'admin') {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Only an administrator may approve a development release.',
    })
  }
  if (!ctx.approveReleaseProposal) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'This server does not publish development releases.',
    })
  }
  try {
    return (await ctx.approveReleaseProposal(attributionOf(ctx.principal).actor, expected)) ?? null
  } catch (error) {
    if (error instanceof ReleaseApprovalRefusal) {
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: error.message })
    }
    throw error
  }
}
