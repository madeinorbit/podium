/**
 * A WORKSPACE'S LIVE COMPOSITION (POD-8101; design "Many workspaces per machine process",
 * POD-8084, section 1).
 *
 * The half of a workspace that holds session objects: the registry with its daemon links,
 * terminals and resident sessions, the repo registry, the transcript lake and the
 * machine housekeeping adapters. Built only on a data composition (`workspace-composition.ts`),
 * which it HOLDS in `data` and does not extend: the registry writes records through the data
 * composition's ledger and registers its effect families on its executor registry.
 *
 * Only a process with the `machine` role builds one (POD-8102): its live host loads it after
 * the first admitted daemon link or client socket, holds the data composition with a `'live'`
 * hold for as long as it lives, and drops it after the last hold. A self-hosted server holds
 * its one workspace's for its whole life.
 *
 * THE WRITES A LOAD STILL MAKES (POD-8103), each a no-op when nothing changed, and why each is a
 * load's and not a migration's or a start's:
 *
 * - The change-log boot prune (`prepareLedgerBoot`, below): deletes change rows past retention,
 *   which grow while the workspace is not loaded. Time decides what goes, not a version.
 * - Session status (`loadFromStore`, sessions/repository.ts): a session row that said `live` or
 *   `starting` when its holder ended is written to what its daemon reports now. Runtime truth.
 * - Queued input of a deleted session (`loadFromStore`): its queued rows and turn hop. A delete
 *   while the workspace was loaded elsewhere can leave them.
 * - The fleet channel and the server-move capability (`storeRecordChannel`, machines/service.ts):
 *   what this process's install offers, into the workspace's machine record context. They follow
 *   the process that loads the workspace, not the data.
 * - The empty head (`raiseEmptyHead`, relay.ts `hydrate`): a workspace whose first model rows
 *   came before its first append gets head 1, so a load can carry them.
 * - The access moves of changes whose pass never ran (`catchUpAccessMoves`, `hydrate`): an exit
 *   between commit and pass leaves them, at any version.
 *
 * And in the data load under it (`composeData`, workspace-composition.ts), on a first load only:
 * the feed identity (`serving.identity()`, minted once by a writing process before a sync process
 * reads it) and the identity core's own first rows (`openServerIdentity`). A workspace provisioned
 * before its first load has neither yet.
 *
 * Not in a load: the repairs of installs from before a change (`repairOldInstall`,
 * installation.ts, once per start of a self-hosted install), and the idle delivery jobs of
 * POD-7974 (dropped once by a migration).
 */
import { createLogger } from '@podium/logger'
import type { WorkspaceId } from '@podium/model'
import type { MoveFacts } from '@podium/runtime/move-statement'
import { signMoveStatement, signUpdateKeyRotation } from '@podium/runtime/update-signing-key'
import { prepareLedgerBoot } from '@podium/sync'
import { workspaceSendBudget } from '../gateway/ordered-client-send'
import { WorkspaceSockets } from '../gateway/workspace-sockets'
import type { IdentityListening } from '../identity/identity-changes'
import { DEPLOYMENT, perf } from '../modules/perf/registry'
import { githubInstallationOf } from '../modules/sandbox-git/github-app'
import { serverMoveCommitEvidenceHook } from '../modules/server-transfer/operation'
import { openPluginHooks } from '../plugin-workspace-hooks'
import type { ServerProcess } from '../server-process-context'
import { type PersistStep, runPersistenceSteps } from '../shutdown'
import type { DataComposition } from '../workspace-composition'
import type { DrainReason } from '../workspace-host'
import { runInWorkspaceLog } from '../workspace-log-context'
import { countLiveConstruction } from './live-census'
import type { LiveServices } from './live-services'
import { SessionRegistry } from './relay'

// The server's own namespace: these lines were the composition root's before they moved here.
const log = createLogger('server:http')

export interface LiveComposition {
  readonly id: WorkspaceId
  /** The data composition this one is built on. Held (a `'live'` hold), not extended. */
  readonly data: DataComposition
  /**
   * THE WORKSPACE'S LIVE SERVICES (POD-8167): what this process holds of it besides its data
   * composition. The request services are `data.services`.
   */
  readonly live: LiveServices
  /** Their builder: its recovery and its dispose (the close below). */
  readonly registry: SessionRegistry
  /**
   * THE WORKSPACE'S SOCKETS IN THIS PROCESS (POD-8102): its client and daemon sockets, their
   * credentials and entitlements, `recheckMember` and the counts. The process's heartbeats
   * walk them.
   */
  readonly sockets: WorkspaceSockets
  /** Close the workspace's sockets, after {@link close} settled (design 3.6): 4503. */
  endSockets(reason: DrainReason): void
  /**
   * In order (design 3.5): stop the loops; flush drafts and the activity and access-move marks;
   * run the detach work of every daemon link still open; dispose the registry (it awaits its
   * owned work); await the workspace's after-commit effects; unsubscribe its wake-ups; when all
   * of that succeeded, clear this process's live holder (POD-8469, `store/live-holder.ts`);
   * release the `'live'` hold on the data composition, which ends the owner fence of its writes.
   * Its sockets stay open: they close last. A workspace another process took over (drain reason
   * `lost`) closes in the same order; its writes are refused without a round trip, so its flushes
   * write nothing and its holder stays the new one.
   */
  close(): Promise<void>
}

/** What a live composition takes from its host (POD-8102). */
export interface LiveCompositionHolds {
  /** Release the `'live'` hold on the data composition: called once, last in the close. */
  releaseData(): void
  /** An effect run's hold on the workspace; undefined while it closes here. */
  effect(): Promise<(() => void) | undefined>
  /** The recovery pass's hold on the workspace; undefined while it closes here. */
  recovery(): Promise<(() => void) | undefined>
  /**
   * Clear this process's live holder (POD-8469): called once, after every close step succeeded
   * and before the data hold ends. A close with a failed step keeps it named, so the next holder
   * in another process runs the recovery pass.
   */
  closedCleanly?(): Promise<void>
}

export async function composeLive(
  process: ServerProcess,
  api: DataComposition,
  holds: LiveCompositionHolds,
): Promise<LiveComposition> {
  // Its records, and those of every timer, loop and subscription the registry starts, name the
  // workspace (POD-8104).
  return await runInWorkspaceLog(api.id, async () => await composeLiveIn(process, api, holds))
}

async function composeLiveIn(
  process: ServerProcess,
  api: DataComposition,
  holds: LiveCompositionHolds,
): Promise<LiveComposition> {
  countLiveConstruction('composeLive')
  const { capabilities, recoveryOnly, rehearsal, runs } = process
  const { store, files, identity } = api
  // THE INSTALLATION'S FACTS, where this workspace is the installation's (a self-hosted server):
  // none in a hosted process (POD-8102). The installation id is the database's either way.
  const facts = process.installation.peek()
  const installation = facts?.workspaceId === api.id ? facts : undefined
  const updateSigningKey = capabilities.instanceSigningKey
    ? installation?.updateSigningKey
    : undefined
  const installationId =
    installation?.identity.installationId ??
    (await store.secrets.installationIdentity()).installationId
  // Readiness gate: a bloated change log is fully pruned in
  // bounded, yielding units before the server starts serving catch-up reads.
  // The server does not listen meanwhile.
  if (!recoveryOnly) {
    const bootPrune = await prepareLedgerBoot({
      repo: store.sync,
      now: Date.now,
      onPruneMetrics: (metrics) => {
        perf.record('phase', 'changeLogPrune.boot.total', metrics.totalDurationMs, DEPLOYMENT)
        perf.record(
          'phase',
          'changeLogPrune.boot.maxSlice',
          metrics.maxUninterruptedSliceMs,
          DEPLOYMENT,
        )
      },
    })
    if (bootPrune.metrics.exceededPlacementThreshold) {
      log.warn(
        'boot retention exceeded the placement threshold — candidate for background worker placement',
        {
          durationMs: bootPrune.metrics.totalDurationMs,
        },
      )
    }
  }
  const githubInstallation = githubInstallationOf(process.options.plugins, api.id)
  const registry: SessionRegistry = await SessionRegistry.create(store, undefined, {
    // The data composition's ledger, executor registry and feed position: the registry
    // composes none (POD-8101, POD-8102).
    data: api,
    // The installation's services, built on this registry's parts: only a server with its own
    // machine has them (POD-8148).
    installation: installation?.services ?? null,
    // The process's log writers, one of each whatever number of workspaces it holds (POD-8148).
    logWriters: process.logWriters,
    // The process's update targets, one whatever number of workspaces it holds (POD-8192).
    channelTargets: process.channelTargets,
    serverPlacement: process.serverPlacement,
    // This process's pipe to the link holders (POD-8030): a query without a link here is passed
    // over it, and while it listens a daemon that attaches here is recorded in `machine_links`.
    ...(process.machineQueryPipe ? { machineQueryPipe: process.machineQueryPipe } : {}),
    capabilities,
    instanceId: process.instanceId,
    memberCredentials: api.credentials,
    clientRelocationCodes: () => identity.workspace.core.codes,
    afterServerMoveJournalCommitted: serverMoveCommitEvidenceHook(),
    // A machine child's move asks the database owner, its parent, for its part (POD-9044).
    ...(process.options.asMachineChild?.transferOwner
      ? { serverTransferOwner: process.options.asMachineChild.transferOwner }
      : {}),
    devChannelFeed: () => installation?.devChannelFeed(),
    recoveryOnly,
    rehearseBoot: rehearsal,
    // A live composition exists only in a process with the `machine` role, and its loops run
    // where it is live (POD-8102, design 2.6).
    liveLoops: runs.machine,
    ...(process.options.effectsRunnerOffForTests === true ? { effectsRunner: false } : {}),
    holds: { effect: holds.effect, recovery: holds.recovery },
    // The server's baked product label is the Phase 1 target identity. The richer
    // release-manifest descriptor remains an optional /version publication seam.
    targetVersion: () => process.appVersion,
    // THE `/mcp` URL OF EVERY PROCESS (POD-7901): a start resolved in a process that does not
    // serve the API mounts the route too.
    serverMcpUrl: () => process.mcpUrl(),
    // Absent under `transcriptLake: 'off'` (PDM-26), which is the no-op shape
    // TranscriptLake already supports — the mirror and the indexer are simply
    // never constructed. The data composition decided it when the workspace loaded
    // (POD-8163): its reads serve every process, the mirror runs here.
    ...(api.transcriptLake ? { transcriptLake: api.transcriptLake } : {}),
    files,
    portableStateFence: process.fence,
    backgroundFileWork: process.children.backgroundFileWork,
    // Inbound daemon pairing is a HUB capability (roles.ts): the data composition's codes,
    // built by the process's composition root when it serves the hub role (POD-8188), so a code
    // minted by a request and one redeemed by a `pair` handshake share one manager. Node role:
    // none, so `pair` handshakes are rejected and minting throws; `hello` is untouched.
    ...(api.services.machines.pairing ? { pairing: api.services.machines.pairing } : {}),
    // The plan's limits (POD-8439): the data composition's, so a pair compares what a mint did.
    workspaceLimits: api.limits,
    // The hosted edition's GitHub App (POD-9341), asked per repository a sandbox's git names.
    ...(githubInstallation ? { githubInstallation } : {}),
    // The fleet's hub-only writes on `sync.submit` follow the role too (POD-6417).
    servesHub: process.role.hub,
    installationId,
    ...(process.daemonRelease ? { daemonRelease: process.daemonRelease } : {}),
    ...(updateSigningKey
      ? {
          updatePubkey: () => updateSigningKey.publicKey,
          updateKeyRotations: () => updateSigningKey.rotations,
          // A move signs its machines over to the target's key; the private half stays here.
          updateKeyHandover: {
            publicKey: updateSigningKey.publicKey,
            signTo: (to: string) => signUpdateKeyRotation(updateSigningKey, to),
            signMove: (facts: MoveFacts) => signMoveStatement(updateSigningKey, facts),
          },
        }
      : {}),
    // Under `updateScope: 'fleet-only'` this server's binary belongs to the
    // deployment, so the wave planner drops the coordinator row instead of
    // holding it for a step nothing will ever take (PDM-26).
    ...(process.fleetOnly ? { coordinatorExcluded: () => true } : {}),
  })
  try {
    return await composeOnRegistry(process, api, holds, registry)
  } catch (error) {
    // A LOAD THAT FAILS HALF WAY LEAVES NOTHING (POD-8102, design 3.5): the registry goes; the
    // caller releases the data hold.
    await registry
      .dispose()
      .catch((disposeError: unknown) =>
        log.error('disposing the registry of a failed live load failed', { err: disposeError }),
      )
    throw error
  }
}

/** The parts built on the registry: the identity listen, the housekeeping adapters, the sockets. */
async function composeOnRegistry(
  process: ServerProcess,
  api: DataComposition,
  holds: LiveCompositionHolds,
  registry: SessionRegistry,
): Promise<LiveComposition> {
  const { options, recoveryOnly, rehearsal, started } = process
  const { store, identity } = api
  // HOSTED (POD-8406): this process holds the workspace live, the one process that does, so it
  // listens for the workspace's identity notices (a separate identity database, section 11.3)
  // and schedules them as jobs; lane `identity` runs on the background worker given every
  // workspace's seams (`workspaces`). A process without the `machine` role builds no live
  // composition, so an `api` process listens for nothing. A self-hosted identity shares this
  // database and announces nothing.
  let identityListening: IdentityListening | undefined
  if (process.capabilities.mode === 'hosted' && !identity.local && !recoveryOnly && !rehearsal) {
    const { listenForIdentityChanges } = await import('../identity/identity-changes')
    identityListening = await listenForIdentityChanges({
      database: process.database,
      identity: identity.workspace,
      workspaceId: store.workspaceId,
    })
    if (identityListening) started.add('machine.identityNotices')
  }
  // A share of the process's queued client bytes; the self-hosted workspace keeps the whole.
  const sockets = new WorkspaceSockets(
    Date.now,
    workspaceSendBudget(process.capabilities.mode !== 'hosted'),
  )
  // A member's sign-in ended on another process: this workspace's sockets of that member
  // re-check now (POD-7288), and only this workspace's (a member id is unique only in it).
  registry.memberAccess.recheckSockets = (memberId) => sockets.recheckMember(memberId)
  // A PLUGIN'S HOOKS (POD-8184): ended first at the close, while the registry still runs.
  let endPlugins: () => void = () => undefined
  // The shutdown steps of these parts, in order (design 3.5; POD-611: each isolated).
  const closing: readonly PersistStep[] = [
    // Stop input before plugin teardown or daemon detach can yield. Unconfirmed
    // receipt-bearing input stays with its client through the final socket close.
    ['sockets.stopFrames', () => sockets.stopFrames()],
    ['plugins.end', () => endPlugins()],
    // The loops first (design 3.5): an effect run told now that its process stops answers
    // `running` and is recovered by the next holder, instead of failing on the links the
    // detach below ends. The registry's dispose waits for the runs to settle.
    ['effects.signalStop', () => registry.live.effects.runner.signalStop()],
    // A timer pass keeps its original executor context: stop and join it before the store goes.
    ['identityListening.stop', () => identityListening?.stop()],
    // An armed operation deadline that outlives the composition would wake into a released
    // store and try to persist a stall against it (POD-2097). Operations are durable: the
    // successor adopts the operation and re-derives it from reality.
    ['operations.stopTimers', () => registry.live.operations.engine.stop()],
    // The detach work of every daemon link still open runs now, with the sockets still open
    // (design 3.6 step 3): its close handler finds a closed composition later.
    ['daemonLinks.detach', () => registry.detachOpenDaemonLinks()],
    ['registry.dispose', () => registry.dispose()],
    ['store.effectsSettled', () => store.effectsSettled()],
  ]
  // EVERY PLUGIN, PER LIVE WORKSPACE (POD-8184): only here, in a process with the `machine`
  // role. A hook that throws fails the load: these parts stop, the caller disposes the registry
  // and releases the data hold.
  try {
    endPlugins = openPluginHooks(options.plugins, api.id, (plugin) =>
      plugin.onMachineWorkspace?.({
        id: api.id,
        services: api.services,
        live: registry.live,
        bus: registry.live.bus,
      }),
    )
  } catch (error) {
    await runPersistenceSteps(closing)
    throw error
  }
  let closed: Promise<void> | undefined
  return {
    id: api.id,
    data: api,
    live: registry.live,
    registry,
    sockets,
    endSockets: (reason) => sockets.endSockets(reason),
    close: () => {
      closed ??= (async () => {
        try {
          if ((await runPersistenceSteps(closing)) && holds.closedCleanly)
            await runPersistenceSteps([['liveHolder.clear', holds.closedCleanly]])
        } finally {
          holds.releaseData()
        }
      })()
      return closed
    },
  }
}
