import { z } from 'zod'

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

/**
 * 2: the move carries a workspace package (POD-9043): the manifest names the package by its
 * manifest's digest, the chunk leg carries the package's manifest and its parts, and the target
 * imports the package into a fresh database when it validates.
 */
export const SERVER_TRANSFER_FORMAT_VERSION = 2
/** v2: the move carries a workspace package (POD-9043); a v1 daemon takes only the old file copy. */
export const SERVER_MOVE_CAPABILITY = 'server-move.v2'
/**
 * The daemon takes the vault's data key in promotion and wraps it under its own
 * key file (credential management design §7, "Moving the server"). A source
 * whose vault holds a data key refuses a target that does not advertise it.
 */
export const SERVER_MOVE_VAULT_KEY_CAPABILITY = 'server-move.vault-key.v1'

/**
 * THE WORKSPACE PACKAGE A MOVE CARRIES (POD-9043): its manifest (`manifest.json`, by its SHA-256,
 * which is the package's identity) and its parts. The target learns each part's length and
 * SHA-256 from the manifest, which goes first.
 */
export const ServerTransferPackage = z.object({
  /** SHA-256 of the package's manifest bytes. */
  digest,
  manifestBytes: z
    .number()
    .int()
    .positive()
    .max(1024 * 1024 * 1024),
  parts: z.number().int().nonnegative().max(10_000_000),
  /** The sum of the parts' lengths. */
  partBytes: z.number().int().nonnegative(),
  workspaceId: z.string().min(1).max(200),
})
export type ServerTransferPackage = z.infer<typeof ServerTransferPackage>

/** The part a chunk belongs to: the package's manifest, or a numbered part. */
export const ServerTransferPart = z.union([
  z.literal('manifest'),
  z.number().int().nonnegative().max(10_000_000),
])
export type ServerTransferPart = z.infer<typeof ServerTransferPart>

/** Identity-bound move manifest. Its canonical digest covers every field. */
export const ServerTransferManifest = z.object({
  formatVersion: z.literal(SERVER_TRANSFER_FORMAT_VERSION),
  operationId,
  transferId,
  sourceInstanceId: z.string().min(1).max(200),
  sourceMachineId: machineId,
  targetMachineId: machineId,
  appVersion: z.string().min(1).max(200),
  /** The workspace package's schema level; the target imports only its own. */
  schemaLevel: z.string().min(1).max(400),
  /**
   * The package; null for the stage before the fence, which reserves the target, opens its
   * candidate listener and checks its disk, while the source still serves.
   */
  package: ServerTransferPackage.nullable(),
  /** Free bytes the target needs: the package, and the database and files it becomes. */
  requiredBytes: z.number().int().nonnegative(),
})
export type ServerTransferManifest = z.infer<typeof ServerTransferManifest>

/** The bytes the chunk leg carries: the package's manifest, then its parts. */
export function serverTransferStreamBytes(manifest: ServerTransferManifest): number {
  return manifest.package === null ? 0 : manifest.package.manifestBytes + manifest.package.partBytes
}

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
  'import-failed',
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
  part: ServerTransferPart,
  offset: z
    .number()
    .int()
    .nonnegative()
    .max(1024 * 1024 * 1024),
  data: z.string().max(Math.ceil(SERVER_TRANSFER_MAX_CHUNK_BYTES / 3) * 4),
  expectedLength: z.number().int().positive().max(SERVER_TRANSFER_MAX_CHUNK_BYTES),
})
export type ServerTransferChunkRequestMessage = z.infer<typeof ServerTransferChunkRequestMessage>

/**
 * Validate: every part against the package's manifest, then the import of the package into a
 * fresh database beside the target's live state (POD-9043). The import runs on after the answer
 * (`importing`); the same request again answers how it stands, and `validated` once the candidate
 * database is complete.
 */
export const ServerTransferValidateRequestMessage = z.object({
  type: z.literal('serverTransferValidateRequest'),
  requestId,
  transferId,
  manifestDigest: digest,
  /**
   * The workspace vault's data key, handed to the target in this field only, for the import;
   * null when the source vault has none. SECRET: never logged, never written to a journal, a
   * stage file or an error text.
   */
  vaultDataKey: vaultDataKey.nullable().optional(),
  /** `vaultCheckValue(vaultDataKey, transferId)`; the target refuses a key that does not match it. */
  vaultCheck: vaultCheck.optional(),
  /**
   * The install vault's data key (POD-8454): it seals the installation's own secrets, which the
   * package's installation section carries. SECRET, as `vaultDataKey`.
   */
  installVaultDataKey: vaultDataKey.nullable().optional(),
  installVaultCheck: vaultCheck.optional(),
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
  /** Preflight: the free bytes a move would need; an idle answer carries its `space` for them. */
  requiredBytes: z.number().int().nonnegative().optional(),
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
  /**
   * A move to Podium Cloud: the moved workspace's slug. `publicUrl` stays the app's origin (a
   * desktop or phone takes nothing else); a browser opens its page under `/w/<slug>` there.
   */
  workspaceSlug: z.string().min(1).max(128).optional(),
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
  /** Validate: the package is being imported into the candidate database. */
  'importing',
  'validated',
  'promoting',
  'promoted',
  'aborted',
  'uncertain',
])
export type ServerTransferState = z.infer<typeof ServerTransferState>

/**
 * HOW THE NEW SERVER'S START GOES (POD-9224), as its own machine sees it, while it does not
 * serve yet. A start takes as long as the workspace needs, so nobody puts a time limit on it:
 * the source waits while this says `starting`, and stops when it says `failed`. Durations, not
 * times: the two machines' clocks may differ.
 */
export const ServerStartReport = z.object({
  /** `failed`: the server refused to start, or ended again and again before it served. */
  state: z.enum(['starting', 'failed']),
  /** How long the current server process has run. */
  runningMs: z.number().int().nonnegative(),
  /** The last boot step it finished, and how long ago it last reported one (or started). */
  step: z.string().min(1).max(200).optional(),
  quietMs: z.number().int().nonnegative(),
  /** How often it ended before it served, since this start was asked for. */
  failedStarts: z.number().int().nonnegative(),
  /** What it said when it last ended. */
  error: z.string().min(1).max(1_000).optional(),
})
export type ServerStartReport = z.infer<typeof ServerStartReport>

/**
 * What the paused server knows of the new one while the switch is open, as the move's operation
 * shows it (`details.newServer`, POD-9224). Durations: a browser's clock may differ too.
 */
export const NewServerView = z.object({
  /**
   * `starting`: its machine says it is on its way. `unreachable`: that machine gives no answer.
   * `failed`: it said the promotion stopped, with the reason. `unfinished`: the new server is not
   * the problem; the rest of the switch is, for example a machine that did not follow.
   */
  state: z.enum(['starting', 'unreachable', 'failed', 'unfinished']),
  /** How long ago it was learned; for `unreachable`, how long there was no answer. */
  ageMs: z.number(),
  runningMs: z.number().optional(),
  quietMs: z.number().optional(),
  step: z.string().optional(),
  failedStarts: z.number().optional(),
  error: z.string().optional(),
})
export type NewServerView = z.infer<typeof NewServerView>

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
  part: ServerTransferPart.optional(),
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
  /** Validate: the target's check value for the data key the candidate database stores. */
  vaultCheck: vaultCheck.optional(),
  /** Promote, answered `promoting`: the new server is on its way; ask again. */
  serverStart: ServerStartReport.optional(),
  errorCode: ServerTransferErrorCode.optional(),
  error: z.string().max(2_000).optional(),
})
export type ServerTransferResultMessage = z.infer<typeof ServerTransferResultMessage>

/** Stable bytes used for manifest authentication and cross-runtime comparison. */
export function canonicalServerTransferManifest(manifest: ServerTransferManifest): string {
  const pkg = manifest.package
  return JSON.stringify({
    formatVersion: manifest.formatVersion,
    operationId: manifest.operationId,
    transferId: manifest.transferId,
    sourceInstanceId: manifest.sourceInstanceId,
    sourceMachineId: manifest.sourceMachineId,
    targetMachineId: manifest.targetMachineId,
    appVersion: manifest.appVersion,
    schemaLevel: manifest.schemaLevel,
    package:
      pkg === null
        ? null
        : {
            digest: pkg.digest,
            manifestBytes: pkg.manifestBytes,
            parts: pkg.parts,
            partBytes: pkg.partBytes,
            workspaceId: pkg.workspaceId,
          },
    requiredBytes: manifest.requiredBytes,
  })
}
