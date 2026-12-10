import { createLogger } from '@podium/logger'
import type { AgentKind } from '@podium/model'
import { type ConversationDeltaWire, createActiveRefresh } from './active-refresh'
import type { DaemonReports } from './db'
import type { ConversationPageWire } from './discovery-jobs'
import { countWorker, timeTask } from './loop-attribution'
import type { DiscoveryWorkerClient } from './worker-client'

const log = createLogger('daemon:discovery')

export const DEFAULT_DISCOVERY_SCAN_INTERVAL_MS = 15_000

export interface DiscoveryLoop {
  /** Event-driven refresh: a live transcript tail appended to this path. */
  markConversationDirty(path: string): void
  /** Start the delta loop, independently of the link. */
  start(): void
  stop(): void
}

/**
 * The daemon's conversation-discovery pump. The /proc-free scan runs on the
 * worker thread (which owns discovery.db exclusively), so neither the periodic
 * safety-net tick, epoch restatement, nor the tail-driven active refresh
 * ever touches the interactive daemon loop.
 */
export function createDiscoveryLoop(opts: {
  workerClient: DiscoveryWorkerClient
  reports: DaemonReports
  homeDir?: string | undefined
  cachePath?: string | undefined
  /** More conversation roots per harness, read at every scan: Podium's homes. */
  extraRoots?: () => Partial<Record<AgentKind, string[]>>
  /** False disables the background delta loop. Epoch restatement remains available. */
  background: boolean
  intervalMs: number
}): DiscoveryLoop {
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  // Coalesce overlapping scans: a safety-net tick that fires while a worker job is still
  // in flight shares the one result.
  let inFlight: Promise<ConversationDeltaWire> | undefined

  const published = new WeakSet<ConversationDeltaWire>()

  // The worker already reduces a scan to changes. No second copy of its index lives here.
  const publishConversations = (delta: ConversationDeltaWire): void => {
    if (published.has(delta)) return
    published.add(delta)
    const diagnostics = opts.reports.kinds.conversationScanDiagnostics
    const diagnosticsChanged =
      JSON.stringify(diagnostics.values()[0]?.diagnostics ?? []) !==
      JSON.stringify(delta.diagnostics)
    if (delta.changed.length === 0 && delta.removed.length === 0 && !diagnosticsChanged) return
    countWorker()
    timeTask(`publishConv(${delta.changed.length})`, () =>
      opts.reports.store.reports.transaction(() => {
        for (const conversation of delta.changed)
          opts.reports.kinds.foundConversation.set(conversation)
        for (const id of delta.removed) opts.reports.kinds.foundConversation.remove(id, { id })
        if (diagnosticsChanged) diagnostics.set({ diagnostics: delta.diagnostics })
      }),
    )
  }

  // Event-driven active conversation-index refresh: a transcript tail marks its
  // file dirty and the worker re-summarizes JUST that file (coalesced, ~1s)
  // instead of waiting for the next periodic scan. The paths-flush runs the SAME
  // `indexRefresh` worker job (off the interactive loop) scoped to the dirty
  // files; it shares kind `'indexRefresh'` with the periodic/full scans, so the
  // worker client may coalesce it onto an in-flight scan and return a superset —
  // still a correct upsert (see createActiveRefresh's note). Failures are loud.
  const rootsInput = (): { extraRoots?: Partial<Record<AgentKind, string[]>> } => {
    const extraRoots = opts.extraRoots?.()
    return extraRoots && Object.keys(extraRoots).length > 0 ? { extraRoots } : {}
  }
  const activeRefresh = createActiveRefresh({
    runPathsRefresh: (paths) =>
      opts.workerClient.runJob('indexRefresh', {
        paths,
        ...rootsInput(),
        ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
        ...(opts.cachePath ? { cachePath: opts.cachePath } : {}),
      }) as Promise<ConversationDeltaWire>,
    publish: publishConversations,
    onError: (err) => log.warn('active index refresh failed', { err }),
  })

  const input = () => ({
    ...rootsInput(),
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
    ...(opts.cachePath ? { cachePath: opts.cachePath } : {}),
  })

  // A new epoch reads one page per worker call, never the whole set on this thread.
  const failedScan = (err: unknown): ConversationDeltaWire => ({
    changed: [],
    removed: [],
    diagnostics: [{ severity: 'error', message: err instanceof Error ? err.message : String(err) }],
  })

  opts.reports.setFoundConversationSource(async function* () {
    try {
      let page = (await opts.workerClient.runJob(
        'indexRefresh',
        {
          ...input(),
          full: true,
          pageSize: 250,
        },
        undefined,
        false,
      )) as ConversationPageWire
      // A full scan may also discover removals and changed diagnostics. Its values are stored
      // by the paged report mechanism; publishing them here would store each one twice.
      publishConversations({ changed: [], removed: page.removed, diagnostics: page.diagnostics })
      while (true) {
        yield page.changed
        if (!page.next) break
        page = (await opts.workerClient.runJob(
          'indexPage',
          {
            ...page.next,
            pageSize: 250,
          },
          undefined,
          false,
        )) as ConversationPageWire
      }
    } catch (err) {
      publishConversations(failedScan(err))
      throw err
    }
  })

  const runDiscoveryDelta = (): Promise<ConversationDeltaWire> => {
    if (inFlight) return inFlight
    inFlight = (async () => {
      try {
        return (await opts.workerClient.runJob('indexRefresh', input())) as ConversationDeltaWire
      } catch (err) {
        return failedScan(err)
      } finally {
        inFlight = undefined
      }
    })()
    return inFlight
  }
  const refreshAndPublishConversations = async (): Promise<void> => {
    publishConversations(await runDiscoveryDelta())
  }

  const scheduleScan = (): void => {
    if (!running) return
    timer = setTimeout(() => {
      void refreshAndPublishConversations().finally(scheduleScan)
    }, opts.intervalMs)
    timer.unref?.()
  }

  return {
    markConversationDirty: (path) => activeRefresh.markConversationDirty(path),
    start(): void {
      if (!opts.background || running) return
      running = true
      void refreshAndPublishConversations()
      scheduleScan()
    },
    stop(): void {
      running = false
      if (timer) clearTimeout(timer)
      timer = undefined
      activeRefresh.stop()
    },
  }
}
