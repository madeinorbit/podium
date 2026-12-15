// workspace-scoped (POD-6959)

import { createLogger } from '@podium/logger'
import {
  isMachinePathWithinRoot,
  machinePathKey,
  machinePathSeparator,
  normalizeRepoPath,
} from '@podium/model'
import { TRPCError } from '@trpc/server'
/**
 * Repos aggregate — owns the `repos` table (registered repo roots per machine,
 * origin URLs and the stable repo_id identity, #74).
 *
 * Cross-aggregate note: upgrading a repo's identity dual-writes the new
 * repo_id onto issues bucketed under it. That write is owned by the issues
 * repository and injected here as `assignRepoIdToIssuesUnder`.
 */

import { type MachineId, machinePathBasename, type RepoId } from '@podium/model'
import { derivePrefix, isValidPrefix } from '@podium/protocol'
import {
  and,
  asc,
  count,
  countDistinct,
  eq,
  isNotNull,
  isNull,
  notExists,
  notInArray,
  sql,
} from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { deriveRepoId, isPathFallbackRepoId } from '../repo-id'
import { captureWrite } from '../sync/capture-pg'
import type { TransactionUnit } from './executor/context'
import { dialectOf } from './executor/dialect-prepared'
import type { SqlRunResult } from './executor/driver'
import { applyAfterCommit, openSpanFrame } from './executor/executor'
import { currentOperation, operationSlot } from './executor/operation-scope'
import { currentReadScope, inExplicitReadScope, readScopeSlot } from './executor/read-scope'
import type {
  StoreTables,
  TransactionRunner,
  WorkspaceDb,
  WorkspaceQueries,
} from './executor/sync-drizzle'
import { inWorkspace, param, prepared, WORKSPACE } from './executor/sync-drizzle'
import { prefixUpperBound } from './prefix-range'
import type { TableWrites } from './table-writes'

const log = createLogger('server:store')

/** The comparison form of a repository path; shared with the daemon (POD-7674). */
export { normalizeRepoPath }

const registeredRepositoriesRevision = prepared((db, t) =>
  db
    .select({ value: t.workspaceMeta.value })
    .from(t.workspaceMeta)
    .where(inWorkspace(t.workspaceMeta, eq(t.workspaceMeta.key, param(t.workspaceMeta.key, 'key'))))
    .prepare(),
)
const raiseRegisteredRepositoriesRevision = prepared((db, t) =>
  captureWrite(
    db
      .insert(t.workspaceMeta)
      .values({ workspaceId: WORKSPACE, key: sql.placeholder('key'), value: '1' })
      .onConflictDoUpdate({
        target: [t.workspaceMeta.workspaceId, t.workspaceMeta.key],
        set: { value: sql`CAST(CAST(${t.workspaceMeta.value} AS integer) + 1 AS text)` },
      }),
  ).prepare(),
)

/**
 * Session places by cwd key range, per machine: `bounded` entries read
 * `from <= cwd < to`, `open` entries read `cwd >= from`.
 */
export interface RepoPlaces {
  readonly bounded: readonly (readonly [MachineId, string, string])[]
  readonly open: readonly (readonly [MachineId, string])[]
}

/** Is `path` the normalized root `root` or under it? Both already normalized. */
function rootContains(root: string, path: string): boolean {
  return isMachinePathWithinRoot(root, path)
}

// Every query this repository runs, prepared once per store [POD-6147]. The
// statements that WRITE `repos` or `repo_prefixes` are the exception in
// placement, not in kind: they are prepared inside their own method (see
// `repoWrites`).

/** INSERTION ORDER IS THE CONTRACT, not an incidental ordering: repo discovery
 *  documents that it depends on it (`resolveRepoOnMachine` takes the first row).
 *  SQLite reads it as `rowid`, which existing installs' rows were ordered by.
 *  Postgres keeps no insertion order, so there it is `added_at`, the instant the
 *  row was inserted (a rename keeps it, as it keeps the rowid), and the primary
 *  key breaks a tie within one millisecond. */
const registryRows = prepared((db, t) =>
  db
    .select({
      machineId: t.repos.machineId,
      path: t.repos.path,
      originUrl: t.repos.originUrl,
      repoId: t.repos.repoId,
    })
    .from(t.repos)
    .where(inWorkspace(t.repos))
    .orderBy(
      ...(dialectOf(db) === 'pg'
        ? [asc(t.repos.addedAt), asc(t.repos.machineId), asc(t.repos.path)]
        : [sql`rowid ASC`]),
    )
    .prepare(),
)

const registryPrefixes = prepared((db, t) =>
  db
    .select({
      repoId: t.repoPrefixes.repoId,
      prefix: t.repoPrefixes.prefix,
      defaultParentBranch: t.repoPrefixes.defaultParentBranch,
    })
    .from(t.repoPrefixes)
    .where(inWorkspace(t.repoPrefixes))
    .prepare(),
)

const allPrefixes = prepared((db, t) =>
  db
    .select({ prefix: t.repoPrefixes.prefix })
    .from(t.repoPrefixes)
    .where(inWorkspace(t.repoPrefixes))
    .prepare(),
)

const prefixOwner = prepared((db, t) =>
  db
    .select({ repoId: t.repoPrefixes.repoId })
    .from(t.repoPrefixes)
    .where(
      inWorkspace(
        t.repoPrefixes,
        eq(t.repoPrefixes.prefix, param(t.repoPrefixes.prefix, 'prefix')),
      ),
    )
    .prepare(),
)

const onePathOfRepo = prepared((db, t) =>
  db
    .select({ path: t.repos.path })
    .from(t.repos)
    .where(inWorkspace(t.repos, eq(t.repos.repoId, param(t.repos.repoId, 'repoId'))))
    .limit(1)
    .prepare(),
)

const draftSeqOf = prepared((db, t) =>
  db
    .select({ nextSeq: t.repoDraftSeq.nextSeq })
    .from(t.repoDraftSeq)
    .where(
      inWorkspace(
        t.repoDraftSeq,
        eq(t.repoDraftSeq.repoId, param(t.repoDraftSeq.repoId, 'repoId')),
      ),
    )
    .prepare(),
)

const upsertDraftSeq = prepared((db, t) =>
  db
    .insert(t.repoDraftSeq)
    .values({
      workspaceId: WORKSPACE,
      repoId: sql.placeholder('repoId'),
      nextSeq: sql.placeholder('nextSeq'),
    })
    .onConflictDoUpdate({
      target: [t.repoDraftSeq.workspaceId, t.repoDraftSeq.repoId],
      set: { nextSeq: sql.placeholder('nextSeq') },
    })
    .prepare(),
)

const repoPathsAndIdsOnMachine = prepared((db, t) =>
  db
    .select({ path: t.repos.path, repoId: t.repos.repoId })
    .from(t.repos)
    .where(inWorkspace(t.repos, eq(t.repos.machineId, param(t.repos.machineId, 'machineId'))))
    .prepare(),
)

const repoPathsOnMachine = prepared((db, t) =>
  db
    .select({ path: t.repos.path })
    .from(t.repos)
    .where(inWorkspace(t.repos, eq(t.repos.machineId, param(t.repos.machineId, 'machineId'))))
    .prepare(),
)

const reposMissingRepoId = prepared((db, t) =>
  db
    .select({ c: count() })
    .from(t.repos)
    .where(inWorkspace(t.repos, isNull(t.repos.repoId)))
    .prepare(),
)

const reposMissingPrefix = prepared((db, t) =>
  db
    .select({ c: countDistinct(t.repos.repoId) })
    .from(t.repos)
    .where(
      inWorkspace(
        t.repos,
        isNotNull(t.repos.repoId),
        notInArray(
          t.repos.repoId,
          db
            .select({ repoId: t.repoPrefixes.repoId })
            .from(t.repoPrefixes)
            .where(inWorkspace(t.repoPrefixes)),
        ),
      ),
    )
    .prepare(),
)

/** One repo row, by its primary key: placeholders `machineId` and `path`. */
function repoRowAt(t: StoreTables) {
  return inWorkspace(
    t.repos,
    eq(t.repos.machineId, param(t.repos.machineId, 'machineId')),
    eq(t.repos.path, param(t.repos.path, 'path')),
  )
}

/** A prepared builder write on `repos` / `repo_prefixes`, bound to the workspace.
 * Keep both execution methods of the bound view, rather than a generic run-only port. */
type RepoWrite = (db: WorkspaceDb) => {
  run(values: Record<string, unknown>): Promise<SqlRunResult>
  execute(values?: Record<string, unknown>): Promise<SqlRunResult>
}
/** A prepared write that returns the rows it changed. */
type RepoReturningWrite = (db: WorkspaceDb) => {
  all(values: Record<string, unknown>): Promise<unknown[]>
}

/** The four columns the held registry read materializes, as drizzle returns them. */
interface RegistryRow {
  machineId: MachineId
  path: string
  originUrl: string | null
  repoId: RepoId | null
}

interface RegistryRead {
  rows: RegistryRow[]
  prefixes: Map<string, string>
  baseBranches: Map<string, string>
}

/** One memo of the registry read, valid while the repository's write version holds. */
interface RegistryMemo {
  held?: { version: number; read: Promise<RegistryRead> }
}

export class ReposRepository {
  /** Registry roots change the repo identity a session's permanent draft ref
   *  carries: a registry write runs as a change-log commit (POD-6920). */
  sessionRecordWrite?: <T>(write: () => Promise<T>) => Promise<T>
  /**
   * THE REGISTRY READ IS NEVER HELD BETWEEN OPERATIONS (POD-8378).
   *
   * It used to be (POD-1638): one whole-table copy per process, dropped only by this
   * process's own writes, its table-write announcements and a SQLite `data_version`
   * check. On Postgres none of those sees another process's commit, so an api process
   * listed a folder another api process had added only once it wrote a repository itself.
   * A copy kept in step across processes is a whole-table copy (server-data.md, Caching
   * rule 6), so there is none: a read outside a transaction is memoised for its
   * OPERATION (one tRPC call, one daemon frame; {@link operationRegistry}) or its explicit
   * read scope, and read live otherwise. Inside a write span it is memoised per
   * transaction unit ({@link transactionRegistries}).
   *
   * What POD-1638 measured (24206 reads of the table in one second) came from a read per
   * SESSION in the projection; a projection pass now takes ONE resolver for its whole set
   * (`repoIdResolver`, POD-3257), so an operation reads the two tables once.
   *
   * EVERY MEMO IS EXACT FOR THIS PROCESS'S WRITES. Inside this class, every method that
   * writes `repos` or `repo_prefixes` calls {@link invalidateRegistry} before the write
   * (`store-repos-registry-cache-writers.test.ts` reads this file and fails a write path
   * that does not), and again after its commit. Outside it, the store announces writes per
   * table ({@link TableWrites}); `scripts/check-boundaries.ts`'s `cache-table-announcement`
   * rule refuses a write to either table that is not followed by an announcement naming it.
   * Another process's commit during one operation is seen by the next operation.
   */
  private readonly operationRegistry = operationSlot<RegistryMemo>(() => ({}))
  private readonly scopeRegistry = readScopeSlot<RegistryMemo>(() => ({}))
  /**
   * Transaction-local registry reads (POD-8329): one entry per live unit, shared
   * by its savepoints until a registry write. After a write, entries belong to
   * the innermost frame, so rollback cannot leave an uncommitted answer behind.
   * Each entry holds the raw repo rows, prefixes and base branches, keyed by its
   * unit/frame on this workspace's repository. Weak keys bound its lifetime to
   * that transaction; every repos/repo_prefixes write invalidates its version
   * through invalidateRegistry, including the table-write announcement.
   */
  private readonly transactionRegistries = new WeakMap<
    object,
    { version: number; read: Promise<RegistryRead> }
  >()
  private readonly registryWrittenUnits = new WeakSet<TransactionUnit>()
  private registryVersion = 0
  private readonly scope: WorkspaceDb
  protected readonly createOrJoinTransaction: TransactionRunner

  /**
   * THE `repos` / `repo_prefixes` WRITES, PREPARED INSIDE THEIR OWN METHOD
   * [POD-6147].
   *
   * Prepared once like every other statement here, but defined at the write
   * site rather than at module level: `store-repos-registry-cache-writers.test.ts`
   * requires every statement writing either table to sit inside a method that
   * calls `invalidateRegistry()` before it, and a module-level definition has
   * no method. Each is built on its method's first run, after that method's
   * invalidation, and held for the repository's life — one repository per
   * store, so this is once per store, as module-level `prepared` would be. A
   * statement two methods write (`insertPrefixIfAbsent`, `deleteRow`) is
   * defined, identically, in each.
   */
  private readonly repoWrites: {
    insertPrefixIfAbsent?: RepoWrite
    upsertPrefix?: RepoWrite
    insertRepoIfAbsent?: RepoReturningWrite
    renamePath?: RepoWrite
    deleteRow?: RepoWrite
    setOrigin?: RepoWrite
    rekeyPrefix?: RepoWrite
    setBaseBranch?: RepoWrite
    carryBaseBranch?: RepoReturningWrite
  } = {}

  constructor(
    queries: WorkspaceQueries,
    /** Issues-aggregate dual-write: stamp repoId onto issues under repoPath. */
    private readonly assignRepoIdToIssuesUnder: (repoId: RepoId, repoPath: string) => Promise<void>,
    /** The store's per-table write announcement, for the writers that never reach
     *  this class. */
    tableWrites: TableWrites,
    /** A new repository can unblock saved work; joins the registration transaction. */
    private readonly registered?: () => Promise<void>,
  ) {
    this.scope = queries.db
    this.createOrJoinTransaction = queries.createOrJoinTransaction
    for (const table of ['repos', 'repo_prefixes'])
      tableWrites.subscribe(table, async () => await this.invalidateRegistry())
  }

  /**
   * ONE query capability and no second one, for the reason the wrapper this
   * replaced taught: a span keys nesting depth on the connection, so a boundary
   * opened on a second object read depth 0 inside an already-open transaction
   * issued `BEGIN IMMEDIATE` within one. The pair arrives together, so there is
   * one [spec rule 27b].
   *
   * READ THROUGH A GETTER, never frozen into a field [rule 34a]: ambient routing
   * (rule 35) resolves the enclosing transaction on every access, and a field
   * assigned once in a constructor cannot. B1 changes the line inside this getter
   * and nothing below it.
   */
  private get db(): WorkspaceDb {
    return this.scope
  }

  /**
   * Every memo of the registry is out of date: this process wrote `repos` or
   * `repo_prefixes`, or is about to.
   *
   * Called by every write method of this class BEFORE its write: a read taken between
   * the write and a later drop would memoise rows the write has already made wrong. The
   * store's write announcement runs it AFTER an outside writer's write, the only moment
   * that writer is seen. Inside a write span it runs once more at the commit: a read
   * outside the span (another connection) may have memoised the rows from before it.
   */
  async invalidateRegistry(): Promise<void> {
    this.registryVersion += 1
    const frame = openSpanFrame()
    if (!frame) return
    this.registryWrittenUnits.add(frame.unit)
    applyAfterCommit(() => {
      this.registryVersion += 1
    }, 'repos:registry')
  }

  /** Back-compat: flat list of paths across all machines. RepoRegistry.list() uses this. */
  async listRepoPaths(machineId?: MachineId): Promise<string[]> {
    return (await this.listRepos(machineId)).map((r) => r.path)
  }

  /**
   * The whole registry: the transaction unit's read inside a write span, else the
   * operation's (or the explicit read scope's), else a live read.
   *
   * Held as the RAW rows plus the prefix map — the two reads `listRepos` used to
   * issue per call — rather than as finished objects, so the machine-scoped
   * variant filters the same materialization instead of forcing a second query.
   */
  private async registry(): Promise<RegistryRead> {
    const frame = openSpanFrame()
    if (frame) {
      const owner = this.registryWrittenUnits.has(frame.unit) ? frame : frame.unit
      const held = this.transactionRegistries.get(owner)
      if (held?.version === this.registryVersion) return await held.read
      // Hold the promise before awaiting: parallel projection readers share it too.
      const entry = { version: this.registryVersion, read: this.readRegistry() }
      this.transactionRegistries.set(owner, entry)
      try {
        return await entry.read
      } catch (error) {
        if (this.transactionRegistries.get(owner) === entry)
          this.transactionRegistries.delete(owner)
        throw error
      }
    }
    const operation = currentOperation()
    const memo = operation
      ? operation.slot(this.operationRegistry)
      : inExplicitReadScope()
        ? currentReadScope().slot(this.scopeRegistry)
        : undefined
    if (!memo) return await this.readRegistry()
    if (memo.held?.version === this.registryVersion) return await memo.held.read
    const entry = { version: this.registryVersion, read: this.readRegistry() }
    memo.held = entry
    try {
      return await entry.read
    } catch (error) {
      if (memo.held === entry) memo.held = undefined
      throw error
    }
  }

  private async readRegistry(): Promise<RegistryRead> {
    // INSERTION ORDER IS THE CONTRACT (see registryRows).
    const rows = await registryRows(this.db).all()
    const prefixRows = await registryPrefixes(this.db).all()
    const prefixes = new Map(prefixRows.map((r) => [r.repoId, r.prefix] as const))
    const baseBranches = new Map(
      prefixRows.flatMap((r) =>
        r.defaultParentBranch ? [[r.repoId, r.defaultParentBranch] as const] : [],
      ),
    )
    return { rows, prefixes, baseBranches }
  }

  /** Full repo rows including machineId, originUrl, repoId and prefix (#474). */
  async listRepos(machineId?: MachineId): Promise<
    {
      machineId: MachineId
      path: string
      originUrl: string | null
      repoId: RepoId | null
      prefix: string | null
      defaultParentBranch: string | null
    }[]
  > {
    const { rows: allRows, prefixes, baseBranches } = await this.registry()
    // Same rows, same insertion order (see registryRows), filtered in memory: the
    // machine-scoped statement this replaces read the same table with the same
    // ordering, and repo-discovery documents that it depends on that order.
    const rows = machineId ? allRows.filter((r) => r.machineId === machineId) : allRows
    return rows.map((r) => ({
      machineId: r.machineId,
      path: r.path,
      originUrl: r.originUrl,
      repoId: r.repoId,
      prefix: (r.repoId ? prefixes.get(r.repoId) : undefined) ?? null,
      defaultParentBranch: (r.repoId ? baseBranches.get(r.repoId) : undefined) ?? null,
    }))
  }

  // ---- human-facing prefixes (#474) ----
  //
  // Prefixes live in `repo_prefixes`, keyed by the STABLE repo_id (one prefix per
  // logical repo, unique server-wide). Not a repos.prefix column: repos has one
  // row per (machine, path), so sibling checkouts would need to share a prefix,
  // which a column-level unique index cannot express.

  /** All prefixes currently in use server-wide (for collision-free derivation). */
  private async takenPrefixes(): Promise<Set<string>> {
    const rows = await allPrefixes(this.db).all()
    return new Set(rows.map((r) => r.prefix))
  }

  /** True when `prefix` is already claimed by some repo. */
  async isPrefixTaken(prefix: string): Promise<boolean> {
    return (await this.takenPrefixes()).has(prefix)
  }

  /** Derive a unique, server-wide prefix for a repo name (does not persist). */
  async derivePrefixFor(repoName: string): Promise<string> {
    const taken = await this.takenPrefixes()
    return derivePrefix(repoName, (prefix) => taken.has(prefix))
  }

  /** The prefix chosen for the logical repo `repoId` (or null). */
  async prefixForRepoId(repoId: RepoId): Promise<string | null> {
    // From the same held read as `listRepos` — this is the other half of the
    // per-session projection cost (21902 point-reads of a 13-row table in the
    // POD-1638 window), and a second statement for a map already in hand is the
    // same defect one row narrower.
    return (await this.registry()).prefixes.get(repoId) ?? null
  }

  /** The prefix chosen for the logical repo containing `repoPath` (or null). */
  async prefixForPath(repoPath: string): Promise<string | null> {
    const id = (await this.repoIdResolver())(repoPath)
    return id ? await this.prefixForRepoId(id) : null
  }

  /** Resolve display prefixes from one transaction-local registry snapshot. */
  async prefixResolver(): Promise<(path: string) => string | null> {
    const resolve = await this.repoIdResolver()
    const prefixes = (await this.registry()).prefixes
    return (path) => {
      const id = resolve(path)
      return id ? (prefixes.get(id) ?? null) : null
    }
  }

  /** The registered repo owning `prefix` (its repoId + a representative path). */
  async repoForPrefix(prefix: string): Promise<{ repoId: RepoId; path: string } | null> {
    const row = await prefixOwner(this.db).get({ prefix })
    if (!row) return null
    const pathRow = await onePathOfRepo(this.db).get({ repoId: row.repoId })
    return { repoId: row.repoId, path: pathRow?.path ?? '' }
  }

  /** Ensure the logical repo `repoId` has a prefix; derive+persist one if not.
   *  Idempotent. Returns the effective prefix. */
  async ensurePrefixForRepoId(repoId: RepoId, repoName: string): Promise<string> {
    const existing = await this.prefixForRepoId(repoId)
    if (existing) return existing
    const prefix = await this.derivePrefixFor(repoName)
    await this.invalidateRegistry()
    // CONVERTED under rule 31a, and the constraint COUNT is what turned out not
    // to matter. A bare `onConflictDoNothing()` emits `on conflict do nothing`,
    // which SQLite applies to ANY uniqueness conflict — measured on this exact
    // shape, primary key AND separate UNIQUE, both suppressed either way. So the
    // test is rule 31's and nothing else: no NOT NULL and no CHECK reachable.
    //   NOT NULL: repo_id and prefix, both supplied non-null — `prefix` is
    //     derived by `derivePrefixFor` here and validated by `isValidPrefix` on
    //     the other path, so neither can be null by the time it arrives.
    //   CHECK: none on this table. Foreign keys: none, and they would not count.
    this.repoWrites.insertPrefixIfAbsent ??= prepared((db, t) =>
      captureWrite(
        db
          .insert(t.repoPrefixes)
          .values({
            workspaceId: WORKSPACE,
            repoId: sql.placeholder('repoId'),
            prefix: sql.placeholder('prefix'),
          })
          .onConflictDoNothing(),
      ).prepare(),
    )
    const insertPrefix = this.repoWrites.insertPrefixIfAbsent
    await insertPrefix(this.db).run({ repoId, prefix })
    return (await this.prefixForRepoId(repoId)) ?? prefix
  }

  /**
   * Set (or change) a repo's prefix. Validated (`^[A-Z]{2,5}$`) and enforced
   * unique server-wide by the table's UNIQUE(prefix). Keyed by the logical
   * repo_id, so it applies to every checkout at once and internal ids never
   * change (previously written refs stop resolving — the UI warns on change).
   */
  async setRepoPrefix(machineId: MachineId, path: string, prefix: string): Promise<void> {
    if (!isValidPrefix(prefix)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `invalid repo prefix ${JSON.stringify(prefix)} — must match ^[A-Z]{2,5}$`,
      })
    }
    const repoId = await this.resolveRepoIdForPath(normalizeRepoPath(path), machineId)
    const owner = await prefixOwner(this.db).get({ prefix })
    if (owner && owner.repoId !== repoId) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: `prefix ${prefix} is already used by another repo`,
      })
    }
    await this.invalidateRegistry()
    this.repoWrites.upsertPrefix ??= prepared((db, t) =>
      captureWrite(
        db
          .insert(t.repoPrefixes)
          .values({
            workspaceId: WORKSPACE,
            repoId: sql.placeholder('repoId'),
            prefix: sql.placeholder('prefix'),
          })
          .onConflictDoUpdate({
            target: [t.repoPrefixes.workspaceId, t.repoPrefixes.repoId],
            set: { prefix: sql`excluded.prefix` },
          }),
      ).prepare(),
    )
    const upsertPrefix = this.repoWrites.upsertPrefix
    await upsertPrefix(this.db).run({ repoId, prefix })
  }

  // ---- base branches [POD-2065] ----
  //
  // A column on `repo_prefixes` because it is the same kind of fact: one value per
  // LOGICAL repo, shared by every checkout of one origin. NULL defers to the
  // instance-wide `gitWorkflow.defaultParentBranch`.

  /**
   * A machine that reported the logical repo `repoId` at a root containing
   * `repoPath`, or null when none has. `preferred` wins when it is one of them; it
   * is ignored otherwise, since the same path there may be another repository. A
   * registry read only.
   */
  async reportingMachineFor(
    repoId: RepoId,
    repoPath: string,
    preferred?: MachineId | null,
  ): Promise<MachineId | null> {
    const path = machinePathKey(normalizeRepoPath(repoPath))
    const reporters = (await this.sortedRoots())
      .filter((r) => r.repoId === repoId && rootContains(r.path, path))
      .map((r) => r.machineId)
    if (preferred && reporters.includes(preferred)) return preferred
    return reporters[0] ?? null
  }

  /** The base branch chosen for the logical repo `repoId` (or null). */
  async defaultParentBranchForRepoId(repoId: RepoId): Promise<string | null> {
    return (await this.registry()).baseBranches.get(repoId) ?? null
  }

  /** The base branch for the repo an ISSUE in `repoPath` belongs to (or null),
   *  resolved the way the issue's own repo_id is ({@link issueRepoIdResolver}).
   *  A registry read only — it never touches git. */
  async defaultParentBranchForIssueRepo(
    repoPath: string,
    machineId?: MachineId | null,
  ): Promise<string | null> {
    const id = (await this.issueRepoIdResolver())(repoPath, machineId)
    return id ? await this.defaultParentBranchForRepoId(id) : null
  }

  /**
   * Set (or clear, with null) a repo's base branch. Keyed by the logical repo_id
   * like the prefix. The caller checks the branch exists; this only stores it, and
   * existing issues keep the parent they were created with.
   */
  async setRepoDefaultParentBranch(
    machineId: MachineId,
    path: string,
    branch: string | null,
  ): Promise<void> {
    const normalizedPath = normalizeRepoPath(path)
    const repoId = await this.resolveRepoIdForPath(normalizedPath, machineId)
    // The row is the prefix row, which registration mints; a repo registered
    // before prefixes existed gets one here rather than losing the write.
    if (branch !== null && (await this.prefixForRepoId(repoId)) === null) {
      await this.ensurePrefixForRepoId(
        repoId,
        machinePathBasename(normalizedPath) || normalizedPath,
      )
    }
    await this.invalidateRegistry()
    this.repoWrites.setBaseBranch ??= prepared((db, t) =>
      captureWrite(
        db
          .update(t.repoPrefixes)
          .set({ defaultParentBranch: sql.placeholder('branch') })
          .where(
            inWorkspace(
              t.repoPrefixes,
              eq(t.repoPrefixes.repoId, param(t.repoPrefixes.repoId, 'repoId')),
            ),
          ),
      ).prepare(),
    )
    const setBaseBranch = this.repoWrites.setBaseBranch
    await setBaseBranch(this.db).run({ branch, repoId })
  }

  /**
   * Next per-repo DRAFT ordinal for a truly issueless session (`POD-DRAFT-3`).
   * Backed by a high-water counter so an ordinal is never reused even if the
   * session is later deleted. read-modify-write runs in its own transaction
   * (mirrors allocateSessionLetter) so concurrent callers can't mint the same
   * ordinal.
   */
  async nextDraftSeq(repoId: RepoId): Promise<number> {
    return await this.createOrJoinTransaction(async () => {
      const row = await draftSeqOf(this.db).get({ repoId })
      const next = row?.nextSeq ?? 1
      await upsertDraftSeq(this.db).run({ repoId, nextSeq: next + 1 })
      return next
    })
  }

  async registeredRevision(machineId: MachineId): Promise<number> {
    return Number(
      (
        await registeredRepositoriesRevision(this.db).get({
          key: `registered-repositories.${machineId}`,
        })
      )?.value ?? 1,
    )
  }

  // No path validation here by design — RepoRegistry (the caller) rejects empty/non-absolute paths.
  // Origins come only from the caller's machine-side evidence. Without one, use a
  // path-fallback id until a scan reports the origin (updateRepoOrigin upgrades it).
  // An explicit `prefix` overrides derivation (validated + uniqueness-checked, #474).
  // True when the row was inserted; false when one was already registered at the path.
  async addRepo(
    path: string,
    machineId: MachineId,
    originUrl?: string,
    prefix?: string,
  ): Promise<boolean> {
    return this.sessionRecordWrite
      ? await this.sessionRecordWrite(() =>
          this.createOrJoinTransaction(() => this.addRepoRows(path, machineId, originUrl, prefix)),
        )
      : await this.createOrJoinTransaction(() =>
          this.addRepoRows(path, machineId, originUrl, prefix),
        )
  }

  private async addRepoRows(
    path: string,
    machineId: MachineId,
    originUrl?: string,
    prefix?: string,
  ): Promise<boolean> {
    const requestedPath = normalizeRepoPath(path)
    const normalizedPath =
      machinePathSeparator(requestedPath) === '\\'
        ? ((await this.listRepos(machineId)).find(
            (row) => machinePathKey(normalizeRepoPath(row.path)) === machinePathKey(requestedPath),
          )?.path ?? requestedPath)
        : requestedPath
    // The repo's machine may be Windows while this server is not: its path's own separator.
    const repoName = machinePathBasename(path.trim()) || null
    const repoId = deriveRepoId({ originUrl, machineId, path: normalizedPath })
    await this.invalidateRegistry()
    // CONVERTED, and the enumeration is why [POD-3403 rule 31]. The two forms
    // agree exactly when no NOT NULL and no CHECK violation is reachable here,
    // and neither is. Enumerated against the live DDL, which is the table as
    // 20260802035017_drop-local-machine-defaults rebuilt it:
    //   NOT NULL columns: machine_id, path and added_at — all three supplied
    //     non-null below. origin_url, repo_name and repo_id are NULLABLE, so the
    //     nulls this passes are legal values rather than violations.
    //   CHECK constraints: none on this table anywhere in the migration chain.
    //   Foreign keys: none, and they would not count in any case.
    // What stays reachable is the (machine_id, path) primary-key conflict, which
    // is the reason the statement is OR IGNORE and which both forms swallow.
    this.repoWrites.insertRepoIfAbsent ??= prepared((db, t) =>
      captureWrite(
        db
          .insert(t.repos)
          .values({
            workspaceId: WORKSPACE,
            machineId: sql.placeholder('machineId'),
            path: sql.placeholder('path'),
            originUrl: sql.placeholder('originUrl'),
            repoName: sql.placeholder('repoName'),
            repoId: sql.placeholder('repoId'),
            addedAt: sql.placeholder('addedAt'),
          })
          .onConflictDoNothing()
          .returning({ path: t.repos.path }),
      ).prepare(),
    )
    const insertRepo = this.repoWrites.insertRepoIfAbsent
    const inserted = await insertRepo(this.db).all({
      machineId,
      path: normalizedPath,
      originUrl: originUrl ?? null,
      repoName,
      repoId,
      addedAt: new Date().toISOString(),
    })
    if (inserted.length > 0) {
      await raiseRegisteredRepositoriesRevision(this.db).run({
        key: `registered-repositories.${machineId}`,
      })
    }
    // Assign the human-facing prefix for this logical repo (#474). An explicit,
    // validated override wins over derivation; a sibling checkout already sharing
    // this repo_id keeps its prefix.
    if ((await this.prefixForRepoId(repoId)) === null) {
      if (prefix !== undefined) {
        if (!isValidPrefix(prefix)) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `invalid repo prefix ${JSON.stringify(prefix)} — must match ^[A-Z]{2,5}$`,
          })
        }
        if (await this.isPrefixTaken(prefix))
          throw new TRPCError({ code: 'CONFLICT', message: `prefix ${prefix} is already in use` })
        await this.invalidateRegistry()
        // Same statement and the same enumeration as `ensurePrefixForRepoId`;
        // `prefix` reached here through `isValidPrefix` above.
        this.repoWrites.insertPrefixIfAbsent ??= prepared((db, t) =>
          captureWrite(
            db
              .insert(t.repoPrefixes)
              .values({
                workspaceId: WORKSPACE,
                repoId: sql.placeholder('repoId'),
                prefix: sql.placeholder('prefix'),
              })
              .onConflictDoNothing(),
          ).prepare(),
        )
        const insertPrefix = this.repoWrites.insertPrefixIfAbsent
        await insertPrefix(this.db).run({ repoId, prefix })
      } else {
        await this.ensurePrefixForRepoId(repoId, repoName ?? normalizedPath)
      }
    }
    if (inserted.length > 0) await this.registered?.()
    return inserted.length > 0
  }

  /**
   * Record a scan-reported origin URL for a registered repo. Upgrades a
   * path-fallback repo_id to the origin-derived id (and dual-writes the new id
   * onto issues bucketed under that repo) — but never rewrites an id that was
   * already origin-derived, so identities stay stable if the remote moves.
   */
  async updateRepoOrigin(machineId: MachineId, path: string, originUrl: string): Promise<void> {
    return this.sessionRecordWrite
      ? await this.sessionRecordWrite(() => this.updateRepoOriginRows(machineId, path, originUrl))
      : await this.updateRepoOriginRows(machineId, path, originUrl)
  }

  private async updateRepoOriginRows(
    machineId: MachineId,
    path: string,
    originUrl: string,
  ): Promise<void> {
    const requestedPath = normalizeRepoPath(path)
    const rows = await repoPathsAndIdsOnMachine(this.db).all({ machineId })
    const row = rows.find(
      (r) => machinePathKey(normalizeRepoPath(r.path)) === machinePathKey(requestedPath),
    )
    if (!row) return
    const normalizedPath =
      machinePathSeparator(requestedPath) === '\\' ? normalizeRepoPath(row.path) : requestedPath
    // Ahead of the branches rather than in each: this method writes `repos` on
    // every path below it, and the read it invalidates is one this method's own
    // `prefixForRepoId` call takes back afterwards.
    await this.invalidateRegistry()

    const newId = deriveRepoId({ originUrl, machineId, path: normalizedPath })
    const upgrade =
      isPathFallbackRepoId(row.repoId, machineId, row.path) ||
      isPathFallbackRepoId(row.repoId, machineId, normalizedPath)
    const repoId = upgrade ? newId : row.repoId

    this.repoWrites.deleteRow ??= prepared((db, t) =>
      captureWrite(db.delete(t.repos).where(repoRowAt(t))).prepare(),
    )
    const deleteRow = this.repoWrites.deleteRow
    let targetPath = row.path
    if (row.path !== normalizedPath) {
      // Nothing, when the destination path already has a row: the rename then
      // changes no row and the duplicate is deleted below instead — the
      // `changes === 0` branch under this one is that case. One statement whose
      // own NOT EXISTS is the conflict test, as SQLite's `UPDATE OR IGNORE` was
      // (POD-3406), which Postgres has no form of; a pre-read in another
      // statement would leave a window between the test and the write.
      this.repoWrites.renamePath ??= prepared((db, t) => {
        const taken = alias(t.repos, 'taken')
        return captureWrite(
          db
            .update(t.repos)
            .set({ path: sql.placeholder('toPath') })
            .where(
              and(
                inWorkspace(
                  t.repos,
                  eq(t.repos.machineId, param(t.repos.machineId, 'machineId')),
                  eq(t.repos.path, param(t.repos.path, 'fromPath')),
                ),
                notExists(
                  db
                    .select({ one: sql`1` })
                    .from(taken)
                    .where(
                      inWorkspace(
                        taken,
                        eq(taken.machineId, param(taken.machineId, 'machineId')),
                        eq(taken.path, param(taken.path, 'toPath')),
                      ),
                    ),
                ),
              ),
            ),
        ).prepare()
      })
      const renamePath = this.repoWrites.renamePath
      // The run result counts the rows written, on both engines.
      const result = await renamePath(this.db).run({
        toPath: normalizedPath,
        machineId,
        fromPath: row.path,
      })
      if (Number(result.changes) > 0) {
        targetPath = normalizedPath
      } else {
        await deleteRow(this.db).run({ machineId, path: row.path })
        targetPath = normalizedPath
      }
    }

    this.repoWrites.setOrigin ??= prepared((db, t) =>
      captureWrite(
        db
          .update(t.repos)
          .set({ originUrl: sql.placeholder('originUrl'), repoId: sql.placeholder('repoId') })
          .where(repoRowAt(t)),
      ).prepare(),
    )
    const setOrigin = this.repoWrites.setOrigin
    await setOrigin(this.db).run({ originUrl, repoId, machineId, path: targetPath })
    for (const duplicate of rows) {
      if (
        duplicate.path !== targetPath &&
        machinePathKey(normalizeRepoPath(duplicate.path)) === machinePathKey(normalizedPath)
      ) {
        await deleteRow(this.db).run({ machineId, path: duplicate.path })
      }
    }
    if (upgrade) {
      for (const repoPath of new Set([row.path, normalizedPath]))
        await this.assignRepoIdToIssuesUnder(newId, repoPath)
      // Re-key the human-facing prefix from the path-fallback id onto the stable
      // origin-derived id (#474), unless the target already owns one.
      if (row.repoId && row.repoId !== newId && (await this.prefixForRepoId(newId)) === null) {
        // Again, because the condition above READ the prefix map and so re-held it:
        // the drop at the top of this method is already spent by the time this
        // statement runs. Invalidating before every write is not enough on its own —
        // it has to be before every write with no cached read taken since.
        await this.invalidateRegistry()
        // The same rule as the rename above: the target may already own a prefix
        // row, and then this re-key must do nothing rather than throw, so its own
        // NOT EXISTS is the conflict test.
        this.repoWrites.rekeyPrefix ??= prepared((db, t) => {
          const taken = alias(t.repoPrefixes, 'taken')
          return captureWrite(
            db
              .update(t.repoPrefixes)
              .set({ repoId: sql.placeholder('newId') })
              .where(
                and(
                  inWorkspace(
                    t.repoPrefixes,
                    eq(t.repoPrefixes.repoId, param(t.repoPrefixes.repoId, 'oldId')),
                  ),
                  notExists(
                    db
                      .select({ one: sql`1` })
                      .from(taken)
                      .where(inWorkspace(taken, eq(taken.repoId, param(taken.repoId, 'newId')))),
                  ),
                ),
              ),
          ).prepare()
        })
        const rekeyPrefix = this.repoWrites.rekeyPrefix
        await rekeyPrefix(this.db).run({ newId, oldId: row.repoId })
      } else if (row.repoId && row.repoId !== newId) {
        await this.carryBaseBranch(row.repoId, newId)
      }
    }
  }

  /**
   * Carry a base branch across an identity convergence whose destination already
   * owns a prefix row, so the re-key above did not move it [POD-2065]. A base set
   * on a path-derived id (a checkout whose origin was not reported yet) is the
   * operator's choice for that repository and must not vanish when the checkout
   * joins its origin. The rule: the source's base fills an UNSET destination; when
   * both are set and differ, the destination's — already shared by the repo's other
   * checkouts — wins, and the dropped one is logged.
   *
   * "Unset" is decided BY the write, never by an earlier read: scans converge
   * concurrently, and a destination base set between a read and this UPDATE must
   * not be overwritten. So the UPDATE is conditional on the column still being
   * NULL, and only a write that changed nothing re-reads to report a conflict.
   */
  private async carryBaseBranch(from: RepoId, to: RepoId): Promise<void> {
    const source = (await this.registry()).baseBranches.get(from)
    if (!source) return
    await this.invalidateRegistry()
    this.repoWrites.carryBaseBranch ??= prepared((db, t) =>
      captureWrite(
        db
          .update(t.repoPrefixes)
          .set({ defaultParentBranch: sql.placeholder('branch') })
          .where(
            inWorkspace(
              t.repoPrefixes,
              eq(t.repoPrefixes.repoId, param(t.repoPrefixes.repoId, 'repoId')),
              isNull(t.repoPrefixes.defaultParentBranch),
            ),
          )
          .returning({ repoId: t.repoPrefixes.repoId }),
      ).prepare(),
    )
    const carry = this.repoWrites.carryBaseBranch
    if ((await carry(this.db).all({ branch: source, repoId: to })).length > 0) return
    const kept = await this.defaultParentBranchForRepoId(to)
    if (kept && kept !== source) {
      log.warn("repo identity converged with two base branches; keeping the destination's", {
        from,
        to,
        kept,
        dropped: source,
      })
    }
  }

  /** Resolve a reported repo, or derive only under a machine explicitly named by the caller. */
  async resolveRepoIdForPath(repoPath: string, machineId?: MachineId | null): Promise<RepoId> {
    const id = (await this.repoIdResolver())(repoPath, machineId)
    if (!id)
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: `no reporting machine for repo path ${repoPath}; choose a machine or wait for discovery`,
      })
    return id
  }

  /**
   * {@link resolveRepoIdForPath} for a WHOLE SET: the registry is read once and the
   * returned function is pure, so a caller resolving N paths pays one read instead
   * of N store calls (POD-3257).
   *
   * The per-call form is the one-path case of this one, so there is no second
   * resolution rule to keep in step — the ordering below IS the rule, and both
   * entry points get it.
   *
   * Why a caller cannot just memoize `resolveRepoIdForPath` instead: a memo still
   * calls the store on a miss, and a store call is what a predicate handed to
   * `.filter` may not contain once the store is async (spec section 2.5). The
   * resolution has to be OUT of the callback, not merely cheaper inside it.
   *
   * Sorted longest-first ONCE rather than per path: `Array.prototype.sort` is
   * stable, so among roots of equal length the `listRepos` order still decides,
   * exactly as it did when only the matching subset was sorted.
   *
   * THE RETURNED FUNCTION HOLDS A SNAPSHOT, so do not keep one across a write to
   * `repos` or `repo_prefixes`: the registry cache invalidates on such a write and
   * `resolveRepoIdForPath` would re-read, while a resolver taken earlier would keep
   * answering from the pre-write registry. Take it inside the pass that uses it —
   * which is every caller today, all of them read-only loops.
   */
  async repoIdResolver(): Promise<
    (repoPath: string, machineId?: MachineId | null) => RepoId | null
  > {
    const roots = await this.sortedRoots()
    return (repoPath: string, machineId?: MachineId | null): RepoId | null => {
      const normalizedRepoPath = machinePathKey(normalizeRepoPath(repoPath))
      const match = roots.find(
        (r) =>
          (machineId == null || r.machineId === machineId) &&
          rootContains(r.path, normalizedRepoPath),
      )
      return (
        match?.repoId ?? (machineId ? deriveRepoId({ machineId, path: normalizedRepoPath }) : null)
      )
    }
  }

  /**
   * repo_id for an ISSUE's repoPath, whose machine is its PIN (POD-4668).
   *
   * An issue's repoPath is not always a path on its pinned machine. A pinned issue
   * is created with the repoPath of the checkout it was filed from, and only its
   * start moves repoPath onto the pin (`rehome`). {@link repoIdResolver} scoped to
   * the pin found no row there and derived a (pin, path) id no machine reports, and
   * the start then refused the pin's real checkout as "not the same repository".
   *
   * The rule, in order:
   *  1. the pin's own reported root containing the path — identical paths on two
   *     machines can be two repositories, and the pin's answer is the precise one;
   *  2. else the ONE identity reported for that path by any machine — the checkout
   *     the issue was filed from; two machines reporting two identities for the
   *     same root is ambiguous and falls through rather than guessing;
   *  3. else derive under the pin, the only machine the caller named (2b803efb5);
   *  4. no pin and no report: null — nothing may derive under the server's host.
   */
  async issueRepoIdResolver(): Promise<
    (repoPath: string, machineId?: MachineId | null) => RepoId | null
  > {
    const roots = await this.sortedRoots()
    return (repoPath: string, machineId?: MachineId | null): RepoId | null => {
      const normalizedRepoPath = machinePathKey(normalizeRepoPath(repoPath))
      const containing = roots.filter((r) => rootContains(r.path, normalizedRepoPath))
      if (machineId == null) return containing[0]?.repoId ?? null
      const derived = deriveRepoId({ machineId, path: normalizedRepoPath })
      // A pin row without an id derives, exactly as repoIdResolver answers it.
      const own = containing.find((r) => r.machineId === machineId)
      if (own) return own.repoId ?? derived
      // Longest-first, so equal-length containing roots are the SAME root string.
      const longest = containing[0]
      if (
        longest?.repoId &&
        containing.every((r) => r.path !== longest.path || r.repoId === longest.repoId)
      ) {
        return longest.repoId
      }
      return derived
    }
  }

  /** Whether a root `machineId` reported contains `path`. */
  async machineHasRootContaining(path: string, machineId: MachineId): Promise<boolean> {
    const normalized = machinePathKey(normalizeRepoPath(path))
    return (await this.sortedRoots()).some(
      (root) => root.machineId === machineId && rootContains(root.path, normalized),
    )
  }

  /** {@link issueRepoIdResolver} for one issue path; throws where it answers null. */
  async resolveIssueRepoId(repoPath: string, machineId?: MachineId | null): Promise<RepoId> {
    const id = (await this.issueRepoIdResolver())(repoPath, machineId)
    if (!id)
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: `no reporting machine for repo path ${repoPath}; choose a machine or wait for discovery`,
      })
    return id
  }

  /**
   * WHERE {@link repoIdResolver} CAN ANSWER A PREFIXED REPO, as cwd key ranges per
   * machine (POD-6222). The boot ref backfill reads only the ref-less sessions in
   * these ranges instead of probing every ref-less session in history, so the
   * ranges must hold EVERY (machine, cwd) whose resolved repo has a prefix. They
   * may hold more: the backfill still asks `prepareRefAllocation` per row.
   *
   * Why they cover the rule:
   *  - A cwd inside a same-machine root answers the longest such root's id. Every
   *    root whose id has a prefix (or has no id, which derives) contributes its key
   *    range. A POSIX cwd keeps its literal spelling, so it lies in the range of
   *    any root it is under; a cwd that does not start with `/` (Windows-style, or
   *    leading whitespace that `normalizeRepoPath` trims) is read for every
   *    machine that has such a root, and a Windows-style root reads its whole
   *    machine, since its membership folds case and separators.
   *  - A cwd under no same-machine root derives `(machine, cwd)`. That id has a
   *    prefix only if some prefix row holds it. A prefix id that a current root
   *    explains (its origin id, or its own path id) cannot be derived by a cwd
   *    outside that root; any other prefix id (a removed root's, or one set on an
   *    unregistered path) could be, so then the answer is `'everywhere'`.
   */
  async prefixedPlaces(): Promise<RepoPlaces | 'everywhere'> {
    const { prefixes } = await this.registry()
    const explained = new Set<string>()
    const bounded: [MachineId, string, string][] = []
    const wholeMachines = new Set<MachineId>()
    const posixMachines = new Set<MachineId>()
    for (const root of await this.listRepos()) {
      explained.add(deriveRepoId({ machineId: root.machineId, path: root.path }))
      if (root.originUrl)
        explained.add(
          deriveRepoId({ originUrl: root.originUrl, machineId: root.machineId, path: root.path }),
        )
      const key = machinePathKey(normalizeRepoPath(root.path))
      if (
        machinePathSeparator(key) === '\\' ||
        !key.startsWith('/') ||
        !(key.charCodeAt(key.length - 1) < 0x7f)
      ) {
        wholeMachines.add(root.machineId)
        continue
      }
      if (root.repoId !== null && !prefixes.has(root.repoId)) continue
      bounded.push([root.machineId, key, prefixUpperBound(key)])
      posixMachines.add(root.machineId)
    }
    for (const repoId of prefixes.keys()) if (!explained.has(repoId)) return 'everywhere'
    const open: [MachineId, string][] = [...wholeMachines].map((machineId) => [machineId, ''])
    for (const machineId of posixMachines) {
      if (wholeMachines.has(machineId)) continue
      bounded.push([machineId, '', '/'])
      open.push([machineId, '0'])
    }
    return { bounded, open }
  }

  /** Registered roots, normalized and longest-first — the one snapshot both resolvers read. */
  private async sortedRoots(): Promise<
    Array<{ repoId: RepoId | null; machineId: MachineId; path: string }>
  > {
    return (await this.listRepos())
      .map((r) => ({
        repoId: r.repoId,
        machineId: r.machineId,
        path: machinePathKey(normalizeRepoPath(r.path)),
      }))
      .sort((a, b) => b.path.length - a.path.length)
  }

  async removeRepo(path: string, machineId: MachineId): Promise<void> {
    return this.sessionRecordWrite
      ? await this.sessionRecordWrite(() =>
          this.createOrJoinTransaction(() => this.removeRepoRows(path, machineId)),
        )
      : await this.createOrJoinTransaction(() => this.removeRepoRows(path, machineId))
  }

  private async removeRepoRows(path: string, machineId: MachineId): Promise<void> {
    const normalizedPath = normalizeRepoPath(path)
    const rows = await repoPathsOnMachine(this.db).all({ machineId })
    await this.invalidateRegistry()
    this.repoWrites.deleteRow ??= prepared((db, t) =>
      captureWrite(db.delete(t.repos).where(repoRowAt(t))).prepare(),
    )
    const deleteRow = this.repoWrites.deleteRow
    for (const row of rows) {
      if (machinePathKey(normalizeRepoPath(row.path)) === machinePathKey(normalizedPath)) {
        await deleteRow(this.db).run({ machineId, path: row.path })
        await raiseRegisteredRepositoriesRevision(this.db).run({
          key: `registered-repositories.${machineId}`,
        })
      }
    }
  }

  // ---- what the retired repo-identity upgrade left behind (POD-1360) ----

  /**
   * Rows still carrying no repo_id, and logical repos still carrying no prefix.
   *
   * The rewrite these two numbers used to audit was retired at POD-3246 — no
   * released binary could ever have written a row without a repo_id, so the work
   * is provably done. The READ stays: it is what the facade's boot refusal asks,
   * and the facade decides what each number means (a missing repo_id refuses the
   * boot, a missing prefix warns). ORIGINS ARE ABSENT ON PURPOSE, because
   * originless is a legitimate resting state and a check that can never reach
   * zero would only reintroduce the heal this replaced.
   */
  async legacyRepoResidue(): Promise<{ repoIdsMissing: number; prefixesMissing: number }> {
    const repoIdsMissing = await reposMissingRepoId(this.db).get()
    const prefixesMissing = await reposMissingPrefix(this.db).get()
    return { repoIdsMissing: repoIdsMissing?.c ?? 0, prefixesMissing: prefixesMissing?.c ?? 0 }
  }
}
