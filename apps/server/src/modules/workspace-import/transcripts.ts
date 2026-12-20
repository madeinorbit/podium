/**
 * A waiting grant has one replaceable inventory. Objects go straight to their eventual
 * keys. The target workspace does not exist yet. Only this inventory can name a write,
 * and only bytes of the declared length and hash can be put. A repeat reuses the bytes.
 *
 * The inventory is itself the ranged index for PUT. Its etag changes on replacement.
 * The small control object serializes pruning with verify and begin across api processes.
 * Neither object survives normal spool cleanup. Expiry/revoke removes the whole prefix.
 */
import {
  BlobConditionFailed,
  type BlobKey,
  type BlobStore,
  blobKey,
  isBlobKey,
  MAX_KEY_BYTES,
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
const entrySchema = z.tuple([
  z.string().refine((key) => isBlobKey(key) && fileClassOf(key) === 'transcript'),
  z.number().int().min(0).max(MAX_PART_BYTES),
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

  /** No arbitrary path in a request. One ranged read, independent of inventory size. */
  async file(offset: number, version: string, bytes?: Uint8Array) {
    const index = await this.store.get(indexKey, { offset, length: MAX_KEY_BYTES + 128 })
    if (!index) throw changed()
    const text = await new Response(index.body).text()
    const end = text.indexOf('\n', 1)
    if (sha256Hex(index.etag) !== version || text[0] !== '\n' || end < 0) throw changed()
    const [name, size, hash] = entrySchema.parse(JSON.parse(text.slice(1, end)))
    const key = blobKey(name)
    if (bytes) {
      if (bytes.byteLength !== size || sha256Hex(bytes) !== hash) {
        throw new ImportRefusal(
          422,
          'transcript-digest',
          'The transcript file does not match its inventory.',
        )
      }
      const head = await this.store.head(key)
      // A late request from an older inventory may not replace a newer file.
      const control = await this.state()
      if (control?.phase !== 'copying' || control.version !== version) throw changed()
      try {
        await this.store.put(key, bytes, head ? { ifMatch: head.etag } : { ifAbsent: true })
      } catch (error) {
        if (!(error instanceof BlobConditionFailed)) throw error
      }
    }
    // The source compares the read-back of each stored object, including resumed files.
    const got = await this.store.get(key)
    const digest = got && sha256Hex(new Uint8Array(await new Response(got.body).arrayBuffer()))
    if (bytes && hash !== digest) throw incomplete()
    return got && digest ? { sha256: digest, receipt: receipt(key, digest, got.etag) } : null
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
