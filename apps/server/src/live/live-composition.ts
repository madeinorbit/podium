/**
 * A WORKSPACE'S LIVE COMPOSITION (POD-8101; design "Many workspaces per machine process",
 * POD-8084, section 1).
 *
 * The half of a workspace that holds session objects: the registry with its daemon links,
 * terminals and resident sessions, the repo registry, messaging, the transcript lake and the
 * machine housekeeping adapters. Built only on a data composition (`workspace-composition.ts`),
 * which it HOLDS in `data` and does not extend: the registry writes records through the data
 * composition's ledger and registers its effect families on its executor registry.
 *
 * The design gives it to a process with the `machine` role. Until the workspace host loads
 * workspaces on demand (task 1c), every server process builds the one workspace it loads here,
 * as it did before.
 */
import { createLogger } from '@podium/logger'
import { asUserId, asWorkspaceId, type WorkspaceId } from '@podium/model'
import { resolveTranscriptLake } from '@podium/runtime/config'
import { stateDir } from '@podium/runtime/local-machine'
import { prepareLedgerBoot } from '@podium/sync'
import { PairingManager } from '../hub/pairing'
import type { IdentityFollowing } from '../identity/identity-changes'
import { ConvertingLake } from '../migrations/lake-parts-conversion'
import { connectScanThroughEffect } from '../modules/fleet/discovery-effects'
import { registerMachineHousekeeping } from '../modules/housekeeping/machine-work'
import { localRefreshOf } from '../modules/local-refresh'
import { directSessionPort, MessagingService } from '../modules/messaging'
import { DEPLOYMENT, perf } from '../modules/perf/registry'
import { serverMoveCommitEvidenceHook } from '../modules/server-transfer/operation'
import { SessionRegistry } from '../relay'
import { RepoRegistry } from '../repo-registry'
import type { ServerProcess } from '../server-process-context'
import { type PersistStep, runPersistenceSteps } from '../shutdown'
import type { DataComposition } from '../workspace-composition'

// The server's own namespace: these lines were the composition root's before they moved here.
const log = createLogger('server:http')

export interface LiveComposition {
  readonly id: WorkspaceId
  /** The data composition this one is built on. Held, not extended. */
  readonly data: DataComposition
  readonly registry: SessionRegistry
  readonly repos: RepoRegistry
  /** The Telegram bridge: a `machine` process's only. */
  readonly messaging: MessagingService | undefined
  /** The transcript lake's legacy conversion; absent on a recovery start. */
  readonly lake: ConvertingLake | undefined
  /** A separate identity database's changes, followed here (POD-7947), when this process runs them. */
  readonly identityFollowing: IdentityFollowing | undefined
  /**
   * A SIGN-IN THAT ENDED CLOSES ITS SOCKETS ON EVERY PROCESS (POD-7766, design 11). This
   * process closes its own at once; every other one (another `machine` process, a Sync process)
   * hears the member signal of that account's member in every workspace it is a member of,
   * after the commit, and reruns the heartbeat's check of that member's sockets. The accounts
   * of one turn are read together, so ending many sign-ins of one account reads it once.
   */
  signInEnded(deviceSignInId: string, accountId: string | null): void
  /** Close this process's sockets of a sign-in now. Nothing until the sockets attach. */
  revokeDeviceSignIn(deviceSignInId: string): void
  /** Where {@link revokeDeviceSignIn} reaches the sockets, once they attach. */
  bindSocketRevocation(revoke: (deviceSignInId: string) => void): void
  /** Start the lake conversion (the worker's, once the server serves). */
  startLakeConversion(): void
  /** What must end before the store drains: the identity changes lane, the lake conversion. */
  stop(): Promise<void>
  /** This workspace's shutdown steps, each isolated, then the data composition's close. */
  close(): Promise<void>
}

export async function composeLive(
  process: ServerProcess,
  api: DataComposition,
): Promise<LiveComposition> {
  const { capabilities, options, recoveryOnly, rehearsal, runs, started } = process
  const { store, files, identity } = api
  const installation = process.installation.read()
  // Legacy reads remain available while the background pass splits the lake.
  // Mirror writes join the same per-file conversion before touching its parts.
  const lakeConversionAbort = new AbortController()
  const lake = !recoveryOnly
    ? new ConvertingLake({
        stateDir: stateDir(),
        rows: store.conversations.mirror,
        blobs: files,
        workspaceId: api.id,
        log,
        fence: process.fence,
        signal: lakeConversionAbort.signal,
        // Parts on a bucket take no local disk, so there is nothing to preflight.
        ...(process.fileStorage.backend === 'local' ? {} : { freeBytes: undefined }),
      })
    : undefined
  let lakeConversionWork: Promise<unknown> | undefined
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
  // The Settings toggle is the bottom layer; env and config.json sit above it.
  // Read at boot because the lake's presence decides how the registry is built —
  // flipping the toggle takes effect on the next start, which is what the
  // settings copy says.
  const lakeEnabled =
    (options.transcriptLake ??
      resolveTranscriptLake(
        (await store.settings.getSettings()).transcripts.mirror,
        process.config,
        globalThis.process.env,
      )) === 'on'
  // ANNOTATED BECAUSE THE INITIALIZER REFERS TO ITSELF. `modelProbe` below closes
  // over `registry`, so inferring the type means inferring it from an expression
  // that already needs it. TypeScript tolerates that only while it can resolve
  // `SessionRegistry` without walking back through this binding, and the router
  // type graph has now grown past that point: `tsc` reports TS7022 here and
  // TS7023/TS7006 downstream of it. Naming the type cuts the cycle at the site,
  // which is why it does not come back the next time a procedure is added.
  //
  // NOTE FOR ANYONE WHO CANNOT REPRODUCE IT: the repo's `typecheck` task runs
  // `tsgo`, which does not report this family; `tsc --noEmit` in apps/server
  // does. That difference is why the same tree was honestly reported as both
  // clean and broken by different readers (POD-1858, POD-1862).
  const registry: SessionRegistry = await SessionRegistry.create(store, undefined, {
    // The data composition's ledger and executor registry: the registry composes none (POD-8101).
    data: api,
    // The installation's services, built on this registry's parts: only a server with its own
    // machine has them (POD-8148).
    installation: installation.services ?? null,
    // The process's log writers, one of each whatever number of workspaces it holds (POD-8148).
    logWriters: process.logWriters,
    serverPlacement: process.serverPlacement,
    // This process's pipe to the link holders (POD-8030): a query without a link here is passed
    // over it, and while it listens a daemon that attaches here is recorded in `machine_links`.
    ...(installation.machineQueryPipe ? { machineQueryPipe: installation.machineQueryPipe } : {}),
    capabilities,
    instanceId: process.instanceId,
    memberCredentials: api.credentials,
    clientRelocationCodes: () => identity.workspace.core.codes,
    afterServerMoveJournalCommitted: serverMoveCommitEvidenceHook(),
    devChannelFeed: () => installation.devChannelFeed(),
    recoveryOnly,
    rehearseBoot: rehearsal,
    // The registry's sweeps and recovery passes are the worker's (POD-7332).
    backgroundWork: runs.worker,
    // The server's baked product label is the Phase 1 target identity. The richer
    // release-manifest descriptor remains an optional /version publication seam.
    targetVersion: () => process.appVersion,
    // THE `/mcp` URL OF EVERY PROCESS (POD-7901): a start resolved in a process that does not
    // serve the API mounts the route too.
    serverMcpUrl: () => process.mcpUrl(),
    // Absent under `transcriptLake: 'off'` (PDM-26), which is the no-op shape
    // TranscriptLake already supports — the mirror and the indexer are simply
    // never constructed. Spread rather than `undefined` so its absence keeps
    // meaning exactly what it means for every test that omits it today.
    // The lake keeps its parts in this workspace's files (transcript-mirror
    // spec §2.1, POD-6963 design 2.3): `<state>/transcripts` on local disk, the
    // workspace's prefix on a bucket.
    ...(lakeEnabled
      ? {
          transcriptLake: {
            blobs: files,
            workspaceId: api.id,
            lake,
          },
        }
      : {}),
    files,
    portableStateFence: process.fence,
    backgroundFileWork: installation.backgroundFileWork,
    // Inbound daemon pairing is a HUB capability, injected here (a composition
    // root) so core (relay/machines) never imports hub/pairing — see roles.ts.
    // Node role = no manager = `pair` handshakes rejected, minting throws; the
    // local daemon's `hello` path is untouched.
    ...(process.role.hub
      ? {
          pairing: new PairingManager({
            store,
            installationId: installation.identity.installationId,
          }),
        }
      : {}),
    // The fleet's hub-only writes on `sync.submit` follow the role too (POD-6417).
    servesHub: process.role.hub,
    installationId: installation.identity.installationId,
    updatePubkey: () => installation.updateSigningKey.publicKey,
    // Under `updateScope: 'fleet-only'` this server's binary belongs to the
    // deployment, so the wave planner drops the coordinator row instead of
    // holding it for a step nothing will ever take (PDM-26).
    ...(process.fleetOnly ? { coordinatorExcluded: () => true } : {}),
    updateKeyRotations: () => installation.updateSigningKey.rotations,
    // WHERE THE PROBE RUNS IS WHICH MACHINE IT DESCRIBES (POD-1466).
    //
    // The probe only ever sees the agent CLIs installed on the host executing it,
    // so EVERY machineId — including this host's — is answered by that machine's
    // own daemon (`modelProbeRequest`, settled by the request correlator; `{}` on
    // timeout, which the catalog reads as "keep the last-good snapshot"). Uniform
    // rather than "local host in-process, remote via daemon": the host's daemon is
    // the same box, so a local branch would buy nothing but a second code path.
    // The claude list resolves auth from the DAEMON host, which is also the auth
    // the agents on that machine actually run under.
    modelProbe: async (machineId) => await registry.modules.rpc.modelProbe(machineId),
  })
  // THE FEED IDENTITY, MINTED BY A WRITING PROCESS BEFORE ANY SYNC PROCESS READS IT (POD-7769).
  // A Sync process only reads it, and no socket of this process admits saved data any more, so
  // a first `/feed` on a fresh database would otherwise wait for a first HTTP read to mint it.
  if (runs.api && !recoveryOnly && !rehearsal) await registry.syncDelta.serving.identity()
  // A SEPARATE IDENTITY DATABASE'S CHANGES (POD-7947, section 11.3): its notices become jobs of
  // lane `identity`, run in the background worker the hosted root hands the same seam
  // (`backgroundWorker.identity`). A serving process given a seam that announces changes without
  // that fails its boot here (POD-7954); a worker-only process runs the lane itself.
  let identityFollowing: IdentityFollowing | undefined
  const identityInWorker =
    typeof options.backgroundWorker === 'object' &&
    options.backgroundWorker.identity === 'in-worker'
  if (!identity.local && !recoveryOnly && !rehearsal && runs.worker && !identityInWorker) {
    const { startIdentityFollowing } = await import('../identity/identity-changes')
    identityFollowing = await startIdentityFollowing({
      database: process.database,
      identity: identity.workspace,
      store,
      placement: runs.api || runs.machine ? 'inline' : 'worker',
    })
    if (identityFollowing) started.add('worker.identityChanges')
    else if (identity.workspace.membershipStorage === 'separate') {
      log.warn(
        'the identity seam announces no changes: member rows follow only the changes made ' +
          'through this server and those found at its start (changeNotices, section 11.3)',
      )
    }
  }
  const repos = new RepoRegistry(registry, store)
  // Messaging-app bridge: two-way Telegram chat, idle until a bot token + chat id
  // are set; the local refresh re-arms it live. The existing dispatch service
  // needs local machine links; its per-chat job reaches it here (POD-7296).
  const messaging = runs.machine
    ? new MessagingService({
        bus: registry.modules.bus,
        localRefresh: localRefreshOf(store),
        // Outbound routing is derived from the authenticated binding table, never
        // from one ambient operator/global chat id. Zero or ambiguous routes fail closed.
        routing: {
          chatIdForUser: async (userId) => {
            const routes = await store.telegramBindings.listForUser(userId)
            return routes.length === 1 ? routes[0]?.chatId : undefined
          },
          // POD-419: the bot token is server-only material; the chat id stays routing.
        },
        telegramBotToken: async () =>
          await store.secrets.getOrEmpty('notifications.telegramBotToken'),
        issues: registry.modules.issues.reports,
        // The binding table, read live per message: an inbound chat resolves to the
        // user that bound it, or to nobody and is refused (ADR 3 Amendment 1 D22).
        telegramBindings: store.telegramBindings,
        // Direct session attachment (POD-6212): the bound user's own sessions, through
        // the session command plane under that user's principal.
        directSessions: directSessionPort(registry.modules, store),
        sessionAttachments: store.messagingSessionAttachments,
      })
    : undefined
  registry.modules.messaging = messaging
  if (messaging && !recoveryOnly && !rehearsal) {
    await messaging.configure()
    started.add('machine.messaging')
  }
  // The housekeeping jobs' adapters onto this workspace's machine links (not a route).
  registerMachineHousekeeping(store, {
    modules: registry.modules,
    ...(process.hostMachine ? { localMachineId: process.hostMachine.id } : {}),
    stewardTick: async () => await registry.runStewardTick(),
    connectScan: async (machineId, signal) =>
      await connectScanThroughEffect(registry.modules, machineId, signal),
  })
  let revokeSockets: (deviceSignInId: string) => void = () => {}
  const endedAccounts = new Set<string>()
  const signInEnded = (deviceSignInId: string, accountId: string | null): void => {
    revokeSockets(deviceSignInId)
    if (accountId === null) return
    if (endedAccounts.size === 0) {
      queueMicrotask(() => {
        const accounts = [...endedAccounts]
        endedAccounts.clear()
        for (const account of accounts) {
          void identity.workspace.core.membersOfAccount(account).then(
            (members) => {
              for (const member of members) {
                store.database.wakeUps.publishMemberAccess(
                  asWorkspaceId(member.workspaceId),
                  asUserId(member.memberId),
                )
              }
            },
            (err: unknown) =>
              log.warn('could not tell other processes a sign-in ended; their heartbeat will', {
                err,
              }),
          )
        }
      })
    }
    endedAccounts.add(accountId)
  }
  // Today's shutdown steps for these parts, in today's order (POD-611: each isolated).
  const closing: readonly PersistStep[] = [
    ['messaging.stop', () => messaging?.stop()],
    // An armed operation deadline that outlives the server would wake into a closed store
    // and try to persist a stall against it (POD-2097). Operations are durable: the
    // successor adopts the operation and re-derives it from reality.
    [
      'operations.stopTimers',
      () => {
        registry.modules.operations.cleanupWorker.stop()
        registry.modules.operations.engine.stop()
      },
    ],
    ['registry.dispose', () => registry.dispose()],
    ['data.close', () => api.close()],
  ]
  return {
    id: api.id,
    data: api,
    registry,
    repos,
    messaging,
    lake,
    identityFollowing,
    signInEnded,
    revokeDeviceSignIn: (deviceSignInId) => revokeSockets(deviceSignInId),
    bindSocketRevocation: (revoke) => {
      revokeSockets = revoke
    },
    startLakeConversion: () => {
      if (!lake) return
      started.add('worker.lakeConversion')
      lakeConversionWork = lake.run().catch((err) => {
        if (!lakeConversionAbort.signal.aborted) {
          log.warn('transcript lake conversion paused; will resume on restart', { err })
        }
      })
    },
    stop: async () => {
      // A timer pass keeps its original executor context: awaiting it inside persistence
      // cannot grant it shutdown admission. Stop and join it BEFORE the store drains.
      await identityFollowing?.stop()
      lakeConversionAbort.abort()
      await lakeConversionWork
      await lake?.settled()
    },
    close: async () => await runPersistenceSteps(closing),
  }
}
