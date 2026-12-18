/**
 * THE IMPORT'S SPOOL (POD-9040): what the source server sent for a hosted import, kept in object
 * storage under the target workspace's own prefix, in `import-spool/`:
 *
 *   import-spool/manifest.json    the package's manifest, byte for byte as the source wrote it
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

export const SPOOL_ROOT = 'import-spool'
const manifestKey = () => blobKey(`${SPOOL_ROOT}/${MANIFEST_NAME}`)
const handoverKey = () => blobKey(`${SPOOL_ROOT}/handover-key`)
const vaultKey = () => blobKey(`${SPOOL_ROOT}/vault-key`)
const partsPrefix = () => blobKey(`${SPOOL_ROOT}/parts`)
const partKey = (index: number) => blobKey(`${SPOOL_ROOT}/${partName(index)}`)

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

  /** The parts held, by index, read from one listing of the spool. */
  async heldParts(): Promise<Set<number>> {
    const held = new Set<number>()
    for await (const entry of this.store.list(partsPrefix())) {
      const index = Number(entry.key.slice(partsPrefix().length + 1))
      if (Number.isInteger(index)) held.add(index)
    }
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

  /** Delete every spool object, in pages, until a listing comes back empty. */
  async remove(): Promise<void> {
    const root = blobKey(SPOOL_ROOT)
    for (;;) {
      let listed = 0
      for await (const entry of this.store.list(root, { limit: 500 })) {
        await this.store.delete(entry.key)
        listed++
      }
      if (listed === 0) return
    }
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
