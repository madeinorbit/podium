/**
 * `settings`: the settings the server sent this machine (POD-7689; POD-7667 design §3).
 *
 * The statements behind `apps/daemon/src/settings/`, which owns the behaviour: when to apply,
 * one apply at a time, what to report. This file only keeps the two rules a row must never
 * break, each in one transaction: a revision is stored only when it is newer than the stored
 * one, and an acted-on revision never moves backwards or past the stored revision.
 */
import { and, asc, eq, gt, lte } from 'drizzle-orm'
import { connectionOf, type DaemonDatabase } from './connection'
import { settings } from './schema'

/** One setting's identity. */
export interface DaemonSettingId {
  readonly scope: string
  readonly scopeId: string
  readonly key: string
}

/** One stored setting. `value` is the JSON text the server sent. */
export interface DaemonSettingRow extends DaemonSettingId {
  readonly revision: number
  readonly value: string
  readonly actedOnRevision: number
  readonly outcome: 'done' | 'refused' | null
  readonly reason: string | null
  readonly confirmedRevision: number
  readonly updatedAt: number
}

const byId = (id: DaemonSettingId) =>
  and(eq(settings.scope, id.scope), eq(settings.scopeId, id.scopeId), eq(settings.key, id.key))

const toRow = (row: typeof settings.$inferSelect): DaemonSettingRow => ({
  ...row,
  outcome: row.outcome === 'done' || row.outcome === 'refused' ? row.outcome : null,
})

/** One setting, or `undefined` when none is stored. */
export function readDaemonSetting(
  db: DaemonDatabase,
  id: DaemonSettingId,
): DaemonSettingRow | undefined {
  const row = connectionOf(db).orm.select().from(settings).where(byId(id)).get()
  return row ? toRow(row) : undefined
}

/** Every stored setting, in key order. A machine holds a handful per key, never history. */
export function listDaemonSettings(db: DaemonDatabase): DaemonSettingRow[] {
  return connectionOf(db)
    .orm.select()
    .from(settings)
    .orderBy(asc(settings.scope), asc(settings.scopeId), asc(settings.key))
    .all()
    .map(toRow)
}

/** Every setting whose stored revision is ahead of its acted-on revision. */
export function pendingDaemonSettings(db: DaemonDatabase): DaemonSettingRow[] {
  return connectionOf(db)
    .orm.select()
    .from(settings)
    .where(gt(settings.revision, settings.actedOnRevision))
    .orderBy(asc(settings.scope), asc(settings.scopeId), asc(settings.key))
    .all()
    .map(toRow)
}

/**
 * Store a value at `revision`, in one transaction, when it is newer than the stored revision.
 * Keeps the acted-on revision, outcome and confirmation of the row: they describe an older
 * revision until the new one is acted on. Returns whether it was stored.
 */
export function storeDaemonSetting(
  db: DaemonDatabase,
  setting: DaemonSettingId & { readonly revision: number; readonly value: string },
  nowMs: number,
): boolean {
  const { orm } = connectionOf(db)
  return db.transaction(() => {
    const stored = orm
      .select({ revision: settings.revision })
      .from(settings)
      .where(byId(setting))
      .get()
    if (stored && setting.revision <= stored.revision) return false
    if (stored) {
      orm
        .update(settings)
        .set({ revision: setting.revision, value: setting.value, updatedAt: nowMs })
        .where(byId(setting))
        .run()
    } else {
      orm
        .insert(settings)
        .values({
          scope: setting.scope,
          scopeId: setting.scopeId,
          key: setting.key,
          revision: setting.revision,
          value: setting.value,
          updatedAt: nowMs,
        })
        .run()
    }
    return true
  })
}

/**
 * Record what acting on `revision` came to, in one transaction. Refused, and nothing written,
 * when the row is gone, or `revision` is above the stored one or below the acted-on one: an
 * outcome never moves backwards. Equal to the acted-on revision is allowed, for a key whose
 * handler arrived after an earlier `unknown-key` refusal. Returns the row as written.
 */
export function recordDaemonSettingOutcome(
  db: DaemonDatabase,
  id: DaemonSettingId,
  outcome: {
    readonly revision: number
    readonly outcome: 'done' | 'refused'
    readonly reason?: string
  },
  nowMs: number,
): DaemonSettingRow | undefined {
  const { orm } = connectionOf(db)
  return db.transaction(() => {
    const stored = orm.select().from(settings).where(byId(id)).get()
    if (!stored) return undefined
    if (outcome.revision > stored.revision || outcome.revision < stored.actedOnRevision) {
      return undefined
    }
    orm
      .update(settings)
      .set({
        actedOnRevision: outcome.revision,
        outcome: outcome.outcome,
        reason: outcome.outcome === 'refused' ? (outcome.reason ?? null) : null,
        updatedAt: nowMs,
      })
      .where(byId(id))
      .run()
    const row = orm.select().from(settings).where(byId(id)).get()
    return row ? toRow(row) : undefined
  })
}

/** Remove a setting whose scope no longer exists. Returns whether a row was there. */
export function dropDaemonSetting(db: DaemonDatabase, id: DaemonSettingId): boolean {
  const { orm } = connectionOf(db)
  return db.transaction(() => {
    const stored = orm.select({ key: settings.key }).from(settings).where(byId(id)).get()
    if (!stored) return false
    orm.delete(settings).where(byId(id)).run()
    return true
  })
}

/**
 * Record what the server confirmed it stored, in one transaction. A confirmation above the
 * acted-on revision (it cannot be) or below the stored confirmation is ignored.
 */
export function confirmDaemonSettings(
  db: DaemonDatabase,
  confirmed: readonly (DaemonSettingId & { readonly actedOnRevision: number })[],
  nowMs: number,
): void {
  if (confirmed.length === 0) return
  const { orm } = connectionOf(db)
  db.transaction(() => {
    for (const entry of confirmed) {
      orm
        .update(settings)
        .set({ confirmedRevision: entry.actedOnRevision, updatedAt: nowMs })
        .where(
          and(
            byId(entry),
            lte(settings.confirmedRevision, entry.actedOnRevision),
            gt(settings.actedOnRevision, entry.actedOnRevision - 1),
          ),
        )
        .run()
    }
  })
}
