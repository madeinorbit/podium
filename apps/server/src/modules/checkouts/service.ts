import {
  type CheckoutWire,
  checkoutRowId,
  type GitRepositoryWire,
  type MachineId,
  machinePathKey,
  type RepoId,
} from '@podium/model'
import type { RepositoryCheckoutsReport } from '@podium/protocol/daemon'
import type { LedgerWriter } from '@podium/sync'
import type { SessionStore } from '../../store'
import { type CheckoutRow, checkoutWireOf } from '../../store/checkouts'
import { normalizeRepoPath } from '../../store/repos'

export interface CheckoutsDeps {
  readonly store: {
    readonly checkouts: SessionStore['checkouts']
    readonly repos: Pick<SessionStore['repos'], 'listRepos' | 'updateRepoOrigin'>
    transact: SessionStore['transact']
  }
  /** The server's own writer: the checkout rows are written inside its commit. */
  writer(): Pick<LedgerWriter, 'commit'>
  /**
   * Run a write of the repo registry (scanned origins that moved, POD-6246) in
   * one commit, so the logical repo records it changes are appended with it.
   */
  commitRepoWrite(write: () => Promise<void>): Promise<void>
  now(): string
}

/** The fields a change compares: everything on the record. */
const sameCheckout = (a: CheckoutRow, b: CheckoutRow): boolean =>
  a.root === b.root &&
  a.kind === b.kind &&
  (a.repoId ?? null) === (b.repoId ?? null) &&
  (a.branch ?? null) === (b.branch ?? null) &&
  (a.originUrl ?? null) === (b.originUrl ?? null) &&
  a.locked === b.locked &&
  a.prunable === b.prunable

/** Registered roots as the scan should see them. */
interface Registered {
  readonly path: string
  readonly repoId: RepoId | null
  readonly originUrl: string | null
}

/**
 * The checkouts one scan says a machine holds under the roots it reported, and
 * the roots it reported. Pure: `service.test.ts` drives it with fixtures.
 */
export function checkoutsFromScan(
  machineId: MachineId,
  registered: readonly Registered[],
  repositories: readonly GitRepositoryWire[],
): { rows: CheckoutRow[]; reported: Set<string> } {
  const rootKeys = new Map(registered.map((root) => [machinePathKey(root.path), root]))
  const reported = new Set<string>()
  const rows = new Map<string, CheckoutRow>()
  // A registered root that another registered root's scan lists as one of its
  // worktrees is that worktree: one path is one checkout, and the apps show it
  // under its parent (the old client dropped such standalone duplicates).
  const linked = new Set<string>()
  for (const repo of repositories) {
    const parent = machinePathKey(normalizeRepoPath(repo.path))
    // Only a main repository's listing demotes a root: a linked worktree's own
    // listing names its main repository too, which stays a root.
    if (!rootKeys.has(parent) || repo.kind === 'worktree') continue
    for (const worktree of repo.worktrees ?? []) {
      const key = machinePathKey(normalizeRepoPath(worktree.path))
      if (key !== parent) linked.add(key)
    }
  }
  for (const repo of repositories) {
    const rootPath = normalizeRepoPath(repo.path)
    const root = rootKeys.get(machinePathKey(rootPath))
    if (!root) continue
    reported.add(machinePathKey(rootPath))
    if (linked.has(machinePathKey(rootPath))) continue
    rows.set(machinePathKey(rootPath), {
      machineId,
      path: root.path,
      root: root.path,
      kind: repo.kind,
      repoId: root.repoId,
      branch: repo.branch ?? null,
      originUrl: repo.originUrl ?? root.originUrl,
      locked: false,
      prunable: false,
    })
  }
  for (const repo of repositories) {
    const root = rootKeys.get(machinePathKey(normalizeRepoPath(repo.path)))
    if (!root) continue
    for (const worktree of repo.worktrees ?? []) {
      const path = normalizeRepoPath(worktree.path)
      const key = machinePathKey(path)
      // The main worktree is the root itself; a registered root that is linked
      // here is recorded as this worktree (above).
      if (rows.has(key) || key === machinePathKey(root.path)) continue
      rows.set(key, {
        machineId,
        path,
        root: root.path,
        kind: 'worktree',
        repoId: root.repoId,
        branch: worktree.branch ?? null,
        originUrl: null,
        locked: worktree.locked === true,
        prunable: worktree.prunable === true,
      })
    }
  }
  return { rows: [...rows.values()], reported }
}

/**
 * The writes that bring `stored` to what the scan found. Roots the scan did not
 * report keep their rows; a registered root with no row gets one; a row under
 * no registered root goes.
 */
export function checkoutDiff(
  machineId: MachineId,
  registered: readonly Registered[],
  stored: readonly CheckoutRow[],
  scanned: { rows: readonly CheckoutRow[]; reported: ReadonlySet<string> },
): { upserts: CheckoutRow[]; removes: CheckoutRow[] } {
  const storedByKey = new Map(stored.map((row) => [machinePathKey(row.path), row]))
  const desired = new Map(scanned.rows.map((row) => [machinePathKey(row.path), row]))
  const registeredKeys = new Set(registered.map((root) => machinePathKey(root.path)))
  // If a main root is unregistered while one of its linked worktrees stays registered,
  // retain the known topology under that root. Its unchanged daemon value need not be sent again.
  const retainedRoots = new Map<string, Registered>()
  for (const root of [...registered].sort((a, b) => a.path.localeCompare(b.path))) {
    const held = storedByKey.get(machinePathKey(root.path))
    if (held && !registeredKeys.has(machinePathKey(held.root))) {
      const old = machinePathKey(held.root)
      if (!retainedRoots.has(old)) retainedRoots.set(old, root)
    }
  }
  for (const row of stored) {
    const owner = retainedRoots.get(machinePathKey(row.root))
    if (!owner || scanned.reported.has(machinePathKey(owner.path))) continue
    const key = machinePathKey(row.path)
    if (desired.has(key)) continue
    const root = key === machinePathKey(owner.path)
    desired.set(key, {
      ...row,
      root: owner.path,
      repoId: owner.repoId,
      kind: root ? row.kind : 'worktree',
      originUrl: root ? owner.originUrl : null,
      locked: root ? false : row.locked,
      prunable: root ? false : row.prunable,
    })
  }
  // A registered root the scan did not report still exists as a registration.
  for (const root of registered) {
    const key = machinePathKey(root.path)
    if (scanned.reported.has(key) || desired.has(key) || storedByKey.has(key)) continue
    desired.set(key, {
      machineId,
      path: root.path,
      root: root.path,
      kind: 'repository',
      repoId: root.repoId,
      branch: null,
      originUrl: root.originUrl,
      locked: false,
      prunable: false,
    })
  }
  const upserts: CheckoutRow[] = []
  const removes: CheckoutRow[] = []
  for (const [key, row] of desired) {
    const before = storedByKey.get(key)
    if (before === undefined || !sameCheckout(before, row)) upserts.push(row)
  }
  for (const [key, row] of storedByKey) {
    if (desired.has(key)) continue
    const rootKey = machinePathKey(row.root)
    // Under a root the scan answered for, or under no registered root at all.
    if (scanned.reported.has(rootKey) || !registeredKeys.has(rootKey)) removes.push(row)
  }
  return { upserts, removes }
}

/** The registered roots of `machineId`, as a scan sees them. */
async function registeredOn(
  repos: Pick<SessionStore['repos'], 'listRepos'>,
  machineId: MachineId,
): Promise<Registered[]> {
  return (await repos.listRepos(machineId)).map((root) => ({
    path: normalizeRepoPath(root.path),
    repoId: root.repoId,
    originUrl: root.originUrl,
  }))
}

/**
 * THE CHECKOUT ROOTS A REGISTRATION MOVED, WITHOUT A SCAN (POD-8177): a registered root with no
 * row gets one, a row under no registered root goes. Database only, in the caller's transaction
 * and inside the caller's ledger commit, so their records commit with the registration that
 * moved them; true when it wrote. A request's registration (`RepoRegistry.addPrepared`,
 * `addKnownOrigin`) and a machine command's end (`registerClonedRepo`) write it; a removal's
 * `registrationsChanged` is the same diff with no scan rows, in a commit of its own.
 */
export async function writeRegisteredCheckoutRoots(
  store: {
    readonly checkouts: Pick<SessionStore['checkouts'], 'ofMachine' | 'apply'>
    readonly repos: Pick<SessionStore['repos'], 'listRepos'>
  },
  machineId: MachineId,
  now: string,
): Promise<boolean> {
  const registered = await registeredOn(store.repos, machineId)
  const stored = await store.checkouts.ofMachine(machineId)
  const scanned = checkoutsFromScan(machineId, registered, [])
  const { upserts, removes } = checkoutDiff(machineId, registered, stored, scanned)
  if (upserts.length === 0 && removes.length === 0) return false
  await store.checkouts.apply(upserts, removes, now)
  return true
}

export class CheckoutsService {
  constructor(private readonly deps: CheckoutsDeps) {}

  /** One registered repository's value, inside the machine report batch transaction. */
  async applyReport(machineId: MachineId, body: RepositoryCheckoutsReport): Promise<void> {
    await this.reconcile(machineId, body)
  }

  private async registeredOn(machineId: MachineId): Promise<Registered[]> {
    return await registeredOn(this.deps.store.repos, machineId)
  }

  /**
   * The origins a scan reported for registered roots are recorded: a late or
   * changed remote upgrades a path-derived repo id, and can rename the logical
   * repo (POD-6246), whose record is published in the same commit. An
   * unchanged one does nothing.
   */
  private async recordOrigins(
    machineId: MachineId,
    registered: readonly Registered[],
    repositories: readonly GitRepositoryWire[],
  ): Promise<boolean> {
    const stored = new Map(registered.map((root) => [machinePathKey(root.path), root.originUrl]))
    const moved = repositories.flatMap((repo) => {
      if (!repo.originUrl) return []
      const key = machinePathKey(normalizeRepoPath(repo.path))
      if (!stored.has(key) || stored.get(key) === repo.originUrl) return []
      return [{ path: repo.path, originUrl: repo.originUrl }]
    })
    if (moved.length === 0) return false
    // The origins and the logical repo records they move, in one commit.
    await this.deps.commitRepoWrite(async () => {
      for (const repo of moved) {
        await this.deps.store.repos.updateRepoOrigin(machineId, repo.path, repo.originUrl)
      }
    })
    return true
  }

  /** The registrations moved (a repo added or removed): write the roots without scanning. */
  async registrationsChanged(machineId: MachineId): Promise<void> {
    await this.reconcile(machineId)
  }

  private async reconcile(machineId: MachineId, report?: RepositoryCheckoutsReport): Promise<void> {
    await this.deps.store.transact(async () => {
      let registered = await this.registeredOn(machineId)
      const key = report && machinePathKey(normalizeRepoPath(report.path))
      const root = registered.find((root) => machinePathKey(root.path) === key)
      // A late value cannot bring an unregistered root back.
      if (report && !root) return
      const repositories = report && !('missing' in report) ? [report] : []
      if (await this.recordOrigins(machineId, registered, repositories)) {
        registered = await this.registeredOn(machineId)
      }
      const stored = await this.deps.store.checkouts.ofMachine(machineId)
      const scanned = checkoutsFromScan(machineId, registered, repositories)
      if (report && 'missing' in report && root) {
        scanned.reported.add(machinePathKey(root.path))
        // A missing folder still has its registered root; only its worktrees go.
        const held = stored.find((row) => machinePathKey(row.path) === key)
        scanned.rows.push(
          held ?? {
            machineId,
            path: root.path,
            root: root.path,
            kind: 'repository',
            repoId: root.repoId,
            branch: null,
            originUrl: root.originUrl,
            locked: false,
            prunable: false,
          },
        )
      }
      // A separately registered linked worktree remains under the main root that reported it.
      if (report && !('missing' in report) && report.kind === 'worktree') {
        const held = stored.find((row) => machinePathKey(row.path) === key)
        if (
          held &&
          machinePathKey(held.root) !== key &&
          registered.some((root) => machinePathKey(root.path) === machinePathKey(held.root))
        ) {
          scanned.rows = scanned.rows
            .filter((row) => machinePathKey(row.path) === key)
            .map((row) => ({
              ...row,
              root: held.root,
              repoId: held.repoId,
              originUrl: held.originUrl,
              locked: held.locked,
              prunable: held.prunable,
            }))
        }
      }
      const { upserts, removes } = checkoutDiff(machineId, registered, stored, scanned)
      if (upserts.length === 0 && removes.length === 0) return
      await this.deps.writer().commit({
        write: async () => await this.deps.store.checkouts.apply(upserts, removes, this.deps.now()),
      })
    })
  }

  /** Every stored checkout as the `checkout` kind's full truth (the boot reconcile). */
  async allRows(): Promise<{ id: string; value: CheckoutWire }[]> {
    return (await this.deps.store.checkouts.all()).map((row) => ({
      id: checkoutRowId(row.machineId, row.path),
      value: checkoutWireOf(row),
    }))
  }
}
