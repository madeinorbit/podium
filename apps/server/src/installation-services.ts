/**
 * THE SERVICES OF A SELF-HOSTED INSTALLATION THAT RUN ON A WORKSPACE'S PARTS (POD-8148).
 *
 * A server move (`ServerTransferService`), the background convergence of an update
 * (`UpdateReconciler`), and the operation kinds that run the `server.update` and `server.move`
 * effects (`update`, `server-move`) belong to the installation: one machine, one state
 * directory, one server binary that replaces itself. A workspace's registry builds none of them.
 * `startInstallation` (installation.ts) puts {@link buildInstallationServices} on the
 * installation's facts only under `capabilities.hostMachine`, and `composeLive` hands it to the
 * registry, which calls it once, with the parts below, where its operations engine exists and
 * before its boot recovery runs: a record or an operation adopted at boot finds its kind.
 *
 * Without them (a hosted process, a server without a host machine) the registry still
 * registers the `server.update` and `server.move` effect executors: they fail the effect with
 * `not_available_on_this_server` (`NOT_AVAILABLE_ON_THIS_SERVER`, instance-effect-kinds.ts), so
 * the effect kinds a registry serves are always `SERVED_EFFECT_KINDS`.
 */
import type { OneTimeCodeOperations } from '@podium/identity'
import type { MachineId } from '@podium/model'
import type { LocalPortableStateControl } from '@podium/protocol'
import {
  SERVER_MOVE_CAPABILITY,
  SERVER_MOVE_VAULT_KEY_CAPABILITY,
  wireSchemaDigest,
} from '@podium/protocol'
import { stateDir } from '@podium/runtime/local-machine'
import { prepareSourceDaemonCutover } from '@podium/runtime/transfer-lifecycle'
import { clientRelocations } from './client-relocation'
import type { ClientRegistry } from './gateway/client-registry'
import type { DaemonLinks } from './gateway/daemon-link-kind'
import type { DaemonRpcService } from './modules/machines/rpc'
import type { MachinesService } from './modules/machines/service'
import type { TranscriptLake } from './modules/memory/lake'
import type { OperationsModule } from './modules/operations'
import { LIFECYCLE_EXCLUSION_GROUP } from './modules/operations/lifecycle'
import {
  restartSourceAfterRecovery,
  retireSourceAfterTransfer,
} from './modules/server-transfer/lifecycle'
import { serverMoveOperationKind } from './modules/server-transfer/operation'
import type { PortableStateFence } from './modules/server-transfer/portable-fence'
import { serverTransferRpcAdapter } from './modules/server-transfer/rpc-adapter'
import {
  ServerTransferService,
  type ServerTransferTargetState,
} from './modules/server-transfer/service'
import { sourceTransferFence } from './modules/server-transfer/source-fence'
import { readPromotedTargetMetadata } from './modules/server-transfer/target-status'
import { updateOperationKind } from './modules/updates/operation'
import { UpdateReconciler } from './modules/updates/reconciler'
import type { UpdatesService } from './modules/updates/service'
import type { SessionStore } from './store'

/** What a workspace's registry gives the installation's services to run on. */
export interface InstallationServiceParts {
  readonly store: SessionStore
  readonly instanceId: string
  /** This binary's version label, the move's source version. */
  readonly targetVersion: (() => string | undefined) | undefined
  /** The feed identity the target continues from. */
  feedIdentity(): Promise<{ readonly feedId: string; readonly epoch: string }>
  readonly machines: MachinesService
  readonly rpc: DaemonRpcService
  readonly daemonLinks: DaemonLinks
  /** The client sockets of this process: a move tells each where the server went. */
  readonly clients: ClientRegistry
  readonly clientRelocationCodes: (() => OneTimeCodeOperations) | undefined
  /** The transcript lake's mirror, held still across a server move's final snapshot. */
  readonly transcriptLake: Pick<TranscriptLake, 'pauseMirroring' | 'resumeMirroring'>
  /** The all-in-one process's own daemon upload fence, once it is attached. */
  localDaemonPortableState(): LocalPortableStateControl | undefined
  readonly backgroundFileWork: { pause(): Promise<void>; resume(): void } | undefined
  readonly portableStateFence: PortableStateFence
  readonly afterServerMoveJournalCommitted: (() => void) | undefined
  readonly updates: UpdatesService
  /** The workspace's operations: the installation's kinds are registered on it. */
  readonly operations: OperationsModule
}

/** What {@link buildInstallationServices} built; its operation kinds are registered. */
export interface InstallationServices {
  readonly serverTransfer: ServerTransferService
  readonly updatesReconciler: UpdateReconciler
}

export type BuildInstallationServices = (parts: InstallationServiceParts) => InstallationServices

/** Build the installation's services on a workspace's parts, and register its operation kinds. */
export const buildInstallationServices: BuildInstallationServices = (parts) => {
  const { store, machines, rpc } = parts
  // Plaintext claims live only until this source tells its already-authenticated
  // browser sockets to leave. Their hashes enter the final portable snapshot.
  const relocations = clientRelocations({
    codes: parts.clientRelocationCodes,
    clients: () => parts.clients.values(),
    // The socket was admitted by memberOfRequest; the current row could
    // have been disabled since then.
    accountFor: async (memberId) => (await store.users.get(memberId))?.accountId,
  })
  // ONE machines read, then a pure per-machine answer (POD-3257). The
  // single-machine dep below is this one applied to one id, so the eligibility
  // rules cannot drift between the fleet path and the point lookup — and a
  // caller looping over the fleet no longer re-reads the whole table per
  // machine.
  const targetStateResolver = async (): Promise<
    (machineId: MachineId) => ServerTransferTargetState
  > => {
    const byId = new Map((await machines.listMachines()).map((m) => [m.id, m] as const))
    const digest = wireSchemaDigest()
    return (machineId) => {
      const machine = byId.get(machineId)
      return {
        exists: machine !== undefined && !machine.revokedAt,
        online: machines.hasDaemon(machineId),
        capable:
          machine?.wireSchemaDigest === digest && machine.serverMoveEligibility?.eligible === true,
        // POD-2700. `undefined` components mean NOT RECORDED, which must not
        // refuse — same reading as everywhere else — so only an evaluated row
        // that lacks the component answers `false`.
        hasDaemon:
          machine?.serviceAssignment?.agentExecution === true &&
          machine.availability?.daemon === true,
        vaultKeyHandover:
          machine?.deliveryCaps?.includes(SERVER_MOVE_VAULT_KEY_CAPABILITY) === true,
      }
    }
  }
  // The order the source's writers stop in for a transfer snapshot, and
  // restart in after it: the mirror pauses before the portable fence goes up
  // (modules/server-transfer/source-fence.ts).
  const sourceFence = sourceTransferFence({
    daemon: () => parts.localDaemonPortableState(),
    background: parts.backgroundFileWork,
    mirror: {
      pause: async () => await parts.transcriptLake.pauseMirroring(),
      resume: async () => await parts.transcriptLake.resumeMirroring(),
    },
    portable: parts.portableStateFence,
    store: {
      begin: async () => await store.beginTransferFence(),
      end: async () => await store.endTransferFence(),
    },
  })
  const serverTransfer = new ServerTransferService({
    stateRoot: stateDir(),
    sourceInstanceId: parts.instanceId,
    hostMachine: store.hostMachine,
    sourceFeedIdentity: async () => {
      const identity = await parts.feedIdentity()
      return { feedId: identity.feedId, feedEpoch: identity.epoch }
    },
    sourceApplicationVersion: parts.targetVersion?.() ?? 'dev',
    sourceSchemaVersion: () => store.schemaVersionForTransfer(),
    sourceWireSchemaDigest: wireSchemaDigest(),
    sourceCapable: async () => {
      if (!store.hostMachine) return false
      const source = (await machines.listMachines()).find(
        (machine) => machine.id === store.hostMachine?.id,
      )
      return (
        source?.online === true &&
        source.wireSchemaDigest === wireSchemaDigest() &&
        source.deliveryCaps?.includes(SERVER_MOVE_CAPABILITY) === true
      )
    },
    rpc: serverTransferRpcAdapter(rpc),
    // Credential management design §7: the data key moves in promotion, only to a
    // target the server itself judged not `plain`.
    // Read through at each use: the store opens its vault at boot, after which
    // this always answers; a registry built over a bare store still constructs.
    vault: {
      state: () => store.vault.state(),
      status: () => store.vault.status(),
      exportDataKey: () => store.vault.exportDataKey(),
    },
    targetLinkKind: (machineId) => parts.daemonLinks.daemonLinkKind(machineId),
    localPromotedTransfer: () => readPromotedTargetMetadata(stateDir()),
    targetStateResolver,
    targetState: async (machineId) => (await targetStateResolver())(machineId),
    endpointHandoff: {
      registeredMachineIds: async () =>
        (await machines.listMachines())
          .filter(
            (machine) =>
              !machine.revokedAt &&
              machine.serviceAssignment?.agentExecution === true &&
              machine.availability?.daemon === true,
          )
          .map((machine) => machine.id),
      onlineMachineIds: () => machines.onlineMachineIds(),
      probeCandidate: async (input) => {
        const endpoint = new URL(`/server-transfer/candidate/${input.transferId}`, input.publicUrl)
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
        ) {
          throw new Error('target candidate reachability proof does not match the move')
        }
      },
      probeMachine: async (input, machineId) => {
        const result = await rpc.serverEndpointProbe(input, machineId)
        return result.ok && result.operation === 'probe' && result.transferId === input.transferId
          ? { ok: true }
          : { ok: false, error: result.error ?? 'endpoint probe was refused' }
      },
      commitMachine: async (input, machineId) => {
        const result = await rpc.serverEndpointCommit(input, machineId)
        return result.ok && result.operation === 'commit' && result.transferId === input.transferId
          ? { ok: true }
          : { ok: false, error: result.error ?? 'endpoint commit was refused' }
      },
      resumeMachine: async (transferId, machineId) => {
        const result = await rpc.serverEndpointResume(transferId, machineId)
        return result.ok && result.operation === 'resume' && result.transferId === transferId
          ? { ok: true }
          : { ok: false, error: result.error ?? 'endpoint resume was refused' }
      },
      prepareClientRelocations: relocations.prepare,
      cancelClientRelocations: relocations.cancel,
      relocateClients: (input) => {
        const claimFor = relocations.take(input.operationId)
        for (const client of parts.clients.values()) {
          const claimToken = claimFor(client.id)
          parts.clients.deliverAccountEvent(client, {
            type: 'serverRelocation',
            transferId: input.transferId,
            publicUrl: input.publicUrl,
            ...(claimToken ? { claimToken } : {}),
          })
        }
      },
    },
    sourceHealthy: () => store.checkpointForTransfer(),
    checkpoint: () => store.checkpointForTransfer(),
    fence: async () => await sourceFence.fence(),
    releaseFence: async () => {
      await sourceFence.releaseFence()
      await machines.resumeAfterTransferFence()
    },
    demoteSource: ({ transferId, publicUrl }) => {
      prepareSourceDaemonCutover({ transferId, serverUrl: publicUrl })
    },
    // The service fsyncs committed before this callback. Desktop continuity
    // therefore sees matching daemon config + committed journal before exit.
    afterJournalCommitted: parts.afterServerMoveJournalCommitted,
    afterCommitted: ({ serverUrl }) => retireSourceAfterTransfer(serverUrl),
    afterRecoveredAbort: () => restartSourceAfterRecovery(),
  })
  /**
   * THE `update` OPERATION KIND (POD-2097) and the server move's. Registered on the workspace's
   * engine next to the `UpdatesService` the first drives: it turns "an update" from four
   * independently polled facts into one object with an id, a plan and an outcome (spec
   * §3.0/§3.1).
   */
  parts.operations.kinds.register(updateOperationKind())
  parts.operations.kinds.register(serverMoveOperationKind(serverTransfer))
  /**
   * THE STANDING RECONCILIATION (§3.6, POD-2105). Offline machines are
   * `deferred` at plan time so an update can finish without them; this is what
   * converges them afterwards, on their own reconnect, with no operation and
   * no second click.
   */
  const updatesReconciler = new UpdateReconciler({
    updates: parts.updates,
    operationActive: async () =>
      (await parts.operations.engine.active(LIFECYCLE_EXCLUSION_GROUP)) !== undefined,
  })
  return { serverTransfer, updatesReconciler }
}
