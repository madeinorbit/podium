/**
 * THE SCHEMA WINDOW ON SQLITE, AND ITS PURE HALF (POD-8484, `./schema-window.ts`).
 *
 * Self-hosted SQLite keeps migrating at boot and keeps its downgrade guard, but refuses a
 * database whose schema floor is above the build's level by the same rule as the Postgres boot
 * check (`./pg/runner.test.ts` has the Postgres cases). The floor statement a contract migration
 * writes is the same text on both engines.
 */
import { openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { runDrizzleMigrations, schemaFloorOf } from './index'
import {
  BACKFILL_JOB_MARK,
  CONTRACT_MARK,
  floorAboveBuildMessage,
  migrationClass,
  SCHEMA_LEVEL,
  schemaFloorRaise,
} from './schema-window'

const open: SqlDatabase[] = []
afterEach(() => {
  for (const db of open.splice(0)) db.close()
})

function migrated(): SqlDatabase {
  const db = openDatabase(':memory:')
  open.push(db)
  runDrizzleMigrations(db, DRIZZLE_MIGRATIONS, { dbPath: ':memory:' })
  return db
}

describe('the schema floor on SQLite', () => {
  it('records the contract floor and reads a missing row as floor 0', () => {
    const db = migrated()
    // The cloud-machines rebuild is a contract migration at level 1. The
    // chain now writes that floor; only a table without a row reads as zero.
    expect(schemaFloorOf(db)).toBe(1)
    db.exec('DELETE FROM schema_floor')
    expect(schemaFloorOf(db)).toBe(0)
  })

  it('a contract raise sets it, never lowers it, and keeps one row', () => {
    const db = migrated()
    db.exec(schemaFloorRaise(SCHEMA_LEVEL + 1))
    expect(schemaFloorOf(db)).toBe(SCHEMA_LEVEL + 1)
    db.exec(schemaFloorRaise(SCHEMA_LEVEL))
    expect(schemaFloorOf(db)).toBe(SCHEMA_LEVEL + 1)
    expect(db.prepare('SELECT count(*) AS n FROM schema_floor').get()).toEqual({ n: 1 })
    expect(() => db.exec('INSERT INTO schema_floor (id, floor) VALUES (2, 1)')).toThrow()
  })

  it('a build at level L refuses a database whose floor is L+1, and a build at L+1 opens it', () => {
    const db = migrated()
    db.exec(schemaFloorRaise(SCHEMA_LEVEL + 1))
    expect(() =>
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS, { dbPath: ':memory:', level: SCHEMA_LEVEL }),
    ).toThrow(floorAboveBuildMessage(SCHEMA_LEVEL + 1, SCHEMA_LEVEL))
    expect(
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS, {
        dbPath: ':memory:',
        level: SCHEMA_LEVEL + 1,
      }),
    ).toEqual([])
  })

  it('a database at the floor of this build opens', () => {
    const db = migrated()
    db.exec(schemaFloorRaise(SCHEMA_LEVEL))
    expect(runDrizzleMigrations(db, DRIZZLE_MIGRATIONS, { dbPath: ':memory:' })).toEqual([])
  })
})

describe('the pure half', () => {
  it('reads a migration class from its own marks, as lines of their own', () => {
    expect(migrationClass('CREATE TABLE x (id int);')).toBe('expand')
    expect(migrationClass(`${CONTRACT_MARK}\nDROP TABLE x;`)).toBe('contract')
    expect(migrationClass(`  ${BACKFILL_JOB_MARK}  \nINSERT INTO jobs VALUES (1);`)).toBe(
      'backfill-job',
    )
    expect(migrationClass(`SELECT '${CONTRACT_MARK}';`)).toBe('expand')
  })

  it('writes the floor raise for a positive level only', () => {
    expect(schemaFloorRaise(3)).toBe(
      'INSERT INTO schema_floor (id, floor) VALUES (1, 3) ON CONFLICT (id) DO UPDATE SET floor = excluded.floor WHERE schema_floor.floor < excluded.floor;',
    )
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(() => schemaFloorRaise(bad)).toThrow()
  })
})
