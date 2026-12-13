import {
  ConversationDiscoveryCache,
  scanAgentConversationsCached,
  summarizePaths,
} from '@podium/harness'
import type {
  AgentKind,
  ConversationDiagnosticWire,
  ConversationDiscoveryWire,
} from '@podium/model'
import { diagnosticToWire, summaryToWire } from './conversation-wire.js'
import {
  attributeMemory,
  type MemoryAttribution,
  type SessionProcessHint,
  snapshotProcesses,
} from './memory-breakdown'

export interface MemoryBreakdownJobInput {
  sessions: SessionProcessHint[]
  roots: string[]
  selfPid: number
  procRoot?: string
}

/** Pure: the /proc walk + attribution, runnable on a worker thread or inline. */
export function runMemoryBreakdownJob(input: MemoryBreakdownJobInput): MemoryAttribution {
  return attributeMemory(
    snapshotProcesses(input.procRoot ?? '/proc'),
    input.sessions,
    input.roots,
    { selfPid: input.selfPid },
  )
}

export interface IndexRefreshJobInput {
  homeDir?: string
  /** More conversation roots per harness: Podium's homes (credential management §10). */
  extraRoots?: Partial<Record<AgentKind, string[]>>
  cachePath?: string
  /**
   * Targeted rescan: when set, re-summarize ONLY these transcript file paths (the
   * daemon's event-driven active refresh, fired off a LOADED session's transcript
   * tail). A paths-flush returns just those summaries as `changed` and NEVER prunes
   * (`removed` is always empty) — see `summarizePaths`. `full` is ignored in this mode.
   */
  paths?: string[]
  /** Full set for a new report epoch; the worker returns it one page at a time. */
  full?: boolean
  pageSize?: number
}

/**
 * Open the worker's discovery cache for the home its scans walk, resolved the
 * way the scanner resolves it. The cache starts cold when that home differs from
 * the one it was filled under, so a discovery.db copied or restored from another
 * home never reports that home's conversations as removed [POD-4628].
 */
export function openIndexCache(input: IndexRefreshJobInput): ConversationDiscoveryCache {
  return new ConversationDiscoveryCache(input.cachePath, {
    scanHome: input.homeDir ?? process.env.HOME ?? process.cwd(),
  })
}

/**
 * Worker-side conversation discovery: runs one incremental scan against a
 * caller-owned cache, and maps either the full list or the cache delta to wire
 * types. With `full` unset it returns just what moved (`changed`/`removed`) so
 * callers forward a delta, not the full list; with `full: true` it returns the
 * entire current conversation list as `changed` so a snapshot upserts everything.
 *
 * The `cache` is injected (not opened per call) so the long-lived worker can hold
 * ONE cache across the periodic `indexRefresh` ticks — opening a fresh
 * `ConversationDiscoveryCache(cachePath)` here each pass would leak a SQLite
 * connection (and re-run migrate()) on every tick of a long-running daemon.
 */
export async function runIndexRefreshJob(
  input: IndexRefreshJobInput,
  cache: ConversationDiscoveryCache,
): Promise<{
  changed: ConversationDiscoveryWire[]
  removed: string[]
  diagnostics: ConversationDiagnosticWire[]
}> {
  // Paths-mode: a targeted refresh of just the dirty files (no prune). We run the
  // SAME full provider listing filtered to those paths rather than a bare per-file
  // summarize, so per-provider listing state (e.g. codex's sibling-derived
  // title/parent metadata) is preserved instead of summarized out of context.
  const result =
    input.paths && input.paths.length > 0
      ? await summarizePaths(input.paths, {
          cache,
          ...(input.extraRoots ? { extraRoots: input.extraRoots } : {}),
          ...(input.homeDir ? { homeDir: input.homeDir } : {}),
        })
      : await scanAgentConversationsCached({
          cache,
          ...(input.extraRoots ? { extraRoots: input.extraRoots } : {}),
          ...(input.homeDir ? { homeDir: input.homeDir } : {}),
        })
  // Paths-mode is always a delta of the dirty files (`full` is ignored); otherwise
  // `full` snapshot → the entire current list (repopulates a cold server index even
  // off a warm cache), and unset → just the cache-miss delta.
  const inPathsMode = Boolean(input.paths && input.paths.length > 0)
  return {
    changed: (!inPathsMode && input.full ? result.conversations : result.changed).map(
      summaryToWire,
    ),
    removed: result.removed,
    diagnostics: result.diagnostics.map(diagnosticToWire),
  }
}

/** Only a page crosses the worker boundary. The snapshot stays on its owning thread. */
export interface ConversationPageWire {
  changed: ConversationDiscoveryWire[]
  removed: string[]
  diagnostics: ConversationDiagnosticWire[]
  next?: { snapshot: string; offset: number }
}

export interface ConversationPageInput {
  snapshot: string
  offset: number
  pageSize: number
}

/** One epoch restatement at a time; ordinary delta scans do not replace its snapshot. */
export class ConversationPages {
  private snapshot?: { id: string; rows: ConversationDiscoveryWire[] }

  first(id: string, delta: ConversationPageWire, pageSize: number): ConversationPageWire {
    this.snapshot = { id, rows: delta.changed }
    return {
      ...this.next({ snapshot: id, offset: 0, pageSize }),
      removed: delta.removed,
      diagnostics: delta.diagnostics,
    }
  }

  next(input: ConversationPageInput): ConversationPageWire {
    const snapshot = this.snapshot
    if (!snapshot || snapshot.id !== input.snapshot) throw new Error('discovery snapshot expired')
    const size = Math.max(1, Math.min(500, input.pageSize))
    const end = input.offset + size
    const changed = snapshot.rows.slice(input.offset, end)
    const next = end < snapshot.rows.length ? { snapshot: snapshot.id, offset: end } : undefined
    if (!next) this.snapshot = undefined
    return { changed, removed: [], diagnostics: [], ...(next ? { next } : {}) }
  }
}
