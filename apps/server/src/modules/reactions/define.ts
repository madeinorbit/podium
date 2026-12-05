/**
 * REACTIONS: SERVER CODE THAT RUNS BECAUSE A RECORD WAS SAVED (POD-7842; POD-7833 design D2).
 *
 * A feature declares a reaction once, at module load, in its own module, with
 * {@link defineReaction}: the record type it watches (a synced kind), optionally which of the
 * kind's source tables and operations, the job key that coalesces a burst, and its handler.
 * `server-reactions.ts` imports every module that declares one. The shared write path (the
 * Authority's commit) hands every appended row to the scheduler (`schedule.ts`), which saves a
 * job row per matching reaction in the commit's transaction. No caller names a reaction.
 *
 * A REACTION IS A JOB KIND, `reaction.<id>`: this calls `defineJobKind`, and the background
 * worker runs it like any job (its retry, its parking, its diagnostics). Its payload names the
 * change: `{ recordKind, recordId, seq, op, depth }`. One row per (workspace, reaction, key):
 * a burst of changes is one run that started after the last of them.
 *
 * THE HANDLER reads the rows as they are now; it gets no values and no "before". It is safe to
 * run twice, bounded (`maxItems`), and its last write and its finish are one transaction
 * (`ctx.commit`), as every job handler's.
 *
 * A COLUMN FILTER (POD-7844): a source filter may name columns; an update of the source then
 * counts only when one of them changed. The registry adds them to the capture's named columns
 * (`sync/capture-columns.ts`), so the capture writes which of them changed at no extra
 * statement. An insert or a delete counts as every column changed.
 *
 * Refused at definition: a duplicate id, a kind that is not a synced kind, a table that is not
 * one of the kind's sources, a column no source of that table on the kind reads (its change is
 * never captured), and a column filter on a source filter that does not take updates.
 */

import { MetadataEntityKind } from '@podium/protocol'
import type { CaptureDetailEntry } from '@podium/sync'
import { type Column, getTableColumns, getTableName, type Table } from 'drizzle-orm'
import { z } from 'zod'
import { CAPTURE_COLUMNS, type NamedCaptureColumns } from '../../sync/capture-columns'
import {
  RECORD_SOURCES,
  type RecordSource,
  type RecordSources,
  watchedColumns,
} from '../../sync/record-sources'
import {
  type JobKind,
  type JobKindDefinition,
  type JobKinds,
  type JobOutcome,
  type JobRunContext,
  jobKinds,
} from '../jobs/kinds'
import { REACTION_KIND_PREFIX } from './depth'

/** An operation on a source row: insert, update, delete. */
export type SourceOp = 'i' | 'u' | 'd'

/** One source table of the watched kind, and the operations on it that count. */
export interface ReactionSourceFilter {
  readonly table: Table
  /** Default: all three. */
  readonly ops?: readonly SourceOp[]
  /**
   * An update counts only when one of these columns changed (POD-7844); an insert or a delete
   * always counts. Each must be a column the kind reads of the table. Needs `ops` to take `u`.
   */
  readonly columns?: readonly Column[]
}

/**
 * What a reaction takes of one source of a kind: its operations, and for an update the named
 * columns one of which must have changed (absent: any update).
 */
export interface SourceMatch {
  readonly ops: ReadonlySet<SourceOp>
  readonly updateColumns?: ReadonlySet<string>
}

/** The record type a reaction watches, and optionally which of its sources. */
export interface ReactionTrigger {
  readonly kind: MetadataEntityKind
  /** Absent: every change of a record of the kind. */
  readonly sources?: readonly ReactionSourceFilter[]
}

/** What the filter and the key function are handed: one appended row of the change log. */
export interface ReactionChange {
  readonly recordKind: MetadataEntityKind
  readonly recordId: string
  readonly op: 'upsert' | 'remove'
  readonly seq: number
  /** The current record already built by the commit, never a separate lookup. */
  readonly value?: unknown
  /** Which sources changed, by which operation, when the kind asked for the capture detail. */
  readonly detail?: readonly CaptureDetailEntry[]
}

/**
 * The job key: `record` (one pending job per record: the record id, or `<kind>:<id>` for a
 * reaction on several kinds), `workspace` (one for the workspace), or a function of the change.
 */
export type ReactionKey = 'record' | 'workspace' | ((change: ReactionChange) => string)

/** A reaction job's payload: the newest change that scheduled it. */
export const ReactionPayload = z
  .object({
    recordKind: z.string(),
    recordId: z.string(),
    seq: z.number(),
    op: z.enum(['upsert', 'remove']),
    depth: z.number().int().min(0),
  })
  .strict()
export type ReactionPayload = z.infer<typeof ReactionPayload>

/** What a reaction's handler is given: the job context and the change that scheduled it. */
export interface ReactionRunContext extends JobRunContext<ReactionPayload> {
  readonly recordKind: MetadataEntityKind
  readonly recordId: string
  /** The newest log number that scheduled this run. */
  readonly seq: number
  readonly op: 'upsert' | 'remove'
}

export interface ReactionDefinition {
  /** `<feature>.<what>`, unique; the job kind is `reaction.<id>`. */
  readonly id: string
  /** One sentence: what it does for a user. */
  readonly description: string
  readonly on: ReactionTrigger | readonly ReactionTrigger[]
  /** Pure eligibility check over the record already built by the commit. No reads or effects. */
  readonly when?: (change: ReactionChange) => boolean
  /** Default `record`. */
  readonly key?: ReactionKey
  /** How much later than the change the job is due. Default 0. */
  readonly delayMs?: number
  /** Default 1. */
  readonly maxItems?: number
  readonly retry?: JobKindDefinition['retry']
  readonly atLimit?: JobKindDefinition['atLimit']
  readonly holdMs?: number
  /** As for any job kind: runs only where the machine links are; needs its allowlist line. */
  readonly needsMachineLink?: JobKindDefinition['needsMachineLink']
  run(ctx: ReactionRunContext): Promise<JobOutcome | undefined>
}

/** A reaction with its trigger resolved against the kinds' sources. */
export interface Reaction {
  readonly id: string
  /** Its job kind: `reaction.<id>`. */
  readonly jobKind: JobKind<ReactionPayload>
  readonly description: string
  readonly when?: (change: ReactionChange) => boolean
  /**
   * Per watched kind: `undefined` for every change, else the source indexes and what each
   * takes.
   */
  readonly triggers: ReadonlyMap<MetadataEntityKind, ReadonlyMap<number, SourceMatch> | undefined>
  readonly key: ReactionKey
  readonly delayMs: number
  /** The definition's trigger, as written (the ledger prints it). */
  readonly on: readonly ReactionTrigger[]
}

export interface ReactionRegistry {
  define(definition: ReactionDefinition): Reaction
  /** The reactions on `kind`; empty for most kinds. */
  forKind(kind: MetadataEntityKind): readonly Reaction[]
  /** The kinds a reaction filters by source: the drain answers their capture detail. */
  detailKinds(): ReadonlySet<MetadataEntityKind>
  all(): readonly Reaction[]
  readonly jobKinds: JobKinds
}

const OPS: readonly SourceOp[] = ['i', 'u', 'd']
const NO_REACTIONS: readonly Reaction[] = Object.freeze([])

/**
 * A registry over `jobKinds` (each reaction defines its job kind there) and the kinds' source
 * declarations. Tests pass their own; the server's is {@link reactions}.
 */
export function createReactionRegistry(
  options: {
    readonly jobKinds?: JobKinds
    readonly sources?: RecordSources
    /** Where the named columns go. Default: the server's, which the capture reads. */
    readonly captureColumns?: NamedCaptureColumns
  } = {},
): ReactionRegistry {
  const kinds = options.jobKinds ?? jobKinds
  const sources = options.sources ?? RECORD_SOURCES
  const captureColumns = options.captureColumns ?? CAPTURE_COLUMNS
  const byId = new Map<string, Reaction>()
  const byKind = new Map<MetadataEntityKind, Reaction[]>()
  const detail = new Set<MetadataEntityKind>()
  return {
    jobKinds: kinds,
    define(definition) {
      const { id } = definition
      if (byId.has(id)) throw new Error(`reaction '${id}' is defined twice`)
      const on: readonly ReactionTrigger[] = Array.isArray(definition.on)
        ? (definition.on as readonly ReactionTrigger[])
        : [definition.on as ReactionTrigger]
      if (on.length === 0) throw new Error(`reaction '${id}' watches no record type`)
      const triggers = new Map<MetadataEntityKind, ReadonlyMap<number, SourceMatch> | undefined>()
      for (const trigger of on) {
        if (!MetadataEntityKind.options.includes(trigger.kind)) {
          throw new Error(`reaction '${id}': '${trigger.kind}' is not a synced record type`)
        }
        if (triggers.has(trigger.kind)) {
          throw new Error(`reaction '${id}' names record type '${trigger.kind}' twice`)
        }
        triggers.set(trigger.kind, resolveSources(id, trigger, sources))
      }
      const delayMs = definition.delayMs ?? 0
      if (!(Number.isSafeInteger(delayMs) && delayMs >= 0)) {
        throw new Error(`reaction '${id}': delayMs must be a whole number of milliseconds`)
      }
      const multiKind = triggers.size > 1
      const jobKind = kinds.define<ReactionPayload>({
        kind: `${REACTION_KIND_PREFIX}${id}`,
        payload: ReactionPayload,
        maxItems: definition.maxItems ?? 1,
        ...(definition.retry === undefined ? {} : { retry: definition.retry }),
        ...(definition.atLimit === undefined ? {} : { atLimit: definition.atLimit }),
        ...(definition.holdMs === undefined ? {} : { holdMs: definition.holdMs }),
        ...(definition.needsMachineLink === undefined
          ? {}
          : { needsMachineLink: definition.needsMachineLink }),
        run: async (ctx) =>
          await definition.run({
            ...ctx,
            recordKind: ctx.payload.recordKind as MetadataEntityKind,
            recordId: ctx.payload.recordId,
            seq: ctx.payload.seq,
            op: ctx.payload.op,
          }),
      })
      const keyRule = definition.key ?? 'record'
      const key: ReactionKey =
        keyRule === 'record' && multiKind
          ? (change) => `${change.recordKind}:${change.recordId}`
          : keyRule
      const reaction: Reaction = {
        id,
        jobKind,
        description: definition.description,
        ...(definition.when === undefined ? {} : { when: definition.when }),
        triggers,
        key,
        delayMs,
        on,
      }
      byId.set(id, reaction)
      for (const [kind, filter] of triggers) {
        const list = byKind.get(kind)
        if (list === undefined) byKind.set(kind, [reaction])
        else list.push(reaction)
        if (filter === undefined) continue
        detail.add(kind)
        for (const [index, match] of filter) {
          if (match.updateColumns !== undefined) {
            captureColumns.add(kind, index, match.updateColumns)
          }
        }
      }
      return reaction
    },
    forKind: (kind) => byKind.get(kind) ?? NO_REACTIONS,
    detailKinds: () => detail,
    all: () => [...byId.values()],
  }
}

/** A trigger's source filters as source indexes of its kind, each with what it takes. */
function resolveSources(
  id: string,
  trigger: ReactionTrigger,
  sources: RecordSources,
): ReadonlyMap<number, SourceMatch> | undefined {
  if (trigger.sources === undefined) return undefined
  if (trigger.sources.length === 0) {
    throw new Error(`reaction '${id}': an empty source list on '${trigger.kind}' matches nothing`)
  }
  const declared = sources[trigger.kind] ?? []
  // Per source index: its operations, and the update columns (null: any update).
  const out = new Map<number, { ops: Set<SourceOp>; columns: Set<string> | null | undefined }>()
  for (const filter of trigger.sources) {
    const ops = filter.ops ?? OPS
    for (const op of ops) {
      if (!OPS.includes(op)) throw new Error(`reaction '${id}': '${op}' is not an operation`)
    }
    const table = getTableName(filter.table)
    // A table may be several sources of one kind (the row itself, and a deletion that reaches
    // the record another way): the filter covers every one of them.
    const indexes = declared.flatMap((source, index) =>
      source.table === filter.table ? [index] : [],
    )
    if (indexes.length === 0) {
      throw new Error(`reaction '${id}': table '${table}' is not a source of '${trigger.kind}'`)
    }
    const columns = filter.columns?.map((column) => column.name)
    if (columns !== undefined) {
      if (columns.length === 0) {
        throw new Error(`reaction '${id}': an empty column list on '${table}' matches no update`)
      }
      if (!ops.includes('u')) {
        throw new Error(
          `reaction '${id}': a column filter on '${table}' needs its ops to take updates ('u')`,
        )
      }
      for (const [i, column] of (filter.columns ?? []).entries()) {
        const name = columns[i] as string
        const read =
          Object.values(getTableColumns(filter.table)).includes(column) &&
          indexes.some((index) => watchedColumns(declared[index] as RecordSource).includes(name))
        if (!read) {
          throw new Error(
            `reaction '${id}': column '${name}' is not a column '${trigger.kind}' reads of ` +
              `'${table}', so a change of it is never captured`,
          )
        }
      }
    }
    for (const index of indexes) {
      const entry = out.get(index) ?? { ops: new Set<SourceOp>(), columns: undefined }
      for (const op of ops) entry.ops.add(op)
      if (ops.includes('u')) {
        // Any update wins over a column list; a column list adds to another.
        const own =
          columns === undefined
            ? null
            : columns.filter((name) =>
                watchedColumns(declared[index] as RecordSource).includes(name),
              )
        if (own === null || entry.columns === null) entry.columns = null
        else entry.columns = new Set([...(entry.columns ?? []), ...own])
      }
      out.set(index, entry)
    }
  }
  return new Map(
    [...out].map(([index, { ops, columns }]) => [
      index,
      columns === null || columns === undefined ? { ops } : { ops, updateColumns: columns },
    ]),
  )
}

/** The server's reactions. */
export const reactions: ReactionRegistry = createReactionRegistry()

/** Declare a reaction with the server. One call per reaction, at module load. */
export function defineReaction(definition: ReactionDefinition): Reaction {
  return reactions.define(definition)
}
