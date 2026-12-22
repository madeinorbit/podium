import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  beginMachineUpdateMigrations,
  type MachineUpdateAdapter,
  MachineUpdateExecutor,
  machineUpdateJournalPath,
  machineUpdateMigrationsPath,
  readAppliedUpdateMigrations,
  readMachineUpdateJournal,
} from './machine-update'
import { openDatabase } from './sqlite'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const adapter: MachineUpdateAdapter = {
  runningVersion: () => '2.0.0',
  runningDigest: () => 'new',
  prepare: async () => ({ digest: 'new', releaseHadMigrations: true }),
  activate: async () => {},
  restart: async () => 'handover-pending',
  discard: async () => {},
}
async function fixture() {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'podium-migration-journal-'))
  roots.push(runtimeDir)
  const executor = new MachineUpdateExecutor({ runtimeDir, adapter, report: () => {} })
  await executor.accept({
    type: 'updateGrant',
    grantId: 'grant-one',
    issuedAt: 1,
    target: { version: '2.0.0', critical: false, artifacts: {} },
  })
  return { runtimeDir, executor }
}

describe('machine update migration journal', () => {
  it('exposes fresh server receipts in an already-running executor and persists them on transition', async () => {
    const { runtimeDir, executor } = await fixture()
    expect(executor.snapshot()?.appliedMigrations).toEqual([])
    beginMachineUpdateMigrations(runtimeDir, 'grant-one', 'unused.db', ['migration-a'])([
      'migration-a',
    ])
    const expected = [{ id: 'migration-a', appliedAt: expect.any(Number) }]
    expect(executor.snapshot()?.appliedMigrations).toEqual(expected)
    await executor.confirmBoot(true)
    expect(
      JSON.parse(readFileSync(machineUpdateJournalPath(runtimeDir), 'utf8')).appliedMigrations,
    ).toEqual(expected)
    expect(readMachineUpdateJournal(runtimeDir)?.appliedMigrations).toEqual(expected)
    expect(
      new MachineUpdateExecutor({ runtimeDir, adapter, report: () => {} }).snapshot()
        ?.appliedMigrations,
    ).toEqual(expected)
  })

  it('keeps migration receipts per grant, including across later grants and restarts', async () => {
    const { runtimeDir, executor } = await fixture()
    beginMachineUpdateMigrations(runtimeDir, 'grant-one', 'unused.db', ['migration-a'])([
      'migration-a',
    ])
    await executor.confirmBoot(true)
    await executor.accept({
      type: 'updateGrant',
      grantId: 'grant-two',
      issuedAt: 2,
      target: { version: '2.0.0', critical: false, artifacts: {} },
    })
    expect(executor.snapshot()?.appliedMigrations).toEqual([])
    expect(readMachineUpdateJournal(runtimeDir)?.appliedMigrations).toEqual([])
    expect(readAppliedUpdateMigrations(runtimeDir, 'grant-one').map((m) => m.id)).toEqual([
      'migration-a',
    ])
  })

  it('retains earlier batches and timestamps without duplicating migration IDs', async () => {
    const { runtimeDir } = await fixture()
    beginMachineUpdateMigrations(runtimeDir, 'grant-one', 'unused.db', ['migration-a'])([
      'migration-a',
    ])
    const first = readAppliedUpdateMigrations(runtimeDir, 'grant-one')[0]
    beginMachineUpdateMigrations(runtimeDir, 'grant-one', 'unused.db', [
      'migration-a',
      'migration-b',
    ])(['migration-a', 'migration-b'])
    expect(readAppliedUpdateMigrations(runtimeDir, 'grant-one')).toEqual([
      first,
      { id: 'migration-b', appliedAt: expect.any(Number) },
    ])
  })

  it('defaults older journals to empty execution when no receipt exists', async () => {
    const { runtimeDir } = await fixture()
    const journal = JSON.parse(readFileSync(machineUpdateJournalPath(runtimeDir), 'utf8'))
    delete journal.appliedMigrations
    writeFileSync(machineUpdateJournalPath(runtimeDir), JSON.stringify(journal))
    expect(readMachineUpdateJournal(runtimeDir)?.appliedMigrations).toEqual([])
  })

  it('retains a checkpointed applied list if the server receipt file is lost', async () => {
    const { runtimeDir, executor } = await fixture()
    beginMachineUpdateMigrations(runtimeDir, 'grant-one', 'unused.db', ['migration-a'])([
      'migration-a',
    ])
    await executor.confirmBoot(true)
    rmSync(machineUpdateMigrationsPath(runtimeDir, 'grant-one'))
    expect(
      readMachineUpdateJournal(runtimeDir)?.appliedMigrations.map((entry) => entry.id),
    ).toEqual(['migration-a'])
    expect(executor.snapshot()?.appliedMigrations.map((entry) => entry.id)).toEqual(['migration-a'])
  })

  it('never treats a corrupt or mismatched receipt as empty execution', async () => {
    const { runtimeDir } = await fixture()
    beginMachineUpdateMigrations(runtimeDir, 'grant-one', 'unused.db', [])([])
    const path = machineUpdateMigrationsPath(runtimeDir, 'grant-one')
    writeFileSync(path, '{')
    expect(() => readMachineUpdateJournal(runtimeDir)).toThrow()
    writeFileSync(path, JSON.stringify({ grantId: 'another-grant', appliedMigrations: [] }))
    expect(() => readMachineUpdateJournal(runtimeDir)).toThrow(/grant mismatch/)
  })

  /** The server and the daemon each migrate their own database under one grant (POD-9188). */
  it('two databases under one grant never erase each other from the receipt', async () => {
    const { runtimeDir } = await fixture()
    const db = (name: string, applied: string[]) => {
      const path = join(runtimeDir, name)
      const sql = openDatabase(path)
      sql.exec('CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, name TEXT)')
      for (const id of applied)
        sql.prepare('INSERT INTO __drizzle_migrations (name) VALUES (?)').run(id)
      sql.close()
      return path
    }
    const ids = () =>
      readAppliedUpdateMigrations(runtimeDir, 'grant-one')
        .map((m) => m.id)
        .sort()

    // Overlapping, and the server's fails: the daemon's stays recorded.
    const server = beginMachineUpdateMigrations(runtimeDir, 'grant-one', db('a.db', []), ['s-1'])
    const daemon = beginMachineUpdateMigrations(runtimeDir, 'grant-one', db('b.db', []), ['d-1'])
    daemon(['d-1'])
    server([])
    expect(ids()).toEqual(['d-1'])

    // Overlapping, and the server dies between its COMMIT and its receipt: its ledger speaks.
    beginMachineUpdateMigrations(runtimeDir, 'grant-one', db('c.db', ['s-2']), ['s-2'])
    beginMachineUpdateMigrations(runtimeDir, 'grant-one', db('d.db', []), ['d-2'])(['d-2'])
    expect(ids()).toEqual(['d-1', 'd-2', 's-2'])
  })

  it('snapshots cannot mutate the executor checkpoint', async () => {
    const { runtimeDir, executor } = await fixture()
    beginMachineUpdateMigrations(runtimeDir, 'grant-one', 'unused.db', ['migration-a'])([
      'migration-a',
    ])
    await executor.confirmBoot(true)
    const snapshot = executor.snapshot()!
    snapshot.appliedMigrations[0]!.id = 'tampered'
    expect(executor.snapshot()?.appliedMigrations[0]?.id).toBe('migration-a')
  })

  it('contains opaque grant IDs inside the receipt directory', async () => {
    const { runtimeDir } = await fixture()
    expect(dirname(machineUpdateMigrationsPath(runtimeDir, '../../elsewhere'))).toBe(
      join(runtimeDir, 'machine-update-migrations'),
    )
  })
})

describe('a stuck verdict after a refused rollback (POD-7877)', () => {
  /**
   * The 0.3.1 -> 0.4.0 lab run: the successor parent missed its health gate
   * after migrations ran, the outgoing parent could not roll back, reported
   * `stuck / rollback-refused-migrations` against the old version and respawned
   * its children from the install directory, which held the target. That
   * verdict was replayed on every reconnect while the machine ran the target.
   */
  async function stuckAfterRefusedRollback(reasonCode = 'rollback-refused-migrations') {
    const { runtimeDir } = await fixture()
    const journal = JSON.parse(readFileSync(machineUpdateJournalPath(runtimeDir), 'utf8'))
    writeFileSync(
      machineUpdateJournalPath(runtimeDir),
      JSON.stringify({
        ...journal,
        phase: 'stuck',
        reasonCode,
        reportedVersion: '1.0.0',
        detail: 'rollback unavailable: schema migrations already applied',
        prepared: { digest: 'new', releaseHadMigrations: true },
      }),
    )
    return runtimeDir
  }
  function executorOn(runtimeDir: string, running: { version: string; digest: string }) {
    const reports: { state: string; version: string; reasonCode?: string }[] = []
    const executor = new MachineUpdateExecutor({
      runtimeDir,
      adapter: {
        ...adapter,
        runningVersion: () => running.version,
        runningDigest: () => running.digest,
      },
      report: (status) => reports.push(status),
    })
    return { executor, reports }
  }

  it('becomes current once this parent boots healthy on exactly the authorized artifact', async () => {
    const runtimeDir = await stuckAfterRefusedRollback()
    const { executor, reports } = executorOn(runtimeDir, { version: '2.0.0', digest: 'new' })
    await executor.confirmBoot(true)
    expect(readMachineUpdateJournal(runtimeDir)).toMatchObject({
      phase: 'current',
      reasonCode: 'update-current',
      reportedVersion: '2.0.0',
    })
    expect(reports.at(-1)).toMatchObject({
      state: 'current',
      version: '2.0.0',
      reasonCode: 'update-current',
    })
  })

  it('stays stuck on another artifact, an unhealthy boot, or a failure that is not a refused rollback', async () => {
    const wrongDigest = await stuckAfterRefusedRollback()
    await executorOn(wrongDigest, { version: '2.0.0', digest: 'other' }).executor.confirmBoot(true)
    expect(readMachineUpdateJournal(wrongDigest)?.phase).toBe('stuck')

    const oldVersion = await stuckAfterRefusedRollback()
    await executorOn(oldVersion, { version: '1.0.0', digest: 'old' }).executor.confirmBoot(true)
    expect(readMachineUpdateJournal(oldVersion)?.phase).toBe('stuck')

    const unhealthy = await stuckAfterRefusedRollback()
    await executorOn(unhealthy, { version: '2.0.0', digest: 'new' }).executor.confirmBoot(false)
    expect(readMachineUpdateJournal(unhealthy)?.phase).toBe('stuck')

    const otherFailure = await stuckAfterRefusedRollback('successor-wrong-artifact')
    await executorOn(otherFailure, { version: '2.0.0', digest: 'new' }).executor.confirmBoot(true)
    expect(readMachineUpdateJournal(otherFailure)?.phase).toBe('stuck')
  })
})
