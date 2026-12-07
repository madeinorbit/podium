/** HTTP sync v1: UTF-8 NDJSON. See docs/spec/sync-http-stream.md. */
import { z } from 'zod'
import { CLIENT_WIRE_VERSION, MIN_CLIENT_WIRE_VERSION } from '../version'
import { CollectionComplete, FeedStubsMessage, SyncPolicy } from './collections'
import {
  CertifiedRangeFields,
  FeedBootstrapMessage,
  FeedBootstrapMessageLenient,
  FeedDeltaMessage,
  FeedDeltaMessageLenient,
  type FeedFrameViolation,
  SyncKindTokens,
  validateFeedFrame,
} from './feed'

// Structural WHATWG contracts keep this package's ES-only typecheck DOM-free.
const utf8 = globalThis as unknown as {
  TextEncoder: new () => { encode(input: string): Uint8Array }
}
const encoder = new utf8.TextEncoder()
export interface SyncQueryParams {
  getAll(name: string): string[]
}

export const SYNC_CONTENT_TYPE = 'application/x-ndjson'
export const SYNC_LINE_MAX_BYTES = 16 * 1024 * 1024
export const SYNC_BATCH_TARGET_BYTES = 1024 * 1024
export const SYNC_BATCH_MAX_ROWS = 500
export const SYNC_REFUSAL_STATUS = {
  unauthenticated: 401,
  noFeedPrincipal: 403,
  bootstrapRequired: 409,
  unsupportedWireVersion: 426,
  admissionFull: 503,
} as const
export const SYNC_RETRY_AFTER_HEADER = 'Retry-After'

/** Diagnostic context only: never used for authentication or sync admission. */
export const SYNC_RECOVERY_ID_HEADER = 'Podium-Recovery-Id'
export const SYNC_RECOVERY_REASON_HEADER = 'Podium-Recovery-Reason'
export const SyncRecoveryReason = z.enum([
  'cold-start',
  'resume',
  'gap',
  'retention',
  'feed-identity',
  'cursor-ahead',
  'backlog-bound',
  'resync-required',
  'rescope',
  'malformed',
  'local-corruption',
  'schema-version',
  'kind-shape',
  'markers',
  'interrupted-bootstrap',
  'collection-demand',
  /** POD-7979: the server refused a delta longer than its gap cutoff. */
  'gap-cutoff',
  'unknown',
])
export type SyncRecoveryReason = z.infer<typeof SyncRecoveryReason>

/** Collapse transport/kernel spellings without forwarding arbitrary server text. */
export function syncRecoveryReason(reason: string | undefined): SyncRecoveryReason {
  switch (reason) {
    case 'compacted':
    case 'compacted-or-unknown':
      return 'retention'
    case 'epoch-mismatch':
    case 'feed-identity-mismatch':
      return 'feed-identity'
    case 'future-cursor':
      return 'cursor-ahead'
    case 'corrupt-payload':
      return 'malformed'
    case 'gap-too-large':
      return 'gap-cutoff'
  }
  const parsed = SyncRecoveryReason.safeParse(reason)
  return parsed.success ? parsed.data : 'unknown'
}

// The recovery protocol permits any reason string; keep its existing
// spellings here while closing the vocabulary for the HTTP endpoint.
export const SyncBootstrapRequiredReason = z.enum([
  'feed-identity-mismatch',
  'compacted-or-unknown',
  'corrupt-payload',
  'rescope',
  'future-cursor',
  'invalid-target',
  /**
   * POD-7979: the range is longer than the server's gap cutoff, so a reload costs less than
   * the replay. Sent only to a client of {@link SYNC_GAP_TOO_LARGE_WIRE_VERSION} or later
   * ({@link syncRefusalReasonFor}); an older one, whose parser refuses an unknown reason,
   * is told `compacted-or-unknown`, which it already answers by reloading.
   */
  'gap-too-large',
])
export type SyncBootstrapRequiredReason = z.infer<typeof SyncBootstrapRequiredReason>
export const SyncBootstrapRequired = z.object({
  kind: z.literal('bootstrap-required'),
  reason: SyncBootstrapRequiredReason,
})
export type SyncBootstrapRequired = z.infer<typeof SyncBootstrapRequired>

/**
 * POD-7979 — the client wire version an HTTP sync request states. The window is
 * `[MIN_CLIENT_WIRE_VERSION, CLIENT_WIRE_VERSION]`; an answer is written in the version the
 * request states (its `syncMeta.wireVersion` and its refusal reasons), because a client
 * checks `wireVersion` against its own and parses refusal reasons strictly.
 */
export const SYNC_WIRE_VERSION_HEADER = 'Podium-Wire-Version'
/**
 * The version of a request that states none: every client before version 7 sent no
 * {@link SYNC_WIRE_VERSION_HEADER}. Fixed at 6, not the floor: once the floor passes 6 a
 * request without the header comes from a client outside the window.
 */
export const SYNC_UNSTATED_WIRE_VERSION = 6
/** The first client wire version that knows the `gap-too-large` refusal (POD-7979). */
export const SYNC_GAP_TOO_LARGE_WIRE_VERSION = 7

/**
 * The client wire version a sync request states: {@link SYNC_UNSTATED_WIRE_VERSION} when it
 * states none, `undefined` when what it states is not a version this server serves (the
 * route answers 426).
 */
export function syncRequestWireVersion(stated: string | null): number | undefined {
  if (stated === null) return inWindow(SYNC_UNSTATED_WIRE_VERSION)
  if (!/^[1-9][0-9]{0,3}$/.test(stated)) return undefined
  return inWindow(Number(stated))
}
function inWindow(version: number): number | undefined {
  return version >= MIN_CLIENT_WIRE_VERSION && version <= CLIENT_WIRE_VERSION ? version : undefined
}

/** A refusal reason in the vocabulary of the client wire version that receives it. */
export function syncRefusalReasonFor(
  reason: SyncBootstrapRequiredReason,
  wireVersion: number,
): SyncBootstrapRequiredReason {
  return reason === 'gap-too-large' && wireVersion < SYNC_GAP_TOO_LARGE_WIRE_VERSION
    ? 'compacted-or-unknown'
    : reason
}

export const SyncErrorReason = z.enum([
  'compressor-failed',
  'read-failed',
  'deadline',
  'cancelled',
  'row-too-large',
  'server-shutdown',
  'authorization-changed',
])
export type SyncErrorReason = z.infer<typeof SyncErrorReason>

const Count = z.number().int().nonnegative().safe()
const TransferId = z.string().min(1)
const SyncMetaShape = z.object({
  type: z.literal('syncMeta'),
  formatVersion: z.literal(1),
  mode: z.enum(['snapshot', 'delta']),
  transferId: TransferId,
  feedId: CertifiedRangeFields.feedId,
  epoch: CertifiedRangeFields.epoch,
  seq: CertifiedRangeFields.seq,
  fromSeq: CertifiedRangeFields.fromSeq.optional(),
  minAvailableSeq: CertifiedRangeFields.minAvailableSeq,
  wireVersion: z.literal(CLIENT_WIRE_VERSION),
  wireSchemaDigest: z.string().regex(/^[0-9a-f]{16}$/),
  totalRows: Count.optional(),
  kindTokens: SyncKindTokens,
  /** The first download (POD-7085): the client type's policy, which orders what follows. */
  policy: SyncPolicy.optional(),
})
export type SyncMeta = z.infer<typeof SyncMetaShape>
export const SyncMeta = SyncMetaShape.refine(validMeta, { message: 'invalid meta range or mode' })
export const SyncComplete = z.object({
  type: z.literal('syncComplete'),
  transferId: TransferId,
  seq: CertifiedRangeFields.seq,
  records: Count,
  rows: Count,
})
export type SyncComplete = z.infer<typeof SyncComplete>
export const SyncError = z.object({
  type: z.literal('syncError'),
  transferId: TransferId,
  reason: SyncErrorReason,
})
export type SyncError = z.infer<typeof SyncError>

function validMeta(meta: SyncMeta): boolean {
  return meta.mode === 'snapshot'
    ? meta.fromSeq === undefined
    : meta.fromSeq !== undefined && meta.fromSeq <= meta.seq
}

/** Producer vocabulary reuses the existing strict entity schemas unchanged. */
export const SyncRecord = z
  .discriminatedUnion('type', [
    SyncMetaShape,
    FeedBootstrapMessage,
    FeedDeltaMessage,
    FeedStubsMessage,
    CollectionComplete,
    SyncComplete,
    SyncError,
  ])
  .refine((record) => record.type !== 'syncMeta' || validMeta(record), {
    message: 'fromSeq is required in delta mode, absent in snapshot mode, and cannot exceed seq',
  })
export type SyncRecord = z.infer<typeof SyncRecord>
export const SyncRecordLenient = z
  .discriminatedUnion('type', [
    SyncMetaShape,
    FeedBootstrapMessageLenient,
    FeedDeltaMessageLenient,
    FeedStubsMessage,
    CollectionComplete,
    SyncComplete,
    SyncError,
  ])
  .refine((record) => record.type !== 'syncMeta' || validMeta(record), {
    message: 'invalid meta range or mode',
  })
export type SyncRecordLenient = z.infer<typeof SyncRecordLenient>

export type SyncRecordParseResult =
  | { kind: 'record'; record: SyncRecordLenient }
  | { kind: 'ignored'; type: string }
  | { kind: 'refused'; reason: 'line-too-large' | 'invalid-json' | 'invalid-record' }

/** Input excludes the terminating LF. Unknown types are ignored, not certified. */
export function parseSyncRecord(line: string): SyncRecordParseResult {
  if (encoder.encode(line).byteLength > SYNC_LINE_MAX_BYTES) {
    return { kind: 'refused', reason: 'line-too-large' }
  }
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return { kind: 'refused', reason: 'invalid-json' }
  }
  if (!raw || typeof raw !== 'object' || !('type' in raw) || typeof raw.type !== 'string') {
    return { kind: 'refused', reason: 'invalid-record' }
  }
  if (
    ![
      'syncMeta',
      'feedBootstrap',
      'feedDelta',
      'feedStubs',
      'collectionComplete',
      'syncComplete',
      'syncError',
    ].includes(raw.type)
  ) {
    return { kind: 'ignored', type: raw.type }
  }
  const parsed = SyncRecordLenient.safeParse(raw)
  return parsed.success
    ? { kind: 'record', record: parsed.data }
    : { kind: 'refused', reason: 'invalid-record' }
}

const QuerySeq = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/)
  .transform(Number)
  .pipe(Count)

function singleQueryValue(query: SyncQueryParams, key: string): string | string[] | undefined {
  const values = query.getAll(key)
  return values.length > 1 ? values : values[0]
}

/** One shared feedId/epoch identifies both cursors. Duplicate parameters fail. */
export const SyncDeltaQuery = z
  .object({
    feedId: CertifiedRangeFields.feedId,
    epoch: CertifiedRangeFields.epoch,
    from: QuerySeq,
    to: QuerySeq.optional(),
  })
  .refine((query) => query.to === undefined || query.to >= query.from, {
    message: 'to must be greater than or equal to from',
    path: ['to'],
  })
export type SyncDeltaQuery = z.infer<typeof SyncDeltaQuery>
export function parseSyncDeltaQuery(
  query: SyncQueryParams,
): ReturnType<typeof SyncDeltaQuery.safeParse> {
  const fields: Record<string, unknown> = {}
  for (const key of ['feedId', 'epoch', 'from', 'to']) {
    const value = singleQueryValue(query, key)
    if (value !== undefined) fields[key] = value
  }
  return SyncDeltaQuery.safeParse(fields)
}

/**
 * POD-7552 — the cursor a device held before a full reload, on `GET /sync/bootstrap`:
 * `sinceFeedId`, `sinceEpoch` and `since`. The server answers whether the viewer's access
 * moved after it in {@link SYNC_ACCESS_MOVED_HEADER}, so the device drops what it showed at
 * once instead of keeping it on screen through the load.
 */
export const SYNC_BOOTSTRAP_SINCE_PARAMS = {
  feedId: 'sinceFeedId',
  epoch: 'sinceEpoch',
  seq: 'since',
} as const
/** POD-7552 — `1` on a bootstrap answer when the viewer's access moved after `since`. */
export const SYNC_ACCESS_MOVED_HEADER = 'Podium-Sync-Access-Moved'

const SyncBootstrapSince = z.object({
  feedId: CertifiedRangeFields.feedId,
  epoch: CertifiedRangeFields.epoch,
  seq: QuerySeq,
})
export type SyncBootstrapSince = z.infer<typeof SyncBootstrapSince>

/** The bootstrap's `since` cursor; undefined when absent or malformed (it only adds a check). */
export function parseSyncBootstrapSince(query: SyncQueryParams): SyncBootstrapSince | undefined {
  const fields: Record<string, unknown> = {}
  for (const [field, key] of Object.entries(SYNC_BOOTSTRAP_SINCE_PARAMS)) {
    const value = singleQueryValue(query, key)
    if (value === undefined) return undefined
    fields[field] = value
  }
  const parsed = SyncBootstrapSince.safeParse(fields)
  return parsed.success ? parsed.data : undefined
}

export type SyncDeltaChainViolation =
  | FeedFrameViolation
  | 'meta-required'
  | 'delta-required'
  | 'identity-mismatch'
  | 'non-chaining'
  | 'target-exceeded'
  | 'incomplete-range'
  | 'complete-required'
  | 'transfer-mismatch'
  | 'complete-seq-mismatch'
  | 'count-mismatch'

/** Validate a complete, parsed delta transfer; [] means success. Unknown record
 * types must be filtered with parseSyncRecord before calling this helper. */
export function validateSyncDeltaChain(
  lines: readonly SyncRecordLenient[],
): SyncDeltaChainViolation[] {
  const meta = lines[0]
  if (meta?.type !== 'syncMeta' || meta.mode !== 'delta' || !validMeta(meta))
    return ['meta-required']
  const violations: SyncDeltaChainViolation[] = []
  let cursor = meta.fromSeq!
  let records = 0
  let rows = 0
  for (const line of lines.slice(1, -1)) {
    if (line.type !== 'feedDelta') {
      violations.push('delta-required')
      continue
    }
    if (line.feedId !== meta.feedId || line.epoch !== meta.epoch)
      violations.push('identity-mismatch')
    if (line.fromSeq !== cursor) violations.push('non-chaining')
    if (line.seq > meta.seq) violations.push('target-exceeded')
    violations.push(...validateFeedFrame(line))
    cursor = line.seq
    records++
    rows += line.changes.length
  }
  if (cursor !== meta.seq) violations.push('incomplete-range')
  const complete = lines[lines.length - 1]
  if (complete?.type !== 'syncComplete') violations.push('complete-required')
  else {
    if (complete.transferId !== meta.transferId) violations.push('transfer-mismatch')
    if (complete.seq !== meta.seq) violations.push('complete-seq-mismatch')
    if (complete.records !== records || complete.rows !== rows) violations.push('count-mismatch')
  }
  return [...new Set(violations)]
}
