/** Append-only tables, guarded the same way on both database engines.
 * SQLite enforces a rule with its triggers; captureWrite applies the same refusal
 * when a Postgres UPDATE, DELETE or updating upsert is built. The engine also
 * guards direct audit SQL; settings events have restricted retention/purge deletes.
 */
export const GUARD_TEXT = {
  settingsAudit: 'settings audit events are immutable',
  // SQLite's conditional trigger for the audit retention boundary (POD-8457): recent
  // events stay until they expire or their workspace purge starts. It is not in
  // APPEND_ONLY because writeGuard cannot see a delete's WHERE condition; Postgres
  // enforces the same rules in its engine guard function.
  settingsAuditRetained: 'settings audit events are retained',
  lifecycle: 'workspace lifecycle events are immutable',
} as const

export interface AppendOnly {
  readonly update?: string
  readonly delete?: string
}

export const APPEND_ONLY: ReadonlyMap<string, AppendOnly> = new Map([
  ['settings_audit_events', { update: GUARD_TEXT.settingsAudit }],
  ['workspace_lifecycle_events', { update: GUARD_TEXT.lifecycle, delete: GUARD_TEXT.lifecycle }],
])
export const GUARDED_TABLES: ReadonlySet<string> = new Set(APPEND_ONLY.keys())
export const GUARD_TEXTS: ReadonlySet<string> = new Set(Object.values(GUARD_TEXT))

export interface WriteShape {
  readonly table: string
  readonly op: 'i' | 'u' | 'd'
  readonly upsert?: boolean
}

/** Refuse any write that could alter a guarded row. */
export function writeGuard(shape: WriteShape): void {
  const rule = APPEND_ONLY.get(shape.table)
  const refusal =
    shape.op === 'd'
      ? rule?.delete
      : shape.op === 'u' || shape.upsert === true
        ? rule?.update
        : undefined
  if (refusal !== undefined) throw new ImmutableReceiptError(refusal)
}

/** Guarded changes in rendered SQL, including definitions outside captureWrite. */
export function immutabilityViolations(writes: readonly WriteShape[]): string[] {
  const out: string[] = []
  for (const write of writes) {
    const rule = APPEND_ONLY.get(write.table)
    if (write.op === 'u' && rule?.update !== undefined) {
      out.push(`update ${write.table}: ${rule.update}`)
    } else if (write.op === 'd' && rule?.delete !== undefined) {
      out.push(`delete from ${write.table}: ${rule.delete}`)
    } else if (write.op === 'i' && write.upsert === true && rule?.update !== undefined) {
      out.push(`upsert into ${write.table}: ${rule.update}`)
    }
  }
  return out
}

/** Same error fields as SQLite's RAISE(ABORT) guard trigger. */
export class ImmutableReceiptError extends Error {
  override readonly name = 'SQLiteError'
  readonly code = 'SQLITE_CONSTRAINT_TRIGGER'
  readonly errno = 1811
  readonly byteOffset = -1
}
