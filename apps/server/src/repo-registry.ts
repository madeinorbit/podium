import type { GitDiscoveryDiagnosticWire, MachineId } from '@podium/model'
import {
  HOST_REPOS,
  isMachinePathWithinRoot,
  machinePathsEqual,
  structuralEligibility,
} from '@podium/model'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import { TRPCError } from '@trpc/server'
import { scanCheckouts } from './modules/checkouts/query'
import { writeRegisteredCheckoutRoots } from './modules/checkouts/service'
import { type GitReader, resolveGitMachine } from './modules/git/read'
import type { IssueService } from './modules/issues/service'
import type { IssueWriter } from './modules/issues/service/types'
import { nudgeMachine } from './modules/machine-nudges'
import type { MachineQueryService } from './modules/machine-queries/service'
import { MACHINE_SETTINGS_NUDGE } from './modules/machine-settings/service'
import type { MachineReads } from './modules/machines/machine-reads'
import {
  checkRepoHost,
  checkRepoPath,
  type RegisterClonedRepoOutcome,
  writeRepoRegistration,
} from './modules/repos/register-cloned'
import { normalizeRepoPath, type SessionStore } from './store'

/** The longest repo root among `roots` that contains `path` (cwd → repo inference).
 *  A root `r` contains `path` iff `path === r` or `path` starts with `r + '/'`,
 *  so `/a` does not match `/ab`. Pure — shared by RepoRegistry and the in-process
 *  issue command dispatcher (modules/issues/registry). */
export function inferRepoFromRoots(roots: string[], path: string): string | undefined {
  const normalizedPath = normalizeRepoPath(path)
  return roots
    .map((r) => normalizeRepoPath(r))
    .filter((r) => isMachinePathWithinRoot(r, normalizedPath))
    .sort((a, b) => b.length - a.length)[0]
}

/**
 * Whether `name` is a plain branch name by `git check-ref-format --branch` rules:
 * no revision syntax (`~ ^ : ? * [ \`, `..`, `@{`), no control characters or
 * spaces, no leading `-` or `/`, no trailing `/`, `.` or `.lock`, no empty or
 * dot-led component, and not `HEAD` [POD-2065].
 *
 * Stricter than git on one name: `@` alone. `check-ref-format --branch` reads it
 * as the current branch's shorthand and answers with that branch, not with `@`,
 * so there is no branch literally named `@` to store.
 */
export function isBranchName(name: string): boolean {
  if (name === '' || name === '@' || name === 'HEAD') return false
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses
  if (/[\x00-\x20\x7f~^:?*[\\]/u.test(name)) return false
  if (name.includes('..') || name.includes('@{')) return false
  if (name.startsWith('-') || name.startsWith('/')) return false
  if (name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) return false
  return name
    .split('/')
    .every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock'))
}

type RegistrationRefusal = Extract<RegisterClonedRepoOutcome, { outcome: 'refused' }>

/** A registration's refusal, at a request's edge. */
function throwRegistrationRefusal(refusal: RegistrationRefusal): never {
  throw new TRPCError({
    code:
      refusal.reason === 'path-invalid'
        ? 'BAD_REQUEST'
        : refusal.reason === 'machine-unknown'
          ? 'NOT_FOUND'
          : 'PRECONDITION_FAILED',
    message: refusal.detail,
  })
}

/** `path` normalized, or the request's refusal. */
function pathOrThrow(path: string): string {
  const checked = checkRepoPath(path)
  if ('outcome' in checked) throwRegistrationRefusal(checked)
  return checked.path
}

/** Registered repository paths, scoped to their machine. An omitted machine
 * lists every workspace machine; adding resolves the default machine. Refresh
 * asks eligible machines to refresh their saved checkout reports. */
/** What a repo write commits on (ADR 12 D9). */
export type RepoWriter = IssueWriter

/** Machine-side evidence gathered before opening a repository write transaction. */
export interface PreparedRepoAdd {
  readonly path: string
  readonly machineId: MachineId
  readonly originUrl: string | undefined
}

/**
 * What the repository registry is built on (POD-8196): rows, the machine queries and the
 * machines' ports, never a session registry, so every server process serves its requests.
 */
export interface RepoRegistryDeps {
  readonly store: SessionStore
  /** The issues service's repo writes: a registry write and its logical repo records commit together. */
  readonly repoWrites: Pick<IssueService['reports']['store'], 'commitRepoWrite' | 'serverWriter'>
  /** `checkout.scan` (an added root's origin) and `machine.refresh` (a person's rescan). */
  readonly machineQueries: Pick<MachineQueryService, 'ask'>
  /** The branch check of a default parent branch: the `git.read` query. */
  readonly readRepo: GitReader
  /** The machine a request names none of, and the fleet a rescan asks (POD-8162 reads them from rows). */
  readonly machines: Pick<MachineReads, 'defaultMachine' | 'listMachines'>
}

export class RepoRegistry {
  private readonly store: SessionStore

  constructor(private readonly deps: RepoRegistryDeps) {
    this.store = deps.store
  }

  /** Flat list of registered repo paths. Optionally filtered to a machine. */
  async list(machineId?: MachineId): Promise<string[]> {
    return await this.store.repos.listRepoPaths(machineId)
  }

  /** Machines that registered this root or a repository containing it. */
  async machinesForRoot(root: string): Promise<MachineId[]> {
    return [
      ...new Set(
        (await this.store.repos.listRepos())
          .filter((repo) => isMachinePathWithinRoot(repo.path, root))
          .map((repo) => repo.machineId),
      ),
    ]
  }

  /** The longest registered repo root that contains `path` (cwd → repo inference).
   *  Pure over `list()` — see {@link inferRepoFromRoots}. */
  async inferFromPath(path: string, machineId?: MachineId): Promise<string | undefined> {
    return inferRepoFromRoots(await this.list(machineId), path)
  }

  async add(
    writer: RepoWriter,
    path: string,
    machineId?: MachineId,
    prefix?: string,
  ): Promise<void> {
    await this.addPrepared(writer, await this.prepareAdd(path, machineId), prefix)
  }

  async prepareAdd(path: string, machineId?: MachineId): Promise<PreparedRepoAdd> {
    const p = pathOrThrow(path)
    const mid = machineId ?? (await this.deps.machines.defaultMachine())
    // THE GUARD THE REPO SCREEN NEEDED (POD-2700 §2.5). Every path that registers
    // a repository — `repos.add`, `repos.addMany`, `repos.createRepo`, a machine
    // command's end (`registerClonedRepo`), and whatever is written next — asks
    // the one check, which is why it sits at the WRITE rather than in each
    // handler: a filtered dropdown does nothing for a stale tab, a direct RPC call
    // or a CLI, and a per-handler guard is one someone can forget to copy.
    await this.requireRepoHost(mid, p)
    // Inspect only this root on its machine, before the insert. An offline or
    // failing daemon leaves a path-fallback id for a later checkout scan to upgrade.
    let originUrl: string | undefined
    try {
      const scan = await scanCheckouts(this.deps.machineQueries, mid, {
        roots: [p],
        includeHome: false,
        maxDepth: 0,
      })
      if (!('reason' in scan)) {
        originUrl = scan.repositories.find((repo) => machinePathsEqual(repo.path, p))?.originUrl
      }
    } catch {
      // Registration remains available when machine-side origin discovery fails.
    }
    return { path: p, machineId: mid, originUrl }
  }

  /** The database-only registration, after machine-side evidence has been gathered. */
  async addPrepared(writer: RepoWriter, repo: PreparedRepoAdd, prefix?: string): Promise<void> {
    // `prefix` (uppercased courtesy) overrides the derived nice-id prefix (#474).
    // A new repo mints a prefix (addRepo → ensurePrefixForRepoId), so it is a
    // new 'repo' entity on the feed [POD-822].
    // The row and the checkout roots it moved, in one commit: the parts a machine command's end
    // writes too (`registerClonedRepo`, POD-8177).
    await this.commitRepoWrite(writer, async () => {
      await writeRepoRegistration(this.store, {
        machineId: repo.machineId,
        path: repo.path,
        originUrl: repo.originUrl,
        prefix: prefix?.toUpperCase(),
      })
      await this.registrationPushed(repo.machineId)
    })
  }

  /** The one repository-host check (`checkRepoHost`), thrown at the request's edge. */
  private async requireRepoHost(machineId: MachineId, path: string): Promise<void> {
    const refusal = await checkRepoHost(this.store, machineId, path)
    if (refusal !== undefined) throwRegistrationRefusal(refusal)
  }

  /** Change a repo's human-facing prefix (#474). Validated ^[A-Z]{2,5}$ + unique
   *  server-wide; previously written refs stop resolving (the caller warns). */
  async setPrefix(
    writer: RepoWriter,
    path: string,
    prefix: string,
    machineId?: MachineId,
  ): Promise<void> {
    const mid = machineId ?? (await this.deps.machines.defaultMachine())
    await this.commitRepoWrite(
      writer,
      async () =>
        await this.store.repos.setRepoPrefix(mid, normalizeRepoPath(path), prefix.toUpperCase()),
    )
  }

  /**
   * Set (or clear, with null) the repo's base branch: the parent new issues in it
   * are cut from and the branch they land on [POD-2065]. Refused unless the branch
   * exists in the checkout at `path`, asked of the machine that holds it. Existing
   * issues keep their parent; only issues created afterwards pick this up.
   */
  async setDefaultParentBranch(
    writer: RepoWriter,
    path: string,
    branch: string | null,
    machineId?: MachineId,
  ): Promise<void> {
    await this.verifyDefaultParentBranch(path, branch, machineId)
    await this.storeDefaultParentBranch(writer, path, branch, machineId)
  }

  /**
   * The check half of {@link setDefaultParentBranch}: the name is a branch name
   * and the branch exists in the checkout, asked of the machine that holds it.
   * Throws the refusal. A daemon round trip, so it runs before any unit of work
   * (the sync write path asks it at the target check, POD-6417).
   */
  async verifyDefaultParentBranch(
    path: string,
    branch: string | null,
    machineId?: MachineId,
  ): Promise<void> {
    const mid = machineId ?? (await resolveGitMachine(this.store, path))
    const p = normalizeRepoPath(path)
    const name = branch?.trim() || null
    if (name !== null) {
      // A name, not a revision: `refs/heads/<x>` plus the daemon's `^{commit}` would
      // otherwise let `tf.dev~1` resolve and be stored as a branch.
      if (!isBranchName(name))
        throw new TRPCError({ code: 'BAD_REQUEST', message: `invalid branch name '${name}'` })
      const { readRepo } = this.deps
      const found = await readRepo('revParseVerify', p, { ref: `refs/heads/${name}` }, mid)
      if (!found.ok) {
        // A repository that cannot resolve HEAD either did not answer; say that
        // rather than blaming the branch.
        const head = await readRepo('revParseVerify', p, { ref: 'HEAD' }, mid)
        if (!head.ok)
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: `could not read the repository at ${p}: ${head.output.trim()}`,
          })
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: `branch '${name}' does not exist in ${p}`,
        })
      }
    }
  }

  /** The write half of {@link setDefaultParentBranch}, database only. */
  async storeDefaultParentBranch(
    writer: RepoWriter,
    path: string,
    branch: string | null,
    machineId?: MachineId,
  ): Promise<void> {
    const mid = machineId ?? (await this.deps.machines.defaultMachine())
    await this.commitRepoWrite(
      writer,
      async () =>
        await this.store.repos.setRepoDefaultParentBranch(
          mid,
          normalizeRepoPath(path),
          branch?.trim() || null,
        ),
    )
  }

  /**
   * A registry write and the repo truth it moves, in one ledger commit
   * [POD-822, POD-6524].
   *
   * The prefix is the join input for every `displayRef` a replica derives, and
   * this registry is the ONLY thing that writes it. Without a change row the
   * write would land in sqlite and stop there: the replica keeps rendering
   * `POD-13` under the old prefix until some unrelated issue write happened to
   * trigger a full reconcile. That is a bug that presents as a caching problem
   * and is really a missing emitter, so the change rides the write.
   *
   * A declared commit rather than a reconcile after the write: the change rows
   * carry the causing command's provenance (a `repos.*` write through
   * `sync.submit` confirms by its `mutationId`, POD-6272), and the store write
   * and its rows commit or roll back together. The declaration covers the
   * LOGICAL repos, a handful of rows deduped to no-op when nothing changed;
   * deliberately NOT O(the repo's issues), which is what keeping the prefix on
   * its own entity buys (the D7.2 decision POD-822 recorded, see model's
   * `repo/fields.ts`).
   */
  /**
   * One repo write, on `writer` (ADR 12 D9): a fleet command's own writer, or the
   * issues service's server writer for the server's own repo facts (a clone's
   * origin, a scan).
   */
  private async commitRepoWrite<T>(writer: RepoWriter, write: () => Promise<T>): Promise<T> {
    return await this.deps.repoWrites.commitRepoWrite(writer, write)
  }

  /** The server's own repo writer: the issues service's (`issues.server`), for
   *  the repo facts the server records on its own account (a clone's register). */
  get serverWriter(): RepoWriter {
    return this.deps.repoWrites.serverWriter
  }

  async remove(writer: RepoWriter, path: string, machineId?: MachineId): Promise<void> {
    const mid = machineId ?? (await this.deps.machines.defaultMachine())
    // The removed checkout may have been the repo's chosen root or the source
    // of its name (POD-6246): the logical repo row is a function of the rest.
    // The row, the checkout roots it moved and the machine's nudge, in one commit.
    await this.commitRepoWrite(writer, async () => {
      await this.store.repos.removeRepo(normalizeRepoPath(path), mid)
      await writeRegisteredCheckoutRoots(this.store, mid, new Date().toISOString())
      await this.registrationPushed(mid)
    })
  }

  /**
   * In the registration's transaction: a machine nudge row of topic `machine-settings`. The
   * process holding the machine's link then sends its daemon the changed list of registered
   * repositories (`MachineSettingsService.deliverCurrent`), which starts or stops its watch.
   */
  private async registrationPushed(machineId: MachineId): Promise<void> {
    await nudgeMachine(this.store, machineId, MACHINE_SETTINGS_NUDGE)
  }

  /**
   * Ask every machine this caller may use and bring its checkout records up
   * to date (POD-6644): the explicit "look again" a person asks for after
   * changing repositories outside Podium. The checkouts themselves reach the
   * apps as reported records; this answers only failures to request a refresh. Machine scan
   * diagnostics do not travel back with this request.
   *
   * @param mayUse - the machines this caller may place work on (POD-1079): a
   * scan walks the machine's filesystem through its daemon, which is the
   * code-execution boundary `use` draws.
   */
  async rescanUsable(
    mayUse: (machineId: MachineId) => boolean,
  ): Promise<GitDiscoveryDiagnosticWire[]> {
    const machineIds = (await this.deps.machines.listMachines())
      .filter(
        (machine) => structuralEligibility(machine, HOST_REPOS) === undefined && mayUse(machine.id),
      )
      .map((machine) => machine.id)
    if (machineIds.length === 0) {
      return [{ severity: 'error', path: '', message: 'no machines available' }]
    }
    const diagnostics = await Promise.all(
      machineIds.map(async (machineId): Promise<GitDiscoveryDiagnosticWire[]> => {
        try {
          await this.deps.machineQueries.ask(MACHINE_QUERY_KINDS.machineRefresh, machineId, {
            what: ['checkouts'],
          })
          return []
        } catch (error) {
          return [
            {
              severity: 'error',
              path: '',
              message: error instanceof Error ? error.message : String(error),
            },
          ]
        }
      }),
    )
    return diagnostics.flat()
  }
}
