import {
  type BlobKey,
  type BlobListEntry,
  type BlobStorage,
  type BlobStore,
  blobKey,
  decodeKeySegment,
  keySegment,
  parsePadded,
} from '@podium/blob-store'
import { createLogger } from '@podium/logger'
import type { MachineId, WorkspaceId } from '@podium/model'
import { LAKE_PART_BYTES } from '@podium/sync'
import { z } from 'zod'
import type { FileAuditReference, FileAuditRepository } from '../../store/file-audit'
import { isPendingUploadId } from '../issues/pending-uploads'

/**
 * One workspace's daily stored-file audit. Each run lists at most 100 keys and
 * makes one direct indexed reference read. The count pass visits a WHOLE root
 * before its deletion ceiling is decided. The second pass re-lists that root,
 * rechecks references and age, and deletes at most the approved orphan count.
 * Only cursors, counters and five sample keys survive a run; no root or table
 * is held in memory. Young keys and foreign transcript files are always kept.
 *
 * A delete batch reserves its allowance durably BEFORE touching storage. If a
 * process dies, its reservation stays spent, even if some deletes never ran:
 * retries cannot spend the whole-root ceiling again. Missed deletes are found
 * by the next daily audit. Storage I/O never runs in a database transaction.
 */
const log = createLogger('server:orphan-audit')
export const ORPHAN_MIN_AGE_MS = 24 * 60 * 60 * 1000
export const ORPHAN_AUDIT_EVERY_MS = ORPHAN_MIN_AGE_MS
export const ORPHAN_DELETE_CEILING_SHARE = 0.2
export const ORPHAN_DELETE_FLOOR = 10
export const ORPHAN_AUDIT_BATCH = 100
const REFUSAL_SAMPLES = 5
export const AUDITED_ROOTS = ['artifacts', 'pending-uploads', 'transcripts'] as const
export type AuditedRoot = (typeof AUDITED_ROOTS)[number]
const ID_RE = /^(?!\.)[A-Za-z0-9._-]+$/
const LAKE_DIGITS = 8

export interface OrphanAuditRecords {
  references: Pick<FileAuditRepository, 'referenced'>
  /** Absent or false when transcript mirroring is off. */
  lake?: boolean
}
export interface OrphanAuditOptions {
  now?: () => number
  minAgeMs?: number
  partBytes?: number
  dryRun?: boolean
  overrideCeiling?: readonly AuditedRoot[]
}

const counter = z.number().int().nonnegative()
const key = z.string().max(1024)
const rootReport = z.object({
  listed: counter,
  young: counter,
  referenced: counter,
  foreign: counter,
  orphans: counter,
  deleted: counter,
  refused: z.boolean(),
  samples: z.array(z.string().max(160)).max(REFUSAL_SAMPLES),
})
export type OrphanAuditRootReport = z.infer<typeof rootReport>
const stateSchema = z.object({
  version: z.literal(1),
  root: z.number().int().min(0).max(2),
  phase: z.enum(['count', 'delete']),
  cutoff: z.number().finite(),
  after: key.optional(),
  through: key.optional(),
  /** Allowance already reserved, including an interrupted delete batch. */
  spent: counter,
  lake: z.boolean(),
  /** A storage write behind an earlier page still owes a fresh daily pass. */
  written: z.boolean().optional(),
  roots: z.object({
    artifacts: rootReport,
    'pending-uploads': rootReport,
    transcripts: rootReport,
  }),
})
export const ORPHAN_AUDIT_PAYLOAD = stateSchema.optional()
export type OrphanAuditState = z.infer<typeof stateSchema>
export interface OrphanAuditReport {
  workspaceId: WorkspaceId
  dryRun: boolean
  roots: OrphanAuditState['roots']
}
export interface OrphanAuditBatch {
  state?: OrphanAuditState
  report: OrphanAuditReport
}
function emptyRoot(): OrphanAuditRootReport {
  return {
    listed: 0,
    young: 0,
    referenced: 0,
    foreign: 0,
    orphans: 0,
    deleted: 0,
    refused: false,
    samples: [],
  }
}
export function ceilingRefuses(orphans: number, listed: number): boolean {
  return orphans > ORPHAN_DELETE_FLOOR && orphans > ORPHAN_DELETE_CEILING_SHARE * listed
}

/** Operator/test helper; workers run exactly ONE batch via runBatch instead. */
export async function auditWorkspaceFiles(
  storage: BlobStorage,
  workspaceId: WorkspaceId,
  records: OrphanAuditRecords,
  options: OrphanAuditOptions = {},
): Promise<OrphanAuditReport> {
  return await new OrphanAudit(
    storage.forWorkspace(workspaceId),
    workspaceId,
    records,
    options,
  ).run()
}

export class OrphanAudit {
  constructor(
    private readonly files: BlobStore,
    private readonly workspaceId: WorkspaceId,
    private readonly records: OrphanAuditRecords,
    private readonly options: OrphanAuditOptions = {},
  ) {}

  async run(): Promise<OrphanAuditReport> {
    let state: OrphanAuditState | undefined
    for (;;) {
      const batch = await this.runBatch(state, ORPHAN_AUDIT_BATCH)
      if (!batch.state) return batch.report
      state = batch.state
    }
  }

  async runBatch(
    payload: OrphanAuditState | undefined,
    maxItems: number,
    signal?: AbortSignal,
    /** Save the spent allowance without advancing the storage cursor. */
    reserve: (state: OrphanAuditState) => Promise<void> = async () => {},
  ): Promise<OrphanAuditBatch> {
    if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > ORPHAN_AUDIT_BATCH)
      throw new RangeError('a file audit batch is between 1 and 100 keys')
    const state: OrphanAuditState = payload
      ? structuredClone(payload)
      : {
          version: 1,
          root: 0,
          phase: 'count',
          spent: 0,
          cutoff: (this.options.now ?? Date.now)() - (this.options.minAgeMs ?? ORPHAN_MIN_AGE_MS),
          lake: this.records.lake === true,
          roots: {
            artifacts: emptyRoot(),
            'pending-uploads': emptyRoot(),
            transcripts: emptyRoot(),
          },
        }
    const root = AUDITED_ROOTS[state.root]!
    const report: OrphanAuditReport = {
      workspaceId: this.workspaceId,
      dryRun: this.options.dryRun ?? false,
      roots: state.roots,
    }
    const counts = state.roots[root]
    const entries: BlobListEntry[] = []
    signal?.throwIfAborted()
    for await (const entry of this.files.list(blobKey(root), {
      ...(state.after === undefined ? {} : { after: blobKey(state.after) }),
      limit: maxItems,
    })) {
      signal?.throwIfAborted()
      entries.push(entry)
      if (entries.length === maxItems) break
    }
    const candidates: Array<{ key: BlobKey; ref: FileAuditReference }> = []
    const orphans: BlobKey[] = []
    for (const entry of entries) {
      if (state.phase === 'delete' && (state.through === undefined || entry.key > state.through))
        continue
      if (state.phase === 'count') counts.listed++
      const ref = reference(root, entry.key, this.options.partBytes ?? LAKE_PART_BYTES)
      if (ref === 'foreign') {
        if (state.phase === 'count') counts.foreign++
      } else if (entry.modifiedAt >= state.cutoff) {
        if (state.phase === 'count') counts.young++
      } else if (ref === undefined) {
        orphans.push(entry.key)
      } else candidates.push({ key: entry.key, ref })
    }
    // Even an empty/young page has the same single, bounded statement.
    const named = await this.records.references.referenced(
      root,
      candidates.map((c) => c.ref),
    )
    for (const [index, candidate] of candidates.entries()) {
      if (named.has(index)) {
        if (state.phase === 'count') counts.referenced++
      } else orphans.push(candidate.key)
    }
    orphans.sort()
    const last = entries.at(-1)?.key
    const end =
      entries.length < maxItems ||
      (state.phase === 'delete' && last !== undefined && last >= (state.through ?? ''))
    if (state.phase === 'count') {
      counts.orphans += orphans.length
      counts.samples = [...counts.samples, ...orphans.map((k) => k.slice(0, 160))].slice(
        0,
        REFUSAL_SAMPLES,
      )
      if (last !== undefined) state.through = last
      if (end) {
        counts.refused =
          ceilingRefuses(counts.orphans, counts.listed) &&
          !this.options.overrideCeiling?.includes(root)
        if (counts.refused)
          log.warn('orphan audit refused a root: its plan deletes too much of what it listed', {
            workspaceId: this.workspaceId,
            root,
            ...counts,
          })
        else counts.samples = []
        if (counts.refused || report.dryRun || counts.orphans === 0) return this.next(state, report)
        state.phase = 'delete'
        delete state.after
      } else state.after = last
    } else {
      // Reclassification may find MORE orphans after concurrent reference removals.
      // Reserve no more than the count pass approved, even across process deaths.
      const deletions = orphans.slice(0, Math.max(0, counts.orphans - state.spent))
      state.spent += deletions.length
      await reserve(structuredClone(state))
      for (const key of deletions) {
        signal?.throwIfAborted()
        await this.files.delete(key)
        counts.deleted++
      }
      if (end || state.spent >= counts.orphans) return this.next(state, report)
      state.after = last
    }
    return { state, report }
  }

  private next(state: OrphanAuditState, report: OrphanAuditReport): OrphanAuditBatch {
    if (state.root === (state.lake ? 2 : 1)) return { report }
    state.root++
    state.phase = 'count'
    state.spent = 0
    delete state.after
    delete state.through
    return { state, report }
  }
}

function reference(
  root: AuditedRoot,
  key: BlobKey,
  partBytes: number,
): FileAuditReference | 'foreign' | undefined {
  const parts = key.split('/')
  if (root === 'transcripts') {
    const part = lakePart(key)
    return part === undefined
      ? 'foreign'
      : {
          machine: part.machineId,
          native: part.nativeId,
          sequence: part.incarnation,
          offset: part.part * partBytes,
        }
  }
  if (root === 'pending-uploads') {
    const [, id, dir, entry] = parts
    if (
      parts.length !== 4 ||
      id === undefined ||
      !isPendingUploadId(id) ||
      dir !== 'file' ||
      entry === undefined
    )
      return undefined
    try {
      const decoded = decodeKeySegment(entry)
      return keySegment(decoded) === entry ? { id, entry: decoded } : undefined
    } catch {
      return undefined
    }
  }
  if (parts[1] === '.uploads') {
    const [, , issue, upload] = parts
    return parts.length === 6 &&
      issue !== undefined &&
      upload !== undefined &&
      ID_RE.test(issue) &&
      ID_RE.test(upload)
      ? { issue, upload }
      : undefined
  }
  const [, issue, artifact] = parts
  return parts.length >= 4 &&
    issue !== undefined &&
    artifact !== undefined &&
    ID_RE.test(issue) &&
    ID_RE.test(artifact)
    ? { issue, artifact }
    : undefined
}

export function lakePart(
  key: BlobKey,
): { machineId: MachineId; nativeId: string; incarnation: number; part: number } | undefined {
  const parts = key.split('/')
  if (parts.length !== 5 || parts[0] !== 'transcripts') return undefined
  const [, machine, native, incarnation, part] = parts as [string, string, string, string, string]
  try {
    return {
      machineId: decodeKeySegment(machine) as MachineId,
      nativeId: decodeKeySegment(native),
      incarnation: parsePadded(incarnation, LAKE_DIGITS),
      part: parsePadded(part, LAKE_DIGITS),
    }
  } catch {
    return undefined
  }
}
