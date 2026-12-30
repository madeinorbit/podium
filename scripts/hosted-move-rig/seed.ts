/**
 * THE RIG WORKSPACE'S HISTORY: a synthetic self-hosted workspace the size of the reference
 * database (docs/measurements/pod-6959-workspace-upgrade.md: about 795,000 rows and 1.9 GB in
 * use), written into a STOPPED server's database. The rig's live parts (members, machines,
 * running sessions, files, automations, mail) are made through the server's own routes by
 * `setup.ts`; this adds the years of history a real workspace has:
 *
 *   - the worklist corpus h1a1 (4,867 issues, their dependencies and 4,304 sessions, modelled on
 *     a live workspace; tests/worklist/harness), through the store's own repositories, owned by
 *     the workspace's members in turn, its sessions ended, on the corpus's six machines (older
 *     machines of the workspace that are never online again);
 *   - the delivery ledger of that history (`messages`): prompts and agent mail to those
 *     sessions, delivered, in threads, with bodies of realistic length, as bulk rows.
 *
 * The server's change-capture triggers are dropped first and every record kind's generation is
 * bumped at the end, as a data migration does (`sync/capture-triggers.ts`): the next boot makes
 * the triggers again and every client app reloads. Nothing reads or writes outside RIG state.
 *
 *   bun --conditions=@podium/source scripts/hosted-move-rig/seed.ts /state/podium.db [records]
 *     RIG_SEED_MESSAGES (default 700000), RIG_SEED_BODY_BYTES (average, default 2300)
 *     records: only write the people's task records (below) into a database seeded before them
 *
 * THE PEOPLE'S TASK RECORDS. The repositories write a task without the record of the person who
 * started it (`issue_user_state`), which the app writes on creation and the migration
 * `20261104094229_personal-task-records` backfilled for older tasks. Without them the personal
 * Work list (POD-6294) of a workspace with two or more members shows a person none of their
 * tasks (POD-9147). The seed writes them as that migration does, for this workspace.
 */
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  asIssueId,
  asMachineId,
  asUserId,
  CLAUDE_CODE_HARNESS_KIND,
  SELF_HOSTED_WORKSPACE_ID,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { seedSessionRow } from '../../apps/server/src/test-support/session-row-seed'
import { exportCorpus } from '../../scripts/server-data-bench/corpus-export'
import { benchUuid, bucketOf, parentsFirst } from '../../scripts/server-data-bench/seed'

const path = process.argv[2]
if (!path || !existsSync(path) || path.includes('.podium'))
  throw new Error(`usage: seed.ts <a stopped rig server's podium.db> (got ${path ?? 'nothing'})`)
/** The migration's backfill of the people's task records, scoped to this workspace. */
function writeTaskRecords(db: string): number {
  const raw = new Database(db)
  const merge = `ON CONFLICT (workspace_id, user_id, issue_id) DO UPDATE
    SET joined_at = COALESCE(issue_user_state.joined_at, excluded.joined_at),
        joined_via = COALESCE(issue_user_state.joined_via, excluded.joined_via)`
  const people = `SELECT id FROM users WHERE workspace_id = $ws`
  let written = 0
  raw.transaction(() => {
    for (const column of ['owner_user_id', 'created_by_on_behalf_of']) {
      written += raw
        .query(
          `INSERT INTO issue_user_state (workspace_id, user_id, issue_id, joined_at, joined_via)
           SELECT workspace_id, ${column}, id, created_at, 'start' FROM issues
           WHERE workspace_id = $ws AND ${column} IN (${people}) ${merge}`,
        )
        .run({ $ws: SELF_HOSTED_WORKSPACE_ID }).changes
    }
    written += raw
      .query(
        `INSERT INTO issue_user_state (workspace_id, user_id, issue_id, joined_at, joined_via)
         SELECT workspace_id, owner_user_id, issue_id, MIN(created_at), 'start' FROM sessions
         WHERE workspace_id = $ws AND issue_id IN (SELECT id FROM issues WHERE workspace_id = $ws)
           AND owner_user_id IN (${people})
         GROUP BY workspace_id, owner_user_id, issue_id ${merge}`,
      )
      .run({ $ws: SELF_HOSTED_WORKSPACE_ID }).changes
  })()
  raw.close()
  return written
}
if (process.argv[3] === 'records') {
  console.log(JSON.stringify({ seed: 'task records written', rows: writeTaskRecords(path) }))
  process.exit(0)
}
const MESSAGES = Number(process.env.RIG_SEED_MESSAGES ?? 700_000)
const BODY_BYTES = Number(process.env.RIG_SEED_BODY_BYTES ?? 2300)
const WS = SELF_HOSTED_WORKSPACE_ID
const SEED = 9044
const started = Date.now()
const note = (step: string, data: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ seed: step, s: Math.round((Date.now() - started) / 1000), ...data }))

// ---- 1. no capture while history is written ---------------------------------------------------
{
  const raw = new Database(path)
  const triggers = raw
    .query(`select name from sqlite_master where type = 'trigger' and name like 'sync_capture__%'`)
    .all() as { name: string }[]
  for (const { name } of triggers) raw.run(`drop trigger "${name}"`)
  raw.close()
  note('capture triggers dropped', { triggers: triggers.length })
}

// ---- 2. the corpus, through the store -----------------------------------------------------------
const { SessionStore } = await import('../../apps/server/src/store')
const store = await SessionStore.open(path, undefined, { changeCapture: 'whenLogAttaches' })
const members = (await store.users.list())
  .filter((m: { removedAt?: unknown; disabledAt?: unknown }) => !m.removedAt && !m.disabledAt)
  .map((m: { id: string }) => m.id)
if (members.length === 0) throw new Error('the workspace has no active member: run setup first')
const ownerOf = (id: string) => members[bucketOf(id, members.length)]!
const corpus = await exportCorpus('h1a1', SEED)
note('corpus built', {
  issues: corpus.issues.length,
  sessions: corpus.sessions.length,
  deps: corpus.deps.length,
  members: members.length,
})

const machines = corpus.machines.map((machine, index) => ({
  id: benchUuid(SEED, 'machine', machine.id),
  name: `old-${machine.name}`,
  hostname: machine.hostname,
  token: `rig-history-${index}-${createHash('sha256').update(machine.id).digest('hex').slice(0, 16)}`,
}))
const CLOSED = new Set(['done', 'wontfix', 'duplicate', 'superseded', 'obsolete'])
const DEP_TYPES = new Set(['blocked-by', 'related', 'discovered-from', 'supersedes', 'duplicates'])
const FOLD: Record<string, string> = {
  blocks: 'blocked-by',
  'waits-on': 'blocked-by',
  duplicate: 'duplicates',
  tracks: 'related',
  'caused-by': 'related',
  validates: 'related',
}
const issueId = (id: string) => asIssueId(`iss_${benchUuid(SEED, 'issue', id)}`)
const sessionId = (id: string) => benchUuid(SEED, 'session', id)

await store.transact(async () => {
  for (const [index, machine] of machines.entries()) {
    await store.machines.upsertMachine({
      id: machine.id,
      name: machine.name,
      hostname: machine.hostname,
      tokenHash: createHash('sha256').update(machine.token).digest('hex'),
      ownerUserId: asUserId(members[index % members.length]!),
      assignment: { server: false, agentExecution: true },
    })
  }
  for (const [index, repo] of corpus.repos.entries())
    await store.repos.addRepo(repo, asMachineId(machines[index % machines.length]!.id))
})
const issues = parentsFirst(corpus.issues)
const known = new Set(issues.map((issue) => issue.id))
const CHUNK = 500
for (let at = 0; at < issues.length; at += CHUNK) {
  await store.transact(async () => {
    for (const issue of issues.slice(at, at + CHUNK)) {
      const owner = ownerOf(issue.id)
      const closed = issue.stage === 'done' || issue.stage === 'cancelled'
      await store.issues.upsertIssue(fixtureWriteScope(), {
        id: issueId(issue.id),
        ownerUserId: owner,
        visibility: 'personal',
        createdByActor: owner,
        createdByOnBehalfOf: owner,
        repoPath: issue.repoPath ?? '/rig-unassigned',
        seq: issue.seq,
        title: issue.title,
        description: issue.description ?? '',
        stage: issue.stage,
        worktreePath: issue.worktreePath,
        branch: issue.branch,
        parentBranch: issue.parentBranch ?? 'main',
        defaultAgent: CLAUDE_CODE_HARNESS_KIND,
        defaultModel: 'auto',
        defaultEffort: 'auto',
        linearId: null,
        linearIdentifier: null,
        linearUrl: null,
        activityNotes: null,
        notesUpdatedAt: null,
        suggestedStage: null,
        suggestedReason: null,
        blockedBy: [],
        dependencyNote: null,
        prUrl: null,
        createdAt: issue.createdAt,
        updatedAt: issue.updatedAt,
        archived: issue.archived,
        priority: issue.priority,
        type: issue.type,
        assignee: null,
        parentId: issue.parentId && known.has(issue.parentId) ? issueId(issue.parentId) : null,
        design: null,
        acceptance: null,
        notes: null,
        dueAt: null,
        deferUntil: issue.deferUntil,
        closedReason: closed
          ? CLOSED.has(issue.closedReason ?? '')
            ? issue.closedReason
            : 'done'
          : null,
        closedAt: closed ? (issue.closedAt ?? issue.updatedAt) : null,
        supersededBy: null,
        duplicateOf: null,
        estimateMin: null,
        needsHuman: issue.needsHuman,
        humanQuestion: null,
      } as never)
    }
  })
}
let deps = 0
await store.transact(async () => {
  for (const dep of corpus.deps) {
    if (!known.has(dep.fromId) || !known.has(dep.toId)) continue
    const type = FOLD[dep.type] ?? dep.type
    if (!DEP_TYPES.has(type)) continue
    await store.issues.addIssueDep(issueId(dep.fromId), issueId(dep.toId), type as never)
    deps++
  }
})
note('issues written', { issues: issues.length, deps })
const sessions: { id: string; createdAt: string; owner: string }[] = []
for (let at = 0; at < corpus.sessions.length; at += CHUNK) {
  await store.transact(async () => {
    for (const session of corpus.sessions.slice(at, at + CHUNK)) {
      const id = sessionId(session.id)
      const owner = ownerOf(session.id)
      const machine = machines[bucketOf(session.id, machines.length)]!
      sessions.push({ id, createdAt: session.createdAt, owner })
      // History: every corpus session has ended (its machine is not online any more).
      await seedSessionRow(store, fixtureWriteScope(), {
        id,
        ownerUserId: owner,
        agentKind: session.agentKind,
        cwd: session.cwd,
        title: session.title,
        name: null,
        originKind: 'spawn',
        conversationId: null,
        resumeKind: session.resumeKind,
        resumeValue: session.resumeValue,
        status: 'exited',
        exitCode: 0,
        durableLabel: `podium-${id}`,
        createdAt: session.createdAt,
        finalActivityAt: session.finalActivityAt,
        lastOutputAt: null,
        lastInputAt: null,
        lastResumedAt: null,
        archived: session.archived,
        workState: null,
        machineId: machine.id,
        issueId: session.issueId && known.has(session.issueId) ? issueId(session.issueId) : null,
        stoppedAt: session.stoppedAt ?? session.finalActivityAt,
      } as never)
    }
  })
}
await store.close()
note('sessions written', { sessions: sessions.length })
note('task records written', { rows: writeTaskRecords(path) })

// ---- 3. the delivery ledger, as bulk history ----------------------------------------------------
const WORDS = (
  'the a to of and in that is for it with as was on be by this are or from at an but not have ' +
  'session issue server machine move test build branch commit review change file worker queue ' +
  'prompt agent result error retry wait read write update check run fix lane merge schema table ' +
  'row index search sync feed client phone desktop web terminal output input history transcript ' +
  'artifact upload member owner invitation workspace package digest grant import export hosted'
).split(' ')
let rng = SEED >>> 0
const next = () => {
  rng = (rng + 0x6d2b79f5) >>> 0
  let t = rng
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const body = (n: number) => {
  const target = Math.max(40, Math.round(BODY_BYTES * (0.2 + next() * 1.6)))
  const parts: string[] = [`[#${n}]`]
  let length = parts[0]!.length
  while (length < target) {
    const word = WORDS[Math.floor(next() * WORDS.length)]!
    parts.push(word)
    length += word.length + 1
    if (next() < 0.06) {
      parts.push('.\n')
      length += 2
    }
  }
  return parts.join(' ')
}
const uuid = (n: number) => benchUuid(SEED, 'message', String(n))
const raw = new Database(path)
raw.run('pragma journal_mode = wal')
raw.run('pragma synchronous = normal')
const insert = raw.prepare(
  `insert into messages (workspace_id, id, thread_id, in_reply_to, from_kind, from_session, actor_kind, actor_id,
     on_behalf_of, to_kind, to_id, kind, urgency, lifecycle, body, created_at, delivery_status, delivered_at,
     delivered_to, hop, expects_response)
   values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'session', ?, 'message', ?, 'wait', ?, ?, 'confirmed', ?, ?, 0, 0)`,
)
let bytes = 0
let thread = ''
let previous = ''
const BATCH = 10_000
for (let at = 0; at < MESSAGES; at += BATCH) {
  raw.transaction(() => {
    for (let n = at; n < Math.min(MESSAGES, at + BATCH); n++) {
      const target = sessions[Math.floor(next() * sessions.length)]!
      const id = uuid(n)
      const fresh = thread === '' || next() < 0.35
      if (fresh) thread = id
      const fromPerson = next() < 0.6
      const created = new Date(
        Date.parse(target.createdAt) + Math.floor(next() * 3_600_000),
      ).toISOString()
      const text = body(n)
      bytes += text.length
      insert.run(
        WS,
        id,
        thread,
        fresh ? null : previous,
        fromPerson ? 'operator' : 'agent',
        fromPerson ? null : sessions[Math.floor(next() * sessions.length)]!.id,
        fromPerson ? 'user' : 'agent',
        fromPerson ? target.owner : 'agent',
        target.owner,
        target.id,
        next() < 0.8 ? 'fyi' : 'next-turn',
        text,
        created,
        created,
        target.id,
      )
      previous = id
    }
  })()
  if ((at / BATCH) % 10 === 0)
    note('ledger', { rows: Math.min(MESSAGES, at + BATCH), mb: Math.round(bytes / 1048576) })
}
// Every record kind reloads in every client app at the next start (a data migration's bump).
raw.run('update sync_kind set generation = generation + 1')
raw.run('pragma wal_checkpoint(truncate)')
const pages = raw.query('pragma page_count').get() as { page_count: number }
const free = raw.query('pragma freelist_count').get() as { freelist_count: number }
const size = raw.query('pragma page_size').get() as { page_size: number }
raw.close()
// For the live setup: an ended session of the history (queued mail waits for it).
await Bun.write(
  join(dirname(path), 'rig-seed.json'),
  JSON.stringify({
    endedSessionId: sessions[0]!.id,
    issues: issues.length,
    sessions: sessions.length,
    messages: MESSAGES,
  }),
)
note('done', {
  messages: MESSAGES,
  bodyMb: Math.round(bytes / 1048576),
  fileMb: Math.round((pages.page_count * size.page_size) / 1048576),
  usedMb: Math.round(((pages.page_count - free.freelist_count) * size.page_size) / 1048576),
})
