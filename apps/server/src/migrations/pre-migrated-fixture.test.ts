/**
 * The acceptance evidence for POD-523's pre-migrated store fixture.
 *
 * It lives under `src/migrations/` on purpose: that directory is opted out of the
 * fixture STRUCTURALLY, so this file starts on the real 54-step chain and can put
 * both arms — chain and clone — side by side in one process. The first test proves
 * that opt-out is real rather than asserted.
 */

import { createPrivateKey } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId } from '@podium/model'
import { parseInstallationIdentity } from '@podium/runtime/installation-identity'
import { openDatabase, openDatabaseFromImage, type SqlDatabase } from '@podium/runtime/sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../store'
import { installStoreDatabaseOpener, storeDatabaseOpenerInstalled } from '../store-database'
import { openTestStore } from '../test-support/open-test-store'
import {
  currentSchemaImage,
  FIXTURE_DISABLED_ENV,
  installPreMigratedStoreFixture,
  useRealMigrationChain,
  usesRealMigrationChain,
} from '../test-support/pre-migrated-store'
import { schemaCachePath, schemaFingerprint } from '../test-support/pre-migrated-store.build'
import { buildSchemaImage } from '../test-support/pre-migrated-store.image'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { appliedDrizzleNames, runDrizzleMigrations } from './index'

/** The A/B arm that disables the fixture has no image to compare against. */
const disabled = process.env[FIXTURE_DISABLED_ENV] !== undefined

/**
 * What a reader of a red board needs to know before they reach for a re-run. This is
 * the one assertion standing between a wrong image and a green gate, so its failure
 * has to name the conclusion rather than show two object dumps.
 */
const DISAGREEMENT =
  'THE CLONE AND THE MIGRATION CHAIN DISAGREE. Every ordinary apps/server test is ' +
  'running against a database that is not what the migrations build, so any suite ' +
  'that is green may be green against the wrong schema. This is not flaky and a ' +
  're-run will not clear it. Either a migration does something the page image does ' +
  'not carry, or the fixture is serving a stale image (POD-523).'

afterEach(() => useRealMigrationChain())

function raw(store: SessionStore): SqlDatabase {
  // @ts-expect-error private db — schema/migration assertions
  return store.db
}

/** Every object in the schema, as sqlite itself describes it. */
function schemaObjects(db: SqlDatabase): { type: string; name: string; sql: string | null }[] {
  return db
    .prepare(
      `SELECT type, name, sql FROM sqlite_master
         WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`,
    )
    .all() as { type: string; name: string; sql: string | null }[]
}

/** ISO-8601 instants written by the per-boot heals — two boots are two clocks. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/

/**
 * Branded ids minted by a migration — two builds are two mints (A2).
 *
 * The solo-user retirement gives the first member an ordinary `mem_` id, minted
 * when the migration is APPLIED, which is exactly what makes it an id rather
 * than a constant with a nicer prefix. So the cached image and a freshly built
 * one differ here by design, in the same way and for the same reason they differ
 * on a timestamp, and the comparison normalises it for the same reason: what
 * this test is asking is whether the clone IS the chain, not whether two mints
 * agree.
 */
const BRANDED_ID = /^[a-z]{2,4}_[0-9A-Za-z]{27}$/

/**
 * Every way vitest lets a case stop running without being deleted.
 *
 * Anchored patterns, not substrings: they must match a real call site at the start of
 * a line, so this list does not trip over its own text in the file it audits. Note
 * `.skipIf(` is deliberately NOT matched — that is the legitimate A/B arm, where
 * there is no fixture to compare against.
 *
 * Deliberately duplicated in the file this one audits rather than shared: a common
 * constant would be one edit that disarms both halves, which is the thing the mutual
 * audit exists to prevent.
 */
const DISABLERS = [
  /^\s*(?:it|test|describe)\.(?:skip|only|todo|fails)\s*\(/m,
  /^\s*x(?:it|describe)\s*\(/m,
]

/** Every row of every table, so migration DML is compared and not just DDL. */
function allRows(db: SqlDatabase): Record<string, unknown[]> {
  const tables = (
    db
      .prepare(
        `SELECT name FROM sqlite_master
           WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
      )
      .all() as { name: string }[]
  ).map((t) => t.name)
  const rows: Record<string, unknown[]> = {}
  for (const table of tables) {
    rows[table] = (db.prepare(`SELECT * FROM "${table}"`).all() as Record<string, unknown>[]).map(
      (row) =>
        Object.fromEntries(
          Object.entries(row).map(([column, value]) => {
            // These jobs are seeded independently by each writer boot. Validate
            // their clock readings; migration zeros and every other field
            // (including scope, payload, revision and attempt) still compare exactly.
            if (
              table === 'jobs' &&
              (row.kind === 'vault.rewrap' ||
                row.kind === 'secrets.seal' ||
                row.kind === 'usage.measure' ||
                row.kind === 'chat.copy-runtime-items' ||
                row.kind === 'chat.history-from-copy') &&
              (column === 'due_at' || column === 'created_at' || column === 'updated_at') &&
              value !== 0
            ) {
              // These boot jobs run immediately; preserve that deadline as well. A migration
              // seeds an immediate deadline as 0, while a fresh boot writes its clock instant.
              if (
                row.kind === 'secrets.seal' ||
                row.kind === 'usage.measure' ||
                row.kind === 'chat.copy-runtime-items' ||
                row.kind === 'chat.history-from-copy'
              ) {
                expect([0, row.created_at]).toContain(row.due_at)
                expect(row.updated_at).toBe(row.created_at)
              }
              expect(typeof value).toBe('number')
              expect(Number.isSafeInteger(value)).toBe(true)
              expect(value).toBeGreaterThan(0)
              expect(value).toBeLessThanOrEqual(Date.now())
              return [column, '<boot-job-instant>']
            }
            // Provisioning heals boot-job lanes on each independent boot. The
            // update timestamp is a clock reading, while a migration's zero
            // and every other job field must still compare exactly.
            if (
              table === 'jobs' &&
              row.kind === 'housekeeping.projector-lag' &&
              column === 'updated_at' &&
              value !== 0
            ) {
              expect(typeof value).toBe('number')
              expect(Number.isSafeInteger(value)).toBe(true)
              expect(value).toBeGreaterThan(0)
              expect(value).toBeLessThanOrEqual(Date.now())
              return [column, '<boot-job-updated-at>']
            }
            // Each independent boot mints its installation secrets. Validate
            // their shape before normalizing only generated identity values;
            // all other DML values and secret rows still compare byte for byte.
            // The fingerprint key is a workspace's own secret since POD-7013.
            if (
              table === 'workspace_secrets' &&
              column === 'value' &&
              row.key === 'settings.fingerprintKey'
            ) {
              expect(value).toMatch(/^[a-f0-9]{64}$/)
              return [column, '<generated-fingerprint-key>']
            }
            if (table === 'server_secrets' && column === 'value') {
              if (row.key === 'settings.fingerprintKey') {
                expect(value).toMatch(/^[a-f0-9]{64}$/)
                return [column, '<generated-fingerprint-key>']
              }
              if (row.key === 'installation.privateKey') {
                const key = createPrivateKey({
                  key: Buffer.from(String(value), 'base64'),
                  format: 'der',
                  type: 'pkcs8',
                })
                expect(key.asymmetricKeyType).toBe('ed25519')
                return [column, '<generated-installation-key>']
              }
            }
            // The tenant feed's identity is minted per database when no older
            // identity exists (tenant-sync-feed, POD-6253): shape, not value.
            if (table === 'sync_feed' && (column === 'feed_id' || column === 'epoch')) {
              expect(value).toMatch(
                new RegExp(`^${column === 'feed_id' ? 'feed' : 'epoch'}-[a-f0-9]{32}$`),
              )
              return [column, `<minted-${column}>`]
            }
            // Every boot of a fresh store finishes the legacy plaintext step and
            // stamps when (POD-7252): a wall-clock time, so shape, not value.
            if (
              table === 'meta' &&
              row.key === 'legacy-plaintext:compacted-at' &&
              column === 'value'
            ) {
              expect(value).toMatch(/^\d{13}$/)
              return [column, '<compacted-at>']
            }
            if (table === 'meta' && row.key === 'installation_identity' && column === 'value') {
              const metadata = JSON.parse(String(value))
              const secret = db
                .prepare('SELECT value FROM server_secrets WHERE key = ?')
                .get('installation.privateKey') as { value: string }
              const identity = parseInstallationIdentity(
                'migration fixture',
                JSON.stringify({ ...metadata, privateKey: secret.value }),
              )
              expect(identity.createdAt).toMatch(ISO_INSTANT)
              const createdAtMs = Date.parse(identity.createdAt)
              expect(Number.isFinite(createdAtMs)).toBe(true)
              expect(new Date(createdAtMs).toISOString()).toBe(identity.createdAt)
              return [
                column,
                JSON.stringify({
                  ...metadata,
                  installationId: '<minted-installation-id>',
                  publicKey: '<generated-public-key>',
                  createdAt: '<instant>',
                }),
              ]
            }
            return [
              column,
              typeof value !== 'string'
                ? value
                : ISO_INSTANT.test(value)
                  ? '<instant>'
                  : BRANDED_ID.test(value)
                    ? '<minted-id>'
                    : value,
            ]
          }),
        ),
    )
  }
  return rows
}

describe('migration suites keep the full 54-step path [POD-523]', () => {
  it('does not install the fixture for a file under src/migrations/', () => {
    // This very file. If the setupFile ever stopped honouring the structural
    // opt-out, every assertion below would be comparing the clone with itself.
    expect(storeDatabaseOpenerInstalled()).toBe(false)
  })

  it('applies schema migrations before import retirement on a fresh database', () => {
    const db = openDatabase(':memory:')
    db.exec('PRAGMA foreign_keys = OFF')
    const applied = runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)
    expect(applied).toEqual(
      DRIZZLE_MIGRATIONS.filter((m) => !m.sql.startsWith('-- after-local-identity-import')).map(
        (m) => m.name,
      ),
    )
    db.close()
  })

  it('opts out src/migrations/** structurally and keeps ordinary suites on the clone', () => {
    const root = '/repo/apps/server/src/'
    expect(usesRealMigrationChain(`${root}migrations/convergence.test.ts`)).toBe(true)
    expect(usesRealMigrationChain(`${root}migrations/nested/deep.test.ts`)).toBe(true)
    expect(usesRealMigrationChain(`${root}store.test.ts`)).toBe(false)
    expect(usesRealMigrationChain(`${root}modules/messages/service.test.ts`)).toBe(false)
    expect(usesRealMigrationChain(`${root}relay.test.ts`)).toBe(false)
    // Anything outside apps/server never gets the fixture at all.
    expect(usesRealMigrationChain('/repo/packages/sync/src/replica.test.ts')).toBe(true)
  })
})

describe.skipIf(disabled)('the clone is the chain [POD-523]', () => {
  it('reaches identical schema objects and rows', async () => {
    const chain = await openTestStore(':memory:', asMachineId('machine-under-test'))
    const fromChain = { schema: schemaObjects(raw(chain)), rows: allRows(raw(chain)) }
    await chain.close()

    installPreMigratedStoreFixture()
    const cloned = await openTestStore(':memory:', asMachineId('machine-under-test'))
    const fromClone = { schema: schemaObjects(raw(cloned)), rows: allRows(raw(cloned)) }
    await cloned.close()

    expect(fromClone.schema, DISAGREEMENT).toEqual(fromChain.schema)
    // Not just counts: the ten migrations carrying DML seed rows, and the per-boot
    // heals write more. Equality here is what makes "the clone is the chain" a
    // claim about the database rather than about its table list.
    expect(fromClone.rows, DISAGREEMENT).toEqual(fromChain.rows)
  })

  it('carries schema migrations and leaves import retirement pending', async () => {
    installPreMigratedStoreFixture()
    const store = await openTestStore(':memory:')
    expect([...appliedDrizzleNames(raw(store))].sort()).toEqual(
      DRIZZLE_MIGRATIONS.filter((m) => !m.sql.startsWith('-- after-local-identity-import'))
        .map((m) => m.name)
        .sort(),
    )
    await store.close()
  })

  it('seeds a fresh file database and leaves an existing one to the chain', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pod523-'))
    installPreMigratedStoreFixture()

    const fresh = join(dir, 'fresh.db')
    const seeded = await openTestStore(fresh)
    expect(appliedDrizzleNames(raw(seeded)).size).toBe(
      DRIZZLE_MIGRATIONS.filter((m) => !m.sql.startsWith('-- after-local-identity-import')).length,
    )
    await seeded.close()

    // A database the test built on purpose (here: one migration deep) must NOT be
    // overwritten — that is how the upgrade suites build their old schemas.
    const existing = join(dir, 'existing.db')
    const old = openDatabase(existing)
    old.exec('PRAGMA foreign_keys = OFF')
    runDrizzleMigrations(old, DRIZZLE_MIGRATIONS.slice(0, 1))
    old.close()
    const upgraded = await openTestStore(existing)
    // It advanced by its pending migrations rather than being replaced by the image.
    expect(appliedDrizzleNames(raw(upgraded)).size).toBe(
      DRIZZLE_MIGRATIONS.filter((m) => !m.sql.startsWith('-- after-local-identity-import')).length,
    )
    await upgraded.close()
  })
})

describe.skipIf(disabled)('state cannot cross test cases [POD-523]', () => {
  it('gives every store an independent database', async () => {
    installPreMigratedStoreFixture()
    const first = await openTestStore(':memory:')
    await first.repos.addRepo('/only-in-first', first.hostMachine!.id)
    const second = await openTestStore(':memory:')
    expect(await second.repos.listRepoPaths()).toEqual([])
    expect(await first.repos.listRepoPaths()).toEqual(['/only-in-first'])
    await first.close()
    await second.close()
  })

  it('never lets a write reach the shared image', async () => {
    installPreMigratedStoreFixture()
    const before = Buffer.from(currentSchemaImage()).toString('base64')
    const store = await openTestStore(':memory:')
    // Enough writing to force page allocation and growth, not just a header touch:
    // ~4 MB against an 816 KB image, straight at the connection.
    raw(store).exec('CREATE TABLE zz_growth (x TEXT)')
    const insert = raw(store).prepare('INSERT INTO zz_growth VALUES (?)')
    for (let i = 0; i < 20_000; i++) insert.run('x'.repeat(200))
    await store.repos.addRepo('/written', store.hostMachine!.id)
    await store.close()
    expect(Buffer.from(currentSchemaImage()).toString('base64')).toBe(before)
    // And the next clone still sees an empty database.
    const after = await openTestStore(':memory:')
    expect(await after.repos.listRepoPaths()).toEqual([])
    await after.close()
  })
})

describe.skipIf(disabled)('the clone invalidates automatically [POD-523]', () => {
  it('keys the cache on every migration name and sql', () => {
    const base = schemaFingerprint(DRIZZLE_MIGRATIONS)
    expect(schemaFingerprint([...DRIZZLE_MIGRATIONS])).toBe(base)

    const renamed = DRIZZLE_MIGRATIONS.map((m, i) =>
      i === 0 ? { ...m, name: `${m.name}-renamed` } : m,
    )
    expect(schemaFingerprint(renamed)).not.toBe(base)

    const edited = DRIZZLE_MIGRATIONS.map((m, i) =>
      i === 3
        ? { ...m, sql: `${m.sql}\n--> statement-breakpoint\nALTER TABLE repos ADD x TEXT;` }
        : m,
    )
    expect(schemaFingerprint(edited)).not.toBe(base)

    const added = [
      ...DRIZZLE_MIGRATIONS,
      { name: '29990101000000_hypothetical', sql: 'CREATE TABLE hypothetical (id TEXT);' },
    ]
    expect(schemaFingerprint(added)).not.toBe(base)

    // A different key is a different file — that is the whole invalidation story.
    expect(schemaCachePath(schemaFingerprint(edited))).not.toBe(schemaCachePath(base))
    expect(schemaCachePath(base)).toContain(base)
  })

  it('caches an image equivalent to one built from the live manifest right now', () => {
    const cached = schemaCachePath()
    expect(existsSync(cached)).toBe(true)
    // Not a byte comparison: sqlite's page layout is not required to be reproducible.
    // What must hold is that the cached database and one built from today's manifest
    // are the same database — same objects, same rows, same ledger.
    const fromCache = openDatabaseFromImage(readFileSync(cached))
    const fromManifest = openDatabaseFromImage(buildSchemaImage())
    expect(schemaObjects(fromCache)).toEqual(schemaObjects(fromManifest))
    expect(allRows(fromCache)).toEqual(allRows(fromManifest))
    fromCache.close()
    fromManifest.close()
  })
})

describe('the seam cannot reach production [POD-523]', () => {
  it('refuses to install an opener outside a test runner', () => {
    const { VITEST, NODE_ENV } = process.env
    delete process.env.VITEST
    delete process.env.NODE_ENV
    try {
      expect(() => installStoreDatabaseOpener(() => openDatabase(':memory:'))).toThrow(
        /test-only seam/,
      )
    } finally {
      if (VITEST !== undefined) process.env.VITEST = VITEST
      if (NODE_ENV !== undefined) process.env.NODE_ENV = NODE_ENV
    }
  })

  it.skipIf(disabled)('writes the image only where a test asked for a database', async () => {
    // Guards the file branch of the opener: it must never invent a path.
    const dir = mkdtempSync(join(tmpdir(), 'pod523-'))
    const decoy = join(dir, 'not-a-database.txt')
    writeFileSync(decoy, 'untouched')
    installPreMigratedStoreFixture()
    const store = await openTestStore(join(dir, 'db', 'podium.db'))
    await store.close()
    expect(readFileSync(decoy, 'utf8')).toBe('untouched')
  })
})

describe("the fixture's own guards stay armed [POD-523]", () => {
  /**
   * The other half of a MUTUAL audit: this file checks the wiring test, and the
   * wiring test checks this one. Neither can be quarantined without editing the
   * other, and they share neither a directory nor a name — so a sweep that retires
   * one by name-match leaves the other shouting.
   *
   * This exists because the clone-equals-chain proof above is load-bearing in a way
   * an ordinary test is not: skipped, nothing else notices that the whole default
   * gate is running against an unverified schema.
   */
  it('keeps the wiring guard active and unskipped', () => {
    const source = readFileSync(
      new URL('../pre-migrated-store-wiring.test.ts', import.meta.url),
      'utf8',
    )
    expect(source).toContain("it('is installed for an ordinary apps/server test file'")
    for (const disabler of DISABLERS) {
      expect(disabler.test(source), `the wiring guard has been disabled: ${disabler}`).toBe(false)
    }
  })
})
