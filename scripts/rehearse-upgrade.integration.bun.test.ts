import { afterAll, describe, expect, it } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runDrizzleMigrations } from '../apps/server/src/migrations'
import { DRIZZLE_MIGRATIONS } from '../apps/server/src/migrations/drizzle-manifest.generated'
import { seedCustomerMembers } from '../apps/server/src/test-support/customer-upgrade-database'
import { hashPassword, verifyPasswordHash } from '../packages/runtime/src/auth-store'
import {
  identityShapes,
  serverReleaseMigrations,
  serverRows,
  writeIdentityShape,
} from '../packages/runtime/src/fixtures/customer-upgrade'
import oldestServerReleaseMigrations from '../packages/runtime/src/fixtures/customer-upgrade/server-oldest-release-migrations.json'
import {
  openInstallVaultSync,
  readWrappedInstallDataKey,
} from '../packages/runtime/src/install-vault'
import { openDatabase, type SqlDatabase } from '../packages/runtime/src/sqlite'
import { mintUpdateSigningKey } from '../packages/runtime/src/update-signing-key'
import {
  fileKeyProvider,
  isWorkspaceWrappedDataKey,
  readWrappedDataKey,
  resolveVaultKeyPath,
} from '../packages/runtime/src/vault-key'
import {
  copyRehearsalState,
  DEFAULT_BOOT_TIMEOUT_MS,
  rehearsalEnvironment,
  rehearse,
} from './rehearse-upgrade'

const root = mkdtempSync(join(tmpdir(), 'podium-rehearsal-test-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function ownership(db: SqlDatabase) {
  return {
    members: db
      .prepare('SELECT id, email, role, disabled_at, authz_generation FROM users ORDER BY id')
      .all(),
    sessions: db
      .prepare('SELECT id, owner_user_id, created_by_on_behalf_of FROM sessions ORDER BY id')
      .all(),
    tasks: db
      .prepare(
        'SELECT id, owner_user_id, created_by_on_behalf_of, assignee FROM issues ORDER BY id',
      )
      .all(),
    custody: db
      .prepare(
        "SELECT resource_id, grantee, owner FROM grants WHERE resource_kind = 'machine' AND custody = 1 ORDER BY resource_id",
      )
      .all(),
    machineKeys: db.prepare('SELECT id, token_hash, public_key FROM machines ORDER BY id').all(),
    providerKeys: db
      .prepare('SELECT id, owner_user_id, credential FROM accounts ORDER BY id')
      .all(),
    // Compare the credential and device identity across schema generations;
    // workspace placement is a separate post-upgrade invariant below.
    logins: db
      .prepare(`SELECT token_hash, user_id, created_at, expires_at,
      label, device_id, device_name, platform, last_seen_at, session_id
      FROM client_sessions ORDER BY token_hash`)
      .all(),
  }
}

/**
 * The one line the sign-in carry-over writes at its first start (POD-6751):
 * when the period ends and how many old sign-ins could still be carried.
 */
function carryOverLine(bootLog: string): { endsAt: string; oldSignIns: number } | undefined {
  for (const line of bootLog.split('\n')) {
    try {
      const record = JSON.parse(line)
      if (record.ns === 'server:sign-in-carry-over' && typeof record.endsAt === 'string')
        return { endsAt: record.endsAt, oldSignIns: record.oldSignIns }
    } catch {}
  }
  return undefined
}
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000

/**
 * Old keys a state directory from before the credential vault holds in plain
 * text (credential management plan Task 21), all obviously fake: the fixture's
 * `accounts` key, plus an `apiKeys.*` secret and the Linear secret.
 */
const OLD_KEYS = {
  'apiKeys.openai': 'FAKE-sk-openai-rehearsal-0201',
  'integrations.linearApiKey': 'FAKE-lin_api_rehearsal_0202',
} as const
const ACCOUNT_KEY = 'fixture-only-provider-key'

/** Every planted old value found in the database files of `dir` (`podium.db*`, snapshots included). */
function oldKeysIn(dir: string): string[] {
  const bytes = Buffer.concat(
    readdirSync(dir)
      .filter((name) => name.startsWith('podium.db'))
      .map((name) => readFileSync(join(dir, name))),
  )
  return [ACCOUNT_KEY, ...Object.values(OLD_KEYS)].filter((value) =>
    bytes.includes(Buffer.from(value, 'utf8')),
  )
}
const RETIRED_LABELS = ['upstream', 'server-transfer-claim']

describe('upgrade rehearsal', () => {
  it('snapshots committed WAL pages without copying credentials, backups or unrelated state', () => {
    const source = join(root, 'wal-source')
    mkdirSync(source)
    const db = openDatabase(join(source, 'podium.db'))
    try {
      db.exec(
        'PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE proof (id INTEGER PRIMARY KEY); INSERT INTO proof VALUES (42)',
      )
      writeFileSync(join(source, 'auth.json'), 'private-source-credential')
      writeFileSync(join(source, 'podium.db.backup-old'), 'old-backup')
      mkdirSync(join(source, 'transcripts'))
      writeFileSync(join(source, 'transcripts', 'private.txt'), 'private-transcript')
      const output = join(root, 'wal-copy')
      copyRehearsalState(source, output)
      expect(readdirSync(output)).toEqual(['podium.db'])
      const copy = openDatabase(join(output, 'podium.db'), { readOnly: true })
      try {
        expect(copy.prepare('SELECT id FROM proof').all()).toEqual([{ id: 42 }])
      } finally {
        copy.close()
      }
      expect(db.prepare('SELECT id FROM proof').all()).toEqual([{ id: 42 }])
    } finally {
      db.close()
    }
  })

  it('records a configurable timeout and child signal on failure', async () => {
    const source = join(root, 'timeout-source')
    mkdirSync(source)
    const db = openDatabase(join(source, 'podium.db'))
    db.exec('CREATE TABLE proof (id INTEGER PRIMARY KEY)')
    db.close()
    await expect(rehearse(source, join(root, 'timeout-copy'), { timeoutMs: 1 })).rejects.toThrow(
      'timedOut true',
    )
    const report = JSON.parse(readFileSync(join(root, 'timeout-copy', 'rehearsal.json'), 'utf8'))
    expect(report).toMatchObject({
      healthy: false,
      timedOut: true,
      timeoutMs: 1,
      exitCode: null,
      signal: 'SIGKILL',
    })
    expect(report.bootMs).toBeGreaterThanOrEqual(1)
    await expect(
      rehearse(source, join(root, 'invalid-timeout'), { timeoutMs: NaN }),
    ).rejects.toThrow('timeout')
  })

  it('upgrades Alice and Bob directly from the oldest supported server v0.1.0', async () => {
    const source = join(root, 'oldest-source')
    mkdirSync(source)
    const sourcePath = join(source, 'podium.db')
    const hashes = new Map(
      await Promise.all(
        ['Alice', 'Bob'].map(
          async (name) => [name, await hashPassword(`${name}-oldest-fixture-password`)] as const,
        ),
      ),
    )
    const db = openDatabase(sourcePath)
    try {
      const shipped = new Set(oldestServerReleaseMigrations.migrations)
      runDrizzleMigrations(
        db,
        DRIZZLE_MIGRATIONS.filter((m) => shipped.has(m.name)),
      )
      expect(db.prepare('SELECT id FROM users').all()).toEqual([{ id: 'user:sole' }])
      db.prepare("UPDATE users SET display_name = 'Alice' WHERE id = 'user:sole'").run()
      db.prepare(
        "INSERT INTO users (id, display_name, role, created_at) VALUES ('mem_upgrade_bob', 'Bob', 'member', '2026-08-21T12:00:00.000Z')",
      ).run()
      for (const [id, name] of [
        ['user:sole', 'Alice'],
        ['mem_upgrade_bob', 'Bob'],
      ] as const) {
        const hash = hashes.get(name)
        if (!hash) throw new Error('Missing fixture password hash')
        db.prepare(`INSERT INTO user_credentials (user_id, source, password_hash, updated_at)
          VALUES (?, 'per-user-scrypt', ?, '2026-08-21T12:00:00.000Z')
          ON CONFLICT(user_id) DO UPDATE SET source = excluded.source, password_hash = excluded.password_hash`).run(
          id,
          hash,
        )
      }
    } finally {
      db.close()
    }
    const before = createHash('sha256').update(readFileSync(sourcePath)).digest('hex')
    const output = await rehearse(source, join(root, 'oldest-copy'))
    expect(createHash('sha256').update(readFileSync(sourcePath)).digest('hex')).toBe(before)
    const identityRows = (database: ReturnType<typeof openDatabase>) =>
      Object.fromEntries(
        ['users', 'identity_user', 'identity_account', 'identity_membership'].map((table) => [
          table,
          database.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all(),
        ]),
      )
    let beforeRestart: ReturnType<typeof identityRows> | undefined
    const upgraded = openDatabase(join(output, 'state', 'podium.db'), { readOnly: true })
    try {
      const members = upgraded
        .prepare(`SELECT u.display_name AS name, m.status, a.password
        FROM identity_membership m JOIN users u ON u.id = m.member_id
        JOIN identity_account a ON a.user_id = m.account_id ORDER BY u.display_name`)
        .all() as { name: string; status: string; password: string }[]
      expect(members.map(({ name, status }) => ({ name, status }))).toEqual([
        { name: 'Alice', status: 'active' },
        { name: 'Bob', status: 'active' },
      ])
      for (const member of members) {
        const expectedHash = hashes.get(member.name)
        if (!expectedHash) throw new Error('Missing fixture password hash')
        expect(member.password).toBe(expectedHash)
        expect(
          await verifyPasswordHash(`${member.name}-oldest-fixture-password`, member.password),
        ).toBe(true)
      }
      expect(
        upgraded
          .prepare(
            "SELECT name FROM sqlite_schema WHERE name IN ('user_credentials', 'member_invites')",
          )
          .all(),
      ).toEqual([])
      expect(upgraded.prepare('SELECT count(*) AS n FROM __drizzle_migrations').get()).toEqual({
        n: DRIZZLE_MIGRATIONS.length,
      })
      expect(upgraded.prepare('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' })
      beforeRestart = identityRows(upgraded)
    } finally {
      upgraded.close()
    }
    const restartedOutput = await rehearse(join(output, 'state'), join(root, 'oldest-restart'))
    const restarted = openDatabase(join(restartedOutput, 'state', 'podium.db'), { readOnly: true })
    try {
      expect(identityRows(restarted)).toEqual(beforeRestart)
      expect(
        restarted
          .prepare(
            "SELECT name FROM sqlite_schema WHERE name IN ('user_credentials', 'member_invites')",
          )
          .all(),
      ).toEqual([])
      expect(restarted.prepare('SELECT count(*) AS n FROM __drizzle_migrations').get()).toEqual({
        n: DRIZZLE_MIGRATIONS.length,
      })
      expect(restarted.prepare('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' })
    } finally {
      restarted.close()
    }
  }, 120_000)

  it('boots the candidate against a copy, fences session traffic and leaves the source untouched', async () => {
    const source = join(root, 'source')
    mkdirSync(source)
    writeIdentityShape(source, identityShapes[0]!)
    writeFileSync(join(source, 'update-signing-key.json'), JSON.stringify(mintUpdateSigningKey()))
    writeFileSync(
      join(source, 'config.json'),
      JSON.stringify({ mode: 'all-in-one', connect: { enabled: true } }),
    )
    const db = openDatabase(join(source, 'podium.db'))
    try {
      const shipped = new Set(serverReleaseMigrations.migrations)
      runDrizzleMigrations(
        db,
        DRIZZLE_MIGRATIONS.filter((m) => shipped.has(m.name)),
      )
      for (const [table, rows] of [
        ['machines', serverRows.machines],
        ['sessions', serverRows.sessions],
        // The sole member's old sign-ins, for the carry-over (POD-6751).
        ['client_sessions', serverRows.client_sessions],
      ] as const) {
        for (const row of rows) {
          const keys = Object.keys(row)
          db.prepare(
            `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`,
          ).run(...Object.values(row))
        }
      }
    } finally {
      db.close()
    }
    const names = readdirSync(source).sort()
    const hashes = () =>
      Object.fromEntries(
        names.map((name) => [
          name,
          createHash('sha256')
            .update(readFileSync(join(source, name)))
            .digest('hex'),
        ]),
      )
    const before = hashes()
    symlinkSync(source, join(source, 'live-state-link'))
    const rehearsedAt = Date.now()
    const output = await rehearse(source, join(root, 'copy')).catch((error) => {
      const log = readFileSync(join(root, 'copy', 'boot.log'), 'utf8')
      throw new Error(`${String(error)}\n${log}`, { cause: error })
    })
    // The boot log names the end of the carry-over period and the number of old sign-ins.
    const carryOver = carryOverLine(readFileSync(join(output, 'boot.log'), 'utf8'))
    expect(carryOver?.oldSignIns).toBe(serverRows.client_sessions.length)
    const periodMs = Date.parse(carryOver?.endsAt ?? '') - rehearsedAt
    expect(periodMs).toBeGreaterThanOrEqual(THIRTY_DAYS_MS)
    expect(periodMs).toBeLessThan(THIRTY_DAYS_MS + 10 * 60_000)
    expect(hashes()).toEqual(before)
    expect(readdirSync(source).sort()).toEqual([...names, 'live-state-link'].sort())
    expect(readdirSync(join(output, 'state'))).not.toContain('live-state-link')
    expect(JSON.parse(readFileSync(join(output, 'result.json'), 'utf8'))).toMatchObject({
      healthy: true,
      sessionTrafficDisabled: true,
    })
    const upgraded = openDatabase(join(output, 'state', 'podium.db'), { readOnly: true })
    try {
      expect(
        upgraded
          .prepare(
            "SELECT name FROM sqlite_schema WHERE name IN ('user_credentials', 'member_invites')",
          )
          .all(),
      ).toEqual([])
    } finally {
      upgraded.close()
    }
    const report = JSON.parse(readFileSync(join(output, 'rehearsal.json'), 'utf8'))
    expect(report).toMatchObject({
      healthy: true,
      exitCode: 0,
      timedOut: false,
      timeoutMs: DEFAULT_BOOT_TIMEOUT_MS,
    })
    expect(report.timeoutMs).toBeGreaterThan(132_500)
    expect(report.snapshotBytes).toBeGreaterThan(0)
    expect(report.sourceBytes).toBeGreaterThanOrEqual(report.snapshotBytes)
    expect(report.totalMs).toBeGreaterThanOrEqual(report.bootMs + report.snapshotMs)
    expect(report.migrationMs).toBeGreaterThanOrEqual(0)
    expect(report.candidateCommit).toMatch(/^[a-f0-9]{40}$/)
    const stages = JSON.parse(readFileSync(join(output, 'boot-stages.json'), 'utf8')) as {
      stage: string
      durationMs: number
      stageDurationMs: number
    }[]
    // Required startup on the isolated copy.
    for (const stage of [
      'store open',
      'backup',
      'migrations',
      'imports',
      'backfill',
      'planner statistics',
      'setup enrollment',
      'listen',
      'health exposed',
    ]) {
      expect(
        stages.some((row) => row.stage === stage && row.durationMs >= row.stageDurationMs),
      ).toBe(true)
    }
    // Rehearsal fences the live machine composition and its background recovery: these must
    // not run against the copied state.
    for (const stage of ['sessions recovery', 'issues catch-up', 'machines updates adoption']) {
      expect(stages.some((row) => row.stage === stage)).toBe(false)
    }
    const copied = openDatabase(join(output, 'state', 'podium.db'), { readOnly: true })
    try {
      expect(copied.prepare('SELECT count(*) AS n FROM machines').get()).toEqual({
        n: serverRows.machines.length,
      })
      expect(copied.prepare('SELECT id FROM sessions ORDER BY id').all()).toEqual(
        serverRows.sessions.map((s) => ({ id: s.id })).sort((a, b) => a.id.localeCompare(b.id)),
      )
    } finally {
      copied.close()
    }
    const env = rehearsalEnvironment(output)
    expect(env.PODIUM_SESSION_ID).toBeUndefined()
    expect(env.PODIUM_SUPERVISOR_MACHINE_ID).toBeUndefined()
    expect(env.PODIUM_CONNECT).toBe('off')
    expect(env.PODIUM_DEVELOPMENT).toBe('1')
    expect(env.XDG_RUNTIME_DIR).toBe(join(output, 'runtime'))
    await expect(rehearse(source, join(source, 'unsafe'))).rejects.toThrow('outside')
  }, 120_000)

  for (const multiple of [false, true]) {
    it(`carries passwords and ownership through the ${multiple ? 'multi' : 'single'}-member customer fixture`, async () => {
      const source = join(root, `member-source-${multiple}`)
      mkdirSync(source)
      const sourcePath = join(source, 'podium.db')
      const db = openDatabase(sourcePath)
      const credentials = new Map<string, { password: string; hash: string }>()
      let before: ReturnType<typeof ownership>
      try {
        seedCustomerMembers(db, multiple)
        // Establish the state after the earlier ownership repairs, just before the identity tables.
        const cut = DRIZZLE_MIGRATIONS.findIndex(({ name }) => name.endsWith('_identity-core'))
        expect(cut).toBeGreaterThan(0)
        runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, cut))
        expect(
          db.prepare("SELECT name FROM sqlite_schema WHERE name = 'identity_membership'").get(),
        ).toBeUndefined()
        const fixtureMembers: [string, string][] = [['mem_upgrade_alice', 'alice']]
        if (multiple) fixtureMembers.push(['mem_upgrade_bob', 'bob'])
        for (const [id, name] of fixtureMembers) {
          const password = `${name}-legacy-fixture-password`
          const hash = await hashPassword(password)
          db.prepare('UPDATE user_credentials SET password_hash = ? WHERE user_id = ?').run(
            hash,
            id,
          )
          if (multiple)
            db.prepare('UPDATE users SET email = ? WHERE id = ?').run(`${name}@example.test`, id)
          credentials.set(id, { password, hash })
        }
        const secret = db.prepare(
          'INSERT OR REPLACE INTO server_secrets (key, value, updated_at) VALUES (?, ?, ?)',
        )
        for (const [key, value] of Object.entries(OLD_KEYS))
          secret.run(key, value, '2026-08-21T12:00:00.000Z')
        before = ownership(db)
        expect(before.tasks.length).toBeGreaterThan(0)
        expect(before.machineKeys.length).toBeGreaterThan(0)
        expect(before.providerKeys).toEqual([
          {
            id: 'managed:anthropic',
            owner_user_id: 'mem_upgrade_alice',
            credential: 'fixture-only-provider-key',
          },
        ])
        if (multiple) {
          expect(before.sessions).toContainEqual({
            id: 'session-bob-on-alice',
            owner_user_id: 'mem_upgrade_bob',
            created_by_on_behalf_of: 'mem_upgrade_bob',
          })
          expect(before.custody).toContainEqual({
            resource_id: 'machine-peer',
            grantee: 'mem_upgrade_bob',
            owner: 'mem_upgrade_bob',
          })
          expect(before.tasks).toContainEqual(
            expect.objectContaining({
              id: 'task-human-assignee',
              owner_user_id: 'mem_upgrade_bob',
            }),
          )
        }
      } finally {
        db.close()
      }
      const sourceBefore = createHash('sha256').update(readFileSync(sourcePath)).digest('hex')
      // The canary: the search finds every planted old key in the source first.
      expect(oldKeysIn(source)).toEqual([ACCOUNT_KEY, ...Object.values(OLD_KEYS)])
      const rehearsedAt = Date.now()
      const output = await rehearse(source, join(root, `member-copy-${multiple}`))
      expect(createHash('sha256').update(readFileSync(sourcePath)).digest('hex')).toBe(sourceBefore)
      const upgraded = openDatabase(join(output, 'state', 'podium.db'), { readOnly: true })
      try {
        expect(upgraded.prepare('SELECT count(*) AS n FROM __drizzle_migrations').get()).toEqual({
          n: DRIZZLE_MIGRATIONS.length,
        })
        expect(upgraded.prepare('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' })
        expect(
          upgraded
            .prepare(
              "SELECT name FROM sqlite_schema WHERE name IN ('user_credentials', 'member_invites')",
            )
            .all(),
        ).toEqual([])

        // The upgrade deletes the sign-ins of the two retired labels (POD-6750)
        // and leaves every other old sign-in exactly as it was.
        const kept = (logins: unknown[]) =>
          (logins as { label: string }[]).filter((row) => !RETIRED_LABELS.includes(row.label))
        const after = ownership(upgraded)
        expect(upgraded.prepare('SELECT DISTINCT workspace_id FROM client_sessions').all()).toEqual(
          [{ workspace_id: 'local' }],
        )
        expect({ ...after, providerKeys: [], logins: kept(after.logins) }).toEqual({
          ...before,
          providerKeys: [],
          logins: kept(before.logins),
        })
        // The old keys are credentials now (Task 21): the `accounts` table is
        // emptied once each key reads back from the vault, and no database file
        // in the state directory, the boot's own migration snapshot included,
        // holds a planted value any more.
        expect(after.providerKeys).toEqual([])
        // (The provider-keys migration had already moved the workspace `apiKeys.*`
        // secret into an `accounts` row of the first admin, POD-6360.)
        expect(
          upgraded
            .prepare(
              "SELECT type, owner_user_id AS owner FROM credentials WHERE status = 'ok' ORDER BY type",
            )
            .all(),
        ).toEqual([
          { type: 'anthropic.api-key', owner: 'mem_upgrade_alice' },
          { type: 'openai.api-key', owner: 'mem_upgrade_alice' },
        ])
        expect(
          readdirSync(join(output, 'state')).some((name) => name.startsWith('podium.db.backup-v')),
        ).toBe(true)
        expect(oldKeysIn(join(output, 'state'))).toEqual([])
        expect(after.logins).toEqual(kept(before.logins))
        // The boot log names the end of the carry-over period and how many
        // old sign-ins could still be carried: those of a person's three labels.
        const honoured = (before.logins as { label: string }[]).filter((row) =>
          ['login', 'mobile', 'break-glass'].includes(row.label),
        )
        expect(honoured.length).toBe(multiple ? 8 : 5)
        const carryOver = carryOverLine(readFileSync(join(output, 'boot.log'), 'utf8'))
        expect(carryOver?.oldSignIns).toBe(honoured.length)
        const periodMs = Date.parse(carryOver?.endsAt ?? '') - rehearsedAt
        expect(periodMs).toBeGreaterThanOrEqual(THIRTY_DAYS_MS)
        expect(periodMs).toBeLessThan(THIRTY_DAYS_MS + 10 * 60_000)
        expect(
          upgraded
            .prepare(
              "SELECT value FROM workspace_meta WHERE workspace_id = 'local' AND key = 'signInCarryOver.endsAt'",
            )
            .get(),
        ).toEqual({ value: carryOver?.endsAt })
        expect(upgraded.prepare('SELECT count(*) AS n FROM carried_sign_ins').get()).toEqual({
          n: 0,
        })
        const memberships = upgraded
          .prepare(`
        SELECT m.member_id, m.role, m.status, a.password
        FROM identity_membership m LEFT JOIN identity_account a ON a.user_id = m.account_id
        ORDER BY m.member_id`)
          .all() as { member_id: string; role: string; status: string; password: string | null }[]
        expect(memberships.map(({ password: _password, ...membership }) => membership)).toEqual([
          { member_id: 'mem_upgrade_alice', role: 'admin', status: 'active' },
          ...(multiple
            ? [
                { member_id: 'mem_upgrade_bob', role: 'member', status: 'active' },
                { member_id: 'mem_upgrade_carol', role: 'member', status: 'disabled' },
              ]
            : []),
        ])
        for (const row of memberships) {
          const credential = credentials.get(row.member_id)
          expect(row.password).toBe(credential?.hash ?? null)
          if (credential && row.password)
            expect(await verifyPasswordHash(credential.password, row.password)).toBe(true)
        }
        expect(upgraded.prepare('SELECT id FROM identity_session').all()).toEqual([])
      } finally {
        upgraded.close()
      }

      // Rehearse already-sealed install and workspace secrets, including a rotated
      // source whose persisted wraps still name the previous outside key.
      const state = join(output, 'state')
      const originalKeyPath = resolveVaultKeyPath(rehearsalEnvironment(output), 'upgrade-rehearsal')
      const originalKey = readFileSync(originalKeyPath, 'utf8').trim()
      const sourceKeyPath = multiple ? join(root, 'rotating-source.key') : originalKeyPath
      if (multiple) {
        renameSync(originalKeyPath, sourceKeyPath)
        writeFileSync(
          sourceKeyPath,
          JSON.stringify({ current: randomBytes(32).toString('base64'), previous: [originalKey] }),
        )
      } else {
        // A pre-v2 database must also rewrap successfully, upgrading its workspace binding.
        const fixture = openDatabase(join(state, 'podium.db'))
        try {
          const row = readWrappedDataKey(fixture)
          if (!row) throw new Error('the fixture must hold a workspace vault data key')
          const provider = await fileKeyProvider(sourceKeyPath, { createIfMissing: false })
          const key = await provider.unwrap(row.wrapped, row.keyId, row.workspaceId)
          try {
            const legacy = await provider.wrap(key)
            expect(isWorkspaceWrappedDataKey(legacy)).toBe(false)
            fixture
              .prepare(
                'UPDATE vault_key SET wrapped_data_key = ? WHERE workspace_id = ? AND id = 1',
              )
              .run(legacy.toString('base64'), row.workspaceId)
          } finally {
            key.fill(0)
          }
        } finally {
          fixture.close()
        }
      }
      const stateBefore = createHash('sha256')
        .update(readFileSync(join(state, 'podium.db')))
        .digest('hex')
      const keyBefore = readFileSync(sourceKeyPath)
      if (!multiple) {
        const missing = join(root, 'missing-source.key')
        const refused = join(root, 'missing-key-copy')
        await expect(rehearse(state, refused, { vaultKeyFile: missing })).rejects.toThrow(
          'Automatic vault key creation is disabled',
        )
        expect(existsSync(missing)).toBe(false)
        expect(existsSync(join(refused, 'boot.log'))).toBe(false)
      }
      const restartedOutput = await rehearse(state, join(root, `member-restart-${multiple}`), {
        vaultKeyFile: multiple ? sourceKeyPath : undefined,
      })
      expect(
        createHash('sha256')
          .update(readFileSync(join(state, 'podium.db')))
          .digest('hex'),
      ).toBe(stateBefore)
      expect(readFileSync(sourceKeyPath).equals(keyBefore)).toBe(true)
      const targetKeyPath = resolveVaultKeyPath(
        rehearsalEnvironment(restartedOutput),
        'upgrade-rehearsal',
      )
      expect(readFileSync(targetKeyPath).equals(keyBefore)).toBe(false)
      expect(statSync(targetKeyPath).mode & 0o777).toBe(0o600)
      const sourceProvider = await fileKeyProvider(sourceKeyPath, { createIfMissing: false })
      const targetProvider = await fileKeyProvider(targetKeyPath, { createIfMissing: false })
      const sourceDb = openDatabase(join(state, 'podium.db'), { readOnly: true })
      const targetDb = openDatabase(join(restartedOutput, 'state', 'podium.db'), { readOnly: true })
      try {
        const assertRewrapped = async (
          before: { keyId: string; wrapped: Buffer; workspaceId?: string } | null,
          after: { keyId: string; wrapped: Buffer; workspaceId?: string } | null,
        ) => {
          if (!before || !after) throw new Error('the fixture must hold both vault data keys')
          expect(after.keyId === before.keyId).toBe(false)
          const sourceKey = await sourceProvider.unwrap(
            before.wrapped,
            before.keyId,
            before.workspaceId,
          )
          try {
            const targetKey = await targetProvider.unwrap(
              after.wrapped,
              after.keyId,
              after.workspaceId,
            )
            try {
              expect(sourceKey.equals(targetKey)).toBe(true)
            } finally {
              targetKey.fill(0)
            }
          } finally {
            sourceKey.fill(0)
          }
          if (after.workspaceId) expect(isWorkspaceWrappedDataKey(after.wrapped)).toBe(true)
        }
        await assertRewrapped(
          readWrappedInstallDataKey(sourceDb),
          readWrappedInstallDataKey(targetDb),
        )
        await assertRewrapped(readWrappedDataKey(sourceDb), readWrappedDataKey(targetDb))
        expect(
          targetDb
            .prepare(
              'SELECT * FROM credential_secrets ORDER BY workspace_id, credential_id, version',
            )
            .all(),
        ).toEqual(
          sourceDb
            .prepare(
              'SELECT * FROM credential_secrets ORDER BY workspace_id, credential_id, version',
            )
            .all(),
        )
        const stored = sourceDb
          .prepare("SELECT value FROM server_secrets WHERE key = 'identity.signingSecret'")
          .get() as { value: string }
        expect(
          openInstallVaultSync(sourceDb, sourceKeyPath).open(
            'identity.signingSecret',
            stored.value,
          ) ===
            openInstallVaultSync(targetDb, targetKeyPath).open(
              'identity.signingSecret',
              stored.value,
            ),
        ).toBe(true)
      } finally {
        sourceDb.close()
        targetDb.close()
      }
      // The next isolated rehearsal needs only the new copy's own key, even when
      // the original source key is no longer available.
      rmSync(sourceKeyPath)
      await rehearse(join(restartedOutput, 'state'), join(root, `member-third-${multiple}`))
    }, 120_000)
  }
})
