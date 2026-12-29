/**
 * A MACHINE COMMAND'S EFFECT RECORD (POD-8015, design POD-8010 §4).
 *
 * A kind that declares a `status` gets the effect record a person sees. By default its command
 * id is `effect:<effect id>` ({@link commandIdOfEffect}) and the record follows every move.
 * With `record: 'on-trouble'`, the command keeps its own id and only a failed or unknown end
 * inserts a record, already ended. `about` may suppress a command's record entirely. Each record has the command's machine
 * (`effects.machine_id`), so the effect runner never claims, expires or recovers it.
 *
 * Every write here is in the command's own transaction, through the effects repository:
 * - the creation of an `always` command writes the record, `pending` ({@link insertCommandRecord});
 * - a start report that moved the command to `running` claims it ({@link commandStarted});
 * - a step report of the running command moves its `stage` ({@link commandProgressed});
 * - every end of the command (a result, an expiry, a cancel of an unsent command, a deleted
 *   machine, a replaced daemon database) settles it ({@link commandEnded}), with the failure
 *   code and the text of the kind's declaration ({@link recordEndOf}).
 *
 * Nothing is held in a server process's memory and nothing waits on a timer. A throw rolls the
 * command's move back, as an `onCommandEnded` handler's does; nothing here catches it.
 *
 * The writer is the composed store's system writer (origin `effects.command-status`), registered
 * by the ledger composition of every store it builds, the background worker's included
 * ({@link registerCommandStatusWriter}). A person's create writes the record with the command's
 * own writer, so its receipt covers the record.
 */
import { randomUUID } from 'node:crypto'
import type { EffectStatus, EffectTarget, MachineId, UserId } from '@podium/model'
import type { SyncSubmitRefusal } from '@podium/protocol'
import {
  type AnyCommandStatus,
  commandReasonText,
  withMachine,
} from '@podium/protocol/command-status'
import type { LedgerWriter, WriteScope } from '@podium/sync'
import type { z } from 'zod'
import type { ApiServices } from '../../api-services'
import type { CommandPrincipal } from '../../command-principal'
import type { SessionStore } from '../../store'
import type { EffectRow, EffectSettlement } from '../../store/effects'
import type { MachineCommandRow } from '../../store/machine-commands'
import { withWriteProvenance } from '../../write-provenance'
import type { SyncWriteTarget } from '../sync-write/registry'
import type { StagedFile } from './command-files'
import type { CommandEndedContext, MachineCommandView, ServerCommandKind } from './kinds'

const EFFECT_COMMAND_PREFIX = 'effect:'

/** The id of the command that does an effect record's work. */
export const commandIdOfEffect = (effectId: string): string => `${EFFECT_COMMAND_PREFIX}${effectId}`

/** The effect record a command serves, or `undefined` for a command no record asked for. */
export const effectIdOfCommand = (commandId: string): string | undefined =>
  commandId.startsWith(EFFECT_COMMAND_PREFIX)
    ? commandId.slice(EFFECT_COMMAND_PREFIX.length)
    : undefined

/** A new command-backed record's id, when no client app minted one. */
export const mintCommandEffectId = (): string => `eff_${randomUUID()}`

/** What a person's request builds: the command, without its id and kind. */
export interface RequestedCommand<Body> {
  readonly machineId: MachineId
  readonly partition: string
  readonly body: Body
  readonly startBy?: number
  readonly runIf?: unknown
  /**
   * What the record holds from its creation (POD-8016): a stop that pulled a queued send back
   * in this unit of work says so, for the kind's `outcome` in whichever process ends it.
   */
  readonly recordResult?: unknown
}

/**
 * A REQUEST THE SERVER ANSWERS WITHOUT ITS MACHINE (POD-8065): a model change to the pair the
 * session's row already holds, with no change on its way. The create writes the record and
 * ends it `succeeded` with `answered` in its unit of work ({@link insertAnsweredRecord}), and
 * creates no command. `machineId` is the machine the record names, so the effect runner never
 * claims it.
 */
export interface RequestAnswered {
  readonly machineId: MachineId
  readonly answered: unknown
}

/** Is `built` an answer rather than a command or a refusal? */
export const isAnswered = (
  built: RequestedCommand<unknown> | RequestAnswered | SyncSubmitRefusal,
): built is RequestAnswered => 'answered' in built && !('partition' in built)

/**
 * What a request reads with: the workspace's store and its api services. A kind is declared at
 * module load, before any workspace is composed, so the serving process hands them in.
 */
export interface CommandRequestContext {
  readonly store: SessionStore
  readonly services: ApiServices
}

/** What a request's `build` reads with: the context, and the files its `stage` stored. */
export interface CommandBuildContext extends CommandRequestContext {
  /** The files `stage` returned, stored in file storage before the unit of work (POD-8060). */
  readonly staged: Readonly<Record<string, StagedFile>>
  /**
   * The create's own writer (POD-8016), for a synced row `build` moves in the create's unit of
   * work (a stop cancels the queued send it pulled back); the person's attribution.
   */
  readonly writer: CommitWriter
  /** The server's clock. */
  readonly now: number
}

/**
 * A kind a person may ask for directly, through `effects.create` with its kind name (the "Remove
 * worktree" action). No effect executor is registered for it: the command does the work.
 */
export interface CommandStatusRequest<Body, Input = unknown> {
  /**
   * An outside assistant's connection may ask for it (POD-9320), as `EffectKind.servesConnections`:
   * {@link allowed} runs the connection's guard, and the kind's `prepare` asks again at the
   * hand-over. Absent: refused.
   */
  readonly servesConnections?: true
  /** The client app's input. */
  readonly input: z.ZodType<Input, z.ZodTypeDef, unknown>
  /**
   * The live permission check on the target, as `EffectExecutor.target`: it decides create,
   * cancel, dismiss and the wait. `undefined` refuses.
   */
  allowed(
    target: EffectTarget,
    principal: CommandPrincipal,
    context: CommandRequestContext,
  ): Promise<SyncWriteTarget>
  /**
   * THE BYTES THE COMMAND CARRIES (POD-8060): by the names its kind declares (`files.in`). The
   * mechanism stores each in the workspace's file storage BEFORE the request's unit of work, and
   * `build` receives them in `context.staged`; a create that is refused deletes them again. A
   * refusal here (too large) is the create's answer.
   */
  stage?(input: Input): Readonly<Record<string, Uint8Array>> | SyncSubmitRefusal
  /**
   * The command for this target, read now; a refusal is the create's answer, and so is an
   * answer that needs no machine ({@link RequestAnswered}).
   */
  build(
    input: Input,
    target: EffectTarget,
    principal: CommandPrincipal,
    context: CommandBuildContext,
  ): Promise<RequestedCommand<Body> | RequestAnswered | SyncSubmitRefusal>
}

/**
 * What a kind's {@link ServerCommandStatus.ended} says the record ends with, in place of the
 * command's own end: its state, reason and result as a record reads them.
 */
export type RecordEndAmend = Pick<MachineCommandView, 'state' | 'reason' | 'result'>

/** The status of a kind, on its server kind. */
export interface ServerCommandStatus<Body> {
  /** The shared declaration (`@podium/protocol/command-status`). */
  readonly view: AnyCommandStatus
  /**
   * Default `always`; `on-trouble` writes only an already-ended failed or unknown record;
   * `on-request` (POD-8016) writes one only for a person's request (`effects.create`), and a
   * command the server creates by its own id has none (a credential's access stop, a model
   * switch's interrupt).
   */
  readonly record?: 'always' | 'on-trouble' | 'on-request'
  /** What the command is about; `undefined` means no record, including no supersede. */
  about(body: Body, machineId: MachineId): EffectTarget | undefined
  /** Access to existing records when no person may request the command. */
  readonly allowed?: CommandStatusRequest<Body>['allowed']
  /**
   * A new record of the kind on a target removes the ENDED records of the kind on that target,
   * in its transaction: one closed issue does not collect a failed removal per session ended.
   * An `on-trouble` kind also removes its ended records when a later command succeeds.
   */
  readonly supersede?: true
  /** Only for a kind a person may ask for directly. */
  // biome-ignore lint/suspicious/noExplicitAny: each kind's own client input.
  readonly request?: CommandStatusRequest<Body, any>
  /**
   * THE KIND'S OWN END THAT DECIDES WHAT ITS RECORD SAYS (POD-8082): a clone is not done for a
   * person until the server registered it, and a refused registration ends the record failed.
   * Called in the transaction that ended the command, in whichever process ended it, BEFORE the
   * record ends and before the kind's `onCommandEnded` handlers; what it answers is the end the
   * record is written with (`recordEndOf`), and `undefined` keeps the command's own. The command
   * row keeps what its machine reported. Database only, as an end handler: everything it can
   * expect is an answer, never a throw (POD-8058 rule 3b).
   */
  readonly ended?: (
    command: MachineCommandView,
    ctx: CommandEndedContext,
  ) => Promise<RecordEndAmend | undefined>
}

/** Is `request` a refusal rather than a built command? */
export const isRefusal = (
  built: RequestedCommand<unknown> | RequestAnswered | SyncSubmitRefusal,
): built is SyncSubmitRefusal =>
  'kind' in built && typeof (built as { kind?: unknown }).kind === 'string'

type CommitWriter = Pick<LedgerWriter, 'commit'>

interface CommandStatusWriter {
  readonly writer: CommitWriter
  readonly now: () => number
}

/** Every store this process writes records for, with its system writer. */
const writers = new WeakMap<SessionStore, CommandStatusWriter>()

/** Write `store`'s command-backed records with `writer` (origin `effects.command-status`). */
export function registerCommandStatusWriter(deps: {
  readonly store: SessionStore
  readonly writer: CommitWriter
  readonly now: () => number
}): void {
  writers.set(deps.store, { writer: deps.writer, now: deps.now })
}

function writerOf(store: SessionStore): CommandStatusWriter {
  const found = writers.get(store)
  if (found === undefined) {
    // A store with no composed ledger cannot write a synced record: a composition fault, never a
    // state of the world. The command's transaction rolls back with it.
    throw new Error('machine command status: no record writer for this store (compose its ledger)')
  }
  return found
}

/** One write of the system writer, caused by the record. */
async function systemWrite<T>(
  store: SessionStore,
  effectId: string,
  write: (scope: WriteScope, now: number) => Promise<T>,
): Promise<T> {
  const { writer, now } = writerOf(store)
  return await withWriteProvenance({ causationId: effectId }, async () => {
    return (await writer.commit({ write: async (scope) => await write(scope, now()) })).result
  })
}

export interface NewCommandRecord {
  readonly effectId: string
  readonly kind: string
  readonly machineId: MachineId
  readonly body: unknown
  readonly onBehalfOf: UserId | null
  readonly startBy: number | undefined
  /** Who acted (`session:<id>` for an agent), with a person's create. */
  readonly actor?: string
  /** What the record holds from its creation ({@link RequestedCommand.recordResult}). */
  readonly result?: unknown
}

/**
 * Write the record of a command being created, `pending`, in the creation's transaction; with
 * `supersede`, the kind's ended records on the same target leave the feed. With no `writer`, the
 * store's system writer writes it.
 */
export async function insertCommandRecord(
  store: SessionStore,
  status: ServerCommandStatus<unknown>,
  record: NewCommandRecord,
  now: number,
  writer?: CommitWriter,
): Promise<EffectRow | undefined> {
  if (status.record === 'on-trouble') return undefined
  const target = status.about(record.body, record.machineId)
  if (target === undefined) return undefined
  const write = async (scope: WriteScope): Promise<EffectRow> => {
    const row = await store.effects.insert(
      scope,
      {
        id: record.effectId,
        kind: record.kind,
        target,
        input: record.body,
        deadlineAt: record.startBy,
        createdBy: record.onBehalfOf,
        actor: record.actor ?? record.onBehalfOf,
        machineId: record.machineId,
        ...(record.result === undefined ? {} : { result: record.result }),
      },
      now,
    )
    if (status.supersede) {
      await store.effects.supersedeEnded(scope, record.kind, target, record.effectId, now)
    }
    return row
  }
  if (writer !== undefined) return (await writer.commit({ write })).result
  return await systemWrite(store, record.effectId, async (scope) => await write(scope))
}

/**
 * Write the record of a request answered without its machine ({@link RequestAnswered}), and end
 * it `succeeded` with `result`, in one write of the create's own writer.
 */
export async function insertAnsweredRecord(
  store: SessionStore,
  status: ServerCommandStatus<unknown>,
  record: {
    readonly effectId: string
    readonly kind: string
    readonly machineId: MachineId
    readonly target: EffectTarget
    readonly input: unknown
    readonly onBehalfOf: UserId | null
    readonly actor?: string
  },
  result: unknown,
  now: number,
  writer: CommitWriter,
): Promise<EffectRow> {
  return (
    await writer.commit({
      write: async (scope) => {
        await store.effects.insert(
          scope,
          {
            id: record.effectId,
            kind: record.kind,
            target: record.target,
            input: record.input,
            deadlineAt: undefined,
            createdBy: record.onBehalfOf,
            actor: record.actor ?? record.onBehalfOf,
            machineId: record.machineId,
          },
          now,
        )
        if (status.supersede) {
          await store.effects.supersedeEnded(
            scope,
            record.kind,
            record.target,
            record.effectId,
            now,
          )
        }
        const settled = await store.effects.settle(
          scope,
          record.effectId,
          'succeeded',
          withResult(result),
          now,
        )
        if (settled === undefined) throw new Error(`effects: ${record.effectId} did not settle`)
        return settled
      },
    })
  ).result
}

/** The start report moved `row` to `running`: its record runs. */
export async function commandStarted(
  store: SessionStore,
  kind: ServerCommandKind | undefined,
  row: MachineCommandRow,
): Promise<void> {
  const status = kind?.status
  if (status === undefined || status.record === 'on-trouble') return
  if (status.about(JSON.parse(row.bodyJson ?? 'null'), row.machineId) === undefined) return
  const effectId = effectIdOfCommand(row.id)
  if (effectId === undefined) return
  await systemWrite(store, effectId, async (scope, now) =>
    store.effects.claimCommand(scope, effectId, now),
  )
}

/**
 * A step report of a running command (POD-8017): its record's `stage`. Only a record of the
 * reporting machine that runs and is at another step moves, with one change-log row; anything
 * else changes nothing. A command no record asked for is not looked up.
 */
export async function commandProgressed(
  store: SessionStore,
  machineId: MachineId,
  commandId: string,
  stage: string,
  percent?: number,
): Promise<void> {
  const effectId = effectIdOfCommand(commandId)
  if (effectId === undefined) return
  await systemWrite(store, effectId, async (scope, now) =>
    store.effects.stageCommand(scope, effectId, machineId, stage, now, percent),
  )
}

/** How a record ends: its status and what it says. */
export interface RecordEnd {
  readonly status: EffectStatus
  readonly settlement: EffectSettlement
}

const withResult = (result: unknown): EffectSettlement => (result === undefined ? {} : { result })

/** A failure whose code is a reason name, with its declared text ("the machine" for its name). */
const ended = (
  status: EffectStatus,
  view: AnyCommandStatus,
  code: string,
  fallback: string,
  result?: unknown,
): RecordEnd => ({
  status,
  settlement: {
    error: { code, message: commandReasonText(view, code) ?? fallback },
    ...withResult(result),
  },
})

/**
 * How a command's end ends its record (design POD-8010 Q2, Q8):
 * - `succeeded`: `succeeded` with the result; or `failed` with the reason the kind's `shortfall`
 *   names, its text, and the result kept;
 * - `failed`: the reason as the code when it is a declared name; else the code `failed` with
 *   the reason as the text; the result kept;
 * - `skipped`: the kind's `skipped` (default `cancelled`, code `skipped`);
 * - `cancelled`; `expired` (`start-by-passed`); `unknown` with its reason.
 * `undefined` for a state that has not ended.
 */
export function recordEndOf(
  view: AnyCommandStatus,
  command: Pick<MachineCommandView, 'state' | 'reason' | 'result'>,
  machineName?: string,
): RecordEnd | undefined {
  switch (command.state) {
    case 'succeeded': {
      let shortfall: string | undefined
      try {
        shortfall = view.shortfall?.(command.result)
      } catch {
        // A result of another shape is no shortfall the kind can name: it succeeded.
        shortfall = undefined
      }
      if (shortfall !== undefined) {
        const end = ended('failed', view, shortfall, shortfall, command.result)
        if (view.failed === undefined) return end
        return {
          ...end,
          settlement: {
            ...end.settlement,
            error: {
              code: shortfall,
              message: withMachine(
                view.failed(commandReasonText(view, shortfall, machineName) ?? shortfall),
                machineName,
              ),
            },
          },
        }
      }
      return { status: 'succeeded', settlement: withResult(command.result) }
    }
    case 'failed': {
      const reason = command.reason ?? 'failed'
      const declared = commandReasonText(view, reason, machineName)
      if (view.failed !== undefined) {
        return {
          status: 'failed',
          settlement: {
            error: {
              code: declared === undefined ? 'failed' : reason,
              message: withMachine(view.failed(declared ?? reason), machineName),
            },
            ...withResult(command.result),
          },
        }
      }
      // The result is kept: a kind's failure can carry what the person needs (a save's conflict
      // carries the file's base, a refusal its detail; POD-8060).
      if (commandReasonText(view, reason) !== undefined)
        return ended('failed', view, reason, reason, command.result)
      return {
        status: 'failed',
        settlement: { error: { code: 'failed', message: reason }, ...withResult(command.result) },
      }
    }
    case 'skipped':
      return view.skipped === 'succeeded'
        ? { status: 'succeeded', settlement: withResult(command.result) }
        : ended('cancelled', view, 'skipped', 'The machine skipped it.')
    case 'cancelled':
      return { status: 'cancelled', settlement: {} }
    case 'expired':
      return ended('expired', view, 'start-by-passed', 'It was not started in time.')
    case 'unknown': {
      const reason = command.reason ?? 'unknown'
      if (view.unknown !== undefined) {
        return {
          status: 'unknown',
          settlement: { error: { code: reason, message: withMachine(view.unknown, machineName) } },
        }
      }
      return ended('unknown', view, reason, reason)
    }
    default:
      return undefined
  }
}

/** The command ended: its record ends with it, before the kind's own handlers run. */
export async function commandEnded(
  store: SessionStore,
  kind: ServerCommandKind | undefined,
  command: MachineCommandView,
  machineName?: string,
): Promise<void> {
  const status = kind?.status
  if (status === undefined) return
  const target = status.about(command.body, command.machineId)
  if (target === undefined) return
  const end = recordEndOf(status.view, command, machineName)
  if (end === undefined) return
  if (status.record === 'on-trouble') {
    if (end.status !== 'failed' && end.status !== 'unknown') {
      // Only a success clears earlier trouble. A wake or a skipped park did not end it.
      if (end.status === 'succeeded' && status.supersede) {
        await systemWrite(store, command.id, async (scope, now) =>
          store.effects.supersedeEnded(scope, command.kind, target, '', now),
        )
      }
      return
    }
    const effectId = mintCommandEffectId()
    const trouble = { status: end.status, settlement: end.settlement }
    await systemWrite(store, effectId, async (scope, now) => {
      await store.effects.insertEndedCommand(
        scope,
        {
          id: effectId,
          kind: command.kind,
          target,
          input: command.body,
          machineId: command.machineId,
          createdBy: command.onBehalfOf,
          actor: command.onBehalfOf,
          deadlineAt: undefined,
        },
        trouble,
        now,
      )
      if (status.supersede) {
        await store.effects.supersedeEnded(scope, command.kind, target, effectId, now)
      }
    })
    return
  }
  const effectId = effectIdOfCommand(command.id)
  if (effectId === undefined) return
  const own = await ownEndOf(store, status.view, command, effectId, machineName)
  const settled = own ?? end
  await systemWrite(store, effectId, async (scope, now) =>
    store.effects.settle(scope, effectId, settled.status, settled.settlement, now),
  )
}

/**
 * The end a kind reads itself ({@link AnyCommandStatus.outcome}, POD-8016), from the command
 * and its record as it stands: one read of the record, only for a kind that declares it.
 * `undefined`: the default mapping.
 */
async function ownEndOf(
  store: SessionStore,
  view: AnyCommandStatus,
  command: MachineCommandView,
  effectId: string,
  machineName: string | undefined,
): Promise<RecordEnd | undefined> {
  if (view.outcome === undefined) return undefined
  const record = await store.effects.get(effectId)
  if (record === undefined) return undefined
  let own: ReturnType<NonNullable<AnyCommandStatus['outcome']>>
  try {
    own = view.outcome(command, record, machineName)
  } catch {
    // A result of another shape is the kind's to read; the default mapping answers it.
    own = undefined
  }
  if (own === undefined) return undefined
  return {
    status: own.status,
    settlement: {
      ...(own.error === undefined ? {} : { error: own.error }),
      ...withResult(own.result),
    },
  }
}
