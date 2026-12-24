import type { BlobKey, BlobStore } from '@podium/blob-store'

const PAGE = 1_000
/** Deletes in flight: with storage a round trip away, one by one a large workspace took hours. */
const DELETES_AT_ONCE = 32

/** Delete every file under `prefix` (all of the store's without one), until a listing is empty. */
export async function removeFiles(files: BlobStore, prefix?: BlobKey): Promise<void> {
  for (;;) {
    const keys: BlobKey[] = []
    for await (const entry of files.list(prefix, { limit: PAGE })) keys.push(entry.key)
    if (keys.length === 0) return
    let next = 0
    const remover = async () => {
      while (next < keys.length) await files.delete(keys[next++] as BlobKey)
    }
    await Promise.all(Array.from({ length: DELETES_AT_ONCE }, remover))
  }
}
