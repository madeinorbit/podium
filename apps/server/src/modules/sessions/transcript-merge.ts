import type { TranscriptItem } from '@podium/model'

const MAX_TRANSCRIPT_ITEMS = 12_000
// A rotating cursor or id must not turn a single surviving row into an
// unbounded history. Keep a small window for overlapping provider replays.
const MAX_ALIASES = 8

/**
 * Merge logical transcript rows by item.id, the stable identity contract.
 * Cursor aliases are a compatibility safety net for previously emitted rows;
 * cursor rotation never changes item identity. A disjoint-set pass joins aliases in
 * near-linear time, including a bridge item that connects two former roots.
 *
 * Complete rows are ordered by their real event timestamps. A missing/invalid
 * timestamp sorts before dated rows and keeps observed order as a deterministic
 * fallback, so it cannot masquerade as the newest item in a latest-page read.
 * Recent alias history follows the winning item across calls so a replay remains
 * absorbed after an id or cursor rotates.
 */
interface TranscriptAliases {
  ids: Set<string>
  cursors: Set<string>
  order: number
}

const transcriptAliases = new WeakMap<TranscriptItem, TranscriptAliases>()

function keepRecent(aliases: Set<string>, current: string | undefined): void {
  if (aliases.size <= MAX_ALIASES) return
  for (const alias of aliases) {
    if (alias !== current) aliases.delete(alias)
    if (aliases.size <= MAX_ALIASES) break
  }
}

// Complete rows are immutable. Measure nested fields and JSON escaping once
// per row, not once per retained byte on every delta. Only aliases can change.
const rowBytes = new WeakMap<TranscriptItem, number>()

export function retainedTranscriptBytes(item: TranscriptItem): number {
  let bytes = rowBytes.get(item)
  if (bytes === undefined) {
    bytes = Buffer.byteLength(JSON.stringify(item)) + 1 // separator
    rowBytes.set(item, bytes)
  }
  const aliases = transcriptAliases.get(item)
  if (aliases) {
    for (const id of aliases.ids) if (id !== item.id) bytes += Buffer.byteLength(id)
    for (const cursor of aliases.cursors) {
      if (cursor !== item.cursor) bytes += Buffer.byteLength(cursor)
    }
  }
  return bytes
}

function transcriptTimestamp(item: TranscriptItem): number | undefined {
  if (!item.ts) return undefined
  const parsed = Date.parse(item.ts)
  return Number.isFinite(parsed) ? parsed : undefined
}

export function mergeTranscriptItems(
  previous: TranscriptItem[],
  delta: TranscriptItem[],
  limit = MAX_TRANSCRIPT_ITEMS,
): TranscriptItem[] {
  if (delta.length === 0) return previous
  const items = [...previous, ...delta]
  const parent = items.map((_, index) => index)
  const find = (index: number): number => {
    let root = index
    while (parent[root] !== root) root = parent[root] ?? root
    while (parent[index] !== index) {
      const next = parent[index] ?? root
      parent[index] = root
      index = next
    }
    return root
  }
  const union = (left: number, right: number): void => {
    const leftRoot = find(left)
    const rightRoot = find(right)
    if (leftRoot !== rightRoot) parent[rightRoot] = leftRoot
  }
  const byId = new Map<string, number>()
  const byCursor = new Map<string, number>()
  const aliasesFor = (item: TranscriptItem, fallbackOrder: number): TranscriptAliases => {
    const retained = transcriptAliases.get(item)
    return {
      ids: new Set([...(retained?.ids ?? []), ...(item.id.length > 0 ? [item.id] : [])]),
      cursors: new Set([
        ...(retained?.cursors ?? []),
        ...(item.cursor !== undefined && item.cursor.length > 0 ? [item.cursor] : []),
      ]),
      order: retained?.order ?? fallbackOrder,
    }
  }
  const retainedOrders = previous.map((item, index) => transcriptAliases.get(item)?.order ?? index)
  let nextOrder = Math.max(-1, ...retainedOrders) + 1
  const aliases = items.map((item, index) =>
    aliasesFor(item, index < previous.length ? index : nextOrder++),
  )
  for (const [index, itemAliases] of aliases.entries()) {
    for (const id of itemAliases.ids) {
      const prior = byId.get(id)
      if (prior !== undefined) union(index, prior)
      byId.set(id, index)
    }
  }
  // Resolve primary identities first. Cursor aliases only bridge remaining roots.
  for (const [index, itemAliases] of aliases.entries()) {
    for (const cursor of itemAliases.cursors) {
      const prior = byCursor.get(cursor)
      if (prior !== undefined) union(index, prior)
      byCursor.set(cursor, index)
    }
  }
  const roots = new Map<
    number,
    { winner: number; order: number; ids: Set<string>; cursors: Set<string> }
  >()
  for (const [index, itemAliases] of aliases.entries()) {
    const root = find(index)
    const aggregate = roots.get(root) ?? {
      winner: index,
      order: itemAliases.order,
      ids: new Set<string>(),
      cursors: new Set<string>(),
    }
    aggregate.winner = Math.max(aggregate.winner, index)
    aggregate.order = Math.min(aggregate.order, itemAliases.order)
    for (const id of itemAliases.ids) aggregate.ids.add(id)
    for (const cursor of itemAliases.cursors) aggregate.cursors.add(cursor)
    roots.set(root, aggregate)
  }
  const merged = [...roots.values()].map((root) => {
    const item = items[root.winner]
    if (!item) throw new Error('transcript alias root lost its winning item')
    keepRecent(root.ids, item.id)
    keepRecent(root.cursors, item.cursor)
    transcriptAliases.set(item, { ids: root.ids, cursors: root.cursors, order: root.order })
    return { item, order: root.order, position: root.winner }
  })
  merged.sort((a, b) => {
    const aTimestamp = transcriptTimestamp(a.item)
    const bTimestamp = transcriptTimestamp(b.item)
    if (aTimestamp !== undefined && bTimestamp !== undefined && aTimestamp !== bTimestamp) {
      return aTimestamp - bTimestamp
    }
    if (aTimestamp === undefined && bTimestamp !== undefined) return -1
    if (aTimestamp !== undefined && bTimestamp === undefined) return 1
    if (a.order !== b.order) return a.order - b.order
    // Equal retained orders can occur when an item is reused in another merge.
    // Preserve this merge's observed order; opaque cursors have no sort meaning.
    return a.position - b.position
  })
  const result = merged.map(({ item }) => item)
  return result.length > limit ? result.slice(-limit) : result
}

export function mergeLatestTranscriptPage(
  providerItems: TranscriptItem[],
  runtimeItems: TranscriptItem[],
  limit: number,
): { items: TranscriptItem[]; hasMore: boolean } {
  const boundedLimit = Math.max(0, limit)
  const allItems = mergeTranscriptItems(providerItems, runtimeItems, Number.MAX_SAFE_INTEGER)
  return {
    items: boundedLimit === 0 ? [] : allItems.slice(-boundedLimit),
    hasMore: allItems.length > boundedLimit,
  }
}
