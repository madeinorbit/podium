import { useEffect, useRef } from 'react'

// Cached pages can resolve in a microtask. Leave input and paint a turn between
// page publications instead of recursively draining all saved history in Find.
export const SEARCH_HISTORY_PAUSE_MS = 100

interface Request {
  identity: unknown
  query: string
  count: number
}

export function useTranscriptSearchHistory({
  identity,
  query,
  enabled,
  count,
  moreAbove,
  loadingOlder,
  onLoadOlder,
}: Request & {
  enabled: boolean
  moreAbove: boolean
  loadingOlder: boolean
  onLoadOlder?: () => void
}) {
  const requested = useRef<Request | undefined>(undefined)
  useEffect(() => {
    if (!enabled || !query.trim()) {
      requested.current = undefined
      return
    }
    if (!moreAbove || loadingOlder || !onLoadOlder) return
    const last = requested.current
    // A failed/empty page must not become an automatic retry loop. Manual
    // pagination still uses the log's own single-flight and cursor guards.
    if (last && last.identity === identity && last.query === query && last.count === count) return
    const timer = setTimeout(() => {
      requested.current = { identity, query, count }
      onLoadOlder()
    }, SEARCH_HISTORY_PAUSE_MS)
    return () => clearTimeout(timer)
  }, [count, enabled, identity, loadingOlder, moreAbove, onLoadOlder, query])
}
