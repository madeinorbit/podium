import { createLogger } from '@podium/logger'
import { createAgentStateOwner } from './agent-state'
import type { captureDaemonBootBuild } from './build-report'
import { ChatHold } from './chat-hold'
import type { DaemonConnection } from './connection-state'
import {
  type DaemonDatabase,
  daemonDatabaseIdentity,
  machineReportsOf,
  openAgentStateStore,
  openDaemonDatabaseAtStart,
  openItemPositionStore,
  openMachineCommandStore,
  openReportStore,
} from './db'
import type { bootstrapDaemonInstance } from './instance-bootstrap'
import { importLegacyReportFiles } from './legacy-report-files'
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
import { createQueueDrainOutbox } from './queue-drain-outbox'
import { createRuntimeEventOutbox } from './runtime-event-outbox'
import { createSessionActivityKeeper } from './session-activity'
import { createSessionContextUse } from './session-context-use'
import { createDaemonSettings } from './settings'

const log = createLogger('daemon')

type DaemonInstance = ReturnType<typeof bootstrapDaemonInstance>
type DaemonBuild = ReturnType<typeof captureDaemonBootBuild>['build']

export function openDaemonServices(input: {
  instance: DaemonInstance
  build: DaemonBuild
  connection: () => DaemonConnection | undefined
}) {
  const { instance, build, connection } = input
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
  // SETTINGS HELD BY THE DAEMON (POD-7689), on the database. Features register their handlers
  // while the host runtime is built; `start` then applies what is pending, link or no link.
  // The database is always open since POD-7687, so the daemon always holds its settings.
  const machineSettings = createDaemonSettings({
    database: reportStore.db,
    send: (message) => connection()?.send(message),
    canSend: () => connection()?.acceptsMachineSettings() ?? false,
  })
  const queueDrainOutbox = createQueueDrainOutbox(reportStore)
  const databaseId = daemonDatabaseIdentity(reportStore.db).databaseId
  // The delivery journal names this database: the server records it with each row it hands
  // over, so a row lost on the way can be told from one this database took (POD-7957).
  // Each session's last finished item, moved with the item's outbox row (POD-9055).
  const itemPositions = openItemPositionStore(reportStore.db)
  const runtimeEventOutbox = createRuntimeEventOutbox(reportStore, {
    journalId: databaseId,
    itemPositions,
  })
  // A chat's new messages wait behind the ones the server turns out to be missing (POD-9567).
  const chatHold = new ChatHold({
    checked: (sessionId) => itemPositions.checked(sessionId),
    released: () => connection()?.sendReleasedEvents(),
    replaced: (deliveryId) => void runtimeEventOutbox.acknowledge(deliveryId),
  })
  // MACHINE REPORTS (POD-7725): everything this machine reports to the server waits in the
  // daemon database and goes through this one sender, after a handshake on every connect. Sends
  // only on a link whose server accepted machine.reports.v1; without it the reports wait.
  const machineReports = new MachineReportSender({
    store: machineReportsOf(reportStore).store,
    databaseId,
    send: (message) => connection()?.send(message),
    linked: () => connection()?.acceptsMachineReports() ?? false,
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
    send: (message) => connection()?.send(message),
    linked: () => connection()?.acceptsMachineCommands() ?? false,
    // A running command's files, read from the server over the link (POD-8060).
    files: new CommandFileClient({ send: (message) => connection()?.send(message) }),
    fileWriter: new CommandFileWriter({
      stateDir: instance.runtimeDir,
      send: (message) => connection()?.send(message),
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
  // THE KEEPER OF EACH SESSION'S TERMINAL ACTIVITY (POD-7679), seeded from the values it last
  // set before any frame passes. Its fine activity time moves where every runtime event leaves
  // the daemon and where every observation of a working agent is stored (POD-8054); the server
  // stamps no time of its own on an event and the daemon sends no last-active time (POD-8055).
  const sessionActivity = createSessionActivityKeeper({
    report: machineReportsOf(reportStore).kinds.sessionActivity,
  })
  agentState.onChange((sessionId, state, replayed) =>
    sessionActivity.observed(sessionId, state, replayed),
  )
  const closeStores = (): void => {
    machineSettings.close()
    machineCommands.close()
    machineReports.close()
    const open = database
    database = undefined
    open?.close()
  }
  return {
    reportStore,
    machineSettings,
    queueDrainOutbox,
    databaseId,
    runtimeEventOutbox,
    itemPositions,
    chatHold,
    machineReports,
    commandKinds,
    machineCommands,
    agentState,
    contextUse,
    sessionActivity,
    closeStores,
  }
}
