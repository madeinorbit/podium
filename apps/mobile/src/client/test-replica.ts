/** Component-fixture writer over the same cache/event boundary as the kernel.
 * Only tests seed metadata this way; production facade write refusal stays intact. */

import { fixtureFeedEntry, storedSession } from '@podium/client-core/demo'
import type { ActivityFeedFrame, LiveStore } from '@podium/client-core/live'
import {
  createKernelReplica,
  createSideCache,
  entityForKind,
  memoryStorage,
  type Replica,
  type ReplicaKind,
  type ReplicaRows,
  rowKey,
} from '@podium/client-core/replica'
import type { StoreTranscriptCache } from '@podium/client-core/transcript-store'
import type { ActivityFeedEntry } from '@podium/protocol'
import type { EntityRecord } from '@podium/sync/replica'

export function createMobileTestReplica(
  options: { transcripts?: StoreTranscriptCache } = {},
): Replica & { bindAgentFeed(live: LiveStore): void; finishBootstrap(): void } {
  const records = new Map<string, EntityRecord>()
  // Prepare the live reports in the same pass that installs the session records.
  // Bootstrap arrives before the provider attaches its store.
  let live: LiveStore | undefined
  const pending: ActivityFeedFrame[] = []
  let seq = 0
  const key = (entity: string, id: string) => `${entity}:${id}`
  const replica = createKernelReplica({
    cache: {
      readCursor: () => (seq ? { seq } : null),
      readEntities: () => [...records.values()],
      read: (entity, id) => records.get(key(entity, id)),
      durability: () => 'degraded-memory',
    },
    side: createSideCache({ storage: memoryStorage(), enumerateKeys: () => [] }),
    ...(options.transcripts ? { transcripts: options.transcripts } : {}),
  })
  function applyChanges<K extends ReplicaKind>(kind: K, rows: ReplicaRows[K][], removed: string[]) {
    const entity = entityForKind(kind)
    const changed: ActivityFeedEntry[] = []
    const stopped: string[] = []
    replica.batch(() => {
      for (const id of removed) {
        if (!records.delete(key(entity, id))) continue
        if (kind === 'sessions') stopped.push(id)
        replica.onKernelEvent({ type: 'removed', entity, entityId: id })
      }
      for (const row of rows) {
        const value = kind === 'sessions' ? storedSession(row) : row
        const entityId = rowKey(kind, row),
          address = key(entity, entityId)
        if (records.get(address)?.value === value) continue
        if (kind === 'sessions') {
          const entry = fixtureFeedEntry(row as ReplicaRows['sessions'])
          if (entry) changed.push(entry)
          else stopped.push(entityId)
        }
        const record = { entity, entityId, value, provenance: { seq: ++seq } }
        records.set(address, record)
        replica.onKernelEvent({ type: 'upserted', record, readmitted: false })
      }
    })
    if (changed.length || stopped.length) {
      const frame = { kind: 'update', changed, removed: stopped } as const
      if (live) live.applyActivityFeed([frame])
      else pending.push(frame)
    }
  }
  return Object.assign(replica, {
    applyChanges,
    bindAgentFeed(store: LiveStore) {
      live = store
      live.applyActivityFeed(pending)
      pending.length = 0
    },
    finishBootstrap() {
      replica.onKernelEvent({
        type: 'bootstrap-installed',
        cause: 'cold-start',
        snapshotSeq: seq,
        entityCount: records.size,
        bufferedFramesApplied: 0,
      })
    },
    applySnapshot<K extends ReplicaKind>(kind: K, rows: ReplicaRows[K][]) {
      const entity = entityForKind(kind),
        keep = new Set(rows.map((row) => rowKey(kind, row)))
      const removed = [...records.values()]
        .filter((row) => row.entity === entity && !keep.has(row.entityId))
        .map((row) => row.entityId)
      applyChanges(kind, rows, removed)
    },
  })
}
