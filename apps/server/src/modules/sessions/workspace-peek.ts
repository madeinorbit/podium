/**
 * A LOOK AT ANOTHER SESSION'S WORK FOLDER FROM ANOTHER MACHINE IS MACHINE COMMANDS (POD-8073).
 *
 * An agent runs `podium workspace fetch <session>`. The relay's dispatch checks the private
 * session and the target's issue as before; then {@link requestWorkspacePeek} reads ROWS only:
 *
 * - SAME MACHINE: the source's folder is readable as it is; its `cwd` from the row is the answer,
 *   and no command is created (today's shortcut).
 * - TWO MACHINES: the caller's accountable member must use both machines (none: refused
 *   `no-accountable-member`); neither session may be moving (`handoff-open`); the source's
 *   repository must be registered, and the caller's machine must have a repository with the
 *   same repo id (it is never cloned for a peek). Then, in one transaction, the RECORD
 *   (`workspace.peek`, about the caller's session) and the first command are stored. An offline
 *   source is not refused: its command waits until its latest start.
 *
 * THE RECORD. One effect record per fetch, `peek:<caller>:<source>:<n>`, written by this flow
 * (POD-8015's command status ties one record to one command; a fetch has three). It has the
 * caller's machine (`machine_id`), so the effect runner never claims it, and it is read by who
 * may see the caller's session. `n` is 1 + the newest run among the live records of this pair,
 * raised past any command of that run still kept: an id names one run. A second ask while a
 * record is open waits on that record; two asks at once compute one id, and the second one's
 * insert fails on the first one's row, then it reads and waits on it.
 *
 * THE LEGS, each named `<record>:<leg>` (rule 3c), each `recheck: 'use'` for the member:
 * 1. `peek.bases` on the caller's machine, partition `peek:<caller machine>:<repo path>`: the
 *    commits the caller has for the candidate refs. Its end creates (2) with them as `basis`.
 * 2. `peek.export` on the source, partition `peek:<source machine>:<cwd>` (one work folder is
 *    snapshotted by one export at a time; rule 17): the snapshot, written as the command file
 *    `snapshot` (`removeAt: 'flow-end'`). Its end creates (3) and shares the file with it.
 * 3. `peek.import` on the caller's machine, the partition of (1) and of `peek.clean`, so an import
 *    and a clean of one repository never overlap: the peek worktree. Its end ends the record
 *    with today's whole answer: `{ path, sameMachine: false, sourceMachine, branch, headSha,
 *    dirty }`.
 * Each leg must be handed over within {@link PEEK_START_BY_MS} (`startBy`; the expiry ends it
 * "Too late: <machine> is not connected"), and after the hand-over the daemon ends it at its own
 * limit (`timed-out`). A machine lost after the hand-over leaves the record open; the request's
 * wait answers "not ready", and a later ask waits on it again. No server timer exists.
 *
 * EVERY END OF THE RECORD (a leg's failure, a refused next command, the last leg's end) deletes
 * the flow's command files in its transaction (rule 18: the snapshot holds the person's untracked
 * files); an end that finds the record already ended deletes them too. The end handlers read and
 * write rows only, in whichever process ended the command (the machine process's report, a
 * machine's removal, the background worker's expiry), and answer every case they can expect as a
 * value: a missing record, an end applied twice, a refused next command.
 *
 * `podium workspace clean` creates one `peek.clean` per repository the caller has peeks in (its
 * folder's repository, and those its records name), each with its own record (command status),
 * and waits on them.
 *
 * Every role loads this module (`ledger-composition.ts`): kinds and end handlers are defined at
 * module load wherever a command of theirs can be created or ended.
 */
import { createLogger } from '@podium/logger'
import {
  type EffectTarget,
  isMachinePathWithinRoot,
  type MachineId,
  machinePathBasename,
  type SessionId,
  type UserId,
} from '@podium/model'
import {
  commandReasonText,
  peekCleanStatus,
  WORKSPACE_PEEK_RECORD_KIND,
  type WorkspacePeekResult,
  withMachine,
  workspacePeekStatus,
} from '@podium/protocol/command-status'
import {
  type MachineCommandKind,
  PEEK_SNAPSHOT_MAX_BYTES,
  PeekBasesCommandBody,
  PeekBasesCommandResult,
  PeekCleanCommandBody,
  PeekExportCommandBody,
  PeekExportCommandResult,
  PeekImportCommandBody,
  PeekImportCommandResult,
} from '@podium/protocol/daemon'
import type { WriteScope } from '@podium/sync'
import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import { type CommandPrincipal, onBehalfOfUser } from '../../command-principal'
import { composedLedgerOf } from '../../composed-ledger'
import { checkMachineUse, ownershipSnapshotFromMachines } from '../../machine-access'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionRow, SessionStore } from '../../store'
import type { EffectRow, EffectSettlement } from '../../store/effects'
import { withWriteProvenance } from '../../write-provenance'
import { awaitEffectSettled } from '../effects/await'
import { DurableIssueAccessIndex } from '../issues/access-index'
import { localRefreshOf } from '../local-refresh'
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
} from '../machine-commands'

const log = createLogger('server:workspace-peek')

export const PEEK_BASES_KIND = 'peek.bases' as const satisfies MachineCommandKind
export const PEEK_EXPORT_KIND = 'peek.export' as const satisfies MachineCommandKind
export const PEEK_IMPORT_KIND = 'peek.import' as const satisfies MachineCommandKind
export const PEEK_CLEAN_KIND = 'peek.clean' as const satisfies MachineCommandKind

/** Each leg must reach its machine within a minute, or it ends "Too late". */
export const PEEK_START_BY_MS = 60_000

/**
 * How long the request waits on its record. The daemon's relay hub holds the agent's call for
 * 120 s (`AGENT_RELAY_BLOCKING_TIMEOUT_MS`); the answer must reach it before that.
 */
export const PEEK_WAIT_MS = 110_000

/** The system writer of the fetch record (`write-contexts.ts`). */
const RECORD_ORIGIN = 'sessions.workspace-peek'

const HANDOFF_OPEN = 'The session is moving to another machine; try again when it is there'

const LEGS = ['bases', 'export', 'import'] as const
type Leg = (typeof LEGS)[number]

/** The record of run `n` of `caller` looking at `source`. */
export const peekRecordId = (caller: string, source: string, n: number): string =>
  `peek:${caller}:${source}:${n}`

/** The command of one leg of a record. */
export const peekLegId = (recordId: string, leg: Leg): string => `${recordId}:${leg}`

/** The record a leg serves, or `undefined` for another command. */
export function peekRecordOfLeg(commandId: string): string | undefined {
  if (!commandId.startsWith('peek:')) return undefined
  const at = commandId.lastIndexOf(':')
  const leg = commandId.slice(at + 1)
  return (LEGS as readonly string[]).includes(leg) ? commandId.slice(0, at) : undefined
}

/** Imports, bases and cleans of one repository on the caller's machine run one at a time. */
export const peekRepoPartition = (machineId: MachineId, repoPath: string): string =>
  `peek:${machineId}:${repoPath}`

/** One export of one work folder at a time. */
export const peekExportPartition = (machineId: MachineId, cwd: string): string =>
  `peek:${machineId}:${cwd}`

/** What a fetch record stores: everything its legs are built from, nothing secret. */
export const WorkspacePeekInput = z.object({
  callerSessionId: z.string().min(1),
  sourceSessionId: z.string().min(1),
  n: z.number().int().positive(),
  callerMachineId: z.string().min(1),
  sourceMachineId: z.string().min(1),
  /** The repository on the caller's machine. */
  repoPath: z.string().min(1),
  repoId: z.string().min(1),
  sourceCwd: z.string().min(1),
  sourceRepoPath: z.string().min(1),
  candidates: z.array(z.string().min(1)).min(1).max(8),
})
export type WorkspacePeekInput = z.infer<typeof WorkspacePeekInput>

// ---- reading -----------------------------------------------------------------------------------

async function liveRow(store: SessionStore, id: string): Promise<SessionRow | undefined> {
  const row = await store.sessions.getSession(id as SessionId)
  return row === undefined || row.deletedAt ? undefined : row
}

async function mayUseMachine(
  store: SessionStore,
  principal: CommandPrincipal,
  machineId: MachineId,
): Promise<boolean> {
  const ownership = await ownershipSnapshotFromMachines({
    ownershipRows: async () => await store.machines.listMachines(),
    grantsForMachines: async (ids) => await store.grants.listForResources('machine', ids),
  })
  return checkMachineUse(principal, machineId, ownership) === undefined
}

async function machineName(store: SessionStore, machineId: MachineId | string): Promise<string> {
  return (await store.machines.getMachine(machineId as MachineId))?.name ?? machineId
}

/** The registered repository of `machineId` that holds `cwd` (the deepest one). */
async function repoHolding(store: SessionStore, machineId: MachineId, cwd: string) {
  return (await store.repos.listRepos(machineId))
    .filter((repo) => isMachinePathWithinRoot(repo.path, cwd))
    .sort((a, b) => b.path.length - a.path.length)[0]
}

const inputOf = (row: EffectRow | undefined): WorkspacePeekInput | undefined => {
  if (row === undefined || row.kind !== WORKSPACE_PEEK_RECORD_KIND) return undefined
  const parsed = WorkspacePeekInput.safeParse(row.input)
  return parsed.success ? parsed.data : undefined
}

const isEnded = (row: EffectRow): boolean => row.status !== 'pending' && row.status !== 'running'

/** The live fetch records of `caller` about `source`, newest first. */
async function recordsOf(
  store: SessionStore,
  caller: string,
  source?: string,
): Promise<{ row: EffectRow; input: WorkspacePeekInput }[]> {
  const rows = await store.effects.listCommandRecords(
    { target: { kind: 'session', id: caller } },
    50,
  )
  return rows.flatMap((row) => {
    const input = inputOf(row)
    if (input === undefined || input.callerSessionId !== caller) return []
    if (source !== undefined && input.sourceSessionId !== source) return []
    return [{ row, input }]
  })
}

/** The next run of `caller` looking at `source`: past every live record and every kept command. */
async function nextRun(store: SessionStore, caller: string, source: string): Promise<number> {
  let n = 1 + Math.max(0, ...(await recordsOf(store, caller, source)).map((r) => r.input.n))
  while (await store.machineCommands.get(peekLegId(peekRecordId(caller, source, n), 'bases'))) {
    n += 1
  }
  return n
}

// ---- the record --------------------------------------------------------------------------------

/** How a fetch record ends. */
interface PeekEnd {
  readonly status: 'succeeded' | 'failed' | 'cancelled' | 'unknown'
  readonly settlement: EffectSettlement
}

const failedEnd = (code: string, machine: string, detail?: unknown): PeekEnd => ({
  status: 'failed',
  settlement: {
    error: {
      code,
      message: commandReasonText(workspacePeekStatus, code, machine) ?? withMachine(code, machine),
    },
    ...(detail === undefined ? {} : { result: detail }),
  },
})

/** A leg's own end, other than the one the next step follows, as the record's end. */
export function legEnd(
  command: Pick<MachineCommandView, 'state' | 'reason' | 'result'>,
  machine: string,
): PeekEnd {
  switch (command.state) {
    case 'expired':
      return failedEnd('start-by-passed', machine)
    case 'cancelled':
      return { status: 'cancelled', settlement: {} }
    case 'unknown': {
      const code = command.reason ?? 'unknown'
      return {
        status: 'unknown',
        settlement: {
          error: {
            code,
            message: commandReasonText(workspacePeekStatus, code, machine) ?? code,
          },
        },
      }
    }
    case 'skipped':
      return failedEnd('skipped', machine)
    default:
      return failedEnd(command.reason ?? 'failed', machine, command.result ?? undefined)
  }
}

/**
 * END THE RECORD, in the current transaction, and delete the flow's command files (rule 18). An
 * already ended or missing record is left as it is; its files are deleted all the same.
 */
async function endRecord(ctx: CommandEndedContext, recordId: string, end: PeekEnd): Promise<void> {
  const { store } = ctx
  await deleteCommandFiles(
    store,
    LEGS.map((leg) => peekLegId(recordId, leg)),
  )
  const record = await store.effects.get(recordId)
  if (record === undefined || record.deletedAt !== undefined || isEnded(record)) return
  await asSystemWrite(
    async () =>
      await withWriteProvenance({ causationId: recordId }, async () => {
        await ctx.ledger.writes.system(RECORD_ORIGIN).commit({
          write: async (scope: WriteScope) =>
            await store.effects.settle(scope, recordId, end.status, end.settlement, Date.now()),
        })
      }),
  )
}

const refusedEnd = (error: MachineCommandRefusedError, machine: string): PeekEnd =>
  failedEnd(error.refusal, machine, { error: error.message })

/**
 * CREATE THE NEXT LEG in the ending transaction. A refusal ends the record with its name; an
 * ENDED command under the leg's id is a broken invariant (rule 3c), written as the flow's
 * failure. `true` when the leg waits (created now, or already asked).
 */
async function nextLeg(
  ctx: CommandEndedContext,
  recordId: string,
  leg: Leg,
  input: {
    readonly machineId: MachineId
    readonly kind: MachineCommandKind
    readonly partition: string
    readonly body: unknown
    readonly onBehalfOf: UserId | null
  },
): Promise<boolean> {
  const { store } = ctx
  const name = await machineName(store, input.machineId)
  try {
    const created = await createMachineCommand(store, {
      id: peekLegId(recordId, leg),
      machineId: input.machineId,
      kind: input.kind,
      partition: input.partition,
      body: input.body,
      ...(input.onBehalfOf === null ? {} : { onBehalfOf: input.onBehalfOf }),
      startBy: Date.now() + PEEK_START_BY_MS,
    })
    if (!created.created && created.command.endedAt !== null) {
      log.error('a peek leg was already ended when its step came', { id: created.command.id })
      await endRecord(ctx, recordId, failedEnd('command-reused', name))
      return false
    }
    return true
  } catch (error) {
    if (!(error instanceof MachineCommandRefusedError)) throw error
    await endRecord(ctx, recordId, refusedEnd(error, name))
    return false
  }
}

/** The record a leg serves, open, with its input; else the flow's files go and `undefined`. */
async function openRecordOf(
  command: MachineCommandView,
  ctx: CommandEndedContext,
): Promise<{ id: string; input: WorkspacePeekInput } | undefined> {
  const id = peekRecordOfLeg(command.id)
  if (id === undefined) return undefined
  const record = await ctx.store.effects.get(id)
  const input = inputOf(record)
  if (
    record === undefined ||
    input === undefined ||
    record.deletedAt !== undefined ||
    isEnded(record)
  ) {
    // The record ended before this leg did (or is gone): nothing follows, and the flow's files
    // go, this leg's late output included.
    await deleteCommandFiles(
      ctx.store,
      LEGS.map((leg) => peekLegId(id, leg)),
    )
    return undefined
  }
  return { id, input }
}

/** `peek.bases` ended: the export follows with what the caller has, or the record ends. */
export async function peekBasesEnded(
  command: MachineCommandView,
  ctx: CommandEndedContext,
): Promise<void> {
  const open = await openRecordOf(command, ctx)
  if (open === undefined) return
  const { id, input } = open
  const callerName = await machineName(ctx.store, input.callerMachineId)
  if (command.state !== 'succeeded') {
    await endRecord(ctx, id, legEnd(command, callerName))
    return
  }
  const result = PeekBasesCommandResult.safeParse(command.result)
  if (!result.success) {
    await endRecord(ctx, id, failedEnd('export-failed', callerName, { error: 'bad bases result' }))
    return
  }
  if (result.data.have.length === 0) {
    await endRecord(ctx, id, failedEnd('no-common-base', callerName))
    return
  }
  const sourceMachine = input.sourceMachineId as MachineId
  await nextLeg(ctx, id, 'export', {
    machineId: sourceMachine,
    kind: PEEK_EXPORT_KIND,
    partition: peekExportPartition(sourceMachine, input.sourceCwd),
    body: {
      cwd: input.sourceCwd,
      repoPath: input.sourceRepoPath,
      repoId: input.repoId,
      candidates: input.candidates,
      basis: result.data.have,
    } satisfies PeekExportCommandBody,
    onBehalfOf: command.onBehalfOf,
  })
}

/** `peek.export` ended: the import follows with the snapshot, or the record ends. */
export async function peekExportEnded(
  command: MachineCommandView,
  ctx: CommandEndedContext,
): Promise<void> {
  const open = await openRecordOf(command, ctx)
  if (open === undefined) return
  const { id, input } = open
  const sourceName = await machineName(ctx.store, input.sourceMachineId)
  if (command.state !== 'succeeded') {
    await endRecord(ctx, id, legEnd(command, sourceName))
    return
  }
  const made = PeekExportCommandResult.safeParse(command.result)
  if (!made.success) {
    await endRecord(ctx, id, failedEnd('export-failed', sourceName, { error: 'bad export result' }))
    return
  }
  const callerMachine = input.callerMachineId as MachineId
  const waits = await nextLeg(ctx, id, 'import', {
    machineId: callerMachine,
    kind: PEEK_IMPORT_KIND,
    partition: peekRepoPartition(callerMachine, input.repoPath),
    body: {
      repoPath: input.repoPath,
      bases: made.data.bases,
      snapshot: made.data.snapshot,
      worktreeName: made.data.worktreeName,
      callerSessionId: input.callerSessionId,
    } satisfies PeekImportCommandBody,
    onBehalfOf: command.onBehalfOf,
  })
  if (!waits) return
  const importId = peekLegId(id, 'import')
  // The same end applied again finds the file shared already.
  if (await ctx.store.machineCommandFiles.get(importId, 'snapshot')) return
  const shared = await shareCommandFile(ctx.store, {
    from: { commandId: command.id, name: 'snapshot' },
    to: { commandId: importId, name: 'snapshot' },
  })
  if (!shared) {
    // The export reported success without a whole file: the import could read nothing. The
    // record ends first, so the import's own end (it is cancelled unsent) finds it ended.
    await endRecord(
      ctx,
      id,
      failedEnd('export-failed', sourceName, { error: 'the snapshot file is not complete' }),
    )
    await cancelMachineCommand(ctx.store, importId)
  }
}

/** `peek.import` ended: the record ends with today's whole answer, or the import's reason. */
export async function peekImportEnded(
  command: MachineCommandView,
  ctx: CommandEndedContext,
): Promise<void> {
  const open = await openRecordOf(command, ctx)
  if (open === undefined) return
  const { id, input } = open
  const callerName = await machineName(ctx.store, input.callerMachineId)
  const imported = PeekImportCommandResult.safeParse(command.result)
  if (command.state !== 'succeeded' || !imported.success) {
    await endRecord(ctx, id, legEnd(command, callerName))
    return
  }
  const exported = PeekExportCommandResult.safeParse(
    (await getMachineCommand(ctx.store, peekLegId(id, 'export')))?.result,
  )
  const result: WorkspacePeekResult = {
    path: imported.data.path,
    sameMachine: false,
    sourceMachine: await machineName(ctx.store, input.sourceMachineId),
    branch: exported.success ? exported.data.branch : '',
    headSha: exported.success ? exported.data.headSha : '',
    dirty: exported.success ? exported.data.dirty : false,
  }
  await endRecord(ctx, id, { status: 'succeeded', settlement: { result } })
}

// ---- the kinds ---------------------------------------------------------------------------------

defineCommandKind<PeekBasesCommandBody>({
  kind: PEEK_BASES_KIND,
  schema: PeekBasesCommandBody,
  recheck: 'use',
})
onCommandEnded(PEEK_BASES_KIND, peekBasesEnded)

defineCommandKind<PeekExportCommandBody>({
  kind: PEEK_EXPORT_KIND,
  schema: PeekExportCommandBody,
  recheck: 'use',
  // The snapshot holds the person's untracked files: its rows stay until the flow ends, which
  // deletes them in its transaction (rule 18).
  files: { out: { snapshot: { maxBytes: PEEK_SNAPSHOT_MAX_BYTES, removeAt: 'flow-end' } } },
})
onCommandEnded(PEEK_EXPORT_KIND, peekExportEnded)

defineCommandKind<PeekImportCommandBody>({
  kind: PEEK_IMPORT_KIND,
  schema: PeekImportCommandBody,
  recheck: 'use',
  files: { in: { snapshot: { maxBytes: PEEK_SNAPSHOT_MAX_BYTES, removeAt: 'flow-end' } } },
})
onCommandEnded(PEEK_IMPORT_KIND, peekImportEnded)

// A clean only removes: no latest start, no recheck. Its record is its own (command status).
defineCommandKind<PeekCleanCommandBody>({
  kind: PEEK_CLEAN_KIND,
  schema: PeekCleanCommandBody,
  status: {
    view: peekCleanStatus,
    about: (body): EffectTarget => ({ kind: 'session', id: body.callerSessionId }),
  },
})

// ---- the requests ------------------------------------------------------------------------------

/** Today's answer of `podium workspace fetch`. */
export interface WorkspaceFetchAnswer {
  readonly path: string
  readonly sameMachine: boolean
  readonly sourceMachine: string
  readonly branch: string
  readonly headSha: string
  readonly dirty: boolean
}

/** A record that had not ended when the wait ran out: ask again for the same one. */
export interface WorkspaceNotReady {
  readonly ready: false
  readonly recordId: string
  readonly step: string
  readonly waitingFor: string
}

const precondition = (message: string): TRPCError =>
  new TRPCError({ code: 'PRECONDITION_FAILED', message })

/** The step an open record is at, from its commands. */
async function stepOf(
  store: SessionStore,
  recordId: string,
  input: WorkspacePeekInput,
): Promise<WorkspaceNotReady> {
  const steps: Record<Leg, { what: string; machine: string }> = {
    bases: { what: 'finding the commits both machines have', machine: input.callerMachineId },
    export: { what: 'snapshotting the work folder', machine: input.sourceMachineId },
    import: { what: 'making the copy', machine: input.callerMachineId },
  }
  let at: Leg = 'bases'
  for (const leg of LEGS) {
    if (await store.machineCommands.get(peekLegId(recordId, leg))) at = leg
  }
  return {
    ready: false,
    recordId,
    step: steps[at].what,
    waitingFor: await machineName(store, steps[at].machine),
  }
}

/** The record's end as the request's answer: its result, its failure, or "not ready". */
async function answerOf(
  store: SessionStore,
  row: EffectRow,
  input: WorkspacePeekInput,
): Promise<WorkspaceFetchAnswer | WorkspaceNotReady> {
  if (!isEnded(row)) return await stepOf(store, row.id, input)
  if (row.status === 'succeeded') {
    const result = (row.result ?? {}) as WorkspacePeekResult
    return {
      path: result.path ?? '',
      sameMachine: false,
      sourceMachine: result.sourceMachine ?? '',
      branch: result.branch ?? '',
      headSha: result.headSha ?? '',
      dirty: result.dirty ?? false,
    }
  }
  throw precondition(row.error?.message ?? `the fetch ended ${row.status}`)
}

async function waitOn(
  store: SessionStore,
  id: string,
  ms: number,
  signal?: AbortSignal,
): Promise<EffectRow | undefined> {
  return await awaitEffectSettled(
    { repo: store.effects, localRefresh: localRefreshOf(store) },
    id,
    ms,
    signal,
  )
}

/**
 * `podium workspace fetch`, after the dispatch's checks: the answer, or the record's step when
 * it has not ended within {@link PEEK_WAIT_MS}. Rows only; no session object, no machine link.
 */
export async function requestWorkspacePeek(input: {
  readonly store: SessionStore
  readonly principal: CommandPrincipal
  readonly callerSessionId: SessionId
  readonly sourceSessionId: SessionId
  readonly waitMs?: number
  readonly now?: number
  readonly signal?: AbortSignal
}): Promise<WorkspaceFetchAnswer | WorkspaceNotReady> {
  const { store, principal } = input
  const source = await liveRow(store, input.sourceSessionId)
  if (!source) throw new TRPCError({ code: 'NOT_FOUND', message: 'unknown source session' })
  const caller = await liveRow(store, input.callerSessionId)
  if (!caller) throw new TRPCError({ code: 'NOT_FOUND', message: 'unknown calling session' })
  const sourceName = await machineName(store, source.machineId)
  if (source.machineId === caller.machineId) {
    return {
      path: source.cwd,
      sameMachine: true,
      sourceMachine: sourceName,
      branch: '',
      headSha: '',
      dirty: false,
    }
  }
  const member = onBehalfOfUser(principal)
  if (member === null) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'no-accountable-member' })
  }
  if (source.handoffTargetMachineId || caller.handoffTargetMachineId) {
    throw precondition(HANDOFF_OPEN)
  }
  for (const machineId of [source.machineId, caller.machineId]) {
    if (!(await mayUseMachine(store, principal, machineId))) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: `you may not use machine '${await machineName(store, machineId)}'`,
      })
    }
  }
  const waitMs = input.waitMs ?? PEEK_WAIT_MS
  const open = (await recordsOf(store, caller.id, source.id)).find((r) => !isEnded(r.row))
  if (open !== undefined) {
    const row = (await waitOn(store, open.row.id, waitMs, input.signal)) ?? open.row
    return await answerOf(store, row, open.input)
  }

  const sourceRepo = await repoHolding(store, source.machineId, source.cwd)
  if (!sourceRepo?.repoId) throw precondition('source repository is not registered')
  const fetcherRepo = (await store.repos.listRepos(caller.machineId)).find(
    (repo) => repo.repoId === sourceRepo.repoId,
  )
  if (!fetcherRepo) throw precondition('this machine does not have the source repository')
  const issues = new DurableIssueAccessIndex(store.issues, store.grants, store.repos)
  const issue = source.issueId ? await issues.getMeta(source.issueId) : undefined
  const branch = issue?.branch ?? machinePathBasename(source.cwd)
  const candidates = [
    ...new Set(
      [issue?.parentBranch, 'origin/main', branch].filter((ref): ref is string => Boolean(ref)),
    ),
  ]

  const created = await createPeek(store, {
    callerSessionId: caller.id,
    sourceSessionId: source.id,
    callerMachineId: caller.machineId,
    sourceMachineId: source.machineId,
    repoPath: fetcherRepo.path,
    repoId: sourceRepo.repoId,
    sourceCwd: source.cwd,
    sourceRepoPath: sourceRepo.path,
    candidates,
    member,
    now: input.now ?? Date.now(),
  }).catch(async (error: unknown) => {
    if (error instanceof MachineCommandRefusedError) {
      const name = await machineName(store, caller.machineId)
      throw precondition(
        commandReasonText(workspacePeekStatus, error.refusal, name) ?? error.message,
      )
    }
    // Two asks at once: the other one stored this run first. Wait on its record.
    const other = (await recordsOf(store, caller.id, source.id)).find((r) => !isEnded(r.row))
    if (other === undefined) throw error
    return other
  })
  const row = (await waitOn(store, created.row.id, waitMs, input.signal)) ?? created.row
  return await answerOf(store, row, created.input)
}

/** Store the record and its first leg in one transaction. */
async function createPeek(
  store: SessionStore,
  input: Omit<WorkspacePeekInput, 'n'> & { readonly member: UserId; readonly now: number },
): Promise<{ row: EffectRow; input: WorkspacePeekInput }> {
  const ledger = composedLedgerOf(store)
  if (ledger === undefined) {
    throw new Error('workspace peek: no ledger composition for this store (compose it)')
  }
  return await store.transact(async () => {
    const n = await nextRun(store, input.callerSessionId, input.sourceSessionId)
    const recordId = peekRecordId(input.callerSessionId, input.sourceSessionId, n)
    const { member, now, ...rest } = input
    const stored: WorkspacePeekInput = { ...rest, n }
    const row = await asSystemWrite(
      async () =>
        await withWriteProvenance(
          { causationId: recordId },
          async () =>
            (
              await ledger.writes.system(RECORD_ORIGIN).commit({
                write: async (scope: WriteScope) =>
                  await store.effects.insert(
                    scope,
                    {
                      id: recordId,
                      kind: WORKSPACE_PEEK_RECORD_KIND,
                      target: { kind: 'session', id: input.callerSessionId },
                      input: stored,
                      deadlineAt: undefined,
                      createdBy: member,
                      actor: `session:${input.callerSessionId}`,
                      machineId: input.callerMachineId as MachineId,
                    },
                    now,
                  ),
              })
            ).result,
        ),
    )
    const callerMachine = input.callerMachineId as MachineId
    const first = await createMachineCommand(
      store,
      {
        id: peekLegId(recordId, 'bases'),
        machineId: callerMachine,
        kind: PEEK_BASES_KIND,
        partition: peekRepoPartition(callerMachine, input.repoPath),
        body: {
          repoPath: input.repoPath,
          candidates: input.candidates,
        } satisfies PeekBasesCommandBody,
        onBehalfOf: member,
        startBy: now + PEEK_START_BY_MS,
      },
      { now },
    )
    // `nextRun` passed every kept command of this pair: an existing one is a broken invariant.
    if (!first.created) throw new Error(`workspace peek: ${first.command.id} exists already`)
    return { row, input: stored }
  })
}

/** What `podium workspace clean` answers. */
export interface WorkspaceCleanAnswer {
  readonly removed: string[]
}

/**
 * CREATE THE CLEANS OF A CALLER, in the caller's transaction (or one of their own): one
 * `peek.clean` per repository of the caller's machine that holds the caller's folder or that one
 * of its fetch records names. Rows only; any role may call it (POD-8066's removal of the session
 * calls it from its end). The commands' records, by id.
 */
export async function createPeekCleans(
  store: SessionStore,
  input: {
    readonly callerSessionId: SessionId
    /** The caller's member, when one acts; a removal of the session acts for its owner. */
    readonly onBehalfOf?: UserId
    readonly now?: number
  },
): Promise<string[]> {
  const caller = await store.sessions.getSession(input.callerSessionId)
  if (!caller) return []
  const repoPaths = new Set<string>()
  const own = await repoHolding(store, caller.machineId, caller.cwd)
  if (own) repoPaths.add(own.path)
  for (const { input: record } of await recordsOf(store, caller.id)) {
    if (record.callerMachineId === caller.machineId) repoPaths.add(record.repoPath)
  }
  const ids: string[] = []
  for (const repoPath of [...repoPaths].sort()) {
    const created = await createMachineCommand(
      store,
      {
        machineId: caller.machineId,
        kind: PEEK_CLEAN_KIND,
        partition: peekRepoPartition(caller.machineId, repoPath),
        body: { repoPath, callerSessionId: caller.id } satisfies PeekCleanCommandBody,
        ...(input.onBehalfOf ? { onBehalfOf: input.onBehalfOf } : {}),
      },
      { ...(input.now === undefined ? {} : { now: input.now }) },
    )
    if (created.effectId !== undefined) ids.push(created.effectId)
  }
  return ids
}

/**
 * `podium workspace clean`: the caller's cleans are created, and the request waits on their
 * records, at most {@link PEEK_WAIT_MS} in all. Rows only.
 */
export async function requestWorkspaceClean(input: {
  readonly store: SessionStore
  readonly principal: CommandPrincipal
  readonly callerSessionId: SessionId
  readonly waitMs?: number
  readonly signal?: AbortSignal
}): Promise<WorkspaceCleanAnswer | WorkspaceNotReady> {
  const { store } = input
  const caller = await liveRow(store, input.callerSessionId)
  if (!caller) throw new TRPCError({ code: 'NOT_FOUND', message: 'unknown calling session' })
  const member = onBehalfOfUser(input.principal)
  if (member === null) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'no-accountable-member' })
  }
  let ids: string[]
  try {
    ids = await store.transact(
      async () => await createPeekCleans(store, { callerSessionId: caller.id, onBehalfOf: member }),
    )
  } catch (error) {
    if (!(error instanceof MachineCommandRefusedError)) throw error
    const name = await machineName(store, caller.machineId)
    throw precondition(commandReasonText(peekCleanStatus, error.refusal, name) ?? error.message)
  }
  if (ids.length === 0) throw precondition('calling session is not inside a registered repository')
  const until = Date.now() + (input.waitMs ?? PEEK_WAIT_MS)
  const removed: string[] = []
  for (const id of ids) {
    const row = await waitOn(store, id, Math.max(0, until - Date.now()), input.signal)
    if (row === undefined) continue
    if (!isEnded(row)) {
      return {
        ready: false,
        recordId: id,
        step: 'removing the copies',
        waitingFor: await machineName(store, caller.machineId),
      }
    }
    if (row.status !== 'succeeded') {
      throw precondition(row.error?.message ?? `the clean ended ${row.status}`)
    }
    removed.push(...(((row.result ?? {}) as { removed?: string[] }).removed ?? []))
  }
  return { removed }
}
