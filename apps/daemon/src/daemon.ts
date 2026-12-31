import { createLogger } from '@podium/logger'
import { asMachineId } from '@podium/model'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { SUPERVISOR_MACHINE_ID_ENV } from '@podium/runtime/machine-supervisor'
import { captureDaemonBootBuild } from './build-report'
import { createRepositoryCheckoutWatch, type RepositoryCheckoutWatch } from './checkouts/watch'
import { createDaemonConnection, type DaemonConnection } from './connection-state'
import { disarmExitSeam } from './convergence'
import { createDaemonHostConfig } from './daemon-host-config'
import type { DaemonOptions } from './daemon-options'
import { openDaemonServices } from './daemon-services'
import { machineReportsOf } from './db'
import { createDetachedRestart, waitForDetachedRestartParent } from './detached-restart'
import { createGitRefWatch, type GitRefWatch } from './git-watch/watch'
import { createDaemonHostRuntime } from './host-runtime'
import { bootstrapDaemonInstance } from './instance-bootstrap'
import { plainRemoteServerWarning } from './link-warning'
import type { PortableStateControl } from './portable-state-fence'

export * from './daemon-exports'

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
    topology: opts.inServerProcess ? 'server-process' : 'remote-websocket',
    supervised: process.env.PODIUM_DESKTOP_SUPERVISED === '1',
    underParent: process.env.PODIUM_UNDER_PARENT === '1',
    stateDir: process.env.PODIUM_STATE_DIR,
    installDir,
  })
  // The server judges the connection and sends no credentials over a plain one
  // (credential management §8); this line tells the person reading the log why.
  const plainLink = opts.inServerProcess ? undefined : plainRemoteServerWarning(opts.serverUrl)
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
  const opened = openDaemonServices({ instance, build, connection: () => connection })
  let services: ReturnType<typeof openDaemonServices> | undefined = opened
  const {
    reportStore,
    machineSettings,
    queueDrainOutbox,
    runtimeEventOutbox,
    itemPositions,
    chatHold,
    machineReports,
    commandKinds,
    machineCommands,
    agentState,
    contextUse,
    sessionActivity,
  } = opened
  /** Close the database, then give up the guard that made this process its only writer. */
  const closeDatabaseAndReleaseGuards = (): void => {
    gitRefWatch?.close()
    repositoryCheckoutWatch?.close()
    const open = services
    services = undefined
    try {
      open?.closeStores()
    } finally {
      instance.releaseGuards()
    }
  }
  let gitRefWatch: GitRefWatch | undefined
  let repositoryCheckoutWatch: RepositoryCheckoutWatch | undefined
  const host = await createDaemonHostRuntime(
    createDaemonHostConfig({
      options,
      connection: () => connection,
      instance,
      build,
      installDir,
      runtimeEventOutbox,
      itemPositions,
      chatHold,
      queueDrainOutbox,
      machineSettings,
      machineCommands,
      commandKinds,
      agentState,
      machineReports,
      reportStore,
      contextUse,
      sessionActivity,
      refreshCheckouts: async () => (await repositoryCheckoutWatch?.check()) ?? false,
    }),
  ).catch((error) => {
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
    chatHold,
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
    // Every `/daemon` dial asks the server's live directory first (POD-9105).
    liveDirectory: true,
    onLinkLost: () => {
      machineReports.linkDown()
      host.linkLost()
    },
    onRuntimeEventsReplayed: () => host.resendInProgress(),
    onItemsHeld: (holding) => host.itemsHeld(holding),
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
    topology: options.inServerProcess ? 'server-process' : 'remote-websocket',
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
