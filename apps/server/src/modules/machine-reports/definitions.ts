/**
 * EVERY KIND OF MACHINE REPORT THIS SERVER SAVES (POD-7725), one definition per kind of the
 * shared list (`MACHINE_REPORT_KINDS` in the protocol). Each applies through the feature that
 * owns the record; the mechanism (`service.ts`) does everything else.
 */
import type { Inventory, MachineId } from '@podium/model'
import {
  gitRefTipKey,
  MACHINE_REPORT_KINDS,
  type MachineReportKindSpec,
  machineDiagnosticKey,
} from '@podium/protocol/daemon'
import type { CheckoutsService } from '../checkouts/service'
import type { GitRefWatch } from '../issues/git-ref-watch'
import { defineSavedReadingKind, type SavedReadingPorts } from '../live-readings'
import type { MachineCommandService } from '../machine-commands/service'
import type { MachinesService } from '../machines/service'
import type { MemoryService } from '../memory/service'
import type { QuotaReports } from '../quota-history/reports'
import type { ReportAfterCommit } from '../sessions/daemon-lifecycle'
import type { SessionMachineReports } from '../sessions/lifecycle'
import {
  createReportKindRegistry,
  defineReportKind,
  type ReportKindDefinition,
  type ReportKindRegistry,
} from './registry'

/** The features of one workspace the kinds apply through. */
export interface MachineReportPorts extends SavedReadingPorts {
  readonly idleSleepDue?: (
    machineId: MachineId,
    body: import('../cloud/power').IdleSleepDue,
  ) => Promise<void>
  readonly memory: Pick<
    MemoryService,
    | 'indexConversations'
    | 'removeFoundConversation'
    | 'foundConversationsRestated'
    | 'reportDiagnostics'
  >
  readonly quota: QuotaReports
  readonly checkouts?: Pick<CheckoutsService, 'applyReport'>
  readonly sessions: SessionMachineReports
  readonly machineCommands: Pick<
    MachineCommandService,
    'reportStarted' | 'reportProgress' | 'reportResult'
  >
  /** Git watching on the daemon (POD-7677). Absent: the kind is known and its reports dropped. */
  readonly gitRefs?: Pick<GitRefWatch, 'applyTip' | 'tipMoved'>
  /** The machine's own facts: its inventory and served harness descriptors (POD-8005). */
  readonly machines: Pick<
    MachinesService,
    | 'applyInventoryReport'
    | 'inventoryChangeCommitted'
    | 'applyHarnessDescriptorsReport'
    | 'applyHarnessVersionReport'
    | 'applyDiagnosticReport'
    | 'applyModelsReport'
  >
  /**
   * Sign-ins on the machine (POD-8117, `credentials/sign-in-attempts.ts`): a login the report
   * shows in an open attempt's home ends the attempt signed in, in the report's transaction.
   * Absent: no sign-in is served here.
   */
  readonly signIns?: {
    inventoryReported(machineId: MachineId, inventory: Inventory, now: number): Promise<void>
  }
}

const runAfter = async (after: ReportAfterCommit | undefined): Promise<void> => {
  await after?.()
}

const K = MACHINE_REPORT_KINDS

/** {@link defineReportKind} over this server's ports. */
const define = <Spec extends MachineReportKindSpec, Result>(
  definition: ReportKindDefinition<Spec, MachineReportPorts, Result>,
): ReportKindDefinition<Spec, MachineReportPorts, Result> => defineReportKind(definition)

export const idleSleepDueReport = define({
  kind: K.idleSleepDue,
  subject: 'machine',
  apply: async (body, ctx) => await ctx.ports.idleSleepDue?.(ctx.machineId, body),
})

export const machineQuotaReport = define({
  kind: K.machineQuota,
  subject: 'machine',
  key: () => 'machine',
  apply: (body, ctx) => ctx.ports.quota.apply(ctx.machineId, body, ctx.now),
})
export const machineQuotaHistoryReport = define({
  kind: K.machineQuotaHistory,
  subject: 'machine',
  apply: (body, ctx) => ctx.ports.quota.history(ctx.machineId, body),
})

export const sessionAgentStateReport = define({
  kind: K.sessionAgentState,
  subject: 'session',
  key: (body) => body.sessionId,
  apply: (body, ctx) => ctx.ports.sessions.agentState(ctx.machineId, body, ctx.sessionStatus),
  afterCommit: runAfter,
})

/** The observer identity of a session's lease (POD-7757): a lease row write, nothing loaded. */
export const sessionObserverIdentityReport = define({
  kind: K.sessionObserverIdentity,
  subject: 'session',
  key: (body) => body.sessionId,
  apply: (body, ctx) => ctx.ports.sessions.observerIdentity(ctx.machineId, body),
})

export const sessionProviderReboundReport = define({
  kind: K.sessionProviderRebound,
  subject: 'session',
  apply: (body, ctx) => ctx.ports.sessions.providerRebound(ctx.machineId, body),
  afterCommit: runAfter,
})

export const sessionEndedReport = define({
  kind: K.sessionEnded,
  subject: 'session',
  // The end of a held session is applied to its row whatever its status (POD-7684).
  loads: 'any',
  apply: (body, ctx) => ctx.ports.sessions.sessionEnded(ctx.machineId, body),
  afterCommit: runAfter,
})

export const machineCommandStartedReport = define({
  kind: K.machineCommandStarted,
  subject: 'machine',
  apply: (body, ctx) =>
    ctx.ports.machineCommands.reportStarted(ctx.machineId, body, {
      // Its result in the same transaction moves the record once, from pending to its end.
      endsInBatch: ctx.later.some(
        (item) =>
          item.kind === K.machineCommandResult.kind &&
          (item.body as { readonly id?: unknown }).id === body.id,
      ),
    }),
})

/** The step a running command is at (POD-8017), on its effect record. */
export const machineCommandProgressReport = define({
  kind: K.machineCommandProgress,
  subject: 'machine',
  key: (body) => body.id,
  apply: (body, ctx) => ctx.ports.machineCommands.reportProgress(ctx.machineId, body),
})

export const machineCommandResultReport = define({
  kind: K.machineCommandResult,
  subject: 'machine',
  apply: (body, ctx) => ctx.ports.machineCommands.reportResult(ctx.machineId, body),
})

export const sessionTitleReport = define({
  kind: K.sessionTitle,
  subject: 'session',
  key: (body) => body.sessionId,
  apply: (body, ctx) => ctx.ports.sessions.title(ctx.machineId, body),
})

/** The machine's last real context measurement, saved by the generic kind (POD-8046). */
export const sessionContextUseReport =
  defineSavedReadingKind<MachineReportPorts>('session.contextUse')

/**
 * The daemon's activity facts of a session (POD-7679), the source of the saved reading
 * `session.activity` (POD-8050). The long form of `defineSavedReadingKind`: its merge, the busy
 * edge, the submit and the offer (`reportActivity`). On any stored session of the machine,
 * running or not: the final value of a session that stopped still arrives (POD-8055).
 */
export const sessionActivityReport = define({
  kind: K.sessionActivity,
  subject: 'session',
  key: (body) => body.sessionId,
  loads: 'any',
  apply: (body, ctx) => ctx.ports.sessions.activity(ctx.machineId, body, ctx.sessionStatus),
  afterCommit: runAfter,
})

/**
 * The model producing a session's turns, with its effort (POD-8002): the row is written only when
 * it moved, on any stored session of the machine, running or not; the sessions broadcast after
 * the commit only then.
 */
export const sessionModelReport = define({
  kind: K.sessionModel,
  subject: 'session',
  key: (body) => body.sessionId,
  loads: 'any',
  apply: (body, ctx) => ctx.ports.sessions.model(ctx.machineId, body),
  afterCommit: runAfter,
})

/** The permission mode the harness says a session is in (POD-8002): as {@link sessionModelReport}. */
export const sessionModeReport = define({
  kind: K.sessionMode,
  subject: 'session',
  key: (body) => body.sessionId,
  loads: 'any',
  apply: (body, ctx) => ctx.ports.sessions.mode(ctx.machineId, body),
  afterCommit: runAfter,
})

/** The agent's accent colour (POD-8002): as {@link sessionModelReport}. */
export const sessionColorReport = define({
  kind: K.sessionColor,
  subject: 'session',
  key: (body) => body.sessionId,
  loads: 'any',
  apply: (body, ctx) => ctx.ports.sessions.color(ctx.machineId, body),
  afterCommit: runAfter,
})

/** The harness's sign-in (POD-8003): the server judges it against the chosen credential. */
export const sessionAuthReport = define({
  kind: K.sessionAuth,
  subject: 'session',
  key: (body) => body.sessionId,
  loads: 'any',
  apply: (body, ctx) => ctx.ports.sessions.auth(ctx.machineId, body),
  afterCommit: runAfter,
})

/**
 * The folder a session works in (POD-8004), for every session of the machine, running or not: the
 * row is written when it moved, and the session's issue adopts the worktree in the same
 * transaction (guarded, so a report applied again adopts nothing). The sessions broadcast after
 * the commit, only when the row moved.
 */
export const sessionCwdReport = define({
  kind: K.sessionCwd,
  subject: 'session',
  key: (body) => body.sessionId,
  loads: 'any',
  apply: (body, ctx) => ctx.ports.sessions.cwd(ctx.machineId, body),
  afterCommit: runAfter,
})

/** The tip of a ref the machine watches (POD-7677): a moved tip refreshes its issues. */
export const gitRefTipReport = define({
  kind: K.gitRefTip,
  subject: 'machine',
  key: gitRefTipKey,
  apply: async (body, ctx) => (await ctx.ports.gitRefs?.applyTip(ctx.machineId, body)) ?? false,
  afterCommit: (moved, body, ctx) => {
    if (moved) ctx.ports.gitRefs?.tipMoved(ctx.machineId, body)
  },
})

/**
 * The machine's inventory (POD-8005): saved on the machine row, and when it changed, the install
 * notices it calls for in the same transaction; a sign-in whose home it shows signed in ends
 * signed in, in that transaction too (POD-8117). After the commit, only on a change: the sign-in
 * flows and the bus hear of it.
 */
export const machineInventoryReport = define({
  kind: K.machineInventory,
  subject: 'machine',
  key: () => 'machine',
  apply: async (body, ctx) => {
    const changed = await ctx.ports.machines.applyInventoryReport(ctx.machineId, body)
    // Every report, also an unchanged one: the one an exit 0 asked for repeats the last.
    await ctx.ports.signIns?.inventoryReported(ctx.machineId, body, ctx.now)
    return changed
  },
  afterCommit: async (changed, _body, ctx) => {
    if (changed) await ctx.ports.machines.inventoryChangeCommitted(ctx.machineId)
  },
})

/** The machine's served harness descriptors (POD-8005): saved on the machine row, off its record. */
export const machineHarnessDescriptorsReport = define({
  kind: K.machineHarnessDescriptors,
  subject: 'machine',
  key: () => 'machine',
  apply: (body, ctx) =>
    ctx.ports.machines.applyHarnessDescriptorsReport(ctx.machineId, body.descriptors),
})

/** The installed version, saved in the batch transaction (POD-8006). */
export const machineHarnessVersionReport = define({
  kind: K.machineHarnessVersion,
  subject: 'machine',
  key: (body) => body.harness,
  apply: (body, ctx) => ctx.ports.machines.applyHarnessVersionReport(ctx.machineId, body),
})

/** The warning's routing job commits with the report (POD-8006). */
export const machineDiagnosticReport = define({
  kind: K.machineDiagnostic,
  subject: 'machine',
  key: machineDiagnosticKey,
  apply: (body, ctx) => ctx.ports.machines.applyDiagnosticReport(ctx.machineId, body),
})

/** Model lists have one path: the saved snapshot in the batch transaction. */
export const machineModelsReport = define({
  kind: K.machineModels,
  subject: 'machine',
  key: () => 'machine',
  apply: (body, ctx) => ctx.ports.machines.applyModelsReport(ctx.machineId, body),
})

export const foundConversationReport = define({
  kind: K.foundConversation,
  subject: 'machine',
  key: (body) => body.id,
  applyMany: (bodies, ctx) => ctx.ports.memory.indexConversations(bodies, ctx.machineId, ctx.epoch),
  remove: (body, ctx) => ctx.ports.memory.removeFoundConversation(ctx.machineId, body.id),
  restated: (ctx) => ctx.ports.memory.foundConversationsRestated(ctx.machineId, ctx.epoch),
})

export const conversationScanDiagnosticsReport = define({
  kind: K.conversationScanDiagnostics,
  subject: 'machine',
  key: () => 'machine',
  apply: (body, ctx) => ctx.ports.memory.reportDiagnostics(ctx.machineId, body.diagnostics),
})

export const repositoryCheckoutsReport = define({
  kind: K.repositoryCheckouts,
  subject: 'machine',
  key: (body) => body.path,
  apply: async (body, ctx) => await ctx.ports.checkouts?.applyReport(ctx.machineId, body),
})

/** The kinds a production server knows. */
export function machineReportKinds(): ReportKindRegistry<MachineReportPorts> {
  return createReportKindRegistry<MachineReportPorts>([
    idleSleepDueReport,
    machineQuotaReport,
    machineQuotaHistoryReport,
    sessionAgentStateReport,
    sessionObserverIdentityReport,
    sessionProviderReboundReport,
    sessionEndedReport,
    machineCommandStartedReport,
    machineCommandProgressReport,
    machineCommandResultReport,
    sessionTitleReport,
    gitRefTipReport,
    repositoryCheckoutsReport,
    sessionActivityReport,
    sessionContextUseReport,
    sessionModelReport,
    sessionModeReport,
    sessionColorReport,
    sessionAuthReport,
    machineInventoryReport,
    machineHarnessDescriptorsReport,
    sessionCwdReport,
    machineHarnessVersionReport,
    machineDiagnosticReport,
    machineModelsReport,
    foundConversationReport,
    conversationScanDiagnosticsReport,
  ])
}
