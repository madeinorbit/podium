/**
 * THE LIVE-UPGRADE CONTINUITY TEST for the personal-preference move (POD-1213).
 *
 * The migration copies twenty-four values out of a JSON blob into a
 * `(user_id, key)` table and then removes them from the blob. That is a backfill
 * followed by a delete — the POD-1076 shape, which shipped as three correctly
 * shaped EMPTY tables with no error and total silent loss, and the POD-419 shape
 * after it. The bar is therefore not "it does not error": it is that each
 * specific value is observed to ARRIVE, under the RIGHT KEY, WITH ITS JSON TYPE
 * INTACT, and to be GONE from where it was.
 *
 * ---------------------------------------------------------------------------
 * THE FIXTURE TRAPS THIS AVOIDS, NAMED
 * ---------------------------------------------------------------------------
 *
 * 1. A database with no `__drizzle_migrations` ledger is not an OLD database —
 *    it is one drizzle has never seen, so the migrator replays the baseline and
 *    the test silently exercises FIRST BOOT instead of an upgrade (POD-305).
 *    Every case rewinds a REAL database by applying the manifest up to but not
 *    including this migration, and asserts the ledger exists.
 * 2. A fixture of default values passes whether the migration lifted the blob's
 *    values or wrote the shape's defaults. EVERY seeded value below is
 *    DISTINCT and NON-DEFAULT, and every assertion is BY KEY AND VALUE — never a
 *    count. Eighteen of the twenty-four leaves are strings out of one blob, so a
 *    mis-keyed lift is invisible to every schema, NOT NULL and count check there
 *    is; the swapped-pair mutant has to fail on the pairwise comparison.
 * 3. A fixture with only personal keys would pass a migration that replaced the
 *    whole `meta['settings']` row. The blob carries INSTANCE-tier preferences
 *    too, and they are asserted to survive UNCHANGED and IN PLACE — this
 *    migration moves twenty-four leaves, not the blob.
 * 4. A string-only fixture cannot see the `->` vs `->>` distinction. Booleans and
 *    an array are seeded on purpose: `->>` would deliver `true` as the integer 1
 *    and `["a","b"]` as something `JSON.parse` cannot round-trip, and no count,
 *    schema or NOT NULL assertion would notice.
 *
 * NOT ASSERTED: that this migration is LAST. Siblings land migrations
 * concurrently, and pinning "last" makes a green test a function of merge order.
 */

import { firstAdminMemberId, primeFirstAdminMember, settingsPathsInTier } from '@podium/model'
import { earliestAdminMember } from '@podium/runtime/earliest-admin'
import { openDatabase } from '@podium/runtime/sqlite'
import { describe, expect, it } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { workspaceQueries } from '../store/executor/sync-drizzle'
import { UserPreferencesRepository } from '../store/user-preferences'
import { stageASeam } from '../test-support/stage-a-seam'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { runDrizzleMigrations } from './index'

const MIGRATION = 'personal-preference-store'

/**
 * The keys the migration's SQL spells out, transcribed. Asserted below to equal
 * POD-418's shipped classification — this is where the frozen-history literals
 * and the live vocabulary are tied together. Preferences introduced after this
 * one-shot migration are named separately below: they never existed in the old
 * blob and write directly to the per-user table from their first release.
 */
const LIFTED_KEYS = [
  'roles.coding.accountId',
  'roles.coding.model',
  'roles.coding.effort',
  'roles.coding.harness',
  'roles.coding.subagentModel',
  'roles.coding.subagentStrategy',
  'roles.coding.startScreen',
  'roles.coding.seedCliTheme',
  'roles.superagent.accountId',
  'roles.superagent.model',
  'roles.superagent.effort',
  'roles.superagent.harness',
  'roles.background.accountId',
  'roles.background.model',
  'roles.background.effort',
  'roles.background.harness',
  'sidebar.repoSort',
  'sidebar.repoOrder',
  'sidebar.groupByRepo',
  'autoContinue.enabled',
  'autoContinue.promptDismissed',
  'notifications.web',
  'notifications.ntfyTopic',
] as const

/** Added after the one-shot lift shipped. These keys never existed in the old
 * instance blob: from their first release writes route directly to the
 * per-user table, and absence for an upgraded user intentionally means the
 * personal default. Frozen migration SQL must not be rewritten. */
const POST_MIGRATION_PERSONAL_KEYS = [
  'credentialDefaults',
  // Credential management: the credential each role runs on.
  'roles.coding.credentialId',
  'roles.superagent.credentialId',
  'roles.background.credentialId',
  // POD-6881: which notice kinds are pushed; absent means the kind defaults.
  'notifications.email',
  'notifications.emailMuted',
  'notifications.notices.mention',
  'notifications.notices.credentialAttention',
  'notifications.notices.credentialShared',
  // POD-7281: push for Podium-installed harnesses that stopped updating.
  'notifications.notices.harnessInstalls',
  // POD-7765: push for a runtime projection that stopped (admins).
  'notifications.notices.serverHealth',
  // POD-8422: push for a Concertmaster's ask.
  'notifications.notices.concertmasterAsk',
  // POD-7528: a Concertmaster's activity labels.
  'concertmaster.activityLabels',
  // POD-7719: the person's time zone, as their browser reported it.
  'timeZone',
  // POD-7746: the person's memory switch and the memory section's budget.
  'memory.enabled',
  'memory.budgetTokens',
  // POD-9341: git in the person's sandboxes may use their machines' logins.
  'sandboxes.useMachineGitLogins',
  'sandboxes.bringAgentSetup',
  'sandboxes.sandbox',
] as const

/** Lifted by the frozen SQL but since removed from the live shape. A stored row
 * for one of these is harmless: `normalizeSettings` strips the unknown member
 * when the per-user overlay is resolved. */
const REMOVED_ROLE_KEYS = [
  'roles.superagent.accountId',
  'roles.superagent.model',
  'roles.superagent.effort',
  'roles.superagent.harness',
  'roles.superagent.credentialId',
] as const
const RETIRED_PERSONAL_KEYS = [
  'roles.coding.subagentStrategy',
  'sidebar.groupByRepo',
  ...REMOVED_ROLE_KEYS,
] as const

/**
 * DISTINCT per key, NON-DEFAULT, and recognisable in a failure message.
 *
 * Same-typed neighbours are given different values on purpose (`roles.*.model`,
 * `roles.*.effort`, the three account ids): a swap between two of them is the
 * mutant no schema assertion can see, and it is the one an operator would
 * experience as their superagent silently running the background role's model.
 */
const SEEDED: Readonly<Record<(typeof LIFTED_KEYS)[number], unknown>> = {
  'roles.coding.accountId': 'native:claude-code',
  'roles.coding.model': 'DISTINCT-coding-model',
  'roles.coding.effort': 'DISTINCT-coding-effort',
  'roles.coding.harness': 'claude',
  'roles.coding.subagentModel': 'DISTINCT-subagent-model',
  'roles.coding.subagentStrategy': 'podium',
  'roles.coding.startScreen': 'chat',
  'roles.coding.seedCliTheme': false,
  'roles.superagent.accountId': 'native:codex',
  'roles.superagent.model': 'DISTINCT-superagent-model',
  'roles.superagent.effort': 'DISTINCT-superagent-effort',
  'roles.superagent.harness': 'codex',
  'roles.background.accountId': 'managed:anthropic',
  'roles.background.model': 'DISTINCT-background-model',
  'roles.background.effort': 'DISTINCT-background-effort',
  'roles.background.harness': 'grok',
  'sidebar.repoSort': 'alphabetical',
  // An ARRAY. `->>` would flatten it; `->` keeps it parseable.
  'sidebar.repoOrder': ['/repo/DISTINCT-a', '/repo/DISTINCT-b'],
  'sidebar.groupByRepo': true,
  'autoContinue.enabled': true,
  'autoContinue.promptDismissed': false,
  // BOOLEAN beside boolean: a lift that wrote 0/1 integers passes a "the row
  // exists" check and fails `JSON.parse` round-tripping.
  'notifications.web': true,
  'notifications.ntfyTopic': 'DISTINCT-ntfy-topic',
}

/** INSTANCE-tier preferences, seeded beside the personal ones so "the migration
 *  replaced the row" is distinguishable from "the migration removed twenty-four
 *  members of it". Every one of these must survive untouched. */
const INSTANCE = {
  hibernation: { enabled: false, memoryPct: 73, maxIdleSessions: 7, idleMinutes: 11 },
  gitWorkflow: { defaultParentBranch: 'develop', mergeStyle: 'pr', autoRebaseBeforeMerge: false },
  issues: { assistantEnabled: false },
  steward: { enabled: false },
  experimental: { 'feature.someFlag': true },
}

type Db = ReturnType<typeof openDatabase>

/**
 * The manifest UP TO AND INCLUDING this migration.
 *
 * It used to be the whole manifest, and stopping here is A2's doing: the
 * solo-user retirement re-keys `'user:sole'` to a minted `mem_` id, so applying
 * everything would make this file assert the state of a LATER migration and
 * call it this one's. A migration test's subject is its own migration.
 */
const throughThisMigration = () => DRIZZLE_MIGRATIONS.slice(0, cutIndex() + 1)

const cutIndex = () => {
  const cut = DRIZZLE_MIGRATIONS.findIndex((m) => m.name.includes(MIGRATION))
  expect(cut).toBeGreaterThan(0)
  return cut
}

const tableExists = (db: Db, name: string): boolean =>
  db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !==
  undefined

/** The blob as it sits in `meta` RIGHT NOW — read raw, never through
 *  `normalizeSettings`, which would fill the defaults back in and make a removed
 *  key indistinguishable from one that was never touched. */
const rawBlob = (db: Db): Record<string, unknown> => {
  const row = db.prepare(`SELECT value FROM meta WHERE key = 'settings'`).get() as
    | { value: string }
    | undefined
  expect(row).toBeDefined()
  return JSON.parse((row as { value: string }).value)
}

/** The seeded preferences in the NESTED shape the legacy blob holds them in. */
function nestedBlob(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = { ...INSTANCE }
  for (const key of LIFTED_KEYS) {
    const segments = key.split('.')
    let node = out
    for (const segment of segments.slice(0, -1)) {
      node[segment] ??= {}
      node = node[segment] as Record<string, unknown>
    }
    node[segments[segments.length - 1] as string] = SEEDED[key]
  }
  return { ...out, ...overrides }
}

/** A real pre-migration database: every migration before this one applied, with
 *  a real drizzle ledger, and the pre-state asserted rather than assumed. */
function preMigrationDb(blob: unknown = nestedBlob()): Db {
  const db = openDatabase(':memory:')
  runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, cutIndex()))

  // THE PRE-STATE. If the table already existed, this test would be measuring a
  // database that had already been migrated.
  expect(tableExists(db, 'user_preferences')).toBe(false)
  // …and the ledger really is there, so the run below applies ONE migration
  // rather than replaying the baseline onto a virgin file.
  expect(tableExists(db, '__drizzle_migrations')).toBe(true)

  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
    'settings',
    JSON.stringify(blob),
  )
  return db
}

const migrated = (blob?: unknown): Db => {
  const db = blob === undefined ? preMigrationDb() : preMigrationDb(blob)
  runDrizzleMigrations(db, throughThisMigration())
  // The fixture's first admin is THIS database's, primed the way opening a test
  // store primes it — never whichever store the worker happened to open last.
  const admin = earliestAdminMember(db)
  if (admin) primeFirstAdminMember(admin)
  return db
}

/**
 * The live repository over a migrated fixture. It reads the current schema (its queries name
 * the workspace column, POD-7015), so the rest of the chain runs first. Later migrations
 * may retire preferences; one re-keys the solo user to a minted member, so the
 * first admin is primed again from the migrated members.
 */
const livePreferences = (db: Db): UserPreferencesRepository => {
  runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)
  const admin = earliestAdminMember(db)
  if (admin) primeFirstAdminMember(admin)
  return new UserPreferencesRepository(workspaceQueries(stageASeam(db), SELF_HOSTED_WORKSPACE_ID))
}

describe('the migration moves the keys the model classifies — no second list', () => {
  it('the literals the SQL spells out ARE POD-418’s shipped classification', () => {
    // The frozen-history literals plus the explicitly post-migration keys are
    // pinned to the live classification HERE and nowhere else.
    const retired: readonly string[] = RETIRED_PERSONAL_KEYS
    expect(
      [...LIFTED_KEYS, ...POST_MIGRATION_PERSONAL_KEYS].filter((k) => !retired.includes(k)).sort(),
    ).toEqual([...settingsPathsInTier('personal-preference')].sort())
    // Twenty-three, asserted, so a classification that collapsed to a handful
    // would not make this suite pass by checking almost nothing.
    expect(LIFTED_KEYS).toHaveLength(23)
  })

  it('the fixture can SEE a swap: every string is distinct, and sibling booleans differ', () => {
    // The non-vacuity guard for every assertion below. A fixture of identical or
    // default values makes a mis-keyed lift indistinguishable from a correct one.
    //
    // Strings carry the burden because seventeen of the twenty-three leaves are
    // strings and every one of them is a plausible swap partner. Booleans cannot
    // all differ — there are only two — so the property asserted for them is the
    // one that actually catches a swap: two booleans under the SAME parent hold
    // OPPOSITE values, and no other boolean shares a parent with one.
    const strings = LIFTED_KEYS.filter((k) => typeof SEEDED[k] === 'string').map((k) => SEEDED[k])
    expect(strings.length).toBe(17)
    expect(new Set(strings).size).toBe(strings.length)
    expect(SEEDED['autoContinue.enabled']).not.toBe(SEEDED['autoContinue.promptDismissed'])
    const booleans = LIFTED_KEYS.filter((k) => typeof SEEDED[k] === 'boolean')
    const parents = booleans.map((k) => k.split('.').slice(0, -1).join('.'))
    // `sidebar.groupByRepo`, `roles.coding.seedCliTheme` and `notifications.web`
    // are each the only boolean under their parent; the autoContinue pair is the
    // one that shares, and it is asserted opposite above.
    expect(parents.filter((p) => p === 'autoContinue')).toHaveLength(2)
    expect(new Set(parents).size).toBe(parents.length - 1)
  })
})

describe('the COPY happens, and lands under the right key with the right type', () => {
  it('carries every configured preference across BY KEY AND VALUE', () => {
    const db = migrated()
    const rows = db.prepare('SELECT key, value FROM user_preferences ORDER BY key').all() as {
      key: string
      value: string
    }[]

    // Pairwise, not by count and not by set-of-values: two same-typed strings
    // swapped between keys satisfies every count assertion and every NOT NULL
    // constraint, and leaves the operator's superagent running the background
    // role's model. This is the assertion the swap mutant has to fail.
    expect(Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)]))).toEqual(SEEDED)
  })

  it('keeps JSON TYPES — booleans are booleans and the array is an array', async () => {
    // The `->` vs `->>` property, asserted as types rather than as values so it
    // cannot pass on a stringified `"true"`.
    const prefs = livePreferences(migrated())
    expect(await prefs.get(firstAdminMemberId(), 'autoContinue.enabled')).toBe(true)
    expect(await prefs.get(firstAdminMemberId(), 'notifications.web')).toBe(true)
    expect(await prefs.get(firstAdminMemberId(), 'autoContinue.promptDismissed')).toBe(false)
    expect(await prefs.get(firstAdminMemberId(), 'roles.coding.seedCliTheme')).toBe(false)
    expect(await prefs.get(firstAdminMemberId(), 'sidebar.repoOrder')).toEqual([
      '/repo/DISTINCT-a',
      '/repo/DISTINCT-b',
    ])
  })

  it('gives every row the FIRST ADMIN as its owner — backfilled, not dropped', () => {
    const db = migrated()
    const owners = db.prepare('SELECT DISTINCT user_id FROM user_preferences').all() as {
      user_id: string
    }[]
    expect(owners).toEqual([{ user_id: 'user:sole' }])
    // The migration's frozen literal and the shipped constant are the same id.
    // Asserted here rather than by importing it into the SQL, so a rename is
    // CAUGHT rather than silently followed.
    expect(owners[0]?.user_id).toBe(firstAdminMemberId())
  })

  it('stamps a write time the blob never had', () => {
    const db = migrated()
    const rows = db.prepare('SELECT updated_at FROM user_preferences').all() as {
      updated_at: string
    }[]
    expect(rows).toHaveLength(LIFTED_KEYS.length)
    // ISO-8601 with a Z, matching every other timestamp column — `datetime('now')`
    // would write the space-separated form that string comparison sorts wrongly.
    for (const row of rows) expect(row.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/)
  })

  it('a path the blob never held becomes NO ROW, not a null one', () => {
    // Absence is the row being absent — the property that lets the resolver fall
    // back to the blob without having to distinguish a stored default from a
    // choice. A blob written by an older build simply has fewer rows.
    const db = migrated({ ...INSTANCE, sidebar: { repoSort: 'alphabetical' } })
    const keys = (
      db.prepare('SELECT key FROM user_preferences ORDER BY key').all() as { key: string }[]
    ).map((r) => r.key)
    expect(keys).toEqual(['sidebar.repoSort'])
  })

  it('an EMPTY STRING is a real preference and DOES become a row', async () => {
    // Unlike POD-419's secrets, where `''` meant "not configured": an empty ntfy
    // topic means "mobile push off", which is a choice this person made.
    const db = migrated(nestedBlob({ notifications: { ntfyTopic: '', web: true } }))
    const prefs = livePreferences(db)
    expect(await prefs.get(firstAdminMemberId(), 'notifications.ntfyTopic')).toBe('')
  })

  it('survives a corrupt blob instead of wedging boot', () => {
    const db = openDatabase(':memory:')
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, cutIndex()))
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
      'settings',
      'not json at all',
    )
    expect(() => runDrizzleMigrations(db, throughThisMigration())).not.toThrow()
    expect(db.prepare('SELECT COUNT(*) AS n FROM user_preferences').get()).toEqual({ n: 0 })
  })
})

describe('the CLEAR happens, and takes exactly the personal leaves', () => {
  it('removes every personal MEMBER from the blob — the key is gone, not blanked', () => {
    const blob = rawBlob(migrated())
    // Gone, so nothing serves another user's value as a fallback: the leak is
    // closed AT REST, not filtered on the way out.
    expect(blob.roles).toEqual({ coding: {}, superagent: {}, background: {} })
    expect(blob.sidebar).toEqual({})
    expect(blob.autoContinue).toEqual({})
    expect(blob.notifications).toEqual({})
  })

  it('leaves every INSTANCE-tier preference exactly where it was', () => {
    // Twenty-four leaves moved, not the blob. A migration that took the whole
    // `settings` row — or one path too many — fails here.
    const blob = rawBlob(migrated())
    expect(blob.hibernation).toEqual(INSTANCE.hibernation)
    expect(blob.gitWorkflow).toEqual(INSTANCE.gitWorkflow)
    expect(blob.issues).toEqual(INSTANCE.issues)
    expect(blob.steward).toEqual(INSTANCE.steward)
    expect(blob.experimental).toEqual(INSTANCE.experimental)
  })

  it('every value that left the blob is present in the table — nothing is dropped in transit', async () => {
    // The COPY-BEFORE-CLEAR property stated as one assertion over both halves:
    // for each key, gone from the blob AND present in the table with its value.
    // Deleting the INSERT..SELECT leaves the DDL, the CLEAR and three green
    // structural checks — and fails this.
    const db = migrated()
    // The blob as this migration left it, read before the later migrations move it.
    const blob = rawBlob(db)
    // Pin the original copy before any subsequent migration can retire a preference.
    for (const key of LIFTED_KEYS) {
      const row = db.prepare('SELECT value FROM user_preferences WHERE key = ?').get(key) as {
        value: string
      }
      expect(JSON.parse(row.value), `${key} arrived at the original boundary`).toEqual(SEEDED[key])
    }
    const prefs = livePreferences(db)
    const retired: readonly string[] = RETIRED_PERSONAL_KEYS
    for (const key of LIFTED_KEYS) {
      const segments = key.split('.')
      let cursor: unknown = blob
      for (const segment of segments) {
        cursor = (cursor as Record<string, unknown> | undefined)?.[segment]
      }
      expect(cursor, `${key} should be gone from the blob`).toBeUndefined()
      expect(
        await prefs.get(firstAdminMemberId(), key),
        `${key} should be in user_preferences`,
      ).toEqual(retired.includes(key) ? undefined : SEEDED[key])
    }
  })
})
