import { rowKeyOf, splitRowKey } from '../../replica/disk-index'
import { type IdbKeyRangeLike, type IdbObjectStoreLike, requestAsPromise } from './idb'
import type { StoredEntity } from './schema'

const BATCH_SIZE = 128
const MIN_BATCH_SIZE = 16

/** Restore only the requested rows, in request order. A bounded range replaces
 * hundreds of separate native request callbacks on a dense warm-cache read.
 * Sparse ranges return at most twice the requested batch, then missing keys
 * use point reads. No range can walk an unbounded history or another principal.
 */
export async function readStoredEntities(
  store: IdbObjectStoreLike,
  principal: string,
  keys: readonly string[],
  keyRange?: IdbKeyRangeLike,
): Promise<(StoredEntity | undefined)[]> {
  const point = (entity: string, id: string) =>
    requestAsPromise(store.get([principal, entity, id])) as Promise<StoredEntity | undefined>
  if (keyRange === undefined)
    return Promise.all(
      keys.map((key) => {
        const { entity, entityId } = splitRowKey(key)
        return point(entity, entityId)
      }),
    )

  const groups = new Map<string, Set<string>>()
  for (const key of keys) {
    const { entity, entityId } = splitRowKey(key)
    let ids = groups.get(entity)
    if (ids === undefined) {
      ids = new Set()
      groups.set(entity, ids)
    }
    ids.add(entityId)
  }
  const reads: Promise<readonly (StoredEntity | undefined)[]>[] = []
  for (const [entity, group] of groups) {
    const ids = [...group].sort()
    for (let at = 0; at < ids.length; at += BATCH_SIZE) {
      const batch = ids.slice(at, at + BATCH_SIZE)
      if (batch.length < MIN_BATCH_SIZE) {
        reads.push(Promise.all(batch.map((id) => point(entity, id))))
        continue
      }
      reads.push(
        new Promise((resolve, reject) => {
          const request = store.getAll(
            keyRange.bound([principal, entity, batch[0]], [principal, entity, batch.at(-1)]),
            batch.length * 2,
          )
          request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
          request.onsuccess = () => {
            try {
              const wanted = new Set(batch)
              const found = new Map<string, StoredEntity>()
              for (const row of request.result as StoredEntity[])
                if (
                  row.principal === principal &&
                  row.entity === entity &&
                  wanted.has(row.entityId)
                )
                  found.set(row.entityId, row)
              // Queue fallbacks inside the success callback, while this native
              // transaction is active. Awaiting before issuing them can close it.
              const missing = batch.filter((id) => !found.has(id))
              Promise.all(missing.map((id) => point(entity, id))).then((rows) => {
                for (const row of rows) if (row !== undefined) found.set(row.entityId, row)
                resolve(batch.map((id) => found.get(id)))
              }, reject)
            } catch (error) {
              reject(error)
            }
          }
        }),
      )
    }
  }
  const found = new Map<string, StoredEntity>()
  for (const rows of await Promise.all(reads))
    for (const row of rows)
      if (row !== undefined) found.set(rowKeyOf(row.entity, row.entityId), row)
  return keys.map((key) => found.get(key))
}
