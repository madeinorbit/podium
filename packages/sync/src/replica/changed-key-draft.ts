/**
 * A transaction's entity writes, private until publish. Shared by the neutral
 * memory store and concrete adapters. Ordinary updates retain
 * only changed keys; snapshots own a complete replacement instead. Neither path
 * copies or mutates the published map while staging.
 */
export class ChangedKeyDraft<T, M extends Map<string, T> = Map<string, T>> {
  // side-state: scratch: one transaction's pending writes, discarded or published after commit
  private readonly changes = new Map<string, T | undefined>()
  // A remove followed by an upsert must reinsert the key at the end, just as
  // applying the feed operations to a Map in order would.
  // side-state: scratch: one transaction's removed keys, retained only until its draft publishes
  private readonly removed = new Set<string>()

  constructor(private readonly replacement?: M) {}

  set(key: string, value: T): void {
    if (this.replacement !== undefined) this.replacement.set(key, value)
    else {
      // Reinsertion order comes from the upsert, not its earlier tombstone.
      if (this.changes.get(key) === undefined) this.changes.delete(key)
      this.changes.set(key, value)
    }
  }

  /** The value this draft leaves for `key` over `base`. */
  get(key: string, base: ReadonlyMap<string, T>): T | undefined {
    if (this.replacement !== undefined) return this.replacement.get(key)
    if (this.changes.has(key)) return this.changes.get(key)
    if (this.removed.has(key)) return undefined
    return base.get(key)
  }

  delete(key: string): void {
    if (this.replacement !== undefined) {
      this.replacement.delete(key)
      return
    }
    this.removed.add(key)
    this.changes.delete(key)
    this.changes.set(key, undefined)
  }

  /** Full enumeration is needed only when replacing/deleting the entire slice. */
  *values(base: ReadonlyMap<string, T>): IterableIterator<T> {
    if (this.replacement !== undefined) {
      yield* this.replacement.values()
      return
    }
    for (const [key, value] of base) {
      if (this.removed.has(key)) continue
      const changed = this.changes.get(key)
      yield changed === undefined ? value : changed
    }
    for (const [key, value] of this.changes) {
      if (value !== undefined && (this.removed.has(key) || !base.has(key))) yield value
    }
  }

  /** Called by the adapter's existing publication hook, after prepare/commit. */
  publish(base: M): M {
    if (this.replacement !== undefined) return this.replacement
    for (const key of this.removed) base.delete(key)
    for (const [key, value] of this.changes) {
      if (value !== undefined) base.set(key, value)
    }
    return base
  }
}
