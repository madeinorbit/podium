/**
 * A LONG TOOL OUTPUT BECOMES A BODY (POD-9059), on the daemon, before its item leaves.
 *
 * An adapter says where an item's whole output is (`fullOutput`, `@podium/model`
 * `FullOutputSource`): in the record, or in a side file the harness wrote. Here, and only here,
 * that becomes the item's body:
 *
 * - A SIDE FILE must be a regular file in the location allowed for the session by the harness.
 *   A missing file or a path outside that location leaves the record's preview in place.
 * - A body up to {@link OUTPUT_BODY_WHOLE_MAX_BYTES} is kept whole; above it, the first and the
 *   last {@link OUTPUT_BODY_KEPT_END_BYTES}, and the item says how much was cut and where.
 * - The item's preview is redone from the whole output (first and last 2 kB, whole lines), the
 *   reference set (`toolExecution.output.body`) and `fullOutput` removed: it never leaves the
 *   machine.
 * - The stored bytes go to the spool (`spool.ts`) in the same pass that hashes them, and the
 *   uploader sends them after the item. The item never waits for the upload.
 *
 * WHILE COPIES ARE OFF (POD-9520) nothing is spooled: the item keeps the preview, made from the
 * whole output all the same, and says where the rest is. An image keeps its label only.
 *
 * It runs on the send path, synchronously, so items keep their order: one read of the output,
 * in 1 MiB steps. A 120 MB output costs one read of 120 MB and one write of 50 MB.
 */
import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import { createLogger } from '@podium/logger'
import {
  decodeWindow,
  type FullOutputCarrier,
  type FullOutputSource,
  lineCount,
  OUTPUT_BODY_KEPT_END_BYTES,
  OUTPUT_BODY_WHOLE_MAX_BYTES,
  OUTPUT_PREVIEW_PART_BYTES,
  OUTPUT_PREVIEW_THRESHOLD_BYTES,
  previewHead,
  previewTail,
  type SessionId,
  type TranscriptItem,
  type TranscriptOutputBody,
  withoutFullOutput,
  withoutImageSources,
} from '@podium/model'
import { createImageCapture } from './image-capture'
import type { ChatBodySpool } from './spool'
import { matchesTempLog, openTempLog } from './temp-log'

const log = createLogger('daemon:chat-bodies')

const STEP = 1024 * 1024
/** Bytes read for a preview: enough for 2 kB of whole characters and the line around them. */
const PREVIEW_WINDOW = OUTPUT_PREVIEW_PART_BYTES * 2
const TEXT = 'text/plain; charset=utf-8'

/** What an output says whose whole text is not copied up. */
export const OUTPUT_STAYS_NOTE = 'The whole output stays on the machine that ran it.'

export interface ChatBodyCaptureDeps {
  /** Whether bodies may be copied up (POD-9520); absent: they may. */
  copies?(): boolean
  readonly spool: ChatBodySpool
  /** The session's harness transcript, whose side files lie beside it; undefined when unknown. */
  transcriptPathOf(sessionId: SessionId): string | undefined
  /** A dedicated tool output directory from the session's pinned harness roots. */
  toolOutputDirOf?(sessionId: SessionId): string | undefined
  /** The folders the session's images may be read from (POD-9064, `image-capture.ts`); none
   *  when absent, so only images held in the record are stored. */
  allowedFoldersOf?(sessionId: SessionId): readonly (string | undefined)[]
}

/** The `tool-results` folder that belongs to a transcript: `<dir>/<name>/tool-results`. */
export function toolResultsDirOf(transcriptPath: string): string {
  const name = basename(transcriptPath, extname(transcriptPath))
  return join(dirname(transcriptPath), name, 'tool-results')
}

export type ChatBodyCapture = (sessionId: SessionId, item: TranscriptItem) => TranscriptItem

export function createChatBodyCapture(deps: ChatBodyCaptureDeps): ChatBodyCapture {
  const images = createImageCapture({
    spool: deps.spool,
    allowedFoldersOf: (sessionId) => deps.allowedFoldersOf?.(sessionId) ?? [],
  })
  const output = createOutputCapture(deps)
  return (sessionId, item) => {
    const done = output(sessionId, item)
    return 'imageSources' in done && deps.copies?.() === false
      ? withoutImageSources(done)
      : images(sessionId, done)
  }
}

function createOutputCapture(deps: ChatBodyCaptureDeps): ChatBodyCapture {
  return (sessionId, item) => {
    const source = (item as TranscriptItem & FullOutputCarrier).fullOutput
    if (!source) return item
    const bare = withoutFullOutput(item)
    let found: Captured | undefined
    try {
      if ('text' in source) {
        found = captureBytes(deps, sessionId, new TextEncoder().encode(source.text), source)
      } else if (source.tempTail !== undefined) {
        const fd = deps.transcriptPathOf(sessionId) ? openTempLog(source.file) : undefined
        if (fd !== undefined) found = captureOpenFile(deps, sessionId, source, fd)
      } else {
        found = captureFile(deps, sessionId, source, item.toolUseId)
      }
    } catch (err) {
      log.warn('a tool output body could not be stored', { sessionId, itemId: item.id, err })
    }
    if (!found) return unreadable(bare)
    return withBody(bare, found, source)
  }
}

interface Captured {
  readonly whole: boolean
  readonly head: string
  readonly tail: string
  readonly body?: TranscriptOutputBody
  /** A short side file: its whole text, kept in the item. */
  readonly text?: string
}

function withBody(item: TranscriptItem, found: Captured, source: FullOutputSource): TranscriptItem {
  const output = item.toolExecution?.output
  if (found.text !== undefined) {
    const { tail: _tail, ...rest } = output ?? { capture: 'complete' as const }
    return {
      ...item,
      toolResult: found.text,
      toolExecution: {
        ...item.toolExecution,
        output: { ...rest, capture: source.truncated ? 'truncated' : 'complete' },
      },
    }
  }
  return {
    ...item,
    toolResult: found.head,
    toolExecution: {
      ...item.toolExecution,
      output: {
        ...output,
        capture: !found.body || found.body.cut || source.truncated ? 'truncated' : 'complete',
        tail: found.tail,
        ...(found.body ? { body: found.body } : { note: OUTPUT_STAYS_NOTE }),
      },
    },
  }
}

function unreadable(item: TranscriptItem): TranscriptItem {
  const output = item.toolExecution?.output
  return {
    ...item,
    toolExecution: {
      ...item.toolExecution,
      output: {
        ...output,
        capture: 'truncated',
        ...(output?.note ? {} : { note: 'The whole output could not be read.' }),
      },
    },
  }
}

/** The output was in the record. */
function captureBytes(
  deps: ChatBodyCaptureDeps,
  sessionId: SessionId,
  bytes: Uint8Array,
  source: FullOutputSource,
): Captured {
  const size = bytes.byteLength
  const text = new TextDecoder().decode(bytes)
  if (size <= OUTPUT_PREVIEW_THRESHOLD_BYTES) return { whole: true, head: text, tail: '', text }
  if (deps.copies?.() === false)
    return { whole: false, head: previewHead(text), tail: previewTail(text) }
  const { spool } = deps
  const kept =
    size <= OUTPUT_BODY_WHOLE_MAX_BYTES
      ? [bytes]
      : [
          bytes.subarray(0, OUTPUT_BODY_KEPT_END_BYTES),
          bytes.subarray(size - OUTPUT_BODY_KEPT_END_BYTES),
        ]
  let newlines = 0
  for (let i = 0; i < size; i++) if (bytes[i] === 10) newlines++
  const scratch = spool.scratchPath()
  const fd = openSync(scratch, 'w')
  const hash = createHash('sha256')
  try {
    for (const part of kept) {
      hash.update(part)
      writeAll(fd, part)
    }
  } finally {
    closeSync(fd)
  }
  return finish(spool, sessionId, scratch, hash.digest('hex'), {
    size,
    newlines,
    endsWithNewline: bytes[size - 1] === 10,
    head: previewHead(text),
    tail: previewTail(text),
    mediaType: source.mediaType ?? TEXT,
  })
}

/** The allowed folder comes from the session, never from the item's path. */
function captureFile(
  deps: ChatBodyCaptureDeps,
  sessionId: SessionId,
  source: Extract<FullOutputSource, { file: string }>,
  toolUseId: string | undefined,
): Captured | undefined {
  const dedicated = deps.toolOutputDirOf?.(sessionId)
  const transcript = deps.transcriptPathOf(sessionId)
  // Grok writes <session>/terminal/<toolCallId>.log alongside updates.jsonl.
  const terminal =
    !dedicated && transcript && basename(transcript) === 'updates.jsonl'
      ? join(dirname(transcript), 'terminal')
      : undefined
  const allowed = dedicated ?? terminal ?? (transcript && toolResultsDirOf(transcript))
  if (!allowed || !isAbsolute(source.file)) {
    log.warn('a side file without a known output folder or absolute path was not read', {
      sessionId,
    })
    return undefined
  }
  let real: string
  let folder: string
  try {
    real = realpathSync(source.file)
    // Resolve the account or session root without following a redirected output directory.
    folder =
      dedicated || terminal
        ? join(realpathSync(dirname(allowed)), basename(allowed))
        : realpathSync(allowed)
  } catch {
    log.warn('a side file was not found', { sessionId })
    return undefined
  }
  if (
    dirname(real) !== folder ||
    (dedicated && basename(real) !== basename(source.file)) ||
    (terminal && (!toolUseId || basename(real) !== `${toolUseId}.log`))
  ) {
    log.warn("a side file outside the session's tool output folder was not read", { sessionId })
    return undefined
  }
  const fd = openSync(
    real,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  )
  return captureOpenFile(deps, sessionId, source, fd)
}

function captureOpenFile(
  deps: ChatBodyCaptureDeps,
  sessionId: SessionId,
  source: Extract<FullOutputSource, { file: string }>,
  fd: number,
): Captured | undefined {
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) return undefined
    if (source.tempTail !== undefined) {
      if (!matchesTempLog(fd, stat, source.tempTail, source.bytes)) return undefined
    } else if (source.bytes !== undefined && source.bytes !== stat.size) return undefined
    const size = stat.size
    if (size <= OUTPUT_PREVIEW_THRESHOLD_BYTES) {
      const text = new TextDecoder().decode(readAt(fd, 0, size))
      return { whole: true, head: text, tail: '', text }
    }
    const preview = () => ({
      head: previewHead(decodeWindow(readAt(fd, 0, PREVIEW_WINDOW), 'head')),
      tail: previewTail(decodeWindow(readAt(fd, size - PREVIEW_WINDOW, PREVIEW_WINDOW), 'tail')),
    })
    if (deps.copies?.() === false) return { whole: false, ...preview() }
    const cut = size > OUTPUT_BODY_WHOLE_MAX_BYTES
    const keptEnds = cut
      ? [
          [0, OUTPUT_BODY_KEPT_END_BYTES],
          [size - OUTPUT_BODY_KEPT_END_BYTES, size],
        ]
      : [[0, size]]
    const scratch = deps.spool.scratchPath()
    const out = openSync(scratch, 'w')
    const hash = createHash('sha256')
    let newlines = 0
    let last = 0
    try {
      const buffer = new Uint8Array(STEP)
      for (let at = 0; at < size; ) {
        const n = readSync(fd, buffer, 0, Math.min(STEP, size - at), at)
        if (n === 0) break
        const chunk = buffer.subarray(0, n)
        for (let i = 0; i < n; i++) if (chunk[i] === 10) newlines++
        last = chunk[n - 1] ?? last
        // The kept parts of this chunk, hashed and written in order.
        for (const [from, to] of keptEnds as [number, number][]) {
          const start = Math.max(from, at)
          const end = Math.min(to, at + n)
          if (start >= end) continue
          const part = chunk.subarray(start - at, end - at)
          hash.update(part)
          writeAll(out, part)
        }
        at += n
      }
    } finally {
      closeSync(out)
    }
    return finish(deps.spool, sessionId, scratch, hash.digest('hex'), {
      size,
      newlines,
      endsWithNewline: last === 10,
      ...preview(),
      mediaType: source.mediaType ?? TEXT,
    })
  } finally {
    closeSync(fd)
  }
}

function finish(
  spool: ChatBodySpool,
  sessionId: SessionId,
  scratch: string,
  sha256: string,
  facts: {
    size: number
    newlines: number
    endsWithNewline: boolean
    head: string
    tail: string
    mediaType: string
  },
): Captured {
  const cut =
    facts.size > OUTPUT_BODY_WHOLE_MAX_BYTES
      ? { at: OUTPUT_BODY_KEPT_END_BYTES, bytes: facts.size - 2 * OUTPUT_BODY_KEPT_END_BYTES }
      : undefined
  const body: TranscriptOutputBody = {
    sha256,
    bytes: facts.size,
    mediaType: facts.mediaType,
    lines: lineCount(facts.size, facts.newlines, facts.endsWithNewline),
    ...(cut ? { cut } : {}),
  }
  try {
    spool.add(scratch, {
      sessionId,
      sha256,
      bytes: facts.size - (cut?.bytes ?? 0),
      mediaType: facts.mediaType,
    })
  } catch (err) {
    rmSync(scratch, { force: true })
    throw err
  }
  return { whole: false, head: facts.head, tail: facts.tail, body }
}

function readAt(fd: number, offset: number, length: number): Uint8Array {
  const out = new Uint8Array(length)
  let got = 0
  while (got < length) {
    const n = readSync(fd, out, got, length - got, offset + got)
    if (n === 0) break
    got += n
  }
  return out.subarray(0, got)
}

function writeAll(fd: number, bytes: Uint8Array): void {
  for (let done = 0; done < bytes.byteLength; )
    done += writeSync(fd, bytes, done, bytes.byteLength - done)
}
