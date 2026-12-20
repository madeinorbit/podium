/**
 * THE HOSTED WORKSPACE IMPORT ROUTES, AS THE MOVING SERVER READS THEM (POD-9040, POD-9041).
 *
 * The hosted side (apps/server/src/modules/workspace-import, POD-9040) owns the contract; this
 * file is the source server's reading of it, so its client parses every answer with a schema:
 *
 *   POST /import/v1/transcript-inventory   the ordered transcript inventory, while the grant waits
 *   GET/PUT /import/v1/transcripts/:offset   check or send one lake object
 *   POST /import/v1/transcripts/verify   verify the complete inventory before freezing
 *   POST /import/v1/begin         { manifest, figures: { members, machines } }
 *   PUT  /import/v1/parts/:index  the part's bytes
 *   GET  /import/v1/status
 *   POST /import/v1/vault-key     { ephemeralPublicKey, nonce, ciphertext }
 *   POST /import/v1/finish        { moverMemberId }        → 202 { state: 'importing' }
 *   POST /import/v1/abort                                  → 202 { state: 'aborting' }
 *
 * Every route takes the one-time import grant as its bearer token. A refusal is
 * `{ error, message, ... }`. Once the import finished every route answers `409 grant-used` with
 * `state: 'finished'`; after an abort the grant is unknown (`401 grant-invalid`).
 */

import { z } from 'zod'

export const WORKSPACE_IMPORT_PATH = '/import/v1'

/** The states of an import's grant. */
export const WorkspaceImportState = z.enum([
  'waiting',
  'receiving',
  'importing',
  'finished',
  'failed',
  'aborting',
  'aborted',
])
export type WorkspaceImportState = z.infer<typeof WorkspaceImportState>

/** Inclusive ranges of part indexes, `[[from, to], …]`. */
export const WorkspaceImportRanges = z.array(z.tuple([z.number().int(), z.number().int()]))

/** A refused step: a stable code and a plain sentence; never a secret. */
export const WorkspaceImportRefusal = z
  .object({
    error: z.string().min(1),
    message: z.string(),
    state: z.string().optional(),
    retryAfterSeconds: z.number().optional(),
  })
  .passthrough()
export type WorkspaceImportRefusal = z.infer<typeof WorkspaceImportRefusal>

export const WorkspaceImportBeginAnswer = z
  .object({
    workspaceId: z.string().min(1),
    slug: z.string(),
    packageDigest: z.string().regex(/^[a-f0-9]{64}$/),
    parts: z.object({ count: z.number().int().min(0), maxBytes: z.number().int().positive() }),
    held: WorkspaceImportRanges,
    vaultKeyHeld: z.boolean(),
    handoverKey: z.object({ algorithm: z.string(), publicKey: z.string().min(1) }),
    rate: z.object({ partsPerMinute: z.number().positive() }).optional(),
  })
  .passthrough()
export type WorkspaceImportBeginAnswer = z.infer<typeof WorkspaceImportBeginAnswer>

export const WorkspaceImportStatusAnswer = z
  .object({
    state: WorkspaceImportState,
    held: WorkspaceImportRanges,
    missing: z.number().int().min(0),
    vaultKeyHeld: z.boolean(),
    progress: z
      .object({ part: z.number(), parts: z.number(), rows: z.number() })
      .partial()
      .optional(),
    failure: z.object({ code: z.string(), message: z.string() }).optional(),
    /**
     * Asked of POD-9040 for the moving server's preflight (any state, spends nothing): the
     * hosted build's package schema level, the largest package it takes and the oldest daemon
     * wire version it admits. Absent: the preflight cannot check them before the fence.
     */
    schemaLevel: z.string().optional(),
    maxPackageBytes: z.number().int().positive().optional(),
    minDaemonWireVersion: z.number().int().positive().optional(),
    /**
     * The public key this deployment's machines pin for daemon updates (POD-9045). A source
     * with its own update key signs a rotation to it into the package, so its machines take
     * the hosted key with no hand step. Absent: the deployment publishes no update key.
     */
    updatePubkey: z.string().min(1).optional(),
  })
  .passthrough()
export type WorkspaceImportStatusAnswer = z.infer<typeof WorkspaceImportStatusAnswer>

export const WorkspaceImportStepAnswer = z.object({ state: WorkspaceImportState }).passthrough()

/** The algorithm of the handover key `begin` publishes (`@podium/runtime/vault-key-handover`). */
export const WORKSPACE_IMPORT_HANDOVER_ALGORITHM = 'X25519-HKDF-SHA256-A256GCM'

/** The transcript inventory is sorted by key. Each tuple names one whole lake object. */
export type TranscriptEntry = [key: string, bytes: number, sha256: string]

export const TranscriptProof = z
  .object({
    files: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()
export type TranscriptProof = z.infer<typeof TranscriptProof>

export const TranscriptPlanAnswer = z.object({
  version: TranscriptProof.shape.sha256,
  sha256: TranscriptProof.shape.sha256,
  held: WorkspaceImportRanges,
})
export const TranscriptFileAnswer = z
  .object({
    /** The whole object's SHA-256 and receipt once it is assembled and verified; null while partial. */
    sha256: TranscriptProof.shape.sha256.nullable(),
    receipt: TranscriptProof.shape.sha256.nullable(),
    /** Bytes staged from offset 0 for a large object sent in ranges (POD-9179). */
    staged: z.number().int().min(0).optional(),
  })
  .nullable()
export type TranscriptFileAnswer = z.infer<typeof TranscriptFileAnswer>
