/**
 * A FIXTURE'S SESSION ROW, AS THE FIXTURE SAYS IT (POD-8153). Test support only.
 *
 * Server code writes a session row whole once, at its creation (`insertSession`), and then
 * column by column (`updateColumns`). A fixture that seeds a row, or rewrites one it read
 * (`{ ...row, archived: true }`), states the whole row; this writes it as the whole-row upsert
 * this replaced did: a new row is inserted; an existing one gets every column the upsert set,
 * keeping the columns the upsert kept (the creation identity, and the first birth ref, login
 * shell and attribution once recorded). A tombstoned row cannot be rewritten (`updateColumns`
 * answers `absent`) and throws.
 */

import type { WriteScope } from '@podium/sync'
import type { SessionRow, SessionStore } from '../store'
import { type SessionColumnPatch, sessionColumnValues } from '../store/sessions'

/** Never rewritten once the row exists. */
const INSERT_ONLY = new Set(['id', 'ownerUserId', 'agentKind', 'createdAt', 'headless'])
/** Kept when the row already holds a value (the upsert's COALESCE). */
const FIRST_KEPT = new Set([
  'loginHarness',
  'refIssueId',
  'refLetter',
  'refDraft',
  'delegation',
  'createdByActorKind',
  'createdByActorId',
  'createdByOnBehalfOf',
])

export async function seedSessionRow(
  store: Pick<SessionStore, 'sessions'>,
  scope: WriteScope,
  row: SessionRow,
): Promise<void> {
  const stored = await store.sessions.getSession(row.id)
  if (stored === undefined) {
    await store.sessions.insertSession(scope, row)
    return
  }
  const values = sessionColumnValues(row) as Record<string, unknown>
  const current = sessionColumnValues({
    ...stored,
    ownerUserId: stored.ownerUserId ?? row.ownerUserId,
  }) as Record<string, unknown>
  const patch: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(values)) {
    if (INSERT_ONLY.has(key) || value === undefined) continue
    if (FIRST_KEPT.has(key) && current[key] !== null && current[key] !== undefined) continue
    patch[key] = value
  }
  const result = await store.sessions.updateColumns(scope, row.id, patch as SessionColumnPatch)
  if (result.kind !== 'updated')
    throw new Error(`seedSessionRow: ${row.id} answered ${result.kind}`)
}

/** {@link seedSessionRow} for each row, in order. */
export async function seedSessionRows(
  store: Pick<SessionStore, 'sessions'>,
  scope: WriteScope,
  rows: readonly SessionRow[],
): Promise<void> {
  for (const row of rows) await seedSessionRow(store, scope, row)
}
