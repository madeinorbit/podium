/**
 * WHAT A FEATURE CALLS (POD-7688): create a command inside its own transaction, read where a
 * command is, ask for its cancel. All three read and write the database only; nothing about a
 * command is held in memory, so any server process can serve any of them.
 */
import type { MachineId, UserId } from '@podium/model'
import {
  isMachineCommandEnded,
  jsonByteLength,
  MACHINE_COMMAND_JSON_MAX_BYTES,
  MACHINE_COMMAND_STATES,
  type MachineCommandKind,
  type MachineCommandState,
} from '@podium/protocol/daemon'
import type { LedgerWriter } from '@podium/sync'
import { CLIENT_REFUSAL, type RefusalCode } from '../../client-refusal'
import { composedLedgerOf } from '../../composed-ledger'
import type { LedgerComposition } from '../../ledger-composition'
import type { SessionStore } from '../../store'
import type { MachineCommandRow } from '../../store/machine-commands'
import { workspaceRates } from '../../workspace-rates'
import { currentWriteProvenance, outsideWriteProvenance } from '../../write-provenance'
import { wakeOnUse } from '../cloud/power'
import { nudgeMachine } from '../machine-nudges'
import {
  commandFilesEnded,
  commandFilesProblem,
  insertCommandFiles,
  type StagedFile,
} from './command-files'
import {
  commandEnded,
  commandIdOfEffect,
  insertCommandRecord,
  mintCommandEffectId,
} from './command-status'
import {
  type CommandEndedContext,
  type MachineCommandKinds,
  type MachineCommandView,
  machineCommandKinds,
} from './kinds'
import { scheduleCommandExpiry, scheduleCommandPurge } from './sweep-jobs'

/**
 * How many commands may wait for one machine; the next creation is refused (POD-7907). Every
 * session has commands of its own (its first start, its wakes, its parks), so the backlog of a
 * machine that is offline grows with its sessions: one mass action over 588 sessions (the
 * operator's machine, POD-6764) is 588 commands. The cap is a safety net for that order of
 * magnitude, about eight commands for each of those sessions; what stops a runaway is
 * {@link MACHINE_COMMAND_PARTITION_BACKLOG_MAX}.
 */
export const MACHINE_COMMAND_BACKLOG_MAX = 5000

/**
 * How many commands may wait in one partition (one session, one work folder); the next creation
 * is refused (POD-7907). A session needs at most a few at once: an open `session.run` and a
 * restart behind it (the others join them), the park of each stop, a stop of a turn that expires
 * within seconds. A loop that creates commands for one session is stopped here, without filling
 * the backlog the machine's other sessions need.
 */
export const MACHINE_COMMAND_PARTITION_BACKLOG_MAX = 16

/** The nudge topic that tells the process holding a machine's socket about its commands. */
export const MACHINE_COMMANDS_NUDGE = 'machine-commands'

export { MACHINE_COMMAND_RETENTION_MS } from './sweep-jobs'

/** Why a command was not created. */
export type MachineCommandRefusal =
  | 'machine-backlog-full'
  | 'partition-backlog-full'
  | 'machine-unknown'
  | 'unknown-kind'
  | 'invalid-body'
  | 'body-too-large'
  /** The workspace created more commands a second in this process than it may (POD-8459). */
  | 'workspace-rate-limited'

export class MachineCommandRefusedError extends Error {
  /** A rate refusal answers 429 where it travels through a procedure; the others keep theirs. */
  get [CLIENT_REFUSAL](): RefusalCode | undefined {
    return this.refusal === 'workspace-rate-limited' ? 'TOO_MANY_REQUESTS' : undefined
  }

  constructor(
    readonly refusal: MachineCommandRefusal,
    message: string,
  ) {
    super(message)
    this.name = 'MachineCommandRefusedError'
  }
}

/** The two backlog caps a creation is checked against. */
export interface BacklogLimits {
  readonly machine: number
  readonly partition: number
}

const BACKLOG_LIMITS: BacklogLimits = {
  machine: MACHINE_COMMAND_BACKLOG_MAX,
  partition: MACHINE_COMMAND_PARTITION_BACKLOG_MAX,
}

export interface CreateMachineCommandInput {
  /**
   * Chosen from the thing the command serves, including an `on-trouble` kind. For an `always` status it is
   * `effect:<effect id>`, and is derived: leave it out.
   */
  readonly id?: string
  /**
   * For a kind with an `always` status: the id of its effect record, when a client app minted it (a
   * person's create). Absent, one is minted.
   */
  readonly effectId?: string
  readonly machineId: MachineId
  readonly kind: MachineCommandKind
  /** Commands with the same partition run one at a time in number order. */
  readonly partition: string
  /** At most 64 KB of JSON. It names secrets and large data; the daemon fetches them. */
  readonly body: unknown
  readonly onBehalfOf?: UserId
  /** Epoch milliseconds: a command not handed over by then expires and never runs. */
  readonly startBy?: number
  /** The condition the machine checks with its own facts just before the start. */
  readonly runIf?: unknown
  /**
   * The staged files the command names (POD-8060, `stageCommandFile`), by the names its kind
   * declares. Only rows are written here; the bytes were stored before the transaction.
   */
  readonly files?: Readonly<Record<string, StagedFile>>
}

export interface CreatedMachineCommand {
  readonly command: MachineCommandView
  /** False when a command with this id existed: it is returned and nothing else happens. */
  readonly created: boolean
  /** The effect record of a kind with a `status`, when this call wrote it. */
  readonly effectId?: string
}

const parseJson = (text: string | null): unknown => {
  if (text === null) return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

const stateOf = (state: string): MachineCommandState =>
  (MACHINE_COMMAND_STATES as readonly string[]).includes(state)
    ? (state as MachineCommandState)
    : 'unknown'

export function viewOf(row: MachineCommandRow): MachineCommandView {
  return {
    id: row.id,
    machineId: row.machineId,
    seq: row.seq,
    kind: row.kind,
    partition: row.partition,
    body: parseJson(row.bodyJson),
    onBehalfOf: row.onBehalfOf,
    state: stateOf(row.state),
    reason: row.reason,
    result: parseJson(row.resultJson),
    cancelRequested: row.cancelRequested,
    handedOver: row.sentAt !== null,
    createdAt: row.createdAt,
    endedAt: row.endedAt,
  }
}

/**
 * The end handlers' context over `store` (POD-8177): the store and the ledger composition this
 * process built on it. Every role builds one before it ends a command: `composeData` (api and
 * machine process), and the job runner's `recordWritingStores` (the background worker). It is
 * read when a handler first asks for it, so a handler that writes no record needs none; a store
 * with no composition then is a composition fault, never a state of the world.
 */
export function commandEndedContext(store: SessionStore): CommandEndedContext {
  return {
    store,
    get ledger(): LedgerComposition {
      const composition = composedLedgerOf(store)
      if (composition === undefined) {
        throw new Error('machine command end: no ledger composition for this store (compose it)')
      }
      return composition
    },
  }
}

/**
 * Run every `onCommandEnded` handler of each ended row, in the current transaction, and schedule
 * the removal of the rows after their retention.
 *
 * AN END IS THE SERVER'S OWN WRITE, whoever caused it: its handlers commit on declared server
 * origins, which refuse to write inside a client command. A person's command can end one in its
 * own transaction (a close cancels a run its machine never took, POD-9289), so the end leaves
 * that command's write provenance, and stays in its transaction. A server job's own provenance
 * (an effect run's `causationId`) names no client command and is kept.
 */
export async function announceEnded(
  ctx: CommandEndedContext,
  rows: readonly MachineCommandRow[],
  kinds: MachineCommandKinds = machineCommandKinds,
): Promise<void> {
  const end = async (): Promise<void> => await runEnds(ctx, rows, kinds)
  if (currentWriteProvenance()?.mutationId === undefined) await end()
  else await outsideWriteProvenance(end)
}

async function runEnds(
  ctx: CommandEndedContext,
  rows: readonly MachineCommandRow[],
  kinds: MachineCommandKinds,
): Promise<void> {
  const { store } = ctx
  // Every end of a command passes here: the removal job is due when the earliest of these
  // leaves its retention (POD-7291).
  await scheduleCommandPurge(store, rows)
  // Full end texts name the machine. One read for the batch, including a kind's mapped end;
  // no read at creation, at a start, or when no ending kind declares full end texts.
  const named = rows.filter((row) => {
    const status = kinds.get(row.kind)?.status
    return (
      status !== undefined &&
      (status.view.failed !== undefined || status.view.unknown !== undefined) &&
      status.about(viewOf(row).body, row.machineId) !== undefined
    )
  })
  const machines =
    named.length === 0
      ? undefined
      : await store.machines.getMachines(named.map((row) => row.machineId))
  for (const row of rows) {
    const kind = kinds.get(row.kind)
    const handlers = kinds.endedHandlers(row.kind)
    if (kind?.status === undefined && handlers.length === 0) continue
    const view = viewOf(row)
    // A kind with a status: its record ends first, then the kind's own handlers (POD-8015). A
    // kind whose own end decides what the record says runs that end first (POD-8082).
    const amended = await kind?.status?.ended?.(view, ctx)
    await commandEnded(
      store,
      kind,
      amended === undefined ? view : { ...view, ...amended },
      machines?.get(row.machineId)?.name,
    )
    for (const handler of handlers) await handler(view, ctx)
  }
  // After every handler of the batch read them: the command's files go, and a body holding a
  // person's text is emptied (POD-8060).
  await commandFilesEnded(store, kinds, rows)
}

/**
 * The machine was deleted or revoked, in the caller's transaction: its waiting commands end
 * `failed` with `machine-deleted`, the ones handed over and not ended `unknown`, and their end
 * handlers run. Database only, so any process that revokes a machine calls it: the machines
 * service of a serving process (through `MachineCommandService.onMachineDeleted`, which also
 * forgets this process's link once the transaction commits), and the background worker's
 * revoke after an uninstall (POD-8116).
 */
export async function endCommandsOfDeletedMachine(
  store: SessionStore,
  machineId: MachineId,
  now: number,
  kinds: MachineCommandKinds = machineCommandKinds,
): Promise<void> {
  const unsent = await store.machineCommands.endUnsentOfMachine(
    machineId,
    'failed',
    'machine-deleted',
    now,
  )
  const sent = await store.machineCommands.endSentOfMachine(machineId, 'machine-deleted', now)
  await announceEnded(commandEndedContext(store), [...unsent, ...sent], kinds)
}

/**
 * What is no use of a sandbox: its own stop, and the tidying after a session or a task ended, which
 * waits for the next use or goes with the sandbox (POD-9333). Nothing of that wakes one.
 */
const NO_USE: ReadonlySet<string> = new Set([
  'cloud.prepareSleep',
  'session.park',
  'session.remove',
  'worktree.free',
])

/** A deleted sandbox takes no command: only a use brings it back (`cloud/return.ts`, POD-9333). */
const isGone = async (store: SessionStore, machineId: MachineId): Promise<boolean> =>
  (await store.cloudMachines.get(machineId))?.powerObserved === 'deleted'

/**
 * Create a command, in the caller's transaction (or in one of its own), so the command exists
 * exactly when the thing it serves was stored. The same id again returns the existing command
 * and does nothing else.
 */
export async function createMachineCommand(
  store: SessionStore,
  input: CreateMachineCommandInput,
  opts: {
    readonly kinds?: MachineCommandKinds
    readonly now?: number
    /** Internal resume ordered behind a clean stop, delivered on the next boot. */
    readonly afterSleep?: true
    /** For tests: smaller caps than {@link BACKLOG_LIMITS}. */
    readonly backlog?: BacklogLimits
    /**
     * A person's create (`effects.create`): the command's own writer writes the record, and
     * `actor` is who acted. Absent: the store's system writer, for a command the server decides.
     */
    readonly record?: {
      readonly writer: Pick<LedgerWriter, 'commit'>
      readonly actor?: string
      /** What the record holds from its creation (`RequestedCommand.recordResult`). */
      readonly result?: unknown
    }
  } = {},
): Promise<CreatedMachineCommand> {
  const kinds = opts.kinds ?? machineCommandKinds
  const kind = kinds.get(input.kind)
  const status = kind?.status
  // An always-recorded command names its record. Trouble-only commands keep their own id:
  // no record exists until a mapped failed or unknown end (POD-8018). A command recorded on
  // request has a record only when a person's request named one (POD-8016).
  const effectId =
    status === undefined || status.record === 'on-trouble'
      ? undefined
      : status.record === 'on-request'
        ? input.effectId
        : (input.effectId ?? mintCommandEffectId())
  const id = effectId === undefined ? input.id : commandIdOfEffect(effectId)
  if (id === undefined) throw new Error(`a '${input.kind}' command needs an id`)
  if (effectId !== undefined && input.id !== undefined && input.id !== id) {
    throw new Error(`a '${input.kind}' command's id is its record's: ${id}, not ${input.id}`)
  }
  return await store.transact(async () => {
    const existing = await store.machineCommands.get(id)
    if (existing) return { command: viewOf(existing), created: false }
    if (!kind) {
      throw new MachineCommandRefusedError(
        'unknown-kind',
        `no machine command kind '${input.kind}'`,
      )
    }
    // THE WORKSPACE'S CREATION RATE IN THIS PROCESS (POD-8459, workspace-rates.ts). A command that
    // exists already does not count; a kind that stops work is never refused, as for the backlog.
    if (
      !kind.neverRefusedForBacklog &&
      !workspaceRates().admit(store.workspaceId, 'machineCommands')
    ) {
      throw new MachineCommandRefusedError(
        'workspace-rate-limited',
        'This workspace is creating machine commands too fast. Try again shortly.',
      )
    }
    if (!kind.schema.safeParse(input.body).success) {
      throw new MachineCommandRefusedError(
        'invalid-body',
        `the body of a '${input.kind}' command does not have its kind's shape`,
      )
    }
    const files = commandFilesProblem(kind.files, input.files)
    if (files !== undefined) {
      throw new MachineCommandRefusedError(
        files.refusal,
        `the files of a '${input.kind}' command do not fit its kind: ${files.why}`,
      )
    }
    if (
      jsonByteLength(input.body) > MACHINE_COMMAND_JSON_MAX_BYTES ||
      jsonByteLength(input.runIf) > MACHINE_COMMAND_JSON_MAX_BYTES
    ) {
      throw new MachineCommandRefusedError(
        'body-too-large',
        `a machine command carries at most ${MACHINE_COMMAND_JSON_MAX_BYTES} bytes; name large data instead`,
      )
    }
    const machine = await store.machines.commandTarget(input.machineId)
    if (
      !machine ||
      machine.revokedAt ||
      (machine.cloud && (await isGone(store, input.machineId)))
    ) {
      throw new MachineCommandRefusedError(
        'machine-unknown',
        `machine ${input.machineId} is not in this workspace`,
      )
    }
    if (!kind.neverRefusedForBacklog) {
      const limits = opts.backlog ?? BACKLOG_LIMITS
      const waiting = await store.machineCommands.waitingCounts(input.machineId, input.partition)
      if (waiting.machine >= limits.machine) {
        throw new MachineCommandRefusedError(
          'machine-backlog-full',
          `${limits.machine} commands already wait for machine ${input.machineId}`,
        )
      }
      if (waiting.partition >= limits.partition) {
        throw new MachineCommandRefusedError(
          'partition-backlog-full',
          `${limits.partition} commands already wait in ${input.partition} on machine ${input.machineId}`,
        )
      }
    }
    const now = opts.now ?? Date.now()
    const seq = await store.machineCommands.nextSeq(input.machineId, now)
    const row = await store.machineCommands.insert({
      id,
      machineId: input.machineId,
      seq,
      kind: input.kind,
      partition: input.partition,
      bodyJson: JSON.stringify(input.body ?? null),
      onBehalfOf: input.onBehalfOf ?? null,
      startBy: input.startBy ?? null,
      runIfJson: input.runIf === undefined ? null : JSON.stringify(input.runIf),
      now,
    })
    if (
      machine.cloud &&
      !NO_USE.has(input.kind) &&
      !((input.kind === 'session.run' || input.kind === 'cloud.projectResume') && opts.afterSleep)
    )
      await wakeOnUse(store, input.machineId)
    await insertCommandFiles(store, id, input.files, now)
    // A command that must start by a time expires at that time if it was not handed over: the
    // expiry job is due by then (POD-7291).
    if (row.startBy !== null) await scheduleCommandExpiry(store, row.startBy)
    let recordId: string | undefined
    if (status !== undefined && effectId !== undefined) {
      const record = await insertCommandRecord(
        store,
        status as Parameters<typeof insertCommandRecord>[1],
        {
          effectId,
          kind: input.kind,
          machineId: input.machineId,
          body: input.body,
          onBehalfOf: input.onBehalfOf ?? null,
          startBy: input.startBy,
          ...(opts.record?.actor !== undefined ? { actor: opts.record.actor } : {}),
          ...(opts.record?.result !== undefined ? { result: opts.record.result } : {}),
        },
        now,
        opts.record?.writer,
      )
      recordId = record?.id
    }
    await nudgeMachine(store, input.machineId, MACHINE_COMMANDS_NUDGE, now)
    return {
      command: viewOf(row),
      created: true,
      ...(recordId === undefined ? {} : { effectId: recordId }),
    }
  })
}

/**
 * STOP WAITING FOR A HANDED-OVER COMMAND (POD-8060, the cancel rule `abandon`): the command ends
 * at once, `unknown` with `reason`, in the caller's transaction, and its end runs there (its
 * record, its handlers, its files). The cancel is still stored on the row and sent to the machine
 * at its next connect; a late result of the machine is dropped. `undefined` when the command was
 * never handed over or has ended: the caller cancels or leaves it.
 */
export async function abandonMachineCommand(
  store: SessionStore,
  id: string,
  reason: string,
  opts: { readonly kinds?: MachineCommandKinds; readonly now?: number } = {},
): Promise<MachineCommandView | undefined> {
  const now = opts.now ?? Date.now()
  return await store.transact(async () => {
    const ended = await store.machineCommands.abandonSent(id, reason, now)
    if (!ended) return undefined
    await announceEnded(commandEndedContext(store), [ended], opts.kinds)
    await nudgeMachine(store, ended.machineId, MACHINE_COMMANDS_NUDGE, now)
    return viewOf(ended)
  })
}

/** Where a command is: its state, reason and result. `undefined` when there is no such command. */
export async function getMachineCommand(
  store: SessionStore,
  id: string,
): Promise<MachineCommandView | undefined> {
  const row = await store.machineCommands.get(id)
  return row ? viewOf(row) : undefined
}

/**
 * Ask for a command to stop. One never handed over ends `cancelled` at once. For any other the
 * request is stored on the row, which survives a restart and a broken link, and the process
 * holding the machine's socket sends it now and after every connect until the command has
 * ended; the machine reports what happened. A command that has ended is left as it is.
 */
export async function cancelMachineCommand(
  store: SessionStore,
  id: string,
  opts: { readonly kinds?: MachineCommandKinds; readonly now?: number } = {},
): Promise<MachineCommandView | undefined> {
  const now = opts.now ?? Date.now()
  return await store.transact(async () => {
    const row = await store.machineCommands.get(id)
    if (!row) return undefined
    if (isMachineCommandEnded(stateOf(row.state))) return viewOf(row)
    if (row.afterSeq === null) {
      const ended = await store.machineCommands.endUnsent(id, {
        state: 'cancelled',
        reason: 'cancel-requested',
        now,
      })
      if (ended) {
        await announceEnded(commandEndedContext(store), [ended], opts.kinds)
        return viewOf(ended)
      }
    }
    const requested = await store.machineCommands.requestCancel(id, now)
    if (!requested) return getMachineCommand(store, id)
    await nudgeMachine(store, requested.machineId, MACHINE_COMMANDS_NUDGE, now)
    return viewOf(requested)
  })
}
