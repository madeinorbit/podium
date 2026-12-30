/**
 * MOVING A SESSION TO ANOTHER MACHINE IS A SAVED RECORD (POD-8072): the row `machine_moves` and
 * five machine commands, each created by the end of the one before it, by code that reads and
 * writes rows only. No server process carries the bytes, holds a timer or waits; a leg's report
 * moves the record in whichever process applied it (the machine process's report, the hand-over's
 * `access-ended` or expiry, the background worker's expiry job, a cancel, a machine's removal).
 *
 * THE LEGS, each id naming one leg on one side (rule 3c); all in the session's partition
 * `session:<session id>` of their machine. On the source the export must run after the session's
 * deliveries already handed over and after its run or park; on the target an abort must queue
 * behind a running import:
 *
 * | id                                   | kind              | machine | startBy | recheck |
 * |--------------------------------------|-------------------|---------|---------|---------|
 * | `effect:eff_clone-handoff_<move id>` | `repo.clone`      | target  | POD-8115's             |
 * | `handoff:<move id>:prepare:<round>`  | `handoff.prepare` | target  | 2 min   | `use`   |
 * | `handoff:<move id>:export:<round>`   | `handoff.export`  | source  | 2 min   | `use`   |
 * | `handoff:<move id>:import`           | `handoff.import`  | target  | 2 min   | `use`   |
 * | `handoff:<move id>:commit-source`    | `handoff.commit`  | source  | none    | none    |
 * | `handoff:<move id>:commit-target`    | `handoff.commit`  | target  | none    | none    |
 * | `handoff:<move id>:abort-source`     | `handoff.abort`   | source  | none    | none    |
 * | `handoff:<move id>:abort-target`     | `handoff.abort`   | target  | none    | none    |
 *
 * The runs the move ends with are ordinary `session.run`s named by their adopted binding's
 * transition (`session-run:<session>:transition:adopt:<move id>:target-launch` and
 * `…:source-rollback-launch`), as every adopted launch is (`runCommandId.forTransition`).
 *
 * WHAT FOLLOWS EACH END is `move-table.ts` ({@link decideEnd}); this file reads the facts the
 * table needs in the ending transaction, writes what it answers, and creates the next legs. A
 * refused next command is an outcome ({@link afterRefused}); `created: false` on a next command is
 * a broken invariant and is written as the move's failure (`leg-exists`).
 *
 * A SESSION IN THE PROJECT FOLDER (POD-9482), as a draft is, has no worktree. The source's daemon
 * says what of the folder is the session's work (`base` of the export's result). Without any, the
 * session goes on in the target's project folder and its task has no worktree there; with work, in
 * a new worktree whose branch the task then has, as a started one. {@link moveNotice} says what
 * stayed behind.
 *
 * EVERY END, in its transaction: `handoff_target_machine_id` is cleared, the package's file rows
 * go (rule 18), the effect record `session.handoff` is settled, and `ensureDeliverCommands` gives
 * the messages typed during the move to the machine that has the session (behind the run).
 *
 * THE PACKAGE, the command file `package` the export writes and the import reads, holds the
 * person's conversation and the worktree's tracked and untracked files. It rests in the server's
 * file storage while the move is open and goes in the transaction that ends it.
 *
 * Every role loads this module (`ledger-composition.ts`): the kinds and their end handlers are
 * defined at module load. Nothing here throws for an expected case (rule 3b).
 */
import { randomUUID } from 'node:crypto'
import { createLogger } from '@podium/logger'
import {
  actorAgent,
  actorDisplayId,
  actorUser,
  asAgentIdentityId,
  DRAFT_ISSUE_TITLE,
  type IssueId,
  isMachinePathWithinRoot,
  type MachineId,
  machinePathBasename,
  machinePathsEqual,
  type SessionId,
  type UserId,
} from '@podium/model'
import type {
  HandoffBindingExportInstruction,
  SessionBindingAdoptLaunchInstruction,
} from '@podium/protocol'
import {
  HandoffFinishCommandBody as FinishBody,
  HANDOFF_PACKAGE_FILE,
  type HandoffBaseExport,
  HandoffExportCommandBody,
  HandoffExportCommandResult,
  HandoffExportFailure,
  type HandoffFinishCommandBody,
  HandoffImportCommandBody,
  HandoffImportCommandResult,
  HandoffPrepareCommandBody,
  HandoffPrepareCommandResult,
  handoffTransitionId,
  MACHINE_COMMAND_FILE_MAX_BYTES,
  type MachineCommandKind,
} from '@podium/protocol/daemon'
import type { WriteScope } from '@podium/sync'
import { slugifyBranch } from '../../../issue-util'
import { asSystemWrite } from '../../../plain-command-scope'
import type { SessionStore } from '../../../store'
import type { MachineMoveRow, MoveChange } from '../../../store/machine-moves'
import type { IssueRow, SessionRow } from '../../../store/types'
import { agentCheckoutMade, bringAgentBranches } from '../../cloud/agent-branches'
import { askSandboxEnd } from '../../cloud/end-refs'
import { machineNameOf } from '../../issues/issue-worktree-end'
import { freeWorktreeIfUnused } from '../../issues/worktree-free-command'
import {
  type CommandEndedContext,
  cancelMachineCommand,
  createMachineCommand,
  defineCommandKind,
  deleteCommandFiles,
  getMachineCommand,
  MachineCommandRefusedError,
  type MachineCommandView,
  onCommandEnded,
  shareCommandFile,
} from '../../machine-commands'
import { memberMayUseMachine } from '../../machine-queries/stored-access'
import type { CloneOutcome } from '../../repos/clone-follow-ups'
import { ensureDeliverCommands } from '../deliver-command'
import { holdRunForLogin } from '../login-start'
import { runCommandId, sessionPartition } from '../run-command'
import { createRunCommand } from '../run-request'
import { orderSessionRemoval } from '../session-remove-command'
import {
  afterRefused,
  afterRunRefused,
  type CreatedLeg,
  decideCancel,
  decideEnd,
  type EndedState,
  type LegEnd,
  type LegToCreate,
  type MoveLeg,
  type MoveTransition,
  sideOfLeg,
} from './move-table'

const log = createLogger('server:session-move')

export const HANDOFF_PREPARE_KIND = 'handoff.prepare' as const satisfies MachineCommandKind
export const HANDOFF_EXPORT_KIND = 'handoff.export' as const satisfies MachineCommandKind
export const HANDOFF_IMPORT_KIND = 'handoff.import' as const satisfies MachineCommandKind
export const HANDOFF_COMMIT_KIND = 'handoff.commit' as const satisfies MachineCommandKind
export const HANDOFF_ABORT_KIND = 'handoff.abort' as const satisfies MachineCommandKind

/** Each leg before the point of no return must reach its machine within two minutes. */
export const MOVE_START_BY_MS = 2 * 60_000

/** The system writer of the session columns, the record and its effect. */
const ORIGIN = 'sessions.lifecycle'

/** A move id: `mov_<uuid>`, also the binding steps' `transferId`. */
export const newMoveId = (): string => `mov_${randomUUID()}`

// ---- ids ---------------------------------------------------------------------------------------

/** The command id of one leg of a move. */
export function moveLegId(moveId: string, leg: LegToCreate): string {
  return leg.leg === 'prepare' || leg.leg === 'export'
    ? `handoff:${moveId}:${leg.leg}:${leg.round}`
    : `handoff:${moveId}:${leg.leg}`
}

/** The move and leg a command id names, or `undefined`. */
export function moveLegOf(
  commandId: string,
): { readonly moveId: string; readonly leg: CreatedLeg; readonly round: 1 | 2 } | undefined {
  const match = /^handoff:(mov_[0-9a-f-]{36}):([a-z-]+)(?::([12]))?$/.exec(commandId)
  if (!match) return undefined
  const leg = match[2] as CreatedLeg
  const rounded = leg === 'prepare' || leg === 'export'
  if (rounded !== (match[3] !== undefined)) return undefined
  if (
    ![
      'prepare',
      'export',
      'import',
      'commit-source',
      'commit-target',
      'abort-source',
      'abort-target',
    ].includes(leg)
  )
    return undefined
  return { moveId: match[1]!, leg, round: match[3] === '2' ? 2 : 1 }
}

/** The legs that can hold the package (rule 18 deletes them all at every END). */
const fileLegs = (moveId: string): string[] => [
  moveLegId(moveId, { leg: 'export', round: 1 }),
  moveLegId(moveId, { leg: 'export', round: 2 }),
  moveLegId(moveId, { leg: 'import' }),
]

const KIND_OF_LEG: Record<CreatedLeg, MachineCommandKind> = {
  prepare: HANDOFF_PREPARE_KIND,
  export: HANDOFF_EXPORT_KIND,
  import: HANDOFF_IMPORT_KIND,
  'commit-source': HANDOFF_COMMIT_KIND,
  'commit-target': HANDOFF_COMMIT_KIND,
  'abort-source': HANDOFF_ABORT_KIND,
  'abort-target': HANDOFF_ABORT_KIND,
}

// ---- what the person reads ---------------------------------------------------------------------

/** The machines' names, for the record's text. */
interface MoveNames {
  readonly source: string
  readonly target: string
}

async function namesOf(store: SessionStore, move: MachineMoveRow): Promise<MoveNames> {
  return {
    source: await machineNameOf(store, move.sourceMachineId),
    target: await machineNameOf(store, move.targetMachineId),
  }
}

/** The step's text on the record. */
export function moveStageText(step: MachineMoveRow['step'], names: MoveNames): string {
  switch (step) {
    case 'cloning':
      return `Cloning onto ${names.target}`
    case 'preparing':
      return `Preparing ${names.target}`
    case 'exporting':
      return `Packing on ${names.source}`
    case 'importing':
      return `Unpacking on ${names.target}`
    case 'committing-source':
      return `Finishing on ${names.source}`
    case 'committing-target':
      return `Finishing on ${names.target}`
    case 'aborting':
      return 'Undoing'
  }
}

/** The sentence a move's end shows, from its named reason. */
export function moveEndSentence(
  move: Pick<MachineMoveRow, 'outcome' | 'reason'>,
  names: MoveNames,
): string {
  const reason = move.reason ?? ''
  if (move.outcome === 'done') return `The session is on ${names.target}.`
  if (move.outcome === 'target-kept') {
    return `The session is on ${names.target}. It did not confirm yet; resume it there.`
  }
  if (move.outcome === 'cancelled') return 'Handoff cancelled.'
  if (move.outcome === 'session-deleted') return 'The session was deleted during the handoff.'
  if (reason === 'no-common-base') {
    return `${names.target} has no commit in common with ${names.source}: the session was not moved.`
  }
  if (reason === 'retirement-unconfirmed') {
    return `${names.source} did not confirm that the session stopped; it was not moved and not restarted.`
  }
  if (reason === 'target-gone') {
    return `${names.target} was removed during the handoff; the session stays on ${names.source}.`
  }
  if (reason === 'source-gone') {
    return `${names.source} is gone; the session could not be restarted there.`
  }
  if (reason.endsWith('-disk-full')) {
    const machine = reason.startsWith('export') ? names.source : names.target
    return `The disk of ${machine} is full, so the session stayed on ${names.source}. Free some space on ${machine}, then move it again.`
  }
  if (reason.endsWith('-missing-repository')) {
    return `The project folder is not on ${names.target} any more, so the session stayed on ${names.source}.`
  }
  if (reason === 'clone-failed') return `The repository could not be cloned onto ${names.target}.`
  if (reason === 'cancelled') return `Handoff cancelled. The session is back on ${names.source}.`
  if (reason.startsWith('source-abort-')) {
    return `Handoff undone, but ${names.source} did not confirm (${reason.slice(13)}); resume the session there.`
  }
  if (reason === 'export-package-too-large') {
    return `The session is too large to move (at most ${MACHINE_COMMAND_FILE_MAX_BYTES / 1024 / 1024} MiB).`
  }
  if (reason === 'export-missing-transcript')
    return `Podium couldn't find the saved conversation on ${names.source}, so the session stayed there.`
  if (reason === 'export-failed')
    return `Podium couldn't pack the conversation and worktree on ${names.source}, so the session stayed there.`
  if (reason === 'import-failed')
    return `Podium couldn't restore the conversation and worktree on ${names.target}, so the session stayed on ${names.source}.`
  if (reason.endsWith('-expired')) {
    const machine = reason.startsWith('export') ? names.source : names.target
    return `${machine} did not connect in time; the session was not moved.`
  }
  if (move.outcome === 'rolled-back') {
    return `The handoff did not finish (${reason}); the session is back on ${names.source}.`
  }
  return `The handoff did not finish (${reason || 'failed'}).`
}

const counted = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`

/** What a person should know of a move from a project folder that ended well (POD-9482). */
export function moveNotice(
  base: HandoffBaseExport,
  made: { readonly branch?: string | undefined; readonly alone: boolean },
  names: MoveNames,
): string | undefined {
  const said: string[] = []
  if (base.work && made.branch)
    said.push(`Its work is on the branch ${made.branch}, in a worktree of its own.`)
  else if (!base.work && base.branch)
    said.push(
      `The project folder on ${names.source} was on the branch ${base.branch}; the one on ${names.target} stays on its own.`,
    )
  if (base.branches.length > 0) said.push(`Also brought: ${base.branches.join(', ')}.`)
  if (base.files > 0) {
    const more = base.files - base.names.length
    const list = `${base.names.join(', ')}${more > 0 ? ` and ${more} more` : ''}`
    said.push(
      `${counted(base.files, 'uncommitted file')} stayed on ${names.source}: ${list}. ${
        made.alone
          ? 'Podium could not read them.'
          : 'Others may use that folder, so only files this agent wrote itself were taken along.'
      }`,
    )
  }
  return said.length > 0 ? said.join(' ') : undefined
}

// ---- reading the facts -------------------------------------------------------------------------

const ENDED: ReadonlySet<string> = new Set([
  'succeeded',
  'failed',
  'skipped',
  'cancelled',
  'expired',
  'unknown',
])

/** The facts {@link decideEnd} reads about one ended leg, read in its ending transaction. */
async function legEndOf(
  store: SessionStore,
  move: MachineMoveRow,
  command: MachineCommandView,
  leg: CreatedLeg,
  round: 1 | 2,
): Promise<LegEnd> {
  const state = (ENDED.has(command.state) ? command.state : 'unknown') as EndedState
  let resultReads = false
  let emptyHave = false
  let accessHeld = false
  let reason = command.reason
  // The daemon's text can include paths, git diagnostics or credentials. Translate
  // known failures to stable reasons before the rollback, never relay arbitrary text.
  if (leg === 'export' && state === 'failed' && reason === 'export-failed') {
    const failure = HandoffExportFailure.safeParse(command.result)
    if (failure.success && /^(Claude|Codex) transcript not found$/.test(failure.data.error ?? ''))
      reason = 'missing-transcript'
  }
  if (state === 'succeeded') {
    switch (leg) {
      case 'prepare': {
        const have = HandoffPrepareCommandResult.safeParse(command.result)
        resultReads = have.success
        emptyHave = have.success && have.data.have.length === 0
        break
      }
      case 'export':
        resultReads =
          HandoffExportCommandResult.safeParse(command.result).success &&
          (await store.machineCommandFiles.get(command.id, HANDOFF_PACKAGE_FILE)) !== undefined
        break
      case 'import':
        resultReads = HandoffImportCommandResult.safeParse(command.result).success
        if (resultReads) {
          accessHeld =
            (await memberMayUseMachine(store, move.accountableMember, move.sourceMachineId)) &&
            (await memberMayUseMachine(store, move.accountableMember, move.targetMachineId))
        }
        break
      default:
        resultReads = true
    }
  }
  return {
    leg,
    round,
    state,
    handedOver: command.handedOver,
    reason,
    resultReads,
    emptyHave,
    accessHeld,
  }
}

/** What the legs' bodies are built from: the session, its issue, its repository. */
interface MoveSubject {
  readonly row: SessionRow
  readonly repoId: string
  readonly branch: string
  readonly candidates: string[]
  readonly fallbackCwd?: string
  /** For a session in the project folder: its work's branch, and whether the folder is its own. */
  readonly base: { readonly branch: string; readonly alone: boolean }
}

/** The candidate refs of the base agreement; the last two fit any name of the default branch. */
export function moveCandidates(branch: string, parentBranch: string | null | undefined): string[] {
  return [
    ...new Set(
      [parentBranch, 'main', 'origin/main', branch, 'HEAD', 'origin/HEAD'].filter(
        (ref): ref is string => Boolean(ref),
      ),
    ),
  ].slice(0, 8)
}

/** The branch a task's work gets when it has none yet, as its start would name it. */
function branchForWork(row: SessionRow, issue: IssueRow | null | undefined): string {
  if (!issue || issue.deletedAt) return `podium/${row.id.replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}`
  return issue.branch ?? slugifyBranch(issue.seq, issue.title === DRAFT_ISSUE_TITLE ? '' : issue.title)
}

/**
 * Whether only this session uses the machine: a sandbox (always one member's) with no other agent.
 * A terminal there is the same person's, so its files are not somebody else's.
 */
async function aloneInSandbox(store: SessionStore, row: SessionRow): Promise<boolean> {
  if ((await store.cloudMachines.get(row.machineId))?.purpose !== 'sandbox') return false
  // Loaded when first needed: that module brings the sandbox jobs along.
  const { useOf } = await import('../../cloud/end')
  const { sessions } = await useOf(store, row.machineId)
  return sessions.every((other) => other.id === row.id || other.agentKind === 'shell')
}

/** The session and the rows around it; `undefined` when the session is gone. */
async function subjectOf(
  store: SessionStore,
  move: MachineMoveRow,
): Promise<MoveSubject | undefined> {
  const row = await store.sessions.getSession(move.sessionId)
  if (!row || row.deletedAt) return undefined
  const issue = row.issueId ? await store.issues.getIssue(row.issueId as IssueId) : undefined
  const repo = (await store.repos.listRepos(move.sourceMachineId)).find((candidate) =>
    machinePathsEqual(candidate.path, move.sourceRepoPath),
  )
  const issueWorktree =
    issue &&
    !issue.deletedAt &&
    issue.machineId === move.sourceMachineId &&
    issue.worktreePath &&
    !machinePathsEqual(issue.worktreePath, move.sourceRepoPath) &&
    isMachinePathWithinRoot(move.sourceRepoPath, issue.worktreePath)
      ? issue.worktreePath
      : undefined
  // An agent with a branch of its own (POD-9345) takes that along, not its task's.
  const own = await store.agentBranches.get(row.id)
  const inFolder = !own && !issueWorktree && machinePathsEqual(row.cwd, move.sourceRepoPath)
  const work = branchForWork(row, issue)
  const branch =
    own?.branch ?? issue?.branch ?? (inFolder ? work : machinePathBasename(row.cwd))
  return {
    row,
    base: { branch: work, alone: await aloneInSandbox(store, row) },
    repoId: repo?.repoId ?? '',
    branch,
    candidates: moveCandidates(branch, issue?.parentBranch),
    ...(own?.worktreePath
      ? { fallbackCwd: own.worktreePath }
      : issueWorktree
        ? { fallbackCwd: issueWorktree }
        : {}),
  }
}

/** The pair a binding records: who asked, for whom. */
function exportIdentityOf(
  move: MachineMoveRow,
): Pick<HandoffBindingExportInstruction, 'exportedBy' | 'owner'> {
  const member = move.accountableMember
  const agent = move.requestedBy.startsWith('session:')
    ? move.requestedBy.slice('session:'.length)
    : undefined
  return {
    exportedBy: {
      actor: agent ? actorAgent(asAgentIdentityId(agent)) : actorUser(member),
      onBehalfOf: member,
    },
    owner: member,
  }
}

/** The adopted binding of one of the move's launches. */
export function moveLaunchBinding(
  move: Pick<MachineMoveRow, 'id' | 'sourceMachineId' | 'targetMachineId'>,
  role: 'source' | 'target',
): SessionBindingAdoptLaunchInstruction {
  return {
    transitionId: handoffTransitionId(
      move.id,
      role,
      role === 'target' ? 'launch' : 'rollback-launch',
    ),
    machineAccess: 'allowed',
    transferId: move.id,
    role,
    fromMachineId: move.sourceMachineId,
    toMachineId: move.targetMachineId,
  }
}

// ---- creating legs -----------------------------------------------------------------------------

/** Why a leg could not be created: the command module's refusal, or a body nothing can build. */
type Created = { readonly id: string } | { readonly refused: string }

/** The body of a leg, from rows and the ended legs before it. `undefined`: it cannot be built. */
async function bodyOf(
  store: SessionStore,
  move: MachineMoveRow,
  leg: LegToCreate,
): Promise<unknown | undefined> {
  const finish = (role: 'source' | 'target'): HandoffFinishCommandBody => ({
    moveId: move.id,
    sessionId: move.sessionId,
    role,
    fromMachineId: move.sourceMachineId,
    toMachineId: move.targetMachineId,
  })
  switch (leg.leg) {
    case 'commit-source':
    case 'abort-source':
      return finish('source')
    case 'commit-target':
    case 'abort-target':
      return finish('target')
    case 'prepare': {
      if (move.targetRepoPath === null) return undefined
      const subject = await subjectOf(store, move)
      if (!subject) return undefined
      if (leg.round === 1) {
        return {
          moveId: move.id,
          round: 1,
          repoPath: move.targetRepoPath,
          candidates: subject.candidates,
        } satisfies HandoffPrepareCommandBody
      }
      const exported = await getMachineCommand(
        store,
        moveLegId(move.id, { leg: 'export', round: 1 }),
      )
      const failure = HandoffExportFailure.safeParse(exported?.result)
      return {
        moveId: move.id,
        round: 2,
        repoPath: move.targetRepoPath,
        ask: failure.success ? (failure.data.tips ?? []) : [],
      } satisfies HandoffPrepareCommandBody
    }
    case 'export': {
      const subject = await subjectOf(store, move)
      const prepared = await getMachineCommand(
        store,
        moveLegId(move.id, { leg: 'prepare', round: leg.round }),
      )
      const have = HandoffPrepareCommandResult.safeParse(prepared?.result)
      const { row } = subject ?? {}
      if (!subject || !row || !have.success || !row.resumeKind || !row.resumeValue) return undefined
      return {
        moveId: move.id,
        round: leg.round,
        sessionId: move.sessionId,
        ...(row.durableLabel ? { durableLabel: row.durableLabel } : {}),
        cwd: row.cwd,
        ...(subject.fallbackCwd ? { fallbackCwd: subject.fallbackCwd } : {}),
        agentKind: row.agentKind,
        resume: { kind: row.resumeKind, value: row.resumeValue },
        branch: subject.branch,
        basis: have.data.have,
        candidates: subject.candidates,
        repoId: subject.repoId,
        ...(row.name || row.title ? { title: (row.name || row.title).slice(0, 1024) } : {}),
        ...(row.issueId ? { issueId: row.issueId } : {}),
        base: subject.base,
        binding: {
          transitionId: handoffTransitionId(move.id, 'source', 'claim'),
          transferId: move.id,
          targetMachineId: move.targetMachineId,
          machineAccess: 'allowed',
          ...exportIdentityOf(move),
          ...(row.delegation ? { delegation: row.delegation } : {}),
          visibility: 'personal',
        },
      } as HandoffExportCommandBody
    }
    case 'import': {
      const exported = await getMachineCommand(
        store,
        moveLegId(move.id, { leg: 'export', round: move.round }),
      )
      const made = HandoffExportCommandResult.safeParse(exported?.result)
      const row = await store.sessions.getSession(move.sessionId)
      if (!made.success || move.targetRepoPath === null || !row || row.deletedAt) return undefined
      const delegation = row.delegation
      return {
        moveId: move.id,
        sessionId: move.sessionId,
        repoPath: move.targetRepoPath,
        worktreeName: made.data.worktreeName,
        // Filled in at the hand-over (the kind's `prepare`), never at creation.
        occupiedWorktreePaths: [],
        binding: {
          transitionId: handoffTransitionId(move.id, 'target', 'claim'),
          machineAccess: 'allowed',
          transfer: {
            ...made.data.binding,
            sessionId: move.sessionId,
            agentKind: row.agentKind,
            fromMachineId: move.sourceMachineId,
            toMachineId: move.targetMachineId,
            transferId: move.id,
            ...(delegation ? { delegation, serverDelegation: delegation } : {}),
          },
        },
      } as HandoffImportCommandBody
    }
  }
}

/** Create one leg; its id, or why it was refused (a broken invariant included). */
async function createLeg(
  store: SessionStore,
  move: MachineMoveRow,
  leg: LegToCreate,
): Promise<Created> {
  const body = await bodyOf(store, move, leg)
  if (body === undefined) return { refused: 'body-unreadable' }
  const side = sideOfLeg(leg.leg)
  const machineId = side === 'source' ? move.sourceMachineId : move.targetMachineId
  const finishing = leg.leg.startsWith('commit') || leg.leg.startsWith('abort')
  try {
    const created = await createMachineCommand(store, {
      id: moveLegId(move.id, leg),
      machineId,
      kind: KIND_OF_LEG[leg.leg],
      partition: sessionPartition(move.sessionId),
      body,
      // The member the move runs for: the claim legs' hand-over checks again that they may use
      // their machine (rule 19). A commit or abort checks nobody's.
      ...(finishing ? {} : { onBehalfOf: move.accountableMember }),
      ...(finishing ? {} : { startBy: Date.now() + MOVE_START_BY_MS }),
    })
    if (!created.created) {
      // One id names one leg of one move (rule 3c): a second creation is a broken invariant.
      log.error('a move leg existed already when its step came', { id: created.command.id })
      return { refused: 'leg-exists' }
    }
    return { id: created.command.id }
  } catch (error) {
    if (error instanceof MachineCommandRefusedError) return { refused: error.refusal }
    throw error
  }
}

// ---- writing -----------------------------------------------------------------------------------

/** One commit of the ledger's system writer, in the ending transaction. */
async function commit(
  ctx: CommandEndedContext,
  write: (scope: WriteScope) => Promise<void>,
): Promise<void> {
  await asSystemWrite(async () => await ctx.ledger.writes.system(ORIGIN).commit({ write }))
}

/** A change of the move the executor adds to what the table answers (paths it read). */
type Extra = Pick<MoveChange, 'targetRepoPath' | 'targetCwd'>

/**
 * APPLY A TRANSITION, in the caller's transaction (the ending one, or a request's): create the
 * legs it asks for (a refusal changes the transition, {@link afterRefused}), carry out what an
 * END does, then write the move with one guarded statement on the step the caller read. The only
 * writer of `step` and `outcome`.
 */
export async function advanceMove(
  ctx: CommandEndedContext,
  scope: WriteScope,
  move: MachineMoveRow,
  transition: MoveTransition,
  extra: Extra = {},
  now: number = Date.now(),
): Promise<MachineMoveRow | undefined> {
  const { store } = ctx
  if (transition.kind === 'late') return undefined
  if (transition.kind === 'record') {
    const change =
      transition.side === 'source'
        ? { sourceAbort: transition.abort }
        : { targetAbort: transition.abort }
    return move.outcome === null
      ? await store.machineMoves.writeOpen(move, change, now)
      : await store.machineMoves.writeEndedAborts(move, change, now)
  }
  const planned: MachineMoveRow = { ...move, ...extra }
  let current: MoveTransition = transition
  const created: string[] = []
  // At most every leg once: each refusal removes the refused leg or ends the move.
  for (let pass = 0; pass < 8; pass++) {
    if (current.kind !== 'step' && current.kind !== 'end') break
    const pending = current.create.find((leg) => !created.includes(moveLegId(move.id, leg)))
    if (!pending) break
    const outcome = await createLeg(store, planned, pending)
    if ('id' in outcome) {
      created.push(outcome.id)
      continue
    }
    log.warn('a move leg was refused', {
      moveId: move.id,
      leg: pending.leg,
      refusal: outcome.refused,
    })
    current = afterRefused(current, pending, planned)
  }
  if (current.kind !== 'step' && current.kind !== 'end') return undefined
  // The legs a later refusal made pointless (an END after a refused leg) are cancelled.
  const kept = new Set(current.create.map((leg) => moveLegId(move.id, leg)))
  for (const id of created) if (!kept.has(id)) await cancelMachineCommand(store, id)

  let final = current
  if (final.kind === 'end') final = await carryOutEnd(ctx, scope, planned, final, now)
  const written = await store.machineMoves.writeOpen(
    move,
    {
      ...extra,
      step: final.kind === 'step' ? final.step : move.step,
      round: final.kind === 'step' ? final.round : move.round,
      outcome: final.kind === 'end' ? final.outcome : null,
      reason: final.reason,
      sourceAbort: final.sourceAbort,
      targetAbort: final.targetAbort,
    },
    now,
  )
  if (!written) {
    // The move moved on in this same transaction: the legs created here serve nothing.
    for (const id of created) await cancelMachineCommand(store, id)
    return undefined
  }
  // The export's package goes on to the import (the same end applied again finds it shared).
  const importId = moveLegId(move.id, { leg: 'import' })
  if (created.includes(importId)) {
    const shared = await shareCommandFile(store, {
      from: {
        commandId: moveLegId(move.id, { leg: 'export', round: move.round }),
        name: HANDOFF_PACKAGE_FILE,
      },
      to: { commandId: importId, name: HANDOFF_PACKAGE_FILE },
    })
    if (!shared) {
      // The export reported a package it did not write whole: the import could read nothing.
      // The record moves first, so the import's own end (cancelled unsent) finds it moved on.
      const next = await advanceMove(
        ctx,
        scope,
        written,
        afterRefused(
          { ...(final as Extract<MoveTransition, { kind: 'step' }>) },
          { leg: 'import' },
          written,
        ),
        {},
        now,
      )
      await cancelMachineCommand(store, importId)
      return next
    }
  }
  await showMove(ctx, scope, written, now)
  return written
}

/**
 * WHAT AN END DOES besides writing the record, in its transaction: the re-home, the target kept,
 * or the rollback run; then every END's part. Answers the END as it finally stands (a refused run
 * or a deleted session changes it).
 */
async function carryOutEnd(
  ctx: CommandEndedContext,
  scope: WriteScope,
  move: MachineMoveRow,
  transition: Extract<MoveTransition, { kind: 'end' }>,
  now: number,
): Promise<Extract<MoveTransition, { kind: 'end' }>> {
  const { store } = ctx
  let final = transition
  const sessionId = move.sessionId
  if (final.after === 'rehome' || final.after === 'keep-target') {
    final = await rehome(ctx, scope, move, final, now)
  } else {
    // Every other END: the session stays where it is; the move's mark goes.
    await store.sessions.updateColumns(
      scope,
      sessionId,
      { handoffTargetMachineId: null },
      { handoffTargetMachineId: move.targetMachineId },
    )
    // A move to Cloud may have made an otherwise empty sandbox.
    await askSandboxEnd(store, move.targetMachineId)
    if (final.after === 'rollback-run') {
      const refusal = await createLaunch(store, scope, move, 'source')
      if (refusal !== undefined) final = afterRunRefused(final, refusal)
    }
  }
  // The package's rows go with every end (rule 18): the last copy is never only here, since the
  // source's commit keeps its conversation and worktree (report.md).
  await deleteCommandFiles(store, fileLegs(move.id))
  // Messages typed during the move go to the machine that has the session, behind its run.
  await ensureDeliverCommands(store, sessionId, { now })
  return final
}

/** Whether the task's home is the machine the session leaves; a draft may name none yet. */
const livesOnSource = (issue: IssueRow, move: MachineMoveRow): boolean =>
  issue.machineId === move.sourceMachineId ||
  (!issue.machineId &&
    !issue.worktreePath &&
    machinePathsEqual(issue.repoPath, move.sourceRepoPath))

/** A launch of the session with the move's adopted binding; the refusal, or `undefined`. */
async function createLaunch(
  store: SessionStore,
  scope: WriteScope,
  move: MachineMoveRow,
  role: 'source' | 'target',
  cwd?: string,
): Promise<string | undefined> {
  const row = await store.sessions.getSession(move.sessionId)
  if (!row || row.deletedAt) return 'session-deleted'
  const binding = moveLaunchBinding(move, role)
  const id = runCommandId.forTransition(move.sessionId, binding.transitionId)
  // In a cloud sandbox the harness must be signed in first (POD-9336): the launch is then created
  // by the end of its login, as every other start's run.
  const hold = await holdRunForLogin(store, scope, row, {
    id,
    wish: { origin: 'request', adoptedBinding: binding },
  })
  if (hold === 'held') return undefined
  if (hold) return hold.refused
  try {
    const run = await createRunCommand(store, {
      id,
      sessionId: move.sessionId,
      machineId: role === 'source' ? move.sourceMachineId : move.targetMachineId,
      cwd: cwd ?? row.cwd,
      wish: { origin: 'request', adoptedBinding: binding },
    })
    if (!run.created && run.command.endedAt !== null) return 'run-exists'
    return undefined
  } catch (error) {
    if (error instanceof MachineCommandRefusedError) return error.refusal
    throw error
  }
}

/**
 * THE RE-HOME, in the END's transaction: the session row moves to the target (one column
 * statement, WHERE it is still on the source), the source worktree's free is asked for while the
 * issue still names it, the issue's home follows, the handoff's history row is written, and the
 * target's launch run is created (`done`); or the row records `adopt_move_id` and no run starts
 * (`target-kept`). A session gone is END `session-deleted`, with its removal on the target.
 */
async function rehome(
  ctx: CommandEndedContext,
  scope: WriteScope,
  move: MachineMoveRow,
  transition: Extract<MoveTransition, { kind: 'end' }>,
  now: number,
): Promise<Extract<MoveTransition, { kind: 'end' }>> {
  const { store } = ctx
  const imported = HandoffImportCommandResult.safeParse(
    (await getMachineCommand(store, moveLegId(move.id, { leg: 'import' })))?.result,
  )
  const before = await store.sessions.getSession(move.sessionId)
  const cwd = move.targetCwd ?? (imported.success ? imported.data.cwd : null)
  const kept = transition.after === 'keep-target'
  const placed =
    cwd === null || !before
      ? ({ kind: 'absent' } as const)
      : await store.sessions.updateColumns(
          scope,
          move.sessionId,
          {
            machineId: move.targetMachineId,
            cwd,
            handoffTargetMachineId: null,
            ...(kept ? { adoptMoveId: move.id } : {}),
          },
          { machineId: move.sourceMachineId },
        )
  if (placed.kind !== 'updated') {
    // The session was deleted (or moved by another hand): the target's claim is removed.
    if (before?.deletedAt) {
      await orderSessionRemoval(store, {
        sessionId: move.sessionId,
        machineId: move.targetMachineId,
        deletedAt: before.deletedAt,
        ...(before.durableLabel ? { durableLabel: before.durableLabel } : {}),
      })
    }
    return { ...transition, outcome: 'session-deleted', reason: 'session-gone', after: 'none' }
  }
  if (before?.resumeKind && before.resumeValue) {
    await store.events.relocateRuntimeCheckpoints([
      {
        sessionId: move.sessionId,
        resume: { kind: before.resumeKind, value: before.resumeValue },
      },
    ])
  }
  const issueId = before?.issueId as IssueId | undefined
  const issue = issueId ? await store.issues.getIssue(issueId) : undefined
  const own = await store.agentBranches.get(move.sessionId)
  if (own !== undefined) {
    // Its task stays where it is (POD-9345).
    if (imported.success && move.targetRepoPath) {
      await agentCheckoutMade(
        store,
        move.sessionId,
        {
          machineId: move.targetMachineId,
          repoPath: move.targetRepoPath,
          path: imported.data.worktreeRoot,
          branch: imported.data.branch ?? own.branch,
        },
        now,
      )
    }
  } else if (issueId && issue && !issue.deletedAt && livesOnSource(issue, move)) {
    if (!kept) {
      // Asked while the issue still names the source worktree: no session is left in it there.
      await freeWorktreeIfUnused(store, issueId, {
        machineId: move.sourceMachineId,
        job: 'handoff',
      })
    }
    if (imported.success && move.targetRepoPath) {
      await store.issues.applyWorktreeEnd(
        issueId,
        {
          machineId: { wrote: issue.machineId ?? null, to: move.targetMachineId },
          repoPath: { wrote: issue.repoPath, to: move.targetRepoPath },
          // The project folder is no task's worktree.
          worktreePath: {
            wrote: issue.worktreePath ?? null,
            to: machinePathsEqual(imported.data.worktreeRoot, move.targetRepoPath)
              ? null
              : imported.data.worktreeRoot,
          },
          ...(imported.data.branch
            ? { branch: { wrote: issue.branch ?? null, to: imported.data.branch } }
            : {}),
        },
        new Date(now).toISOString(),
      )
      // The branches of the task's own agents follow it there (POD-9345).
      await bringAgentBranches(store, issueId, now)
    }
  }
  const identity = exportIdentityOf(move).exportedBy
  await store.events.appendEvent({
    ts: new Date(now).toISOString(),
    kind: 'session.handoff',
    subject: move.sessionId,
    payload: {
      sessionId: move.sessionId,
      fromMachineId: move.sourceMachineId,
      toMachineId: move.targetMachineId,
      actor: actorDisplayId(identity.actor),
      actorKind: identity.actor.kind,
      onBehalfOf: identity.onBehalfOf,
      moveId: move.id,
      ...(issueId ? { issueId } : {}),
    },
  })
  // The last agent that leaves a sandbox takes it along (POD-9333).
  await askSandboxEnd(store, move.sourceMachineId)
  if (kept) return transition
  const refusal = await createLaunch(store, scope, move, 'target', cwd ?? undefined)
  if (refusal === undefined) return transition
  // The session stays on the target, kept for a resume there with the move's binding.
  await store.sessions.updateColumns(
    scope,
    move.sessionId,
    { adoptMoveId: move.id },
    { machineId: move.targetMachineId },
  )
  return afterRunRefused(transition, refusal)
}

/** What the ended move tells beside its place, read from its export and import. */
async function noticeOf(
  store: SessionStore,
  move: MachineMoveRow,
  names: MoveNames,
): Promise<string | undefined> {
  const ended = async (leg: LegToCreate) => await getMachineCommand(store, moveLegId(move.id, leg))
  const exported = await ended({ leg: 'export', round: move.round })
  const made = HandoffExportCommandResult.safeParse(exported?.result)
  if (!made.success || !made.data.base) return undefined
  const landed = HandoffImportCommandResult.safeParse((await ended({ leg: 'import' }))?.result)
  const asked = HandoffExportCommandBody.safeParse(exported?.body)
  return moveNotice(
    made.data.base,
    {
      branch: landed.success ? landed.data.branch : undefined,
      alone: asked.success && asked.data.base?.alone === true,
    },
    names,
  )
}

/** The record the person sees: the step's text, or how the move ended. */
export async function showMove(
  ctx: CommandEndedContext,
  scope: WriteScope,
  move: MachineMoveRow,
  now: number,
): Promise<void> {
  const { store } = ctx
  const record = await store.effects.get(move.effectId)
  if (!record || record.deletedAt !== undefined) return
  const names = await namesOf(store, move)
  if (move.outcome === null) {
    // The result names the move: the runner leaves the record to the move's legs.
    await store.effects.setStage(scope, move.effectId, moveStageText(move.step, names), now, {
      moveId: move.id,
    })
    return
  }
  const sentence = moveEndSentence(move, names)
  const succeeded = move.outcome === 'done' || move.outcome === 'target-kept'
  const notice = [
    ...(move.outcome === 'target-kept' ? [sentence] : []),
    ...(succeeded ? [await noticeOf(store, move, names)] : []),
  ]
    .filter(Boolean)
    .join(' ')
  await store.effects.settle(
    scope,
    move.effectId,
    succeeded ? 'succeeded' : 'failed',
    succeeded
      ? {
          result: {
            ok: true,
            moveId: move.id,
            outcome: move.outcome,
            ...(move.targetCwd ? { newCwd: move.targetCwd } : {}),
            ...(notice ? { notice } : {}),
          },
        }
      : { error: { code: move.reason ?? move.outcome, message: sentence } },
    now,
  )
}

// ---- the end handlers --------------------------------------------------------------------------

/** One leg of a move ended: the move goes on as the table says. */
export async function moveLegEnded(
  command: MachineCommandView,
  ctx: CommandEndedContext,
): Promise<void> {
  const named = moveLegOf(command.id)
  if (!named) return
  const move = await ctx.store.machineMoves.get(named.moveId)
  if (!move) {
    // A move purged or never saved: its files go all the same.
    await deleteCommandFiles(ctx.store, [command.id])
    return
  }
  const ended = await legEndOf(ctx.store, move, command, named.leg, named.round)
  const transition = decideEnd(move, ended)
  if (transition.kind === 'late') {
    // A late end: its own files go (a late export's package included); nothing else changes.
    await deleteCommandFiles(ctx.store, [command.id])
    return
  }
  const imported =
    named.leg === 'import' && ended.resultReads
      ? HandoffImportCommandResult.safeParse(command.result)
      : undefined
  await commit(ctx, async (scope) => {
    await advanceMove(
      ctx,
      scope,
      move,
      transition,
      imported?.success ? { targetCwd: imported.data.cwd } : {},
    )
  })
}

/**
 * THE CLONE OF A MOVE'S TARGET ENDED (POD-8115's switch, `clone-follow-ups.ts`): the first
 * prepare follows at the cloned path, or the move ends `failed`.
 */
export async function continueMoveAfterClone(
  command: MachineCommandView,
  ctx: CommandEndedContext,
  moveId: string,
  outcome: CloneOutcome,
): Promise<void> {
  const move = await ctx.store.machineMoves.get(moveId)
  if (!move) return
  const ok = 'repoPath' in outcome
  const ended: LegEnd = {
    leg: 'clone' satisfies MoveLeg,
    round: 1,
    state: ok
      ? 'succeeded'
      : command.state === 'succeeded'
        ? 'failed'
        : (command.state as EndedState),
    handedOver: command.handedOver,
    reason: ok ? null : command.reason,
    resultReads: ok,
    emptyHave: false,
    accessHeld: false,
  }
  const transition = decideEnd(move, ended)
  if (transition.kind === 'late') return
  await commit(ctx, async (scope) => {
    await advanceMove(ctx, scope, move, transition, ok ? { targetRepoPath: outcome.repoPath } : {})
  })
}

// ---- a person's cancel -------------------------------------------------------------------------

/** What a cancel answered. */
export type MoveCancel =
  | { readonly ok: true; readonly move: MachineMoveRow }
  | { readonly ok: false; readonly refusal: 'nothing-to-cancel' | 'no-move' }

/**
 * A PERSON'S CANCEL, in the caller's transaction: the record is written FIRST, then the open leg
 * is cancelled, so its end handler (which runs inside this transaction for a waiting command)
 * finds the move moved on and changes nothing.
 */
export async function cancelMove(
  ctx: CommandEndedContext,
  scope: WriteScope,
  move: MachineMoveRow,
): Promise<MoveCancel> {
  const { store } = ctx
  const openId =
    move.step === 'cloning'
      ? `effect:eff_clone-handoff_${move.id}`
      : move.step === 'preparing' || move.step === 'exporting'
        ? moveLegId(move.id, {
            leg: move.step === 'preparing' ? 'prepare' : 'export',
            round: move.round,
          })
        : move.step === 'importing'
          ? moveLegId(move.id, { leg: 'import' })
          : undefined
  const open = openId ? await getMachineCommand(store, openId) : undefined
  const decision = decideCancel(move, open?.handedOver ?? false)
  if (decision.kind === 'refused') return { ok: false, refusal: decision.refusal }
  const written = await advanceMove(ctx, scope, move, decision.transition)
  if (!written) return { ok: false, refusal: 'nothing-to-cancel' }
  if (decision.kind === 'end-then-cancel' && open && open.endedAt === null) {
    await cancelMachineCommand(store, open.id)
  }
  return { ok: true, move: written }
}

// ---- the session's delete ----------------------------------------------------------------------

/**
 * THE SESSION IS BEING DELETED, in the delete's transaction (POD-8066 calls it): its open move
 * ends `session-deleted`. Each side's claim leg is read: one still waiting is cancelled (no
 * claim); for a side whose claim leg reached its machine an abort is created (a refusal is noted
 * in `reason`). From `committing-source` on, the session is removed from BOTH machines. The
 * package's rows go; an export that ends later deletes its own (the late-end rule).
 */
export async function onSessionDeleting(
  ctx: CommandEndedContext,
  scope: WriteScope,
  sessionId: SessionId,
  deletedAt: string,
  now: number = Date.now(),
): Promise<void> {
  const { store } = ctx
  const move = await store.machineMoves.openOf(sessionId)
  if (!move) return
  const claims: Array<{ leg: LegToCreate; abort: LegToCreate }> = [
    {
      leg: { leg: 'export', round: move.round },
      abort: { leg: 'abort-source' },
    },
    { leg: { leg: 'import' }, abort: { leg: 'abort-target' } },
  ]
  let reason: string | null = 'session-deleted'
  let sourceAbort = move.sourceAbort
  let targetAbort = move.targetAbort
  const toCancel: string[] = []
  for (const claim of claims) {
    const command = await getMachineCommand(store, moveLegId(move.id, claim.leg))
    if (!command) continue
    if (!command.handedOver) {
      if (command.endedAt === null) toCancel.push(command.id)
      continue
    }
    const side = claim.abort.leg === 'abort-source' ? 'source' : 'target'
    if ((side === 'source' ? sourceAbort : targetAbort) !== null) continue
    const created = await createLeg(store, move, claim.abort)
    const state = 'id' in created ? 'open' : 'failed'
    if (!('id' in created)) reason = `session-deleted:abort-${side}-${created.refused}`
    if (side === 'source') sourceAbort = state
    else targetAbort = state
  }
  const pastClaim = move.step === 'committing-source' || move.step === 'committing-target'
  const ended = await store.machineMoves.writeOpen(
    move,
    { outcome: 'session-deleted', reason, sourceAbort, targetAbort },
    now,
  )
  if (!ended) return
  for (const id of toCancel) await cancelMachineCommand(store, id)
  // A clone or a prepare still open serves nothing now.
  for (const id of [
    `effect:eff_clone-handoff_${move.id}`,
    moveLegId(move.id, { leg: 'prepare', round: move.round }),
  ]) {
    const open = await getMachineCommand(store, id)
    if (open && open.endedAt === null) await cancelMachineCommand(store, id)
  }
  if (pastClaim) {
    const row = await store.sessions.getSession(sessionId)
    for (const machineId of [move.sourceMachineId, move.targetMachineId]) {
      await orderSessionRemoval(store, {
        sessionId,
        machineId,
        deletedAt,
        ...(row?.durableLabel ? { durableLabel: row.durableLabel } : {}),
      })
    }
  }
  await deleteCommandFiles(store, fileLegs(move.id))
  await showMove(ctx, scope, ended, now)
}

// ---- the kinds ---------------------------------------------------------------------------------

// The claim legs work for the member the move runs for: the hand-over checks again that they may
// use the leg's machine (rule 19). A commit or an abort only finishes or undoes, and is never
// refused for a full backlog: at most one of each per side and move.
defineCommandKind<HandoffPrepareCommandBody>({
  kind: HANDOFF_PREPARE_KIND,
  schema: HandoffPrepareCommandBody,
  recheck: 'use',
})
onCommandEnded(HANDOFF_PREPARE_KIND, moveLegEnded)

defineCommandKind<HandoffExportCommandBody>({
  kind: HANDOFF_EXPORT_KIND,
  schema: HandoffExportCommandBody,
  recheck: 'use',
  // The package's rows stay until the move ends, which deletes them in its transaction (rule 18).
  files: {
    out: {
      [HANDOFF_PACKAGE_FILE]: { maxBytes: MACHINE_COMMAND_FILE_MAX_BYTES, removeAt: 'flow-end' },
    },
  },
})
onCommandEnded(HANDOFF_EXPORT_KIND, moveLegEnded)

defineCommandKind<HandoffImportCommandBody>({
  kind: HANDOFF_IMPORT_KIND,
  schema: HandoffImportCommandBody,
  recheck: 'use',
  files: {
    in: {
      [HANDOFF_PACKAGE_FILE]: { maxBytes: MACHINE_COMMAND_FILE_MAX_BYTES, removeAt: 'flow-end' },
    },
  },
  // At the hand-over, from rows: the folders of the target's other sessions, which the import must
  // not reset (a retained checkout may still belong to another resumable session).
  prepare: async (command, store) => {
    const body = HandoffImportCommandBody.parse(command.body)
    return {
      ...body,
      occupiedWorktreePaths: await occupiedWorktreePaths(store, command.machineId, body),
    } satisfies HandoffImportCommandBody
  },
})
onCommandEnded(HANDOFF_IMPORT_KIND, moveLegEnded)

defineCommandKind<HandoffFinishCommandBody>({
  kind: HANDOFF_COMMIT_KIND,
  schema: FinishBody,
  neverRefusedForBacklog: true,
})
onCommandEnded(HANDOFF_COMMIT_KIND, moveLegEnded)

defineCommandKind<HandoffFinishCommandBody>({
  kind: HANDOFF_ABORT_KIND,
  schema: FinishBody,
  neverRefusedForBacklog: true,
})
onCommandEnded(HANDOFF_ABORT_KIND, moveLegEnded)

/**
 * The folders of the other sessions on `machineId` that have not exited and may lie in the
 * worktree the import wants. By its name alone: the machine compares the whole path, and only it
 * can follow a link. A busy machine has thousands of others, too many for a command's body.
 */
export async function occupiedWorktreePaths(
  store: SessionStore,
  machineId: MachineId,
  target: Pick<HandoffImportCommandBody, 'sessionId' | 'worktreeName'>,
): Promise<string[]> {
  const parts = (path: string) => path.split(/[\\/]/)
  const name = parts(target.worktreeName).at(-1) ?? target.worktreeName
  const folders = (await store.sessions.sessionsOnMachine(machineId))
    .filter(
      (other) =>
        other.id !== target.sessionId &&
        !other.deletedAt &&
        other.machineId === machineId &&
        other.status !== 'exited' &&
        parts(other.cwd).includes(name),
    )
    .map((other) => other.cwd)
  return [...new Set(folders)].slice(0, 2000)
}
