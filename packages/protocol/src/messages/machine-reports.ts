/**
 * MACHINE REPORTS ON THE WIRE (POD-7725; ADR 15 D4, D6, D7; design POD-7667).
 *
 * A report is something a machine tells the server that must not be lost. Every kind of report
 * travels the same way, so the four things each kind used to do by hand (is this about a session
 * on this machine, is it a repeat, save it, confirm it) are done once:
 *
 * - NUMBERS, NOT LISTS. Every report has a number on its machine that is never used twice. The
 *   server keeps one number per machine, "saved through N", and moves it in the transaction that
 *   saves a batch. A report at or below N is a repeat. Gaps are normal.
 * - ONE ENVELOPE. `machineReports` carries the waiting reports in number order; the server
 *   answers each batch with `machineReportsSaved`. `kind` is plain text: a new kind needs no new
 *   message type and no routing entry.
 * - A HANDSHAKE AFTER EVERY CONNECT. The daemon states its history with `machineReportsState`;
 *   the server always answers `machineReportsResume`, and the daemon sends no batch before that.
 * - EPOCHS, for a history that started over (a new disk, a restored backup on either side). The
 *   server keeps the epoch per machine and only raises it; a batch of another epoch is not
 *   applied and is answered with `machineReportsResume`.
 *
 * Both sides use these only once the other side accepted {@link CAP_MACHINE_REPORTS_V1}; without
 * it the reports wait on the machine. There is no second path.
 *
 * Each kind is declared once here ({@link MACHINE_REPORT_KINDS}): its name, whether it is an event
 * (every one arrives once, in order) or a value (only the newest per key must arrive), the shape
 * of its body and its largest body. The daemon declares how it stores each kind; the server
 * defines what the report is about and how it is saved.
 */
import {
  boundedArray,
  ConversationDiagnosticWire,
  ConversationDiscoveryWire,
  Inventory,
  WIRE_FRAME_LIST_MAX,
} from '@podium/model'
import { z } from 'zod'
import { GitRefTipReport } from './git-watch'
import {
  MACHINE_HARNESS_DESCRIPTORS_REPORT_MAX_BYTES,
  MACHINE_INVENTORY_REPORT_MAX_BYTES,
  MACHINE_MODELS_REPORT_MAX_BYTES,
  MachineHarnessDescriptorsReport,
  MachineModelsReport,
} from './inventory'
import {
  MACHINE_COMMAND_JSON_MAX_BYTES,
  MachineCommandProgressReport,
  MachineCommandResultReport,
  MachineCommandStartedReport,
} from './machine-commands'
import {
  MACHINE_DIAGNOSTIC_REPORT_MAX_BYTES,
  MachineDiagnosticReport,
  MachineHarnessVersionReport,
  MachineQuotaHistoryReport,
  MachineQuotaReport,
} from './machine-report-bodies'
import { SessionEndedReport } from './machine-sessions-held'
import {
  REPOSITORY_CHECKOUTS_REPORT_MAX_BYTES,
  RepositoryCheckoutsReport,
} from './repository-checkouts'
import {
  SESSION_ACTIVITY_REPORT_MAX_BYTES,
  SessionActivityReport,
  SessionContextUseReport,
} from './session-activity'
import {
  SESSION_AGENT_STATE_REPORT_MAX_BYTES,
  SessionAgentStateReport,
  SessionObserverIdentityReport,
  SessionProviderReboundReport,
} from './session-agent-state'
import { SessionAuthReport } from './session-auth'
import { SESSION_CWD_REPORT_MAX_BYTES, SessionCwdReport } from './session-cwd'
import {
  SESSION_FACT_REPORT_MAX_BYTES,
  SESSION_MODEL_REPORT_MAX_BYTES,
  SessionColorReport,
  SessionModelReport,
  SessionModeReport,
} from './session-facts'
import { SESSION_TITLE_REPORT_MAX_BYTES, SessionTitleReport } from './session-title'

/** Both sides speak machine reports: handshake capability. */
export const CAP_MACHINE_REPORTS_V1 = 'machine.reports.v1' as const

/** The most reports one batch carries. */
export const MACHINE_REPORT_BATCH_MAX_ITEMS = 256
/** The most bytes of report bodies (their JSON text) one batch carries; one larger body goes alone. */
export const MACHINE_REPORT_BATCH_MAX_BYTES = 1024 * 1024
/** A kind's largest body, in bytes of its JSON text, unless the kind says otherwise. */
export const MACHINE_REPORT_BODY_DEFAULT_MAX_BYTES = 64 * 1024

/**
 * Why the server refused a report. A refused report is not applied, does not stop the reports
 * after it, and is deleted on the daemon, which counts it per kind and reason.
 * - `unknown-kind`: the server does not know the kind.
 * - `invalid`: the body does not fit the kind's shape.
 * - `too-large`: the body is over the kind's largest size.
 * - `not-yours`: the report is about a session of another machine or another workspace, or a
 *   session that does not exist.
 */
export const MACHINE_REPORT_REFUSALS = [
  'unknown-kind',
  'invalid',
  'too-large',
  'not-yours',
] as const
export const MachineReportRefusal = z.enum(MACHINE_REPORT_REFUSALS)
export type MachineReportRefusal = z.infer<typeof MachineReportRefusal>

const Seq = z.number().int().nonnegative()
const Epoch = z.number().int().nonnegative()
const KindName = z.string().min(1).max(128)

/**
 * daemon → server, after every connect: the history this daemon holds. The server always
 * answers with {@link MachineReportsResumeMessage}.
 */
export const MachineReportsStateMessage = z.object({
  type: z.literal('machineReportsState'),
  /** `database_id` of the daemon's database: a different one is a different history. */
  databaseId: z.string().min(1),
  /** The report epoch this daemon holds; 0 before the server ever gave it one. */
  epoch: Epoch,
  /** The highest number this daemon ever gave a report. */
  issued: Seq,
  /** The highest "saved through" the server ever told this daemon. */
  confirmed: Seq,
  /** How many reports wait on the machine, and how old the oldest is (ms); for diagnostics. */
  waiting: Seq,
  oldestWaitingMs: Seq.optional(),
})
export type MachineReportsStateMessage = z.infer<typeof MachineReportsStateMessage>

/**
 * server → daemon: the epoch the server holds for this machine and what it saved through. The
 * answer to every {@link MachineReportsStateMessage}, and to a batch of another epoch. `kinds`
 * names the kinds this server knows: a value of a kind it refused as unknown is reported again
 * once it is listed here.
 */
export const MachineReportsResumeMessage = z.object({
  type: z.literal('machineReportsResume'),
  epoch: Epoch,
  through: Seq,
  kinds: z.array(KindName),
})
export type MachineReportsResumeMessage = z.infer<typeof MachineReportsResumeMessage>

/**
 * One report in a batch. `body` is checked against the kind's shape by the server.
 *
 * Two marks, for value kinds only (POD-8012), at most one per report:
 * - `removed`: the key no longer exists on the machine. `body` names it, in the shape of the
 *   kind's `removal`; a kind without `removal` is refused `invalid`.
 * - `restated`: every current value of the kind was reported again in this epoch (after a new
 *   epoch, or once the server newly knows the kind), by the reports numbered below this one. It
 *   carries no body.
 */
export const MachineReportItem = z.object({
  seq: Seq.min(1),
  kind: KindName,
  body: z.unknown(),
  removed: z.literal(true).optional(),
  restated: z.literal(true).optional(),
})
export type MachineReportItem = z.infer<typeof MachineReportItem>

/** daemon → server: waiting reports, in number order. One batch is in flight at a time. */
export const MachineReportsMessage = z.object({
  type: z.literal('machineReports'),
  epoch: Epoch,
  items: boundedArray(MachineReportItem, MACHINE_REPORT_BATCH_MAX_ITEMS, { min: 1 }),
})
export type MachineReportsMessage = z.infer<typeof MachineReportsMessage>

/** server → daemon: everything through `through` is saved, except the refused numbers. */
export const MachineReportsSavedMessage = z.object({
  type: z.literal('machineReportsSaved'),
  epoch: Epoch,
  through: Seq,
  refused: z.array(z.object({ seq: Seq.min(1), reason: MachineReportRefusal })),
})
export type MachineReportsSavedMessage = z.infer<typeof MachineReportsSavedMessage>

/** One kind of report, as both sides know it. */
export interface MachineReportKindSpec<Body extends z.ZodTypeAny = z.ZodTypeAny> {
  readonly kind: string
  /** `event`: every one arrives once, in order. `value`: only the newest per key must arrive. */
  readonly form: 'event' | 'value'
  readonly body: Body
  /** The largest body (and removal body), in bytes of its JSON text. */
  readonly maxBytes: number
  /**
   * Value kinds only: the shape of the body that names a removed key (POD-8012). A kind with it
   * tells the server when a key no longer exists (`removed` on a report); the server's
   * definition of the kind must then give `remove`. Its re-report of every current value (a new
   * epoch, or the server newly knows the kind) ends with a `restated` mark, so the server can
   * drop the keys it was not told again.
   */
  readonly removal?: z.ZodTypeAny
}

/** Declare a kind of report: the default largest body is 64 KiB. */
export function machineReportKind<
  Body extends z.ZodTypeAny,
  Removal extends z.ZodTypeAny | undefined = undefined,
>(spec: {
  readonly kind: string
  readonly form: 'event' | 'value'
  readonly body: Body
  readonly maxBytes?: number
  readonly removal?: Removal
}): MachineReportKindSpec<Body> &
  (Removal extends z.ZodTypeAny ? { readonly removal: Removal } : Record<never, never>) {
  if (!KindName.safeParse(spec.kind).success) {
    throw new Error(`a report kind name is 1 to 128 characters: '${spec.kind}'`)
  }
  if (spec.removal !== undefined && spec.form !== 'value') {
    throw new Error(`the report kind '${spec.kind}' is an event: only a value kind has a removal`)
  }
  const { removal, ...rest } = spec
  return {
    ...rest,
    ...(removal !== undefined ? { removal } : {}),
    maxBytes: spec.maxBytes ?? MACHINE_REPORT_BODY_DEFAULT_MAX_BYTES,
  } as never
}

/**
 * EVERY KIND OF MACHINE REPORT. A kind is added here, defined on the server
 * (`apps/server/src/modules/machine-reports/definitions.ts`) and declared on the daemon
 * (`apps/daemon/src/db/report-kinds.ts`); a test on each side checks that it misses none.
 */
export const MACHINE_REPORT_KINDS = {
  idleSleepDue: machineReportKind({
    kind: 'idleSleepDue',
    form: 'event',
    body: z.object({
      idleSince: z.string().datetime(),
      settingRevision: z.number().int().positive(),
    }),
  }),
  machineQuota: machineReportKind({
    kind: 'machineQuota',
    form: 'value',
    body: MachineQuotaReport,
  }),
  machineQuotaHistory: machineReportKind({
    kind: 'machineQuotaHistory',
    form: 'event',
    body: MachineQuotaHistoryReport,
  }),
  /** The session's whole agent state (POD-7682). */
  sessionAgentState: machineReportKind({
    kind: 'sessionAgentState',
    form: 'value',
    body: SessionAgentStateReport,
    maxBytes: SESSION_AGENT_STATE_REPORT_MAX_BYTES,
  }),
  /** The observer identity of the session's lease, set when it changes (POD-7757). */
  sessionObserverIdentity: machineReportKind({
    kind: 'sessionObserverIdentity',
    form: 'value',
    body: SessionObserverIdentityReport,
  }),
  /** The agent replaced its provider session (POD-7682). */
  sessionProviderRebound: machineReportKind({
    kind: 'sessionProviderRebound',
    form: 'event',
    body: SessionProviderReboundReport,
  }),
  /** A held session ended (POD-7684). */
  sessionEnded: machineReportKind({
    kind: 'sessionEnded',
    form: 'event',
    body: SessionEndedReport,
  }),
  /** A machine command started (POD-7688). */
  machineCommandStarted: machineReportKind({
    kind: 'machineCommandStarted',
    form: 'event',
    body: MachineCommandStartedReport,
  }),
  /**
   * The step a running machine command is at (POD-8017), keyed by the command id: at most one
   * per command per 2 seconds (`MACHINE_COMMAND_PROGRESS_MIN_GAP_MS`), none after its end.
   */
  machineCommandProgress: machineReportKind({
    kind: 'machineCommandProgress',
    form: 'value',
    body: MachineCommandProgressReport,
    maxBytes: 1024,
  }),
  /** A machine command ended (POD-7688): its result may itself be 64 KiB, plus its reason. */
  machineCommandResult: machineReportKind({
    kind: 'machineCommandResult',
    form: 'event',
    body: MachineCommandResultReport,
    maxBytes: MACHINE_COMMAND_JSON_MAX_BYTES + 8 * 1024,
  }),
  /** The session's stable terminal title (POD-7671): spinner frames never leave the machine. */
  sessionTitle: machineReportKind({
    kind: 'sessionTitle',
    form: 'value',
    body: SessionTitleReport,
    maxBytes: SESSION_TITLE_REPORT_MAX_BYTES,
  }),
  /** One registered repository's root and worktrees, keyed by its registered path. */
  repositoryCheckouts: machineReportKind({
    kind: 'repositoryCheckouts',
    form: 'value',
    body: RepositoryCheckoutsReport,
    maxBytes: REPOSITORY_CHECKOUTS_REPORT_MAX_BYTES,
  }),
  /** The tip of one ref the machine watches (POD-7677), keyed by repository and ref. */
  gitRefTip: machineReportKind({
    kind: 'gitRefTip',
    form: 'value',
    body: GitRefTipReport,
    maxBytes: 8 * 1024,
  }),
  /**
   * The session's activity facts (POD-7679): set only when it turns active or quiet, or busy or
   * not busy.
   */
  sessionActivity: machineReportKind({
    kind: 'sessionActivity',
    form: 'value',
    body: SessionActivityReport,
    maxBytes: SESSION_ACTIVITY_REPORT_MAX_BYTES,
  }),
  /** The machine's last real context measurement (POD-8046), with nullable token counts. */
  sessionContextUse: machineReportKind({
    kind: 'sessionContextUse',
    form: 'value',
    body: SessionContextUseReport,
    maxBytes: 1024,
  }),
  /**
   * The model producing the session's turns, with its effort (POD-8002). A sighting without an
   * effort keeps the stored one.
   */
  sessionModel: machineReportKind({
    kind: 'sessionModel',
    form: 'value',
    body: SessionModelReport,
    maxBytes: SESSION_MODEL_REPORT_MAX_BYTES,
  }),
  /** The permission mode the harness says the session is in (POD-8002). */
  sessionMode: machineReportKind({
    kind: 'sessionMode',
    form: 'value',
    body: SessionModeReport,
    maxBytes: SESSION_FACT_REPORT_MAX_BYTES,
  }),
  /** The agent's accent colour (POD-8002). */
  sessionColor: machineReportKind({
    kind: 'sessionColor',
    form: 'value',
    body: SessionColorReport,
    maxBytes: SESSION_FACT_REPORT_MAX_BYTES,
  }),
  /** What the harness says it signed in with after start (POD-8003), never a secret. */
  sessionAuth: machineReportKind({
    kind: 'sessionAuth',
    form: 'value',
    body: SessionAuthReport,
  }),
  /**
   * The machine's inventory (POD-8005): its agents, tools, logins, Podium homes, home folder and
   * runtime drivers, one value per machine. Set after every probe; an equal value stores nothing.
   */
  machineInventory: machineReportKind({
    kind: 'machineInventory',
    form: 'value',
    body: Inventory,
    maxBytes: MACHINE_INVENTORY_REPORT_MAX_BYTES,
  }),
  /** The machine's served harness descriptors (POD-8005), one value per machine. */
  machineHarnessDescriptors: machineReportKind({
    kind: 'machineHarnessDescriptors',
    form: 'value',
    body: MachineHarnessDescriptorsReport,
    maxBytes: MACHINE_HARNESS_DESCRIPTORS_REPORT_MAX_BYTES,
  }),
  /**
   * The root of the checkout a session works in (POD-8004), with what git says it is. A declared
   * folder carries `declaredAt`, so each declaration is reported.
   */
  sessionCwd: machineReportKind({
    kind: 'sessionCwd',
    form: 'value',
    body: SessionCwdReport,
    maxBytes: SESSION_CWD_REPORT_MAX_BYTES,
  }),
  /** The installed harness version (POD-8006), one value per harness. */
  machineHarnessVersion: machineReportKind({
    kind: 'machineHarnessVersion',
    form: 'value',
    body: MachineHarnessVersionReport,
  }),
  /** A machine warning (POD-8006), one value per code and observed version. */
  machineDiagnostic: machineReportKind({
    kind: 'machineDiagnostic',
    form: 'value',
    body: MachineDiagnosticReport,
    maxBytes: MACHINE_DIAGNOSTIC_REPORT_MAX_BYTES,
  }),
  machineModels: machineReportKind({
    kind: 'machineModels',
    form: 'value',
    body: MachineModelsReport,
    maxBytes: MACHINE_MODELS_REPORT_MAX_BYTES,
  }),
  /** One conversation found on the machine's disk; the worker owns the current set. */
  foundConversation: machineReportKind({
    kind: 'foundConversation',
    form: 'value',
    body: ConversationDiscoveryWire,
    removal: z.object({ id: z.string() }),
  }),
  /** The last scan's diagnostics, cleared by a clean scan. */
  conversationScanDiagnostics: machineReportKind({
    kind: 'conversationScanDiagnostics',
    form: 'value',
    body: z.object({ diagnostics: boundedArray(ConversationDiagnosticWire, WIRE_FRAME_LIST_MAX) }),
  }),
} as const satisfies Record<string, MachineReportKindSpec>

/** The body a kind spec declares, for code that holds the spec rather than its name. */
export type MachineReportSpecBody<Spec extends MachineReportKindSpec> = z.infer<Spec['body']>
/** The removal body a kind spec declares; `never` for a kind without removal. */
export type MachineReportSpecRemoval<Spec extends MachineReportKindSpec> = Spec extends {
  readonly removal: infer Removal extends z.ZodTypeAny
}
  ? z.infer<Removal>
  : never
export type MachineReportKindName = keyof typeof MACHINE_REPORT_KINDS
export type MachineReportBody<K extends MachineReportKindName> = z.infer<
  (typeof MACHINE_REPORT_KINDS)[K]['body']
>
