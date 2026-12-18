import { z } from 'zod'

/** Files safe to move between Podium state roots. Identity and config remain local. */
export const ServerTransferManifestEntry = z.object({
  path: z.string().min(1).max(1024),
  size: z
    .number()
    .int()
    .nonnegative()
    .max(512 * 1024 * 1024),
  mode: z.number().int().min(0).max(0o777),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
})
export type ServerTransferManifestEntry = z.infer<typeof ServerTransferManifestEntry>

const transferId = z.string().uuid()
const operationId = z.string().min(1).max(200)
const requestId = z.string().min(1).max(200)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const machineId = z.string().min(1).max(200)
/** The vault's 32-byte data key, base64. */
const vaultDataKey = z.string().regex(/^[A-Za-z0-9+/]{43}=$/)
/** `vaultCheckValue(dataKey, transferId)`: HMAC-SHA256, hex. Reveals nothing about the key. */
const vaultCheck = z.string().regex(/^[a-f0-9]{64}$/)

export const SERVER_TRANSFER_MAX_CHUNK_BYTES = 512 * 1024
export const SERVER_TRANSFER_CAPACITY_MARGIN = 0.1

export const SERVER_TRANSFER_FORMAT_VERSION = 1
export const SERVER_MOVE_CAPABILITY = 'server-move.v1'
/**
 * The daemon takes the vault's data key in promotion and wraps it under its own
 * key file (credential management design §7, "Moving the server"). A source
 * whose vault holds a data key refuses a target that does not advertise it.
 */
export const SERVER_MOVE_VAULT_KEY_CAPABILITY = 'server-move.vault-key.v1'

/** Identity-bound portable package. Its canonical digest covers every field. */
export const ServerTransferManifest = z.object({
  formatVersion: z.literal(SERVER_TRANSFER_FORMAT_VERSION),
  operationId,
  transferId,
  sourceInstanceId: z.string().min(1).max(200),
  sourceMachineId: machineId,
  targetMachineId: machineId,
  sourceFeedId: z.string().min(1).max(200),
  sourceFeedEpoch: z.string().min(1).max(200),
  appVersion: z.string().min(1).max(200),
  schemaVersion: z.string().min(1).max(200),
  packageBytes: z
    .number()
    .int()
    .nonnegative()
    .max(512 * 1024 * 1024),
  files: z.array(ServerTransferManifestEntry).max(20_000),
})
export type ServerTransferManifest = z.infer<typeof ServerTransferManifest>

export const ServerTransferErrorCode = z.enum([
  'unknown-transfer',
  'conflicting-digest',
  'unsafe-path',
  'digest-mismatch',
  'size-mismatch',
  'offset-gap',
  'offset-overlap',
  'oversized-chunk',
  'unknown-file',
  'capacity-exceeded',
  'aborted',
  'committed',
  'uncertain-commit',
  'refused',
  'invalid-request',
  'candidate-invalid',
  'identity-mismatch',
  'timeout',
  'internal',
])
export type ServerTransferErrorCode = z.infer<typeof ServerTransferErrorCode>

export const ServerTransferSpaceProof = z.object({
  availableBytes: z.number().int().nonnegative(),
  requiredBytes: z.number().int().nonnegative(),
  sufficient: z.boolean(),
})
export type ServerTransferSpaceProof = z.infer<typeof ServerTransferSpaceProof>

export const ServerTransferTargetCapability = z.literal('server-only')
export type ServerTransferTargetCapability = z.infer<typeof ServerTransferTargetCapability>

export const ServerBindHost = z.enum(['127.0.0.1', '0.0.0.0'])
export type ServerBindHost = z.infer<typeof ServerBindHost>

/** Read-only evidence that the staged/imported instance matches the requested transfer. */
export const ServerTransferProof = z.object({
  operationId,
  transferId,
  manifestDigest: digest,
  targetMachineId: machineId,
  feedId: z.string().min(1).max(200),
  feedEpoch: z.string().min(1).max(200),
  schemaVersion: z.string().min(1).max(200),
  buildVersion: z.string().min(1).max(200),
})
export type ServerTransferProof = z.infer<typeof ServerTransferProof>
/** Proof created only after the promoted server has passed its serving callback. */
export const ServerTransferServingProof = ServerTransferProof.extend({
  publicUrl: z.string().min(1).max(2048),
  bindHost: ServerBindHost,
  port: z.number().int().positive().max(65_535),
  health: z.literal('serving'),
})
export type ServerTransferServingProof = z.infer<typeof ServerTransferServingProof>

export const ServerTransferPrepareRequestMessage = z.object({
  type: z.literal('serverTransferPrepareRequest'),
  requestId,
  transferId,
  manifest: ServerTransferManifest,
  manifestDigest: digest,
  publicUrl: z.string().min(1).max(2048),
  bindHost: ServerBindHost,
  port: z.number().int().positive().max(65_535),
  /** Opaque bearer used only by the target's ping-only candidate listener. */
  reachabilityToken: z.string().min(32).max(512),
})
export type ServerTransferPrepareRequestMessage = z.infer<
  typeof ServerTransferPrepareRequestMessage
>

export const ServerTransferChunkRequestMessage = z.object({
  type: z.literal('serverTransferChunkRequest'),
  requestId,
  transferId,
  manifestDigest: digest,
  path: z.string().min(1).max(1024),
  offset: z
    .number()
    .int()
    .nonnegative()
    .max(512 * 1024 * 1024),
  data: z.string().max(Math.ceil(SERVER_TRANSFER_MAX_CHUNK_BYTES / 3) * 4),
  expectedLength: z.number().int().positive().max(SERVER_TRANSFER_MAX_CHUNK_BYTES),
})
export type ServerTransferChunkRequestMessage = z.infer<typeof ServerTransferChunkRequestMessage>

export const ServerTransferValidateRequestMessage = z.object({
  type: z.literal('serverTransferValidateRequest'),
  requestId,
  transferId,
  manifestDigest: digest,
})
export type ServerTransferValidateRequestMessage = z.infer<
  typeof ServerTransferValidateRequestMessage
>

export const ServerTransferPromoteRequestMessage = z.object({
  type: z.literal('serverTransferPromoteRequest'),
  requestId,
  transferId,
  manifestDigest: digest,
  publicUrl: z.string().min(1).max(2048),
  bindHost: ServerBindHost,
  port: z.number().int().positive().max(65_535),
  targetMode: z.literal('server'),
  idempotencyKey: z.string().min(1).max(200),
  /**
   * The vault's data key, handed to the target in this field only; null when the
   * source vault has none to give (empty, or locked). SECRET: never logged, never
   * written to a journal, a stage file or the persisted promotion input.
   */
  vaultDataKey: vaultDataKey.nullable().optional(),
  /** The source's check value for `vaultDataKey`; the target refuses a key that does not match it. */
  vaultCheck: vaultCheck.optional(),
  /**
   * The install vault's data key (POD-8454): it seals the install's own secrets in
   * `server_secrets`, wrapped by the same outside key. Null when the source has none to give.
   * SECRET, as `vaultDataKey`.
   */
  installVaultDataKey: vaultDataKey.nullable().optional(),
  /** The source's check value for `installVaultDataKey`. */
  installVaultCheck: vaultCheck.optional(),
})
export type ServerTransferPromoteRequestMessage = z.infer<
  typeof ServerTransferPromoteRequestMessage
>

export const ServerTransferAbortRequestMessage = z.object({
  type: z.literal('serverTransferAbortRequest'),
  requestId,
  transferId,
  reason: z.string().max(500).optional(),
  manifestDigest: digest,
})
export type ServerTransferAbortRequestMessage = z.infer<typeof ServerTransferAbortRequestMessage>

export const ServerTransferInspectRequestMessage = z.object({
  type: z.literal('serverTransferInspectRequest'),
  requestId,
  transferId: transferId.optional(),
  manifestDigest: digest.optional(),
})
export type ServerTransferInspectRequestMessage = z.infer<
  typeof ServerTransferInspectRequestMessage
>
export const ServerTransferAcknowledgeRequestMessage = z.object({
  type: z.literal('serverTransferAcknowledgeRequest'),
  requestId,
  transferId,
  manifestDigest: digest,
})
export type ServerTransferAcknowledgeRequestMessage = z.infer<
  typeof ServerTransferAcknowledgeRequestMessage
>

/** Source server -> connected daemon: prove the ping-only target is reachable, then buffer. */
export const ServerEndpointProbeRequestMessage = z.object({
  type: z.literal('serverEndpointProbeRequest'),
  requestId,
  transferId,
  /** A move to a machine: the digest its candidate answers. A hosted move has none. */
  manifestDigest: digest.optional(),
  publicUrl: z.string().min(1).max(2048),
  reachabilityToken: z.string().min(32).max(512),
  /** A move to one of the workspace's machines names it; a hosted move names none. */
  targetMachineId: machineId.optional(),
  /** A hosted move (POD-9041), once `begin` answered: the hosted workspace. */
  workspaceId: z.string().min(1).max(200).optional(),
  /** The lowest daemon wire version the target admits; a daemon below it refuses the probe. */
  minDaemonWireVersion: z.number().int().positive().optional(),
})
export type ServerEndpointProbeRequestMessage = z.infer<typeof ServerEndpointProbeRequestMessage>

/** Source server -> quiesced daemon: authenticate the promoted server and durably switch to it. */
export const ServerEndpointCommitRequestMessage = z.object({
  type: z.literal('serverEndpointCommitRequest'),
  requestId,
  transferId,
  publicUrl: z.string().min(1).max(2048),
  targetMachineId: machineId.optional(),
  /** A hosted move: the workspace the daemon names at the new address from now on. */
  workspaceId: z.string().min(1).max(200).optional(),
})
export type ServerEndpointCommitRequestMessage = z.infer<typeof ServerEndpointCommitRequestMessage>

/** Source server -> quiesced daemon: the pre-promotion move aborted; resume the old link. */
export const ServerEndpointResumeRequestMessage = z.object({
  type: z.literal('serverEndpointResumeRequest'),
  requestId,
  transferId,
})
export type ServerEndpointResumeRequestMessage = z.infer<typeof ServerEndpointResumeRequestMessage>

export const ServerEndpointOperation = z.enum(['probe', 'commit', 'resume'])
export type ServerEndpointOperation = z.infer<typeof ServerEndpointOperation>

/** Connected daemon -> source server acknowledgement for endpoint handoff. */
export const ServerEndpointResultMessage = z.object({
  type: z.literal('serverEndpointResult'),
  requestId,
  transferId,
  operation: ServerEndpointOperation,
  ok: z.boolean(),
  /** On a refused resume: the URL the daemon already committed to; it did not resume. */
  publicUrl: z.string().min(1).max(2048).optional(),
  error: z.string().max(2_000).optional(),
})
export type ServerEndpointResultMessage = z.infer<typeof ServerEndpointResultMessage>

/** Source server -> browser/native client: continue this exact client at the promoted origin. */
export const ServerRelocationMessage = z.object({
  type: z.literal('serverRelocation'),
  transferId,
  publicUrl: z.string().min(1).max(2048),
  /** Short-lived one-shot browser claim. Sent only on the authenticated old socket. */
  claimToken: z.string().min(32).max(512).optional(),
})
export type ServerRelocationMessage = z.infer<typeof ServerRelocationMessage>

export const ServerTransferOperation = z.enum([
  'prepare',
  'chunk',
  'validate',
  'promote',
  'abort',
  'status',
  'acknowledge',
])
export type ServerTransferOperation = z.infer<typeof ServerTransferOperation>

export const ServerTransferState = z.enum([
  'prepared',
  'staging',
  'idle',
  'validated',
  'promoting',
  'promoted',
  'aborted',
  'uncertain',
])
export type ServerTransferState = z.infer<typeof ServerTransferState>

/** All target-daemon replies use one result family so correlation is single-path. */
export const ServerTransferResultMessage = z.object({
  type: z.literal('serverTransferResult'),
  requestId,
  transferId: transferId.optional(),
  operation: ServerTransferOperation,
  ok: z.boolean(),
  state: ServerTransferState,
  manifestDigest: digest.optional(),
  sourceMachineId: machineId.optional(),
  publicUrl: z.string().min(1).max(2048).optional(),
  port: z.number().int().positive().max(65_535).optional(),
  path: z.string().optional(),
  offset: z.number().int().nonnegative().optional(),
  receivedBytes: z.number().int().nonnegative().optional(),
  idempotent: z.boolean().optional(),
  cleaned: z.boolean().optional(),
  acknowledged: z.boolean().optional(),
  targetCapability: ServerTransferTargetCapability.optional(),
  buildVersion: z.string().min(1).max(200).optional(),
  wireSchemaDigest: z.string().min(1).max(200).optional(),
  space: ServerTransferSpaceProof.optional(),
  proof: ServerTransferProof.optional(),
  servingProof: ServerTransferServingProof.optional(),
  /** Promote: the target's check value for the data key it stored. */
  vaultCheck: vaultCheck.optional(),
  errorCode: ServerTransferErrorCode.optional(),
  error: z.string().max(2_000).optional(),
})
export type ServerTransferResultMessage = z.infer<typeof ServerTransferResultMessage>

/** Stable bytes used for manifest authentication and cross-runtime comparison. */
export function canonicalServerTransferManifest(
  manifest: ServerTransferManifest | ServerTransferManifestEntry[],
): string {
  if (Array.isArray(manifest))
    throw new TypeError('full identity-bound server transfer manifest is required')
  return JSON.stringify({
    formatVersion: manifest.formatVersion,
    operationId: manifest.operationId,
    transferId: manifest.transferId,
    sourceInstanceId: manifest.sourceInstanceId,
    sourceMachineId: manifest.sourceMachineId,
    targetMachineId: manifest.targetMachineId,
    sourceFeedId: manifest.sourceFeedId,
    sourceFeedEpoch: manifest.sourceFeedEpoch,
    appVersion: manifest.appVersion,
    schemaVersion: manifest.schemaVersion,
    packageBytes: manifest.packageBytes,
    files: [...manifest.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  })
}
