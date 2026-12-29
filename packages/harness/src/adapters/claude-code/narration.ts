/**
 * PROGRESS UPDATES CLAUDE WRITES AS THINKING BLOCKS (POD-9321).
 *
 * Between tool calls Claude sometimes writes its short update to the reader
 * ("The run is green. I'm clearing room for the build next.") as a `thinking`
 * block instead of a `text` block. Claude Code and Claude Desktop show it as an
 * ordinary message, while reasoning stays behind its own view mode. Only the
 * head of the block's signature tells the two apart: a protobuf message whose
 * field 2 > 1 > 8 names the kind, "narration" or "thinking". Claude Desktop
 * 19.39161.8 reads the same field.
 */

const NARRATION = 'narration'

/** Read one varint; undefined when the bytes end first or it is too long. */
function varint(bytes: Uint8Array, start: number): { value: number; next: number } | undefined {
  let value = 0
  let scale = 1
  for (let at = start; at < bytes.length && at < start + 10; at++) {
    const byte = bytes[at] as number
    value += (byte & 0x7f) * scale
    if ((byte & 0x80) === 0) return { value, next: at + 1 }
    scale *= 0x80
  }
  return undefined
}

/** The first length-delimited field numbered `wanted`; undefined when absent or
 *  the bytes are not a message. */
function bytesField(bytes: Uint8Array, wanted: number): Uint8Array | undefined {
  let at = 0
  while (at < bytes.length) {
    const key = varint(bytes, at)
    if (!key) return undefined
    const wire = key.value & 7
    if (wire === 0) {
      const skipped = varint(bytes, key.next)
      if (!skipped) return undefined
      at = skipped.next
    } else if (wire === 1) {
      at = key.next + 8
    } else if (wire === 5) {
      at = key.next + 4
    } else if (wire === 2) {
      const length = varint(bytes, key.next)
      if (!length || length.value > bytes.length - length.next) return undefined
      const end = length.next + length.value
      if (Math.floor(key.value / 8) === wanted) return bytes.subarray(length.next, end)
      at = end
    } else {
      return undefined
    }
  }
  return undefined
}

function decodeBase64(value: string): Uint8Array | undefined {
  try {
    return Uint8Array.from(atob(value), (char) => char.charCodeAt(0))
  } catch {
    return undefined
  }
}

/** Whether a `thinking` block is a progress update for the reader. A signature
 *  that cannot be read answers no, so reasoning is never shown as a message. */
export function isClaudeNarrationBlock(block: Record<string, unknown>): boolean {
  if (block.type !== 'thinking' || typeof block.signature !== 'string') return false
  const signature = decodeBase64(block.signature)
  const body = signature && bytesField(signature, 2)
  const header = body && bytesField(body, 1)
  const kind = header && bytesField(header, 8)
  return kind !== undefined && new TextDecoder().decode(kind) === NARRATION
}
