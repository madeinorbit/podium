import type { IssueAction, IssueId, MachineId } from '@podium/model'
import { machinePathKey, machinePathsEqual } from '@podium/model'
import type { IssueAccessIndex } from '../../issue-authz'
import type { GrantsRepository } from '../../store/grants'
import type { IssuesRepository } from '../../store/issues'
import type { ReposRepository } from '../../store/repos'
import { deepestOwner, soleOwner } from './folder-owner'
import { readIssue } from './issue-reader'

/** Issue authorization reads the committed IssueStore rows outside mutation
 * spans and live repository rows inside them; which issue owns a folder is one
 * indexed query (`folder-owner.ts`, POD-6155). */
export class DurableIssueAccessIndex implements IssueAccessIndex {
  constructor(
    private readonly issues: IssuesRepository,
    private readonly grants: GrantsRepository,
    private readonly repos: ReposRepository,
  ) {}

  async has(id: IssueId): Promise<boolean> {
    return (await readIssue(this.issues, id)) !== null
  }

  async ancestorIds(id: IssueId): Promise<string[]> {
    const ancestors: string[] = []
    const seen = new Set<string>()
    let parent = (await readIssue(this.issues, id))?.parentId ?? null
    while (parent && !seen.has(parent)) {
      seen.add(parent)
      ancestors.push(parent)
      parent = (await readIssue(this.issues, parent))?.parentId ?? null
    }
    return ancestors
  }

  async getMeta(id: IssueId) {
    return await readIssue(this.issues, id)
  }

  /** Whether `cwd` is exactly some live issue's worktree. */
  async isIssueWorktree(cwd: string): Promise<boolean> {
    return (await this.issues.worktreeOwnerCandidates([cwd])).some(
      (row) => row.worktreePath !== null && machinePathsEqual(row.worktreePath, cwd),
    )
  }

  /** The one live issue whose worktree holds `cwd` (see `soleOwner`). With
   *  `machineId`, only an issue homed on that machine (or on none) counts. */
  async soleOwnerForCwd(cwd: string, machineId?: MachineId): Promise<IssueId | null> {
    const roots = async (machine?: MachineId) =>
      new Set((await this.repos.listRepoPaths(machine)).map(machinePathKey))
    const any = await roots()
    const home = machineId === undefined ? any : await roots(machineId)
    return soleOwner(
      await this.issues.worktreeOwnerCandidates([cwd]),
      cwd,
      { any, home },
      machineId,
    )
  }

  /** With a machine, only a worktree recorded on that machine can own the
   *  folder. An unhomed worktree cannot grant session authority. */
  async issueForCwd(cwd: string, machineId?: MachineId): Promise<IssueId | null> {
    const rows = await this.issues.worktreeOwnerCandidates([cwd])
    return deepestOwner(
      machineId === undefined ? rows : rows.filter((row) => row.machineId === machineId),
      cwd,
    )
  }

  /**
   * The issue whose worktree each dock shell's folder is, for the shell lifetime (POD-9355). A
   * registered repository's MAIN checkout is shared workspace, never an issue's own worktree
   * (#582, as in {@link soleOwnerForCwd}): a finished issue that once worked there would
   * otherwise put every shell opened in the project folder to sleep. One indexed read, and the
   * repository list the store holds.
   */
  async shellIssuesForCwds(cwds: Iterable<string>): Promise<Map<string, IssueId | null>> {
    const owners = new Map<string, IssueId | null>()
    const unique = [...new Set(cwds)]
    if (unique.length === 0) return owners
    const roots = new Set((await this.repos.listRepoPaths()).map(machinePathKey))
    const rows = (await this.issues.worktreeOwnerCandidates(unique)).filter(
      (row) => row.worktreePath === null || !roots.has(machinePathKey(row.worktreePath)),
    )
    for (const cwd of unique) owners.set(cwd, deepestOwner(rows, cwd))
    return owners
  }

  /**
   * {@link issueForCwd} for many cwds in ONE indexed read of the candidate
   * issues (POD-5941, POD-6155): the host sample asks this for every live shell
   * every five seconds, so its cost must not follow the number of shells or of
   * issues.
   */
  async issuesForCwds(cwds: Iterable<string>): Promise<Map<string, IssueId | null>> {
    const owners = new Map<string, IssueId | null>()
    const unique = [...new Set(cwds)]
    if (unique.length === 0) return owners
    const rows = await this.issues.worktreeOwnerCandidates(unique)
    for (const cwd of unique) owners.set(cwd, deepestOwner(rows, cwd))
    return owners
  }
}
