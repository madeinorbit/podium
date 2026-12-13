import { randomUUID } from 'node:crypto'
import { describeError } from '@podium/logger'
import {
  APPROVAL_EFFECT_KIND,
  AWAITING_DECISION_STAGE,
  asMachineId,
  asSessionId,
  type EffectDecision,
  type IssueId,
  type MachineId,
  type SessionId,
  type UserId,
} from '@podium/model'
import {
  ApprovalEffectInput,
  ApprovalOp,
  type ApprovalWire,
  approvalStatusOf,
  describeApprovalOp,
} from '@podium/protocol'
import type { LedgerWriter } from '@podium/sync'
import { TRPCError } from '@trpc/server'
import { attributionOf, type CommandPrincipal, onBehalfOfUser } from '../../command-principal'
import type { SessionStore } from '../../store'
import type { EffectRow, EffectsRepository } from '../../store/effects'
import { defineEffectKind } from '../effects/kinds'
import type { EffectExecutor, EffectOutcome, EffectRunContext } from '../effects/registry'
import { WRITER_NO_LONGER_ALLOWED } from '../effects/writer'
import { cancelMachineCommand, getMachineCommand } from '../machine-commands'
import { SyncWriteRefused } from '../sync-write/entry'
import { NO_TARGET, type SyncWriteContext, type SyncWriteTarget } from '../sync-write/registry'
import {
  type ApprovalResult,
  approvalCommandId,
  approvalOf,
  decideMachineOperation,
  machineOperationOf,
  POLL_NOTE,
  runningText,
  settledByMachineCommand,
} from './machine-operations'
import { type ApprovalOpPermissionDeps, isRequestPerson, mayRunApprovalOp } from './op-permission'

/**
 * Approval broker (#410) — the server half. AN APPROVAL IS AN
 * EFFECT RECORD WITH A HUMAN GATE (POD-6674, ADR 12 D5 E2).
 *
 * Agents INITIATE management ops via the issue relay (`approvals.request`,
 * gated in relay-gate.ts, session+machine bound by the relay context). The
 * request is an `effects` row of kind `approval`, written in the command's unit
 * of work: `pending`, stage `awaiting-approval`, its decision `awaiting`, no
 * deadline. It reaches every device of the people who may see it on the feed,
 * like any other effect: its person and the readers of the requesting issue
 * (or session).
 *
 * The person decides with `records.effect.edit` (`decision`, against the record
 * revision; see `modules/records/effect-record.ts`), and only they may: the
 * owner of the requesting session (POD-6284). The first decision wins, and who
 * decided is stored on the record (`decided_by`, POD-8076). A deny ends the
 * record `cancelled` in the same write. An approve:
 *
 *  - of a server-catalog op (workflow publish and default, a one-off automation)
 *    leaves it `pending` for the one effect trigger, which claims it (`running`,
 *    exactly once per record id) and runs it here, through the same doors every
 *    transport uses, and settles it at once;
 *  - of an operation on the requesting machine (update, channel, stop,
 *    set-server) moves it to `running` and stores the machine command that does
 *    it, in the decision's own transaction (`machine-operations.ts`, POD-8076).
 *    No effect runner takes part: the command's end settles the record.
 *
 * Every step is appended to the requesting issue's activity log, and every
 * outcome is mailed to the issue with the line "You may already have this
 * outcome from your poll". Nothing about a request is held in memory.
 */

/** The records an approval reads and writes. */
export type ApprovalEffectsRepository = Pick<
  EffectsRepository,
  'insert' | 'get' | 'listAwaiting' | 'decide'
>

export interface ApprovalServiceDeps {
  effects: ApprovalEffectsRepository
  /**
   * The workspace's store: an approved machine operation's command is stored with the decision,
   * and a running one is read from its command row (POD-8076).
   */
  store: SessionStore
  /** Epoch milliseconds: record times. */
  nowMs(): number
  /**
   * The requesting session's own owner (POD-6284). An approval belongs to that
   * person alone: only they decide it. Absent (unit tests that predate it) = the
   * record's own person.
   */
  sessionOwnerUserId?(sessionId: SessionId): Promise<UserId | undefined>
  /** Whether the person an approval is routed to may still act (an account
   *  disabled since the decision is refused). Absent: always. */
  personActive?(userId: UserId): Promise<boolean>
  /** The issue the requesting session is attached to (explicit or cwd-derived). */
  sessionIssueId(sessionId: SessionId): IssueId | null | Promise<IssueId | null>
  issueInfo(
    issueId: IssueId,
  ):
    | { seq: number; title: string; displayRef?: string }
    | null
    | Promise<{ seq: number; title: string; displayRef?: string } | null>
  machineName(machineId: MachineId): string | undefined | Promise<string | undefined>
  /** Append to the durable event log (renders in the issue activity feed). */
  logEvent(
    kind: string,
    issueId: IssueId | null,
    payload: Record<string, unknown>,
  ): void | Promise<void>
  /**
   * Save the outcome's fallback issue mail in the caller's transaction;
   * the message system delivers it after commit. A failed write must roll back
   * its own savepoint before notify catches it.
   */
  notifyIssue(issueId: IssueId, body: string, writer?: Pick<LedgerWriter, 'commit'>): Promise<void>
  /** Server-owned operations return a result string. null means the server does not run it. */
  executeServerOp?(op: ApprovalOp, sessionId: SessionId): string | null | Promise<string | null>
  /**
   * The operation's own permission (`op-permission.ts`): a decider must hold
   * it, checked live. Absent (unit fixtures): the request's person alone.
   */
  opPermission?: ApprovalOpPermissionDeps
  /** The principal a person acts as now, for the check when the agent asks. */
  personPrincipal?(userId: UserId): Promise<CommandPrincipal | undefined>
  /** Every active admin as they act now: who a request its owner may not run goes to. */
  activeAdmins?(): Promise<CommandPrincipal[]>
}

/** The most waiting requests one duplicate check reads. */
const AWAITING_LIMIT = 500

/**
 * The closed server catalog (POD-6415): the ops the SERVER runs after approval,
 * through the same doors every transport uses (`executeServerOp`). Every other
 * op is a machine command (`machine-operations.ts`).
 */
export const SERVER_APPROVAL_OPS: ReadonlySet<ApprovalOp['kind']> = new Set([
  'workflow-publish',
  'workflow-set-default',
  'automation-schedule',
])

export const isServerApprovalOp = (op: ApprovalOp): boolean => SERVER_APPROVAL_OPS.has(op.kind)

const MAY_HAVE_RUN =
  'The server stopped while it ran this operation; it may or may not have run. Check before asking again.'

const DENIED = 'denied by the operator'

const resultTextOf = (row: EffectRow): string | null => {
  const text = (row.result as Partial<ApprovalResult> | undefined)?.resultText
  if (typeof text === 'string') return text
  if (row.error !== undefined) return row.error.message
  return row.decision === 'deny' ? DENIED : null
}

const iso = (ms: number | undefined): string | null =>
  ms === undefined ? null : new Date(ms).toISOString()

const succeeded = (resultText: string): EffectOutcome => ({
  status: 'succeeded',
  result: { resultText } satisfies ApprovalResult,
})

const failed = (code: string, resultText: string): EffectOutcome => ({
  status: 'failed',
  error: { code, message: resultText },
  result: { resultText } satisfies ApprovalResult,
})

export class ApprovalService {
  constructor(private readonly deps: ApprovalServiceDeps) {}

  private async toWire(row: EffectRow, approval: ApprovalEffectInput): Promise<ApprovalWire> {
    const issue = approval.issueId ? await this.deps.issueInfo(approval.issueId) : null
    const machineName = await this.deps.machineName(approval.machineId)
    return {
      id: row.id,
      machineId: approval.machineId,
      ...(machineName ? { machineName } : {}),
      sessionId: approval.sessionId,
      issueId: approval.issueId,
      issueSeq: issue?.seq ?? null,
      issueTitle: issue?.title ?? null,
      ...(issue?.displayRef ? { issueDisplayRef: issue.displayRef } : {}),
      op: approval.op,
      status: approvalStatusOf(row.status, row.decision === 'awaiting' ? null : row.decision),
      createdAt: new Date(row.createdAt).toISOString(),
      decidedAt: iso(row.decision === 'deny' ? row.finishedAt : row.startedAt),
      resultText: (await this.runningTextOf(row, approval)) ?? resultTextOf(row),
    }
  }

  /** A running machine operation's text, from its command row (POD-8076). */
  private async runningTextOf(
    row: EffectRow,
    approval: ApprovalEffectInput,
  ): Promise<string | undefined> {
    if (row.status !== 'running' || !settledByMachineCommand(row)) return undefined
    return await runningText(this.deps.store, approval, row.id)
  }

  /**
   * Outcome delivery: the issue's mail, always. The agent's command line polls the record and
   * may print the outcome itself; this process cannot know whether it still polls (an api
   * process serves the poll), so the mail says it may be a second copy.
   */
  private async notify(
    id: string,
    approval: ApprovalEffectInput,
    outcome: string,
    writer?: Pick<LedgerWriter, 'commit'>,
  ): Promise<void> {
    if (!approval.issueId) return
    try {
      await this.deps.notifyIssue(
        approval.issueId,
        `approval ${id} ("${describeApprovalOp(approval.op)}"): ${outcome}\n${POLL_NOTE}`,
        writer,
      )
    } catch {}
  }

  private async log(
    id: string,
    approval: ApprovalEffectInput,
    kind: string,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    await this.deps.logEvent(kind, approval.issueId, {
      approvalId: id,
      machineId: approval.machineId,
      sessionId: approval.sessionId,
      op: describeApprovalOp(approval.op),
      ...extra,
    })
  }

  /** The person an approval is routed to: the requesting session's owner now. */
  private async personOf(row: EffectRow, approval: ApprovalEffectInput): Promise<UserId | null> {
    if (this.deps.sessionOwnerUserId === undefined) return row.createdBy
    return (await this.deps.sessionOwnerUserId(approval.sessionId)) ?? row.createdBy
  }

  /**
   * Relay entry (agent): file a request, in the `approvals.request` command's
   * unit of work (POD-6603): the record and its activity event commit together.
   * Idempotent-ish — an identical op already waiting for the same machine is
   * returned instead of duplicated, so an agent retrying doesn't stack popups.
   */
  async request(
    input: unknown,
    ctx: { readonly ledger: Pick<LedgerWriter, 'commit'>; readonly principal: CommandPrincipal },
  ): Promise<{ id: string; status: string; message: string }> {
    const raw = (input ?? {}) as Record<string, unknown>
    const op = ApprovalOp.parse(raw.op)
    // DECODE EDGE: `input` is the untyped relay payload. The guard below refuses
    // an empty value, so this brands a non-empty relay-supplied session id.
    const sessionId = asSessionId(String(raw.sessionId ?? ''))
    const machineId = asMachineId(String(raw.machineId ?? ''))
    if (!sessionId || !machineId) throw new Error('approval request lost its relay context')
    const wanted = JSON.stringify(op)
    for (const row of await this.deps.effects.listAwaiting(APPROVAL_EFFECT_KIND, AWAITING_LIMIT)) {
      const waiting = approvalOf(row)
      if (waiting?.machineId === machineId && JSON.stringify(waiting.op) === wanted) {
        return {
          id: row.id,
          status: 'pending',
          message: `already requested (${row.id}) — awaiting approval in the Podium UI`,
        }
      }
    }
    const issueId = await this.deps.sessionIssueId(sessionId)
    const approval: ApprovalEffectInput = { op, machineId, sessionId, issueId }
    const person =
      (await this.deps.sessionOwnerUserId?.(sessionId)) ?? onBehalfOfUser(ctx.principal)
    // Who it is routed to: its owner when they may run the op, else the admins
    // who may. A request nobody could decide is refused now, rather than
    // waiting forever where no one can act on it.
    const deciders = await this.decidersFor(person, approval)
    if (deciders !== undefined && deciders.length === 0) {
      throw new SyncWriteRefused({
        kind: 'unauthorized',
        message:
          `nobody can approve "${describeApprovalOp(op)}" for this session: neither its owner ` +
          'nor any admin may run that operation',
      })
    }
    const id = `apr_${randomUUID()}`
    const now = this.deps.nowMs()
    await ctx.ledger.commit({
      write: async (scope) =>
        await this.deps.effects.insert(
          scope,
          {
            id,
            kind: APPROVAL_EFFECT_KIND,
            target: issueId ? { kind: 'issue', id: issueId } : { kind: 'session', id: sessionId },
            input: approval,
            // No deadline: an approval waits for its person as long as it takes.
            deadlineAt: undefined,
            createdBy: person,
            actor: attributionOf(ctx.principal).actor,
            gated: true,
            stage: AWAITING_DECISION_STAGE,
            ...(deciders === undefined ? {} : { deciders }),
          },
          now,
        ),
    })
    await this.log(id, approval, 'issue.approval_requested')
    return {
      id,
      status: 'pending',
      message: `requested — awaiting the operator's decision in the Podium UI`,
    }
  }

  /** Read one request's state (no side effects). */
  async get(input: unknown): Promise<ApprovalWire> {
    const id = String((input as Record<string, unknown> | undefined)?.id ?? '')
    const row = id ? await this.deps.effects.get(id) : undefined
    const approval = row === undefined ? undefined : approvalOf(row)
    if (row === undefined || approval === undefined) {
      throw new TRPCError({ code: 'NOT_FOUND', message: `unknown approval request: ${id}` })
    }
    return await this.toWire(row, approval)
  }

  /** Whether `principal` may decide this record: a person, its routed-to owner. */
  /**
   * Whether `principal` may decide this record: a person who is the request's
   * own (its session's owner, or instance-scoped) AND who may run the operation
   * itself, read now (`op-permission.ts`).
   */
  async mayDecide(row: EffectRow, principal: CommandPrincipal): Promise<boolean> {
    if (principal.kind !== 'user') return false
    const approval = approvalOf(row)
    if (approval === undefined) return false
    const person = isRequestPerson(principal, await this.personOf(row, approval))
    // An admin decides any agent's request, as the operator always could, when
    // they may run its operation.
    if (!person && principal.capability.role !== 'admin') return false
    return await this.mayRun(principal, approval)
  }

  /**
   * The people a new request is routed to: its owner when they may run the op,
   * otherwise every active admin who may. `undefined`: no permission check is
   * composed (unit fixtures), so it is its creator's, as before.
   */
  private async decidersFor(
    person: UserId | null,
    approval: ApprovalEffectInput,
  ): Promise<UserId[] | undefined> {
    if (this.deps.opPermission === undefined || this.deps.personPrincipal === undefined) {
      return undefined
    }
    const owner = person === null ? undefined : await this.deps.personPrincipal(person)
    if (owner !== undefined && person !== null && (await this.mayRun(owner, approval))) {
      return [person]
    }
    const admins = (await this.deps.activeAdmins?.()) ?? []
    const allowed: UserId[] = []
    for (const admin of admins) {
      if (admin.kind === 'user' && (await this.mayRun(admin, approval))) allowed.push(admin.user)
    }
    return allowed
  }

  private async mayRun(
    principal: CommandPrincipal,
    approval: ApprovalEffectInput,
  ): Promise<boolean> {
    const deps = this.deps.opPermission
    return deps === undefined ? true : await mayRunApprovalOp(deps, principal, approval)
  }

  /**
   * A person's decision, in the `records.effect.edit` unit of work: written once,
   * against the revision it was made on, with who decided (POD-8076). Approving a
   * server-catalog op leaves the record for the trigger, which runs it after the
   * commit; approving an operation on a machine starts the record and stores its
   * machine command in this unit (`decideMachineOperation`, database only); deny
   * ends it and saves the agent's mail with the decision. A decided, ended or
   * moved record is a conflict.
   */
  async decide(
    ctx: Pick<SyncWriteContext, 'ledger' | 'principal'>,
    row: EffectRow,
    decision: EffectDecision,
    revision: number,
  ): Promise<EffectRow> {
    const approval = approvalOf(row)
    if (approval === undefined) throw new SyncWriteRefused({ kind: 'target-not-found' })
    const decidedBy = onBehalfOfUser(ctx.principal)
    const now = this.deps.nowMs()
    if (decision === 'approve' && machineOperationOf(approval.op) !== undefined) {
      // Only a person decides (`mayDecide`): a decision with no member is a broken caller.
      if (decidedBy === null) throw new SyncWriteRefused({ kind: 'unauthorized' })
      const decided = await decideMachineOperation(this.deps.store, ctx.ledger, {
        record: row,
        approval,
        revision,
        decidedBy,
        now,
      })
      if (decided.kind === 'conflict') throw new SyncWriteRefused({ kind: 'conflict' })
      await this.log(row.id, approval, 'issue.approval_approved', { decidedBy })
      if (decided.kind === 'refused') {
        await this.log(row.id, approval, 'issue.approval_failed', { refused: true })
      }
      return decided.record
    }
    const decided = (
      await ctx.ledger.commit({
        write: async (scope) =>
          await this.deps.effects.decide(scope, row.id, decision, revision, now, decidedBy),
      })
    ).result
    if (decided === undefined) throw new SyncWriteRefused({ kind: 'conflict' })
    if (decision === 'approve') {
      await this.log(row.id, approval, 'issue.approval_approved', { decidedBy })
    } else {
      await this.log(row.id, approval, 'issue.approval_denied', { decidedBy })
      await this.notify(row.id, approval, DENIED, ctx.ledger)
    }
    return decided
  }

  /**
   * A person withdraws an approved operation on a machine (`effects.cancel`, POD-8076): while
   * its command waits for the machine, the command ends `cancelled` in this unit of work, and its
   * end settles the record. Once the machine has it, the withdrawal is refused: it cannot be
   * stopped there. `undefined`: not such a record; the generic cancel answers.
   */
  async withdraw(row: EffectRow): Promise<EffectRow | undefined> {
    if (row.status !== 'running' || !settledByMachineCommand(row)) return undefined
    const approval = approvalOf(row)
    if (approval === undefined) return undefined
    const id = approvalCommandId(row.id)
    const command = await getMachineCommand(this.deps.store, id)
    if (command === undefined) return undefined
    if (command.handedOver) {
      const name = (await this.deps.machineName(approval.machineId)) ?? approval.machineId
      throw new SyncWriteRefused({
        kind: 'conflict',
        message: `already sent to machine '${name}': it can no longer be withdrawn.`,
      })
    }
    await cancelMachineCommand(this.deps.store, id, { now: this.deps.nowMs() })
    return (await this.deps.effects.get(row.id)) ?? row
  }

  /** The claimed record's run: a server-catalog op, once (the runner's claim is per record id). */
  async run(ctx: EffectRunContext<ApprovalEffectInput>): Promise<EffectOutcome> {
    const { record, input: approval } = ctx
    if (record.createdBy !== null && this.deps.personActive !== undefined) {
      if (!(await this.deps.personActive(record.createdBy))) {
        return await this.finish(
          record.id,
          approval,
          failed('not-allowed', WRITER_NO_LONGER_ALLOWED),
        )
      }
    }
    // An operation on a machine is its machine command's, never a run's (`settledByCommand`).
    if (!isServerApprovalOp(approval.op)) {
      throw new Error(`approval ${record.id}: ${approval.op.kind} is not run by the server`)
    }
    await ctx.stage('executing')
    let outcome: EffectOutcome
    try {
      const text = (await this.deps.executeServerOp?.(approval.op, approval.sessionId)) ?? null
      outcome =
        text === null
          ? failed('no-executor', `the server does not run ${approval.op.kind}`)
          : succeeded(text)
    } catch (error) {
      outcome = failed('failed', describeError(error))
    }
    return await this.finish(record.id, approval, outcome)
  }

  /** A `running` server-catalog op with no live run: the server stopped mid-run. Never run again. */
  async recover(ctx: EffectRunContext<ApprovalEffectInput>): Promise<EffectOutcome> {
    const { record, input: approval } = ctx
    await this.log(record.id, approval, 'issue.approval_failed', { lostTrack: true })
    await this.notify(record.id, approval, `FAILED — ${MAY_HAVE_RUN}`)
    return { status: 'unknown', error: { code: 'lost-track', message: MAY_HAVE_RUN } }
  }

  /** Log and tell the agent how a run ended; the runner writes the status. */
  private async finish(
    id: string,
    approval: ApprovalEffectInput,
    outcome: EffectOutcome,
  ): Promise<EffectOutcome> {
    if (outcome.status === 'succeeded') {
      await this.log(id, approval, 'issue.approval_succeeded')
      const text = (outcome.result as ApprovalResult | undefined)?.resultText ?? 'ok'
      await this.notify(id, approval, `succeeded — ${text}`)
    } else if (outcome.status === 'failed') {
      await this.log(id, approval, 'issue.approval_failed')
      await this.notify(id, approval, `FAILED — ${outcome.error.message}`)
    }
    return outcome
  }

  /** The `approval` kind's run half: the approved operation (see the header). */
  executor(): EffectExecutor<ApprovalEffectInput> {
    return {
      kind: APPROVAL_EFFECT_KIND,
      run: async (ctx) => await this.run(ctx),
      recover: async (ctx) => await this.recover(ctx),
    }
  }
}

/**
 * The `approval` kind's request half (POD-8161): who may decide, the decision, and the
 * withdrawal, through the api services' approvals in any process.
 */
export const approvalKind = defineEffectKind<ApprovalEffectInput>({
  kind: APPROVAL_EFFECT_KIND,
  input: ApprovalEffectInput,
  // A request is written with no deadline: it waits for its person as long as it takes.
  deadlineMs: null,
  // Nobody creates one through `effects.create`: an agent asks with `podium approval`
  // (`approvals.request`).
  target: async () => undefined,
  admit: async () => ({
    kind: 'unauthorized',
    message: 'an approval is requested with `podium approval`',
  }),
  onRecord: async (record, principal, ctx): Promise<SyncWriteTarget> =>
    (await ctx.services.approvals.mayDecide(record, principal)) ? NO_TARGET : undefined,
  gate: {
    decide: async (sync, record, decision, revision, ctx) =>
      await ctx.services.approvals.decide(sync, record, decision, revision),
  },
  // An approved operation on a machine: its machine command settles it (POD-8076).
  settledByCommand: (record) => settledByMachineCommand(record),
  cancel: async (_sync, record, ctx) => await ctx.services.approvals.withdraw(record),
})
