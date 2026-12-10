import type { ConversationDiagnosticWire, ConversationDiscoveryWire } from '@podium/model'

/** The shape `runIndexRefreshJob` returns (mapped to wire types by the worker). */
export type ConversationDeltaWire = {
  changed: ConversationDiscoveryWire[]
  removed: string[]
  diagnostics: ConversationDiagnosticWire[]
}

export type ActiveRefreshDeps = {
  /**
   * Run the worker's `indexRefresh` job for the given dirty paths. The daemon wires
   * this to `workerClient.runJob('indexRefresh', { paths, ...homeDir/cachePath })`.
   */
  runPathsRefresh: (paths: string[]) => Promise<ConversationDeltaWire>
  /** Store the resulting conversation delta as reports. */
  publish: (delta: ConversationDeltaWire) => void
  /** Loud on failure — active refresh must never fail silently. */
  onError: (err: unknown) => void
  /** Coalescing window; defaults to 1s. */
  windowMs?: number
}

export type ActiveRefresh = {
  /** Mark a transcript path dirty; schedules a coalesced flush within the window. */
  markConversationDirty: (path: string) => void
  /** Cancel any pending flush (called on shutdown). */
  stop: () => void
}

/**
 * Event-driven active conversation-index refresh.
 *
 * When a LOADED session's transcript tail fires (on every append) we mark that file
 * dirty and, after a short coalescing window, ask the worker to re-summarize JUST the
 * dirty files — instead of waiting up to 15s for the next periodic scan. Many appends
 * to one or several files within the window collapse into ONE `indexRefresh` job for
 * the UNION of dirty paths.
 *
 * On coalescing vs. the worker client: `DiscoveryWorkerClient` coalesces in-flight
 * jobs by KIND only, and the periodic delta and this paths-flush share kind
 * 'indexRefresh'. A paths-flush while a periodic scan runs resolves to that scan's result.
 * Epoch snapshots use a separate, uncoalesced request and page their result from the worker.
 * Publishing that superset is still correct (an upsert), and the index is eventually
 * consistent — the next dirty tick re-flushes anything the coalesced result missed.
 * We deliberately do NOT de-coalesce: no test demonstrates a real correctness gap,
 * and adding per-paths queuing would be complexity for no benefit.
 */
export function createActiveRefresh(deps: ActiveRefreshDeps): ActiveRefresh {
  const windowMs = deps.windowMs ?? 1_000
  const dirtyTranscriptPaths = new Set<string>()
  let dirtyFlushTimer: ReturnType<typeof setTimeout> | undefined

  const flushDirtyConversations = (): void => {
    dirtyFlushTimer = undefined
    if (dirtyTranscriptPaths.size === 0) return
    const paths = [...dirtyTranscriptPaths]
    dirtyTranscriptPaths.clear()
    void deps
      .runPathsRefresh(paths)
      .then((delta) => {
        deps.publish(delta)
      })
      .catch((err) => deps.onError(err))
  }

  const markConversationDirty = (path: string): void => {
    dirtyTranscriptPaths.add(path)
    if (!dirtyFlushTimer) {
      dirtyFlushTimer = setTimeout(flushDirtyConversations, windowMs)
      dirtyFlushTimer.unref?.()
    }
  }

  const stop = (): void => {
    if (dirtyFlushTimer) {
      clearTimeout(dirtyFlushTimer)
      dirtyFlushTimer = undefined
    }
    dirtyTranscriptPaths.clear()
  }

  return { markConversationDirty, stop }
}
