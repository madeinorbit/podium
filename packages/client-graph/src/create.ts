import { isExcluded } from '@podium/model/browser'
import { SideSet } from '@podium/sync/side-state'
import { MobxPool, type PoolLazyOptions } from './pool'
import type { LocalsSource, RowRecord, RowSource } from './shared/source'
import type { SliceIssue } from './shared/slice-types'
import { worklistView } from './worklist/view-model'

export interface WorklistPoolHandle {
  readonly pool: MobxPool
  /** Present only while a bounded warm viewport is published before the full graph. */
  readonly startup?: { finish(): Promise<boolean>; release?(): void }
  dispose(): void
}

export interface PoolStartup {
  readonly issueIds: readonly string[]
  readonly yieldToHost: () => Promise<void>
}

/** Follow the caller's row and local channels; the caller owns those channels. */
export function createWorklistPool(
  source: RowSource,
  locals: LocalsSource,
  loader: Omit<PoolLazyOptions, 'load' | 'issueIdByRef'> = {},
  selectionOwner: 'locals' | 'worklist' = 'locals',
  startup?: PoolStartup,
): WorklistPoolHandle {
  const row = source.row?.bind(source)
  if (row === undefined) {
    throw new Error(
      '[pool] the feed has no per-row read (RowSource.row): a lazy pool cannot answer an absent row',
    )
  }
  const pool = new MobxPool(locals.get(), undefined, {
    ...loader,
    diagnostics: source.diagnostics,
    issueSessionFact: source.issueSessionFact,
    load: row,
    exitKind: source.exitKind?.bind(source),
    issueIdByRef: source.issueIdByRef?.bind(source),
    ...(source.loader === undefined ? {} : { loader: source.loader.bind(source) }),
  })
  const warmRows: RowRecord[] = startup && source.bootstrapRows
    ? startup.issueIds.flatMap((id) => {
        const value = row('issue', id)
        return value && !isExcluded(value as SliceIssue) ? [{ kind: 'issue' as const, id, value }] : []
      })
    : []
  let bootstrapping = warmRows.length > 0
  let disposed = false
  let iterator: Iterator<RowRecord> | undefined
  let completion: Promise<boolean> | undefined
  const newer = new SideSet<string>('pool.bootstrap.newer')
  const initialRows = bootstrapping
    ? [...source.snapshot('repo'), ...source.snapshot('machine'), ...warmRows]
    : [
      ...source.snapshot('session'),
      ...source.snapshot('issue'),
      ...source.snapshot('worktree'),
      ...(source.companions?.() ?? []),
    ]
  pool.apply({ type: 'replace', rows: initialRows })
  const offRows = source.subscribe((event) => {
    if (bootstrapping) {
      if (event.type === 'replace') {
        // A scope replacement invalidates the queued seed. Keep only the
        // current viewport until its replacement has been ingested too.
        iterator?.return?.()
        iterator = event.rows[Symbol.iterator]()
        newer.clear()
        pool.apply({ type: 'replace', rows: event.rows.filter((record) =>
          record.kind === 'repo' || record.kind === 'machine' ||
          (record.kind === 'issue' && startup!.issueIds.includes(record.id)),
        ) })
        return
      }
      for (const record of event.rows) newer.add(`${record.kind}:${record.id}`)
    }
    pool.apply(event)
  })
  const offLocals = locals.subscribe((changed) => {
    if (selectionOwner === 'locals') worklistView(pool).applyLocals(locals.get(), changed)
  })
  return {
    pool,
    ...(bootstrapping ? { startup: {
      finish(): Promise<boolean> {
        return completion ??= (async () => {
        if (disposed) return false
        iterator ??= source.bootstrapRows!()[Symbol.iterator]()
        while (!disposed) {
          const batch: RowRecord[] = []
          let ended = false
          for (let at = 0; at < 32; at++) {
            const next = iterator.next()
            if (next.done) { ended = true; break }
            if (!newer.has(`${next.value.kind}:${next.value.id}`)) batch.push(next.value)
          }
          if (batch.length) pool.apply({ type: 'update', rows: batch })
          if (ended) {
            bootstrapping = false
            iterator = undefined
            newer.clear()
            return true
          }
          await startup!.yieldToHost()
        }
        return false
        })()
      },
    } } : {}),
    dispose(): void {
      disposed = true
      iterator?.return?.()
      iterator = undefined
      newer.clear()
      offRows()
      offLocals()
      pool.dispose()
    },
  }
}
