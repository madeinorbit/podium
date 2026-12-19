/**
 * THE INSTALLATION'S TWO HALVES (POD-8101; design "Many workspaces per machine process",
 * POD-8084, section 6.4).
 *
 * What a server start does for the installation rather than for one workspace: setup
 * enrollment, the update signing key and the coordinator's own update, the server move, the
 * tunnel and Connect, the children, telemetry, the in-process daemon link. Two functions,
 * because a later task runs the `machine` role of a self-hosted server as a child process:
 *
 * - {@link startInstallation} takes the data composition and reads rows only. It runs before
 *   the first live composition: the registry takes the facts it reads (`process.installation`).
 * - {@link startLiveInstallation} takes the live composition: what needs the registry's
 *   modules, the bus or the daemon links.
 *
 * A part is in the first only if it reads no field of the live composition but `data`.
 */
import { join } from 'node:path'
import { createLogger, describeError, getSinks } from '@podium/logger'
import { asMachineId, asUserId } from '@podium/model'
import { MEMBER_FENCE_HEADER, type UpdateTarget } from '@podium/protocol'
import {
  deleteLegacyInstancePasswordFile,
  hashPassword,
  readLegacyInstancePasswordHash,
} from '@podium/runtime/auth-store'
import {
  type ChildCommand,
  ChildSupervisor,
  type ChildSupervisorOptions,
  type SupervisedChildStatus,
} from '@podium/runtime/child-supervisor'
import {
  loadConfig,
  resolveAppUrl,
  resolveConnectBaseUrl,
  resolveDevArtifactOrigin,
  resolvePublicUrl,
  resolveUpdateFeedPolling,
} from '@podium/runtime/config'
import { installationPublicKeyWire } from '@podium/runtime/installation-identity'
import { stateDir } from '@podium/runtime/local-machine'
import { loadSupervisorState } from '@podium/runtime/machine-supervisor'
import {
  clearParentOutcome,
  readParentOutcome,
  requestParentEnrollment,
} from '@podium/runtime/parent-control'
import { applyPublicUrl } from '@podium/runtime/setup'
import { listenUserSocket, serverControlSocketPath } from '@podium/runtime/user-socket'
import { bootStage } from './boot-timing'
import { packagedServerVersion, serverBuildSourceDigest } from './build-version'
import { controlSocketHandler, moveRecoveryHandler } from './control-socket'
import { getFeatureStates } from './features'
import { adoptStagedFirstAdminPassword, applyEnvFirstAdminPassword } from './first-admin-password'
import {
  CHILD_PIPE_FORWARDED_HEADERS,
  type ChildPipe,
  createChildPipe,
  MACHINE_PIPE_FORWARDED_HEADERS,
} from './gateway/child-pipe'
import type { DaemonLinkFacts } from './gateway/daemon-link-kind'
import { FEED_SEND_QUEUE_MAX_BYTES } from './gateway/feed-send-budget'
import { NATIVE_BACKPRESSURE_LIMIT_BYTES } from './gateway/native-socket'
import { RELAY_SECRET_HEADER, relayDaemonLinkHeader, relayFactHeaders } from './gateway/relay-facts'
import { hostSignIns } from './host-sign-ins'
import { isAllowedHttpOrigin } from './http-cors'
import { MemberHasNoAccount } from './identity/member-credentials'
import { buildInstallationServices } from './installation-services'
import type { LiveComposition } from './live/live-composition'
import { MACHINE_CHILD_STOP_BOUND_MS, machineChildAddress } from './machine-child'
import {
  type MachineChildCall,
  machineChildAnswer,
  machineChildCallPath,
} from './machine-child-procedures'
import type { memberLinks } from './member-links'
import {
  convertArtifactKeys,
  convertPendingUploadRecords,
} from './migrations/artifact-key-conversion'
import { ConvertingLake } from './migrations/lake-parts-conversion'
import { connectClient } from './modules/connect/client'
import { ConnectPublisher } from './modules/connect/publisher'
import { SERVED_EFFECT_KINDS } from './modules/effects/published-input'
import { scheduleJob } from './modules/jobs/schedule'
import { localRefreshOf } from './modules/local-refresh'
import { grantHostMachineIfUnowned } from './modules/machines/host-grant'
import { OPERATIONS_CLEANUP } from './modules/operations/cleanup'
import { serverMoveAuthorization } from './modules/server-transfer/authorization'
import {
  legacyTransferInProgress,
  reconcileSafeServerTransferBoot,
} from './modules/server-transfer/journal'
import { serverMoveFaultHook } from './modules/server-transfer/operation'
import type { ServerTransferService } from './modules/server-transfer/service'
import {
  readNewestTargetPromotionMetadata,
  readPromotedTargetMetadata,
} from './modules/server-transfer/target-status'
import { DEVELOPMENT_SOURCE_ROOT, fleetHeadlessPlatforms } from './modules/updates/dev-bundle'
import {
  isRemoteUpdateConsumer,
  wireDevBundlePublisher,
} from './modules/updates/dev-publisher-wiring'
import { resolveDevelopmentRuntime } from './modules/updates/development-runtime'
import {
  createInstalledCoordinatorRestart,
  createInstalledCoordinatorUpdate,
} from './modules/updates/installed-restart'
import { startLocalUpdateParticipant } from './modules/updates/local-participant'
import type { UpdateReality } from './modules/updates/operation'
import { type ChannelFeed, DEV_FEED_ROUTE } from './modules/updates/release-target'
import { readOrCreateDevArtifactToken } from './modules/updates/signing-key'
import { createSourceRedeployRequest } from './modules/updates/source-redeploy'
import {
  refreshTargetsOnBoot,
  startTargetRefresh,
  timerSchedule,
} from './modules/updates/target-refresh'
import { updateOperationContext, websiteDigestReader } from './modules/updates/trpc'
import type { UpdateRollout } from './modules/updates/update-rollout'
import type { InstallationFacts, ServerProcess } from './server-process-context'
import { adoptLegacyHostMachine, completePreauthorizedSetup } from './setup-enrollment'
import type { PersistStep } from './shutdown'
import { createSignInCarryOver, type SignInCarryOver } from './sign-in-carry-over'
import {
  SYNC_CHILD_STOP_BOUND_MS,
  type SyncChildAddress,
  syncChildAddress,
  withSyncChildEffectKinds,
} from './sync-child'
import { wireTelemetry } from './telemetry'
import { TunnelHealthStore } from './tunnel-health'
import { updateParticipantSkip, updateParticipantSkipNote } from './update-participant-skip'
import { reportParkedUpstreamMutations } from './upstream-retirement'
import { servedWebIdentity, servedWebSourceDigest } from './web-bundle-stamp'
import { desktopWebDir, phoneWebDir } from './web-dirs'
import type { DataComposition } from './workspace-composition'
import { routedPath } from './workspace-edge'
import { runOutsideLogContext } from './workspace-log-context'

// The server's own namespace: these lines were the composition root's before they moved here.
const log = createLogger('server:http')

/** How often expired invitations and one-time codes are deleted. */
const IDENTITY_SWEEP_INTERVAL_MS = 60 * 60 * 1000

/** The Sync child's component in `/version` (POD-7767), and the machine child's (POD-8168). */
export interface SyncChildComponent extends SupervisedChildStatus {
  /** The child accepted its socket and answers: its paths are relayed to it. */
  readonly ready: boolean
  /** The sockets relayed to it now. */
  readonly sockets: number
}

/** A private child as the server's handle gives it to tests. */
export interface PrivateChildHandle {
  status(): SyncChildComponent
  address(): SyncChildAddress | undefined
  fetch(path: string): Promise<Response>
}

/** One supervised private child and the pipe to it (`private-child.ts`, `child-pipe.ts`). */
class PrivateChild {
  supervisor: ChildSupervisor | undefined
  private command: ChildCommand | undefined
  private readyPort: number | undefined
  /** Ready once, at least: the process reports itself ready only after its machine child. */
  readonly firstReady: Promise<void>
  private markReady!: () => void
  everReady = false

  constructor(
    readonly name: 'sync' | 'machine',
    readonly pipe: ChildPipe,
    private readonly addressOf: (
      command: ChildCommand,
      readyPort: number | undefined,
    ) => SyncChildAddress | undefined,
  ) {
    this.firstReady = new Promise((resolve) => {
      this.markReady = resolve
    })
  }

  start(input: {
    command: () => ChildCommand
    stopGraceMs: number
    onControlRequest?: ChildSupervisorOptions['onControlRequest']
    onStatus?: ChildSupervisorOptions['onStatus']
  }): void {
    this.supervisor = runOutsideLogContext(
      () =>
        new ChildSupervisor({
          name: this.name,
          // Read at every start: a restart gets a new secret (Windows).
          command: () => {
            this.readyPort = undefined
            this.command = input.command()
            return this.command
          },
          stopGraceMs: input.stopGraceMs,
          onReady: (ready) => {
            this.readyPort = ready.port
            this.everReady = true
            this.markReady()
          },
          ...(input.onControlRequest ? { onControlRequest: input.onControlRequest } : {}),
          ...(input.onStatus ? { onStatus: input.onStatus } : {}),
        }),
    )
  }

  /** The child's address while it is ready; undefined while it starts, backs off or stalls. */
  target(): SyncChildAddress | undefined {
    if (this.supervisor?.status().state !== 'running' || this.command === undefined)
      return undefined
    return this.addressOf(this.command, this.readyPort)
  }

  component(): SyncChildComponent | undefined {
    if (this.supervisor === undefined) return undefined
    return {
      ...this.supervisor.status(),
      ready: this.target() !== undefined,
      sockets: this.pipe.status().sockets,
    }
  }

  handle(): PrivateChildHandle | undefined {
    if (this.supervisor === undefined) return undefined
    return {
      status: () => this.component() as SyncChildComponent,
      address: () => this.target(),
      fetch: async (path: string) => {
        const target = this.target()
        if (target === undefined) throw new Error(`the ${this.name} child is not ready`)
        return 'unix' in target
          ? await fetch(`http://localhost${path}`, { unix: target.unix } as RequestInit)
          : await fetch(`http://127.0.0.1:${target.port}${path}`, {
              headers: { [RELAY_SECRET_HEADER]: target.secret },
            })
      },
    }
  }

  async close(): Promise<void> {
    await this.supervisor?.close()
  }
}

/** What {@link startInstallation} read and built: the rows-only half of the installation. */
export interface Installation extends InstallationFacts {
  /** Pre-upgrade device sign-ins (POD-6751): a server that built its own identity core only. */
  readonly signInCarryOver: SignInCarryOver | undefined
  /** Keeps Connect's record of where this server is reachable current (PDM-51). */
  readonly connect: ConnectPublisher
  /** What the tunnel utility last reported, for this server's public URL. */
  readTunnelHealth(): ReturnType<TunnelHealthStore['read']>
  readonly tunnelHealth: TunnelHealthStore
  /** Start the lake conversion's pass, once the server listens (the worker role's). */
  startLakeConversion(): void
  /** The Sync child and the background worker child of this process (POD-7767, POD-7291). */
  /** Start what serves once the listener is bound: the Connect publisher. */
  startServing(): void
  /** The local programs' control socket (POD-4640), on behalf of the HTTP app. */
  openControlSocket(deps: {
    port: number
    memberInvites: ReturnType<typeof memberLinks>
  }): Promise<void>
  /** The rows-only half's shutdown steps. */
  readonly persist: readonly PersistStep[]
}

/**
 * THE CHILDREN OF THIS PROCESS: the Sync child it relays `/feed` to (POD-7767), the machine child
 * it relays the live sockets to (POD-8168), and the background worker child that runs lane
 * `worker` (POD-7291). Built at start, started where the server's start says (after the listener
 * binds), closed with the background jobs: the machine child first.
 */
export class InstallationChildren {
  /** The Sync child, when this process relays `/feed` to one. */
  private readonly sync: PrivateChild | undefined
  /** The machine child, when this process relays the live sockets to one. */
  private readonly machine: PrivateChild | undefined
  private childrenClosing = false
  private backgroundWorkerChild: ChildSupervisor | undefined
  private startBackgroundChild: (() => void) | undefined
  private backgroundFilesPaused = false
  private jobsStarting: Promise<void> | undefined
  private jobsClosing = false

  constructor(
    private readonly process: ServerProcess,
    /** Where the Sync child runs: `off`, the production command, or a test's command. */
    readonly syncChildPlacement: ChildPlacement,
    /** Where the machine child runs, the same way (POD-8168). */
    readonly machineChildPlacement: ChildPlacement,
    /**
     * The facts a daemon link's kind is judged from, read here at the port (`daemon-link-kind.ts`):
     * the machine child reads them from the relay (POD-8168).
     */
    daemonLink: (request: Request) => DaemonLinkFacts,
  ) {
    const location = process.databaseLocation
    // The facts this process's trust boundary works out, as `/client`'s sign-in reads them.
    const facts = (request: Request): Record<string, string> =>
      relayFactHeaders(process.memberOfRequest.read().factsOf(process.observedRequest(request)))
    const noChildren = process.rehearsal
    this.sync =
      syncChildPlacement === 'off' || noChildren || process.recoveryOnly
        ? undefined
        : new PrivateChild(
            'sync',
            createChildPipe({
              name: 'sync',
              target: () => this.sync?.target(),
              relayHeaders: facts,
              forwardedHeaders: CHILD_PIPE_FORWARDED_HEADERS,
              sendQueueMaxBytes: FEED_SEND_QUEUE_MAX_BYTES,
              frameLimit: 'client',
            }),
            (command, readyPort) => syncChildAddress(location, command, readyPort),
          )
    // A recovery start relays `/daemon` alone, as a machine process of its own would serve it.
    this.machine =
      machineChildPlacement === 'off' || noChildren
        ? undefined
        : new PrivateChild(
            'machine',
            createChildPipe({
              name: 'machine',
              target: () => this.machine?.target(),
              relayHeaders: (request) => {
                const path = routedPath(request)
                return path === '/daemon' || path === '/machine'
                  ? { ...facts(request), ...relayDaemonLinkHeader(daemonLink(request)) }
                  : facts(request)
              },
              forwardedHeaders: MACHINE_PIPE_FORWARDED_HEADERS,
              // The child paces and drops on the client leg's pressure itself (the pressure
              // frames); this bound is the last resort, above its own mark.
              sendQueueMaxBytes: NATIVE_BACKPRESSURE_LIMIT_BYTES,
              reportsPressure: true,
            }),
            (command, readyPort) => machineChildAddress(location, command, readyPort),
          )
  }

  /** The Sync child's pipe, when this process relays `/feed` to one. */
  get syncPipe(): ChildPipe | undefined {
    return this.sync?.pipe
  }

  /** The machine child's pipe, when this process relays the live sockets to one. */
  get machinePipe(): ChildPipe | undefined {
    return this.machine?.pipe
  }

  /**
   * A call the machine child answers, on behalf of the client of `on` (POD-8168,
   * `machine-child-procedures.ts`); undefined without a machine child.
   */
  machineChildCall(on: Request): ((call: MachineChildCall) => Promise<unknown>) | undefined {
    const pipe = this.machine?.pipe
    if (pipe === undefined) return undefined
    return async (call) => {
      const { path, method, body } = machineChildCallPath(call)
      const answer = await pipe.call(on, path, {
        method,
        ...(body !== undefined ? { body } : {}),
        ...(call.signal ? { signal: call.signal } : {}),
      })
      return await machineChildAnswer(answer)
    }
  }

  /** Whether `path` is the machine child's, in this process (and a recovery start's `/daemon`). */
  relaysToMachine(path: string): boolean {
    if (this.machine === undefined) return false
    if (this.process.recoveryOnly) return path === '/daemon'
    return (
      path === '/client' ||
      path === '/daemon' ||
      path === '/machine' ||
      path.startsWith('/desktop-stream/') ||
      path.startsWith(`${DEV_FEED_ROUTE}/`)
    )
  }

  /** The Sync child's address while it is ready. */
  syncChildTarget(): SyncChildAddress | undefined {
    return this.sync?.target()
  }

  syncChildComponent(): SyncChildComponent | undefined {
    return this.sync?.component()
  }

  machineChildComponent(): SyncChildComponent | undefined {
    return this.machine?.component()
  }

  /** The Sync child, as the server's handle gives it to tests; undefined when none runs. */
  syncChildHandle(): PrivateChildHandle | undefined {
    return this.sync?.handle()
  }

  /** The machine child, as the server's handle gives it to tests; undefined when none runs. */
  machineChildHandle(): PrivateChildHandle | undefined {
    return this.machine?.handle()
  }

  /**
   * Resolves once the machine child said `ready` for the first time (at once without one): the
   * process reports itself ready only then (POD-8168).
   */
  machineChildFirstReady(): Promise<void> {
    return this.machine?.firstReady ?? Promise.resolve()
  }

  /** False until the machine child said `ready` once; true without one. */
  machineChildStarted(): boolean {
    return this.machine === undefined || this.machine.everReady
  }

  /**
   * THE SYNC CHILD (POD-7767): one Sync process of its own, started once the database is booted
   * and the listener is bound. It reads the database the boot migrated, on a private socket.
   */
  startSyncChild(productionCommand: () => ChildCommand): void {
    if (!this.sync || this.childrenClosing) return
    const command = placedCommand(this.syncChildPlacement, productionCommand)
    this.sync.start({
      // The served kinds are the build's list, whether or not this process holds a workspace
      // (POD-8148).
      command: () => withSyncChildEffectKinds(command(), SERVED_EFFECT_KINDS),
      stopGraceMs: SYNC_CHILD_STOP_BOUND_MS + 3_000,
    })
    this.process.started.add('sync.child')
  }

  /**
   * THE MACHINE CHILD (POD-8168): the `machine` role in a process of its own, started once the
   * database is booted and the listener is bound. Its asks on its lifecycle line (the update's
   * swap and handover) are passed up to this process's own supervisor, when it has one.
   */
  startMachineChild(
    productionCommand: () => ChildCommand,
    onControlRequest: ChildSupervisorOptions['onControlRequest'],
    onStatus?: ChildSupervisorOptions['onStatus'],
  ): void {
    if (!this.machine || this.childrenClosing) return
    this.machine.start({
      command: placedCommand(this.machineChildPlacement, productionCommand),
      stopGraceMs: MACHINE_CHILD_STOP_BOUND_MS + 3_000,
      onControlRequest,
      ...(onStatus ? { onStatus } : {}),
    })
    this.process.started.add('machine.child')
  }

  /** The background jobs' start, which a pause of the background file work waits for. */
  jobsStartingWith(starting: Promise<void>): void {
    this.jobsStarting = starting
  }

  /** The background worker child's status, while one runs. */
  backgroundWorker(): SupervisedChildStatus | undefined {
    return this.backgroundWorkerChild?.status()
  }

  /** Start the background worker child with `command` (POD-7291), unless a pause holds it. */
  startBackgroundWorker(options: {
    command: () => ChildCommand
    stopGraceMs: number
    stallMs?: number
  }): void {
    this.startBackgroundChild = () => {
      if (this.backgroundFilesPaused || this.jobsClosing) return
      // The process's child, restarted by whichever workspace's registry resumed it: its
      // supervisor is started outside that workspace's log context (POD-8104).
      this.backgroundWorkerChild = runOutsideLogContext(
        () =>
          new ChildSupervisor({
            name: 'background worker',
            command: options.command,
            stopGraceMs: options.stopGraceMs,
            ...(options.stallMs !== undefined ? { stallMs: options.stallMs } : {}),
          }),
      )
    }
    this.startBackgroundChild()
    this.process.started.add('worker.backgroundWorker')
  }

  /**
   * Pause and resume the background work that writes user files (a server move): this
   * process's background worker child. A workspace's registry takes it.
   */
  readonly backgroundFileWork = {
    pause: async (): Promise<void> => {
      this.backgroundFilesPaused = true
      await this.jobsStarting
      await this.backgroundWorkerChild?.close()
    },
    resume: (): void => {
      this.backgroundFilesPaused = false
      if (!this.jobsClosing) this.startBackgroundChild?.()
    },
  }

  /** No child starts from now on: the shutdown has begun. */
  stopStarting(): void {
    this.jobsClosing = true
    this.childrenClosing = true
  }

  /**
   * Stop the children; with the background job runners, before the store drains. The machine
   * child first (its sockets already got their going-away close from the pipe): its live
   * compositions close while the other children still run.
   */
  async close(): Promise<void> {
    this.stopStarting()
    await this.machine?.close()
    await Promise.all([this.backgroundWorkerChild?.close(), this.sync?.close()])
  }
}

/** Where a private child runs: not at all, the production command, or a test's command. */
export type ChildPlacement = 'child' | 'off' | { readonly command: () => ChildCommand }

function placedCommand(
  placement: ChildPlacement,
  productionCommand: () => ChildCommand,
): () => ChildCommand {
  return placement === 'child'
    ? productionCommand
    : (placement as { command: () => ChildCommand }).command
}

/**
 * Where this process's Sync child runs (POD-7767): an explicit role list never starts one
 * (hosted runs a `sync` pool), not even for a test.
 */
export function syncChildPlacementOf(
  process: Pick<ServerProcess, 'rolesNamed' | 'options'>,
): ChildPlacement {
  return process.rolesNamed ? 'off' : (process.options.syncChild ?? defaultPlacement())
}

/**
 * Where this process's machine child runs (POD-8168): as the Sync child's, never with a role
 * list, and never beside a test's in-process machine role.
 */
export function machineChildPlacementOf(
  process: Pick<ServerProcess, 'rolesNamed' | 'options' | 'runs'>,
): ChildPlacement {
  if (process.rolesNamed || process.runs.machine) return 'off'
  return process.options.machineChild ?? defaultPlacement()
}

/** A test run starts no child unless it says so. */
function defaultPlacement(): ChildPlacement {
  const env = globalThis.process.env
  return env.VITEST !== undefined || env.NODE_ENV === 'test' ? 'off' : 'child'
}

/**
 * THE INSTALLATION'S ROWS-ONLY HALF. Reads and writes rows of the data composition's workspace
 * and files of the state directory; builds no registry and reads none. Installs the facts the
 * registry takes in `process.installation`.
 */
export async function startInstallation(
  process: ServerProcess,
  api: DataComposition,
): Promise<Installation> {
  const { capabilities, hostMachine, recoveryOnly, rehearsal, runs, started } = process
  const { store, credentials, identity } = api
  const env = globalThis.process.env
  // THE ONE-TIME WORK OF A START is the parent's (POD-8168): a self-hosted server's machine child
  // reads the facts its parent made, and repeats none of the conversions, the setup enrollment
  // or the reports its parent did before it started the child.
  const oneTimeWork = !recoveryOnly && !process.machineChild
  // Artifacts stored before the blob store under names that are not key segments move to
  // their encoded keys, once, before anything serves them (POD-7054).
  if (oneTimeWork && process.fileStorage.backend === 'local') {
    await convertArtifactKeys({ stateDir: stateDir(), log, fence: process.fence })
    // Composer uploads kept their records in meta.json files; those become rows (POD-7055).
    await convertPendingUploadRecords({
      stateDir: stateDir(),
      records: store.pendingUploads,
      log,
      fence: process.fence,
    })
  }
  // The installation identity follows server authority across transfers.
  const installationIdentity = await store.secrets.installationIdentity()
  const installationPublicKey = installationPublicKeyWire(installationIdentity)
  // In the store's server_secrets, read through its lifecycle port (POD-6994).
  const updateSigningKey = capabilities.instanceSigningKey
    ? await process.database.updateSigningKey({
        allowCreate: oneTimeWork && (await store.machines.listMachines()).length === 0,
      })
    : undefined
  if (capabilities.serverTransfer && !process.machineChild) {
    const activeServerMove = (await store.operations.active()).find(
      (row) => row.kind === 'server-move',
    )?.operation
    reconcileSafeServerTransferBoot(stateDir(), activeServerMove)
  }
  // BUILD IDENTITY and PUBLISHER CAPABILITY are different facts. A development
  // server normally runs from the installed bundle (therefore uses installed
  // swap/rollback/handover) while PODIUM_DEV_SOURCE_ROOT gives it the checkout
  // from which it may mint the next bundle. Production services omit the opt-in.
  const development = resolveDevelopmentRuntime({
    // The release define matches process.env, which this function's parameter shadows.
    packagedVersion: packagedServerVersion(),
    sourceRunRoot: DEVELOPMENT_SOURCE_ROOT,
  })
  const devArtifactToken = readOrCreateDevArtifactToken()
  /**
   * The version the parent installed for THIS operation, which is the version
   * the handover's health gate must see the successor serving. Written by the
   * update ask, read by the restart ask — the producer finding 15 said the
   * parameter did not have.
   */
  let pendingCoordinatorVersion: string | undefined
  /**
   * BY CONSTRUCTION, NOT BY PROBE (PDM-26). `canRestartServer` is derived from
   * `requestCoordinatorRestart` being present (operation.ts), and under
   * `fleet-only` the deployment replaces this binary itself — so the honest way
   * to say "there is no server step here" is to not have one, rather than to
   * rely on a container happening to have no parent supervisor.
   */
  const requestCoordinatorRestart =
    !capabilities.selfUpdate || !hostMachine || process.fleetOnly
      ? undefined
      : development.runningFromSource
        ? createSourceRedeployRequest({ instanceId: process.instanceId })
        : createInstalledCoordinatorRestart({
            instanceId: process.instanceId,
            port: () => process.port(),
            pendingVersion: () => pendingCoordinatorVersion,
          })
  const prepareCoordinatorUpdate =
    !capabilities.selfUpdate ||
    !hostMachine ||
    process.fleetOnly ||
    development.runningFromSource ||
    !updateSigningKey
      ? undefined
      : createInstalledCoordinatorUpdate({
          pinnedPubkey: updateSigningKey.publicKey,
          onInstalled: (version) => {
            pendingCoordinatorVersion = version
          },
        })
  /**
   * LATE-BOUND, because the two halves are constructed in this order and cannot
   * be reordered: the updates service (inside the registry) owns the resolver,
   * and the dev feed's address, fence, trust root and credential all come from
   * the publisher wiring (`startLiveInstallation`), which needs the registry to
   * exist first.
   *
   * A function rather than a value, so a Settings write to Public URL — or a
   * remote machine joining the fleet — is followed without a restart, the same
   * discipline every other read on this path uses.
   */
  let devChannelFeed: (() => ChannelFeed | undefined) | undefined
  // LEGACY(remove-after: 2027-06): bootstrap and sweep pre-upgrade device sign-ins.
  // The sign-in carry-over (POD-6751) is built below; the same hourly timer sweeps its
  // leftovers.
  let signInCarryOver: SignInCarryOver | undefined
  let stopIdentitySweep = (): void => {}
  if (!recoveryOnly && !rehearsal && runs.worker) {
    started.add('worker.signInCarryOverSweep')
    const signInCarryOverSweep = setInterval(() => {
      void signInCarryOver
        ?.sweep()
        .catch((err) => log.warn('sign-in carry-over sweep failed; the next hour retries', { err }))
    }, IDENTITY_SWEEP_INTERVAL_MS)
    signInCarryOverSweep.unref?.()
    stopIdentitySweep = () => clearInterval(signInCarryOverSweep)
  }
  const setupStarted = performance.now()
  if (oneTimeWork) {
    const supervisorSetup = hostMachine ? loadSupervisorState(stateDir()) : undefined
    const setupRequest = supervisorSetup?.setupEnrollment
    if (hostMachine && setupRequest && !supervisorSetup?.enrolledPublicKey) {
      const stagedHash = readLegacyInstancePasswordHash()
      const passwordHash =
        stagedHash ?? (env.PODIUM_PASSWORD ? await hashPassword(env.PODIUM_PASSWORD) : undefined)
      const receipt =
        (await completePreauthorizedSetup(
          store,
          credentials,
          installationIdentity.installationId,
          setupRequest,
          passwordHash,
        )) ??
        // A host upgraded from 0.1.0 staged this request to re-key its legacy row (POD-5931).
        (await adoptLegacyHostMachine(store, installationIdentity.installationId, setupRequest))
      if (receipt) {
        // Credential activation and enrollment committed together. Files and parent RPC happen afterwards.
        // The actor has a password now: the staged one, or an earlier one that wins.
        // Either way the staged file has nothing left to give.
        if (stagedHash && receipt.actor && (await credentials.hasPassword(receipt.actor)))
          deleteLegacyInstancePasswordFile()
        try {
          if (!rehearsal)
            await requestParentEnrollment({
              action: 'confirm',
              agentExecution: receipt.agentExecution,
              setupRequestId: receipt.requestId,
              publicKey: receipt.publicKey,
              installationId: receipt.installationId,
            })
        } catch (error) {
          log.warn('setup enrollment committed; parent confirmation will retry', { err: error })
        }
      }
    } else if (!setupRequest) {
      // Existing installations may still have a staged login password. This never creates a machine.
      const adopted = await adoptStagedFirstAdminPassword({ users: store.users, credentials })
      if (adopted.outcome === 'adopted' && adopted.userId)
        await grantHostMachineIfUnowned(store, hostMachine, adopted.userId)
      const applied = await applyEnvFirstAdminPassword({ users: store.users, credentials })
      if (applied.applied && applied.userId)
        await grantHostMachineIfUnowned(store, hostMachine, applied.userId)
    }
  }
  bootStage('setup enrollment', setupStarted)
  // RETIRED at POD-309: the node⇄hub dialer (`UpstreamSync`) and the issue write
  // forwarder (`UpstreamForwarder`) were constructed here when config.json carried an
  // `upstream` block. Federation is deferred, not cancelled (, ADR 5 D1);
  // what survives it is the SEAM — authority/feed identity, outbox attribution,
  // the reserved node-peer caps, and kernel ports with no transport baked in —
  // none of which is wired from this composition root.
  //
  // Anything an operator had QUEUED in `upstream_outbox` when this build lands is
  // parked, not discarded: `reportParkedUpstreamMutations` is the operator-visible
  // half of that (ADR 5 D8: "silent discard of poison/pending work is forbidden").
  if (oneTimeWork) await reportParkedUpstreamMutations(store.sync, store.events)
  // Telemetry. The server is the sole emitter (D10). The install id is minted here, once,
  // when a tier is on by default (never on a query-only recovery boot); a failure must never
  // stop the server booting. The reporter itself is the live half's: it reads the bus.
  if (oneTimeWork) await store.settings.ensureTelemetryIdentity().catch(() => false)
  // Keeps Connect's record of where this server is reachable current. Started
  // once the listener is up; reads PODIUM_CONNECT and the public URL per tick,
  // so both land without a restart. The base URL is a boot fact.
  const tunnelHealth = new TunnelHealthStore()
  const readTunnelHealth = () => tunnelHealth.read(process.claimedPublicUrl())
  const connect = new ConnectPublisher({
    client: connectClient({
      baseUrl: resolveConnectBaseUrl(process.config, env),
      identity: () => installationIdentity,
    }),
    identity: () => installationIdentity,
    publicUrl: () => process.claimedPublicUrl(),
    enabled: async () => (await store.settings.resolve('connectEnabled')).value,
    log: createLogger('server:connect'),
    baseUrl: resolveConnectBaseUrl(process.config, env),
  })
  // SIGN-INS FROM BEFORE SHARED SIGN-IN (POD-6751): only on a server that
  // built its own identity core, and not on a store that cannot be written.
  // The period is fixed here, after the migrations and the local identity
  // upgrade and before the server listens. Read by the HTTP app: the api process's.
  if (identity.local && !recoveryOnly && runs.api) {
    signInCarryOver = createSignInCarryOver({
      store: store.signInCarryOver,
      identity: identity.workspace,
      memberOfRequest: process.memberOfRequest.read(),
      originAllowed: (origin, request) =>
        isAllowedHttpOrigin(
          origin,
          new URL(request.url).host,
          process.allowedOrigins,
          process.capabilities.mode,
        ),
      audit: (command, actor, detail) => store.users.audit(command, actor, detail),
    })
    await signInCarryOver.start()
  }
  // Reconcile the recovery-snapshot catalogue with what is actually on disk and,
  // if anything is unproved, queue ONE background verifier (POD-3068). Not
  // awaited and not on the readiness path: proving a snapshot reads a whole
  // database, and boot may not wait for that any more than a request may.
  // This is also where a 0.1.0 install's existing `<db>.backup-v*` files and the
  // boot migration's own snapshots first enter the catalogue.
  //
  // LEGACY(remove-after: 2027-05): moves keys stored before the vault into it; removing it ends direct upgrades from versions before 2026-11 and drops the accounts table
  // First the old plaintext keys leave the retained snapshots (POD-7252), on a
  // worker thread and off the readiness path: a scrubbed snapshot changes size,
  // so it is catalogued and proved after the scrub, not before it. With nothing
  // to scrub this settles at once. It never rejects.
  if (runs.worker) {
    started.add('worker.snapshotCatalogue')
    void store
      .scrubLegacySnapshots()
      .then(() => store.discoverDatabaseSnapshots())
      .catch((error: unknown) =>
        log.error('reconciling the recovery-snapshot catalogue failed', { err: error }),
      )
  }

  // Legacy reads remain available while the background pass splits the lake.
  // Mirror writes join the same per-file conversion before touching its parts.
  const lakeConversionAbort = new AbortController()
  const lake = !recoveryOnly
    ? new ConvertingLake({
        stateDir: stateDir(),
        rows: store.conversations.mirror,
        blobs: api.files,
        workspaceId: api.id,
        log,
        fence: process.fence,
        signal: lakeConversionAbort.signal,
        // Parts on a bucket take no local disk, so there is nothing to preflight.
        ...(process.fileStorage.backend === 'local' ? {} : { freeBytes: undefined }),
      })
    : undefined
  let lakeConversionWork: Promise<unknown> | undefined
  let controlSocket: { close(): Promise<void> | void } | undefined
  const installation: Installation = {
    identity: installationIdentity,
    publicKey: installationPublicKey,
    updateSigningKey,
    development,
    devArtifactToken,
    requestCoordinatorRestart,
    prepareCoordinatorUpdate,
    updateBackup: process.options.asMachineChild?.updateBackup ?? store,
    transferOwner: process.options.asMachineChild?.transferOwner ?? store,
    devChannelFeed: () => devChannelFeed?.(),
    useDevChannelFeed: (feed) => {
      devChannelFeed = feed
    },
    workspaceId: api.id,
    lake,
    // The server move, the update reconciler and their operation kinds: one installation's,
    // so only a server with its own machine has them (POD-8148).
    services:
      capabilities.hostMachine && capabilities.serverTransfer
        ? buildInstallationServices
        : undefined,
    signInCarryOver,
    connect,
    tunnelHealth,
    readTunnelHealth,
    startServing: () => {
      // Connect advertises where this server's HTTP app is reached: the api's.
      if (!recoveryOnly && !rehearsal && runs.api) {
        connect.start()
        started.add('api.connectPublisher')
      }
    },
    startLakeConversion: () => {
      // The conversion's pass is the worker's (POD-8102, design 2.6): it reads and writes
      // files, and holds no session.
      // Its pass joins the mirror's writes file by file, in memory: it runs where they are
      // written, so in a self-hosted server's machine child, when it has one (POD-8168).
      const writesHere = process.machineChild
        ? true
        : runs.worker && machineChildPlacementOf(process) === 'off'
      if (!lake || !writesHere || rehearsal) return
      started.add(process.machineChild ? 'machine.lakeConversion' : 'worker.lakeConversion')
      lakeConversionWork = lake.run().catch((err) => {
        if (!lakeConversionAbort.signal.aborted) {
          log.warn('transcript lake conversion paused; will resume on restart', { err })
        }
      })
    },
    // THE LOCAL PROGRAMS' CONTROL SOCKET is the HTTP app's, so the api process's: a self-hosted
    // server's parent, never its machine child (POD-8168).
    openControlSocket: async ({ port, memberInvites }) => {
      // Local programs (the quick-tunnel utility first) reach this server on a
      // user-only unix socket; a new public URL written there reaches Connect at
      // once instead of on the publisher's 5-minute tick (POD-4640). A socket that
      // cannot be bound costs only that; the server serves regardless.
      // The local programs' control plane answers on behalf of the HTTP app.
      const { connect } = installation
      controlSocket =
        recoveryOnly || rehearsal || !capabilities.controlSocket || !runs.api
          ? undefined
          : await listenUserSocket(
              serverControlSocketPath({ instanceId: process.instanceId }),
              controlSocketHandler({
                ...(capabilities.hostSignIn &&
                identity.workspace.core.capabilities().adminEndDeviceSignIn
                  ? {
                      hostSignIns: hostSignIns(
                        identity.workspace,
                        (deviceSignInId) => process.sockets.revokeClientCredential(deviceSignInId),
                        installation.signInCarryOver,
                      ),
                    }
                  : {}),
                tunnelHealth: (report) => installation.tunnelHealth.report(report),
                diagnostics: async () => ({
                  connect: await connect.diagnostics(),
                  tunnelHealth: installation.readTunnelHealth(),
                }),
                publishConnect: () => connect.republish(),
                setPublicUrl: (url, opts) => {
                  const result = applyPublicUrl(url, opts)
                  if (result.ok && result.changed) connect.publicUrlChanged()
                  return result
                },
                // `podium setup` sets the first admin's password on the running server
                // (POD-3274): auth.json is only read by a first boot.
                loginPassword: {
                  isSet: async () => {
                    const admin = await store.users.earliestAdmin()
                    return admin ? await credentials.hasPassword(asUserId(admin.id)) : false
                  },
                  set: async (password) => {
                    const admin = await store.users.earliestAdmin()
                    if (!admin) return { ok: false, error: 'this instance has no admin account' }
                    const userId = asUserId(admin.id)
                    try {
                      await credentials.setPassword(userId, password)
                    } catch (error) {
                      if (!(error instanceof MemberHasNoAccount)) throw error
                      return { ok: false, error: error.message }
                    }
                    await grantHostMachineIfUnowned(store, hostMachine, userId)
                    return { ok: true }
                  },
                },
                // `podium auth recovery-link`: the host-local way back in (POD-6298).
                memberRecovery: async (email) => {
                  try {
                    const invite = await memberInvites.createHostRecovery(email)
                    const url = new URL(
                      resolveAppUrl(loadConfig(), env) ||
                        resolvePublicUrl(loadConfig(), env) ||
                        `http://127.0.0.1:${port}`,
                    )
                    url.hash = `invite=${invite.token}`
                    return { ok: true, url: url.href, expiresAt: invite.expiresAt }
                  } catch (error) {
                    return {
                      ok: false,
                      error: error instanceof Error ? error.message : 'recovery link refused',
                    }
                  }
                },
              }),
              'server control socket',
            ).catch((error: unknown) => {
              log.warn('control socket unavailable; local programs cannot reach this server', {
                err: error,
              })
              return undefined
            })
      if (controlSocket) started.add('api.controlSocket')
    },
    persist: [
      // A sweep that outlives the server would delete against a closed store.
      ['identity.stopSweep', stopIdentitySweep],
      ['controlSocket.close', async () => await controlSocket?.close()],
      ['connect.stop', () => connect.stop()],
      [
        'lake.stopConversion',
        async () => {
          lakeConversionAbort.abort()
          await lakeConversionWork
          await lake?.settled()
        },
      ],
    ],
  }
  process.installation.install(installation)
  return installation
}

/** What {@link startLiveInstallation} built: the half that needs the registry. */
export interface LiveInstallation {
  /** Only so telemetry.preview can show the REAL report. */
  readonly telemetry: ReturnType<typeof wireTelemetry>
  readonly devPublisher: Awaited<ReturnType<typeof wireDevBundlePublisher>>
  /**
   * THE SERVER'S UPDATE ROLLOUT (POD-8160 option c, POD-8190; `modules/updates/update-rollout.ts`):
   * this installation's update service, its operations engine and the machines' space checks,
   * handed to the requests it serves. Only the single-process self-hosted server has it; POD-8168
   * takes it when the machine role moves to a child process.
   */
  readonly updateRollout: UpdateRollout
  /** `/version`'s providers that read the registry. */
  readonly version: {
    visibilityGrade(): string
    updateTarget(): UpdateTarget | undefined | Promise<UpdateTarget | undefined>
    daemonConnected(): boolean
  }
  /** Start the deferred source-move poll or the local recovery socket once the listener is bound. */
  startServing(): Promise<void>
  /** Stop the server-move polls (the listen failure's close path). */
  stopPolls(): void
  /**
   * Resolve the update targets, run the reconciler's boot sweep and arm the delayed refresh:
   * the worker's. Resolves when health may be exposed.
   */
  resolveTargetsOnBoot(): Promise<void>
  /** Open the local programs' control socket (POD-4640), once the server serves. */
  /** The live half's shutdown steps. */
  readonly persist: readonly PersistStep[]
}

/**
 * Telemetry. The server is the sole emitter (D10). Usage is on unless turned off, crash is off
 * unless turned on (POD-5922). Wiring is unconditional and consent is read fresh per
 * record/flush (D4/D9), so a tier that is off collects NOTHING, and a change takes effect
 * without a restart.
 */
async function wireInstallationTelemetry(
  registry: LiveComposition['registry'],
  store: LiveComposition['data']['store'],
): Promise<ReturnType<typeof wireTelemetry>> {
  let telemetryMachineCount = (await registry.live.machines.listMachines()).length
  // A machine joins, is renamed or revoked in whichever process serves the request: the count
  // follows the saved machine records (POD-7810).
  const records = localRefreshOf(store)
  const offMachines = records.on(['machine'], async () => {
    telemetryMachineCount = (await registry.live.machines.listMachines()).length
  })
  const wiring = wireTelemetry({
    bus: registry.live.bus,
    records,
    machineCount: () => telemetryMachineCount,
    // Labs flags let reports from Podium's own development and test installs
    // (Podium development on) be told apart from everyone else's.
    labs: async () =>
      getFeatureStates(await store.settings.getSettings())
        .flags.filter((flag) => flag.enabled)
        .map((flag) => flag.id),
    loadConfig: async () => await store.settings.telemetryConfig(),
  })
  return {
    ...wiring,
    stop: () => {
      offMachines()
      wiring.stop()
    },
  }
}

/**
 * The installation's server move (POD-8148): absent on a server without its own machine. Only a
 * `server-move` operation reads it in {@link startLiveInstallation}, and that kind is registered
 * on the engine only together with the service: the engine abandons a row of a kind it does not
 * know before it asks for the row's reality or context.
 */
function serverTransferOf(registry: LiveComposition['registry']): ServerTransferService {
  const service = registry.live.serverTransfer
  if (service === undefined) throw new Error('this server has no server move service')
  return service
}

/** The receipt of the birth-ref backfill (#474) in `workspace_meta`. */
const BIRTH_REFS_MIGRATION = 'session-birth-refs-v1'

/**
 * THE REPAIRS OF AN INSTALL FROM BEFORE A CHANGE (POD-8103): each behind its receipt, so a start
 * after the first reads two settings and writes nothing. Exported for its test.
 */
export async function repairOldInstall(
  registry: LiveComposition['registry'],
  store: LiveComposition['data']['store'],
): Promise<void> {
  // LEGACY(remove-after: 2027-06): repairs installs from before memberships; removing it drops that repair
  await registry.services.issues.recoverLegacyMembership()
  if (!(await store.settings.dataMigrationComplete(BIRTH_REFS_MIGRATION))) {
    // LEGACY(remove-after: 2027-06): backfills birth refs of sessions from before them; removing it drops that repair
    await registry.live.sessions.repository.backfillBirthRefs()
    await store.settings.completeDataMigration(BIRTH_REFS_MIGRATION)
  }
}

/**
 * THE INSTALLATION'S LIVE HALF: telemetry on the bus, the dev bundle publisher and the update
 * participant on the updates service, the operations adopted from the previous process, the
 * server move's deferred adoption, the in-process daemon link and the control socket.
 */
export async function startLiveInstallation(
  process: ServerProcess,
  machine: LiveComposition,
): Promise<LiveInstallation> {
  const { capabilities, hostMachine, recoveryOnly, rehearsal, serverPlacement, started } = process
  const {
    registry,
    data: { store },
  } = machine
  const installation = process.installation.read() as Installation
  const env = globalThis.process.env
  const appVersion = process.appVersion
  const development = installation.development
  const { prepareCoordinatorUpdate, requestCoordinatorRestart } = installation
  const updateBackup = installation.updateBackup ?? registry.sessionStore
  // THE REPAIRS OF INSTALLS FROM BEFORE A CHANGE, run once per start and never in a workspace
  // load (POD-8102 design point 11, POD-8103): a hosted workspace was never such an install.
  if (!recoveryOnly || rehearsal) await repairOldInstall(registry, store)
  const telemetry = await wireInstallationTelemetry(registry, store)
  const developmentSourceRoot = development.publisherSourceRoot
  let artifactOrigin: string | undefined
  if (!rehearsal && capabilities.devUpdateFeed && developmentSourceRoot) {
    try {
      artifactOrigin = resolveDevArtifactOrigin(process.config)
    } catch (error) {
      // Publishing to other machines is optional; its address must never prevent their
      // daemon links from starting. An unusable origin follows the unset, local-only path.
      const setting =
        env.PODIUM_DEV_ARTIFACT_BASE_URL === undefined
          ? 'config.publicUrl'
          : 'PODIUM_DEV_ARTIFACT_BASE_URL'
      const warning = `${setting} cannot be used as a remote development artifact origin; the development bundle publisher is local-only`
      const reason = describeError(error)
      // Hosts calling startServer directly may have no logging sink. Keep this startup
      // warning visible on their inherited stderr too.
      if (getSinks().length === 0) {
        globalThis.process.stderr.write(`[podium:server:http] WARN ${warning}: ${reason}\n`)
      } else {
        log.warn(warning, { reason })
      }
    }
  }
  const devPublisher = await wireDevBundlePublisher({
    sourceRoot: rehearsal || !capabilities.devUpdateFeed ? undefined : developmentSourceRoot,
    instanceId: process.instanceId,
    artifactOrigin,
    localArtifactOrigin: () => `http://127.0.0.1:${process.port()}`,
    hasRemoteUpdateConsumers: async () =>
      (await store.machines.listMachines()).some(
        (row) => !row.revokedAt && isRemoteUpdateConsumer(row, hostMachine?.id),
      ),
    // FLEET-SCOPED darwin production: this host mints a Mac
    // bundle when a Mac has enrolled, and not otherwise. Read at build time, from the
    // inventories the daemons themselves reported.
    fleetPlatforms: async () =>
      fleetHeadlessPlatforms((await store.machines.listMachines()).filter((row) => !row.revokedAt)),
    // A proposal answers what THIS running server would change by building HEAD.
    // Fleet skew belongs to rollout; it must never move the build's changelog baseline.
    proposalRunningVersion: appVersion,
    ...(serverBuildSourceDigest() ? { proposalRunningSha: serverBuildSourceDigest() } : {}),
    artifactToken: installation.devArtifactToken,
    // The process's targets (POD-8192): the installation's `dev` publications land there.
    setTarget: async (target) => await process.channelTargets.setTargetFromProducer(target),
    setTargetUnavailable: async (reason) =>
      await process.channelTargets.setTargetUnavailable('dev', reason),
    // The publish handoff (spec §6 step 4). Publisher and updater share this
    // process on a source host, so "go and pull what I just wrote" is a call.
    refreshDevTarget: async () => await process.channelTargets.refreshTarget('dev'),
    signingKey: installation.updateSigningKey?.privateKey,
    locks: registry.services.locks,
  })
  // COMPOSITION-OWNED, because only this root knows both halves: the resolver
  // lives in the updates service and the dev feed's address, fence, trust root
  // and credential all come from the publisher wiring. Installed servers with
  // no publisher return nothing here and simply have no dev feed to pull.
  installation.useDevChannelFeed(devPublisher.channelFeed)

  /** One real host participant when an installed parent can apply its grants. */
  const localUpdateParticipant =
    hostMachine &&
    env.PODIUM_MACHINE_UPDATE_OWNER !== 'supervisor' &&
    !recoveryOnly &&
    !rehearsal &&
    env.PODIUM_E2E_DISABLE_LOCAL_UPDATE_PARTICIPANT !== '1' &&
    !development.runningFromSource &&
    installation.updateSigningKey &&
    prepareCoordinatorUpdate &&
    requestCoordinatorRestart
      ? startLocalUpdateParticipant({
          machineId: hostMachine.id,
          appVersion,
          runtimeDir: join(stateDir(), 'runtime'),
          pinnedPubkey: installation.updateSigningKey.publicKey,
          machines: registry.live.machines,
          /**
           * THE SAME SEAM THE DAEMON PATH USES (POD-2741).
           *
           * `onUpdateStatus` in relay.ts calls the service and then the fleet
           * bridge, because the same frame is the running operation's progress
           * event. Handing this participant the bare service left the second
           * half undone for the one machine that reports without a socket: the
           * coordinator refused a target in 264 ms, the service recorded
           * `rejected`, and the operation's place sat at `granted` for the full
           * 150 s a caller was willing to wait — because nothing told it to
           * look. It settled only when some unrelated daemon reconnect happened
           * to fire the bridge, which is why the gate row flipped run to run.
           */
          updates: {
            onStatus: async (machineId, status) => {
              await registry.live.updates.onStatus(machineId, status)
              const fleetChanged: Promise<void> | undefined =
                registry.live.updateFleetBridge?.onFleetChanged()
              await fleetChanged
            },
          },
          connected: (machineId) => registry.live.bus.emit('machine.connected', { machineId }),
        })
      : undefined
  /**
   * SAY WHEN THIS MACHINE IS ABOUT TO VANISH FROM ITS OWN FLEET (POD-2721).
   *
   * Declining the participant is not only "no updates here". The participant is
   * also what reports this machine's build and what makes it count as `online`,
   * so a coordinator that skips it keeps whatever version it last managed to
   * report and shows `online: false` for the rest of its uptime — which is
   * exactly how the incident looked from the fleet table, and which took a
   * process listing and a pidfile to explain.
   *
   * A packaged coordinator declining is the surprising case and the one worth a
   * warning; a source checkout, and the two deployments that have DECLARED they
   * own this binary (`updateScope: 'fleet-only'`, or a supervising daemon that
   * applies our grants), are documented shapes and stay quiet. Which reason gets
   * named is `updateParticipantSkip`, tested there.
   */
  if (hostMachine && localUpdateParticipant === undefined) {
    const { why, level } = updateParticipantSkip({
      fleetOnly: process.fleetOnly,
      supervisorOwnsUpdates: env.PODIUM_MACHINE_UPDATE_OWNER === 'supervisor',
      runningFromSource: development.runningFromSource,
      recoveryOnly,
      participantDisabledForRun: env.PODIUM_E2E_DISABLE_LOCAL_UPDATE_PARTICIPANT === '1',
    })
    log[level](updateParticipantSkipNote(why))
  }

  const adoptionStarted = performance.now()
  const bootTargetPromotion = capabilities.serverTransfer
    ? readNewestTargetPromotionMetadata(stateDir())
    : undefined
  /**
   * ADOPT WHATEVER THE PREVIOUS PROCESS WAS DOING (POD-2097/POD-2098, spec §3.4).
   *
   * The process that runs an update is the process an update replaces, so a
   * successor booting with an operation still open is the NORMAL path, not the
   * exceptional one. Each live operation is handed to its kind to be re-derived
   * from OBSERVABLE FACTS — never from what the dead process believed:
   *
   *  - `appVersion` is this binary's own identity. It is the whole answer to
   *    "did the server reach the target?", and getting it wrong in the other
   *    direction is today's silent bug: a rollback re-offers the same update
   *    instead of saying the swap failed.
   *  - `servedWebDigest` is the WEBSITE's — both dists, via the same reader the
   *    request path uses (POD-1980), so a phone export left behind is not read
   *    as a finished web step.
   *  - `machineDirectory` is the daemons' handshakes, which is the fact that
   *    outlives the coordinator; in-memory convergence state does not.
   *
   * IT RUNS HERE, not with the other module bootstrapping, because the update
   * kind's runners need the publisher, the redeploy request and the served
   * stamps — none of which exist before this line — and it must still precede
   * `serveNative` (server.ts), so no client can observe a stale operation this
   * boot was going to correct.
   */
  const updateOperationBoot = async () =>
    updateOperationContext({
      updates: registry.live.updates,
      operations: registry.live.operations,
      // The host's own channel, resolved per boot (POD-2189) — see
      // `UpdatesService.operationChannel`. This root is the ADOPTION path, so a
      // literal here also decided which channel a resumed operation was read
      // back against.
      channel: await registry.live.updates.operationChannel(serverPlacement),
      appVersion: () => appVersion,
      sourceDigest: serverBuildSourceDigest,
      serverInstallKind: development.runningFromSource ? 'source' : 'installed',
      serverPlacement,
      ...(process.desktopSupervised ? { desktopSupervised: true } : {}),
      preflightDatabaseBackup: async () => await updateBackup.preflightUpdateBackup(),
      seedDatabaseBackup: async (target) => {
        await updateBackup.seedUpdateBackup(target)
      },
      discardDatabaseBackupSeed: () => updateBackup.discardUpdateBackupSeed(),
      latestDatabaseSnapshot: () => updateBackup.latestDatabaseSnapshot(),
      ...(prepareCoordinatorUpdate ? { prepareCoordinatorUpdate } : {}),
      legacyTransferActive: () =>
        capabilities.serverTransfer && legacyTransferInProgress(stateDir()),
      ...(requestCoordinatorRestart ? { requestCoordinatorRestart } : {}),
      ...(devPublisher.requestWebRebuild
        ? { requestWebRebuild: devPublisher.requestWebRebuild }
        : {}),
      servedWebDigest: () => servedWebSourceDigest(desktopWebDir()),
      servedMobileWeb: () => servedWebIdentity(phoneWebDir()),
    })
  //
  // AND IT CANNOT STOP THIS BOOT (POD-2147). Every fact the reality lookup
  // gathers below can throw — a machine row with a shape this binary does not
  // expect, a version string it cannot parse, a store read that fails — and
  // this is awaited before `serveNative`. `adoptOnBoot` contains all of it and
  // resolves regardless, abandoning the operations it cannot resume, so the
  // bare await here is safe by the engine's own contract rather than by a catch
  // at this call site. The server that cannot boot is the one that has to apply
  // the update that fixes it.
  // Preserve the parent supervisor's rollback/refusal context for update adoption.
  const parentReport = readParentOutcome()?.why
  const durableUsers = registry.sessionStore.users
  const serverMoveCrash = capabilities.serverTransfer ? serverMoveFaultHook() : undefined
  if (!recoveryOnly)
    await registry.live.operations.engine.adoptOnBoot(
      async (row) => {
        if (row.kind === 'server-move') {
          const details = row.operation?.details
          const targetMachineId =
            details && typeof details === 'object' && typeof details.targetMachineId === 'string'
              ? details.targetMachineId
              : undefined
          return {
            promoted: bootTargetPromotion?.state === 'promoted' ? bootTargetPromotion : null,
            promoting: bootTargetPromotion?.state === 'promoting' ? bootTargetPromotion : null,
            journal: serverTransferOf(registry).status(),
            machineId: hostMachine?.id,
            targetOnline:
              targetMachineId !== undefined &&
              registry.live.machines.linkedHere(asMachineId(targetMachineId)),
            now: Date.now(),
          }
        }
        return {
          appVersion,
          servedWebDigest: websiteDigestReader(
            () => servedWebSourceDigest(desktopWebDir()),
            () => servedWebIdentity(phoneWebDir()),
          )?.(),
          machineDirectory: await registry.live.updates.fleet(),
          ...(parentReport ? { parentReport } : {}),
          now: Date.now(),
        } satisfies UpdateReality
      },

      (row) => {
        if (row.kind !== 'server-move') return updateOperationBoot()
        const details = row.operation?.details
        if (!details || typeof details !== 'object') return undefined
        const targetMachineId = details.targetMachineId
        const publicUrl = details.publicUrl
        const bindHost = details.bindHost
        const port = details.port
        const transferId = details.transferId
        const authorizedBy = details.authorizedBy
        if (
          typeof targetMachineId !== 'string' ||
          typeof publicUrl !== 'string' ||
          (bindHost !== '127.0.0.1' && bindHost !== '0.0.0.0') ||
          typeof port !== 'number' ||
          typeof transferId !== 'string' ||
          typeof authorizedBy !== 'string'
        )
          return undefined
        return {
          service: serverTransferOf(registry),
          engine: registry.live.operations.engine,
          input: {
            targetMachineId: asMachineId(targetMachineId),
            publicUrl,
            bindHost,
            port,
            confirmation: 'TRANSFER SERVER' as const,
          },
          authorization: serverMoveAuthorization({
            workspaceId: store.workspaceId,
            authorizedBy,
            targetMachineId,
            machines: registry.live.machines,
            roleOf: (userId) => durableUsers.roleOf(userId),
          }),
          authorizedBy,
          transferId,
          sourceMachineId: serverTransferOf(registry).sourceMachineId(),
          publicUrl,
          bindHost,
          port,
          ...(serverMoveCrash ? { crash: serverMoveCrash } : {}),
        }
      },
      { resume: !rehearsal },
    )
  if (!recoveryOnly && parentReport) clearParentOutcome()
  // A CANCELED OPERATION'S CLEANUP (POD-8127, operations/cleanup.ts): its job is scheduled with
  // the write that marks it pending; a start schedules it once more when one is on record (a
  // job parked at its limit comes back with fresh attempts). Like adoption, it never stops
  // this boot.
  if (!recoveryOnly) {
    try {
      if ((await store.operations.pendingCleanup()).length > 0) {
        await scheduleJob(store.database, OPERATIONS_CLEANUP, {
          workspaceId: store.workspaceId,
          payload: undefined,
        })
      }
    } catch (error) {
      log.warn('operation cleanup could not be scheduled at start', { error: describeError(error) })
    }
  }
  // THE UPDATE EFFECT'S PORTS (POD-6358). An update request is an effect record
  // the Operations engine runs; a record from any client runs with the same
  // process ports a request carries on its tRPC context. Bound after
  // adoption, so a record that waited through a restart starts on the server
  // that will serve it; until now it stays pending.
  if (!recoveryOnly)
    registry.live.updateEffects?.bindPorts({
      updates: registry.live.updates,
      operations: registry.live.operations,
      store: updateBackup,
      serverPlacement,
      serverInstallKind: development.runningFromSource ? 'source' : 'installed',
      ...(process.desktopSupervised ? { desktopSupervised: true } : {}),
      ...(prepareCoordinatorUpdate ? { prepareCoordinatorUpdate } : {}),
      ...(requestCoordinatorRestart ? { requestCoordinatorRestart } : {}),
      ...(devPublisher.requestWebRebuild
        ? { requestWebRebuild: devPublisher.requestWebRebuild }
        : {}),
      servedWebDigest: () => servedWebSourceDigest(desktopWebDir()),
      servedMobileWeb: () => servedWebIdentity(phoneWebDir()),
    })

  bootStage('machines updates adoption', adoptionStarted)
  const deferredSourceJournal = capabilities.serverTransfer
    ? registry.live.serverTransfer?.status()
    : undefined
  const deferredSourceMove =
    deferredSourceJournal &&
    ['preparing', 'staged', 'validated', 'fence-pending'].includes(deferredSourceJournal.state) &&
    deferredSourceJournal.record.sourceMachineId === hostMachine?.id &&
    registry.live.operations.engine.isAdoptionDeferred(deferredSourceJournal.record.operationId)
      ? {
          operationId: deferredSourceJournal.record.operationId,
          transferId: deferredSourceJournal.record.transferId,
          targetMachineId: deferredSourceJournal.record.targetMachineId,
        }
      : undefined

  const deferredPromotion =
    bootTargetPromotion?.state === 'promoting' &&
    registry.live.operations.engine.isAdoptionDeferred(bootTargetPromotion.operationId)
      ? bootTargetPromotion
      : undefined
  process.dataPlane.deferred = deferredPromotion !== undefined
  let stopDeferredPromotionPoll = (): void => {}
  if (deferredPromotion) {
    let settling = false
    const settle = async (): Promise<void> => {
      if (settling || !process.dataPlane.deferred) return
      const promoted = readPromotedTargetMetadata(stateDir(), deferredPromotion.transferId)
      if (!promoted || promoted.operationId !== deferredPromotion.operationId) return
      settling = true
      try {
        const operation = await registry.live.operations.engine.resumeDeferredAdoption(
          deferredPromotion.operationId,
          {
            promoted,
            machineId: hostMachine?.id,
            journal: serverTransferOf(registry).status(),
            now: Date.now(),
          },
        )
        if (!registry.live.operations.engine.isAdoptionDeferred(deferredPromotion.operationId)) {
          stopDeferredPromotionPoll()
          // Only exact promoted proof opens traffic. A final mismatched verdict
          // remains health-only and is durably visible as handoff-orphaned.
          if (operation?.state === 'done') process.dataPlane.deferred = false
        }
      } catch (error) {
        log.warn('deferred server move adoption retry failed', {
          operationId: deferredPromotion.operationId,
          err: error,
        })
      } finally {
        settling = false
      }
    }
    const poll = setInterval(() => {
      void settle()
    }, 50)
    poll.unref?.()
    stopDeferredPromotionPoll = () => clearInterval(poll)
    // Read immediately, then keep retrying while deferred. This closes both the
    // write-before-poll window and a transient reconciliation failure.
    void settle()
  }

  let startDeferredSourceMovePoll = (): void => {}
  let stopDeferredSourceMovePoll = (): void => {}
  if (deferredSourceMove) {
    let poll: ReturnType<typeof setInterval> | undefined
    let settling = false
    let stopped = false
    const settle = async (): Promise<void> => {
      if (settling || stopped) return
      if (!registry.live.operations.engine.isAdoptionDeferred(deferredSourceMove.operationId)) {
        stopDeferredSourceMovePoll()
        return
      }
      // A move to Podium Cloud waits on no machine of this workspace (POD-9041).
      const targetOnline =
        deferredSourceMove.targetMachineId === undefined ||
        registry.live.machines.linkedHere(deferredSourceMove.targetMachineId)
      if (!targetOnline) return
      settling = true
      try {
        await registry.live.operations.engine.resumeDeferredAdoption(
          deferredSourceMove.operationId,
          {
            journal: serverTransferOf(registry).status(),
            machineId: hostMachine?.id,
            targetOnline,
            now: Date.now(),
          },
        )
        if (!registry.live.operations.engine.isAdoptionDeferred(deferredSourceMove.operationId))
          stopDeferredSourceMovePoll()
      } catch (error) {
        log.warn('deferred source server move adoption retry failed', {
          operationId: deferredSourceMove.operationId,
          transferId: deferredSourceMove.transferId,
          err: error,
        })
      } finally {
        settling = false
      }
    }
    startDeferredSourceMovePoll = () => {
      if (poll || stopped) return
      poll = setInterval(() => {
        void settle()
      }, 50)
      poll.unref?.()
      void settle()
    }
    stopDeferredSourceMovePoll = () => {
      stopped = true
      if (poll) clearInterval(poll)
      poll = undefined
    }
  }

  const feedPollingEnabled = resolveUpdateFeedPolling(process.config, env)
  let recoverySocket: Awaited<ReturnType<typeof listenUserSocket>> | undefined
  let targetRefresh: { stop(): void } = { stop: () => {} }
  return {
    telemetry,
    devPublisher,
    updateRollout: {
      updates: registry.live.updates,
      operations: registry.live.operations,
      machines: registry.live.machines,
    },
    version: {
      // Straight through to the Authority, which delegates to the policy object it
      // was constructed with. No copy on the path (POD-376).
      visibilityGrade: () => registry.services.funnel.visibilityGrade(),
      // A source checkout's HEAD is a RELEASE PROPOSAL, not an update target.
      // Only a manifest already published into the feed may become the normal
      // update offer returned here.
      updateTarget: async () => registry.live.updates.advertisedTarget(serverPlacement),
      /**
       * THIS HOST's daemon, not "any daemon anywhere". The parent's handover
       * health gate (disposition 24) asks whether the LOCAL daemon reached the new
       * server; `linkedHereIds().length > 0` answered yes on a multi-machine
       * host with the local daemon dead, which would let a handover complete onto
       * a stack that is missing a child (review finding 7).
       */
      daemonConnected: () =>
        hostMachine === null || registry.live.machines.linkedHereIds().includes(hostMachine.id),
    },
    startServing: async () => {
      if (rehearsal) return
      // Only the machine process owns the move service, including on a child-only restart.
      if (recoveryOnly) {
        if (capabilities.controlSocket) {
          recoverySocket = await listenUserSocket(
            serverControlSocketPath({ instanceId: process.instanceId, recovery: true }),
            moveRecoveryHandler(() => serverTransferOf(registry).recover()),
            'server move recovery',
          )
        }
        return
      }
      startDeferredSourceMovePoll()
    },
    stopPolls: () => {
      stopDeferredPromotionPoll()
      stopDeferredSourceMovePoll()
    },
    resolveTargetsOnBoot: async () => {
      // Resolving update targets, the reconciler's boot sweep and the delayed refresh: the
      // permanent workspace's live loops (POD-8102, design 2.6).
      // A live composition's process has the `machine` role, which runs them (POD-8102).
      const initialResults = await (recoveryOnly
        ? Promise.resolve(undefined)
        : refreshTargetsOnBoot({
            refresh: (channel) => process.channelTargets.refreshTargetForPolling(channel),
            enabled: feedPollingEnabled,
          }))
      // Recovery-only transfer boots must remain read-only. Normal boots recover
      // a lost settle sweep after operation adoption and target hydration.
      if (!recoveryOnly) await registry.live.updatesReconciler?.onBoot()
      // Only after the immediate resolve succeeds or records its per-channel
      // refusal do we expose health and arm the delayed retry. The delay remains
      // exactly the scheduler's 2–7 minute jitter; it is recovery, not boot.
      targetRefresh =
        recoveryOnly || rehearsal
          ? { stop: () => {} }
          : startTargetRefresh({
              refresh: (channel) => process.channelTargets.refreshTargetForPolling(channel),
              enabled: feedPollingEnabled,
              initialResults: initialResults ?? {},
              // Any workspace of this process with a grant in flight holds the refresh.
              operationActive: (channel) => process.channelTargets.operationActive(channel),
              schedule: timerSchedule,
            })
      if (!recoveryOnly && !rehearsal) started.add('machine.updateTargetRefresh')
    },
    persist: [
      ['serverMove.closeRecoverySocket', async () => await recoverySocket?.close()],
      ['serverMove.stopDeferredPromotionPoll', () => stopDeferredPromotionPoll()],
      ['serverMove.stopDeferredSourceMovePoll', () => stopDeferredSourceMovePoll()],
      // An armed refresh timer that outlives the server would resolve a
      // target against a service whose store is already closed.
      ['updates.stopTargetRefresh', () => targetRefresh.stop()],
      // A publish that outlives the server would advertise a URL that
      // is about to stop answering; the next boot republishes anyway.
      ['updates.localParticipant.close', () => localUpdateParticipant?.close()],
      // Stop the flush timer + unsubscribe. Deliberately NOT awaiting a
      // final network flush: shutdown is a user-visible latency path
      // (POD-611 made it deterministic and fast), and a report is worth
      // less than a fast stop. The queue is durable — it goes next boot.
      ['telemetry.stop', () => telemetry.stop()],
    ],
  }
}
