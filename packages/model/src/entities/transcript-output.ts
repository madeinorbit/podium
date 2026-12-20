/**
 * LONG TOOL OUTPUT (POD-9059): a preview in the item, the whole text as a "large body".
 *
 * An output larger than {@link OUTPUT_PREVIEW_THRESHOLD_BYTES} keeps its first and last
 * {@link OUTPUT_PREVIEW_PART_BYTES} in the item (`toolResult` and `toolExecution.output.tail`),
 * cut at whole lines, or at whole characters when one line is longer, and a reference
 * ({@link TranscriptOutputBody}) to the whole text, which the daemon uploads separately and the
 * api role serves by range (`GET /files/chat-body/<session>/<sha256>`). The item never waits for
 * its body and is never rewritten when the body arrives.
 *
 * Adapters never open files: they say where the whole text is ({@link FullOutputSource}). Only
 * the daemon resolves a source into a body, and it removes the source before the item leaves
 * the machine; the source is not part of the wire item and a schema parse drops it.
 */
import { z } from 'zod'

/** An output whose UTF-8 form is larger than this keeps a preview and a body. */
export const OUTPUT_PREVIEW_THRESHOLD_BYTES = 4 * 1024
/** The preview's head and tail are each at most this many UTF-8 bytes. */
export const OUTPUT_PREVIEW_PART_BYTES = 2 * 1024
/** A body up to this size is kept whole. */
export const OUTPUT_BODY_WHOLE_MAX_BYTES = 50 * 1000 * 1000
/** Above {@link OUTPUT_BODY_WHOLE_MAX_BYTES}, this much of the start and of the end is kept. */
export const OUTPUT_BODY_KEPT_END_BYTES = 25 * 1000 * 1000
/** A body is uploaded and stored in parts of exactly this size, the last one excepted. */
export const OUTPUT_BODY_PART_BYTES = 4 * 1024 * 1024

/**
 * WHERE A LARGE BODY IS (wire). `sha256` names the stored bytes (hex). `bytes` is the size of
 * the output as the harness recorded it; `cut`, when present, says the middle of a body above
 * {@link OUTPUT_BODY_WHOLE_MAX_BYTES} was left out: the stored body is the first `at` bytes and
 * the last `bytes - at - cut.bytes` bytes, joined, and `cut.bytes` bytes are missing at `at`.
 * `lines` counts the lines of the whole output.
 */
export const TranscriptOutputBody = z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().nonnegative(),
  mediaType: z.string().min(1).max(128),
  lines: z.number().int().nonnegative(),
  cut: z
    .object({ at: z.number().int().nonnegative(), bytes: z.number().int().positive() })
    .optional(),
})
export type TranscriptOutputBody = z.infer<typeof TranscriptOutputBody>

/** The size of the body as stored: the output, less what was cut out of its middle. */
export function storedBodyBytes(body: Pick<TranscriptOutputBody, 'bytes' | 'cut'>): number {
  return body.bytes - (body.cut?.bytes ?? 0)
}

/**
 * WHERE AN ADAPTER FOUND THE WHOLE OUTPUT (daemon only, never on the wire): in the record
 * (`text`), or in a side file the harness wrote (`file`, an absolute path as recorded, with the
 * size the harness recorded when it did). Only the daemon reads a file, after checking that
 * it is in the location allowed for the session by the harness.
 */
export type FullOutputSource = (
  | { readonly text: string }
  | {
      readonly file: string
      readonly bytes?: number
      /** An adapter-recognized log in the OS temp directory. Verify its suffix before capture. */
      readonly tempTail?: string
    }
) & {
  readonly mediaType?: string
  /** The harness itself recorded less than the program printed. */
  readonly truncated?: boolean
}

/** An item as an adapter returns it: the wire item and, for a long output, where its body is. */
export interface FullOutputCarrier {
  fullOutput?: FullOutputSource
}

// The platform codecs, typed here: packages that compile this file without DOM or Node types
// (the protocol) still check it.
type Utf8Codecs = {
  TextEncoder: new () => { encode(input: string): Uint8Array }
  TextDecoder: new () => { decode(input?: Uint8Array): string }
}
const { TextEncoder, TextDecoder } = globalThis as unknown as Utf8Codecs
const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** UTF-8 size of `text`, without encoding it when the length alone decides. */
export function utf8Bytes(text: string): number {
  return encoder.encode(text).byteLength
}

/** Whether an output of this text is shown as a preview with a body. */
export function needsOutputBody(text: string): boolean {
  // Every UTF-16 unit is at least one UTF-8 byte and at most three.
  if (text.length > OUTPUT_PREVIEW_THRESHOLD_BYTES) return true
  if (text.length * 3 <= OUTPUT_PREVIEW_THRESHOLD_BYTES) return false
  return utf8Bytes(text) > OUTPUT_PREVIEW_THRESHOLD_BYTES
}

/**
 * The longest start of `text` of at most `limit` UTF-8 bytes, ending after a line break when
 * one is in it, else at a whole character.
 */
export function previewHead(text: string, limit = OUTPUT_PREVIEW_PART_BYTES): string {
  const whole = wholeCharsWithin(text, limit, 'head')
  if (whole.length === text.length) return whole
  const lineEnd = whole.lastIndexOf('\n')
  return lineEnd >= 0 ? whole.slice(0, lineEnd + 1) : whole
}

/**
 * The longest end of `text` of at most `limit` UTF-8 bytes, starting after a line break when
 * one is in it, else at a whole character.
 */
export function previewTail(text: string, limit = OUTPUT_PREVIEW_PART_BYTES): string {
  const whole = wholeCharsWithin(text, limit, 'tail')
  if (whole.length === text.length) return whole
  // A line break that is the very last character starts nothing: look before it.
  const lineStart = whole.slice(0, -1).indexOf('\n')
  return lineStart >= 0 ? whole.slice(lineStart + 1) : whole
}

/** Head and tail of a long output, each cut as {@link previewHead} and {@link previewTail}. */
export function outputPreview(text: string): { head: string; tail: string } {
  return { head: previewHead(text), tail: previewTail(text) }
}

/** Decode the start (`head`) or end (`tail`) of a byte window of a larger UTF-8 text, dropping
 * a character the window cut through. */
export function decodeWindow(bytes: Uint8Array, side: 'head' | 'tail'): string {
  let start = 0
  let end = bytes.byteLength
  if (side === 'head') {
    // Back off from the end over continuation bytes to the start of the last character; keep
    // it only when it is whole.
    let i = end - 1
    while (i >= 0 && ((bytes[i] ?? 0) & 0xc0) === 0x80) i--
    if (i >= 0) {
      const lead = bytes[i] ?? 0
      const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1
      if (end - i < need) end = i
    }
  } else {
    while (start < end && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++
  }
  return decoder.decode(bytes.subarray(start, end))
}

function wholeCharsWithin(text: string, limit: number, side: 'head' | 'tail'): string {
  if (text.length * 3 <= limit) return text
  const bytes = encoder.encode(text)
  if (bytes.byteLength <= limit) return text
  return side === 'head'
    ? decodeWindow(bytes.subarray(0, limit), 'head')
    : decodeWindow(bytes.subarray(bytes.byteLength - limit), 'tail')
}

/** Lines in a text of `bytes` bytes with `newlines` line breaks: a last line without a break
 * counts too. */
export function lineCount(bytes: number, newlines: number, endsWithNewline: boolean): number {
  if (bytes === 0) return 0
  return newlines + (endsWithNewline ? 0 : 1)
}
