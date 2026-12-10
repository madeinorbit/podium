/**
 * Seed one arm's isolated state directory from an exported corpus (POD-6146).
 *
 * The rows are written through the ARM's own store (`--checkout`), so each arm gets a
 * database built by its own schema and repositories. The corpus itself comes from
 * `corpus-export.ts`, written once by the harness checkout, so both arms hold the same
 * facts. Nothing here touches a live instance: the database path must be inside a
 * bench root.
 *
 * Usage: bun --conditions=@podium/source scripts/server-data-bench/seed.ts
 *          --checkout=<arm checkout> --corpus=<corpus.json> --db=<state>/podium.db --out=<fixture.json>
 */
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CLAUDE_CODE_HARNESS_KIND } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { seedSessionRow } from '../../apps/server/src/test-support/session-row-seed'
import type { BenchCorpus } from './corpus-export'

/** Deterministic UUID-shaped id, so the same corpus always seeds the same ids. */

/**
 * The corpus carries live dependency spellings that the fixed-dependency-types
 * migration (POD-6100 D7) folds onto its list and the `issue_deps.type` CHECK
 * now refuses: `waits-on` and one `bogus` edge in cell h1a1 (POD-6189). Seed
 * them as the migration rewrites them, so both arms get the same edges.
 */
const FOLDED_DEP_TYPES: Readonly<Record<string, string>> = {
  blocks: 'blocked-by',
  'waits-on': 'blocked-by',
  duplicate: 'duplicates',
  tracks: 'related',
  'caused-by': 'related',
  validates: 'related',
}
const DEP_TYPES = new Set(['blocked-by', 'related', 'discovered-from', 'supersedes', 'duplicates'])

export function benchUuid(seed: number, kind: string, id: string): string {
  const hex = createHash('sha256').update(`${seed}:${kind}:${id}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/** Stable bucket in [0, n) for a corpus id. */
export function bucketOf(id: string, n: number): number {
  return createHash('sha256').update(id).digest().readUInt32BE(0) % n
}

export interface BenchFixture {
  cell: string
  seed: number
  machines: Array<{
    id: string
    name: string
    token: string
    liveSessionIds: string[]
    sessionIds: string[]
  }>
  issueIds: string[]
  sessionIds: string[]
  counts: {
    issues: number
    sessions: number
    liveSessions: number
    repos: number
    deps: number
    machines: number
  }
}

/** Every parent before its children (the parent column is a foreign key); seq order otherwise. */
export function parentsFirst<T extends { id: string; seq: number; parentId: string | null }>(
  issues: readonly T[],
): T[] {
  const byId = new Map(issues.map((issue) => [issue.id, issue]))
  const out: T[] = []
  const placed = new Set<string>()
  const place = (issue: T, trail: Set<string>) => {
    if (placed.has(issue.id)) return
    const parent = issue.parentId ? byId.get(issue.parentId) : undefined
    if (parent && !trail.has(parent.id)) place(parent, new Set([...trail, issue.id]))
    placed.add(issue.id)
    out.push(issue)
  }
  for (const issue of [...issues].sort((a, b) => a.seq - b.seq)) place(issue, new Set())
  return out
}

/**
 * The store analysed the database when it opened, before any corpus row was
 * written, and boot re-analyses only the tables that have grown tenfold since
 * (POD-6223). Analysing the seeded corpus here gives every arm's template the
 * statistics a production server holds for the same rows; each arm's own boot
 * then applies its statistics policy to them. Same sample bound as the server.
 */
function analyseSeeded(path: string): void {
  const db = new Database(path)
  try {
    db.exec('PRAGMA analysis_limit = 1000')
    db.exec('ANALYZE')
  } finally {
    db.close()
  }
}

const CLOSED_REASONS = new Set(['done', 'wontfix', 'duplicate', 'superseded', 'obsolete'])

async function seed(args: Record<string, string>): Promise<BenchFixture> {
  const checkout = args.checkout!
  const corpus = JSON.parse(readFileSync(args.corpus!, 'utf8')) as BenchCorpus
  const { SessionStore } = await import(join(checkout, 'apps/server/src/store.ts'))
  const model = await import(join(checkout, 'packages/model/src/index.ts'))
  // The fixture is seeded below the change log, as a pre-capture build seeds
  // it: a store that installs its change capture only when a log attaches
  // (POD-6920; an older checkout ignores the option).
  const store = await SessionStore.open(args.db!, undefined, { changeCapture: 'whenLogAttaches' })
  const owner = await model.firstAdminMemberId(store)
  model.primeFirstAdminMember(owner)
  // A fresh install mints its update signing key at first boot, before any machine
  // enrolls; a server that finds enrolled machines and no key refuses to start.
  const signingKey = join(checkout, 'packages/runtime/src/update-signing-key.ts')
  if (existsSync(signingKey))
    (await import(signingKey)).readOrCreateUpdateSigningKey(dirname(args.db!))
  const issueId = (id: string) => `iss_${benchUuid(corpus.seed, 'issue', id)}`
  const machines = corpus.machines.map((machine, index) => ({
    id: benchUuid(corpus.seed, 'machine', machine.id),
    name: machine.name,
    hostname: machine.hostname,
    token: `bench-${corpus.cell}-${corpus.seed}-${index}`,
    liveSessionIds: [] as string[],
    sessionIds: [] as string[],
  }))
  const machineFor = (id: string) => machines[bucketOf(id, machines.length)]!
  let deps = 0
  await store.transact(async () => {
    for (const machine of machines) {
      await store.machines.upsertMachine({
        id: machine.id,
        name: machine.name,
        hostname: machine.hostname,
        tokenHash: createHash('sha256').update(machine.token).digest('hex'),
        ownerUserId: owner,
        assignment: { server: false, agentExecution: true },
      })
    }
    for (const [index, path] of corpus.repos.entries()) {
      await store.repos.addRepo(path, machines[index % machines.length]!.id)
    }
  })
  const issues = parentsFirst(corpus.issues)
  const known = new Set(issues.map((issue) => issue.id))
  const chunk = 500
  for (let start = 0; start < issues.length; start += chunk) {
    await store.transact(async () => {
      for (const issue of issues.slice(start, start + chunk)) {
        const closed = issue.stage === 'done' || issue.stage === 'cancelled'
        await store.issues.upsertIssue(fixtureWriteScope(), {
          id: issueId(issue.id),
          ownerUserId: owner,
          visibility: 'personal',
          createdByActor: owner,
          createdByOnBehalfOf: owner,
          repoPath: issue.repoPath ?? '/bench-unassigned',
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
            ? CLOSED_REASONS.has(issue.closedReason ?? '')
              ? issue.closedReason
              : 'done'
            : null,
          closedAt: closed ? (issue.closedAt ?? issue.updatedAt) : null,
          supersededBy: null,
          duplicateOf: null,
          estimateMin: null,
          needsHuman: issue.needsHuman,
          humanQuestion: null,
        })
      }
    })
  }
  await store.transact(async () => {
    for (const dep of corpus.deps) {
      if (!known.has(dep.fromId) || !known.has(dep.toId)) continue
      const type = FOLDED_DEP_TYPES[dep.type] ?? dep.type
      // An edge whose type the fixed list does not know is dropped, as the
      // migration drops it; a database without the list's CHECK keeps the rest.
      if (!DEP_TYPES.has(type)) continue
      await store.issues.addIssueDep(issueId(dep.fromId), issueId(dep.toId), type)
      deps++
    }
  })
  const sessionIds: string[] = []
  for (let start = 0; start < corpus.sessions.length; start += chunk) {
    await store.transact(async () => {
      for (const session of corpus.sessions.slice(start, start + chunk)) {
        const id = benchUuid(corpus.seed, 'session', session.id)
        const machine = machineFor(session.id)
        machine.sessionIds.push(id)
        if (session.status === 'live') machine.liveSessionIds.push(id)
        sessionIds.push(id)
        // The corpus carries plain strings; the bench seeds them as the row's branded values.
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
          status: session.status,
          exitCode: session.status === 'exited' ? 0 : null,
          durableLabel: `podium-${id}`,
          createdAt: session.createdAt,
          lastActiveAt: session.lastActiveAt,
          lastOutputAt: null,
          lastInputAt: null,
          lastResumedAt: null,
          archived: session.archived,
          workState: null,
          machineId: machine.id,
          headless: session.headless,
          issueId: session.issueId && known.has(session.issueId) ? issueId(session.issueId) : null,
          stoppedAt: session.stoppedAt,
        } as unknown as Parameters<typeof seedSessionRow>[2])
      }
    })
  }
  await store.close()
  analyseSeeded(args.db!)
  return {
    cell: corpus.cell,
    seed: corpus.seed,
    machines: machines.map(({ id, name, token, liveSessionIds, sessionIds }) => ({
      id,
      name,
      token,
      liveSessionIds,
      sessionIds,
    })),
    issueIds: issues.map((issue) => issueId(issue.id)),
    sessionIds,
    counts: {
      issues: issues.length,
      sessions: sessionIds.length,
      liveSessions: machines.reduce((n, machine) => n + machine.liveSessionIds.length, 0),
      repos: corpus.repos.length,
      deps,
      machines: machines.length,
    },
  }
}

export function parseArgs(argv: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    argv
      .filter((arg) => arg.startsWith('--'))
      .map((arg) => {
        const at = arg.indexOf('=')
        return at < 0 ? [arg.slice(2), 'true'] : [arg.slice(2, at), arg.slice(at + 1)]
      }),
  )
}

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2))
  for (const name of ['checkout', 'corpus', 'db', 'out'])
    if (!args[name]) throw new Error(`seed.ts: --${name} is required`)
  const fixture = await seed(args)
  writeFileSync(args.out!, JSON.stringify(fixture, null, 2))
  console.log(JSON.stringify(fixture.counts))
}
