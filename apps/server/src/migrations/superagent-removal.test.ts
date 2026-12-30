import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asSessionId } from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { expect, it } from 'vitest'
import { SessionRegistry } from '../live/relay'
import { attachHostDaemon } from '../test-support/host-daemon'
import { reportToServer } from '../test-support/machine-reports'
import { openTestStore } from '../test-support/open-test-store'
import { retainedSnapshotPaths } from './backup'
import { backupSeedPath, writeBackupSeed } from './backup-seed'
import bridge from './drizzle/20261210081013_remove-chat-bridge/upgrade-fixture.json'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { runDrizzleMigrations } from './index'

// The last SQLite migration in each released tag.
const EARLIER_RELEASE = '20261102142807_podium-events-kind-subject-id-index'
const RELEASE = '20261203084539_person-memory'
const AT = '2026-12-03T12:00:00.000Z'
const RETIRED = asSessionId('retired-headless')
const DROPPED = [
  'superagent_threads',
  'superagent_messages',
  'superagent_pending_turns',
  'superagent_queued_inputs',
  'messaging_issue_topics',
  'user_read_position',
]

function insert(db: SqlDatabase, table: string, row: Record<string, unknown>): void {
  const keys = Object.keys(row)
  db.prepare(
    `INSERT ${table === 'sync_feed' || table === 'sync_kind' ? 'OR REPLACE ' : ''}INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`,
  ).run(...(Object.values(row) as never[]))
}

function releasedDatabase(path = ':memory:', boundary = RELEASE): SqlDatabase {
  const release = DRIZZLE_MIGRATIONS.findIndex((m) => m.name === boundary)
  if (release < 0) throw new Error('released migration boundary is missing')
  const db = openDatabase(path)
  // Eight Dec 1–3 migrations landed out of order after 0.4.0. Its tag contains
  // only person-memory from December, after the Nov 24 access-moves migration.
  const shipped = DRIZZLE_MIGRATIONS.slice(0, release + 1).filter(
    (m) => !m.name.startsWith('202612') || m.name === RELEASE,
  )
  runDrizzleMigrations(db, shipped)
  return db
}

function session(
  db: SqlDatabase,
  id: string,
  headless: boolean,
  spawnedBy: string,
  workspace: string | null = 'local',
) {
  const user = (
    db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get() as { id: string }
  ).id
  insert(db, 'sessions', {
    ...(workspace ? { workspace_id: workspace } : {}),
    id,
    owner_user_id: user,
    agent_kind: 'codex',
    cwd: '/project',
    title: id,
    origin_kind: 'spawn',
    status: 'exited',
    durable_label: `podium-${id}`,
    created_at: AT,
    last_active_at: AT,
    machine_id: 'local',
    headless: Number(headless),
    spawned_by: spawnedBy,
  })
  return user
}

const rows = (db: SqlDatabase, table: string) =>
  db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()

it.each([EARLIER_RELEASE, RELEASE])('exports Superagent chats before upgrading %s', (release) => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-superagent-'))
  const dbPath = join(dir, 'podium.db')
  const archive = join(dir, 'removed-features', 'superagent')
  const db = releasedDatabase(dbPath, release)
  try {
    const workspace = release === RELEASE ? { workspace_id: 'local' } : {}
    const user = session(db, RETIRED, true, 'superagent:thread', workspace.workspace_id ?? null)
    insert(db, 'machines', {
      ...workspace,
      id: 'local',
      name: 'Development laptop',
      hostname: 'private context',
      token_hash: 'private context',
      created_at: AT,
      last_seen_at: AT,
    })
    const common = { ...workspace, owner_user_id: user, created_at: AT }
    const thread = { ...common, kind: 'global', updated_at: AT }
    insert(db, 'superagent_threads', {
      ...thread,
      id: 'thread',
      title: 'Release notes',
      archived: 1,
      agent_kind: 'codex',
      podium_session_id: RETIRED,
      harness_session_id: 'native-chat',
    })
    insert(db, 'superagent_threads', { ...thread, id: 'unused' })
    insert(db, 'superagent_threads', { ...thread, id: '../other', title: 'Release notes' })
    const turn = { ...common, thread_id: 'thread' }
    insert(db, 'superagent_messages', { ...turn, role: 'user', content: 'First line\nSecond line' })
    insert(db, 'superagent_messages', { ...turn, role: 'assistant', content: 'Reply' })
    insert(db, 'superagent_pending_turns', {
      ...turn,
      turn_id: 'turn',
      podium_session_id: RETIRED,
      payload_json: JSON.stringify({ prompt: 'In flight', systemPrompt: 'private context' }),
    })
    insert(db, 'superagent_queued_inputs', {
      ...common,
      thread_id: '../other',
      input_id: 'queued',
      text: '/uploads/session/overview.png\nExplain this',
      focus_json: '{"context":"private context"}',
    })
    insert(db, 'session_drafts', {
      ...workspace,
      session_id: RETIRED,
      text: 'Unsent',
      updated_at: AT,
    })
    db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES ('settings',?)").run(
      JSON.stringify({ notifications: { [bridge.secretLeaf]: 'private context' } }),
    )
    // The optional search index contains prose from successful harness turns.
    db.exec(`CREATE VIRTUAL TABLE transcript_fts USING fts5(
      content, machine_id UNINDEXED, native_id UNINDEXED, item_uuid UNINDEXED, ts UNINDEXED);
      CREATE TABLE transcript_fts_keys (fts_rowid INTEGER PRIMARY KEY,
        ${release === RELEASE ? 'workspace_id TEXT NOT NULL,' : ''} machine_id TEXT NOT NULL, native_id TEXT NOT NULL)`)
    for (const [id, machine, text] of [
      [1, 'local', 'Mirrored reply'],
      [2, 'other', 'private context'],
    ] as const) {
      const segment = { machine_id: machine, native_id: 'native-chat' }
      insert(db, 'transcript_fts', { ...segment, rowid: id, content: text, ts: AT })
      insert(db, 'transcript_fts_keys', { ...segment, ...workspace, fts_rowid: id })
    }

    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS, { dbPath })
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE name='superagent_messages'").get(),
    ).toBeUndefined()
    expect(existsSync(archive)).toBe(true)
    const files = readdirSync(archive)
    expect(files).toHaveLength(2)
    if (process.platform !== 'win32') {
      expect(statSync(archive).mode & 0o777).toBe(0o700)
      for (const file of files) expect(statSync(join(archive, file)).mode & 0o777).toBe(0o600)
    }
    const texts = files.map((name) => {
      expect(name).toMatch(/\.md$/)
      return readFileSync(join(archive, name), 'utf8')
    })
    const chat = texts.find((text) => text.includes('First line'))
    expect(chat).toContain('# Release notes')
    expect(chat).toContain(AT)
    expect(chat).toMatch(/user.*\n+First line\nSecond line\n+.*assistant.*\n+Reply/i)
    expect(chat).toContain('In flight')
    expect(chat).toContain('Unsent')
    expect(chat).toContain('Development laptop')
    expect(chat).toContain('The full conversation lies on that machine.')
    expect(chat).toContain('/project')
    expect(chat).toContain('codex resume native-chat')
    expect(chat).toContain('Mirrored reply')
    expect(chat).toMatch(/unknown.*\n+Mirrored reply/i)
    expect(chat).not.toContain('Explain this')
    expect(texts.join('')).not.toContain('private context')
    expect(texts.join('')).toContain('overview.png\nExplain this')
    if (!files[0]) throw new Error('No chat file to remove')
    rmSync(join(archive, files[0]))
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS, { dbPath })
    expect(readdirSync(archive)).toHaveLength(1)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('writes no Superagent archive for an unused installation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-unused-'))
  const dbPath = join(dir, 'podium.db')
  const db = releasedDatabase(dbPath)
  try {
    expect(rows(db, 'superagent_threads').length).toBeGreaterThan(0)
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS, { dbPath })
    expect(existsSync(join(dir, 'removed-features'))).toBe(false)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('keeps the snapshot and upgrades when the Superagent archive cannot be written', () => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-blocked-'))
  const dbPath = join(dir, 'podium.db')
  const db = releasedDatabase(dbPath)
  try {
    insert(db, 'superagent_messages', {
      workspace_id: 'local',
      owner_user_id: 'owner',
      role: 'user',
      content: 'Recover me',
      created_at: AT,
    })
    writeFileSync(join(dir, 'removed-features'), 'existing file')
    const applied = runDrizzleMigrations(db, DRIZZLE_MIGRATIONS, { dbPath })
    expect(applied.some((name) => name.endsWith('_remove-superagent'))).toBe(true)
    expect(readFileSync(join(dir, 'removed-features'), 'utf8')).toBe('existing file')
    const [snapshot] = retainedSnapshotPaths(dbPath)
    if (!snapshot) throw new Error('Missing pre-upgrade snapshot')
    const backup = openDatabase(snapshot, { readOnly: true })
    try {
      expect(backup.prepare('SELECT content FROM superagent_messages').get()).toEqual({
        content: 'Recover me',
      })
    } finally {
      backup.close()
    }
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('retries an interrupted Superagent export without duplicating long chats', () => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-retry-'))
  const dbPath = join(dir, 'podium.db')
  const archive = join(dir, 'removed-features', 'superagent')
  const db = releasedDatabase(dbPath)
  try {
    // Older global messages can predate their thread record.
    db.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<3000)
      INSERT INTO superagent_messages(workspace_id,owner_user_id,thread_id,role,content,created_at)
      SELECT 'local','owner','orphan','user','Line ' || n,'${AT}' FROM seq`)
    // Fail the database transaction after publication, leaving the removal pending.
    const fault = { name: '20990101000000_interruption', sql: 'SELECT * FROM missing_test_table' }
    expect(() => runDrizzleMigrations(db, [...DRIZZLE_MIGRATIONS, fault], { dbPath })).toThrow()
    const files = readdirSync(archive)
    expect(files).toHaveLength(1)
    if (!files[0]) throw new Error('Missing chat file after rollback')
    const path = join(archive, files[0])
    const first = readFileSync(path, 'utf8')
    expect(first.match(/Line \d+/g)).toHaveLength(3000)
    expect(first).toContain('Line 1\n')
    expect(first).toContain('Line 3000\n')
    expect(first.indexOf('Line 1\n')).toBeLessThan(first.indexOf('Line 3000\n'))
    writeFileSync(`${path}.partial`, 'interrupted write')
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS, { dbPath })
    expect(readdirSync(archive)).toEqual(files)
    expect(readFileSync(path, 'utf8')).toBe(first)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('exports after a prepared seed and again after restoring the 0.4.0 snapshot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-second-upgrade-'))
  const dbPath = join(dir, 'podium.db')
  const archive = join(dir, 'removed-features', 'superagent')
  const common = { workspace_id: 'local', owner_user_id: 'owner', role: 'user', created_at: AT }
  try {
    const db = releasedDatabase(dbPath)
    let seedInode: number
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      expect(
        await writeBackupSeed(dbPath, {
          requiredBytes: 0,
          freeBytes: () => Number.MAX_SAFE_INTEGER,
        }),
      ).toMatchObject({ seeded: true })
      seedInode = statSync(backupSeedPath(dbPath)).ino
      insert(db, 'superagent_threads', {
        workspace_id: 'local',
        owner_user_id: 'owner',
        id: 'resumed',
        kind: 'global',
        created_at: AT,
        updated_at: AT,
        agent_kind: 'claude-code',
        harness_session_id: 'chat-id',
      })
      insert(db, 'superagent_messages', {
        ...common,
        thread_id: 'resumed',
        content: 'Before upgrade',
      })
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS, { dbPath })
    } finally {
      db.close()
    }
    const [original] = readdirSync(archive)
    const [snapshot] = retainedSnapshotPaths(dbPath)
    if (!snapshot || !original) throw new Error('Missing first export or snapshot')
    expect(statSync(snapshot).ino).toBe(seedInode)
    expect(existsSync(backupSeedPath(dbPath))).toBe(false)
    const first = readFileSync(join(archive, original), 'utf8')
    expect(first).toContain('Before upgrade')
    expect(first).toContain('claude --resume chat-id')
    expect(first).not.toContain('Machine')
    expect(first).not.toContain('Folder')
    copyFileSync(snapshot, dbPath)
    const restored = openDatabase(dbPath)
    try {
      insert(restored, 'superagent_messages', {
        ...common,
        thread_id: 'resumed',
        content: 'After rollback',
      })
      insert(restored, 'superagent_messages', { ...common, thread_id: 'new', content: 'New chat' })
      runDrizzleMigrations(restored, DRIZZLE_MIGRATIONS, { dbPath })
    } finally {
      restored.close()
    }
    const files = readdirSync(archive)
    expect(files).toHaveLength(2)
    const updated = readFileSync(join(archive, original), 'utf8')
    expect(updated).toContain('Before upgrade')
    expect(updated).toContain('After rollback')
    const added = files.find((name) => name !== original)
    if (!added) throw new Error('Missing new chat')
    expect(readFileSync(join(archive, added), 'utf8')).toContain('New chat')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('upgrades 0.4.0 without feature storage and preserves sessions, automations and concertmaster', () => {
  const db = releasedDatabase()
  try {
    const user = session(db, RETIRED, true, 'superagent:thread')
    session(db, 'ordinary-child', false, 'superagent:thread')
    session(db, 'ordinary', false, 'user')
    session(db, 'system-worker', false, 'system:maintenance')
    db.prepare(
      "UPDATE sessions SET selected_driver_id = 'headless', requested_driver_id = 'headless' WHERE workspace_id = 'local' AND id = 'system-worker'",
    ).run()
    // The same id in another workspace is an ordinary session, not a deletion target.
    session(db, RETIRED, false, 'user', 'other')
    const shared = { workspace_id: 'local', owner_user_id: user, created_at: AT }
    insert(db, 'superagent_threads', { ...shared, id: 'thread', kind: 'global', updated_at: AT })
    insert(db, 'superagent_messages', {
      ...shared,
      thread_id: 'thread',
      role: 'user',
      content: 'old prompt',
    })
    insert(db, 'superagent_pending_turns', {
      ...shared,
      turn_id: 'turn',
      thread_id: 'thread',
      podium_session_id: RETIRED,
      payload_json: '{}',
    })
    insert(db, 'superagent_queued_inputs', {
      ...shared,
      input_id: 'input',
      thread_id: 'thread',
      text: 'queued',
    })
    insert(db, 'messaging_issue_topics', {
      workspace_id: 'local',
      issue_id: 'old-issue',
      chat_id: 'chat',
      thread_ref: 'thread-only',
      superagent_thread_id: 'thread',
      updated_at: AT,
    })
    insert(db, 'user_read_position', {
      workspace_id: 'local',
      user_id: user,
      stream_id: 'issueEvents',
      last_event_id: 7,
      seen_at: AT,
      updated_at: AT,
    })
    insert(db, 'automations', {
      ...shared,
      id: 'scheduled',
      created_by_actor: user,
      created_by_on_behalf_of: user,
      name: 'Scheduled',
      cron: '0 8 * * *',
      agent_kind: 'codex',
      prompt: 'ordinary automation',
    })
    insert(db, 'concertmaster_entries', {
      workspace_id: 'local',
      id: 'entry',
      session_id: 'ordinary',
      kind: 'say',
      body: 'still here',
      created_at: AT,
    })
    insert(db, 'podium_events', {
      workspace_id: 'local',
      ts: AT,
      kind: 'issue.created',
      subject: 'ordinary-issue',
      payload: '{}',
    })
    for (const id of [RETIRED, 'ordinary'])
      insert(db, 'offers', {
        workspace_id: 'local',
        session_id: id,
        message: 'offer',
        actions: '[]',
        created_at: AT,
      })
    for (const [key, value] of [
      ['roles.superagent.harness', 'codex'],
      ['roles.background.model', 'kept-model'],
    ]) {
      insert(db, 'user_preferences', {
        workspace_id: 'local',
        user_id: user,
        key,
        value: JSON.stringify(value),
        updated_at: AT,
      })
    }
    insert(db, 'user_layout', {
      workspace_id: 'local',
      user_id: user,
      key: 'superagent.mode',
      value: '"folded"',
      updated_at: AT,
    })
    insert(db, 'user_layout', {
      workspace_id: 'local',
      user_id: user,
      key: 'superOpen',
      value: 'true',
      updated_at: AT,
    })
    db.prepare(
      "INSERT OR REPLACE INTO workspace_meta (workspace_id, key, value) VALUES ('local', 'settings', ?)",
    ).run(
      JSON.stringify({
        roles: { superagent: { harness: 'codex' }, background: { model: 'kept-model' } },
      }),
    )
    insert(db, 'messages', {
      workspace_id: 'local',
      id: 'old-mail',
      thread_id: 'mail',
      from_kind: 'superagent',
      to_kind: 'session',
      to_id: 'ordinary',
      body: 'keep this message',
      created_at: AT,
    })
    for (const workspace of ['local', 'other']) {
      insert(db, 'sync_feed', {
        workspace_id: workspace,
        feed_id: workspace,
        epoch: 'old-epoch',
        minted_at: 1,
        head_seq: 10,
        floor_seq: 0,
      })
      for (const [seq, entity] of [
        [1, 'superagentThread'],
        [2, 'userReadPosition'],
        [3, 'issueEvent'],
        [4, 'repo'],
      ] as const) {
        insert(db, 'changes', {
          workspace_id: workspace,
          seq,
          entity,
          entity_id: 'record',
          op: 'upsert',
          payload: '{}',
          event_time: 1,
        })
        insert(db, 'sync_kind', { workspace_id: workspace, kind: entity, generation: 1 })
      }
    }
    const preserved = ['automations', 'concertmaster_entries', 'podium_events'].map(
      (table) => [table, rows(db, table)] as const,
    )
    // Reach the removal's input schema before taking the exact preservation
    // snapshot. Later migrations may legitimately add and retire session columns.
    const removal = DRIZZLE_MIGRATIONS.findIndex((m) => m.name.endsWith('_remove-superagent'))
    expect(removal).toBeGreaterThan(0)
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, removal))
    const ordinary = db
      .prepare("SELECT * FROM sessions WHERE id IN ('ordinary', 'system-worker') ORDER BY id")
      .all()
    insert(db, 'changes', {
      workspace_id: 'local',
      seq: 5,
      entity: 'userPreferences',
      entity_id: user,
      op: 'upsert',
      event_time: 1,
      payload: JSON.stringify({
        userId: user,
        'roles.superagent.credentialId': 'retired-credential',
        'roles.background.model': 'kept-model',
      }),
    })

    const applied = runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, removal + 1))
    expect(applied.filter((name) => name.endsWith('_remove-superagent'))).toHaveLength(1)
    for (const table of DROPPED)
      expect(
        db
          .prepare('SELECT name FROM sqlite_master WHERE name = ? OR tbl_name = ?')
          .all(table, table),
      ).toEqual([])
    for (const [table, before] of preserved) expect(rows(db, table)).toEqual(before)
    expect(
      db
        .prepare("SELECT * FROM sessions WHERE id IN ('ordinary', 'system-worker') ORDER BY id")
        .all(),
    ).toEqual(ordinary)
    expect(db.prepare('SELECT id, workspace_id FROM sessions WHERE id = ?').all(RETIRED)).toEqual([
      { id: RETIRED, workspace_id: 'other' },
    ])
    expect(db.prepare("SELECT spawned_by FROM sessions WHERE id = 'ordinary-child'").get()).toEqual(
      { spawned_by: 'agent' },
    )
    expect(rows(db, 'offers')).toHaveLength(1)
    expect(db.prepare('SELECT key FROM user_preferences ORDER BY key').all()).toEqual([
      { key: 'roles.background.model' },
    ])
    expect(
      db.prepare("SELECT key, value FROM user_layout WHERE key = 'flightDeck.columnMode'").get(),
    ).toEqual({ key: 'flightDeck.columnMode', value: '"folded"' })
    expect(
      db
        .prepare("SELECT key FROM user_layout WHERE key = 'superOpen' OR key LIKE 'superagent.%'")
        .all(),
    ).toEqual([])
    const settings = JSON.parse(
      (
        db.prepare("SELECT value FROM workspace_meta WHERE key = 'settings'").get() as {
          value: string
        }
      ).value,
    )
    expect(settings).toEqual({ roles: { background: { model: 'kept-model' } } })
    expect(db.prepare("SELECT from_kind, body FROM messages WHERE id = 'old-mail'").get()).toEqual({
      from_kind: 'agent',
      body: 'keep this message',
    })
    expect(db.prepare('SELECT DISTINCT entity FROM changes ORDER BY entity').all()).toEqual([
      { entity: 'repo' },
      { entity: 'userPreferences' },
    ])
    const preferenceChange = db
      .prepare("SELECT payload FROM changes WHERE entity = 'userPreferences'")
      .get() as { payload: string }
    expect(JSON.parse(preferenceChange.payload)).toEqual({
      userId: user,
      'roles.background.model': 'kept-model',
    })
    expect(
      db
        .prepare(
          "SELECT kind FROM sync_kind WHERE kind IN ('superagentThread', 'userReadPosition', 'issueEvent')",
        )
        .all(),
    ).toEqual([])
    expect(db.prepare("SELECT epoch FROM sync_feed WHERE epoch = 'old-epoch'").all()).toEqual([])
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    // Continue the released database through every newer migration too. The
    // removal's byte-for-byte preservation check above stays at its own boundary.
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)).toEqual([])
  } finally {
    db.close()
  }
})

it('ignores a deleted feature headless session in daemon inventory and refuses its later reports without recreating it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-removed-session-'))
  const path = join(dir, 'server.db')
  const db = releasedDatabase(path)
  session(db, RETIRED, true, 'superagent:thread')
  runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)
  db.close()
  const store = await openTestStore(path)
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  try {
    const sent: ControlMessage[] = []
    await attachHostDaemon(reg, (frame) => {
      sent.push(frame)
    })
    const hostMachine = store.hostMachine
    if (!hostMachine) throw new Error('missing host machine')
    const request = sent.findLast((frame) => frame.type === 'machineSessionsHeldRequest')
    if (request?.type !== 'machineSessionsHeldRequest') throw new Error('missing held request')
    await reg.gateway.routeDaemonFrame(hostMachine.id, {
      type: 'machineSessionsHeld',
      requestId: request.requestId,
      otherDurableLabels: [],
      sessions: [
        {
          sessionId: RETIRED,
          durableLabel: `podium-${RETIRED}`,
          state: 'running',
          bind: {
            cmd: 'codex',
            cwd: '/project',
            agentKind: 'codex',
            geometry: { cols: 80, rows: 24 },
          },
        },
      ],
    })
    await expect(
      reportToServer(reg, hostMachine.id, 'sessionAgentState', {
        sessionId: RETIRED,
        state: { phase: 'working', since: AT, nativeSubagentCount: 0 },
      }),
    ).resolves.toBe('not-yours')
    expect(await store.sessions.loadSession(RETIRED)).toBeUndefined()
    expect(reg.live.sessions.sessions.has(RETIRED)).toBe(false)
    expect(sent.some((frame) => frame.type === 'reattach' && frame.sessionId === RETIRED)).toBe(
      false,
    )
  } finally {
    await reg.dispose()
    await store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
