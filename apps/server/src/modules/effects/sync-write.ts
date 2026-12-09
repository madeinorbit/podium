/**
 * THE EFFECT COMMANDS ON THE SYNC WRITE ENTRY POINT (ADR 12 D2, D5 E2; POD-6357).
 *
 * `effects.create`, `effects.cancel` and `effects.dismiss` (contracts in
 * `@podium/commands` `effects/contracts.ts`). The entry point runs every common
 * step; this file supplies, per command, the target and the write:
 *
 *  - TARGET: the executor kind's own live check on what the effect acts on. For
 *    cancel and dismiss it is asked again of the stored record's target, so
 *    whoever may ask for the effect may also call it off. A kind this server does
 *    not serve, and a record the caller cannot see, refuse alike (no oracle).
 *  - WRITE: inside the entry point's unit of work. A create never overwrites an
 *    id (ADR 12 D4); the same envelope again is the entry point's replay. Its
 *    input is parsed with the kind's schema, and a bad one is `invalid`.
 *
 * No effect runs here. The record commits `pending`, and the runner's trigger
 * picks it up after the commit.
 *
 * A MACHINE COMMAND'S RECORD (POD-8015). A kind with a command status and no
 * executor is asked for through the same create when its status has a
 * `request`: the record and its machine command are stored in the unit of work
 * (`createMachineCommand`), with the client's effect id. A cancel of such a
 * record follows the declaration's cancel rule: it is flagged and its command
 * cancelled in the unit of work; a command never handed over ends at once, and
 * its record with it. Its target check, for create, cancel, dismiss and the
 * wait, is the request's `allowed`.
 */

import {
  type EffectsCancelInput,
  type EffectsCreateInput,
  type EffectsDismissInput,
  effectsCancelContract,
  effectsCreateContract,
  effectsDismissContract,
} from '@podium/commands'
import type { EffectTarget } from '@podium/model'
import { commandReasonText } from '@podium/protocol/command-status'
import type { MachineCommandKind } from '@podium/protocol/daemon'
import type { WriteScope } from '@podium/sync'
import { attributionOf, type CommandPrincipal, onBehalfOfUser } from '../../command-principal'
import type { RegistryModules } from '../../relay'
import type { SessionStore } from '../../store'
import type { EffectRow, EffectsRepository } from '../../store/effects'
import {
  cancelMachineCommand,
  commandIdOfEffect,
  createMachineCommand,
  isRefusal,
  type MachineCommandKinds,
  MachineCommandRefusedError,
  machineCommandKinds,
  type ServerCommandStatus,
} from '../machine-commands'
import { SyncWriteRefused } from '../sync-write/entry'
import type {
  SyncTargetContext,
  SyncWriteContext,
  SyncWriteRegistry,
  SyncWriteTarget,
} from '../sync-write/registry'
import { type EffectExecutorRegistry, effectDeadlineAt } from './registry'

export type EffectCommandRepository = Pick<
  EffectsRepository,
  'get' | 'insert' | 'requestCancel' | 'flagCancelCommand' | 'tombstone'
>

/** What a reply carries: never the input, which may hold content (a file's text)
 *  and is stored in the dedup ledger with the result. */
export interface EffectCommandResult {
  readonly id: string
  readonly status: EffectRow['status']
  readonly cancelRequested: boolean
}

const resultOf = (row: EffectRow): EffectCommandResult => ({
  id: row.id,
  status: row.status,
  cancelRequested: row.cancelRequested,
})

export interface EffectCommandDeps {
  readonly repo: EffectCommandRepository
  readonly executors: EffectExecutorRegistry
  readonly now: () => number
  /** The workspace's store: a machine command's record is created and cancelled with it. */
  readonly store: SessionStore
  /** The workspace's composed modules: a request's permission check reads them. */
  readonly modules: () => RegistryModules
  /** The machine command kinds; default the server's own. */
  readonly kinds?: MachineCommandKinds
}

/** The status of a machine command kind, when the kind has one. */
const statusOf = (
  deps: Pick<EffectCommandDeps, 'kinds'>,
  kind: string,
): ServerCommandStatus<unknown> | undefined =>
  (deps.kinds ?? machineCommandKinds).get(kind)?.status as ServerCommandStatus<unknown> | undefined

/**
 * Who may act on a machine command's record (POD-8015): its kind's request check on the
 * record's target. A kind no person may ask for has none yet, and refuses.
 */
async function commandRecordTarget(
  deps: Pick<EffectCommandDeps, 'kinds' | 'store' | 'modules'>,
  row: Pick<EffectRow, 'kind' | 'target'>,
  principal: CommandPrincipal,
): Promise<SyncWriteTarget> {
  const request = statusOf(deps, row.kind)?.request
  return request === undefined
    ? undefined
    : await request.allowed(row.target, principal, requestContext(deps))
}

const requestContext = (deps: Pick<EffectCommandDeps, 'store' | 'modules'>) => ({
  store: deps.store,
  modules: deps.modules(),
})

/**
 * What the kind decides about the caller and an existing record's target: the cancel, the
 * dismiss and the wait (`effects.wait`) ask it alike. `undefined` refuses, for a record the
 * caller may not act on and for one that does not exist alike.
 */
export async function effectRecordTarget(
  deps: Pick<EffectCommandDeps, 'repo' | 'executors' | 'kinds' | 'store' | 'modules'>,
  row: EffectRow | undefined,
  principal: CommandPrincipal,
): Promise<SyncWriteTarget> {
  if (row === undefined || row.deletedAt !== undefined) return undefined
  if (row.machineId !== undefined) return await commandRecordTarget(deps, row, principal)
  const executor = deps.executors.get(row.kind)
  if (executor === undefined) return undefined
  if (executor.onRecord !== undefined) return await executor.onRecord(row, principal)
  return await executor.target(row.target, principal)
}

/** What the kind decides about the caller and this record's target. */
async function recordTarget(
  deps: EffectCommandDeps,
  id: string,
  ctx: SyncTargetContext,
): Promise<SyncWriteTarget> {
  return await effectRecordTarget(deps, await deps.repo.get(id), ctx.principal)
}

const sameTarget = (a: EffectTarget, b: EffectTarget): boolean => a.kind === b.kind && a.id === b.id

/** A refusal's text for a person: the reason's text when it is a name, else the message. */
const refusalText = (status: ServerCommandStatus<unknown>, error: MachineCommandRefusedError) =>
  commandReasonText(status.view, error.refusal) ?? error.message

/**
 * A person's ask for a machine command (POD-8015): the kind's request builds the command for
 * the target, and the record and the command are stored in this unit of work, the record with
 * the client's id and the command's own writer. A refusal of the build or of the creation is
 * the create's answer, and neither row is written.
 */
async function createCommandRecord(
  deps: EffectCommandDeps,
  ctx: SyncWriteContext,
  input: EffectsCreateInput,
  status: ServerCommandStatus<unknown>,
): Promise<EffectCommandResult> {
  const request = status.request
  // The target step found it; a kind does not lose its request in between.
  if (request === undefined) throw new SyncWriteRefused({ kind: 'unauthorized' })
  const parsed = request.input.safeParse(input.input)
  if (!parsed.success) {
    throw new SyncWriteRefused({
      kind: 'invalid',
      details: [...new Set(parsed.error.issues.map((issue) => ['input', ...issue.path].join('.')))],
    })
  }
  if ((await deps.repo.get(input.id)) !== undefined) {
    throw new SyncWriteRefused({ kind: 'conflict' })
  }
  const built = await request.build(parsed.data, input.target, ctx.principal, requestContext(deps))
  if (isRefusal(built)) throw new SyncWriteRefused(built)
  // The command is about what the person named: a build for another target is a fault.
  if (!sameTarget(status.about(built.body), input.target)) {
    throw new SyncWriteRefused({ kind: 'invalid', details: ['target'] })
  }
  const onBehalfOf = onBehalfOfUser(ctx.principal)
  try {
    await createMachineCommand(
      deps.store,
      {
        effectId: input.id,
        // A status was found for it, so it is a declared machine command kind.
        kind: input.kind as MachineCommandKind,
        machineId: built.machineId,
        partition: built.partition,
        body: built.body,
        ...(onBehalfOf === null ? {} : { onBehalfOf }),
        ...(built.startBy === undefined ? {} : { startBy: built.startBy }),
        ...(built.runIf === undefined ? {} : { runIf: built.runIf }),
      },
      {
        ...(deps.kinds === undefined ? {} : { kinds: deps.kinds }),
        now: deps.now(),
        record: { writer: ctx.ledger, actor: attributionOf(ctx.principal).actor },
      },
    )
  } catch (error) {
    if (!(error instanceof MachineCommandRefusedError)) throw error
    throw new SyncWriteRefused(
      { kind: 'conflict', message: refusalText(status, error) },
      { cause: error },
    )
  }
  const row = await deps.repo.get(input.id)
  if (row === undefined) throw new Error(`effects: the record ${input.id} was not written`)
  return resultOf(row)
}

/**
 * A cancel of a machine command's record (POD-8015): the declaration's rule decides whether it
 * may be cancelled now; then the record is flagged and its command cancelled in this unit of
 * work. A command never handed over ends `cancelled` at once, and its record with it.
 */
async function cancelCommandRecord(
  deps: EffectCommandDeps,
  ctx: SyncWriteContext,
  row: EffectRow,
): Promise<EffectCommandResult> {
  const rule = statusOf(deps, row.kind)?.view.cancel ?? 'never'
  const ended = row.status !== 'pending' && row.status !== 'running'
  if (ended || row.cancelRequested) return resultOf(row)
  if (rule === 'never' || (rule === 'before-start' && row.status === 'running')) {
    throw new SyncWriteRefused({
      kind: 'conflict',
      message:
        rule === 'never'
          ? 'This cannot be cancelled.'
          : 'It has started on the machine, so it can no longer be cancelled.',
    })
  }
  await ctx.ledger.commit({
    write: async (scope) => await deps.repo.flagCancelCommand(scope, row.id, deps.now()),
  })
  await cancelMachineCommand(deps.store, commandIdOfEffect(row.id), {
    ...(deps.kinds === undefined ? {} : { kinds: deps.kinds }),
    now: deps.now(),
  })
  const now = await deps.repo.get(row.id)
  if (now === undefined) throw new SyncWriteRefused({ kind: 'target-not-found' })
  return resultOf(now)
}

export function registerEffectCommands(registry: SyncWriteRegistry, deps: EffectCommandDeps): void {
  registry.register({
    contract: effectsCreateContract,
    target: async (input: EffectsCreateInput, ctx) => {
      const executor = deps.executors.get(input.kind)
      if (executor === undefined) {
        // A machine command a person may ask for (POD-8015); any other kind refuses alike.
        const request = statusOf(deps, input.kind)?.request
        return request === undefined
          ? undefined
          : await request.allowed(input.target, ctx.principal, requestContext(deps))
      }
      return await executor.target(input.target, ctx.principal)
    },
    handle: async (ctx, input: EffectsCreateInput): Promise<EffectCommandResult> => {
      const status = statusOf(deps, input.kind)
      if (deps.executors.get(input.kind) === undefined && status !== undefined) {
        return await createCommandRecord(deps, ctx, input, status)
      }
      const executor = deps.executors.get(input.kind)
      // The target step found it; a registry does not lose a kind in between.
      if (executor === undefined) throw new SyncWriteRefused({ kind: 'unauthorized' })
      const parsed = executor.input.safeParse(input.input)
      if (!parsed.success) {
        throw new SyncWriteRefused({
          kind: 'invalid',
          details: [
            ...new Set(parsed.error.issues.map((issue) => ['input', ...issue.path].join('.'))),
          ],
        })
      }
      const refusal = await executor.admit?.(parsed.data, input.target, ctx.principal)
      if (refusal !== undefined) throw new SyncWriteRefused(refusal)
      if ((await deps.repo.get(input.id)) !== undefined) {
        throw new SyncWriteRefused({ kind: 'conflict' })
      }
      const now = deps.now()
      const insert = async (scope: WriteScope) =>
        await deps.repo.insert(
          scope,
          {
            id: input.id,
            kind: input.kind,
            target: input.target,
            input: parsed.data,
            deadlineAt: effectDeadlineAt(now, input.deadlineMs ?? executor.deadlineMs),
            createdBy: onBehalfOfUser(ctx.principal),
            actor: attributionOf(ctx.principal).actor,
          },
          now,
        )
      // One commit on the command's writer; the effects table's capture appends
      // the record's feed change in it (ADR 12 D9).
      const row = (await ctx.ledger.commit({ write: insert })).result
      return resultOf(row)
    },
  })

  registry.register({
    contract: effectsCancelContract,
    target: async (input: EffectsCancelInput, ctx) => await recordTarget(deps, input.id, ctx),
    handle: async (ctx, input: EffectsCancelInput): Promise<EffectCommandResult> => {
      const record = await deps.repo.get(input.id)
      if (record?.machineId !== undefined) return await cancelCommandRecord(deps, ctx, record)
      // Already ended, or already asked: nothing to change, and that is not a refusal.
      const asked = await ctx.ledger.commit({
        write: async (scope) => await deps.repo.requestCancel(scope, input.id, deps.now()),
      })
      const row = asked.result ?? (await deps.repo.get(input.id))
      if (row === undefined) throw new SyncWriteRefused({ kind: 'target-not-found' })
      return resultOf(row)
    },
  })

  registry.register({
    contract: effectsDismissContract,
    target: async (input: EffectsDismissInput, ctx) => await recordTarget(deps, input.id, ctx),
    handle: async (ctx, input: EffectsDismissInput): Promise<{ dismissed: true }> => {
      const dismissed = await ctx.ledger.commit({
        write: async (scope) => await deps.repo.tombstone(scope, input.id, deps.now()),
      })
      if (dismissed.result === undefined) {
        // Still pending or running: it has to end (or be cancelled) first.
        throw new SyncWriteRefused({ kind: 'conflict' })
      }
      return { dismissed: true }
    },
  })
}
