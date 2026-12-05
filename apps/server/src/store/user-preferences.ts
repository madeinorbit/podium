// workspace-scoped (POD-6959)
/**
 * PERSONAL PREFERENCES AT REST, KEYED BY USER (POD-1213).
 *
 * The twenty-four `preferences-personal` leaves used to be members of the
 * instance-wide `meta['settings']` JSON blob, which is served whole to every
 * authenticated client — so one person's role choices, sidebar order,
 * autoContinue dismissal, ntfy topic and Telegram chat id were readable by every
 * other person. `20260731040000_personal-preference-store` lifted them here and
 * removed them there.
 *
 * ---------------------------------------------------------------------------
 * EVERY READ TAKES A USER. THERE IS NO METHOD THAT DOES NOT.
 * ---------------------------------------------------------------------------
 *
 * No `all()`, no `getEveryone()`, no `Record<UserId, …>`. The leak this replaces
 * was not a missing filter at one call site — it was a bulk accessor whose result
 * something then serialized, and a repository that offers one invites the same
 * shape back one layer down. `ServerSecretsRepository` declines a
 * `getAllAsBlob()` for the same reason and says so in its own header.
 *
 * The one exception is {@link keysFor}-style enumeration WITHIN a user, which is
 * still scoped to a user. A caller that wants two people's preferences must ask
 * twice, and will be visible doing it.
 *
 * ---------------------------------------------------------------------------
 * WHICH KEYS ARE ADMISSIBLE IS THE MODEL'S ANSWER, NOT THIS FILE'S
 * ---------------------------------------------------------------------------
 *
 * {@link UserPreferencesRepository.set} refuses a key that
 * `settingsPathsInTier('personal-preference')` does not classify. That is
 * POD-418's DERIVED table — the same one the command contracts admit paths from
 * — so a leaf added to `PersonalPreferences` becomes writable here on the same
 * commit, and an instance-tier or secret path can never acquire a per-user row
 * that would then shadow the singleton it belongs on. A hand-written key list
 * here would be the second list this programme exists to end.
 *
 * ---------------------------------------------------------------------------
 * VALUES ARE JSON TEXT, ABSENCE IS THE ROW BEING ABSENT
 * ---------------------------------------------------------------------------
 *
 * The column holds the leaf's JSON encoding, so `true` stays a boolean and
 * `sidebar.repoOrder` stays an array. There is no "unset" value: {@link clear}
 * DELETEs, and an absent row means "this person has never set it", which is what
 * lets the resolver fall back to the instance blob without having to
 * distinguish a stored default from a choice.
 */

import {
  settingsPathsInTier,
  USER_PREFERENCE_LEAVES,
  type UserId,
  type UserPreferencesWire,
} from '@podium/model'
import { asc, eq, sql } from 'drizzle-orm'
import { captureWrite } from '../sync/capture-pg'
import type {
  StoreTables,
  TransactionRunner,
  WorkspaceDb,
  WorkspaceQueries,
} from './executor/sync-drizzle'
import { inWorkspace, param, prepared, WORKSPACE } from './executor/sync-drizzle'

/** The admissible keys, derived once. A `Set` for the membership test only — the
 *  ORDER and the CONTENT are the classification's, never this module's. */
const PERSONAL_PREFERENCE_KEYS: ReadonlySet<string> = new Set(
  settingsPathsInTier('personal-preference'),
)

/** Is this dotted path a personal preference? Exported because the settings
 *  service partitions an incoming blob write by the same question, and two
 *  answers to "is this key personal" is how a leaf ends up written to both
 *  homes. */
export const isPersonalPreferenceKey = (key: string): boolean => PERSONAL_PREFERENCE_KEYS.has(key)

// Every query this repository runs, prepared once per store [POD-6147].

const preferencesOfUser = prepared((db, t) =>
  db
    .select({ key: t.userPreferences.key, value: t.userPreferences.value })
    .from(t.userPreferences)
    .where(
      inWorkspace(
        t.userPreferences,
        eq(t.userPreferences.userId, param(t.userPreferences.userId, 'userId')),
      ),
    )
    .prepare(),
)

const onePreference = (t: StoreTables) =>
  inWorkspace(
    t.userPreferences,
    eq(t.userPreferences.userId, param(t.userPreferences.userId, 'userId')),
    eq(t.userPreferences.key, param(t.userPreferences.key, 'key')),
  )

const preferenceValue = prepared((db, t) =>
  db
    .select({ value: t.userPreferences.value })
    .from(t.userPreferences)
    .where(onePreference(t))
    .prepare(),
)

const preferencePlaceholders = {
  userId: sql.placeholder('userId'),
  key: sql.placeholder('key'),
  value: sql.placeholder('value'),
  updatedAt: sql.placeholder('updatedAt'),
}

const upsertPreference = prepared((db, t) =>
  captureWrite(
    db
      .insert(t.userPreferences)
      .values({ workspaceId: WORKSPACE, ...preferencePlaceholders })
      .onConflictDoUpdate({
        target: [t.userPreferences.workspaceId, t.userPreferences.userId, t.userPreferences.key],
        // The key columns equal the conflict target's, so the set names only the rest:
        // Postgres change capture refuses an upsert that assigns its key (POD-6983).
        set: { value: preferencePlaceholders.value, updatedAt: preferencePlaceholders.updatedAt },
      }),
  ).prepare(),
)

const deletePreference = prepared((db, t) =>
  captureWrite(db.delete(t.userPreferences).where(onePreference(t))).prepare(),
)

const preferenceKeysOfUser = prepared((db, t) =>
  db
    .select({ key: t.userPreferences.key })
    .from(t.userPreferences)
    .where(
      inWorkspace(
        t.userPreferences,
        eq(t.userPreferences.userId, param(t.userPreferences.userId, 'userId')),
      ),
    )
    .orderBy(asc(t.userPreferences.key))
    .prepare(),
)

// Every person's preference rows: the `userPreferences` kind's full truth for
// the boot reconcile (POD-6673).
const allPreferenceRows = prepared((db, t) =>
  db
    .select({
      userId: t.userPreferences.userId,
      key: t.userPreferences.key,
      value: t.userPreferences.value,
    })
    .from(t.userPreferences)
    .where(inWorkspace(t.userPreferences))
    .prepare(),
)

/** A leaf's stored JSON as the record carries it; undefined when it is not a
 *  record leaf or does not parse as one (treated as never set, as `getFor`). */
function leafValue(key: string, raw: string): unknown {
  const schema = USER_PREFERENCE_LEAVES.get(key)
  if (schema === undefined) return undefined
  try {
    const parsed = schema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

export class UserPreferencesRepository {
  private readonly scope: WorkspaceDb
  protected readonly createOrJoinTransaction: TransactionRunner

  /** `written` runs after every preference write: the settings repository's
   *  per-operation resolution is invalidated by it (POD-6218). */
  constructor(
    queries: WorkspaceQueries,
    private readonly written: () => void = () => {},
  ) {
    this.scope = queries.db
    this.createOrJoinTransaction = queries.createOrJoinTransaction
  }

  /** The query builder, resolved on every access so B1 changes this line and nothing else
   *  [POD-3221 spec rule 34a]. */
  protected get db(): WorkspaceDb {
    return this.scope
  }

  /**
   * One person's stored preferences, as `path → parsed JSON value`.
   *
   * Rows this build cannot parse are SKIPPED rather than thrown on: a corrupt
   * row must not make a user's whole settings screen fail to load, which is the
   * posture `SettingsRepository.getSettings` already takes for a corrupt blob.
   * The skipped path then resolves to its fallback, which is the same answer as
   * "never set".
   */
  async getFor(userId: UserId): Promise<Map<string, unknown>> {
    const rows = await preferencesOfUser(this.db).all({ userId })
    const out = new Map<string, unknown>()
    for (const row of rows) {
      if (!isPersonalPreferenceKey(row.key)) continue
      try {
        out.set(row.key, JSON.parse(row.value))
      } catch {
        // Unparseable row: treated as absent. See above.
      }
    }
    return out
  }

  /** One person's value for one path, or `undefined` when they have never set
   *  it. `undefined` is the ABSENCE answer and is never a stored value — the
   *  column is NOT NULL and holds JSON, so a stored `null` reads back as `null`. */
  async get(userId: UserId, key: string): Promise<unknown> {
    if (!isPersonalPreferenceKey(key)) return undefined
    const row = await preferenceValue(this.db).get({ userId, key })
    if (!row) return undefined
    try {
      return JSON.parse(row.value)
    } catch {
      return undefined
    }
  }

  /**
   * Write one person's value for one personal preference path.
   *
   * THROWS on a key the classification does not put in this tier. A silent
   * ignore would make a mis-tiered write look identical to a successful one at
   * every call site — the failure mode where a green save button and a lost
   * write are indistinguishable — and a permissive write would let an
   * instance-tier path grow a per-user row that shadows the singleton.
   */
  async set(userId: UserId, key: string, value: unknown, updatedAt: string): Promise<void> {
    if (!isPersonalPreferenceKey(key)) {
      throw new Error(
        `'${key}' is not a personal preference (POD-418 classification), so it has no per-user row`,
      )
    }
    // An optional leaf being unset is absence, never a JSON null. This also
    // clears an earlier choice when a whole-settings save omits that leaf.
    if (value === undefined) {
      await this.clear(userId, key)
      return
    }
    // `INSERT OR REPLACE` -> `onConflictDoUpdate` on the composite primary key.
    // One uniqueness constraint on this table and all four columns named, so the
    // forms agree (POD-3403). Undefined values were handled as absence above.
    const values = {
      userId,
      key,
      value: JSON.stringify(value),
      updatedAt,
    }
    await upsertPreference(this.db).run(values)
    this.written()
  }

  /** Forget one person's choice for one path — it resolves to the fallback
   *  again. A DELETE rather than a written default, so "never chosen" and "chose
   *  the value that happens to be the default" stay distinguishable. */
  async clear(userId: UserId, key: string): Promise<void> {
    await deletePreference(this.db).run({ userId, key })
    this.written()
  }

  /**
   * One person's `userPreferences` record (POD-6673): their chosen leaves,
   * flat by path. A leaf never chosen is absent.
   */
  async recordFor(userId: UserId): Promise<UserPreferencesWire> {
    const rows = await preferencesOfUser(this.db).all({ userId })
    const record: Record<string, unknown> = { userId }
    for (const row of rows) {
      const value = leafValue(row.key, row.value)
      if (value !== undefined) record[row.key] = value
    }
    return record as UserPreferencesWire
  }

  /** Every person's record that holds a choice, for the boot reconcile. The
   *  one cross-user read here, and boot-only. */
  async allRecordsForBootReconcile(): Promise<UserPreferencesWire[]> {
    const byUser = new Map<UserId, Record<string, unknown>>()
    for (const row of await allPreferenceRows(this.db).all()) {
      const value = leafValue(row.key, row.value)
      if (value === undefined) continue
      let record = byUser.get(row.userId)
      if (record === undefined) {
        record = { userId: row.userId }
        byUser.set(row.userId, record)
      }
      record[row.key] = value
    }
    return [...byUser.values()] as UserPreferencesWire[]
  }

  /** Every path this person has set. Scoped to one user like every other method
   *  here — see the file header on why there is no cross-user read. */
  async keysFor(userId: UserId): Promise<string[]> {
    const rows = await preferenceKeysOfUser(this.db).all({ userId })
    return rows.map((r) => r.key)
  }
}
