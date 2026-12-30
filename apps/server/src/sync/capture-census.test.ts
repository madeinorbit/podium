/**
 * THE WRITE CENSUS: EVERY POSTGRES WRITE ON A SOURCE TABLE IS A CAPTURE FORM (POD-6982,
 * POD-6958 design 2.5).
 *
 * A trigger catches every write; a capture form only the writes that use it. So every
 * registered query definition (the store's, the sync adapter's, and those of any other
 * server file that defines one) is built, at each family shape, on a Postgres drizzle
 * instance over the Postgres tables (as the dialect census builds them), and its SQL is
 * read for INSERT, UPDATE and DELETE statements on source tables (and on tables whose
 * deletion cascades to one) that are not capture forms (`sync/capture-pg.ts`,
 * `uncapturedWrites`). An update that assigns only columns no source reads is not one:
 * it captures nothing.
 *
 * Until the binding tasks land, their files make plain writes; each file's count is
 * listed with the task that converts it ({@link PENDING_CAPTURE}). The counts must equal
 * what the census finds, so they only fall, and a plain write in any other file fails at
 * once. A planted plain UPDATE of a source table fails the census; the same write
 * through `captureWrite` passes it.
 *
 * Database-free: it opens a SQLite store in memory only to reach the definitions made
 * inside methods. Raw statements outside the query definitions (driver, migrator,
 * backup, repair, the test seeds) are SQLite-only paths and are not read here.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SqlDatabase } from '@podium/runtime/sqlite'
import { pgSyncTables } from '@podium/sync/adapters/pg/schema'
import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as pgSchema from '../migrations/pg/schema'
import { askingNeeded } from '../migrations/session-asks-user'
import type { SessionStore } from '../store'
import type { bindingFor } from '../store/executor/binding'
import type { QueryClient } from '../store/executor/driver'
import { buildPgStoreDrizzle } from '../store/executor/pg-drizzle'
import type { StoreDrizzle } from '../store/executor/sync-drizzle'
import { WORKSPACE } from '../store/executor/sync-drizzle'
import { openCapturedWrites } from '../test-support/capture-reach'
import {
  FAMILY_SHAPES,
  isFragment,
  type KeyedDefinition,
  keyedDefinitions,
  REPO_ROOT,
  reachMethodDefinitions,
  type SourceTree,
  trackedSources,
} from '../test-support/definition-census'
import { openTestStore } from '../test-support/open-test-store'
import { queryDefinitionSites } from '../test-support/prepared-census'
import { unmaintainedAskingWrites } from './asking-pg'
import {
  captureWrite,
  cascadesReachingSources,
  renderedWrites,
  uncapturedWrites,
} from './capture-pg'

const PG_TABLES = Object.freeze({ ...pgSchema, ...pgSyncTables })
type Tables = ReturnType<typeof bindingFor>

/** A Postgres drizzle instance over the twins whose client refuses to run anything. */
function pgRecordingDrizzle(): StoreDrizzle {
  const refuse = (): never => {
    throw new Error('the write census builds queries; it never runs them')
  }
  const client: QueryClient = {
    run: refuse,
    get: refuse,
    all: refuse,
    writeGet: refuse,
    writeAll: refuse,
    batch: refuse,
  }
  return buildPgStoreDrizzle(client, PG_TABLES)
}

/** The SQL of every statement in what a definition built (a prepared query, a raw one, or a bundle). */
function sqlOf(built: unknown, depth = 0): string[] {
  if (built === null || typeof built !== 'object') return []
  const query = built as { getQuery?: () => { sql: string }; toSQL?: () => { sql: string } }
  if (typeof query.getQuery === 'function') return [query.getQuery().sql]
  if (typeof query.toSQL === 'function' && !isFragment(built)) return [query.toSQL().sql]
  if (depth < 2) return Object.values(built).flatMap((value) => sqlOf(value, depth + 1))
  return []
}

// ---------------------------------------------------------------------------
// The write census
// ---------------------------------------------------------------------------

/**
 * The plain Postgres writes on source tables each binding file still makes, counted by
 * the census, and the task that turns them into capture forms (design section 5). The
 * count must equal what the census finds: a file's count only falls as its task lands,
 * and a write in a file not listed fails at once.
 */
const PENDING_CAPTURE: ReadonlyMap<string, { readonly task: string; readonly writes: number }> =
  new Map()

/**
 * Definitions whose plain writes on source tables are deliberate, each with why; never a capture
 * form and never counted. Only the workspace purge (POD-8495): it deletes a deleted workspace's
 * rows after every client app of it was drained, and its change log (`changes`), kinds and feed
 * row go in the same purge, so no reader is left for a captured change, and the sessions whose
 * asks_user flag an input write would keep go too.
 */
const PLAIN_BY_DESIGN: ReadonlyMap<string, string> = new Map(
  [
    'apps/server/src/store/workspace-purge.ts:purgeBatch',
    'apps/server/src/store/workspace-purge.ts:clearSelfReferences',
  ]
    .map((key) => [
      key,
      "The workspace purge (POD-8495) deletes a deleted workspace's rows together with its change log and feed: no reader is left for a captured change.",
    ])
    .concat(
      [
        'apps/server/src/store/workspace-package.ts:insertRows',
        'apps/server/src/store/workspace-package.ts:setSelfReferences',
        'apps/server/src/store/workspace-package.ts:writeImportState',
        'apps/server/src/store/workspace-package.ts:writeMoveRotation',
        'apps/server/src/store/workspace-package.ts:deleteImportState',
      ].map((key) => [
        key,
        'The workspace package importer (POD-9039) writes into a workspace suspended importing, under a new feed with an empty change log: every client app loads it from the start, so no reader is left for a captured change.',
      ]),
    ) as [string, string][],
)

/** {@link uncapturedOf} less {@link PLAIN_BY_DESIGN}, and the listed keys it still finds. */
function withoutPlainByDesign(found: Map<string, string[]>): {
  readonly rest: Map<string, string[]>
  readonly listed: ReadonlySet<string>
} {
  const rest = new Map([...found].filter(([key]) => !PLAIN_BY_DESIGN.has(key)))
  return { rest, listed: new Set([...found.keys()].filter((key) => PLAIN_BY_DESIGN.has(key))) }
}

/** One definition's plain writes on source tables, as the census reports them. */
function uncapturedOf(
  keyed: readonly Pick<KeyedDefinition, 'key' | 'definition'>[],
  violations: typeof uncapturedWrites = uncapturedWrites,
): Map<string, string[]> {
  const db = pgRecordingDrizzle()
  const out = new Map<string, string[]>()
  for (const { key, definition } of keyed) {
    const shapes: readonly (string | number | undefined)[] =
      definition.kind === 'family' ? (FAMILY_SHAPES.get(key) ?? []) : [undefined]
    for (const shape of shapes) {
      let built: unknown
      try {
        built = (definition.build as (db: unknown, key: unknown) => unknown)(db, shape)
      } catch {
        continue // the dialect census reports a definition that does not build on Postgres
      }
      for (const text of sqlOf(built)) {
        for (const write of violations(text)) {
          const line = `${write.op === 'i' ? 'insert into' : write.op === 'u' ? 'update' : 'delete from'} ${write.table}`
          out.set(key, [...new Set([...(out.get(key) ?? []), line])])
        }
      }
    }
  }
  return out
}

/** Whether a rendered Postgres write adds to the capture: a capture form that captures something. */
const capturing = (text: string) => (/"?sync_capture"?/.test(text) ? renderedWrites(text) : [])

/**
 * Public methods that run a captured write with no change-log commit in sight, each with why the
 * write is still never refused (POD-9189). The list is the audit: a new method is either safe by
 * its own code (the hook or the `WriteScope`, `test-support/capture-reach.ts`) or added here
 * after every caller was read.
 */
const COMMITTED_BY_CALLER: ReadonlyMap<string, string> = new Map(
  (
    [
      [
        'Writes a `workspace_meta` key no record is built from (POD-9342, POD-9347, POD-9335): no trigger captures it.',
        [
          'store/settings.ts:saveProjectReceipt',
          'store/settings.ts:forgetProjects',
          'store/settings.ts:saveSandboxSetup',
          'store/settings.ts:advanceCloudSleepRevision',
        ],
      ],
      [
        'Its service calls it inside its own change-log commit; checked caller by caller (POD-9189).',
        [
          'store/agent-profiles.ts:insert',
          'store/agent-profiles.ts:update',
          'store/agent-profiles.ts:delete',
          'store/checkouts.ts:apply',
          'store/events.ts:addSubscription',
          'store/events.ts:removeSubscription',
          'store/events.ts:setSubscriptionEnabled',
          'store/housekeeping.ts:expireQueued',
          'store/issues.ts:setIssueLabels',
          'store/issues.ts:addIssueDep',
          'store/issues.ts:removeIssueDep',
          'store/issues.ts:purgeIssueUserState',
          'store/issues.ts:deleteIssueChildRows',
          'store/observation-checkpoints.ts:rebindExact',
          'store/observation-checkpoints.ts:purge',
          'store/person-memory.ts:insertFact',
          'store/person-memory.ts:reinforceFact',
          'store/person-memory.ts:replaceFact',
          'store/person-memory.ts:restoreFact',
          'store/person-memory.ts:rewriteFact',
          'store/person-memory.ts:setTier',
          'store/person-memory.ts:deleteFact',
          'store/sessions.ts:detachDanglingIssueReferences',
          'store/sessions.ts:addPin',
          'store/sessions.ts:removePinsOf',
          'store/sessions.ts:removePin',
          'store/sessions.ts:setTabOrder',
          'store/user-preferences.ts:set',
          'store/user-preferences.ts:clear',
          'store/workflows.ts:insertWorkflow',
          'store/workflows.ts:insertRevision',
          'store/workflows.ts:publishRevision',
          'store/workflows.ts:setBinding',
          'store/workflows.ts:insertRun',
          'store/workflows.ts:updateRunStatus',
          'store/workflows.ts:updateStep',
          'store/workflows.ts:assignStep',
          'store/workflows.ts:resetStep',
        ],
      ],
      [
        "`compareDraftDoc` answers whether the draft's listed time moves, and its caller commits when it does; ordinary typing captures nothing.",
        [
          'store/sessions.ts:setDraftDoc',
          'store/sessions.ts:compareDraftDoc',
          'store/sessions.ts:clearDraftIfText',
          'store/sessions.ts:restoreDraftIfEmpty',
        ],
      ],
      [
        'It writes a `workspace_meta` or `meta` key no record reads, so it captures nothing.',
        [
          'store/chat-items.ts:saveCopyProgress',
          'store/issues.ts:backfillLegacyWorktreeMachineIds',
          'store/server-secrets.ts:ensureInstallationIdentity',
          'store/settings.ts:legacyMutationReceiptCutoff',
          'store/settings.ts:saveNoticeMailState',
          'store/settings.ts:recordSetupEnrollment',
          'store/settings.ts:finishSetup',
          'store/settings.ts:completeDataMigration',
          'store/settings.ts:recordAppliedMembershipVersion',
          'store/settings.ts:saveClientLogLevel',
          'store/settings.ts:saveClientLogLevelAnswer',
          'store/settings.ts:recordLegacyIdentityLinksImported',
          'store/sign-in-carry-over.ts:writePeriodEndIfAbsent',
          'store/update-recovery.ts:insertHostedGrantValue',
        ],
      ],
      [
        "It changes only questions the record's row filter leaves out, so it captures nothing.",
        [
          'store/interactions.ts:recordDelivery',
          'store/interactions.ts:retireClaimed',
          'store/interactions.ts:pruneResolvedBefore',
        ],
      ],
      [
        "The settings repository's own capture hook (`setSettings`, `inSettingsCommit`) commits it.",
        [
          'store/settings.ts:updateDeployment',
          'store/settings.ts:ensureTelemetryIdentity',
          'store/settings.ts:setSettings',
          'store/settings.ts:setSettingsFor',
          'store/settings.ts:applyPreferencePatch',
        ],
      ],
      [
        "Its one caller, the update recovery store, writes it through the machine records' commit.",
        ['store/update-recovery.ts:writeUpdateRecoveryValue'],
      ],
      [
        "It takes captured changes out: the change-log commit's own drain, or the workspace purge and package import, which leave no reader.",
        [
          'packages/sync/src/adapters/sqlite/sync-repository.ts:drainCapture',
          'packages/sync/src/adapters/sqlite/sync-repository.ts:retireCapture',
          'store/workspace-purge.ts:discardCapture',
          'store/workspace-package.ts:discardCapture',
        ],
      ],
    ] as [string, string[]][]
  ).flatMap(([why, keys]) => keys.map((key): [string, string] => [key, why])),
)

const fileOf = (key: string): string => key.slice(0, key.indexOf(':'))

const SOURCE: SourceTree = {
  list: (dir) =>
    readdirSync(join(REPO_ROOT, dir), { recursive: true }).map((entry) =>
      relative(REPO_ROOT, join(REPO_ROOT, dir, String(entry)))
        .split('\\')
        .join('/'),
    ),
  read: (file) => readFileSync(join(REPO_ROOT, file), 'utf8'),
}

/**
 * The files the write census reads: the shared definition census's, and every other
 * production file of the server that defines a query (`modules/operations/store.ts`,
 * `modules/updates/recovery-store.ts`). A write on a source table is a write wherever
 * its definition lives.
 */
function writeCensusSources(tree: SourceTree): string[] {
  const shared = trackedSources(tree)
  const elsewhere = tree
    .list('apps/server/src')
    .filter(
      (path) =>
        path.endsWith('.ts') &&
        !path.startsWith('apps/server/src/store/') &&
        !path.startsWith('apps/server/src/test-support/') &&
        !path.includes('.test.') &&
        !path.includes('.type-test.') &&
        queryDefinitionSites(path, tree.read(path)).length > 0,
    )
  return [...shared, ...elsewhere]
}

describe('the write census (design 2.5)', () => {
  let store: SessionStore
  let keyed: KeyedDefinition[]
  let sources: string[]
  let shared: string[]
  beforeAll(async () => {
    store = await openTestStore(':memory:')
    await reachMethodDefinitions(store, (store as unknown as { db: SqlDatabase }).db)
    sources = writeCensusSources(SOURCE)
    shared = trackedSources(SOURCE)
    const sharedSet = new Set(shared)
    // A module outside the shared census registers its definitions when it is imported.
    for (const file of sources.filter((path) => !sharedSet.has(path)))
      await import(pathToFileURL(join(REPO_ROOT, file)).href)
    keyed = keyedDefinitions(sources, SOURCE).keyed
  }, 60_000)
  afterAll(async () => {
    await store?.close()
  })

  it('finds a capture form for every Postgres write on a source table, less the pending ones', () => {
    const { rest: found, listed } = withoutPlainByDesign(uncapturedOf(keyed))
    // No stale entry: each listed definition still makes plain writes.
    expect([...PLAIN_BY_DESIGN.keys()].filter((key) => !listed.has(key))).toEqual([])
    const byFile = new Map<string, number>()
    for (const [key, lines] of found)
      byFile.set(fileOf(key), (byFile.get(fileOf(key)) ?? 0) + lines.length)
    const report = [...byFile]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([file, writes]) => `${file}: ${writes}`)
    const detail = [...found]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, lines]) => `${key}: ${lines.join(', ')}`)
    console.log(
      `write census: ${[...found.values()].flat().length} plain writes on source tables\n  ${report.join('\n  ')}\n${detail.join('\n')}`,
    )
    expect(Object.fromEntries(byFile)).toEqual(
      Object.fromEntries([...PENDING_CAPTURE].map(([file, { writes }]) => [file, writes])),
    )
  })

  it('finds a change-log commit behind every captured write, less the listed callers', () => {
    const byFile = new Map<string, Set<string>>()
    for (const key of uncapturedOf(keyed, capturing).keys()) {
      const names = byFile.get(fileOf(key)) ?? new Set()
      byFile.set(fileOf(key), names.add(key.slice(key.indexOf(':') + 1)))
    }
    // The finder sees captured writes at all: the sessions store has many.
    expect(byFile.get('apps/server/src/store/sessions.ts')?.size).toBeGreaterThan(5)
    const open = [...byFile].flatMap(([file, names]) =>
      openCapturedWrites(file, SOURCE.read(file), names).map(({ name, through }) => ({
        key: `${file.replace('apps/server/src/', '')}:${name}`,
        through: through.join(', '),
      })),
    )
    expect(
      open
        .filter(({ key }) => !COMMITTED_BY_CALLER.has(key))
        .map(({ key, through }) => `${key} (${through})`),
      'These write a synced row and neither run through a change-log commit (`throughChangeLog`) nor take a `WriteScope`. In production such a write is refused at commit. Use one of the two; list a method in COMMITTED_BY_CALLER only after checking every caller.',
    ).toEqual([])
    // No stale entry: each listed method is still open.
    const found = new Set(open.map(({ key }) => key))
    expect([...COMMITTED_BY_CALLER.keys()].filter((key) => !found.has(key))).toEqual([])
  })

  it('finds a planted write with no commit, and accepts the hook and the scope', () => {
    const planted = (body: string) =>
      openCapturedWrites(
        'planted.ts',
        `const flag = prepared((db, t) => captureWrite(db.update(t.sessions)))
         export class Planted { ${body} }`,
        new Set(['flag']),
      ).map(({ name }) => name)
    // The shape the copy of older chat items had: a private write reached from a public method.
    expect(
      planted(`async copyOlder(id) { await this.mark(id) }
               private async mark(id) { await flag(this.db).run({ id }) }`),
    ).toEqual(['copyOlder'])
    expect(
      planted(`async mark(id) {
                 await throughChangeLog(this.hook, async () => await flag(this.db).run({ id }))
               }`),
    ).toEqual([])
    expect(
      planted(`async mark(_scope: WriteScope, id: string) { await flag(this.db).run({ id }) }`),
    ).toEqual([])
  })

  it('reads the definitions of every server file that defines a query', () => {
    expect(shared).toContain('apps/server/src/modules/operations/store.ts')
    const keyedFiles = new Set(keyed.map(({ key }) => fileOf(key)))
    const defining = sources.filter(
      (file) => queryDefinitionSites(file, SOURCE.read(file)).length > 0,
    )
    expect(defining.filter((file) => !keyedFiles.has(file))).toEqual([])
  })

  it('maintains asks_user in every Postgres definition that writes a trigger input', () => {
    expect([
      ...withoutPlainByDesign(
        uncapturedOf(keyed, (text) => unmaintainedAskingWrites(text, renderedWrites(text))),
      ).rest,
    ]).toEqual([])
    // No current FK cascades into a watched input. Refuse a new one until its
    // post-cascade image is included, instead of silently leaving a stale flag.
    expect(
      cascadesReachingSources().filter((edge) =>
        askingNeeded(edge.child, edge.action === 'cascade' ? 'd' : 'u', edge.nulls),
      ),
    ).toEqual([])
  })

  it('rejects planted bypasses of every asking input, including a capture form without maintenance', () => {
    const db = pgRecordingDrizzle()
    const t = PG_TABLES as unknown as Tables
    const writes = [
      () =>
        db
          .update(t.sessions)
          .set({ archived: true })
          .where(eq(t.sessions.id, sql.placeholder('id') as never)),
      () =>
        db.insert(t.sessions).values({
          workspaceId: WORKSPACE,
          id: 's',
          agentKind: 'codex',
          cwd: '/repo',
          title: 's',
          originKind: 'spawn',
          status: 'live',
          durableLabel: 's',
          createdAt: '2026-11-17T00:00:00.000Z',
          finalActivityAt: '2026-11-17T00:00:00.000Z',
        } as never),
      () => db.delete(t.offers).where(eq(t.offers.sessionId, sql.placeholder('id') as never)),
      () =>
        db
          .update(t.offers)
          .set({ createdAt: '2026-11-17T00:00:00.000Z' })
          .where(eq(t.offers.sessionId, sql.placeholder('id') as never)),
    ]
    for (const write of writes) {
      const plain = write().toSQL().sql
      expect(unmaintainedAskingWrites(plain, renderedWrites(plain))).toHaveLength(1)
      const wrapped = captureWrite(write()).toSQL().sql
      expect(unmaintainedAskingWrites(wrapped, renderedWrites(wrapped))).toEqual([])
      const bypass = wrapped.replaceAll('__asks_', '__bypass_')
      expect(unmaintainedAskingWrites(bypass, renderedWrites(bypass))).toHaveLength(1)
    }
  })

  it('fails on a planted plain UPDATE of a source table, and passes it wrapped', () => {
    const planted = (wrap: boolean): Pick<KeyedDefinition, 'key' | 'definition'> => ({
      key: 'apps/server/src/planted.ts:setTitle',
      definition: {
        kind: 'prepared',
        scope: 'workspace',
        site: new Error(),
        build: ((db: StoreDrizzle) => {
          const t = PG_TABLES as unknown as Tables
          const write = db
            .update(t.issues)
            .set({ title: sql.placeholder('title') as never })
            .where(eq(t.issues.id, sql.placeholder('id') as never))
          return (wrap ? captureWrite(write) : write).prepare()
        }) as never,
      },
    })
    expect([...uncapturedOf([planted(false)])]).toEqual([
      ['apps/server/src/planted.ts:setTitle', ['update issues']],
    ])
    expect([...uncapturedOf([planted(true)])]).toEqual([])
  })
})
