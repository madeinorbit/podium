/**
 * AN APPROVED OPERATION ON A MACHINE IS A MACHINE COMMAND (POD-8076).
 *
 * An agent asks for `podium update`, `podium channel <target>`, `podium stop` or
 * `podium set-server <target>` with `podium approval`; its person approves it
 * (`records.effect.edit`). The decision's transaction, in whichever process serves it, moves
 * the approval record to `running` and stores the machine command that does the work
 * ({@link decideMachineOperation}): database only, no link, no effect runner, no timer. The
 * command's end settles the record ({@link settleMachineOperation}), in the transaction that
 * ended it, in whichever process ended it.
 *
 * - KINDS: one per operation (`machine.update`, `machine.channel`, `machine.stop`,
 *   `machine.set-server`), because each has its own restart rule on the daemon
 *   (`apps/daemon/src/machine-commands/machine-operations.ts`).
 * - ID: `approval:<approval id>`. The command store runs it once; a second create for one record
 *   is a broken invariant (the record's state already refuses a second decision).
 * - PARTITION: `machine:<machine id>`: operations on the machine itself run one at a time.
 * - ON BEHALF OF the member who decided (`effects.decided_by`), rechecked at the hand-over: one
 *   who may no longer use the machine ends it `access-ended`, unsent.
 * - TIME: a machine that does not take it within {@link MACHINE_OPERATION_START_BY_MS} ends it
 *   `expired` at the background worker's next expiry pass: today's offline sentence, nothing ran.
 *   After the hand-over the daemon's own limit is 300 s; a machine lost after the hand-over leaves
 *   the record `running`, read as "sent to <machine>, not confirmed" ({@link runningText}), until
 *   its next start ends the command by its restart check. Nothing here keeps a clock.
 * - WITHDRAW: before the hand-over a person's cancel ends the command `cancelled` and the record
 *   with it; after it, the cancel is refused ("already sent").
 * - OUTCOME: the record's text, the issue's activity log, and the issue's mail, always, with the
 *   line {@link POLL_NOTE}: the agent's command line may also have read it from its poll, which
 *   an api process serves and an end handler cannot know of.
 *
 * Registered at module load by an import every server role makes (`ledger-composition.ts`), so
 * the background worker's expiry, a cancel in an api process and the machine process's report
 * all find the kinds and their end handler.
 */
import { APPROVAL_EFFECT_KIND, type EffectStatus, type MachineId, type UserId } from '@podium/model'
import { ApprovalEffectInput, type ApprovalOp, describeApprovalOp } from '@podium/protocol'
import {
  MachineChannelCommandBody,
  type MachineOperationCommandResult,
  type MachineOperationKind,
  MachineSetServerCommandBody,
  MachineStopCommandBody,
  MachineUpdateCommandBody,
} from '@podium/protocol/daemon'
import type { LedgerWriter, WriteScope } from '@podium/sync'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionStore } from '../../store'
import type { EffectRow, EffectSettlement } from '../../store/effects'
import { saveSystemIssueNotice } from '../../system-notices'
import { withWriteProvenance } from '../../write-provenance'
import {
  type CommandEndedContext,
  createMachineCommand,
  defineCommandKind,
  getMachineCommand,
  MachineCommandRefusedError,
  type MachineCommandView,
  onCommandEnded,
} from '../machine-commands'

/** How long an approved operation waits for its machine to take it; then it never runs. */
export const MACHINE_OPERATION_START_BY_MS = 60_000

/** The daemon's own limit for one operation, after the hand-over (`machine-operations.ts`). */
export const MACHINE_OPERATION_LIMIT_S = 300

/** The line every outcome mail carries. */
export const POLL_NOTE = 'You may already have this outcome from your poll.'

/** Who the issue mail is from. */
export const APPROVAL_MAIL_SENDER = 'approval-broker'

const COMMAND_PREFIX = 'approval:'

/** The command an approval record's decision stored. */
export const approvalCommandId = (approvalId: string): string => `${COMMAND_PREFIX}${approvalId}`

/** The approval record a command serves, or `undefined` for any other command. */
export const approvalIdOfCommand = (commandId: string): string | undefined =>
  commandId.startsWith(COMMAND_PREFIX) ? commandId.slice(COMMAND_PREFIX.length) : undefined

/** Operations on the machine itself run one at a time. */
export const machineOperationPartition = (machineId: MachineId): string => `machine:${machineId}`

/** The approval behind an effect record, or undefined for any other record. */
export function approvalOf(row: EffectRow): ApprovalEffectInput | undefined {
  if (row.kind !== APPROVAL_EFFECT_KIND) return undefined
  const parsed = ApprovalEffectInput.safeParse(row.input)
  return parsed.success ? parsed.data : undefined
}

/** The command an op is, with its body; `undefined` for an op the server runs itself. */
export function machineOperationOf(
  op: ApprovalOp,
): { readonly kind: MachineOperationKind; readonly body: unknown } | undefined {
  switch (op.kind) {
    case 'update':
      return { kind: 'machine.update', body: {} }
    case 'channel':
      return { kind: 'machine.channel', body: { target: op.target } }
    case 'stop':
      return { kind: 'machine.stop', body: {} }
    case 'set-server':
      return { kind: 'machine.set-server', body: { target: op.target } }
    case 'workflow-publish':
    case 'workflow-set-default':
    case 'automation-schedule':
      return undefined
  }
}

/** An approval record whose work its machine command does: approved, and an op of a machine. */
export function settledByMachineCommand(row: EffectRow): boolean {
  const approval = approvalOf(row)
  return (
    approval !== undefined &&
    row.decision === 'approve' &&
    machineOperationOf(approval.op) !== undefined
  )
}

/** The record's answer: what the op printed, or why it did not run. */
export interface ApprovalResult {
  readonly resultText: string
}

const offline = (name: string): string =>
  `machine '${name}' is offline: the operation was not sent and did not run. Ask again once it is back.`

const MAY_HAVE_RUN = 'it may or may not have run. Check before asking again.'

// ---- the decision -------------------------------------------------------------------------------

/** How a decision of a machine operation ended. */
export type MachineOperationDecision =
  | { readonly kind: 'conflict' }
  | { readonly kind: 'ordered'; readonly record: EffectRow; readonly command: MachineCommandView }
  | { readonly kind: 'refused'; readonly record: EffectRow; readonly text: string }

/**
 * APPROVE AN OPERATION ON A MACHINE, in the decision's unit of work (database only, any role):
 * the record moves to `running` with who decided, and its command is stored in the same
 * transaction. A command the store refuses (a removed machine, a full backlog) ends the record
 * `failed` with the refusal's name, in the same commit: the operation never runs. `conflict`:
 * the record was decided already, ended, or moved since the person saw it.
 */
export async function decideMachineOperation(
  store: SessionStore,
  writer: Pick<LedgerWriter, 'commit'>,
  input: {
    readonly record: EffectRow
    readonly approval: ApprovalEffectInput
    readonly revision: number
    readonly decidedBy: UserId
    readonly now: number
  },
): Promise<MachineOperationDecision> {
  const { record, approval, now } = input
  const operation = machineOperationOf(approval.op)
  if (operation === undefined) {
    throw new Error(`approval ${record.id}: ${approval.op.kind} is not an operation on a machine`)
  }
  const { result } = await writer.commit({
    write: async (scope): Promise<MachineOperationDecision> => {
      const started = await store.effects.decide(
        scope,
        record.id,
        'approve-start',
        input.revision,
        now,
        input.decidedBy,
      )
      if (started === undefined) return { kind: 'conflict' }
      try {
        const created = await createMachineCommand(
          store,
          {
            id: approvalCommandId(record.id),
            machineId: approval.machineId,
            kind: operation.kind,
            partition: machineOperationPartition(approval.machineId),
            body: operation.body,
            onBehalfOf: input.decidedBy,
            startBy: now + MACHINE_OPERATION_START_BY_MS,
          },
          { now },
        )
        // One record, one decision, one command: the record's state refused a second decision,
        // so a command that already exists is a broken invariant (POD-8058 rule 3c).
        if (!created.created) {
          throw new Error(`approval ${record.id}: its machine command exists already`)
        }
        return { kind: 'ordered', record: started, command: created.command }
      } catch (error) {
        if (!(error instanceof MachineCommandRefusedError)) throw error
        const name = await machineNameOf(store, approval.machineId)
        const text = refusalText(error, name)
        const ended = await store.effects.settle(
          scope,
          record.id,
          'failed',
          failedWith(error.refusal, text),
          now,
        )
        if (ended === undefined) throw new Error(`approval ${record.id}: could not end it`)
        return { kind: 'refused', record: ended, text }
      }
    },
  })
  if (result.kind === 'refused' && approval.issueId !== null) {
    await saveSystemIssueNotice(
      store,
      writer,
      APPROVAL_MAIL_SENDER,
      approval.issueId,
      mailBody(record.id, approval, `FAILED — ${result.text}`),
    )
  }
  return result
}

function refusalText(error: MachineCommandRefusedError, name: string): string {
  switch (error.refusal) {
    case 'machine-unknown':
      return `machine '${name}' is no longer in this workspace: the operation was not sent and did not run.`
    case 'machine-backlog-full':
    case 'partition-backlog-full':
      return `machine '${name}' has too many operations waiting: this one was not sent and did not run. Ask again later.`
    case 'workspace-rate-limited':
      return `this workspace is creating operations too fast: this one was not sent to machine '${name}' and did not run. Ask again shortly.`
    default:
      return `the operation could not be stored for machine '${name}' (${error.refusal}): it did not run.`
  }
}

// ---- reading a running record -------------------------------------------------------------------

/**
 * What a `running` approved operation says, from its command row: waiting for the machine to
 * take it, or handed over and not confirmed. `undefined` when there is no such command.
 */
export async function runningText(
  store: SessionStore,
  approval: ApprovalEffectInput,
  approvalId: string,
): Promise<string | undefined> {
  const command = await getMachineCommand(store, approvalCommandId(approvalId))
  if (command === undefined) return undefined
  const name = await machineNameOf(store, approval.machineId)
  if (!command.handedOver) {
    const startBy = (await store.machineCommands.get(command.id))?.startBy ?? null
    const by = startBy === null ? '' : ` by ${new Date(startBy).toISOString()}`
    return `approved; waiting for machine '${name}' to take it${by}, or it will not run`
  }
  if (approval.op.kind === 'set-server') {
    return `sent to machine '${name}'; the machine may now report to ${approval.op.target}; not confirmed`
  }
  return `sent to machine '${name}', not confirmed`
}

// ---- the end ------------------------------------------------------------------------------------

/** How an ended command ends its record. */
interface RecordEnd {
  readonly status: Extract<EffectStatus, 'succeeded' | 'failed' | 'cancelled' | 'unknown'>
  /** The failure code: a reason name. */
  readonly code?: string
  readonly text: string
  readonly log: 'issue.approval_succeeded' | 'issue.approval_failed' | 'issue.approval_withdrawn'
  readonly logExtra?: Record<string, unknown>
}

const resultOf = (result: unknown): Partial<MachineOperationCommandResult> | undefined =>
  result !== null && typeof result === 'object'
    ? (result as Partial<MachineOperationCommandResult>)
    : undefined

/** How a command's end reads on its record; pure, for every end state. */
export function machineOperationEnd(
  command: Pick<MachineCommandView, 'kind' | 'state' | 'reason' | 'result'>,
  machineName: string,
): RecordEnd | undefined {
  const result = resultOf(command.result)
  const output = result?.output?.trim() ?? ''
  const exit = result?.exitCode ?? null
  const extra = { exitCode: exit, ...(result?.truncated ? { truncated: true } : {}) }
  switch (command.state) {
    case 'succeeded': {
      let text = output
      if (command.kind === 'machine.stop' && result?.scheduled) {
        text = `stop scheduled on machine '${machineName}': its podium processes stop in a few seconds`
      } else if (command.kind === 'machine.update' && result?.updated === true) {
        text = output || `machine '${machineName}' updated; it restarts on the new version`
      } else if (command.kind === 'machine.update' && result?.updated === false) {
        text = output || `machine '${machineName}' is already on the current version`
      }
      return {
        status: 'succeeded',
        text: text || 'ok',
        log: 'issue.approval_succeeded',
        logExtra: {
          ...extra,
          ...(result?.updated !== undefined ? { updated: result.updated } : {}),
        },
      }
    }
    case 'failed': {
      const reason = command.reason ?? 'failed'
      const text =
        reason === 'access-ended'
          ? `the member who approved it may no longer use machine '${machineName}': the operation was not sent and did not run.`
          : reason === 'machine-deleted'
            ? `machine '${machineName}' was removed: the operation was not sent and did not run.`
            : reason === 'timed-out'
              ? `the operation did not finish on machine '${machineName}' within ${MACHINE_OPERATION_LIMIT_S} s and was stopped. ${output}`.trim()
              : reason === 'exit-nonzero'
                ? output || `exit ${exit ?? '?'}`
                : `${reason}${output ? ` — ${output}` : ''}`
      return { status: 'failed', code: reason, text, log: 'issue.approval_failed', logExtra: extra }
    }
    case 'skipped':
      return {
        status: 'failed',
        code: 'skipped',
        text: `machine '${machineName}' skipped the operation (${command.reason ?? 'no reason'}); it did not run.`,
        log: 'issue.approval_failed',
      }
    case 'expired':
      return {
        status: 'failed',
        code: 'machine-offline',
        text: offline(machineName),
        log: 'issue.approval_failed',
        logExtra: { expired: true },
      }
    case 'cancelled':
      return {
        status: 'cancelled',
        code: 'withdrawn',
        text: `withdrawn before it was sent to machine '${machineName}': it did not run`,
        log: 'issue.approval_withdrawn',
      }
    case 'unknown': {
      const reason = command.reason ?? 'unknown'
      const what =
        reason === 'not-updated'
          ? `machine '${machineName}' restarted on the version it had; it may not have run.`
          : `machine '${machineName}' lost track of the operation (${reason}); ${MAY_HAVE_RUN}`
      return {
        status: 'unknown',
        code: reason,
        text: what,
        log: 'issue.approval_failed',
        logExtra: { lostTrack: true },
      }
    }
    default:
      return undefined
  }
}

const failedWith = (code: string, text: string): EffectSettlement => ({
  error: { code, message: text },
  result: { resultText: text } satisfies ApprovalResult,
})

function settlementOf(end: RecordEnd): EffectSettlement {
  if (end.status === 'succeeded') return { result: { resultText: end.text } }
  return failedWith(end.code ?? end.status, end.text)
}

function mailBody(id: string, approval: ApprovalEffectInput, outcome: string): string {
  return `approval ${id} ("${describeApprovalOp(approval.op)}"): ${outcome}\n${POLL_NOTE}`
}

const mailOutcome = (end: RecordEnd): string => {
  const text = end.text.slice(0, 400)
  switch (end.status) {
    case 'succeeded':
      return `succeeded — ${text}`
    case 'cancelled':
      return `WITHDRAWN — ${text}`
    default:
      return `FAILED — ${text}`
  }
}

async function machineNameOf(store: SessionStore, machineId: MachineId): Promise<string> {
  return (await store.machines.getMachine(machineId))?.name ?? machineId
}

/**
 * THE END OF AN APPROVED OPERATION'S COMMAND, in the transaction that ended it (any role; database
 * only; never throws for what it can expect). A record that is gone, not an approval, or not
 * `running` any more (an end applied twice) is left as it is. Otherwise the record is settled,
 * the issue's activity log gets the outcome, and the issue gets its mail.
 */
export async function settleMachineOperation(
  command: MachineCommandView,
  ctx: CommandEndedContext,
): Promise<void> {
  const id = approvalIdOfCommand(command.id)
  if (id === undefined) return
  const { store } = ctx
  const record = await store.effects.get(id)
  const approval = record === undefined ? undefined : approvalOf(record)
  if (record === undefined || approval === undefined) return
  if (record.deletedAt !== undefined || record.status !== 'running') return
  const end = machineOperationEnd(command, await machineNameOf(store, approval.machineId))
  if (end === undefined) return
  const now = Date.now()
  // The server's own account, caused by the record: never the mutation of a client command a
  // cancel may run inside.
  await asSystemWrite(
    async () =>
      await withWriteProvenance({ causationId: id }, async () => {
        const writer = ctx.ledger.writes.system('approvals.results')
        const settled = (
          await writer.commit({
            write: async (scope: WriteScope) =>
              await store.effects.settle(scope, id, end.status, settlementOf(end), now),
          })
        ).result
        if (settled === undefined) return
        await store.events.appendEvent({
          ts: new Date(now).toISOString(),
          kind: end.log,
          subject: approval.issueId ?? 'approvals',
          payload: {
            approvalId: id,
            machineId: approval.machineId,
            sessionId: approval.sessionId,
            op: describeApprovalOp(approval.op),
            commandState: command.state,
            ...(command.reason === null ? {} : { reason: command.reason }),
            ...end.logExtra,
          },
        })
        if (approval.issueId !== null) {
          await saveSystemIssueNotice(
            store,
            ctx.ledger.writes.system('messages.server'),
            APPROVAL_MAIL_SENDER,
            approval.issueId,
            mailBody(id, approval, mailOutcome(end)),
          )
        }
      }),
  )
}

// ---- the kinds ----------------------------------------------------------------------------------

// The member who decided must still use the machine when the machine gets it (POD-8074's verb).
defineCommandKind<MachineUpdateCommandBody>({
  kind: 'machine.update',
  schema: MachineUpdateCommandBody,
  recheck: 'use',
  // The version the machine reported, at the hand-over: its restart check compares with it.
  prepare: async (command, store) => {
    const machine = await store.machines.getMachine(command.machineId)
    const body = (command.body ?? {}) as MachineUpdateCommandBody
    return machine?.appVersion ? { ...body, fromVersion: machine.appVersion } : body
  },
})
defineCommandKind<MachineChannelCommandBody>({
  kind: 'machine.channel',
  schema: MachineChannelCommandBody,
  recheck: 'use',
})
defineCommandKind<MachineStopCommandBody>({
  kind: 'machine.stop',
  schema: MachineStopCommandBody,
  recheck: 'use',
})
defineCommandKind<MachineSetServerCommandBody>({
  kind: 'machine.set-server',
  schema: MachineSetServerCommandBody,
  recheck: 'use',
})

for (const kind of [
  'machine.update',
  'machine.channel',
  'machine.stop',
  'machine.set-server',
] as const) {
  onCommandEnded(kind, settleMachineOperation)
}
