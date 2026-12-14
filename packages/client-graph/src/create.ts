import { isExcluded } from '@podium/model/browser'
import { SideMap, SideSet } from '@podium/sync/side-state'
import { MobxPool, type PoolLazyOptions } from './pool'
import type { SliceIssue } from './shared/slice-types'
import type { LocalsSource, RowRecord, RowSource } from './shared/source'
import { worklistView } from './worklist/view-model'

export interface WorklistPoolHandle {
  readonly pool: MobxPool
  /** Present while the graph is prepared in bounded batches. */
  readonly startup?: {
    finish(): Promise<boolean>
    load?(
      rows: readonly { readonly kind: 'issue' | 'session'; readonly id: string }[],
    ): Promise<boolean>
    prioritize?(issueId: string): Promise<string | undefined>
    release?(): void
  }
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
  const positioned = (record: RowRecord): RowRecord =>
    record.sourcePosition === undefined &&
    source.bootstrapPosition &&
    (record.kind === 'issue' || record.kind === 'session')
      ? { ...record, sourcePosition: source.bootstrapPosition(record.kind, record.id) }
      : record
  const pool = new MobxPool(locals.get(), undefined, {
    ...loader,
    diagnostics: source.diagnostics,
    issueSessionFact: source.issueSessionFact,
    load: row,
    exitKind: source.exitKind?.bind(source),
    issueIdByRef: source.issueIdByRef?.bind(source),
    ...(source.loader === undefined ? {} : { loader: source.loader.bind(source) }),
  })
  const warmRows: RowRecord[] =
    startup && source.bootstrapRows
      ? startup.issueIds.flatMap((id) => {
          const value = row('issue', id)
          return value && !isExcluded(value as SliceIssue)
            ? [positioned({ kind: 'issue', id, value })]
            : []
        })
      : []
  let bootstrapping = startup !== undefined && source.bootstrapRows !== undefined
  let disposed = false
  let iterator: Iterator<RowRecord> | undefined
  let completion: Promise<boolean> | undefined
  let stopWaitingForDownload: (() => void) | undefined
  let generation = 0
  const newer = new SideSet<string>('pool.bootstrap.newer')
  /** Unpublished updates, not a row cache: early session admission must not
   * reorder the source's initial arrival positions. Readers use the pool. */
  const sessions = new SideMap<string, RowRecord>('pool.bootstrap.sessions')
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
        generation++
        // A scope replacement invalidates the queued seed. Keep only the
        // current viewport until its replacement has been ingested too.
        iterator?.return?.()
        const records = event.rows.map(positioned)
        iterator = records[Symbol.iterator]()
        newer.clear()
        sessions.clear()
        pool.apply({
          type: 'replace',
          rows: records.filter(
            (record) =>
              record.kind === 'repo' ||
              record.kind === 'machine' ||
              (record.kind === 'issue' && startup!.issueIds.includes(record.id)),
          ),
        })
        return
      }
      const immediate: RowRecord[] = []
      for (const update of event.rows) {
        const record = positioned(update)
        if (record.kind === 'session' && !pool.tables.session.has(record.id))
          sessions.set(record.id, record)
        else {
          newer.add(`${record.kind}:${record.id}`)
          immediate.push(record)
        }
      }
      if (immediate.length) pool.apply({ type: 'update', rows: immediate })
      return
    }
    pool.apply(event)
  })
  const offLocals = locals.subscribe((changed) => {
    if (selectionOwner === 'locals') worklistView(pool).applyLocals(locals.get(), changed)
  })
  return {
    pool,
    ...(bootstrapping
      ? {
          startup: {
            async prioritize(issueId): Promise<string | undefined> {
              if (disposed || !source.bootstrapRelated) return undefined
              const scope = source.bootstrapRelated(issueId)
              if (!scope) return undefined
              // Checkout facts are shared records, already cached on the device.
              // Navigation may need one before the background lane stream reaches it.
              pool.apply({ type: 'update', rows: source.snapshot('worktree') })
              return (await this.load!(scope.rows)) ? scope.rootId : undefined
            },
            async load(requested): Promise<boolean> {
              if (disposed) return false
              if (!bootstrapping) return true
              const loadingGeneration = generation
              let complete = true
              for (let at = 0; at < requested.length; at += 16) {
                if (disposed || generation !== loadingGeneration) return false
                if (!bootstrapping) return true
                const batch: RowRecord[] = []
                for (const { kind, id } of requested.slice(at, at + 16)) {
                  const value = row(kind, id)
                  if (value === undefined) {
                    complete = false
                    continue
                  }
                  const record = positioned({ kind, id, value })
                  if (kind === 'session') sessions.delete(id)
                  newer.add(`${kind}:${id}`)
                  batch.push(record)
                }
                if (batch.length) pool.apply({ type: 'update', rows: batch }, { bootstrap: true })
                if (at + 16 < requested.length) await startup!.yieldToHost()
              }
              return complete && !disposed && generation === loadingGeneration
            },
            finish(): Promise<boolean> {
              if (completion) return completion
              completion = Promise.resolve().then(async () => {
                if (disposed) return false
                // An empty device publishes its first download once. Keep the
                // bounded path until that replacement arrives instead of
                // finishing an empty cursor and ingesting the load all at once.
                const loader = source.loader?.()
                if (loader?.firstDownload) {
                  await new Promise<void>((resolve) => {
                    let stop: (() => void) | undefined
                    let settled = false
                    const finish = () => {
                      if (settled) return
                      settled = true
                      stop?.()
                      stopWaitingForDownload = undefined
                      resolve()
                    }
                    stopWaitingForDownload = finish
                    stop = loader.subscribe(() => {
                      if (!loader.firstDownload) finish()
                    })
                    if (settled) stop()
                    else if (!loader.firstDownload || disposed) finish()
                  })
                  if (disposed) return false
                  // The row source coalesces the replacement in a microtask.
                  await startup!.yieldToHost()
                  if (disposed) return false
                }
                iterator ??= source.bootstrapRows!()[Symbol.iterator]()
                while (!disposed) {
                  const readingGeneration = generation
                  const batch: RowRecord[] = []
                  let ended = false
                  for (let at = 0; at < 32; at++) {
                    const next = iterator.next()
                    if (next.done) {
                      ended = true
                      break
                    }
                    const current =
                      next.value.kind === 'session' ? sessions.get(next.value.id) : undefined
                    if (current) {
                      sessions.delete(next.value.id)
                      batch.push(positioned(current))
                    } else if (!newer.has(`${next.value.kind}:${next.value.id}`))
                      batch.push(positioned(next.value))
                  }
                  if (batch.length) pool.apply({ type: 'update', rows: batch }, { bootstrap: true })
                  if (ended) {
                    // New sessions arrive after the initial source order. Existing
                    // sessions already admitted above retain their original positions.
                    while (sessions.size && !disposed) {
                      const updates: RowRecord[] = []
                      for (const [id, record] of sessions) {
                        sessions.delete(id)
                        updates.push(record)
                        if (updates.length === 32) break
                      }
                      pool.apply({ type: 'update', rows: updates })
                      await startup!.yieldToHost()
                    }
                    if (disposed) return false
                    if (generation !== readingGeneration) continue
                    bootstrapping = false
                    iterator = undefined
                    newer.clear()
                    source.releaseBootstrap?.()
                    for (const finish of pool.queries.finishBootstrap()) {
                      if (disposed) return false
                      finish()
                      await startup!.yieldToHost()
                    }
                    return !disposed
                  }
                  await startup!.yieldToHost()
                }
                return false
              })
              return completion
            },
          },
        }
      : {}),
    dispose(): void {
      disposed = true
      stopWaitingForDownload?.()
      iterator?.return?.()
      iterator = undefined
      newer.clear()
      sessions.clear()
      source.releaseBootstrap?.()
      offRows()
      offLocals()
      pool.dispose()
    },
  }
}
