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

import type { BlobStore } from '@podium/blob-store'
import type { OneTimeCodeOperations } from '@podium/identity'
import { createLogger } from '@podium/logger'
import type { MachineId } from '@podium/model'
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
import type { MachinesService } from './modules/machines/service'
import type { TranscriptLake } from './modules/memory/lake'
import type { OperationsModule } from './modules/operations'
import { LIFECYCLE_EXCLUSION_GROUP } from './modules/operations/lifecycle'
import { hostedImportClient } from './modules/server-transfer/hosted-client'
import { hostedMoveCredentials } from './modules/server-transfer/hosted-grant'
import { hostedTarget, type UpdateKeyHandover } from './modules/server-transfer/hosted-target'
import type { ServerMoveLegs } from './modules/server-transfer/legs'
import {
  restartSourceAfterRecovery,
  retireSourceAfterTransfer,
} from './modules/server-transfer/lifecycle'
import { serverMoveOperationKind } from './modules/server-transfer/operation'
import type { PortableStateFenceHandle } from './modules/server-transfer/portable-fence'
import {
  ServerTransferService,
  type ServerTransferTargetState,
} from './modules/server-transfer/service'
import { sourceTransferFence } from './modules/server-transfer/source-fence'
import { readPromotedTargetMetadata } from './modules/server-transfer/target-status'
import { updateOperationKind } from './modules/updates/operation'
import { UpdateReconciler } from './modules/updates/reconciler'
import type { UpdatesService } from './modules/updates/service'
import { exportWorkspace } from './modules/workspace-package/exporter'
import { buildSchemaLevel } from './modules/workspace-package/format'
import type { SessionStore } from './store'
import { type TransferOwnerLine, transferStoreOf } from './transfer-store-control'

/** What a workspace's registry gives the installation's services to run on. */

const log = createLogger('server:installation-services')

export interface InstallationServiceParts {
  readonly store: SessionStore
  /** The workspace's user files: a move to Podium Cloud carries them in its package. */
  readonly files: BlobStore
  readonly instanceId: string
  /** This binary's version label, the move's source version. */
  readonly targetVersion: (() => string | undefined) | undefined
  readonly machines: MachinesService
  /** The move's ten legs on its own transport (POD-8122), built by the machine process. */
  readonly serverMoveLegs: ServerMoveLegs
  readonly daemonLinks: DaemonLinks
  /** The client sockets of this process: a move tells each where the server went. */
  readonly clients: ClientRegistry
  readonly clientRelocationCodes: (() => OneTimeCodeOperations) | undefined
  /** The transcript lake's mirror, held still across a server move's final snapshot. */
  readonly transcriptLake: Pick<TranscriptLake, 'pauseMirroring' | 'resumeMirroring'>
  readonly backgroundFileWork: { pause(): Promise<void>; resume(): void } | undefined
  readonly portableStateFence: PortableStateFenceHandle
  readonly afterServerMoveJournalCommitted: (() => void) | undefined
  /** A machine child's database owner, its parent; none when this process owns the file. */
  readonly transferOwner: TransferOwnerLine | undefined
  readonly updates: UpdatesService
  /** The workspace's operations: the installation's kinds are registered on it. */
  readonly operations: OperationsModule
  /** This server's update key, for a move to another key (POD-9045); none without one. */
  readonly updateKey: UpdateKeyHandover | undefined
}

/** What {@link buildInstallationServices} built; its operation kinds are registered. */
export interface InstallationServices {
  readonly serverTransfer: ServerTransferService
  readonly updatesReconciler: UpdateReconciler
}

export type BuildInstallationServices = (parts: InstallationServiceParts) => InstallationServices

/** Build the installation's services on a workspace's parts, and register its operation kinds. */
export const buildInstallationServices: BuildInstallationServices = (parts) => {
  const { store, machines, serverMoveLegs } = parts
  const transferStore = transferStoreOf(store, parts.transferOwner)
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
        online: machines.linkedHere(machineId),
        capable:
          machine?.wireSchemaDigest === digest && machine.serverMoveEligibility?.eligible === true,
        // POD-2700. `undefined` components mean NOT RECORDED, which must not
        // refuse — same reading as everywhere else — so only an evaluated row
        // that lacks the component answers `false`.
        linkedHere:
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
    background: parts.backgroundFileWork,
    mirror: {
      pause: async () => await parts.transcriptLake.pauseMirroring(),
      resume: async () => await parts.transcriptLake.resumeMirroring(),
    },
    portable: parts.portableStateFence,
    // In a machine child the owner's writers are fenced first (its worker, its portable fence,
    // its connection), then this process's connection; release in reverse (transfer-store-control.ts).
    store: {
      begin: async () => await transferStore.beginTransferFence(),
      end: async () => await transferStore.endTransferFence(),
    },
  })
  const serverTransfer = new ServerTransferService({
    stateRoot: stateDir(),
    sourceInstanceId: parts.instanceId,
    hostMachine: store.hostMachine,
    sourceApplicationVersion: parts.targetVersion?.() ?? 'dev',
    sourceSchemaVersion: () => transferStore.schemaVersionForTransfer(),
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
    rpc: serverMoveLegs.rpc,
    // Credential management design §7: the data key moves in promotion, only to a
    // target the server itself judged not `plain`.
    // Read through at each use: the store opens its vault at boot, after which
    // this always answers; a registry built over a bare store still constructs.
    vault: {
      state: () => store.vault.state(),
      loadedStatus: () => store.vault.loadedStatus(),
      exportDataKey: () => store.vault.exportDataKey(),
      exportInstallDataKey: () => store.database.installSecrets.installVault.exportDataKey(),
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
      linkedHereIds: () => machines.linkedHereIds(),
      probeCandidate: async (input) => {
        // A move to Podium Cloud: the hosted address answers its `/version` (POD-9041).
        if (input.targetMachineId === undefined) {
          const response = await fetch(new URL('/version', input.publicUrl), {
            signal: AbortSignal.timeout(10_000),
          })
          if (!response.ok) throw new Error(`Podium Cloud answered HTTP ${response.status}`)
          return
        }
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
      ...serverMoveLegs.endpoints,
      prepareClientRelocations: relocations.prepare,
      cancelClientRelocations: relocations.cancel,
      relocateClients: (input) => {
        const claimFor = input.operationId ? relocations.take(input.operationId) : undefined
        for (const client of parts.clients.values()) {
          const claimToken = claimFor?.(client.id)
          parts.clients.deliverAccountEvent(client, {
            type: 'serverRelocation',
            transferId: input.transferId,
            publicUrl: input.publicUrl,
            ...(claimToken ? { claimToken } : {}),
            ...(input.workspaceSlug ? { workspaceSlug: input.workspaceSlug } : {}),
          })
        }
      },
    },
    sourceHealthy: () => transferStore.checkpointForTransfer(),
    checkpoint: () => transferStore.checkpointForTransfer(),
    // A move to a machine (POD-9043): the workspace package with its installation section,
    // exported from the fenced source and streamed over the move's chunk leg.
    machinePackage: {
      schemaLevel: () => buildSchemaLevel(),
      files: parts.files,
      exportPackage: async (writer) =>
        await exportWorkspace({
          database: store.database,
          workspaceId: store.workspaceId,
          files: parts.files,
          vault: { exportDataKey: () => store.vault.exportDataKey() },
          installation: {
            exportInstallDataKey: () => store.database.installSecrets.installVault.exportDataKey(),
          },
          writer,
        }),
    },
    ...(parts.updateKey === undefined ? {} : { updateKey: parts.updateKey }),
    sealSecrets: async () => {
      await store.secrets.sealInPlace()
      await store.database.sealInstallSecrets()
    },
    fence: async () => await sourceFence.fence(),
    releaseFence: async () => {
      await sourceFence.releaseFence()
      await machines.resumeAfterTransferFence()
    },
    demoteSource: ({ transferId, publicUrl, workspaceId, appUrl, workspaceSlug, statement }) => {
      prepareSourceDaemonCutover({
        transferId,
        serverUrl: publicUrl,
        ...(workspaceId ? { workspaceId } : {}),
        ...(appUrl ? { appUrl } : {}),
        ...(workspaceSlug ? { workspaceSlug } : {}),
        ...(statement ? { statement } : {}),
      })
    },
    // The service fsyncs committed before this callback. Desktop continuity
    // therefore sees matching daemon config + committed journal before exit.
    afterJournalCommitted: parts.afterServerMoveJournalCommitted,
    afterCommitted: ({ serverUrl }) => retireSourceAfterTransfer(serverUrl),
    // A move to Podium Cloud (POD-9041): the workspace package, exported from the fenced
    // source, goes up from this process to the hosted import routes.
    hostedTarget: (target) =>
      hostedTarget(
        {
          stateRoot: stateDir(),
          credentials: hostedMoveCredentials(store),
          client: (origin) => hostedImportClient(origin),
          sourceHealthy: () => transferStore.checkpointForTransfer(),
          schemaLevel: () => buildSchemaLevel(),
          files: parts.files,
          figures: async () => ({
            members: (await store.users.list()).length,
            machines: (await machines.listMachines()).filter((machine) => !machine.revokedAt)
              .length,
          }),
          mirror: {
            pause: () => parts.transcriptLake.pauseMirroring(),
            resume: async () => {
              if (!store.database.transferFenceActive) await parts.transcriptLake.resumeMirroring()
            },
          },
          exportPackage: async (writer, updateKey, transcripts) =>
            await exportWorkspace({
              database: store.database,
              workspaceId: store.workspaceId,
              files: parts.files,
              vault: { exportDataKey: () => store.vault.exportDataKey() },
              writer,
              transcripts,
              ...(updateKey === undefined ? {} : { updateKey }),
            }),
          ...(parts.updateKey === undefined ? {} : { updateKey: parts.updateKey }),
          vaultDataKey: () => store.vault.exportDataKey(),
        },
        target,
      ),
    // A machine child's source restarts as a whole: its parent started recovery-only.
    afterRecoveredAbort: () => {
      const owner = parts.transferOwner
      if (!owner) {
        restartSourceAfterRecovery()
        return
      }
      void owner.restartServer().catch((error: unknown) => {
        log.error('the server did not restart after the recovered move; restart it by hand', {
          error,
        })
      })
    },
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
