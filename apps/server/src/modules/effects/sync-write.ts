/**
 * THE EFFECT COMMANDS ON THE SYNC WRITE ENTRY POINT (ADR 12 D2, D5 E2; POD-6357).
 *
 * `effects.create`, `effects.cancel` and `effects.dismiss` (contracts in
 * `@podium/commands` `effects/contracts.ts`). The entry point runs every common
 * step; this file supplies, per command, the target and the write:
 *
 *  - TARGET: the kind's own check on what the effect acts on, from rows (`kinds.ts`). For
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
 *
 * A REQUEST THAT CARRIES BYTES (POD-8060): a kind whose request declares
 * `stage` has its files stored in the workspace's file storage BEFORE the unit
 * of work (the entry point's `beforeWrite` step, which a receipt replay skips),
 * never inside it; `build` receives them, and the creation names them. A create
 * that is refused or rolls back deletes them again (best effort; the orphan
 * audit removes what is left). A cancel under the rule `abandon` of a command
 * the machine already has, while the machine is offline, is "Stop waiting": the
 * record ends `unknown`, `abandoned`, in the unit of work.
 */

import type { BlobStore } from '@podium/blob-store'
import {
  type EffectsCancelInput,
  type EffectsCreateInput,
  type EffectsDismissInput,
  effectsCancelContract,
  effectsCreateContract,
  effectsDismissContract,
} from '@podium/commands'
import type { EffectTarget } from '@podium/model'
import type { SyncSubmitRefusal } from '@podium/protocol'
import { ABANDONED_REASON, commandReasonText } from '@podium/protocol/command-status'
import type { MachineCommandKind } from '@podium/protocol/daemon'
import type { WriteScope } from '@podium/sync'
import type { ApiServices } from '../../api-services'
import { attributionOf, type CommandPrincipal, onBehalfOfUser } from '../../command-principal'
import type { SessionStore } from '../../store'
import type { EffectRow, EffectsRepository } from '../../store/effects'
import { isSupportPrincipal, supportMayRunMachineCommand } from '../../support-access'
import type { UploadBytes } from '../files/stored-bytes'
import {
  abandonMachineCommand,
  cancelMachineCommand,
  commandIdOfEffect,
  createMachineCommand,
  discardStagedFiles,
  getMachineCommand,
  insertAnsweredRecord,
  isAnswered,
  isRefusal,
  type MachineCommandKinds,
  MachineCommandRefusedError,
  machineCommandKinds,
  type ServerCommandStatus,
  type StagedFile,
  stageCommandFile,
} from '../machine-commands'
import { SyncWriteRefused } from '../sync-write/entry'
import type {
  SyncTargetContext,
  SyncWriteContext,
  SyncWriteRegistry,
  SyncWriteTarget,
} from '../sync-write/registry'
import { type EffectKindContext, type EffectKinds, effectDeadlineAt } from './kinds'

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
  /**
   * The effect kinds' request halves (POD-8161): the static table (`kind-table.ts`) in every
   * process, or a test's own. No executor is asked anything here.
   */
  readonly effectKinds: EffectKinds
  /** What a kind's request half reads, built when first asked (the services wire it last). */
  readonly kindContext: () => EffectKindContext
  readonly now: () => number
  /** The workspace's store: a machine command's record is created and cancelled with it. */
  readonly store: SessionStore
  /** The workspace's api services, read when built (the services wire this family first). */
  readonly services: () => ApiServices
  /** The machine command kinds; default the server's own. */
  readonly kinds?: MachineCommandKinds
  /** The workspace's file storage: a request's staged command files (POD-8060). */
  readonly files?: BlobStore
  readonly uploadBytes?: UploadBytes
}

/**
 * The files a create's `stage` stored before its unit of work, by its parsed input: the entry
 * point hands the same input object to `beforeWrite`, `handle` and `rolledBack`.
 */
const stagedByInput = new WeakMap<object, Readonly<Record<string, StagedFile>>>()

/** The parsed client input of a kind's request, or a refusal. */
function parseRequestInput(
  status: ServerCommandStatus<unknown>,
  input: EffectsCreateInput,
): { ok: true; data: unknown } | { ok: false; refusal: SyncWriteRefused } {
  const request = status.request
  if (request === undefined) {
    return { ok: false, refusal: new SyncWriteRefused({ kind: 'unauthorized' }) }
  }
  const parsed = request.input.safeParse(input.input)
  if (parsed.success) return { ok: true, data: parsed.data }
  return {
    ok: false,
    refusal: new SyncWriteRefused({
      kind: 'invalid',
      details: [...new Set(parsed.error.issues.map((issue) => ['input', ...issue.path].join('.')))],
    }),
  }
}

/**
 * The `beforeWrite` step of a create whose request stages bytes: store them, outside any unit
 * of work, and keep what was stored for the handler.
 */
function stageStep(
  deps: EffectCommandDeps,
  input: EffectsCreateInput,
  memberStarted: boolean,
): (() => Promise<undefined>) | undefined {
  if (deps.effectKinds.get(input.kind) !== undefined) return undefined
  const status = statusOf(deps, input.kind)
  if (status?.request?.stage === undefined) return undefined
  return async () => {
    const parsed = parseRequestInput(status, input)
    if (!parsed.ok) throw parsed.refusal
    const bytes = status.request?.stage?.(parsed.data) ?? {}
    // A refusal names its kind; a file's value is bytes, never a string.
    if (typeof (bytes as { kind?: unknown }).kind === 'string') {
      throw new SyncWriteRefused(bytes as SyncSubmitRefusal)
    }
    const files = deps.files
    if (files === undefined) throw new Error(`effects: no file storage to stage ${input.kind}`)
    const staged: Record<string, StagedFile> = {}
    try {
      for (const [name, data] of Object.entries(bytes as Readonly<Record<string, Uint8Array>>)) {
        staged[name] = await stageCommandFile(
          deps.store,
          files,
          data,
          deps.uploadBytes,
          memberStarted,
        )
      }
    } catch (error) {
      await discardStagedFiles(files, staged, deps.uploadBytes)
      throw error
    }
    stagedByInput.set(input, staged)
    return undefined
  }
}

/** The status of a machine command kind, when the kind has one. */
const statusOf = (
  deps: Pick<EffectCommandDeps, 'kinds'>,
  kind: string,
): ServerCommandStatus<unknown> | undefined =>
  (deps.kinds ?? machineCommandKinds).get(kind)?.status as ServerCommandStatus<unknown> | undefined

/**
 * Who may act on a machine command's record (POD-8015): its kind's request check on the
 * record's target, or the status's existing-record check for a server-ordered command.
 */
async function commandRecordTarget(
  deps: Pick<EffectCommandDeps, 'kinds' | 'store' | 'services'>,
  row: Pick<EffectRow, 'kind' | 'target'>,
  principal: CommandPrincipal,
): Promise<SyncWriteTarget> {
  const status = statusOf(deps, row.kind)
  const allowed = status?.allowed ?? status?.request?.allowed
  return allowed === undefined
    ? undefined
    : await allowed(row.target, principal, requestContext(deps))
}

/**
 * What a kind's request reads with: the store and the api services. `services` stays a getter,
 * read when a check reads it (the services are composed after this family is registered). Never
 * spread the result, which would read the getter; pass what else the build takes as `extra`.
 */
const requestContext = <T extends object = object>(
  deps: Pick<EffectCommandDeps, 'store' | 'services'>,
  extra?: T,
) => ({
  ...(extra as T),
  store: deps.store,
  get services() {
    return deps.services()
  },
})

/**
 * What the kind decides about the caller and an existing record's target: the cancel, the
 * dismiss and the wait (`effects.wait`) ask it alike. `undefined` refuses, for a record the
 * caller may not act on and for one that does not exist alike.
 */
export async function effectRecordTarget(
  deps: Pick<
    EffectCommandDeps,
    'repo' | 'effectKinds' | 'kindContext' | 'kinds' | 'store' | 'services'
  >,
  row: EffectRow | undefined,
  principal: CommandPrincipal,
): Promise<SyncWriteTarget> {
  if (row === undefined || row.deletedAt !== undefined) return undefined
  if (row.machineId !== undefined) return await commandRecordTarget(deps, row, principal)
  const kind = deps.effectKinds.get(row.kind)
  if (kind === undefined) return undefined
  if (kind.onRecord !== undefined) return await kind.onRecord(row, principal, deps.kindContext())
  return await kind.target(row.target, principal, deps.kindContext())
}

/** What the kind decides about the caller and this record's target. */
async function recordTarget(
  deps: EffectCommandDeps,
  id: string,
  ctx: SyncTargetContext,
): Promise<SyncWriteTarget> {
  return await effectRecordTarget(deps, await deps.repo.get(id), ctx.principal)
}

const sameTarget = (a: EffectTarget | undefined, b: EffectTarget): boolean =>
  a !== undefined && a.kind === b.kind && a.id === b.id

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
  const parsed = parseRequestInput(status, input)
  if (!parsed.ok) throw parsed.refusal
  if ((await deps.repo.get(input.id)) !== undefined) {
    throw new SyncWriteRefused({ kind: 'conflict' })
  }
  // A request that stages bytes stored them before this unit (`stageStep`).
  const staged = stagedByInput.get(input) ?? {}
  if (request.stage !== undefined && !stagedByInput.has(input)) {
    throw new Error(`effects: the files of ${input.kind} were not staged before its unit of work`)
  }
  const built = await request.build(
    parsed.data,
    input.target,
    ctx.principal,
    requestContext(deps, { staged, writer: ctx.ledger, now: deps.now() }),
  )
  if (isRefusal(built)) throw new SyncWriteRefused(built)
  const onBehalfOf = onBehalfOfUser(ctx.principal)
  if (isAnswered(built)) {
    // Answered without its machine (POD-8065): the record ends at once, and no command exists.
    return resultOf(
      await insertAnsweredRecord(
        deps.store,
        status,
        {
          effectId: input.id,
          kind: input.kind,
          machineId: built.machineId,
          target: input.target,
          input: parsed.data,
          onBehalfOf,
          actor: attributionOf(ctx.principal).actor,
        },
        built.answered,
        deps.now(),
        ctx.ledger,
      ),
    )
  }
  // The command is about what the person named: a build for another target is a fault.
  if (!sameTarget(status.about(built.body, built.machineId), input.target)) {
    throw new SyncWriteRefused({ kind: 'invalid', details: ['target'] })
  }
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
        ...(Object.keys(staged).length === 0 ? {} : { files: staged }),
      },
      {
        ...(deps.kinds === undefined ? {} : { kinds: deps.kinds }),
        now: deps.now(),
        record: {
          writer: ctx.ledger,
          actor: attributionOf(ctx.principal).actor,
          ...(built.recordResult === undefined ? {} : { result: built.recordResult }),
        },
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
  if (rule === 'abandon') {
    const abandoned = await abandonCommandRecord(deps, row)
    if (abandoned !== undefined) return abandoned
  }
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

/**
 * THE RULE `abandon` (POD-8060), for a command its machine already has. While the machine is
 * offline (its saved availability: an api process holds no link), the cancel is "Stop waiting":
 * the command and its record end `unknown`, `abandoned`, in this unit of work, its files go, and
 * the cancel still reaches the machine at its next connect. While the machine is online it is
 * refused: the machine is doing it now. `undefined`: the machine does not have it yet, and the
 * cancel is the ordinary one.
 */
async function abandonCommandRecord(
  deps: EffectCommandDeps,
  row: EffectRow,
): Promise<EffectCommandResult | undefined> {
  const id = commandIdOfEffect(row.id)
  const command = await getMachineCommand(deps.store, id)
  if (command === undefined || !command.handedOver) return undefined
  const machine = await deps.store.machines.getMachine(command.machineId)
  if (machine?.availability?.daemon !== false) {
    throw new SyncWriteRefused({
      kind: 'conflict',
      message: 'The machine has it now, so it can no longer be cancelled.',
    })
  }
  await abandonMachineCommand(deps.store, id, ABANDONED_REASON, {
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
    // An outside assistant asks for work on its own tasks (POD-9275): only the kinds below,
    // whose target check runs the connection's guard. Every other kind refuses it.
    servesConnections: true,
    target: async (input: EffectsCreateInput, ctx) => {
      const kind = deps.effectKinds.get(input.kind)
      const serves = (kind ?? statusOf(deps, input.kind)?.request)?.servesConnections
      if (ctx.principal.kind === 'connection' && serves !== true) return undefined
      if (kind === undefined) {
        // A machine command a person may ask for (POD-8015); any other kind refuses alike.
        const request = statusOf(deps, input.kind)?.request
        // A support member runs nothing on a machine (POD-8549): its kind's rule says so.
        if (isSupportPrincipal(ctx.principal) && !supportMayRunMachineCommand(input.kind)) {
          return undefined
        }
        return request === undefined
          ? undefined
          : await request.allowed(input.target, ctx.principal, requestContext(deps))
      }
      return await kind.target(input.target, ctx.principal, deps.kindContext())
    },
    // A request that carries bytes stores them before the unit of work (POD-8060).
    beforeWrite: (ctx, input: EffectsCreateInput) =>
      stageStep(deps, input, ctx.principal.kind === 'user'),
    // A create that did not commit leaves nothing it staged behind (best effort).
    rolledBack: async (_ctx, input: EffectsCreateInput) => {
      const staged = stagedByInput.get(input)
      stagedByInput.delete(input)
      if (staged !== undefined && deps.files !== undefined) {
        await discardStagedFiles(deps.files, staged, deps.uploadBytes)
      }
    },
    handle: async (ctx, input: EffectsCreateInput): Promise<EffectCommandResult> => {
      const status = statusOf(deps, input.kind)
      const kind = deps.effectKinds.get(input.kind)
      if (kind === undefined && status !== undefined) {
        return await createCommandRecord(deps, ctx, input, status)
      }
      // The target step found it; the table does not lose a kind in between.
      if (kind === undefined) throw new SyncWriteRefused({ kind: 'unauthorized' })
      const parsed = kind.input.safeParse(input.input)
      if (!parsed.success) {
        throw new SyncWriteRefused({
          kind: 'invalid',
          details: [
            ...new Set(parsed.error.issues.map((issue) => ['input', ...issue.path].join('.'))),
          ],
        })
      }
      const refusal = await kind.admit?.(
        parsed.data,
        input.target,
        ctx.principal,
        deps.kindContext(),
      )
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
            deadlineAt: effectDeadlineAt(now, input.deadlineMs ?? kind.deadlineMs),
            createdBy: onBehalfOfUser(ctx.principal),
            actor: attributionOf(ctx.principal).actor,
            scopeConfirmed: ctx.confirmed,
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
      // A kind that answers a cancel itself (an approved machine operation, POD-8076).
      const own = record === undefined ? undefined : deps.effectKinds.get(record.kind)?.cancel
      if (record !== undefined && own !== undefined) {
        const answered = await own(ctx, record, deps.kindContext())
        if (answered !== undefined) return resultOf(answered)
      }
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
