import { createHash } from 'node:crypto'
import type { TranscriptEntry, TranscriptProof } from '@podium/protocol'

/** One ASCII JSON line per key (BlobKey order). Offsets point at the preceding newline
 * in the hosted index, which starts with one extra newline. */
export function transcriptInventory(entries: readonly TranscriptEntry[]) {
  const hash = createHash('sha256')
  const offsets: number[] = []
  let offset = 0
  let bytes = 0
  for (const entry of entries) {
    const line = JSON.stringify(entry) + '\n'
    offsets.push(offset)
    offset += line.length
    bytes += entry[1]
    hash.update(line)
  }
  const proof: TranscriptProof = { files: entries.length, bytes, sha256: hash.digest('hex') }
  return { proof, offsets }
}

export function sameTranscripts(a: TranscriptProof, b: TranscriptProof): boolean {
  return a.files === b.files && a.bytes === b.bytes && a.sha256 === b.sha256
}
