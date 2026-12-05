import { createDemandAtoms } from '@podium/mobx-helpers'
import { action } from 'mobx'

/** Normalized source text stays resident. A watched query retains only its
 * matching IDs, updated at ingestion; closing it drops that membership. */
export class TranscriptSearchIndex {
  private readonly texts = new Map<string, string>()
  private readonly matchesByQuery = new Map<string, Set<string>>()
  private readonly searchDemand = createDemandAtoms<string>(
    (query) => `TranscriptSearchIndex.search(${query})`,
    {
      onObserved: (query) => this.matchesByQuery.set(query, this.scan(query)),
      onUnobserved: (query) => this.matchesByQuery.delete(query),
    },
  )

  constructor(private readonly positionOf: (id: string) => number) {}

  @action set(id: string, text: string): void {
    const normalized = text.toLowerCase()
    if (this.texts.get(id) === normalized) return
    this.texts.set(id, normalized)
    for (const [query, matches] of this.matchesByQuery) {
      const previous = matches.has(id)
      const next = normalized.includes(query)
      if (previous === next) continue
      if (next) matches.add(id)
      else matches.delete(id)
      this.searchDemand.get(query)?.reportChanged()
    }
  }

  @action remove(id: string): void {
    this.texts.delete(id)
    for (const [query, matches] of this.matchesByQuery)
      if (matches.delete(id)) this.searchDemand.get(query)?.reportChanged()
  }

  @action clear(): void {
    this.texts.clear()
    for (const [query, matches] of this.matchesByQuery) {
      if (matches.size === 0) continue
      matches.clear()
      this.searchDemand.get(query)?.reportChanged()
    }
  }

  find(query: string): string[] {
    const normalized = query.trim().toLowerCase()
    if (!normalized) return []
    // Scan once per observed query, not into all possible 1/2/3-character
    // substrings. Older pages and streamed edits then touch only their IDs.
    // A snapshot has no lifetime in which to retain a query answer.
    this.searchDemand.observe(normalized)
    // Worker snapshots can read outside a reaction while the model still owns
    // this query. Its membership is current and lives only until that reader leaves.
    const matches = this.matchesByQuery.get(normalized) ?? this.scan(normalized)
    return [...matches].sort((a, b) => this.positionOf(a) - this.positionOf(b))
  }

  private scan(query: string): Set<string> {
    const matches = new Set<string>()
    for (const [id, text] of this.texts) if (text.includes(query)) matches.add(id)
    return matches
  }
}
