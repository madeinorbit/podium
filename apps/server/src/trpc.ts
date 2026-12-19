import { createLogger, describeError, type Logger } from '@podium/logger'
import {
  credentialRefusalCode,
  type LoopMinuteWire,
  type MachineId,
  type ServerReadiness,
  type WorkspaceId,
} from '@podium/model'
import type { MobileWebIdentity, PerfProcess, ReleaseProposal } from '@podium/protocol'
import type { LoopAccountingHandle } from '@podium/runtime/loop-accounting'
import { attribute } from '@podium/runtime/loop-accounting'
import type { TelemetryEmitter } from '@podium/telemetry'
import { initTRPC, TRPCError } from '@trpc/server'
import type {
  inferParser,
  MiddlewareBuilder,
  MiddlewareFunction,
  Overwrite,
  Parser,
  ProcedureBuilder,
  Simplify,
  UnsetMarker,
} from '@trpc/server/unstable-core-do-not-import'
import type { ApiServices } from './api-services'
import {
  brandedRefusalInPlaceOfFault,
  CLIENT_ERROR_DIAGNOSTICS,
  failureReference,
  isUnexpectedFailure,
  unexpectedFailureMessage,
} from './client-error-diagnostics'
import { clientRefusalCode } from './client-refusal'
import type { CloudRuntimeProvider } from './cloud-runtime'
import { actsInOrReport, type CommandPrincipal } from './command-principal'
import type { MemberCredentials } from './identity/member-credentials'
import type { Capability } from './issue-authz'
import { type MachineChildCall, runsInMachineChild } from './machine-child-procedures'
import type { ConnectPublisher } from './modules/connect/publisher'
import { credentialRefusalIn, refusalInPlaceOfFault } from './modules/credentials/refusal-error'
import { foreignPrincipalRefusal } from './modules/front-door'
import type { IssueCaller } from './modules/issues/command-ctx'
import { IssueRevisionConflict } from './modules/issues/conflict'
import { DEPLOYMENT, perf } from './modules/perf/registry'
import type { PrepareCoordinatorUpdate } from './modules/updates/installed-restart'
import type { ServerPlacement } from './modules/updates/service'
import type { UpdateRollout } from './modules/updates/update-rollout'
import { LimitsUnavailable, PlanLimitReached } from './plan-limits'
import type { RepoRegistry } from './repo-registry'
import type { ServerRoleConfig } from './roles'
import { workspaceSuspendedIn } from './store/executor/errors'
import { withOperation } from './store/executor/operation-scope'
import { runWithQueryRouteNamed } from './store/executor/query-tags'
import type { UsersRepository } from './store/users'
import { isSupportPrincipal, supportMayCall } from './support-access'
import type { UpdateBackupStore } from './update-backup-control'
import type { DataComposition } from './workspace-composition'
import { principalKind, runWithWorkLog } from './workspace-log-context'

const log = createLogger('server:trpc')

/**
 * The tRPC core shared by the hand-written routers (router.ts) and the derived
 * issues router (modules/issues/trpc.ts, the P3 command registry):
 * ONE `initTRPC` instance + the request Context + the tiny ctx accessors. Split
 * out of router.ts so the derivation helper can import them without a runtime
 * cycle (router.ts imports the helper).
 */

/**
 * WHAT A REQUEST READS OF ITS WORKSPACE (POD-8186, POD-8190): the data composition's id, store,
 * api services, capabilities and member credentials. Never a session object, a terminal or a
 * machine connection: no member of it reaches the live part, in any process.
 */
export type RequestWorkspace = Pick<
  DataComposition,
  'id' | 'store' | 'services' | 'capabilities' | 'planUsage'
> & {
  readonly credentials?: MemberCredentials | undefined
}

export interface Context {
  /** THE DATA COMPOSITION THE EDGE BOUND (POD-8186): what every procedure reads. */
  workspace: RequestWorkspace
  repos: RepoRegistry
  /**
   * The machine query service for a member's ask in this request's workspace (POD-8102): checked
   * on stored facts and asked over this process's link or relayed to the link holder (POD-8030).
   */
  machineQueries: () => import('./modules/machine-queries/service').MachineQueryService
  /**
   * The workspace the edge bound this request to (workspace-edge.ts):
   * {@link Context.workspace}'s id. Absent only for callers that are not
   * requests (tests); a procedure never reads a workspace from its input.
   */
  boundWorkspace?: WorkspaceId
  /** The workspace selector a joining machine sends (pre-auth join URLs); absent on plain self-hosted. */
  workspaceId?: string
  /** The deployment's matching daemon bootstrap, when it publishes one. */
  daemonInstallerUrl?: string
  cloud?: CloudRuntimeProvider
  /** What this caller may do with issues. The authenticated principal below is
   *  mandatory so no production or test transport can silently become the
   *  historical ambient operator. */
  capability: Capability
  principal: CommandPrincipal
  /**
   * A support member's request (POD-8549): records one call on the workspace's audit trail.
   * Present only when {@link principal} is a support member.
   */
  supportAccess?: ((route: string, outcome: 'applied' | 'refused') => Promise<void>) | undefined

  overrideScope?: boolean
  /**
   * The self-hosted server's update rollout (`modules/updates/update-rollout.ts`): present only
   * where this process runs it, the single-process self-hosted server (POD-8160, POD-8190).
   */
  updateRollout?: UpdateRollout
  /**
   * A self-hosted parent's call to its machine child (POD-8168, `machine-child-procedures.ts`):
   * present only in a process that starts one. The procedures that read the update rollout or the
   * installation's emitter are answered there.
   */
  machineChildCall?: (call: MachineChildCall) => Promise<unknown>
  /** Runtime role composition (roles.ts): hub-only procs 404 when the hub role
   *  is off. Optional so existing context builders keep the historical shape
   *  (absent = core + hub, exactly as before roles existed). */
  role?: ServerRoleConfig
  /** The opt-in telemetry emitter, so `telemetry.preview` can
   *  render the REAL pending report instead of a hand-written sample that could
   *  drift from what is actually sent. Optional: contexts without one (tests,
   *  the in-process MCP caller) simply have no preview. Consent state itself is
   *  read from config.json, never from here — it must work with no server.
   *
   *  `recordCrash` joined `buildUsageReport` on this Pick in chunk 3 of the
   *  logging strategy: `logs.crash` is the call site the crash tier never had
   *  (it shipped with zero of them). The Pick stays a Pick — the ingestion
   *  handler may offer a crash to the emitter and may do nothing else with it,
   *  and in particular cannot read or write consent, which lives in config.json
   *  so that turning telemetry off works with no server. */
  telemetry?: {
    emitter: Pick<TelemetryEmitter, 'buildUsageReport' | 'recordCrash' | 'recordGithubStar'>
  }
  /** Accounts and their credentials (POD-1554). `auth.setPassword` writes the CALLER's
   *  credential, so the instance family needs the repository; optional because a context
   *  can be built without one, and the commands refuse rather than invent an account. */
  users?: UsersRepository
  /** Is login required on this instance — `credentialsRequired()` from server.ts. */
  loginRequired?: () => boolean | Promise<boolean>
  loginPolicy?: () => Promise<import('./modules/instance/service').InstanceLoginPolicy>
  /** The HTTP request passed the same host-local check as open-mode access. */
  hostLocalRequest?: boolean
  /**
   * This process's event-loop accounting rings, which `perf.snapshot` reports
   * alongside the timings (loop design §7.2).
   *
   * A property of the PROCESS rather than of the registry, which is why it is on
   * the context rather than in `ApiServices`. Optional and absent at profile
   * level `off`: at that level nothing is installed and the snapshot omits its
   * whole `loop` section, which is the honest answer.
   */
  loopAccounting?: LoopAccountingHandle
  /**
   * THE PROCESS THAT ANSWERS (POD-8164): its id and roles, which `perf.*` names in its answers.
   * A property of the process, like `loopAccounting`; absent only in a context a test builds.
   */
  answeringProcess?: PerfProcess
  /**
   * The newest loop minute of each daemon linked to THIS process, for `perf.snapshot`: none in
   * a process that does not hold the workspace's machine links (POD-8164).
   */
  linkedLoopMinutes?: () => Record<MachineId, LoopMinuteWire>
  /** Source-host only: schedule the verified redeploy unit after an operator
   * authorizes a target newer than this server's boot identity. */
  requestCoordinatorRestart?: () => void | Promise<void>
  /** Self-update backup work belongs to the API process that owns the database lifecycle. */
  updateBackup?: UpdateBackupStore
  /** `setup.activate` only, when no parent supervises this server: the launcher
   *  hands the activation to a detached `podium restart` (POD-7924). */
  handOffActivation?: () => Promise<'handed-off' | 'unavailable'>
  /** This coordinator's own install shape; absent remains unknown and visible. */
  serverInstallKind?: 'installed' | 'source'
  /** Required by updater endpoints; supplied by server composition. */
  serverPlacement?: ServerPlacement
  /** This deployment's lifecycle projection, read live (POD-2766). `setup.activate`
   *  needs it to refuse an instance that is not actually activation-pending, which
   *  is what keeps a control-plane restart from being a remote bounce lever. */
  readiness?: () => ServerReadiness
  /** Podium Connect (PDM-51): `connect.check` asks the cloud whether a public URL
   *  is reachable; `publicUrlChanged` publishes a URL Settings just wrote (POD-4640).
   *  Optional: absent when Connect is not wired (tests). */
  connect?: Pick<ConnectPublisher, 'check' | 'publicUrlChanged'> &
    Partial<Pick<ConnectPublisher, 'stableLink'>>
  tunnelHealth?: () => import('@podium/runtime/tunnel-health').TunnelHealth | null
  /** This server process is supervised and replaced by the native desktop shell. */
  desktopSupervised?: boolean
  /** Installed coordinator-only exact-target delivery before the process-manager restart. */
  prepareCoordinatorUpdate?: PrepareCoordinatorUpdate
  /** Source-host only: rebuild BOTH websites via podium-web when the server is
   *  current — the unit builds apps/web/dist and apps/mobile/dist together. */
  requestWebRebuild?: () => void
  /**
   * Source-host only: compile the signed development tarball other computers
   * download. `/version` still asks without blocking; Update awaits this so
   * remotes are not granted a git-only identity.
   */
  requestDestBundle?: () => Promise<unknown>
  /** Source-host preparation state for honest update progress and failure reporting. */
  updatePreparation?: () => {
    webReady: boolean
    bundleReady: boolean
    failureDetail?: string
  }
  /** Source-host pre-release stage. Reads are hidden from non-admin callers. */
  releaseProposal?: () => Promise<ReleaseProposal | undefined>
  /** Admin approval admits build + publication only, never rollout. */
  approveReleaseProposal?: (
    approvedBy: string,
    expected: Pick<ReleaseProposal, 'headSha' | 'version'>,
  ) => Promise<ReleaseProposal | undefined>
  /** Install identity currently served from apps/web/dist, if any. */
  servedWebDigest?: () => string | undefined
  /** The phone website served from apps/mobile/dist, present or not (POD-1980).
   *  Not a bare digest: absent and unstamped share one `undefined` and need
   *  opposite verdicts — see `servedWebIdentity`. */
  servedMobileWeb?: () => MobileWebIdentity
}

/**
 * The principal a request context carries, checked against the workspace of the
 * registry it reached (POD-7483). Another workspace's principal is refused as a
 * non-member (FORBIDDEN, naming neither workspace) and the defect is logged;
 * the context is never built, so no procedure runs.
 */
export function contextPrincipal(
  principal: CommandPrincipal,
  workspaceId: WorkspaceId,
): CommandPrincipal {
  if (!actsInOrReport(principal, workspaceId, 'trpc-context')) throw foreignPrincipalRefusal()
  return principal
}

/** The caller identity issue-command authorization runs against. */
export function issueCaller(ctx: Context): IssueCaller {
  return {
    capability: ctx.capability,
    principal: ctx.principal,
    ...(ctx.overrideScope !== undefined ? { overrideScope: ctx.overrideScope } : {}),
  }
}

/**
 * Put back on the wire the two things tRPC drops with `cause` — ADDITIVELY, so
 * every error a client already renders keeps its shape and its `message`.
 *
 * `data.conflict` is a refused expected-revision precondition (ADR 3 D13.3):
 * which revision the authority expected and which it is actually at, so a client
 * that must rebase is not left parsing English.
 *
 * `data.causeChain` is everything UNDER the error, rendered as one line
 * [POD-3805]. A store failure arrives wrapped — `Failed query: insert into
 * "locks"` over `ParallelNestedTransactionError` — and `cause` is dropped at this
 * boundary, so the operator-facing half of the sentence never reached the UI at
 * all (POD-3802 §2). It is a string rather than a serialized error: this travels
 * to a client, and a stack is for the server log.
 *
 * `data.refusalCode` is a credential refusal's code (`credential:<refusal>`,
 * POD-7066), the same code a refused launch record carries, so a caller says
 * why and offers the way out by the code, never by the sentence. The sentence
 * is the message, so a refusal carries no `causeChain`.
 *
 * `diagnostics` off (production, {@link CLIENT_ERROR_DIAGNOSTICS}) sends neither
 * the cause chain nor a stack: both are the server's own text (driver errors,
 * install paths), and the server log keeps them (POD-7615). `conflict` and
 * `refusalCode` are structured answers written for the client and always go.
 *
 * An unexpected failure ({@link isUnexpectedFailure}: tRPC's wrapper around a
 * plain throw) answers with a generic sentence and `data.reference`, in either
 * mode: its own message is the thrown error's, which for a store failure is the
 * SQL statement (POD-7617). {@link logProcedureFailure} logs the error under the
 * same reference. A refusal is written for the caller and keeps its message.
 *
 * The router's formatter. It is exported for tests that build a shape by hand;
 * `createCaller` never runs it, so a test of the wire goes through tRPC's
 * `getErrorShape` with `t._config`.
 */
export function errorShapeWithCause<
  TShape extends { message: string; data: Record<string, unknown> },
>(
  shape: TShape,
  error: { readonly code?: string; readonly cause?: unknown },
  diagnostics: boolean = CLIENT_ERROR_DIAGNOSTICS,
): TShape {
  // A branded refusal the procedure middleware did not see (thrown before it,
  // from context creation) still keeps its words; only a fault is replaced.
  if (
    error.code !== undefined &&
    isUnexpectedFailure({ code: error.code, cause: error.cause }) &&
    clientRefusalCode(error.cause) === undefined
  ) {
    const reference = failureReference(error)
    return errorShapeWithCause(
      {
        ...shape,
        message: unexpectedFailureMessage(reference),
        data: { ...shape.data, reference },
      },
      { cause: error.cause },
      diagnostics,
    )
  }
  const conflict = error.cause instanceof IssueRevisionConflict ? error.cause.detail : undefined
  // A plan's limit (POD-8439): the same body the HTTP routes answer.
  const planLimit =
    error.cause instanceof PlanLimitReached
      ? error.cause.body()
      : error.cause instanceof LimitsUnavailable
        ? { code: error.cause.code }
        : undefined
  const refused = credentialRefusalIn(error.cause)
  // A write to a suspended workspace (POD-8490) answers in words, with its code.
  const suspended = refused ? undefined : workspaceSuspendedIn(error.cause)
  const refusalCode = refused
    ? credentialRefusalCode(refused.refusal)
    : suspended
      ? suspended.code
      : undefined
  const causeChain =
    !diagnostics || refused || error.cause === undefined || error.cause === null
      ? undefined
      : describeError(error.cause)
  // tRPC adds `data.stack` only under `isDev`, which follows the same decision;
  // dropping it here as well keeps one rule for every shape this returns.
  const { stack: _stack, ...rest } = shape.data
  const data = diagnostics ? shape.data : rest
  if (
    conflict === undefined &&
    causeChain === undefined &&
    refusalCode === undefined &&
    planLimit === undefined
  ) {
    return data === shape.data ? shape : { ...shape, data }
  }
  return {
    ...shape,
    data: {
      ...data,
      ...(conflict === undefined ? {} : { conflict }),
      ...(causeChain === undefined ? {} : { causeChain }),
      ...(refusalCode === undefined ? {} : { refusalCode }),
      ...(planLimit === undefined ? {} : { planLimit }),
    },
  }
}

/**
 * The server-side trace of a failed /trpc call (proc, code, and the error with
 * its cause chain; no payloads). Without it, 500s were invisible in the server
 * log. A credential refusal is a reply, not a fault (POD-7066): one line with
 * its code, no stack.
 */
export function logProcedureFailure(
  log: Pick<Logger, 'info' | 'warn'>,
  failure: { error: TRPCError; path: string | undefined; type: string },
): void {
  const { error, path, type } = failure
  const refused = error.code === 'INTERNAL_SERVER_ERROR' ? undefined : credentialRefusalIn(error)
  if (refused) {
    log.info('tRPC procedure refused', {
      callType: type,
      path: path ?? '<unknown>',
      code: error.code,
      refusal: refused.refusal,
    })
    return
  }
  log.warn('tRPC procedure failed', {
    callType: type,
    path: path ?? '<unknown>',
    code: error.code,
    // The reference the caller's answer names (POD-7617), so a reported
    // reference finds this line.
    ...(isUnexpectedFailure(error) ? { reference: failureReference(error) } : {}),
    // `err`, not `error.message`: a TRPCError keeps the real failure in
    // `cause`, the logger walks it recursively, and a message-only line is
    // what hid a store refusal behind Drizzle's wrapper (POD-3802 §2).
    err: error,
  })
}

/**
 * What a WRITE route says about itself (ADR 12 D9, POD-6593): the registration it
 * reaches and which path that registration is on. Only the write-route
 * generator (`modules/write-routes/`) sets it, on every mutation it
 * builds; a query carries none. A test walks the served router and holds every
 * mutation to a registration in the sync or the plain registry.
 */
export interface WriteRouteMeta {
  /** The registration's wire name (`layout.set`, `logs.forward`), or
   *  {@link ANY_SYNC_REGISTRATION} for `sync.submit`, whose envelope names one. */
  readonly registration: string
  readonly path: 'sync' | 'plain' | 'direct'
}

/** `sync.submit`'s registration: whichever the envelope names. */
export const ANY_SYNC_REGISTRATION = '*'

/** A procedure's meta: a write route's, or nothing (a query). */
export type RouteMeta = Partial<WriteRouteMeta>

/** Composed at rebase with POD-701's timing core: one create() carries both. */
const core = initTRPC
  .context<Context>()
  .meta<RouteMeta>()
  .create({
    // Not tRPC's default (`NODE_ENV !== 'production'`): the installed service
    // sets no NODE_ENV, so every packaged server sent its stacks (POD-7615).
    isDev: CLIENT_ERROR_DIAGNOSTICS,
    errorFormatter({ shape, error }) {
      return errorShapeWithCause(shape, error, CLIENT_ERROR_DIAGNOSTICS)
    },
  })

/** Slow-call visibility [POD-701]: one warning when a procedure exceeds
 *  this, throttled per path so a storm can't flood the logs. */
const SLOW_RPC_WARN_MS = 500
const SLOW_RPC_WARN_THROTTLE_MS = 10_000
const lastSlowWarnAt = new Map<string, number>()

/** Times EVERY procedure call into the perf registry [POD-701]. Attached to the
 *  base procedure below so all routers (hand-written + derived) inherit it. */
const rpcTiming = core.middleware(async ({ path, next }) => {
  const start = performance.now()
  try {
    return await next()
  } finally {
    const ms = performance.now() - start
    // ATTRIBUTED TO THE DEPLOYMENT, and that is a claim rather than a shrug
    // [POD-736]. RPC timing is process-wide diagnostic of the server's own
    // request path, not work done on a principal's feed slice — so it stays
    // off the per-principal table. Client switch traces are different: they
    // carry one person's session ids and are partitioned by the transport
    // principal at the report seam (POD-1230 / modules/perf/commands.ts).
    perf.record('rpc', path, ms, DEPLOYMENT)
    // The `rpc` cost bucket (§6.1). WALL time across the handler's awaits, not
    // own-CPU: the synchronous slices between them are not separable at this
    // seam, and a middleware that only timed the first one would under-report
    // every procedure that touches the store. So the number is real but
    // INCLUSIVE — `LOOP_INCLUSIVE_BUCKETS` says so in the record, which is how a
    // reader knows not to add it to the others and expect busy time back.
    attribute('rpc', ms)
    if (ms >= SLOW_RPC_WARN_MS) {
      const now = Date.now()
      const last = lastSlowWarnAt.get(path) ?? 0
      if (now - last >= SLOW_RPC_WARN_THROTTLE_MS) {
        lastSlowWarnAt.set(path, now)
        log.warn('slow rpc', { path, durationMs: ms })
      }
    }
  }
})

/** One call is one operation [POD-6189]: memos that opt in (the grants loader)
 *  answer a row once for the whole call, before, inside and after its write
 *  spans. See `store/executor/operation-scope.ts`. */
const oneOperation = core.middleware(
  async ({ next }) => await withOperation(async () => await next()),
)

/**
 * A credential refusal answers as one (POD-7066): a launch refused for its
 * credential throws the refusal from deep inside the start, and tRPC would
 * take that plain throw for a 500. Every procedure answers it as
 * `PRECONDITION_FAILED` with the sentence, and its code in the shape
 * ({@link errorShapeWithCause}).
 *
 * A domain refusal (`IssueRefusal`, `MailRefusal`, …) thrown plainly answers
 * the same way with the code its class carries (`CLIENT_REFUSAL`, POD-7617):
 * the formatter answers every other plain throw with a generic sentence.
 */
const refusals = core.middleware(async ({ ctx, next }) => {
  const result = await next()
  if (result.ok) return result
  const refused =
    refusalInPlaceOfFault(result.error) ??
    suspendedInPlaceOfFault(result.error) ??
    movingInPlaceOfFault(result.error, ctx.workspace?.store?.transferFenceActive === true) ??
    brandedRefusalInPlaceOfFault(result.error)
  return refused ? { ...result, error: refused } : result
})

/**
 * A write to a suspended workspace (POD-8490, `WorkspaceSuspendedError`), however deep the
 * store wrapped it, answers `FORBIDDEN` (403) with its sentence; the shape carries
 * `refusalCode: 'workspace_suspended'` ({@link errorShapeWithCause}).
 */
export function suspendedInPlaceOfFault(error: TRPCError): TRPCError | undefined {
  if (!isUnexpectedFailure(error)) return undefined
  const suspended = workspaceSuspendedIn(error.cause)
  if (suspended === undefined) return undefined
  return new TRPCError({ code: 'FORBIDDEN', message: suspended.message, cause: suspended })
}

/** What a write answers while a server move fences the store (POD-7368, condition 4). */
export const SERVER_BEING_MOVED =
  'The server is being moved. Changes are refused until the move ends; reading still works.'

/** Whether a fault is SQLite refusing a write on a read-only connection, however wrapped. */
function readOnlyDatabaseFault(error: unknown): boolean {
  let cause = error
  for (let depth = 0; cause instanceof Error && depth < 8; depth += 1) {
    if (/attempt to write a readonly database/i.test(cause.message)) return true
    if ((cause as { code?: unknown }).code === 'SQLITE_READONLY') return true
    cause = cause.cause
  }
  return false
}

/**
 * A write a server move's fence refused (`PRAGMA query_only` on the store) answers
 * `SERVICE_UNAVAILABLE` (503) with a plain sentence, never the database's own error. Only while
 * the fence is held: a read-only fault at any other time is a fault.
 */
export function movingInPlaceOfFault(error: TRPCError, fenced: boolean): TRPCError | undefined {
  if (!fenced || !isUnexpectedFailure(error) || !readOnlyDatabaseFault(error.cause))
    return undefined
  return serverMoveRefusal(error.cause)
}

export function serverMoveRefusal(cause?: unknown): TRPCError {
  return new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: SERVER_BEING_MOVED, cause })
}

/**
 * WHO CALLS AND WHICH PROCEDURE (POD-8545): the call's log records name the kind of principal
 * it resolved (`member`, `agent`, `system`; never a name), narrowing the edge's guess, and its
 * database statements name the procedure as their route (`trpc.<path>`,
 * store/executor/query-tags.ts).
 */
const callNamed = core.middleware(async ({ ctx, path, next }) =>
  // A test's hand-built context may carry none; a request's always does.
  runWithWorkLog(ctx.principal ? { principal: principalKind(ctx.principal) } : {}, () =>
    runWithQueryRouteNamed(`trpc.${path}`, () => next()),
  ),
)

/**
 * A procedure the machine child answers (POD-8168): a self-hosted parent passes the call on, with
 * its raw input, and answers with the child's result. Never a subscription; never in the child,
 * whose context names no child.
 */
const toMachineChild = core.middleware(async ({ ctx, path, type, getRawInput, signal, next }) => {
  if (ctx.machineChildCall === undefined || type === 'subscription' || !runsInMachineChild(path)) {
    return await next()
  }
  const data = await ctx.machineChildCall({
    path,
    type,
    input: await getRawInput(),
    ...(signal ? { signal } : {}),
  })
  // tRPC's own success result (`{ ok, data, marker }`); the marker is a type brand only.
  return { ok: true, data, marker: undefined } as unknown as Awaited<ReturnType<typeof next>>
})

/**
 * A SUPPORT MEMBER'S CALL (POD-8549, `support-access.ts`): refused unless the procedure's support
 * rule says `read`, a procedure without a rule included (default deny), and recorded on the
 * workspace's audit trail either way. Before the machine child: a refused call goes nowhere.
 */
const supportRules = core.middleware(async ({ ctx, path, type, next }) => {
  if (!isSupportPrincipal(ctx.principal)) return await next()
  const allowed = supportMayCall(path, type)
  await ctx.supportAccess?.(`trpc ${path}`, allowed ? 'applied' : 'refused')
  if (!allowed) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Podium support can only read this workspace.',
    })
  }
  return await next()
})

/** The base procedure: the always-on timing middleware, the support rules, the operation
 *  scope, and refusals answered as refusals. */
const baseProcedure = core.procedure
  .use(rpcTiming)
  .use(callNamed)
  .use(supportRules)
  .use(toMachineChild)
  .use(oneOperation)
  .use(refusals)

// ---------------------------------------------------------------------------
// The query-only builder (ADR 12 D9, POD-6593)
// ---------------------------------------------------------------------------

/** tRPC's own (unexported) `IntersectIfDefined`, which its builder chains with. */
type IntersectIfDefined<A, B> = A extends UnsetMarker
  ? B
  : B extends UnsetMarker
    ? A
    : Simplify<A & B>

/**
 * A procedure builder with NO `.mutation`: `.input`, `.output`, `.meta` and
 * `.use` chain to another query-only builder, and it ends in `.query` or
 * `.subscription`. It is the builder every module gets as `t.procedure`, so a
 * module cannot build a write route: every write route is generated from a
 * registration by `modules/write-routes/`, which alone holds the full builder
 * ({@link writeProcedureBuilder}). `write-routes.typecheck.ts` holds the
 * missing `.mutation` with `@ts-expect-error`.
 *
 * The signatures are tRPC's own (`ProcedureBuilder`), without its compile-time
 * refusal to chain an optional parser onto a required one.
 */
export interface QueryProcedureBuilder<C, M, CO, II, IO, OI, OO> {
  input<$P extends Parser>(
    schema: $P,
  ): QueryProcedureBuilder<
    C,
    M,
    CO,
    IntersectIfDefined<II, inferParser<$P>['in']>,
    IntersectIfDefined<IO, inferParser<$P>['out']>,
    OI,
    OO
  >
  output<$P extends Parser>(
    schema: $P,
  ): QueryProcedureBuilder<
    C,
    M,
    CO,
    II,
    IO,
    IntersectIfDefined<OI, inferParser<$P>['in']>,
    IntersectIfDefined<OO, inferParser<$P>['out']>
  >
  meta(meta: M): QueryProcedureBuilder<C, M, CO, II, IO, OI, OO>
  use<$CO>(
    fn: MiddlewareBuilder<Overwrite<C, CO>, M, $CO, IO> | MiddlewareFunction<C, M, CO, $CO, IO>,
  ): QueryProcedureBuilder<C, M, Overwrite<CO, $CO>, II, IO, OI, OO>
  query: ProcedureBuilder<C, M, CO, II, IO, OI, OO, false>['query']
  subscription: ProcedureBuilder<C, M, CO, II, IO, OI, OO, false>['subscription']
}

/** The query-only view of a full builder. */
type QueryOnly<B> =
  B extends ProcedureBuilder<
    infer C,
    infer M,
    infer CO,
    infer II,
    infer IO,
    infer OI,
    infer OO,
    false
  >
    ? QueryProcedureBuilder<C, M, CO, II, IO, OI, OO>
    : never

/** The builder modules get: queries only. */
export type ModuleProcedureBuilder = QueryOnly<typeof baseProcedure>

/** The shared tRPC core: identical to `initTRPC.create()` except `procedure`
 *  carries the always-on timing middleware and the operation scope, and builds
 *  QUERIES only ({@link QueryProcedureBuilder}). */
export const t = {
  ...core,
  procedure: baseProcedure as ModuleProcedureBuilder,
}

/** The builder a write route is built from. */
export type WriteProcedureBuilder = typeof baseProcedure

/**
 * The full builder for the write-route generator. This is code, shared safely
 * by every workspace; getting it never claims process-wide mutable state.
 * `write-routes.test.ts` restricts this export's caller to the generator, and
 * module procedures keep their query-only type.
 */
export function writeProcedureBuilder(): WriteProcedureBuilder {
  return baseProcedure
}
