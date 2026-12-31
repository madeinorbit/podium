import type { DaemonPtyOutputBatch } from '@podium/protocol'
import { workspaceRequestUrl } from '@podium/runtime/workspace-target'
import type { DaemonConnection } from './connection-state'
import type { DaemonOptions } from './daemon-options'
import type { openDaemonServices } from './daemon-services'
import {
  machineReportsOf,
  openHeldSessionStore,
  openObservationCheckpointStore,
  openSessionRecordStore,
} from './db'
import type { createDaemonHostRuntime } from './host-runtime'
import { prepareRuntimeEventDelivery } from './runtime-event-outbox'

type HostRuntimeOptions = Parameters<typeof createDaemonHostRuntime>[0]
type DaemonServices = ReturnType<typeof openDaemonServices>
type DaemonInstance = HostRuntimeOptions['instance']
type DaemonBuild = HostRuntimeOptions['build']

/**
 * The api role's upload route on the server this daemon links to (POD-9060), in the workspace
 * the link serves now: a move to Podium Cloud changes both without a restart (POD-9045). Before
 * the link exists, the start's server and workspace.
 */
export function machineUploadUrl(
  path: string,
  link: Pick<DaemonConnection, 'serverUrl' | 'workspaceId'> | undefined,
  options: Pick<DaemonOptions, 'serverUrl' | 'workspaceId'>,
): string | undefined {
  const serverUrl = link?.serverUrl ?? options.serverUrl
  if (!serverUrl) return undefined
  const base = serverUrl.replace(/^ws(s?):/i, 'http$1:')
  const workspaceId = link ? link.workspaceId : options.workspaceId
  return workspaceRequestUrl(new URL(path, base).toString(), workspaceId)
}

export function createDaemonHostConfig(input: {
  options: DaemonOptions
  connection: () => DaemonConnection | undefined
  instance: DaemonInstance
  build: DaemonBuild
  installDir: HostRuntimeOptions['installDir']
  runtimeEventOutbox: DaemonServices['runtimeEventOutbox']
  itemPositions: DaemonServices['itemPositions']
  chatHold: DaemonServices['chatHold']
  queueDrainOutbox: DaemonServices['queueDrainOutbox']
  machineSettings: DaemonServices['machineSettings']
  machineCommands: DaemonServices['machineCommands']
  commandKinds: DaemonServices['commandKinds']
  agentState: DaemonServices['agentState']
  machineReports: DaemonServices['machineReports']
  reportStore: DaemonServices['reportStore']
  contextUse: DaemonServices['contextUse']
  sessionActivity: DaemonServices['sessionActivity']
  refreshCheckouts: () => Promise<boolean>
}): HostRuntimeOptions {
  const {
    options,
    connection,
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
    refreshCheckouts,
  } = input
  return {
    options,
    serverUrl: () => connection()?.serverUrl ?? options.serverUrl,
    liveEndpoint: async (path, use) => {
      const link = connection()
      if (!link) throw new Error('daemon connection is unavailable')
      return link.liveEndpoint(path, use)
    },
    instance,
    build,
    installDir,
    deliveryJournal: (sessionId) => runtimeEventOutbox.deliveryJournal(sessionId),
    send: (message) => {
      contextUse.sent(message)
      if (message.type === 'runtimeEvent') {
        sessionActivity.sent(message)
        const outgoing = prepareRuntimeEventDelivery(runtimeEventOutbox, message)
        connection()?.send(outgoing)
        return
      }
      // The host exists briefly before its transport does. Persist the one frame
      // whose producer drops its only copy even in that bootstrap window;
      // connection.send repeats the idempotent enqueue once the transport exists.
      if (message.type === 'runtimeQueueDrainAbandoned') {
        if (!message.reportId) throw new Error('queue-drain abandonment requires reportId')
        queueDrainOutbox.enqueue({ ...message, reportId: message.reportId })
      }
      connection()?.send(message)
    },
    sendOutput: (batch: DaemonPtyOutputBatch) => connection()?.sendOutput(batch),
    isConnected: () => connection()?.state === 'connected',
    runtimeEventsPending: () => runtimeEventOutbox.pendingCount,
    machineUploadUrl: (path) => machineUploadUrl(path, connection(), options),
    picturesAccepted: () => connection()?.acceptsPictures() ?? false,
    topicsAccepted: () => connection()?.acceptsTopics() ?? false,
    historyProblemsAccepted: () => connection()?.acceptsChatHistoryProblems() ?? false,
    gitCallsAccepted: () => connection()?.acceptsGitCalls() ?? false,
    retryHandshake: () => connection()?.retryHandshake(),
    machineSettings,
    refreshCheckouts,
    machineCommands,
    machineCommandKinds: commandKinds,
    agentState,
    machineReports,
    discoveryReports: machineReportsOf(reportStore),
    observationCheckpoints: openObservationCheckpointStore(reportStore.db, reportStore),
    itemPositions,
    chatHold,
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
    sessionContextUse: contextUse,
    heldSessionStore: openHeldSessionStore(reportStore.db, reportStore),
    deliveriesInFlight: () => reportStore.sessionsWithDeliveriesInFlight(),
    sessionRecords: openSessionRecordStore(reportStore.db),
    acknowledgeQueueDrainReport: (reportId) => {
      const link = connection()
      if (link) link.acknowledgeQueueDrainReport(reportId)
      else queueDrainOutbox.acknowledge(reportId)
    },
    acknowledgeRuntimeEvent: (deliveryId) => {
      const link = connection()
      if (link) link.acknowledgeRuntimeEvent(deliveryId)
      else runtimeEventOutbox.acknowledge(deliveryId)
    },
    endpointHandoff: {
      probeServerTransferCandidate: async (probe) => {
        // A move to Podium Cloud (POD-9041): its address answers `/version` from here.
        if (probe.targetMachineId === undefined) {
          const response = await fetch(new URL('/version', probe.publicUrl), {
            signal: AbortSignal.timeout(10_000),
          })
          if (!response.ok) throw new Error(`Podium Cloud answered HTTP ${response.status}`)
          return
        }
        const endpoint = workspaceRequestUrl(
          new URL(`/server-transfer/candidate/${probe.transferId}`, probe.publicUrl).toString(),
          options.workspaceId,
        )
        const response = await fetch(endpoint, {
          headers: { authorization: `Bearer ${probe.reachabilityToken}` },
          signal: AbortSignal.timeout(10_000),
        })
        if (!response.ok) throw new Error(`target candidate returned HTTP ${response.status}`)
        const proof = (await response.json()) as Record<string, unknown>
        if (
          proof.transferId !== probe.transferId ||
          proof.manifestDigest !== probe.manifestDigest ||
          proof.targetMachineId !== probe.targetMachineId
        )
          throw new Error('target candidate reachability proof does not match the move')
      },
      quiesceServerEndpoint: (transferId) => connection()?.quiesceEndpoint(transferId),
      resumeServerEndpoint: (transferId) => connection()?.resumeEndpoint(transferId),
      committedServerEndpoint: () => connection()?.committedEndpoint(),
      prepareServerEndpointCommit: (transferId, publicUrl, workspaceId) => {
        const link = connection()
        if (!link) throw new Error('daemon connection is unavailable')
        return link.prepareEndpointCommit(transferId, publicUrl, workspaceId)
      },
      activateServerEndpoint: (transferId) => connection()?.activateEndpoint(transferId),
    },
  }
}
