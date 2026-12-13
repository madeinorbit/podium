/**
 * A map that keeps at most `limit` entries, dropping the one used least recently. A read or a
 * write counts as a use. For process-level state keyed by something a caller chooses
 * (POD-8180, POD-8093): its size never grows past its limit, whatever the callers do.
 */
export class RecentMap<K, V> {
  private readonly entries = new Map<K, V>()
  constructor(readonly limit: number) {}

  get(key: K): V | undefined {
    const value = this.entries.get(key)
    if (value === undefined) return undefined
    this.entries.delete(key)
    this.entries.set(key, value)
    return value
  }

  set(key: K, value: V): void {
    this.entries.delete(key)
    this.entries.set(key, value)
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next()
      if (oldest.done) break
      this.entries.delete(oldest.value)
    }
  }

  delete(key: K): void {
    this.entries.delete(key)
  }

  get size(): number {
    return this.entries.size
  }
}
