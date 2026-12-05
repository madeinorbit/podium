export { dayKey, dayLabel } from '@podium/client-core/transcript-time'

import type { ChatRow } from '@podium/client-core/values'

/** Work durations use units, with a stable two-digit seconds column after minutes. */
export function formatWorkDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours) return `${hours}h ${String(minutes).padStart(2, '0')}m`
  if (minutes) return `${minutes}m ${String(seconds).padStart(2, '0')}s`
  return `${seconds}s`
}

/** The instant a row belongs to: its item's `ts`, or the first item's in a run
 *  of folded tool calls. Undefined when the row carries no parseable time —
 *  older transcripts predate the field, and a wrong time is worse than none. */
export function rowTimestamp(row: ChatRow): Date | undefined {
  const ts = row.kind === 'tools' ? row.blocks[0]?.item.ts : row.block.item.ts
  return parseTs(ts)
}

/** A Date from an ISO timestamp, or undefined for absent/unparseable input. */
export function parseTs(ts: string | undefined): Date | undefined {
  if (!ts) return undefined
  const d = new Date(ts)
  return Number.isNaN(d.getTime()) ? undefined : d
}

/** `14:32` — the row clock. Zero-padded 24h so the column stays one width; the
 *  tabular figures in `.chat-clk` do the rest. */
export function clockLabel(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** The full instant, for the `title` of a clock — the clock itself shows only
 *  hours and minutes, and a reader who needs the date or the seconds should not
 *  have to leave the row to get them. */
export function fullTimeLabel(d: Date): string {
  return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' })
}
