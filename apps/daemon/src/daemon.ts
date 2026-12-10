import { createLogger } from '@podium/logger'
import { asMachineId } from '@podium/model'
import type { DaemonPtyOutputBatch } from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { SUPERVISOR_MACHINE_ID_ENV } from '@podium/runtime/machine-supervisor'
import { workspaceRequestUrl } from '@podium/runtime/workspace-target'
import { createAgentStateOwner } from './agent-state'
import { captureDaemonBootBuild } from './build-report'
import { createRepositoryCheckoutWatch, type RepositoryCheckoutWatch } from './checkouts/watch'
import { createDaemonConnection, type DaemonConnection } from './connection-state'
import { disarmExitSeam } from './convergence'
import type { DaemonOptions } from './daemon-options'
import {
  type DaemonDatabase,
  daemonDatabaseIdentity,
  machineReportsOf,
  openAgentStateStore,
  openDaemonDatabaseAtStart,
  openHeldSessionStore,
  openMachineCommandStore,
  openObservationCheckpointStore,
  openReportStore,
  openSessionRecordStore,
} from './db'
import { createDetachedRestart, waitForDetachedRestartParent } from './detached-restart'
import { createGitRefWatch, type GitRefWatch } from './git-watch/watch'
import { createDaemonHostRuntime } from './host-runtime'
import { bootstrapDaemonInstance } from './instance-bootstrap'
import { importLegacyReportFiles } from './legacy-report-files'
import { plainRemoteServerWarning } from './link-warning'
import {
  CommandFileClient,
  CommandFileWriter,
  createCommandKinds,
  MachineCommandRunner,
  machineCommandKinds,
} from './machine-commands'
import { registerFolderCommands } from './machine-commands/folders'
import { registerMachineOperationKinds } from './machine-commands/machine-operations'
import { MachineReportSender } from './machine-reports'
import type { PortableStateControl } from './portable-state-fence'
import { createQueueDrainOutbox } from './queue-drain-outbox'
import { createRuntimeEventOutbox, prepareRuntimeEventDelivery } from './runtime-event-outbox'
import { createSessionActivityKeeper } from './session-activity'
import { createSessionContextUse } from './session-context-use'
import { createSessionLastActive } from './session-last-active'
import { createDaemonSettings } from './settings'

export type { DurableBackend } from './control/context'
export { sessionRelayEnv } from './control/session'
export { normalizeAgentKind } from './control/transcripts'
export type {
  DaemonDiscoveryOptions,
  DaemonHooksOptions,
  DaemonMetricsOptions,
  DaemonOptions,
  ReconnectTimers,
} from './daemon-options'
export {
  noDurableBackendWarning,
  resolveDurableBackend,
} from './durable-backend'
export { controlFrameByteLength, payloadRejectionReply } from './frame-guards'
export { createLimiter, createReattachGates } from './reattach-gates'

const log = createLogger('daemon')

export interface DaemonHandle {
  readonly hookPort: number
  readonly hookSocketPath?: string
  readonly agentRelayPort: number
  /** Source-transfer seam for daemon-owned portable state in all-in-one composition. */
  readonly portableState: PortableStateControl
  /**
   * Whether the server link is ACTUALLY established right now (POD-1585).
   *
   * `startDaemon` resolves on first connect OR after a ~10s grace, because an
   * offline server must not block boot. That makes the resolved handle a claim
   * about BOOT, not about connectivity — and an entrypoint that prints
   * "connected to <url>" on the strength of it is asserting something it never
   * checked. It cost a pre-merge blocker: a daemon whose server had died logged
   * "podium daemon up: connected to ws://…", and the machine it never registered
   * read offline in the UI, so working code was reported as broken. Read this
   * before saying the word "connected".
   */
  readonly connected: boolean
  /**
   * Detach from live sessions and close the server connection. Durable masters
   * survive unless `reapSessions` is explicitly requested; that full-reap mode
   * also retires registered server-family children and their binding journals.
   */
  close(opts?: { reapSessions?: boolean }): Promise<void>
}

/**
 * Thin daemon composition root. Instance identity, host-control services,
 * application frame guards, self-update policy, and the reconnecting transport
 * each live in their owning modules; this function only wires their ports.
 */
export async function startDaemon(opts: DaemonOptions): Promise<DaemonHandle> {
  if (process.env.PODIUM_REHEARSAL === '1')
    throw new Error('Daemon execution disabled during upgrade rehearsal')
  const parentOwnsMachinePresence = process.env[SUPERVISOR_MACHINE_ID_ENV] !== undefined
  if (parentOwnsMachinePresence) {
    const { pairCode: _legacyPairCode, ...parentOptions } = opts
    opts = { ...parentOptions, identityReadOnly: true }
  }
  await waitForDetachedRestartParent()
  const { build, installDir } = captureDaemonBootBuild(
    process.env,
    process.execPath,
    opts.sourceRoot,
  )
  log.info('daemon process start', {
    pid: process.pid,
    appVersion: build.appVersion,
    wireSchemaDigest: build.wireSchemaDigest,
    installKind: build.installKind,
    serverUrl: opts.serverUrl,
    topology: opts.localLink ? 'local-link' : 'remote-websocket',
    supervised: process.env.PODIUM_DESKTOP_SUPERVISED === '1',
    underParent: process.env.PODIUM_UNDER_PARENT === '1',
    stateDir: process.env.PODIUM_STATE_DIR,
    installDir,
  })
  // The server judges the connection and sends no credentials over a plain one
  // (credential management §8); this line tells the person reading the log why.
  const plainLink = opts.localLink ? undefined : plainRemoteServerWarning(opts.serverUrl)
  if (plainLink !== undefined) log.warn(plainLink, { serverUrl: opts.serverUrl })
  /**
   * THE EXIT SEAM, DISARMED WHERE EXITING IS FATAL (POD-2210).
   *
   * `restartAfterUpdate` is the one call in this daemon whose default is
   * `process.exit(0)`, and it has two callers: the grant runner after a
   * convergence, and the protocol-mismatch self-update in `connection-state`.
   * The grant path is already refused before it can reach here
   * ({@link refuseConvergence}); disarming the seam itself is what makes that
   * refusal a property of the process rather than of one code path, so a future
   * third caller cannot reintroduce a silent stop of the server.
   */
  const detachedRestart = opts.restartAfterUpdate ?? createDetachedRestart()
  const options: DaemonOptions = disarmExitSeam({
    ...(detachedRestart ? { provided: detachedRestart } : {}),
    shape: { exitStopsServer: opts.exitStopsServer ?? false, env: process.env },
  })
    ? {
        ...opts,
        restartAfterUpdate: () =>
          log.warn(
            'not exiting to finish an update: this daemon shares its process with the podium ' +
              'server and nothing would restart it. Stop podium and start it again.',
          ),
      }
    : detachedRestart
      ? { ...opts, restartAfterUpdate: detachedRestart }
      : opts
  const instance = bootstrapDaemonInstance({
    settingsDir: opts.hooks?.settingsDir,
    socketPath: opts.hooks?.socketPath,
    receiptDir: opts.hooks?.receiptDir,
    acquireGuards: true,
  })
  let connection: DaemonConnection | undefined
  // THE DAEMON DATABASE (POD-7685), always open since POD-7687: the reports waiting for the
  // server's confirmation live in it. A start with pending migrations snapshots the file first
  // and migrates nothing when it cannot (POD-7690). Opened before any other store so a store that
  // moves onto it finds it ready; closed after the last store that could use it. A failure to
  // open, or an old report file that cannot be read, stops the daemon: the error names the file
  // and the cause, and start-up rejects, which the entry points turn into a non-zero exit.
  let database: DaemonDatabase | undefined
  let reportStore: ReturnType<typeof openReportStore>
  try {
    database = openDaemonDatabaseAtStart({
      dir: instance.runtimeDir,
      guard: instance.stateRootGuard,
      ...(build.appVersion ? { daemonVersion: build.appVersion } : {}),
    })
    log.info('daemon database open', { path: database.path })
    reportStore = openReportStore(database)
    importLegacyReportFiles(reportStore, instance.runtimeDir)
  } catch (error) {
    try {
      database?.close()
    } finally {
      instance.releaseGuards()
    }
    throw error
  }
  /** Close the database, then give up the guard that made this process its only writer. */
  const closeDatabaseAndReleaseGuards = (): void => {
    gitRefWatch?.close()
    repositoryCheckoutWatch?.close()
    machineSettings.close()
    machineCommands.close()
    machineReports.close()
    const open = database
    database = undefined
    try {
      open?.close()
    } finally {
      instance.releaseGuards()
    }
  }
  let gitRefWatch: GitRefWatch | undefined
  let repositoryCheckoutWatch: RepositoryCheckoutWatch | undefined
  // SETTINGS HELD BY THE DAEMON (POD-7689), on the database. Features register their handlers
  // while the host runtime is built; `start` then applies what is pending, link or no link.
  // The database is always open since POD-7687, so the daemon always holds its settings.
  const machineSettings = createDaemonSettings({
    database: reportStore.db,
    send: (message) => connection?.send(message),
    canSend: () => connection?.acceptsMachineSettings() ?? false,
  })
  const queueDrainOutbox = createQueueDrainOutbox(reportStore)
  const databaseId = daemonDatabaseIdentity(reportStore.db).databaseId
  // The delivery journal names this database: the server records it with each row it hands
  // over, so a row lost on the way can be told from one this database took (POD-7957).
  const runtimeEventOutbox = createRuntimeEventOutbox(reportStore, { journalId: databaseId })
  // MACHINE REPORTS (POD-7725): everything this machine reports to the server waits in the
  // daemon database and goes through this one sender, after a handshake on every connect. Sends
  // only on a link whose server accepted machine.reports.v1; without it the reports wait.
  const machineReports = new MachineReportSender({
    store: machineReportsOf(reportStore).store,
    databaseId,
    send: (message) => connection?.send(message),
    linked: () => connection?.acceptsMachineReports() ?? false,
  })
  // MACHINE COMMANDS (POD-7688): held in the daemon database and run once; their started and
  // result reports are machine reports.
  // This daemon's kinds: the host registers the ones that need its sessions (POD-7675); the rest
  // come from module load.
  const commandKinds = createCommandKinds(machineCommandKinds)
  registerFolderCommands(commandKinds, { stateDir: instance.runtimeDir })
  // An operation on this machine a person approved (POD-8076): its update check reads this
  // daemon's version.
  registerMachineOperationKinds(commandKinds, { appVersion: build.appVersion })
  const machineCommands = new MachineCommandRunner({
    store: openMachineCommandStore(reportStore.db, reportStore),
    kinds: commandKinds,
    databaseId,
    send: (message) => connection?.send(message),
    linked: () => connection?.acceptsMachineCommands() ?? false,
    // A running command's files, read from the server over the link (POD-8060).
    files: new CommandFileClient({ send: (message) => connection?.send(message) }),
    fileWriter: new CommandFileWriter({
      stateDir: instance.runtimeDir,
      send: (message) => connection?.send(message),
    }),
  })
  // THE AGENT STATE THE DAEMON OWNS (POD-7682): one state per session, kept in the daemon
  // database with its machine report in one transaction.
  const agentState = createAgentStateOwner({
    store: openAgentStateStore(reportStore.db, reportStore),
  })
  // The last real context measurement, beside the unchanged rich runtime path (POD-8046).
  const contextUse = createSessionContextUse({
    report: machineReportsOf(reportStore).kinds.sessionContextUse,
    releaseGap: (key) => machineReports.releaseGap(key),
  })
  // THE TIME OF EACH SESSION'S LAST ACTIVITY (POD-7678), set where every runtime event leaves
  // the daemon and where every observation of a working agent is stored (POD-8052); the server
  // stamps no time of its own on an event.
  // THE KEEPER OF EACH SESSION'S TERMINAL ACTIVITY (POD-7679), seeded from the values it last
  // set before any frame passes; the last-active time tells it the fine activity time (POD-8054).
  const sessionActivity = createSessionActivityKeeper({
    report: machineReportsOf(reportStore).kinds.sessionActivity,
  })
  const lastActive = createSessionLastActive({
    report: machineReportsOf(reportStore).kinds.sessionLastActive,
    releaseGap: (valueKey) => machineReports.releaseGap(valueKey),
    activity: (sessionId, atMs) => sessionActivity.activity(sessionId, atMs),
  })
  agentState.onChange((sessionId, state, replayed) =>
    lastActive.observed(sessionId, state, replayed),
  )
  const host = await createDaemonHostRuntime({
    options,
    serverUrl: () => connection?.serverUrl ?? options.serverUrl,
    instance,
    build,
    installDir,
    deliveryJournal: (sessionId) => runtimeEventOutbox.deliveryJournal(sessionId),
    send: (message) => {
      contextUse.sent(message)
      if (message.type === 'runtimeEvent') {
        lastActive.sent(message)
        const outgoing = prepareRuntimeEventDelivery(runtimeEventOutbox, message)
        connection?.send(outgoing)
        return
      }
      // The host exists briefly before its transport does. Persist the one frame
      // whose producer drops its only copy even in that bootstrap window;
      // connection.send repeats the idempotent enqueue once the transport exists.
      if (message.type === 'runtimeQueueDrainAbandoned') {
        if (!message.reportId) throw new Error('queue-drain abandonment requires reportId')
        queueDrainOutbox.enqueue({ ...message, reportId: message.reportId })
      }
      connection?.send(message)
    },
    sendOutput: (batch: DaemonPtyOutputBatch) => connection?.sendOutput(batch),
    isConnected: () => connection?.state === 'connected',
    picturesAccepted: () => connection?.acceptsPictures() ?? false,
    topicsAccepted: () => connection?.acceptsTopics() ?? false,
    retryHandshake: () => connection?.retryHandshake(),
    machineSettings,
    refreshCheckouts: async () => (await repositoryCheckoutWatch?.check()) ?? false,
    machineCommands,
    machineCommandKinds: commandKinds,
    agentState,
    machineReports,
    discoveryReports: machineReportsOf(reportStore),
    observationCheckpoints: openObservationCheckpointStore(reportStore.db, reportStore),
    quotaReports: {
      db: reportStore.db,
      inventory: machineReportsOf(reportStore).kinds.machineInventory,
      reading: machineReportsOf(reportStore).kinds.machineQuota,
      history: machineReportsOf(reportStore).kinds.machineQuotaHistory,
    },
    inventoryValues: {
      inventory: machineReportsOf(reportStore).kinds.machineInventory,
      descriptors: machineReportsOf(reportStore).kinds.machineHarnessDescriptors,
    },
    sessionTitleReport: machineReportsOf(reportStore).kinds.sessionTitle,
    sessionActivity,
    machineHarnessVersionReport: machineReportsOf(reportStore).kinds.machineHarnessVersion,
    machineDiagnosticReport: machineReportsOf(reportStore).kinds.machineDiagnostic,
    machineModelsReport: machineReportsOf(reportStore).kinds.machineModels,
    sessionAuthReport: machineReportsOf(reportStore).kinds.sessionAuth,
    sessionCwdReport: machineReportsOf(reportStore).kinds.sessionCwd,
    sessionFactReports: {
      model: machineReportsOf(reportStore).kinds.sessionModel,
      mode: machineReportsOf(reportStore).kinds.sessionMode,
      color: machineReportsOf(reportStore).kinds.sessionColor,
    },
    sessionLastActive: lastActive,
    sessionContextUse: contextUse,
    heldSessionStore: openHeldSessionStore(reportStore.db, reportStore),
    deliveriesInFlight: () => reportStore.sessionsWithDeliveriesInFlight(),
    sessionRecords: openSessionRecordStore(reportStore.db),
    acknowledgeQueueDrainReport: (reportId) => {
      if (connection) connection.acknowledgeQueueDrainReport(reportId)
      else queueDrainOutbox.acknowledge(reportId)
    },
    acknowledgeRuntimeEvent: (deliveryId) => {
      if (connection) connection.acknowledgeRuntimeEvent(deliveryId)
      else runtimeEventOutbox.acknowledge(deliveryId)
    },
    endpointHandoff: {
      probeServerTransferCandidate: async (input) => {
        const endpoint = workspaceRequestUrl(
          new URL(`/server-transfer/candidate/${input.transferId}`, input.publicUrl).toString(),
          options.workspaceId,
        )
        const response = await fetch(endpoint, {
          headers: { authorization: `Bearer ${input.reachabilityToken}` },
          signal: AbortSignal.timeout(10_000),
        })
        if (!response.ok) throw new Error(`target candidate returned HTTP ${response.status}`)
        const proof = (await response.json()) as Record<string, unknown>
        if (
          proof.transferId !== input.transferId ||
          proof.manifestDigest !== input.manifestDigest ||
          proof.targetMachineId !== input.targetMachineId
        )
          throw new Error('target candidate reachability proof does not match the move')
      },
      quiesceServerEndpoint: (transferId) => connection?.quiesceEndpoint(transferId),
      resumeServerEndpoint: (transferId) => connection?.resumeEndpoint(transferId),
      prepareServerEndpointCommit: (transferId, publicUrl) => {
        if (!connection) throw new Error('daemon connection is unavailable')
        return connection.prepareEndpointCommit(transferId, publicUrl)
      },
      activateServerEndpoint: (transferId) => connection?.activateEndpoint(transferId),
    },
  }).catch((error) => {
    closeDatabaseAndReleaseGuards()
    throw error
  })
  // THE WATCHED BRANCHES (POD-7677): the daemon looks at the refs the server names in the
  // `git-watched-refs` setting on its own timer and reports a tip when it moved. Registered before
  // `start`, which applies a list that arrived while the daemon was down; then looked at once.
  gitRefWatch = createGitRefWatch({
    settings: machineSettings,
    machineId: () => host.machineId,
    tips: machineReportsOf(reportStore).kinds.gitRefTip,
  })
  repositoryCheckoutWatch = createRepositoryCheckoutWatch({
    settings: machineSettings,
    machineId: () => host.machineId,
    values: machineReportsOf(reportStore).kinds.repositoryCheckouts,
  })
  machineSettings.start()
  void repositoryCheckoutWatch.check()
  void gitRefWatch.check()
  connection = createDaemonConnection({
    options: {
      ...options,
      onAdmitted: () => {
        instance.commitIdentity()
        options.onAdmitted?.()
      },
    },
    build,
    reportUpdateIdentity: !parentOwnsMachinePresence,
    machineId: asMachineId(host.machineId),
    identity: host.identity,
    receiveApplicationFrame: host.receive,
    receiveBinaryInput: host.receiveBinaryInput,
    sendApplicationFrame: (socket, message) =>
      host.frameGuard.send(socket as never, message as DaemonMessage),
    queueDrainOutbox,
    runtimeEventOutbox,
    onConnected: (owners, confirmations) => {
      const booted = host.connected(owners, confirmations)
      // After every connect, the whole list (POD-7689): the server sends what is newer or
      // missing, and drops what no longer exists.
      machineSettings.linkUp()
      // And the machine-command mark (POD-7688).
      machineCommands.linkUp()
      // And the machine report handshake (POD-7725): the reports go once the server answered.
      machineReports.linkUp()
      return booted
    },
    holdsSettings: true,
    onLinkLost: () => {
      machineReports.linkDown()
      host.linkLost()
    },
    onTranscriptGaps: (sessionIds) => host.reseedTranscripts(sessionIds),
    bindingSessionIds: host.bindingSessionIds,
    onTerminal: async () => {
      try {
        await host.close()
      } finally {
        closeDatabaseAndReleaseGuards()
      }
    },
    restartAfterUpdate: options.restartAfterUpdate,
  })
  // Continue what the database holds: received commands run, a running one follows its kind's
  // restart rule. With the link down too (ADR 15 D4).
  machineCommands.start()
  // Pick up every session the daemon holds, with the link down too (POD-7684; ADR 15 D4). Only
  // here, once per daemon start: a link-only reconnect recovers nothing.
  void host.recoverHeldSessions().catch((err) => log.error('held session recovery failed', { err }))
  const startedAt = Date.now()
  log.info('daemon connection start', {
    pid: process.pid,
    serverUrl: options.serverUrl,
    topology: options.localLink ? 'local-link' : 'remote-websocket',
  })
  try {
    await connection.start()
    log.info('daemon connection start settled', {
      pid: process.pid,
      state: connection.state,
      elapsedMs: Date.now() - startedAt,
    })
  } catch (error) {
    log.error('daemon connection start rejected', {
      pid: process.pid,
      state: connection.state,
      elapsedMs: Date.now() - startedAt,
      err: error,
    })
    await host.close({ reapSessions: true }).catch(() => {})
    closeDatabaseAndReleaseGuards()
    throw error
  }

  return {
    hookPort: host.hookPort,
    ...(host.hookSocketPath ? { hookSocketPath: host.hookSocketPath } : {}),
    agentRelayPort: host.agentRelayPort,
    portableState: host.portableState,
    // A getter, not a snapshot: the link goes up and down over the process's
    // life, so a boolean captured here would be the same lie in a new place.
    get connected() {
      return connection?.state === 'connected'
    },
    async close(closeOpts) {
      machineCommands.close()
      machineReports.close()
      try {
        await host.close(closeOpts)
        await connection?.close()
        runtimeEventOutbox.close()
      } finally {
        // The database closes after the last store that could use it.
        closeDatabaseAndReleaseGuards()
      }
    },
  }
}
