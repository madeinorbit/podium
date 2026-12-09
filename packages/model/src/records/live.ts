/** Record-owned live parts, generated from the shared declarations (POD-7090). */
import type { z } from 'zod'
import { RECORDS } from './declarations'
import {
  isSavedLiveReading,
  type LiveReading,
  liveReadingSchema,
  type RecordDeclaration,
  type SavedLiveReading,
} from './define-record'

/** The payload schema a declared live part sends: the bare schema, or a saved reading's. */
type SchemaOf<E> = E extends SavedLiveReading<infer S> ? S : E

/** What a part says about saving: the saved reading's, or nothing for a memory-only part. */
type SavedOf<E> = E extends SavedLiveReading
  ? { readonly saved: E['saved']; readonly source: E['source'] }
  : { readonly saved?: undefined; readonly source?: undefined }

type PartsOf<D extends RecordDeclaration> = D extends RecordDeclaration
  ? {
      [K in Extract<keyof D['liveReadings'], string>]: {
        readonly of: D['kind']
        readonly topic: K
        readonly schema: SchemaOf<D['liveReadings'][K]>
      } & SavedOf<D['liveReadings'][K]>
    }[Extract<keyof D['liveReadings'], string>]
  : never

export type LivePartOf<R extends readonly RecordDeclaration[]> = PartsOf<R[number]>
export type LiveTopicOf<R extends readonly RecordDeclaration[]> = LivePartOf<R>['topic']
export type LiveValueOf<R extends readonly RecordDeclaration[], K extends LiveTopicOf<R>> = z.infer<
  Extract<LivePartOf<R>, { topic: K }>['schema']
>

/**
 * Each topic belongs to one record and has one payload schema. A saved reading's part also
 * carries `saved` (its table and saved schema) and `source` (its report kind), POD-8050.
 */
export function livePartsOf<const R extends readonly RecordDeclaration[]>(
  records: R,
): LivePartOf<R>[] {
  const parts = records.flatMap((record) =>
    Object.entries(record.liveReadings).map(([topic, reading]: [string, LiveReading]) => ({
      of: record.kind,
      topic,
      schema: liveReadingSchema(reading),
      ...(isSavedLiveReading(reading) ? { saved: reading.saved, source: reading.source } : {}),
    })),
  )
  const topics = new Set<string>()
  const tables = new Set<string>()
  const reports = new Set<string>()
  for (const part of parts) {
    if (topics.has(part.topic)) throw new Error(`live topic ${part.topic} is declared twice`)
    topics.add(part.topic)
    const { saved, source } = part as { saved?: { table: string }; source?: { report: string } }
    if (saved && source) {
      if (tables.has(saved.table)) throw new Error(`saved table ${saved.table} is declared twice`)
      tables.add(saved.table)
      if (reports.has(source.report))
        throw new Error(`report kind ${source.report} is the source of two saved readings`)
      reports.add(source.report)
    }
  }
  return parts as LivePartOf<R>[]
}

export const RECORD_LIVE_PARTS = livePartsOf(RECORDS)
export type RecordLiveTopicKind = LiveTopicOf<typeof RECORDS>
export type RecordLiveValue<K extends RecordLiveTopicKind> = LiveValueOf<typeof RECORDS, K>
export type RecordLiveTopicOf<K extends (typeof RECORDS)[number]['kind']> = Extract<
  LivePartOf<typeof RECORDS>,
  { of: K }
>['topic']

/** A declared saved reading's part (POD-8050). */
export type SavedLivePart = Extract<LivePartOf<typeof RECORDS>, { saved: object }>
/** The topics whose last value the server saves. */
export type SavedLiveTopic = SavedLivePart['topic']

/** Every declared saved reading, by topic. */
export const SAVED_LIVE_PARTS: ReadonlyMap<string, SavedLivePart> = new Map(
  RECORD_LIVE_PARTS.flatMap((part) =>
    (part as { saved?: unknown }).saved ? [[part.topic, part as SavedLivePart] as const] : [],
  ),
)

/**
 * The machine report kinds that are the source of a saved reading: the daemon stamps every value
 * of these with a strictly increasing `observedAt` (POD-8050).
 */
export const SAVED_READING_SOURCE_REPORTS: ReadonlySet<string> = new Set(
  [...SAVED_LIVE_PARTS.values()].map((part) => part.source.report),
)
