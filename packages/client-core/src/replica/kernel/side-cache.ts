/** Persistent outbox homes plus the raw device-storage port used by UiStore.
 * No screen state or record data is held here. UI values are owned by UiStore
 * and its persistence; transcript history has its own database. */

import { createLogger } from '@podium/logger'
import type { OutboxStorage } from '../../outbox'
import { createOutboxStorage } from '../../runtime-root/outbox/storage'
import type { StorageApi, StorageEventApi } from '../contract'

const log = createLogger('client-core:side-cache')

// The outbox's storage error, re-exported where the kernel replica's callers find it.
export { OutboxNotDurableError } from '../../runtime-root/outbox/storage'

export interface SideCacheInit {
  flush?: () => void | Promise<void>
  storage: StorageApi
  storageEventApi?: StorageEventApi
  enumerateKeys?: () => string[]
  keyPrefix?: string
  /** Only a single-process native owner can know persisted uploads lost their
   * promises. Web tabs share storage with other owners whose uploads may be live. */
  recoverInterruptedDraftUploads?: boolean
  /** Overridable for tests; defaults to the two homes the legacy path uses. */
  legacyOutboxKeys?: readonly string[]
  /** Surfaced, never swallowed (ADR 6 D4.4 clause 3). Fires when a QUEUED write
   *  could not be persisted — the one loss this module must not keep quiet. */
  onDegraded?: (error: unknown) => void
  /**
   * May the legacy queue found on this device be ADOPTED as this user's work?
   *
   * Defaults to true, and the composition root sets it false when the store
   * cannot be attributed with certainty (POD-307's fail-closed rule, POD-1239).
   * Folding in a queue that predates per-user identity is exactly how one
   * person's unsent writes get replayed under another person's account on a
   * shared device — the same hazard POD-377's adoption gate exists for, arriving
   * through the outbox instead of through the entity rows.
   *
   * A refusal does NOT mark the fold as done, so a later boot that CAN attribute
   * the store still adopts it. Declining to adopt is not the same as discarding.
   */
  adoptLegacyOutbox?: boolean
}

/** The read/write surface `facade.ts` delegates its non-entity duties to. */
export interface SideCache {
  deviceStorage(): import('../../ui/device-storage').DeviceStorage
  outboxStorage(): OutboxStorage
  outboxAwaitingStorage(): OutboxStorage
  outboxDeadLetterStorage(): OutboxStorage
  /** Detach this principal's listeners before another principal opens. */
  dispose(): void
  /**
   * Refuse every later write through this cache: the principal's namespace is
   * being erased (sign-out). Reads and removals still work. A writer that is
   * still live when the erase starts (the screen document flushed by an
   * unmounting pane, a draft, a queued write) would otherwise put the signed-out
   * person's data back after it was removed (POD-6908).
   */
  seal(): void
  /** Whether {@link seal} was called: every other writer of this person's storage asks (POD-8047). */
  isSealed(): boolean
}

/**
 * The chat-history keys this module wrote before POD-5801 moved chat history to
 * its own database: per-chat windows, their index, and the v1 blob, under every
 * principal's prefix. Deleted on first start WITHOUT importing them — the server
 * has every message, and the space they held goes back to UI state and drafts.
 */
export function isLegacyTranscriptStorageKey(key: string): boolean {
  return (
    key.includes('.transcript-window.v2.') ||
    key.endsWith('.transcripts-index.v2') ||
    key.endsWith('.transcripts.v1')
  )
}

/** Remove every {@link isLegacyTranscriptStorageKey} key. Best-effort, never throws. */
export function eraseLegacyTranscriptKeys(storage: StorageApi, keys: readonly string[]): void {
  for (const key of keys) {
    if (!isLegacyTranscriptStorageKey(key)) continue
    try {
      storage.removeItem(key)
    } catch {
      // A key that cannot be removed now is retried on the next start.
    }
  }
}

export function createSideCache(init: SideCacheInit): SideCache {
  const prefix = init.keyPrefix ?? 'podium.kernel-replica'
  // Every writer of this principal's keys holds THIS object, never the raw
  // storage, so one flag stops them all.
  let sealed = false
  const storage: StorageApi = {
    getItem: (key) => init.storage.getItem(key),
    setItem: (key, value) => {
      if (sealed) {
        log.debug('write refused after sign-out erase began', { key })
        return
      }
      init.storage.setItem(key, value)
    },
    removeItem: (key) => init.storage.removeItem(key),
  }
  // Enumerate the real storage: the wrapper above has no keys of its own.
  const enumerateKeys = init.enumerateKeys ?? (() => Object.keys(init.storage))

  // ---- outbox storage: the outbox service's (POD-6681) --------------------
  const outbox = createOutboxStorage({
    storage,
    keyPrefix: prefix,
    ...(init.legacyOutboxKeys !== undefined ? { legacyOutboxKeys: init.legacyOutboxKeys } : {}),
    ...(init.adoptLegacyOutbox !== undefined ? { adoptLegacyOutbox: init.adoptLegacyOutbox } : {}),
    ...(init.onDegraded !== undefined ? { onDegraded: init.onDegraded } : {}),
  })

  return {
    deviceStorage: () => ({
      storage,
      keyPrefix: prefix,
      enumerateKeys,
      flush: init.flush,
      ...(init.recoverInterruptedDraftUploads ? { recoverInterruptedDraftUploads: true } : {}),
    }),
    outboxStorage: outbox.outboxStorage,
    outboxAwaitingStorage: outbox.outboxAwaitingStorage,
    outboxDeadLetterStorage: outbox.outboxDeadLetterStorage,
    dispose: () => {},
    seal: () => {
      sealed = true
    },
    isSealed: () => sealed,
  }
}
