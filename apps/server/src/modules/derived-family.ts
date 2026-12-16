import type { AnyCommandContract, TransportTag } from '@podium/commands'
import type { UserId } from '@podium/model'
import type { TRPCMutationProcedure, TRPCQueryProcedure } from '@trpc/server'
import type { z } from 'zod'
import type { ApiServices } from '../api-services'
import type { Capability } from '../issue-authz'
import {
  ownedSessionIds,
  type PrivateResourceAccess,
  privateResourceAccess,
  type SessionReach,
} from '../private-resources'
import type { RepoRegistry } from '../repo-registry'
import type { ServerCapabilities } from '../server-mode'
import type { SessionStore } from '../store'
import type { UsersRepository } from '../store/users'
import { syncFeedPrincipal } from '../sync/route-support'
import { type Context, t } from '../trpc'
import type { MachineQueryService } from './machine-queries/service'
import { sessionStatePrincipalFor } from './sessions/session-state/registry'

/**
 * THE STATE A FAMILY MAY SELECT FROM — the whole of it, and deliberately a
 * closed list rather than the request context.
 *
 * `services` is the composed service seam. `repos` is the repo registry, which is
 * ALSO an api service (`ApiServices.repos`, POD-8196, built once per workspace and
 * put on every context) that never made it onto `ApiServices`. Two families here — `files` and `hosts` — need it for the
 * repo-root allowlist, and the honest options were to widen `ApiServices`
 * for everyone or to name it here. Naming it here is the smaller claim: it does
 * not change the seam eight other issues depend on, and it keeps the property
 * that matters, which is that a handler is handed STATE and never a `ctx`.
 *
 * What is NOT on this bundle is the point of it. There is no `capability`, no
 * `overrideScope`, no live part — so a handler built through this file cannot
 * make an authorization decision even by accident, and cannot reach a session
 * object, a terminal or a machine connection (POD-8190).
 * Authorization is the contract's and the service's; this bundle is state.
 */
export interface FamilyState {
  /**
   * WHAT A REQUEST MAY REACH (POD-8186): the workspace's database services, in every process
   * that serves the request (`api-services.ts`).
   */
  readonly services: ApiServices
  readonly repos: RepoRegistry
  /** Server installation capabilities, distinct from the caller's authority. */
  readonly capabilities?: ServerCapabilities | undefined
  /**
   * The opt-in telemetry emitter, present only when the server was
   * assembled with one. On the bundle for the same reason as `repos`: exactly one
   * family (`telemetry.preview`) needs it, and naming it here is a smaller claim
   * than widening `ApiServices`. Optional, so contexts without one — tests,
   * the in-process MCP caller — simply have no preview, which is the shipped
   * behaviour.
   *
   * CONSENT STATE IS NOT HERE and must not be: it is read from `config.json` by
   * the instance service, never from the request, because turning telemetry off
   * has to work with no server.
   */
  readonly telemetry?: Context['telemetry']
  /**
   * The durable store. On the bundle because four families genuinely read it —
   * `accounts` (the credential rows), and the per-user `pins` / `snoozes` /
   * `tabs` lists — and because `ApiServices` composes SERVICES while these
   * are store tables with no service in front of them.
   *
   * THIS IS THE ONE MEMBER THAT COULD BECOME A BACK DOOR, so it is worth saying
   * what stops it. `store` is the same object `ctx.workspace.store`
   * resolves to; naming it here does not narrow what a determined handler could
   * touch. What it buys is that the reach is DECLARED — a family that wants the
   * store selects it in its `service` function, in one line a reviewer can see,
   * instead of spelling `ctx.workspace.store` inline in a procedure body
   * where no audit attributes it to a family. Putting a service in front of each
   * of these tables is the right end state and is POD-1071's ownership work, not
   * a router cutover's.
   */
  readonly store: SessionStore
  /**
   * The machine query service a member's ask goes through (POD-8102): it checks access from
   * stored facts and asks over this process's link or relays to the link holder (POD-8030).
   */
  readonly machineQueries: MachineQueryService
  /**
   * ACCOUNTS AND THEIR CREDENTIALS — the member this bundle gained at POD-1554, when
   * `auth.setPassword` stopped writing one password for the whole instance and started
   * writing the CALLER's. `instance` is the one family that reads it. It is the
   * repository rather than a narrowed "credential writer" because the same family also
   * asks whether the caller is an admin, and two seams onto one table would be a second
   * place for the answer to drift.
   *
   * Optional: a server can be assembled without a user store, and the commands refuse
   * rather than inventing an account (see `InstanceService.requireAccountStore`).
   */
  readonly users?: UsersRepository | undefined
  /** A member's password and address, through their account (POD-6746). */
  readonly credentials?: import('../identity/member-credentials').MemberCredentials | undefined
  /** Is login required on this instance — `credentialsRequired()` from server.ts,
   *  the ONE joined reader of open mode and per-user credentials. */
  readonly loginRequired?: (() => boolean | Promise<boolean>) | undefined
  readonly loginPolicy?: Context['loginPolicy'] | undefined
  readonly hostLocalRequest?: boolean | undefined
  /**
   * THE INSTANCE'S OWN LIFECYCLE, and the ability to turn it over (POD-2766).
   *
   * The pair `setup.activate` needs, and the two members that make this bundle
   * widen in a diff a reviewer sees — which is what the header above asks for.
   * `readiness` is a live reader rather than a value: the command refuses an
   * instance that is not activation-pending, and a snapshot would let a stale
   * screen restart a deployment that had already recovered.
   *
   * Both optional. A server assembled without them (tests, the in-process MCP
   * caller) refuses to activate rather than reporting a restart that never
   * happened.
   */
  readonly readiness?: Context['readiness']
  readonly requestCoordinatorRestart?: Context['requestCoordinatorRestart']
  readonly handOffActivation?: Context['handOffActivation']
  /**
   * THE UPDATE AND OPERATION PORTS. The update fleet, space preview, proposal and
   * operation reads run only in the process that holds the update rollout (the
   * self-hosted machine child, POD-8168); a hosted or api-only process has none
   * and refuses or reads rows as before. Named here so the families build their
   * reads through the query table without reaching the request context.
   */
  readonly updateRollout?: Context['updateRollout']
  readonly updateBackup?: Context['updateBackup']
  readonly serverPlacement?: Context['serverPlacement']
  readonly serverInstallKind?: Context['serverInstallKind']
  readonly desktopSupervised?: Context['desktopSupervised']
  readonly servedWebDigest?: Context['servedWebDigest']
  readonly servedMobileWeb?: Context['servedMobileWeb']
  readonly prepareCoordinatorUpdate?: Context['prepareCoordinatorUpdate']
  readonly requestWebRebuild?: Context['requestWebRebuild']
  readonly requestDestBundle?: Context['requestDestBundle']
  readonly updatePreparation?: Context['updatePreparation']
  readonly releaseProposal?: Context['releaseProposal']
  /**
   * PODIUM CONNECT'S PUBLISHER, for one family: `setup.complete` writes the
   * public URL and prods it so the new URL is published now rather than on the
   * publisher's 5-minute tick (POD-4640). Optional, like `readiness`: a server
   * assembled without Connect (tests, the in-process MCP caller) simply has
   * nothing to prod.
   */
  readonly connect?: Context['connect']
  readonly tunnelHealth?: Context['tunnelHealth']
  /**
   * THIS PROCESS's event-loop accounting rings (loop design §7.2), for
   * `perf.snapshot`. On the bundle for the same reason as `repos` and
   * `telemetry`: exactly one family reads it, and naming it here is a smaller
   * claim than widening `ApiServices` — the handle is a property of the
   * PROCESS, not a composed service, and the registry composes services.
   *
   * Optional, and absence is a real state rather than a missing wire: at profile
   * level `off` nothing is installed, so there is no handle to pass.
   */
  readonly loopAccounting?: Context['loopAccounting']
  /** The process that answers, which `perf.*` names (POD-8164). */
  readonly answeringProcess?: Context['answeringProcess']
  /** The loop minutes of the daemons linked to this process, for `perf.snapshot` (POD-8164). */
  readonly linkedLoopMinutes?: Context['linkedLoopMinutes']
  /**
   * WHO IS ASKING — IDENTITY ONLY, and the shape is narrow on purpose.
   *
   * Four reads need to know whose rows to return or whose access to log:
   * `pins.list`, `snoozes.list`, `tabs.listOrders` (POD-380 keyed these per user
   * — the list is the CALLER's pins, not the instance's) and the read-toolkit
   * procs, which stamp the reader into their event log.
   *
   * THIS IS DELIBERATELY NOT `SessionStatePrincipal`, which was the first draft and
   * was wrong: that type CARRIES THE CAPABILITY inside it, so putting it here
   * would have handed every handler the authority object while a comment above it
   * claimed the opposite. Two fields, both names, no scope, no role, no override
   * flag — a handler can say whose row it wants and cannot decide whether it may
   * have it. If a handler ever wants to make a DECISION from this, that is the
   * signal the decision belongs in a contract or a service, not that this member
   * should grow back toward the capability.
   */
  readonly caller: {
    readonly userId: UserId
    /** Passed opaque to SessionStateService, which owns the visibility decision. */
    readonly sessionState: ReturnType<typeof sessionStatePrincipalFor>
    /** The capability's OWN field type, not a widened `string | null`. The first
     *  draft widened it and tsgo caught the consequence immediately: the read
     *  toolkit takes a branded `ReaderRef`, so a widened id would have forced a
     *  cast at three call sites — which is how a brand quietly stops meaning
     *  anything. */
    readonly actorSessionId: Capability['actorSessionId']
  }
  readonly feedPrincipal?: import('@podium/protocol').Principal
  /**
   * THE CALLER'S PRIVATE-CLASS DECISIONS (POD-6284), bound to this request's
   * principal: does the caller own this session, may it read checkouts on this
   * machine. A decision function rather than the capability, so a handler can
   * ask about one resource and still cannot see or widen the authority itself.
   */
  readonly privateAccess: PrivateResourceAccess
  /**
   * Who is asking, whole, for a family whose write is a record created AS the
   * caller through the entry point (`interactions.answer` creates a
   * `session.answer` effect record, POD-6415). The entry point decides on it;
   * the handler only passes it on, so this is not a decision made here.
   */
  readonly principal: Context['principal']
}

// ---------------------------------------------------------------------------
// What a family declares
// ---------------------------------------------------------------------------

/** One contract joined to the service method that implements it. The handler
 *  takes the service and the PARSED input, and nothing else — see the header. */
export interface DerivedCommand<Svc> {
  readonly contract: AnyCommandContract
  // biome-ignore lint/suspicious/noExplicitAny: the table is heterogeneous by
  // construction; each entry's input type is pinned by its own contract through
  // the `satisfies` in the family's registry, and re-derived per command below.
  readonly handler: (svc: Svc, input: any) => unknown
}

/** One read, declared with the transports that serve it. NOT a contract: a
 *  `visibility` class describes what a command WRITES and a read writes nothing. */
export interface DerivedQuery<Svc> {
  readonly input: z.ZodTypeAny
  readonly exposure: readonly TransportTag[]
  // biome-ignore lint/suspicious/noExplicitAny: same erasure as `handler`, and
  // the per-query types are re-derived by `QueryProcedures` below. The options carry the
  // caller's session reach (POD-8700), which a read about sessions must filter by.
  readonly run: (svc: Svc, input: any, options: DerivedQueryOptions) => unknown
}

/**
 * THE TABLE CONSTRAINTS DO NOT MENTION THE SERVICE TYPE, and that is load-bearing
 * rather than sloppy.
 *
 * The first draft constrained the tables as `Record<string, DerivedCommand<Svc>>`,
 * which reads better and does not work: `Svc` then appears in the constraint of
 * one parameter and in the return type of another, TypeScript cannot solve the
 * two together, and it silently infers `Svc = unknown` — at which point every
 * derived procedure's output widens to `unknown` and `apps/web` loses `AppRouter`
 * inference on the whole family. That is POD-732's failure exactly: the damage
 * lands at the call sites, not here.
 *
 * So the service type is inferred from the SELECTOR alone, and the handler/service
 * pairing is checked where the shipped families already check it — in each
 * family's registry, by `satisfies Record<…ContractName, …Command>` over
 * `DerivedCommand<TheService>`. Nothing is unchecked; the check just lives where
 * it can be solved.
 */
// biome-ignore lint/suspicious/noExplicitAny: see the note above — the service
// parameter is deliberately unconstrained here so it stays inferrable from the
// selector; each family's registry pins it with `satisfies`.
export type AnyDerivedCommand = {
  readonly contract: AnyCommandContract
  readonly handler: (...args: any[]) => unknown
}
// biome-ignore lint/suspicious/noExplicitAny: as above.
export type AnyDerivedQuery = {
  readonly input: z.ZodTypeAny
  readonly exposure: readonly TransportTag[]
  readonly run: (...args: any[]) => unknown
}

// ---------------------------------------------------------------------------
// The procedure types — why they are mapped rather than written out
// ---------------------------------------------------------------------------

/**
 * `AppRouter` inference is what makes `api.approvals.approve.mutate(…)` checked at
 * all in `apps/web`. A naive derivation types every result `unknown`, and the
 * damage lands silently at every call site rather than here — POD-732 hit exactly
 * this and its note is the reason these are mapped types over the TABLES: the
 * input comes off the contract's own schema instance and the output off the joined
 * handler's return type, so neither is written down a second time and a twelfth
 * command appears without anyone editing a declaration.
 */
export type MutationProcedures<C extends Record<string, AnyDerivedCommand>> = {
  [N in keyof C]: TRPCMutationProcedure<{
    meta: unknown
    input: z.input<C[N]['contract']['input']>
    output: Awaited<ReturnType<C[N]['handler']>>
  }>
}

export type QueryProcedures<Q extends Record<string, AnyDerivedQuery>> = {
  [N in keyof Q]: TRPCQueryProcedure<{
    meta: unknown
    input: z.input<Q[N]['input']>
    output: Awaited<ReturnType<Q[N]['run']>>
  }>
}

export type FamilyProcedures<
  C extends Record<string, AnyDerivedCommand>,
  Q extends Record<string, AnyDerivedQuery>,
> = MutationProcedures<C> & QueryProcedures<Q>

/**
 * Everything a family declares. `family` is the router key, used only in the
 * failure messages — a throw that cannot say WHICH surface is broken costs the
 * next reader the grep this file was written to make unnecessary.
 */
export interface DerivedFamily<
  Svc,
  C extends Record<string, AnyDerivedCommand>,
  Q extends Record<string, AnyDerivedQuery>,
> {
  readonly family: string
  /** THE ONE READ OF THE STATE SEAM for every family built through here, and the
   *  ONLY place the service type is pinned — see the note on `AnyDerivedCommand`.
   *  Most families select a single service (`(s) => s.services.approvals`); the two
   *  that genuinely need a second return a small record naming exactly what they
   *  use, so the widening is visible in the family rather than in this file. */
  readonly service: (state: FamilyState) => Svc
  readonly commands: C
  readonly queries: Q
  /**
   * REFUSE A COMMAND BELOW ITS CONTRACT'S `roleFloor` before the handler runs
   * (POD-6298). For a family whose service does not check the floor itself: a
   * human caller (or an agent, through its human) whose live account role is
   * below `admin` is refused an admin-floor command. A system principal passes.
   * Opt-in per family, so a family that already gates in its service or its
   * own authz is not checked twice.
   */
  readonly enforceRoleFloor?: boolean
}

/** A family as the query builder reads it: its queries and their service. */
export type DerivedQueryFamily<Svc, Q extends Record<string, AnyDerivedQuery>> = Omit<
  DerivedFamily<Svc, Record<never, AnyDerivedCommand>, Q>,
  'commands'
>

// ---------------------------------------------------------------------------
// The builder
// ---------------------------------------------------------------------------

/**
 * The both-directions membership check, run at MODULE LOAD against the object
 * that will actually be SERVED.
 *
 * The second direction is the one that matters and it is not symmetry for its own
 * sake. Without it an EMPTY surface satisfies every claim this builder makes —
 * POD-732's "an empty router satisfies every absence claim perfectly". The first
 * loop reads `built`, so an empty object FAILS it rather than passing it.
 *
 * At load and not at call time, deliberately: a procedure that refuses everything
 * at runtime is the "green gate that stopped looking" failure mode, and it looks
 * identical to a procedure nobody happened to call.
 */
export function assertSurfaceMatchesDeclarations(
  family: string,
  commands: Record<string, Pick<AnyDerivedCommand, 'contract'>>,
  queries: Record<string, AnyDerivedQuery>,
  built: Record<string, unknown>,
): void {
  for (const [name, command] of Object.entries(commands)) {
    const declared = command.contract.exposure.includes('trpc')
    const present = built[name] !== undefined
    if (declared && !present) {
      throw new Error(
        `${family}.${name}: the contract declares trpc exposure but the derived router would not serve it`,
      )
    }
    if (!declared && present) {
      throw new Error(
        `${family}.${name}: the derived router serves it, but its contract does not declare trpc exposure`,
      )
    }
  }
  for (const [name, query] of Object.entries(queries)) {
    const declared = query.exposure.includes('trpc')
    const present = built[name] !== undefined
    if (declared && !present) {
      throw new Error(
        `${family}.${name}: the query table declares trpc exposure but the derived router would not serve it`,
      )
    }
    if (!declared && present) {
      throw new Error(
        `${family}.${name}: the derived router serves it, but its query table entry does not declare trpc exposure`,
      )
    }
  }
  // A NAME CANNOT BE BOTH, and this is checked rather than assumed. tRPC would
  // silently keep whichever spread landed last, so a write shadowed by a read of
  // the same name would serve as a QUERY — which is precisely how a mutation
  // hides from an audit that checks procedure type.
  for (const name of Object.keys(commands)) {
    if (Object.hasOwn(queries, name)) {
      throw new Error(
        `${family}.${name} is declared as BOTH a command and a query — one name cannot be two procedures, and the surviving spread would decide the wire verb silently`,
      )
    }
  }
}

/**
 * Every procedure a family serves, built by iterating its TABLES — spread into
 * `router.ts`, which after this issue contains no procedure of its own for any
 * family built here.
 *
 * A twelfth command is served because it was DECLARED, and the only way to remove
 * a procedure is to remove its declaration. That is the property the whole phase
 * is buying, and it is why this function takes tables rather than a list of names.
 */
/**
 * THE ONE PLACE A REQUEST CONTEXT BECOMES FAMILY STATE.
 *
 * Every derived procedure in every family built through this file goes through
 * this function, and it is the only line in the server that reads `ctx.workspace`
 * on behalf of a derived transport. That is what the "one documented access
 * pattern" criterion means operationally: not that reach-through is forbidden by
 * convention, but that there is exactly one function to audit, and a family that
 * wanted more would have to widen `FamilyState` in a diff a reviewer sees.
 *
 * It was two identical literals for about ten minutes, which is precisely how
 * these things drift — one gains a member and the other does not, and the reads
 * and the writes of the same family start seeing different state.
 */
const callerUserId = (ctx: Context): UserId => {
  if (ctx.principal?.kind === 'user') return ctx.principal.user
  if (ctx.principal?.kind === 'agent' && ctx.principal.onBehalfOf) return ctx.principal.onBehalfOf
  throw new Error('authenticated human principal is required')
}

/** The private-class decisions for this request's caller, over the live rows. */
export const privateResourceAccessFor = (ctx: Context): PrivateResourceAccess =>
  privateResourceAccess(
    {
      // Rows (POD-8162): the data composition's store and the api services' machines.
      sessionOwnerUserId: async (sessionId) =>
        (await ctx.workspace.store.sessions.getSession(sessionId))?.ownerUserId,
      machines: ctx.workspace.services.machines,
    },
    ctx.principal,
  )

// THE DATA COMPOSITION'S PARTS (POD-8186, POD-8190): every process that serves the request has
// them, and none of them reaches the live part.
export const familyState = (ctx: Context): FamilyState => ({
  services: ctx.workspace.services,
  repos: ctx.repos,
  capabilities: ctx.workspace.capabilities,
  telemetry: ctx.telemetry,
  store: ctx.workspace.store,
  ...(ctx.users ? { users: ctx.users } : {}),
  ...(ctx.workspace.credentials ? { credentials: ctx.workspace.credentials } : {}),
  get machineQueries() {
    return ctx.machineQueries()
  },
  ...(ctx.loginRequired ? { loginRequired: ctx.loginRequired } : {}),
  ...(ctx.loginPolicy ? { loginPolicy: ctx.loginPolicy } : {}),
  hostLocalRequest: ctx.hostLocalRequest,
  ...(ctx.readiness ? { readiness: ctx.readiness } : {}),
  ...(ctx.requestCoordinatorRestart
    ? { requestCoordinatorRestart: ctx.requestCoordinatorRestart }
    : {}),
  ...(ctx.handOffActivation ? { handOffActivation: ctx.handOffActivation } : {}),
  ...(ctx.updateRollout ? { updateRollout: ctx.updateRollout } : {}),
  ...(ctx.updateBackup ? { updateBackup: ctx.updateBackup } : {}),
  ...(ctx.serverPlacement ? { serverPlacement: ctx.serverPlacement } : {}),
  ...(ctx.serverInstallKind ? { serverInstallKind: ctx.serverInstallKind } : {}),
  ...(ctx.desktopSupervised ? { desktopSupervised: true } : {}),
  ...(ctx.servedWebDigest ? { servedWebDigest: ctx.servedWebDigest } : {}),
  ...(ctx.servedMobileWeb ? { servedMobileWeb: ctx.servedMobileWeb } : {}),
  ...(ctx.prepareCoordinatorUpdate
    ? { prepareCoordinatorUpdate: ctx.prepareCoordinatorUpdate }
    : {}),
  ...(ctx.requestWebRebuild ? { requestWebRebuild: ctx.requestWebRebuild } : {}),
  ...(ctx.requestDestBundle ? { requestDestBundle: ctx.requestDestBundle } : {}),
  ...(ctx.updatePreparation ? { updatePreparation: ctx.updatePreparation } : {}),
  ...(ctx.releaseProposal ? { releaseProposal: ctx.releaseProposal } : {}),
  ...(ctx.loopAccounting ? { loopAccounting: ctx.loopAccounting } : {}),
  ...(ctx.answeringProcess ? { answeringProcess: ctx.answeringProcess } : {}),
  ...(ctx.linkedLoopMinutes ? { linkedLoopMinutes: ctx.linkedLoopMinutes } : {}),
  ...(ctx.connect ? { connect: ctx.connect } : {}),
  ...(ctx.tunnelHealth ? { tunnelHealth: ctx.tunnelHealth } : {}),
  caller: {
    userId: callerUserId(ctx),
    sessionState: sessionStatePrincipalFor(ctx.principal),
    actorSessionId: ctx.capability.actorSessionId,
  },
  feedPrincipal: syncFeedPrincipal(ctx.principal),
  get privateAccess() {
    return privateResourceAccessFor(ctx)
  },
  principal: ctx.principal,
})

/**
 * WHICH SESSIONS THE CALLER MAY REACH (POD-8700) — handed to every derived query beside its
 * input, because a query's service selector narrows the state and a read about sessions must
 * still filter to the caller's own. Sessions are private (design §2.3, POD-6283): the person
 * behind the caller reaches the sessions they own and no other, admin or not. This is the rule
 * the feed applies to the same rows (`feed-visibility.ts`, `maySeeSession`) and the one
 * `mayReachPrivate` decides everywhere else; a missing session answers false, like somebody
 * else's, so a refusal reads as absence.
 */
export type { SessionReach } from '../private-resources'

/** What the builder hands a query beside its input. */
export interface DerivedQueryOptions {
  readonly signal?: AbortSignal | undefined
  readonly reach: SessionReach
}

/** The caller's reach, from the one place a request becomes family state. */
export const sessionReachOf = (
  state: Pick<FamilyState, 'caller' | 'privateAccess' | 'store'>,
): SessionReach => ({
  owner: state.caller.userId,
  reaches: async (sessionId) => await state.privateAccess.ownsSession(sessionId),
  reachable: async (sessionIds) =>
    await ownedSessionIds(state.store.sessions, state.caller.userId, sessionIds),
})

/**
 * EVERY QUERY THIS BUILDER SERVES, by `family.name` (POD-8700). Filled as each family is
 * built, at module load, so `derived-query-reach.test.ts` can hold every served query to a
 * declared answer on session reach: a new query that nobody classified fails there by name.
 */
const SERVED_QUERIES = new Map<string, AnyDerivedQuery>()

/** The queries served through {@link derivedFamilyProcedures} so far, by `family.name`. */
export const servedDerivedQueries = (): ReadonlyMap<string, AnyDerivedQuery> => SERVED_QUERIES

/**
 * A family's QUERIES, built from its query table. Its writes are not built here
 * (ADR 12 D9, POD-6593): every write route is generated from a registration by
 * `write-routes/`, and a family composes those routes beside these and checks
 * the whole surface with {@link assertSurfaceMatchesDeclarations}.
 */
export function derivedFamilyProcedures<Svc, Q extends Record<string, AnyDerivedQuery>>(
  spec: DerivedQueryFamily<Svc, Q>,
): QueryProcedures<Q> {
  const built: Record<string, unknown> = {}

  for (const [name, query] of Object.entries(spec.queries)) {
    if (!query.exposure.includes('trpc')) continue
    SERVED_QUERIES.set(`${spec.family}.${name}`, query)
    // THE ONE ACCESS PATTERN: the seam is read here, the service is handed to
    // the query, and the query never sees a ctx.
    // The reach is handed to EVERY query (POD-8700): a read that returns anything about a
    // session filters to the sessions this caller may reach, the rule the feed applies.
    built[name] = t.procedure.input(query.input).query(({ ctx, input, signal }) => {
      const state = familyState(ctx)
      return query.run(spec.service(state), input, { signal, reach: sessionReachOf(state) })
    })
  }

  assertSurfaceMatchesDeclarations(spec.family, {}, spec.queries, built)
  return built as QueryProcedures<Q>
}

export function queryProcedures<Q extends Record<string, AnyDerivedQuery>>(
  family: string,
  queries: Q,
): QueryProcedures<Q> {
  return derivedFamilyProcedures({ family, service: (state) => state, queries })
}
