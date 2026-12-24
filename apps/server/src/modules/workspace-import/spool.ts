/**
 * THE IMPORT'S SPOOL (POD-9040): what the source server sent for a hosted import, kept in object
 * storage under the target workspace's own prefix, in `import-spool/`:
 *
 *   import-spool/manifest.json    the package's manifest, byte for byte as the source wrote it
 *   import-spool/part-index-<d>   each part's length and SHA-256 from the manifest of digest <d>,
 *                                 {@link PART_RECORD_BYTES} a part: a part is checked with one
 *                                 ranged read, not the whole manifest (POD-9045)
 *   import-spool/parts/NNNNNN     each part, put once its length and SHA-256 matched the manifest
 *   import-spool/handover-key     the handover private key, wrapped by the vault key provider
 *   import-spool/vault-key        the source's sealed vault key (opened only by the import job)
 *
 * Any api process may take the next call and the background worker reads it, so nothing lives on
 * one process's disk. Every write is `ifAbsent`: a repeat of the same bytes finds them there and
 * changes nothing, and different bytes for a key already written are refused. The importer's
 * `finish` counts only the package's file classes (`fileClassOf`), so the spool is not mistaken
 * for imported files; the import job deletes it once the workspace is open, and an abort deletes
 * every object of the workspace, the spool included. Storage is never called inside a database
 * transaction.
 */
import { BlobConditionFailed, type BlobStore, blobKey } from '@podium/blob-store'
import { MANIFEST_NAME, type PackageReader, partName } from '../workspace-package/package-io'
import { removeFiles } from '../workspace-package/remove-files'

export const SPOOL_ROOT = 'import-spool'
const manifestKey = () => blobKey(`${SPOOL_ROOT}/${MANIFEST_NAME}`)
const handoverKey = () => blobKey(`${SPOOL_ROOT}/handover-key`)
const vaultKey = () => blobKey(`${SPOOL_ROOT}/vault-key`)
const partsPrefix = () => blobKey(`${SPOOL_ROOT}/parts`)
const partKey = (index: number) => blobKey(`${SPOOL_ROOT}/${partName(index)}`)
const partIndexKey = (digest: string) => blobKey(`${SPOOL_ROOT}/part-index-${digest}`)

/** One part's record in the part index: its length (8 bytes, big-endian), then its SHA-256. */
export const PART_RECORD_BYTES = 40

/** Parts one listing call asks for, and how many calls run at once ({@link ImportSpool.heldParts}). */
const LISTED_PARTS = 1_000
const LISTINGS_AT_ONCE = 16

/** What the part index says of one part. */
export interface PartRecord {
  readonly bytes: number
  readonly sha256: string
}

/** The part index of a manifest's parts, in their index order. */
export function encodePartIndex(parts: readonly PartRecord[]): Uint8Array {
  const out = Buffer.alloc(parts.length * PART_RECORD_BYTES)
  parts.forEach((part, i) => {
    const at = i * PART_RECORD_BYTES
    out.writeBigUInt64BE(BigInt(part.bytes), at)
    out.write(part.sha256, at + 8, 32, 'hex')
  })
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
}

async function readAll(store: BlobStore, key: ReturnType<typeof blobKey>) {
  const found = await store.get(key)
  if (found === undefined) return undefined
  return new Uint8Array(await new Response(found.body).arrayBuffer())
}

const equal = (a: Uint8Array, b: Uint8Array) =>
  a.byteLength === b.byteLength && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0

/** What putting a spool object once did. */
export type PutOnce = 'written' | 'same' | 'different'

/** The spool of one import, over the target workspace's file store. */
export class ImportSpool implements PackageReader {
  constructor(private readonly store: BlobStore) {}

  /** Put `bytes` at `key` unless something is there; whether it was there with these bytes. */
  private async putOnce(key: ReturnType<typeof blobKey>, bytes: Uint8Array): Promise<PutOnce> {
    try {
      await this.store.put(key, bytes, { ifAbsent: true })
      return 'written'
    } catch (error) {
      if (!(error instanceof BlobConditionFailed)) throw error
      const held = await readAll(this.store, key)
      return held !== undefined && equal(held, bytes) ? 'same' : 'different'
    }
  }

  /** The manifest's bytes, once; a different manifest is `different`. */
  async putManifest(bytes: Uint8Array): Promise<PutOnce> {
    return await this.putOnce(manifestKey(), bytes)
  }

  /** The part index of the manifest `digest` (from {@link encodePartIndex}), once. */
  async putPartIndex(digest: string, bytes: Uint8Array): Promise<PutOnce> {
    return await this.putOnce(partIndexKey(digest), bytes)
  }

  /** After finish verified every part, a poll needs only the length of the bound index. */
  async partCount(digest: string): Promise<number | undefined> {
    const index = await this.store.head(partIndexKey(digest))
    if (!index || index.size % PART_RECORD_BYTES !== 0) return undefined
    return index.size / PART_RECORD_BYTES
  }

  /**
   * Part `index` of the manifest `digest`, read from its part index: `no-index` when there is
   * no index for that digest, `undefined` when the package has no such part.
   */
  async partRecord(digest: string, index: number): Promise<PartRecord | 'no-index' | undefined> {
    const got = await this.store.get(partIndexKey(digest), {
      offset: index * PART_RECORD_BYTES,
      length: PART_RECORD_BYTES,
    })
    if (got === undefined) return 'no-index'
    const record = Buffer.from(await new Response(got.body).arrayBuffer())
    if (record.byteLength !== PART_RECORD_BYTES) return undefined
    return { bytes: Number(record.readBigUInt64BE(0)), sha256: record.toString('hex', 8) }
  }

  /** A part the caller checked against the manifest. A part key holds only verified bytes. */
  async putPart(index: number, bytes: Uint8Array): Promise<PutOnce> {
    try {
      await this.store.put(partKey(index), bytes, { ifAbsent: true })
      return 'written'
    } catch (error) {
      if (!(error instanceof BlobConditionFailed)) throw error
      // Verified bytes of the same digest are already there.
      return 'same'
    }
  }

  /**
   * The parts held, by index, of a package of `count` parts. Read by listing the spool, a range
   * of indexes at a time and several ranges at once: 84,000 parts listed one page after another
   * took longer than the source server waits for its answer.
   */
  async heldParts(count: number): Promise<Set<number>> {
    const held = new Set<number>()
    let next = 0
    const lister = async () => {
      while (next < count) {
        const from = next
        next += LISTED_PARTS
        const to = Math.min(next, count)
        const entries = this.store.list(partsPrefix(), {
          limit: to - from,
          ...(from === 0 ? {} : { after: partKey(from - 1) }),
        })
        for await (const entry of entries) {
          const index = Number(entry.key.slice(partsPrefix().length + 1))
          if (!Number.isInteger(index)) continue
          if (index >= to) break
          held.add(index)
        }
      }
    }
    await Promise.all(Array.from({ length: LISTINGS_AT_ONCE }, lister))
    return held
  }

  /** The wrapped handover private key: the one already kept, else `wrapped` written now. */
  async handoverKey(wrapped: () => Promise<Uint8Array>): Promise<Uint8Array> {
    const kept = await readAll(this.store, handoverKey())
    if (kept !== undefined) return kept
    const bytes = await wrapped()
    const put = await this.putOnce(handoverKey(), bytes)
    if (put === 'written' || put === 'same') return bytes
    // Another process wrote its own between the read and the put: that one is the key.
    const winner = await readAll(this.store, handoverKey())
    if (winner === undefined) throw new Error('the import handover key vanished from the spool')
    return winner
  }

  async readHandoverKey(): Promise<Uint8Array | undefined> {
    return await readAll(this.store, handoverKey())
  }

  /** The source's sealed vault key (an envelope only the handover key opens), once. */
  async putSealedVaultKey(bytes: Uint8Array): Promise<PutOnce> {
    return await this.putOnce(vaultKey(), bytes)
  }

  async readSealedVaultKey(): Promise<Uint8Array | undefined> {
    return await readAll(this.store, vaultKey())
  }

  async hasSealedVaultKey(): Promise<boolean> {
    return (await this.store.head(vaultKey())) !== undefined
  }

  // The importer's reader.
  async readManifest(): Promise<Uint8Array | undefined> {
    return await readAll(this.store, manifestKey())
  }

  async readPart(index: number): Promise<Uint8Array | undefined> {
    return await readAll(this.store, partKey(index))
  }

  async hasPart(index: number): Promise<boolean> {
    return (await this.store.head(partKey(index))) !== undefined
  }

  /** Delete every spool object. */
  async remove(): Promise<void> {
    await removeFiles(this.store, blobKey(SPOOL_ROOT))
  }
}

/** Index ranges `[from, to]` of a set of part indexes, ascending. */
export function rangesOf(indexes: Iterable<number>): [number, number][] {
  const sorted = [...indexes].sort((a, b) => a - b)
  const ranges: [number, number][] = []
  for (const index of sorted) {
    const last = ranges.at(-1)
    if (last !== undefined && last[1] === index - 1) last[1] = index
    else ranges.push([index, index])
  }
  return ranges
}
