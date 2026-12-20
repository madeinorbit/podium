/**
 * A waiting grant has one replaceable inventory. Objects go straight to their eventual
 * keys. The target workspace does not exist yet. Only this inventory can name a write,
 * and only bytes of the declared length and hash can be put. A repeat reuses the bytes.
 *
 * The inventory is itself the ranged index for PUT. Its etag changes on replacement.
 * The small control object serializes pruning with verify and begin across api processes.
 * A single object larger than one request (16 MiB) arrives in ordered ranges under the
 * spool, is assembled, and only reaches its final key after the whole object's SHA-256
 * matches the inventory (POD-9179). Neither object survives normal spool cleanup.
 * Expiry/revoke removes the whole prefix.
 */
import { createHash } from 'node:crypto'
import {
  BlobConditionFailed,
  type BlobKey,
  type BlobStore,
  blobKey,
  isBlobKey,
  MAX_KEY_BYTES,
  padNumber,
  parsePadded,
} from '@podium/blob-store'
import { type TranscriptEntry, TranscriptProof } from '@podium/protocol'
import { z } from 'zod'
import { fileClassOf, MAX_PART_BYTES, sha256Hex } from '../workspace-package/format'
import { sameTranscripts, transcriptInventory } from '../workspace-package/transcripts'
import { ImportRefusal } from './refusal'
import { rangesOf, SPOOL_ROOT } from './spool'

const indexKey = blobKey(`${SPOOL_ROOT}/transcripts`)
const stateKey = blobKey(`${SPOOL_ROOT}/transcript-state`)
const root = blobKey('transcripts')
const rangesRoot = `${SPOOL_ROOT}/transcript-ranges`
const RANGE_WIDTH = 16
const entrySchema = z.tuple([
  z.string().refine((key) => isBlobKey(key) && fileClassOf(key) === 'transcript'),
  z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  TranscriptProof.shape.sha256,
])

export function transcriptPlan(input: unknown): TranscriptEntry[] {
  const result = z.array(entrySchema).safeParse(input)
  if (!result.success || result.data.some(([key], i, all) => key <= (all[i - 1]?.[0] ?? ''))) {
    throw new ImportRefusal(
      400,
      'invalid-request',
      'Send the transcript files in unique key order.',
    )
  }
  return result.data
}

// Only handed out for a read-back. Verify checks the same key, hash and storage version
// against the final listing, so a stale receipt cannot cover a same-length replacement.
function receipt(key: string, digest: string, etag: string) {
  return sha256Hex(JSON.stringify([key, digest, etag]))
}

const entryId = (entry: TranscriptEntry) =>
  sha256Hex(JSON.stringify([entry[0], entry[1], entry[2]]))
const rangesPrefix = (entry: TranscriptEntry) => blobKey(`${rangesRoot}/${entryId(entry)}`)
const rangeKey = (entry: TranscriptEntry, start: number) =>
  blobKey(`${rangesPrefix(entry)}/${padNumber(start, RANGE_WIDTH)}`)

async function digestOf(body: ReadableStream<Uint8Array>): Promise<{
  bytes: number
  sha256: string
}> {
  const hash = createHash('sha256')
  let bytes = 0
  const reader = body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      hash.update(value)
    }
  } finally {
    reader.releaseLock()
  }
  return { bytes, sha256: hash.digest('hex') }
}

type Control = {
  phase: 'preparing' | 'copying' | 'verified' | 'bound'
  proof: TranscriptProof
  at: number
  version?: string
}
const changed = () =>
  new ImportRefusal(409, 'transcript-plan', 'The transcript inventory changed. Resume the copy.')
const incomplete = () =>
  new ImportRefusal(
    409,
    'transcript-incomplete',
    'The transcript copy is incomplete. Resume the copy.',
  )
const digestRefusal = () =>
  new ImportRefusal(422, 'transcript-digest', 'The transcript file does not match its inventory.')

export class TranscriptStage {
  constructor(private readonly store: BlobStore) {}

  private async state() {
    const got = await this.store.get(stateKey)
    if (!got) return
    const control = (await new Response(got.body).json()) as Control
    return { ...control, etag: got.etag }
  }

  private async mark(
    phase: Control['phase'],
    proof: TranscriptProof,
    previous?: string,
    version?: string,
  ) {
    try {
      return await this.store.put(
        stateKey,
        Buffer.from(JSON.stringify({ phase, proof, at: Date.now(), version })),
        previous === undefined ? { ifAbsent: true } : { ifMatch: previous },
      )
    } catch (error) {
      if (error instanceof BlobConditionFailed) throw changed()
      throw error
    }
  }

  async prepare(entries: TranscriptEntry[]) {
    const current = await this.state()
    // A crashed preparer may be replaced. A live one checks its ownership before each
    // batch of deletions. A bound inventory can never be replaced.
    if (current?.phase === 'bound') throw changed()
    if (current?.phase === 'preparing' && Date.now() - current.at < 300_000) {
      throw new ImportRefusal(429, 'rate-limited', 'The transcript inventory is being prepared.', {
        retryAfterSeconds: 5,
      })
    }
    const { proof } = transcriptInventory(entries)
    const owner = await this.mark('preparing', proof, current?.etag)
    const wanted = new Map(entries.map(([key], i) => [key, i]))
    const held: number[] = []
    const stale: BlobKey[] = []
    for await (const file of this.store.list(root)) {
      const i = wanted.get(file.key)
      if (i === undefined || entries[i]?.[1] !== file.size) stale.push(file.key)
      else held.push(i)
    }
    // A mirror can rotate, shrink or drop a segment between attempts. Bound the total
    // stored bytes by removing obsolete files before enabling the new inventory.
    for (let i = 0; i < stale.length; i += 16) {
      if ((await this.store.head(stateKey))?.etag !== owner.etag) throw changed()
      await Promise.all(stale.slice(i, i + 16).map((key) => this.store.delete(key)))
    }
    const body = '\n' + entries.map((entry) => JSON.stringify(entry) + '\n').join('')
    if ((await this.store.head(stateKey))?.etag !== owner.etag) throw changed()
    const index = await this.store.put(indexKey, Buffer.from(body))
    const version = sha256Hex(index.etag)
    await this.mark('copying', proof, owner.etag, version)
    return { sha256: proof.sha256, version, held: rangesOf(held) }
  }

  private async lookup(offset: number, version: string) {
    const index = await this.store.get(indexKey, { offset, length: MAX_KEY_BYTES + 128 })
    if (!index) throw changed()
    const text = await new Response(index.body).text()
    const end = text.indexOf('\n', 1)
    if (sha256Hex(index.etag) !== version || text[0] !== '\n' || end < 0) throw changed()
    const entry = entrySchema.parse(JSON.parse(text.slice(1, end))) as TranscriptEntry
    const key = blobKey(entry[0])
    return { key, entry }
  }

  private async rangesOfEntry(entry: TranscriptEntry) {
    const prefix = rangesPrefix(entry)
    const ranges: { start: number; key: BlobKey; size: number }[] = []
    for await (const file of this.store.list(prefix)) {
      const segment = file.key.slice(prefix.length + 1)
      let start: number
      try {
        start = parsePadded(segment, RANGE_WIDTH)
      } catch {
        continue
      }
      ranges.push({ start, key: file.key, size: file.size })
    }
    ranges.sort((a, b) => a.start - b.start)
    return ranges
  }

  private async stagedSize(entry: TranscriptEntry): Promise<number> {
    let covered = 0
    for (const range of await this.rangesOfEntry(entry)) {
      if (range.start !== covered || covered + range.size > entry[1]) break
      covered += range.size
    }
    return covered
  }

  private async contiguousRanges(entry: TranscriptEntry) {
    const ranges = await this.rangesOfEntry(entry)
    const complete: typeof ranges = []
    let covered = 0
    for (const range of ranges) {
      if (range.start !== covered || covered + range.size > entry[1]) break
      complete.push(range)
      covered += range.size
    }
    return covered === entry[1] ? complete : undefined
  }

  private async removeRanges(entry: TranscriptEntry) {
    for (const range of await this.rangesOfEntry(entry)) await this.store.delete(range.key)
  }

  private async digestRanges(ranges: { start: number; key: BlobKey; size: number }[]) {
    const hash = createHash('sha256')
    let bytes = 0
    for (const range of ranges) {
      const got = await this.store.get(range.key)
      if (!got) throw incomplete()
      const reader = got.body.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          bytes += value.byteLength
          hash.update(value)
        }
      } finally {
        reader.releaseLock()
      }
    }
    return { bytes, sha256: hash.digest('hex') }
  }

  private rangeStream(
    ranges: { start: number; key: BlobKey; size: number }[],
  ): ReadableStream<Uint8Array> {
    const store = this.store
    let index = 0
    let current: ReadableStreamDefaultReader<Uint8Array> | undefined
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        for (;;) {
          if (!current) {
            const range = ranges[index++]
            if (!range) {
              controller.close()
              return
            }
            const got = await store.get(range.key)
            if (!got) {
              controller.error(incomplete())
              return
            }
            current = got.body.getReader()
          }
          const { done, value } = await current.read()
          if (done) {
            current.releaseLock()
            current = undefined
            continue
          }
          controller.enqueue(value)
          return
        }
      },
      async cancel(reason) {
        await current?.cancel(reason).catch(() => undefined)
      },
    })
  }

  private async readBack(key: BlobKey, entry: TranscriptEntry, required: boolean) {
    const got = await this.store.get(key)
    if (!got) {
      if (required) throw incomplete()
      return null
    }
    const digest = await digestOf(got.body)
    if (required && (digest.bytes !== entry[1] || digest.sha256 !== entry[2])) throw incomplete()
    return { sha256: digest.sha256, receipt: receipt(key, digest.sha256, got.etag) }
  }

  private async finishRanges(entry: TranscriptEntry, version: string) {
    const control = await this.state()
    if (control?.phase !== 'copying' || control.version !== version) throw changed()
    const ranges = await this.contiguousRanges(entry)
    if (!ranges) throw incomplete()
    const whole = await this.digestRanges(ranges)
    if (whole.bytes !== entry[1] || whole.sha256 !== entry[2]) {
      // A tampered or stale range can never become the final object; clear it for a retry.
      await this.removeRanges(entry)
      throw digestRefusal()
    }
    const key = blobKey(entry[0])
    const head = await this.store.head(key)
    if (head) {
      const existing = await this.readBack(key, entry, false)
      if (existing?.sha256 === entry[2]) {
        await this.removeRanges(entry)
        return { ...existing, staged: entry[1] }
      }
    }
    const current = await this.state()
    if (current?.phase !== 'copying' || current.version !== version) throw changed()
    try {
      await this.store.put(key, this.rangeStream(ranges), head ? { ifMatch: head.etag } : {})
    } catch (error) {
      if (!(error instanceof BlobConditionFailed)) throw error
    }
    await this.removeRanges(entry)
    const answer = await this.readBack(key, entry, true)
    return answer ? { ...answer, staged: entry[1] } : answer
  }

  /** No arbitrary path in a request. One ranged read, independent of inventory size. */
  async file(offset: number, version: string, bytes?: Uint8Array, rangeStart?: number) {
    const { key, entry } = await this.lookup(offset, version)
    if (bytes !== undefined) {
      if (rangeStart === undefined) {
        if (bytes.byteLength !== entry[1] || sha256Hex(bytes) !== entry[2]) throw digestRefusal()
        const head = await this.store.head(key)
        // A late request from an older inventory may not replace a newer file.
        const control = await this.state()
        if (control?.phase !== 'copying' || control.version !== version) throw changed()
        try {
          await this.store.put(key, bytes, head ? { ifMatch: head.etag } : { ifAbsent: true })
        } catch (error) {
          if (!(error instanceof BlobConditionFailed)) throw error
        }
        return await this.readBack(key, entry, true)
      }
      const end = rangeStart + bytes.byteLength
      if (
        !Number.isSafeInteger(rangeStart) ||
        rangeStart < 0 ||
        end > entry[1] ||
        (bytes.byteLength === 0 && entry[1] > 0)
      ) {
        throw new ImportRefusal(
          400,
          'invalid-request',
          'The transcript range is outside the inventory file.',
        )
      }
      const control = await this.state()
      if (control?.phase !== 'copying' || control.version !== version) throw changed()
      await this.store.put(rangeKey(entry, rangeStart), bytes)
      const staged = await this.stagedSize(entry)
      if (staged === entry[1]) return await this.finishRanges(entry, version)
      return { sha256: null, receipt: null, staged }
    }
    const got = await this.store.get(key)
    if (got) {
      const answer = await this.readBack(key, entry, false)
      if (answer && entry[1] > MAX_PART_BYTES && answer.sha256 !== entry[2]) {
        const staged = await this.stagedSize(entry)
        if (staged === entry[1]) return await this.finishRanges(entry, version)
        if (staged > 0) return { ...answer, staged }
      }
      return answer
    }
    if (entry[1] > MAX_PART_BYTES) {
      const staged = await this.stagedSize(entry)
      if (staged === entry[1]) return await this.finishRanges(entry, version)
      if (staged > 0) return { sha256: null, receipt: null, staged }
    }
    return null
  }

  async verify(receipts: string) {
    const state = await this.state()
    if (!state || (state.phase !== 'copying' && state.phase !== 'verified')) throw changed()
    const index = await this.store.get(indexKey)
    if (!index) throw incomplete()
    const lines = (await new Response(index.body).text()).split('\n')
    const held: TranscriptEntry[] = []
    const versions: string[] = []
    for await (const file of this.store.list(root)) {
      const line = lines[held.length + 1]
      if (!line) throw incomplete()
      const [key, bytes, digest] = entrySchema.parse(JSON.parse(line))
      if (key !== file.key || bytes !== file.size) throw incomplete()
      const etag = file.etag ?? (await this.store.head(file.key))?.etag
      if (!etag) throw incomplete()
      versions.push(receipt(key, digest, etag))
      held.push([file.key, file.size, digest])
    }
    const { proof } = transcriptInventory(held)
    if (!sameTranscripts(state.proof, proof) || sha256Hex(versions.join('')) !== receipts)
      throw incomplete()
    if (state.phase !== 'verified') await this.mark('verified', proof, state.etag)
    return proof
  }

  /** Begin pins the verified set before the grant changes state. A lost answer is replayable. */
  async bind(proof: TranscriptProof | undefined) {
    const current = await this.state()
    if (!current && !proof) return
    if (!proof || !current || !sameTranscripts(current.proof, proof)) throw incomplete()
    if (current.phase === 'bound') return
    if (current.phase !== 'verified') throw incomplete()
    await this.mark('bound', proof, current.etag)
  }
}
