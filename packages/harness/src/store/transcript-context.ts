/**
 * A CONTEXT READING FROM THE TRANSCRIPT ON DISK (POD-7657).
 *
 * A session nothing runs (hibernated, stopped, or not yet adopted after a
 * restart) has no live context observer, but its native transcript is still
 * on disk, and the last main request recorded there says how full the context
 * was. This feeds the tail of that transcript through the harness's OWN
 * context strategy, bound as the headless mechanism (the one that reads
 * transcript records rather than a live probe or a status line). Nothing here interprets a native
 * record: the adapter does.
 *
 * The answer is always `stale`: it is the last measurement of a process that
 * is not running. A transcript whose last reading was cleared (a compaction, a
 * resume, a model change) answers nothing rather than an older number.
 */

import { open } from 'node:fs/promises'
import type { CausalEnvelope, ContextObservation } from '@podium/protocol/daemon'
import { contextStrategyFor } from '../registry.js'

/** Read at most this much of the newest file: enough for the last turns. */
export const TRANSCRIPT_CONTEXT_TAIL_BYTES = 4 * 1024 * 1024

export interface TranscriptContextInput {
  harness: string
  /** The exact native session id (the resume value). */
  nativeSessionId: string
  /** The session's transcript files, oldest first. Only the newest is read. */
  paths: readonly string[]
  tailBytes?: number
  signal?: AbortSignal
}

const OBSERVER_GENERATION = 1
const TURN_EPOCH = 0

export async function contextFromTranscript(
  input: TranscriptContextInput,
): Promise<ContextObservation | undefined> {
  const path = input.paths.at(-1)
  if (!path) return undefined
  const declared = contextStrategyFor(input.harness, 'headless')
  if (!declared.supported) return undefined
  const lifetime = new AbortController()
  const abort = () => lifetime.abort()
  input.signal?.addEventListener('abort', abort, { once: true })
  try {
    const lines = await tailLines(path, input.tailBytes ?? TRANSCRIPT_CONTEXT_TAIL_BYTES)
    if (input.signal?.aborted) return undefined
    let latest: ContextObservation | undefined
    const strategy = declared.value.bind({
      harness: input.harness,
      driver: 'headless',
      nativeSessionId: input.nativeSessionId,
      revision: {
        observerGeneration: OBSERVER_GENERATION,
        turnEpoch: TURN_EPOCH,
        bindingVersion: 0,
        contextRevision: 0,
      },
      signal: lifetime.signal,
      // A reading the adapter would have to fetch asynchronously needs a live
      // transport; off disk there is none, so a published one is only kept.
      publish: (observation) => {
        latest = observation
      },
    })
    let lastAt: string | undefined
    for (const { offset, record } of lines) {
      if (input.signal?.aborted) return undefined
      const at = recordTime(record) ?? lastAt
      if (!at) continue
      lastAt = at
      const causal: CausalEnvelope = {
        at,
        // IN ORDER, ONCE: every record is read oldest to newest from one
        // fresh binding, with no outside resume or replay to fence. A record
        // after a compaction boundary in this file IS after it, which is what
        // the adapters' `live` admission asks; `bootstrap` would make them
        // distrust exactly the post-compaction requests that measure the
        // current context.
        provenance: 'live',
        cursor: { segmentId: path, components: { offset } },
        observerGeneration: OBSERVER_GENERATION,
        turnEpoch: TURN_EPOCH,
      }
      try {
        const observation = strategy.observe(record, causal)
        if (observation) latest = observation
      } catch {
        // One record an adapter cannot read does not cost the others.
      }
    }
    const context = latest?.context
    if (!latest || (context?.status !== 'available' && context?.status !== 'stale'))
      return undefined
    return {
      ...latest,
      context: {
        ...context,
        status: 'stale',
        reason: {
          code: 'not-running',
          message: 'Last measurement in the transcript; the session is not running',
        },
      },
    }
  } finally {
    input.signal?.removeEventListener('abort', abort)
    lifetime.abort()
  }
}

/** Every complete JSON line in the last `maxBytes` of a file, with its offset. */
async function tailLines(
  path: string,
  maxBytes: number,
): Promise<Array<{ offset: number; record: unknown }>> {
  const handle = await open(path, 'r')
  try {
    const size = (await handle.stat()).size
    const start = Math.max(0, size - maxBytes)
    const buffer = Buffer.alloc(size - start)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start)
    const out: Array<{ offset: number; record: unknown }> = []
    let cursor = 0
    // Reading from the middle of a file: the first line there is a fragment.
    // The file's own first line is read too, as a header: some harnesses
    // state their session and version there (Codex's `session_meta`), and an
    // adapter trusts no measurement without them.
    if (start > 0) {
      const header = await firstLine(handle, Math.min(start, HEADER_MAX_BYTES))
      if (header !== undefined) out.push({ offset: 0, record: header })
      const first = buffer.indexOf(0x0a)
      if (first < 0 || first >= bytesRead) return out
      cursor = first + 1
    }
    while (cursor < bytesRead) {
      const end = buffer.indexOf(0x0a, cursor)
      // A last line still being written has no newline yet: skip it.
      if (end < 0 || end >= bytesRead) break
      const line = buffer.toString('utf8', cursor, end).trim()
      if (line) {
        try {
          out.push({ offset: start + cursor, record: JSON.parse(line) })
        } catch {
          // Not JSON: not a record.
        }
      }
      cursor = end + 1
    }
    return out
  } finally {
    await handle.close()
  }
}

const HEADER_MAX_BYTES = 256 * 1024

/** The file's first JSON line, when it ends within `maxBytes`. */
async function firstLine(
  handle: Awaited<ReturnType<typeof open>>,
  maxBytes: number,
): Promise<unknown> {
  const buffer = Buffer.alloc(maxBytes)
  const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0)
  const end = buffer.indexOf(0x0a)
  if (end < 0 || end >= bytesRead) return undefined
  try {
    return JSON.parse(buffer.toString('utf8', 0, end))
  } catch {
    return undefined
  }
}

function recordTime(record: unknown): string | undefined {
  if (record === null || typeof record !== 'object') return undefined
  const timestamp = (record as { timestamp?: unknown }).timestamp
  if (typeof timestamp !== 'string') return undefined
  const ms = Date.parse(timestamp)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
}
