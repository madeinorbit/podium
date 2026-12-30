/**
 * Worktree-aware handoff target selection.
 *
 * Handoff is reachable only from deferred interaction menus in the web client,
 * so keeping its path and candidate projection out of the app-shell selection
 * module preserves that existing lazy boundary.
 */
import type { z } from 'zod'
import { HANDOFF_HARNESS_KINDS } from '../entities/agent'
import type { IssueWorkspace } from '../fields/issue'
import { isFolderOrigin, repoNameFromOrigin } from '../identity/git-identity'
import { worktreeForCwd, worktreeSubpath } from '../identity/worktree'
import type { MachineId, RepoId } from '../ids/brands'
import {
  type AgentCapabilityRejection,
  agentCapabilityRejection,
  type HandoffMachine,
  type RepoMachines,
} from './machine-selection'

export interface HandoffSession {
  cwd: string
  machineId?: MachineId
  agentKind: string
  /** The three facts {@link sessionMoveBlocker} reads; without a status, nothing is claimed. */
  status?: string
  resumable?: boolean
  neverBound?: true
}

export type HandoffIssue = {
  [K in 'branch' | 'worktreePath']?: z.infer<typeof IssueWorkspace>[K] | null
}
export type HandoffWorktree = { path: string; isMain: boolean; machineId?: MachineId }
export interface HandoffRepo extends RepoMachines {
  repoId?: RepoId
  originUrl?: string
  worktrees: HandoffWorktree[]
}

export interface HandoffSourceRef<R extends HandoffRepo> {
  repo: R
  /** The worktree to move, or the project folder the session sits in (`via: 'folder'`). */
  worktreePath: string
  /** Where the agent sits inside it (`''` = its root); the resumed agent lands there. */
  subpath: string
  /** Which layer resolved it: the cwd's own worktree, the issue's, or the project folder. */
  via: 'cwd' | 'issue' | 'folder'
}

/**
 * The worktree a session would hand off, and where inside it the agent sits
 *
 *
 * `session.cwd` is the shell's MOMENTARY cwd — the daemon restamps it as the
 * agent moves — so requiring it to equal a worktree path is not a workable gate:
 * an agent that runs one command against the main checkout would silently lose
 * eligibility. Three layers instead:
 *   1. containment — the worktree that CONTAINS the cwd (a subdir still counts);
 *   2. issue-anchored — when the cwd has drifted onto the main checkout, the
 *      attached issue's own worktree is still this session's home, so move that;
 *   3. the project folder itself (POD-9482): a draft has no worktree. Its conversation and its
 *      own work move, never the folder as a whole; git has the final say at export.
 */
export function handoffSource<R extends HandoffRepo>(
  session: HandoffSession,
  repos: R[],
  issue?: HandoffIssue,
): HandoffSourceRef<R> | null {
  const onMachine = (worktree: HandoffWorktree): boolean =>
    session.machineId === undefined || worktree.machineId === session.machineId
  // The worktree owning the cwd, across every repo. Longest match wins, so a cwd
  // under `<repo>/.worktrees/x` belongs to that worktree, not the parent checkout.
  let home: { repo: R; worktree: HandoffWorktree } | null = null
  for (const repo of repos) {
    const owned = repo.worktrees.filter(onMachine)
    const path = worktreeForCwd(
      session.cwd,
      owned.map((worktree) => worktree.path),
    )
    if (path === null || (home !== null && home.worktree.path.length >= path.length)) continue
    const worktree = owned.find((candidate) => candidate.path === path)
    if (worktree) home = { repo, worktree }
  }
  if (!home) return null
  if (!home.worktree.isMain) {
    return {
      repo: home.repo,
      worktreePath: home.worktree.path,
      subpath: worktreeSubpath(home.worktree.path, session.cwd),
      via: 'cwd',
    }
  }
  // Drifted onto the main checkout. Anchor on the issue's worktree instead — but
  // only within the repo the session is actually in, so the package's repo
  // identity still matches the tree it carries.
  //
  // The worktree alone anchors this; `issue.branch` is deliberately NOT required.
  // The handoff takes its branch from git in the worktree, never from the issue
  // row, so a null `branch` is a bookkeeping gap, not a missing workspace — and
  // on live data 19 sessions sit on issues with a worktree and no branch.
  if (issue?.worktreePath) {
    const worktree = home.repo.worktrees.find(
      (candidate) =>
        candidate.path === issue.worktreePath && !candidate.isMain && onMachine(candidate),
    )
    if (worktree) {
      return { repo: home.repo, worktreePath: worktree.path, subpath: '', via: 'issue' }
    }
  }
  return {
    repo: home.repo,
    worktreePath: home.worktree.path,
    subpath: worktreeSubpath(home.worktree.path, session.cwd),
    via: 'folder',
  }
}

/**
 * Why a session cannot be handed off ANYWHERE — a property of the session, not of
 * any one machine, so it disables the whole menu.
 *  - `harness`: only claude-code/codex can be exported and resumed elsewhere.
 *  - `no-conversation`: the agent has not begun one, so there is nothing to go on with.
 *  - `no-repository`: its folder is in no repository of its machine.
 *  - `repo-unregistered`: the worktree's repo has no stable cross-machine identity,
 *    so no other machine's checkout can be matched to it.
 */
export type HandoffBlocker = 'harness' | 'no-conversation' | 'no-repository' | 'repo-unregistered'
/**
 * Why one machine cannot receive this session. `repo-missing`: no other machine can clone its
 * repository. `repo-unrecognised`: the machine has one of this name whose origin is a folder there,
 * so nothing says that it is the same.
 */
export type HandoffRejection = AgentCapabilityRejection | 'repo-missing' | 'repo-unrecognised'
export interface HandoffCandidate<M> {
  machine: M
  /** `undefined` = eligible; otherwise why this machine is refused. */
  rejection?: HandoffRejection
}
export interface HandoffAvailability<M> {
  /** Set when nothing about the machine list matters — the session itself can't move. */
  blocker?: HandoffBlocker
  /** Every OTHER machine holding this repo, eligible or not (empty when blocked). */
  candidates: HandoffCandidate<M>[]
}

/**
 * The full handoff picture for a session: whether it can move at all, and every
 * other machine that holds its repo WITH the reason each is or isn't a valid
 * target.
 *
 * Returns reasons rather than a filtered list because the menu states its case
 * instead of vanishing (POD-821): a silently-hidden Handoff item is
 * indistinguishable from a broken eligibility gate, which is exactly how a stale
 * repo list went unnoticed after a successful handoff.
 */
/** Data-driven picker exception: browser-safe model code cannot import the
 * node-only harness manifest, so the handoff menu carries its closed choices as
 * data — derived from {@link HANDOFF_HARNESS_KINDS}, not restated. */
const HANDOFF_CAPABLE_HARNESSES: ReadonlySet<string> = new Set(HANDOFF_HARNESS_KINDS)


/** Why a session cannot move, by what it is alone: its harness, or that it said nothing yet. */
export function sessionMoveBlocker(
  session: Omit<HandoffSession, 'cwd'>,
): 'harness' | 'no-conversation' | undefined {
  if (!HANDOFF_CAPABLE_HARNESSES.has(session.agentKind)) return 'harness'
  return session.status !== undefined && (session.resumable !== true || session.neverBound)
    ? 'no-conversation'
    : undefined
}

/** Whether a machine without `repo` could clone it: it has an address, and that is no folder. */
const cloneable = (repo: RepoMachines): boolean =>
  Boolean(repo.originUrl) && !isFolderOrigin(repo.originUrl)

/** Whether a repository on another machine may be `repo` with a folder there as its origin. */
export function maybeSameRepo(
  repo: { originUrl?: string | null },
  other: { originUrl?: string | null },
): boolean {
  if (!repo.originUrl || !other.originUrl || !isFolderOrigin(other.originUrl)) return false
  const name = repoNameFromOrigin(repo.originUrl)?.toLowerCase()
  return name !== undefined && name === repoNameFromOrigin(other.originUrl)?.toLowerCase()
}

/** Why a new sandbox cannot receive this session: it has to clone the repository. */
export function cloudHandoffRejection(
  session: HandoffSession,
  repos: HandoffRepo[],
  issue?: HandoffIssue,
): 'repo-missing' | undefined {
  const source = handoffSource(session, repos, issue)
  return source && !cloneable(source.repo) ? 'repo-missing' : undefined
}

export function handoffAvailability<M extends HandoffMachine>(
  session: HandoffSession,
  repos: HandoffRepo[],
  machines: M[],
  issue?: HandoffIssue,
): HandoffAvailability<M> {
  const blocker = sessionMoveBlocker(session)
  if (blocker) return { blocker, candidates: [] }
  const source = handoffSource(session, repos, issue)
  if (!source) return { blocker: 'no-repository', candidates: [] }
  if (!source.repo.repoId) return { blocker: 'repo-unregistered', candidates: [] }
  const repoMachineIds = new Set<string>(
    (source.repo.machines ?? []).map((entry) => entry.machineId),
  )
  const unrecognised = new Set<string>(
    repos
      .filter((repo) => repo !== source.repo && maybeSameRepo(source.repo, repo))
      .flatMap((repo) => (repo.machines ?? []).map((entry) => entry.machineId)),
  )
  const repoRejection = (machineId: string): HandoffRejection | undefined => {
    if (repoMachineIds.has(machineId)) return undefined
    if (!cloneable(source.repo)) return 'repo-missing'
    return unrecognised.has(machineId) ? 'repo-unrecognised' : undefined
  }
  const candidates = machines
    .filter((machine) => machine.id !== session.machineId && machine.sandbox !== true)
    .map((machine) => {
      const capability = agentCapabilityRejection(machine, session.agentKind)
      const rejection: HandoffRejection | undefined = capability ?? repoRejection(machine.id)
      return { machine, ...(rejection ? { rejection } : {}) }
    })
  return { candidates }
}

/** Eligible move targets for a handoff-capable session. */
export function handoffTargets<M extends HandoffMachine>(
  session: HandoffSession,
  repos: HandoffRepo[],
  machines: M[],
  issue?: HandoffIssue,
): M[] {
  return handoffAvailability(session, repos, machines, issue)
    .candidates.filter((candidate) => candidate.rejection === undefined)
    .map((candidate) => candidate.machine)
}
