import {
  asIssueId,
  type IssueId,
  isSortKey,
  type RepoId,
  SORT_KEY_COMPACT_LEN,
  sortKeyBetween,
  spreadSortKeys,
  type UserId,
} from '@podium/model'
import type { SessionStore } from '../../../store'
import { normalizeBlankIssueText } from '../blank-text'
import type { IssueWriter } from './types'

export interface SortScopeRow {
  id: IssueId
  seq: number
  sortKey: string | null
  createdAt: string
}

export function minSortKey(scope: readonly SortScopeRow[]): string | null {
  let min: string | null = null
  for (const r of scope) {
    const k = r.sortKey
    if (isSortKey(k) && (min === null || k < min)) min = k
  }
  return min
}

export function orderedSortRows<T extends SortScopeRow>(scope: readonly T[]): T[] {
  return [...scope].sort((a, b) => {
    const ka = isSortKey(a.sortKey) ? a.sortKey : null
    const kb = isSortKey(b.sortKey) ? b.sortKey : null
    if (ka !== null && kb !== null && ka !== kb) return ka < kb ? -1 : 1
    if (ka !== null && kb === null) return -1
    if (ka === null && kb !== null) return 1
    const dt = Date.parse(b.createdAt) - Date.parse(a.createdAt)
    if (dt) return dt
    if (a.seq !== b.seq) return b.seq - a.seq
    return a.id.localeCompare(b.id)
  })
}

export async function sortScopeRows(
  store: SessionStore,
  repoId: RepoId | null | undefined,
  parentId: string | null,
  opts: { includePinned: true } | { unpinnedFor: UserId },
): Promise<SortScopeRow[]> {
  return parentId
    ? await store.issues.sortScope({ parentId: asIssueId(parentId) })
    : repoId
      ? await store.issues.sortScope({
          repoId,
          ...('unpinnedFor' in opts ? { unpinnedFor: opts.unpinnedFor } : {}),
        })
      : []
}

/** Repair only the manual order, preserving revisions and activity times. */
export async function compactSortKeys(
  store: SessionStore,
  writer: IssueWriter,
  scope: readonly SortScopeRow[],
): Promise<void> {
  const ordered = orderedSortRows(scope)
  const keys = spreadSortKeys(ordered.length)
  const moving = ordered.flatMap((row, i) => {
    const next = keys[i]
    return next === undefined || row.sortKey === next ? [] : [{ id: row.id, next }]
  })
  if (moving.length === 0) return
  const full = await store.issues.getIssues(moving.map((m) => m.id))
  await writer.commit({
    write: async (scope) => {
      for (const { id, next } of moving) {
        const row = full.get(id)
        if (!row) continue
        const expectedRevision = row.revision ?? null
        row.sortKey = next
        normalizeBlankIssueText(row)
        await store.issues.upsertIssue(scope, row, { expectedRevision })
      }
    },
  })
}

/** A new task tops its owner's unpinned siblings; long keys are compacted first. */
export async function mintIssueSortKey(
  store: SessionStore,
  writer: IssueWriter,
  repoId: RepoId,
  parentId: string | null,
  assignee: UserId,
): Promise<string> {
  let min = minSortKey(await sortScopeRows(store, repoId, parentId, { unpinnedFor: assignee }))
  if (min !== null && min.length >= SORT_KEY_COMPACT_LEN) {
    await compactSortKeys(
      store,
      writer,
      await sortScopeRows(store, repoId, parentId, { includePinned: true }),
    )
    min = minSortKey(await sortScopeRows(store, repoId, parentId, { unpinnedFor: assignee }))
  }
  return sortKeyBetween(null, min)
}
