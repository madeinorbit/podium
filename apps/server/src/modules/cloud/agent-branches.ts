/**
 * AN AGENT WITH A SANDBOX OF ITS OWN BRINGS ITS WORK BACK (POD-9345;
 * docs/design/cloud-sandboxes.md 3.1).
 *
 * Such an agent works on a branch of its own, `<task branch>--<agent>`, cut from the task's branch.
 * This module carries that branch to the task, from rows only, in whichever process a step ends:
 *
 * | when                                             | what                                        |
 * |--------------------------------------------------|---------------------------------------------|
 * | the run that made the checkout ended             | where it is, and the commit it was cut from |
 * | the agent settled (a turn or its session ended)  | `branch.export` in the sandbox              |
 * | the export ended with new commits                | its pack is SAVED in Podium, then brought   |
 * | the task was started (then, or later)            | `branch.import` into its repository, which  |
 * |                                                  | puts the commits on that branch             |
 *
 * SAVED FIRST. The pack stays held under {@link heldBranchId} until a newer one is whole, so the
 * commits outlive the sandbox. With no worktree on the task, or its machine away, the save waits:
 * the import is an ordinary command of an offline machine.
 *
 * NEVER MERGED. The commits land on a branch of their own; nobody's checkout changes. A branch of
 * that name somebody else moved is left alone, and the commits get the next free name
 * (`placeBranch` in the daemon). The person and the agent that asked are told the branch
 * (`agent-branches-told.ts`).
 *
 * ONE EXPORT AT A TIME per agent: a settle while one is open asks again when it ends. A sandbox
 * that is going to sleep is not woken for it: every settle before that had its own export. Files
 * that are not committed are counted here and saved by the save of the whole sandbox (3.10).
 */
import {
  asIssueId,
  type IssueId,
  isMachinePathWithinRoot,
  type MachineId,
  machinePathsEqual,
  type SessionId,
} from '@podium/model'
import {
  BRANCH_BUNDLE_FILE,
  BranchExportCommandBody,
  BranchExportCommandResult,
  BranchExportFailure,
  BranchImportCommandBody,
  BranchImportCommandResult,
} from '@podium/protocol/daemon'
import type { IssueRow, SessionStore } from '../../store'
import type { AgentBranchRow } from '../../store/agent-branches'
import { BRANCH_EXPORT_KIND, BRANCH_IMPORT_KIND, branchPartition } from '../issues/branch-transfer'
import {
  cancelMachineCommand,
  createMachineCommand,
  deleteCommandFiles,
  getMachineCommand,
  holdCommandFile,
  MachineCommandRefusedError,
  type MachineCommandView,
  onCommandEnded,
  shareCommandFile,
} from '../machine-commands'
import { scheduleBranchTold } from './agent-branches-refs'

/** What the save of an agent's branch is held under. */
export const heldBranchId = (sessionId: SessionId | string): string =>
  `agent-branch:${sessionId}:save`

const commandId = (row: AgentBranchRow, leg: 'export' | 'import'): string =>
  `agent-branch:${row.sessionId}:${leg}:${row.asks + 1}`

/** The member a command on `machineId` runs for: the one whose machine it is. */
async function memberOf(store: SessionStore, machineId: MachineId) {
  const custodian = await store.machines.custodian(machineId)
  return custodian === null ? {} : { onBehalfOf: custodian }
}

/** Why a step ended other than well, in a person's words. */
function reasonOf(command: MachineCommandView): string {
  switch (command.reason) {
    case 'too-large': {
      const { data } = BranchExportFailure.safeParse(command.result)
      const size = data?.sizeBytes ? ` (${Math.ceil(data.sizeBytes / (1024 * 1024))} MB)` : ''
      return `its commits are too large to bring back${size}`
    }
    case 'missing-commit':
      return 'its branch is gone from its checkout'
    case 'missing-repository':
      return 'the repository is not there any more'
    case 'repo-busy':
    case 'git-locked':
      return 'the repository was busy'
    case 'timed-out':
      return 'it took too long'
    default:
      return command.reason ?? 'the machine could not say how it ended'
  }
}

// ---- the row -----------------------------------------------------------------------------------

/** The run that made (or adopted) the agent's checkout ended well, in its ending transaction. */
export async function agentCheckoutMade(
  store: SessionStore,
  sessionId: SessionId,
  made: {
    readonly machineId: MachineId
    readonly repoPath: string
    readonly path: string
    readonly branch: string
    readonly commit?: string | undefined
  },
  now: number = Date.now(),
): Promise<void> {
  const row = await store.agentBranches.get(sessionId)
  if (row === undefined) return
  await store.agentBranches.write(
    row,
    {
      machineId: made.machineId,
      repoPath: made.repoPath,
      worktreePath: made.path,
      branch: made.branch,
      baseCommit: row.baseCommit ?? made.commit ?? null,
    },
    now,
  )
}

/** The task's repository on its machine, once a run made its branch there: a worktree that was
 *  freed since does not matter, the branch lands in the repository. */
function homeOf(
  issue: IssueRow | null | undefined,
): { readonly machineId: MachineId; readonly repoPath: string } | undefined {
  if (!issue || issue.deletedAt || !issue.machineId || !issue.branch) return undefined
  if (issue.worktreePendingSince) return undefined
  return { machineId: issue.machineId, repoPath: issue.repoPath }
}

// ---- saving ------------------------------------------------------------------------------------

/**
 * THE AGENT SETTLED: save what its branch has. Nothing for a session without a branch of its own,
 * one whose checkout was never made, and a sandbox that is asleep, going to sleep or gone.
 */
export async function saveAgentBranch(
  store: SessionStore,
  sessionId: SessionId,
  options: { readonly whole?: boolean; readonly now?: number } = {},
): Promise<void> {
  const now = options.now ?? Date.now()
  await store.transact(async () => {
    const row = await store.agentBranches.get(sessionId)
    if (!row?.repoPath || !row.worktreePath) return
    const cloud = await store.cloudMachines.get(row.machineId)
    if (cloud !== undefined && cloud.powerDesired !== 'awake' && !options.whole) return
    if (cloud?.powerDesired === 'deleted') return
    if (row.exportCommand !== null) {
      if (!row.askAgain) await store.agentBranches.write(row, { askAgain: true }, now)
      return
    }
    const ref = `refs/heads/${row.branch}`
    const id = commandId(row, 'export')
    const leansOn = options.whole ? null : row.baseCommit
    try {
      await createMachineCommand(store, {
        id,
        machineId: row.machineId,
        kind: BRANCH_EXPORT_KIND,
        partition: branchPartition(row.machineId, row.repoPath),
        body: {
          // Round 2: what the basis lacks, and with no basis the whole history.
          round: 2,
          repoPath: row.repoPath,
          commit: ref,
          basis: leansOn === null ? [] : [leansOn],
          candidates: [ref],
          agentBranch: {
            sessionId: row.sessionId,
            worktreePath: row.worktreePath,
            ...(row.baseCommit ? { base: row.baseCommit } : {}),
            ...(options.whole
              ? { whole: true as const }
              : row.savedTip
                ? { knownTip: row.savedTip }
                : {}),
          },
        } satisfies BranchExportCommandBody,
        ...(await memberOf(store, row.machineId)),
      })
    } catch (error) {
      if (!(error instanceof MachineCommandRefusedError)) throw error
      await store.agentBranches.write(row, { problem: error.message }, now)
      await scheduleBranchTold(store, row.sessionId)
      return
    }
    await store.agentBranches.write(
      row,
      { asks: row.asks + 1, exportCommand: id, askAgain: false },
      now,
    )
  })
}

/**
 * A session on `machineId` in `cwd` ended or was parked, in the caller's transaction: the agents
 * whose checkout that is have settled for good.
 */
export async function saveBranchesOfGoneSession(
  store: SessionStore,
  session: { readonly machineId: MachineId; readonly cwd: string },
): Promise<void> {
  for (const row of await store.agentBranches.onMachine(session.machineId)) {
    if (row.worktreePath && isMachinePathWithinRoot(row.worktreePath, session.cwd))
      await saveAgentBranch(store, row.sessionId)
  }
}

async function exportEnded(command: MachineCommandView, store: SessionStore): Promise<void> {
  const body = BranchExportCommandBody.safeParse(command.body)
  const facts = body.success ? body.data.agentBranch : undefined
  if (facts === undefined) return
  const now = command.endedAt ?? Date.now()
  let row = await store.agentBranches.get(facts.sessionId as SessionId)
  if (row === undefined || row.exportCommand !== command.id) {
    await deleteCommandFiles(store, [command.id])
    return
  }
  const { askAgain } = row
  const read = BranchExportCommandResult.safeParse(command.result)
  if (command.state === 'succeeded' && read.success) {
    const { tip, empty, commits, uncommitted } = read.data
    const saved =
      !empty &&
      (await holdCommandFile(
        store,
        { commandId: command.id, name: BRANCH_BUNDLE_FILE },
        heldBranchId(row.sessionId),
      ))
    row = await store.agentBranches.write(
      row,
      {
        exportCommand: null,
        askAgain: false,
        problem: null,
        uncommitted: uncommitted ?? null,
        ...(saved
          ? {
              savedTip: tip,
              savedCommits: commits ?? null,
              savedBasis: facts.whole ? null : (facts.base ?? null),
            }
          : {}),
      },
      now,
    )
  } else {
    row = await store.agentBranches.write(
      row,
      {
        exportCommand: null,
        askAgain: false,
        // A sandbox that was deleted, or a cancel, is no news about the work.
        problem: command.state === 'cancelled' ? row.problem : reasonOf(command),
      },
      now,
    )
  }
  await deleteCommandFiles(store, [command.id])
  await bring(store, row, now)
  if (askAgain) await saveAgentBranch(store, row.sessionId, { now })
  await scheduleBranchTold(store, row.sessionId)
}

/** When a repository that was busy is tried again. */
const BRING_AGAIN_MS = 5 * 60_000

// ---- bringing ----------------------------------------------------------------------------------

/** Bring the save into the task's repository, when it has one and does not have the save yet. */
async function bring(store: SessionStore, row: AgentBranchRow, now: number): Promise<void> {
  const { savedTip } = row
  if (savedTip === null) return
  const home = homeOf(await store.issues.getIssueLive(row.issueId))
  if (home === undefined) return
  const here = row.broughtMachineId === home.machineId
  if (here && row.broughtTip === savedTip) return
  if (
    row.machineId === home.machineId &&
    row.repoPath !== null &&
    machinePathsEqual(row.repoPath, home.repoPath)
  ) {
    // The checkout is one of the task's own repository: its branch is there already.
    await store.agentBranches.write(
      row,
      { broughtTip: savedTip, broughtBranch: row.branch, broughtMachineId: home.machineId },
      now,
    )
    return
  }
  let current = row
  if (row.importCommand !== null) {
    const open = await getMachineCommand(store, row.importCommand)
    if (open !== undefined && open.endedAt === null) {
      const body = BranchImportCommandBody.safeParse(open.body)
      const same = body.success && body.data.tip === savedTip && open.machineId === home.machineId
      // One that runs already ends first; its end brings the newer save.
      if (same || open.handedOver) return
      current = await store.agentBranches.write(row, { importCommand: null }, now)
      await cancelMachineCommand(store, open.id)
    }
  }
  const id = commandId(current, 'import')
  try {
    await createMachineCommand(store, {
      id,
      machineId: home.machineId,
      kind: BRANCH_IMPORT_KIND,
      partition: branchPartition(home.machineId, home.repoPath),
      body: {
        repoPath: home.repoPath,
        tip: savedTip,
        agentBranch: { sessionId: row.sessionId },
        ...(row.savedBasis ? { basis: [row.savedBasis] } : {}),
        branch: {
          name: (here ? row.broughtBranch : null) ?? row.branch,
          ...(here && row.broughtTip ? { expected: row.broughtTip } : {}),
        },
      } satisfies BranchImportCommandBody,
      ...(await memberOf(store, home.machineId)),
    })
  } catch (error) {
    if (!(error instanceof MachineCommandRefusedError)) throw error
    await store.agentBranches.write(current, { problem: error.message }, now)
    return
  }
  current = await store.agentBranches.write(
    current,
    { asks: current.asks + 1, importCommand: id },
    now,
  )
  const shared = await shareCommandFile(store, {
    from: { commandId: heldBranchId(row.sessionId), name: BRANCH_BUNDLE_FILE },
    to: { commandId: id, name: BRANCH_BUNDLE_FILE },
  })
  if (shared) return
  await store.agentBranches.write(
    current,
    { importCommand: null, problem: 'its saved commits are gone' },
    now,
  )
  await cancelMachineCommand(store, id)
}

/** The task has a worktree now, or has it on another machine: bring what its agents saved. */
export async function bringAgentBranches(
  store: SessionStore,
  issueId: IssueId | string,
  now: number = Date.now(),
): Promise<void> {
  for (const row of await store.agentBranches.ofIssue(asIssueId(issueId))) {
    await bring(store, row, now)
    await scheduleBranchTold(store, row.sessionId)
  }
}

async function importEnded(command: MachineCommandView, store: SessionStore): Promise<void> {
  const body = BranchImportCommandBody.safeParse(command.body)
  const facts = body.success ? body.data.agentBranch : undefined
  if (!body.success || facts === undefined) return
  const now = command.endedAt ?? Date.now()
  await deleteCommandFiles(store, [command.id])
  let row = await store.agentBranches.get(facts.sessionId as SessionId)
  if (row === undefined || row.importCommand !== command.id) return
  const read = BranchImportCommandResult.safeParse(command.result)
  if (command.state === 'succeeded' && read.success) {
    row = await store.agentBranches.write(
      row,
      {
        importCommand: null,
        problem: null,
        broughtTip: read.data.tip,
        broughtBranch: read.data.branch ?? row.branch,
        broughtMachineId: command.machineId,
      },
      now,
    )
    // A newer save came while this one was on its way.
    await bring(store, row, now)
  } else if (command.reason === 'missing-base' && row.savedBasis !== null) {
    // The task's repository lacks the commit the branch was cut from: send the whole history.
    await store.agentBranches.write(row, { importCommand: null }, now)
    await saveAgentBranch(store, row.sessionId, { whole: true, now })
  } else {
    await store.agentBranches.write(
      row,
      {
        importCommand: null,
        problem: command.state === 'cancelled' ? row.problem : reasonOf(command),
      },
      now,
    )
    if (command.reason === 'repo-busy' || command.reason === 'timed-out')
      await scheduleBranchTold(store, row.sessionId, BRING_AGAIN_MS)
  }
  await scheduleBranchTold(store, facts.sessionId as SessionId)
}

/** Bring one agent's save again, when its last way there failed; the job calls it. */
export async function bringAgain(store: SessionStore, sessionId: SessionId): Promise<void> {
  const row = await store.agentBranches.get(sessionId)
  if (row && row.importCommand === null && row.exportCommand === null)
    await bring(store, row, Date.now())
}

onCommandEnded(BRANCH_EXPORT_KIND, async (command, { store }) => await exportEnded(command, store))
onCommandEnded(BRANCH_IMPORT_KIND, async (command, { store }) => await importEnded(command, store))
