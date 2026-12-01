/**
 * THE UPDATE CHECK OF THE DAEMON'S DATABASE (POD-7690): the server database's three rules,
 * applied to `runtime/daemon.db` against a target's `schema.daemonMigrations`, with sentences
 * that name the daemon's database. A machine with no daemon database is checked exactly as
 * before.
 */
import {
  classifyUpdateFailureDetail,
  matchUpdateFailureToken,
  schemaRefusalNamesDaemonDatabase,
} from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import {
  createSchemaGate,
  refuseSchemaRegression,
  releaseCarriesNewMigrations,
} from './update-schema'

const X = '29990101000000_daemon-x'
const BASE = '20261201181034_baseline'

describe('the daemon database in the schema gate', () => {
  const gate = (daemonApplied: readonly string[] | undefined, serverApplied?: string[]) =>
    createSchemaGate({
      readApplied: () => serverApplied,
      readDaemonApplied: () => daemonApplied,
      currentVersion: '2.0.0',
    })

  it('refuses a target that does not declare an applied daemon migration: schema-advanced', () => {
    const refusal = gate([BASE, X])({
      version: '1.0.0',
      schema: { migrations: [], daemonMigrations: [BASE] },
    })
    expect(refusal).toContain('cannot converge: schema-advanced')
    expect(refusal).toContain("daemon database has applied migration '29990101000000_daemon-x'")
    expect(refusal).toContain('Nothing was fetched and nothing was swapped')
    expect(matchUpdateFailureToken(refusal)).toBe('schema-advanced')
    expect(classifyUpdateFailureDetail(refusal)).toBe('machine-schema-advanced')
    expect(schemaRefusalNamesDaemonDatabase(refusal)).toBe(true)
  })

  it('refuses it whichever direction the version moves: the ledger decides, not the number', () => {
    expect(
      gate([BASE, X])({ version: '3.0.0', schema: { migrations: [], daemonMigrations: [BASE] } }),
    ).toContain('schema-advanced')
  })

  it('admits a target that declares every applied daemon migration, forward or back', () => {
    for (const version of ['1.0.0', '3.0.0']) {
      expect(
        gate([BASE, X])({ version, schema: { migrations: [], daemonMigrations: [BASE, X] } }),
      ).toBeUndefined()
    }
  })

  it('without daemonMigrations: a forward move is allowed, a backward one is schema-unknown', () => {
    expect(gate([BASE, X])({ version: '3.0.0', schema: { migrations: [] } })).toBeUndefined()
    expect(gate([BASE, X])({ version: '3.0.0' })).toBeUndefined()
    const back = gate([BASE, X])({ version: '1.0.0', schema: { migrations: [] } })
    expect(back).toContain('cannot converge: schema-unknown')
    expect(back).toContain('daemon database migrations')
    expect(classifyUpdateFailureDetail(back)).toBe('machine-schema-unknown')
    expect(schemaRefusalNamesDaemonDatabase(back)).toBe(true)
    // An unordered version (a source build) is not provably newer either.
    expect(gate([BASE, X])({ version: 'dev+abc1234', schema: { migrations: [] } })).toContain(
      'schema-unknown',
    )
  })

  it('refuses an unreadable daemon ledger: schema-unreadable, naming the daemon database', () => {
    const refusal = createSchemaGate({
      readApplied: () => undefined,
      readDaemonApplied: () => {
        throw new Error('SQLITE_BUSY: database is locked')
      },
      currentVersion: '2.0.0',
    })({ version: '3.0.0' })
    expect(refusal).toContain('cannot converge: schema-unreadable')
    expect(refusal).toContain("this machine's daemon database could not be read")
    expect(classifyUpdateFailureDetail(refusal)).toBe('machine-schema-unreadable')
    expect(schemaRefusalNamesDaemonDatabase(refusal)).toBe(true)
  })

  it('does not check a machine with no daemon database for one, exactly as before', () => {
    const targets = [
      { version: '1.0.0' },
      { version: '1.0.0', schema: { migrations: [] } },
      { version: '1.0.0', schema: { migrations: ['0001_init'], daemonMigrations: [] } },
      { version: '3.0.0', schema: { migrations: ['0001_init'] } },
    ]
    for (const serverApplied of [undefined, [], ['0001_init'], ['0001_init', '0002_more']]) {
      const before = createSchemaGate({ readApplied: () => serverApplied, currentVersion: '2.0.0' })
      const now = gate(undefined, serverApplied)
      for (const target of targets) expect(now(target)).toBe(before(target))
    }
  })

  it("asks the server's database first, and its sentences are unchanged", () => {
    const refusal = gate(
      [BASE, X],
      ['0001_init', '0002_more'],
    )({
      version: '1.0.0',
      schema: { migrations: ['0001_init'], daemonMigrations: [BASE] },
    })
    expect(refusal).toContain("this machine's database has applied migration '0002_more'")
    expect(schemaRefusalNamesDaemonDatabase(refusal)).toBe(false)
    expect(
      refuseSchemaRegression({
        applied: ['0002_more'],
        targetDefines: [],
        currentVersion: '2.0.0',
        targetVersion: '1.0.0',
      }),
    ).not.toMatch(/daemon/)
  })
})

describe('releaseCarriesNewMigrations with the daemon database', () => {
  const declared = (migrations?: string[], daemonMigrations?: string[]) => ({
    schema: {
      ...(migrations ? { migrations } : {}),
      ...(daemonMigrations ? { daemonMigrations } : {}),
    },
  })

  it('is true when either chain brings a migration this machine has not applied', () => {
    expect(releaseCarriesNewMigrations(declared([], [BASE, X]), [], { applied: [BASE] })).toBe(true)
    expect(releaseCarriesNewMigrations(declared(['a'], [BASE]), [], { applied: [BASE] })).toBe(true)
  })

  it('is false when neither does, and unknown when the daemon chain is undeclared', () => {
    expect(releaseCarriesNewMigrations(declared([], [BASE]), [], { applied: [BASE] })).toBe(false)
    expect(releaseCarriesNewMigrations(declared([]), [], { applied: [BASE] })).toBeUndefined()
  })

  it('treats a machine with no daemon database as having nothing to strand', () => {
    expect(releaseCarriesNewMigrations(declared([]), [], { applied: undefined })).toBe(false)
    // And without the daemon argument, the server half alone, as before.
    expect(releaseCarriesNewMigrations(declared([]), [])).toBe(false)
    expect(releaseCarriesNewMigrations({}, [])).toBeUndefined()
  })
})
