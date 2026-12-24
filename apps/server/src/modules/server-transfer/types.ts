import type { MachineId } from '@podium/model'
import type {
  ServerTransferManifest as ProtocolServerTransferManifest,
  ServerBindHost,
  ServerTransferPart,
  NewServerView,
  ServerStartReport,
  ServerTransferProof,
  ServerTransferServingProof,
  TranscriptProof,
} from '@podium/protocol'
import { SERVER_TRANSFER_FORMAT_VERSION } from '@podium/protocol'
import type { MoveStatement } from '@podium/runtime/move-statement'

export { SERVER_TRANSFER_FORMAT_VERSION }
export const SERVER_TRANSFER_CONFIRMATION = 'TRANSFER SERVER' as const
/**
 * The confirmation of a move to the hosted service. Its own words: once the hosted side
 * finished the import the move cannot be undone, and the screen says so before it is typed.
 */
export const HOSTED_TRANSFER_CONFIRMATION = 'MOVE TO PODIUM CLOUD' as const

/**
 * THE STEPS OF A MOVE, in the order the driver takes them (POD-9041). The journal records each
 * step BEFORE it is taken (`TransferRecord.step`), so a crash at any of them leaves a journal
 * `recover()` can finish or abort from. A target may skip a step it has nothing for; it never
 * takes one that is not here. The crash test walks this list.
 */
export const SERVER_MOVE_STEPS = [
  /** The target's own checks that change something there (hosted: the grant is spent). */
  'open',
  /** Before the fence, while the source still serves (machine: the target's reservation). */
  'stage',
  'validate',
  /** Every connected machine proves it reaches the target, then holds its frames. */
  'probe',
  'fence',
  /** The copy made under the fence: the workspace package, for either kind of target. */
  'final-stage',
  'final-validate',
  /** The commit: from here the move cannot be aborted. */
  'promote',
  /** Every probed machine is told the new address. */
  'endpoint-commit',
  /** The source becomes a machine of the target. */
  'retire',
] as const
export type ServerMoveStep = (typeof SERVER_MOVE_STEPS)[number]

/**
 * What a hosted move keeps in its journal: never the grant, the move token or a key (those are
 * sealed under the install vault, `hosted-credentials.ts`).
 */
export interface HostedTargetRecord {
  kind: 'hosted'
  /** The hosted API origin the person pasted, normalized. */
  origin: string
  /** Browser destination advertised by the API at preflight, also used during recovery. */
  appUrl: string
  /** SHA-256 of the grant: names which held grant this move spends, reveals nothing. */
  grantSha256: string
  /** The member who moves the workspace; the grant's account is bound to them there. */
  moverMemberId: string
  /** From the hosted `status` before the fence (POD-9040's preflight fields, when answered). */
  schemaLevel?: string
  maxPackageBytes?: number
  minDaemonWireVersion?: number
  /** The key Podium Cloud's machines pin for updates: the source signs its rotation to it. */
  updatePubkey?: string
  /** From `begin` under the fence: the hosted workspace and the key the vault key is sealed to. */
  workspaceId?: string
  slug?: string
  handoverKey?: string
  /** Progress while hashing or reconciling the inventory, zero during upload. */
  transcriptFilesScanned?: number
  /** The hosted read-back of the lake, confirmed before the fence. */
  transcripts?: TranscriptProof
  /** The package exported under the fence. */
  package?: {
    dir: string
    manifestSha256: string
    packageId: string
    parts: number
    bytes: number
    rows: number
    /** Whether the package names a vault check: the vault key must be handed over. */
    vault: boolean
  }
  vaultKeyHeld?: boolean
}

export type TransferJournalState =
  | 'preparing'
  | 'staged'
  | 'validated'
  | 'fence-pending'
  | 'source-fenced'
  | 'committing'
  | 'committed'
  | 'aborted'
  | 'commit-uncertain'

export type ServerTransferOutcomeState = 'aborted' | 'committed' | 'commit-uncertain'
export type ServerTransferPhase =
  | 'preparing'
  | 'copying'
  | 'validating'
  | 'switching'
  | 'connected'
  | 'aborted'
  | 'commit-uncertain'

export type ServerTransferManifestBody = ProtocolServerTransferManifest
export type ServerTransferManifest = ProtocolServerTransferManifest & { digest: string }

/**
 * WHAT THIS SERVER KNOWS OF THE NEW ONE while the switch is open (POD-9224): the last answer of
 * the machine it moves to, for the person who waits. Times are this server's own clock.
 */
export type NewServerFact = {
  state: NewServerView['state']
  /** When it was learned; for `unreachable`, when the answers stopped. */
  at: number
  startedAt?: number
  step?: string
  /** When the new server last reported a step of its start. */
  progressAt?: number
  failedStarts?: number
  error?: string
}

export interface TransferRecord {
  /** Signed before the commit; the retired source's old address serves it (POD-9199). */
  moveStatement?: MoveStatement
  operationId: string
  phase: ServerTransferPhase
  partsSent?: number
  bytesCopied: number
  totalBytes: number
  transferId: string
  /** The machine the server moves to; absent for a move to the hosted service. */
  targetMachineId?: MachineId
  /** A move to the hosted service; absent for a move to a machine. */
  hosted?: HostedTargetRecord
  /** The step being taken: recorded before it is (SERVER_MOVE_STEPS). */
  step?: ServerMoveStep
  /** The address machines dial: the target machine's URL, or the hosted API origin. */
  publicUrl: string
  bindHost: ServerBindHost
  port: number
  sourceMachineId: MachineId
  sourceInstanceId: string
  packageDir: string
  manifest: ServerTransferManifest | null
  idempotencyKey: string
  targetProof: boolean
  sourceConnected: boolean
  reachabilityToken?: string
  /** THE ENDPOINT STATE OF EACH OTHER MACHINE (POD-8122). Probed: it holds its frames for
   *  the switch. */
  quiescedMachineIds?: MachineId[]
  /** A commit went out and its answer is not known yet: written BEFORE the commit is sent, so
   *  a lost answer or a restart can never lead to a second commit sent blind. */
  endpointCommitSentMachineIds?: MachineId[]
  /** The commit was answered: the daemon switched to the new server. */
  endpointCommittedMachineIds?: MachineId[]
  /** The commit's answer was lost and the machine has no link here since: it left this server
   *  (a daemon that commits closes its link here at once). Nothing more is sent to it. */
  endpointLeftMachineIds?: MachineId[]
  /** Not connected when the move asked; told nothing. */
  offlineMachineIds?: MachineId[]
  /** What is known of the new server while the switch is open (POD-9224). */
  newServer?: NewServerFact
  probe?: { transferId: string; manifestDigest: string }
}

export interface TransferJournalEntry {
  formatVersion: typeof SERVER_TRANSFER_FORMAT_VERSION
  state: TransferJournalState
  record: TransferRecord
  error?: { code: string; message: string }
  cleanup?: { result: 'cleaned' | 'pending'; detail?: string }
  createdAt: string
  updatedAt: string
}

/** Where the server moves: one of the workspace's machines, or the hosted service. */
export type ServerTransferTarget =
  | { kind: 'machine'; machineId: MachineId }
  /** `grantSha256` names the grant held sealed for this move (`holdHostedGrant`); the grant
   *  itself never travels in an input, an effect row or an operation. */
  | { kind: 'hosted'; origin: string; grantSha256: string; moverMemberId: string }

export type ServerTransferInput =
  | {
      target: { kind: 'machine'; machineId: MachineId }
      publicUrl: string
      bindHost: ServerBindHost
      port?: number
      confirmation: typeof SERVER_TRANSFER_CONFIRMATION
    }
  | {
      target: { kind: 'hosted'; origin: string; grantSha256: string; moverMemberId: string }
      confirmation: typeof HOSTED_TRANSFER_CONFIRMATION
    }

export type ServerTransferApplyPhase = 'prepare' | 'stage' | 'validate' | 'fence' | 'commit'

export interface ServerTransferAuthorization {
  reauthorize(phase: ServerTransferApplyPhase): void | Promise<void>
}

export interface ServerTransferOutcome {
  ok: boolean
  transferId: string
  state: ServerTransferOutcomeState
  targetMachineId?: MachineId
  /** The hosted workspace a hosted move went to. */
  workspaceId?: string
  publicUrl: string
  error?: { code: string; message: string }
  cleanup?: { result: 'cleaned' | 'pending'; detail?: string }
}

export type TransferProof = ServerTransferProof
export type TargetHealthProof = ServerTransferServingProof

/** Safe projection of target-owned durable promotion metadata. */
export interface PromotedTargetMetadata {
  operationId: string
  transferId: string
  sourceMachineId: MachineId
  targetMachineId: MachineId
  publicUrl: string
  bindHost: ServerBindHost
  manifestDigest: string
  port: number
  state: 'promoted'
  proof: TargetHealthProof
}

/** Strict target-owned marker for the health-only boot window. */
export interface PromotingTargetMetadata {
  operationId: string
  transferId: string
  sourceMachineId: MachineId
  targetMachineId: MachineId
  publicUrl: string
  bindHost: ServerBindHost
  manifestDigest: string
  port: number
  state: 'promoting'
  proof: TransferProof
}

export interface ServerTransferFailure {
  code: string
  detail: string
}

export type ServerTransferRpcResult<T> =
  | ({ ok: true } & T)
  | { ok: false; state: string; error: ServerTransferFailure }

/**
 * A validate or promote refusal. A validate refusal can carry the target's check value for the
 * key it was given: the target refused before it imported anything, so the source aborts
 * cleanly (epic Task 22).
 */
export type ServerTransferPromoteRefusal = {
  ok: false
  state: string
  error: ServerTransferFailure
  vaultCheck?: string
  /**
   * The promote frame was refused at the send and never queued: no daemon link,
   * or none safe for the vault key, was live when it was to go out. The target
   * saw nothing, so the commit never began.
   */
  notSent?: true
  /** The promote went out and no answer came: the target may have acted on it. */
  unanswered?: true
}

/**
 * The source vault, as far as a transfer needs it; the store's `Vault` satisfies
 * it (credential management design §7, "Moving the server").
 */
export interface TransferVault {
  state(): 'ready' | 'empty' | 'locked'
  /** The fixed path remains available after the transfer fences the source store. */
  loadedStatus(): { keyPath: string }
  /** The data key; null when the vault has none it can open. The caller wipes it. */
  exportDataKey(): Buffer | null
  /** The install vault's data key (POD-8454); null when it has none it can open. The caller wipes it. */
  exportInstallDataKey(): Buffer | null
}

/** Dedicated machine-scoped port. POD-1748 owns its protocol implementation. */
export interface ServerTransferRpc {
  serverTransferPrepare(
    input: {
      transferId: string
      sourceMachineId: MachineId
      manifest: ServerTransferManifest
      publicUrl: string
      bindHost: ServerBindHost
      port: number
      reachabilityToken: string
    },
    targetMachineId: MachineId,
  ): Promise<
    ServerTransferRpcResult<{
      state: 'prepared'
      manifestDigest: string
      targetMachineId: MachineId
      targetCapability: 'server-only'
      buildVersion: string
      wireSchemaDigest: string
      receivedBytes: number
      space: { availableBytes: number; requiredBytes: number; sufficient: boolean }
    }>
  >
  serverTransferChunk(
    input: {
      transferId: string
      manifestDigest: string
      /** The package's manifest, or a numbered part (POD-9043). */
      part: ServerTransferPart
      offset: number
      expectedLength: number
      data: Buffer
    },
    targetMachineId: MachineId,
  ): Promise<
    ServerTransferRpcResult<{
      state: 'staging'
      manifestDigest: string
      part: ServerTransferPart
      offset: number
      receivedBytes: number
    }>
  >
  /**
   * The target imports the received package into its candidate (POD-9043), with the vault keys
   * handed over in this request alone. `importing`: ask again; `validated`: the candidate is
   * complete and proven.
   */
  serverTransferValidate(
    input: {
      transferId: string
      manifestDigest: string
      /** SECRET: the workspace vault's data key, base64; null when the vault has none. */
      vaultDataKey?: string | null
      /** `vaultCheckValue(dataKey, transferId)`; present exactly when a key is sent. */
      vaultCheck?: string
      /** SECRET: the install vault's data key, base64 (POD-8454); null when it has none. */
      installVaultDataKey?: string | null
      /** `vaultCheckValue(installDataKey, transferId)`; present exactly when a key is sent. */
      installVaultCheck?: string
    },
    targetMachineId: MachineId,
  ): Promise<
    | { ok: true; state: 'validated'; proof: TransferProof; vaultCheck?: string }
    | { ok: true; state: 'importing' }
    | ServerTransferPromoteRefusal
  >
  serverTransferPromote(
    input: {
      transferId: string
      manifestDigest: string
      publicUrl: string
      bindHost: ServerBindHost
      port: number
      targetMode: 'server'
      idempotencyKey: string
    },
    targetMachineId: MachineId,
  ): Promise<
    | { ok: true; state: 'promoted'; proof?: TargetHealthProof }
    /** The target works on it: ask again. `serverStart` once its server was started. */
    | { ok: true; state: 'promoting'; serverStart?: ServerStartReport }
    | ServerTransferPromoteRefusal
  >
  serverTransferAcknowledge(
    input: { transferId: string; manifestDigest: string },
    targetMachineId: MachineId,
  ): Promise<
    ServerTransferRpcResult<{
      state: 'promoted'
      transferId: string
      manifestDigest: string
      acknowledged: true
    }>
  >
  serverTransferAbort(
    input: { transferId: string; manifestDigest: string; reason: string },
    targetMachineId: MachineId,
  ): Promise<
    ServerTransferRpcResult<{
      state: 'aborted'
      transferId: string
      manifestDigest: string
      cleanup: 'cleaned' | 'pending'
    }>
  >
  inspectServerTransfer(
    input: {
      transferId?: string
      manifestDigest?: string
      /** Preflight: the free bytes a move would need; the answer carries the target's space. */
      requiredBytes?: number
    },
    targetMachineId: MachineId,
  ): Promise<
    ServerTransferRpcResult<{
      state:
        | 'idle'
        | 'prepared'
        | 'staging'
        | 'importing'
        | 'validated'
        /** The target stopped halfway through its promotion, which can be run again. */
        | 'promoting'
        | 'promoted'
        | 'aborted'
        | 'uncertain'
      transferId?: string
      manifestDigest?: string
      proof?: TargetHealthProof
      publicUrl?: string
      port?: number
      sourceConnected: boolean
      /** The check value of the workspace vault key the target's candidate stores. */
      vaultCheck?: string
      space?: { availableBytes: number; requiredBytes: number; sufficient: boolean }
    }>
  >
}

/**
 * One endpoint leg's answer. `refused`: the daemon answered no. `not-sent`: nothing went out
 * (no link here). `unknown`: the frame went out and no answer came (transport.ts).
 */
export type ServerEndpointLegResult =
  | { ok: true }
  | { ok: false; answer: 'refused' | 'not-sent' | 'unknown'; error: string }
  /** A resume the daemon refused because it already committed to `publicUrl`: it left. */
  | { ok: false; answer: 'committed'; publicUrl: string; error: string }

/**
 * Where a machine is sent: the target machine's address, or the hosted origin and the hosted
 * workspace the machine must name from then on (POD-9041). A hosted target names no machine;
 * its `workspaceId` is known once the hosted `begin` answered, so the probe before the fence
 * carries none and the commit always does.
 */
export interface ServerEndpointTarget {
  publicUrl: string
  targetMachineId?: MachineId
  workspaceId?: string
}

/** A probe: the machine proves it reaches the target's candidate, then holds its frames. */
export interface ServerEndpointProbe extends ServerEndpointTarget {
  transferId: string
  /** What a machine target's candidate answers. A hosted target has no candidate route: a
   *  machine proves it reaches the hosted address at its `/version` (POD-9041). */
  manifestDigest?: string
  reachabilityToken: string
  /** The lowest daemon wire version the target admits; a machine below it refuses. */
  minDaemonWireVersion?: number
}

/** A commit: the machine authenticates at the target and durably switches to it. */
export interface ServerEndpointCommit extends ServerEndpointTarget {
  transferId: string
}

/** The three legs to every other machine, on the server move's transport (legs.ts). */
export interface ServerEndpointLegs {
  probeMachine(input: ServerEndpointProbe, machineId: MachineId): Promise<ServerEndpointLegResult>
  commitMachine(input: ServerEndpointCommit, machineId: MachineId): Promise<ServerEndpointLegResult>
  resumeMachine(transferId: string, machineId: MachineId): Promise<ServerEndpointLegResult>
  /** Whether this process holds the machine's link now: what a lost commit is read by. */
  linkedHere(machineId: MachineId): boolean
}

export interface ServerEndpointHandoff extends ServerEndpointLegs {
  registeredMachineIds(): Promise<MachineId[]>
  linkedHereIds(): MachineId[]
  probeCandidate(input: ServerEndpointProbe): Promise<void>
  /** Mint short-lived browser claims while their hashes can still enter the final snapshot. */
  prepareClientRelocations(operationId: string): Promise<void>
  cancelClientRelocations(operationId: string): Promise<void>
  /** Only a move to a machine supplies an operation id to redeem prepared browser claims. */
  relocateClients(input: {
    transferId: string
    publicUrl: string
    operationId?: string
    /** A move to Podium Cloud: browsers open their page under `/w/<slug>` at its app. */
    workspaceSlug?: string
  }): void
}

export const TRANSFER_FAILURE_CODES = {
  ACTIVE_TRANSFER: 'active-transfer',
  INVALID_CONFIRMATION: 'invalid-confirmation',
  INVALID_URL: 'invalid-url',
  TARGET_NOT_FOUND: 'target-not-found',
  TARGET_IS_SOURCE: 'target-is-source',
  TARGET_OFFLINE: 'target-offline',
  /** POD-2700: the target runs no Podium daemon, so promotion has nothing to
   *  drive. Distinct from `TARGET_OFFLINE` because waiting cannot fix it. */
  TARGET_NO_DAEMON: 'target-no-daemon',
  TARGET_UNSUPPORTED: 'target-unsupported',
  /** The target's daemon link is `plain`: the server, its database and the vault key do
   *  not cross it (credential management design §8). */
  TARGET_LINK_NOT_ENCRYPTED: 'target-link-not-encrypted',
  /** The target refused the vault data key before promoting: its check value differs. */
  VAULT_CHECK_FAILED: 'vault-check-failed',
  SOURCE_UNHEALTHY: 'source-unhealthy',
  DISK_FULL: 'disk-full',
  SNAPSHOT_FAILED: 'snapshot-failed',
  SOURCE_CHANGED: 'source-changed',
  REAUTHORIZATION_DENIED: 'reauthorization-denied',
  TARGET_REJECTED: 'target-rejected',
  TARGET_PROOF_MISSING: 'target-proof-missing',
  TARGET_UNREACHABLE: 'target-unreachable',
  FLEET_HANDOFF_FAILED: 'fleet-handoff-failed',
  SOURCE_CONFIG_FAILED: 'source-config-failed',
  COMMIT_UNCERTAIN: 'commit-uncertain',
  /** A leg went out and no answer came in its time limit, or its link closed (POD-8122). */
  ANSWER_UNKNOWN: 'answer-unknown',
  HANDOFF_ORPHANED: 'handoff-orphaned',
  HANDOFF_UNSEALED: 'handoff-unsealed',
  BOOT_RECOVERY: 'boot-recovery',
  RECOVERY_REFUSED: 'recovery-refused',
  LEGACY_TRANSFER_IN_PROGRESS: 'legacy-transfer-in-progress',
  /** Podium Cloud refused the import grant or the move token: unknown, spent, expired or
   *  revoked (POD-9041). A new grant from the account page starts again. */
  GRANT_REFUSED: 'grant-refused',
  /** The target runs another schema level than this server (POD-9041). */
  SCHEMA_LEVEL: 'schema-level',
  /** The workspace is larger than the target accepts, or over a plan limit (POD-9041). */
  TARGET_TOO_SMALL: 'target-too-small',
  INTERNAL: 'internal',
} as const

export type TransferFailureCode =
  (typeof TRANSFER_FAILURE_CODES)[keyof typeof TRANSFER_FAILURE_CODES]
