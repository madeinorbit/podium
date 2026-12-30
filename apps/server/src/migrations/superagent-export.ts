// LEGACY(remove-after: 2027-06): preserve chats on direct upgrades from pre-0.5.0 SQLite installs.
import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { createLogger } from '@podium/logger'
import type { SqlDatabase, SqlStatement } from '@podium/runtime/sqlite'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'

const log = createLogger('server:migrations')

interface Thread {
  id: string
  title: string | null
  created_at: string | null
  agent: string | null
  native: string | null
  machine: string | null
  machine_name: string | null
  cwd: string | null
  draft: string | null
  draft_at: string | null
}

interface Entry {
  role: string
  created_at: string | null
  content: string | null
}

// Interactive resume syntax in the 0.3.1 and 0.4.0 harness manifests. Never
// build a shell command out of an unrecognized harness or arbitrary stored text.
const resumeCommands = new Map([
  ['claude-code', 'claude --resume'],
  ['codex', 'codex resume'],
  ['cursor', 'agent --resume'],
  ['grok', 'grok --resume'],
  ['opencode', 'opencode --session'],
  ['pi', 'pi --session'],
])

function writeTranscript(fd: number, thread: Thread): void {
  if (!thread.native) return
  const agent = thread.agent ? ` (${thread.agent})` : ''
  writeFileSync(fd, `\n## Native transcript${agent}\n\n${thread.native}\n\n`)
  if (thread.machine_name) writeFileSync(fd, `- Machine — ${thread.machine_name}\n`)
  if (thread.cwd) writeFileSync(fd, `- Folder — ${thread.cwd}\n`)
  const command = thread.agent && resumeCommands.get(thread.agent)
  if (command && /^[a-zA-Z0-9_][a-zA-Z0-9_./:-]*$/.test(thread.native)) {
    writeFileSync(fd, `- Resume with \`${command} ${thread.native}\`\n`)
  }
  writeFileSync(fd, '\nOnly text saved on the server is included here. ')
  writeFileSync(
    fd,
    thread.machine_name
      ? 'The full conversation lies on that machine.\n'
      : 'The agent may have more history.\n',
  )
}

function privateDirectory(path: string): void {
  mkdirSync(path, { mode: 0o700, recursive: true })
  const info = lstatSync(path)
  if (!info.isDirectory()) throw new Error('Expected a private archive directory')
  if ((info.mode & 0o777) !== 0o700) chmodSync(path, 0o700)
}

function writeThread(dir: string, thread: Thread, entries: Iterator<Entry>): boolean {
  const first = entries.next()
  if (first.done && !thread.native) return false
  privateDirectory(dirname(dir))
  privateDirectory(dir)

  // Thread ids can contain paths. Names must also survive a rolled-back migration
  // without colliding when two conversations have the same title.
  const key = createHash('sha256').update(thread.id).digest('hex').slice(0, 24)
  const file = join(dir, `thread-${key}.md`)
  const partial = `${file}.partial`
  rmSync(partial, { force: true })
  const fd = openSync(partial, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, `# ${thread.title || thread.id}\n\nSuperagent thread ${thread.id}\n`)
      if (thread.created_at) writeFileSync(fd, `Created ${thread.created_at}\n`)
      writeTranscript(fd, thread)
      for (let item = first; !item.done; item = entries.next()) {
        const entry = item.value
        if (typeof entry.content !== 'string') continue
        writeFileSync(
          fd,
          `\n## ${entry.role} — ${entry.created_at ?? 'date unknown'}\n\n${entry.content}\n`,
        )
      }
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(partial, file)
    return true
  } finally {
    rmSync(partial, { force: true })
  }
}

/** Run only after the pre-upgrade snapshot has been published, before any DDL. */
export function exportSuperagentChats(db: SqlDatabase, dbPath: string, snapshot: string): void {
  try {
    exportThreads(db, join(dirname(dbPath), 'removed-features', 'superagent'))
  } catch (err) {
    log.warn(
      'Could not export all Superagent chats. The pre-upgrade snapshot contains the original data.',
      { snapshot, err },
    )
  }
}

function exportThreads(db: SqlDatabase, dir: string): void {
  const statements: SqlStatement[] = []
  function prepare(sql: string) {
    const statement = db.prepare(sql)
    statements.push(statement)
    return statement
  }
  function reader<Row>(sql: string) {
    const statement = prepare(sql)
    if (!statement.iterate) throw new Error('Streaming SQLite reads are unavailable')
    return statement.iterate.bind(statement) as (...args: string[]) => Iterable<Row>
  }
  try {
    if (
      !prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='superagent_threads'").get()
    )
      return
    // 0.3.1 predates workspace keys. A self-hosted SQLite file has one workspace.
    const scoped = prepare(
      "SELECT 1 FROM pragma_table_info('superagent_threads') WHERE name='workspace_id'",
    ).get()
    const scope = (alias: string) =>
      scoped ? `${alias}.workspace_id = '${SELF_HOSTED_WORKSPACE_ID}'` : 'true'
    // Some global messages predate the thread record. Deduplicate only thread
    // ids, never the message bodies, and ignore auto-created empty threads.
    const threads = reader<Thread>(`
      WITH ids(id) AS (
        SELECT thread_id FROM superagent_messages m WHERE ${scope('m')}
        UNION SELECT thread_id FROM superagent_pending_turns p WHERE ${scope('p')}
        UNION SELECT thread_id FROM superagent_queued_inputs q WHERE ${scope('q')}
        UNION SELECT id FROM superagent_threads t WHERE ${scope('t')} AND
          (t.harness_session_id IS NOT NULL OR t.podium_session_id IS NOT NULL)
      )
      SELECT ids.id, t.title, t.created_at, coalesce(t.agent_kind, s.agent_kind) AS agent,
        coalesce(t.harness_session_id, s.resume_value) AS native, s.machine_id AS machine,
        host.name AS machine_name, s.cwd, d.text AS draft, d.updated_at AS draft_at
      FROM ids LEFT JOIN superagent_threads t ON ${scope('t')} AND t.id = ids.id
      LEFT JOIN sessions s ON ${scope('s')} AND s.id = t.podium_session_id AND s.headless = 1
        AND (s.spawned_by = 'superagent' OR s.spawned_by GLOB 'superagent:*')
      LEFT JOIN machines host ON ${scope('host')} AND host.id = s.machine_id
      LEFT JOIN session_drafts d ON ${scope('d')} AND d.session_id = s.id`)
    // Both releases stored file attachments as paths prepended to the text.
    // Read only the pending prompt, never the execution context or settings.
    const messages = reader<Entry>(`SELECT role, created_at, content FROM superagent_messages m
      WHERE ${scope('m')} AND thread_id = ? ORDER BY id`)
    const pending = reader<Entry>(`SELECT 'user (pending)' AS role, created_at,
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.prompt') END AS content
      FROM superagent_pending_turns p WHERE ${scope('p')} AND thread_id = ?`)
    const queued = reader<Entry>(`SELECT 'user (queued)' AS role, q.created_at, q.text ||
        coalesce(char(10) || char(10) || 'Attached session — ' || a.title, '') AS content
      FROM superagent_queued_inputs q LEFT JOIN sessions a ON ${scope('a')} AND a.id = q.attach_session_id
      WHERE ${scope('q')} AND q.thread_id = ? ORDER BY q.created_at, q.rowid`)
    // Successful turns lived in the native transcript. The optional mirror's
    // search index has user/assistant prose, but did not retain the speaker.
    // The index is built separately from schema migrations. An old key table
    // left by a disabled index must not prevent the saved messages exporting.
    const hasIndex = prepare(
      "SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN ('transcript_fts', 'transcript_fts_keys') HAVING count(*) = 2",
    ).get()
    const indexed =
      hasIndex &&
      (!scoped ||
        prepare(
          "SELECT 1 FROM pragma_table_info('transcript_fts_keys') WHERE name='workspace_id'",
        ).get())
        ? reader<Entry>(`SELECT 'Transcript (role unknown)' AS role, f.ts AS created_at, f.content
          FROM transcript_fts_keys k CROSS JOIN transcript_fts f ON f.rowid = k.fts_rowid
          WHERE ${scope('k')} AND k.machine_id = ? AND k.native_id = ?
            AND f.machine_id = k.machine_id AND f.native_id = k.native_id ORDER BY k.fts_rowid`)
        : undefined

    function* entries(thread: Thread): Generator<Entry> {
      yield* messages(thread.id)
      if (indexed && thread.machine && thread.native) {
        yield* indexed(thread.machine, thread.native)
      }
      yield* pending(thread.id)
      yield* queued(thread.id)
      if (thread.draft)
        yield { role: 'user (draft)', created_at: thread.draft_at, content: thread.draft }
    }

    let count = 0
    for (const thread of threads()) {
      if (writeThread(dir, thread, entries(thread))) count++
    }
    if (count) log.info('Saved Superagent chats before upgrade', { count, dir })
  } finally {
    // Even a write failure halfway through an iterator must release the read
    // cursor before SQLite can drop the old tables.
    for (const statement of statements) statement.finalize?.()
  }
}
