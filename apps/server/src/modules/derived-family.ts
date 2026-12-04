import { syncFeedPrincipal } from '../sync/route-support'

/**
 * THE ONE DERIVED-FAMILY BUILDER (POD-314, the 3.4 cutover).
 *
 * Eight families landed their cutovers one at a time — sessions, workflows,
 * issues, mail, superagent, fleet, specs, settings — and each wrote its own
 * `modules/<family>/trpc.ts`. Read side by side, seven of those files are the
 * same file: iterate a contract table, check `exposure.includes('trpc')`, build
 * `t.procedure.input(contract.input).mutation(…)`, assert membership in both
 * directions, return the record. This issue had eleven more families to migrate,
 * and writing that file an eleventh time would have made nineteen copies of one
 * decision.
 *
 * So the shape is factored ONCE, here, and the eleven declare only what actually
 * differs between them: which table, which service, which queries.
 *
 * ---------------------------------------------------------------------------
 * THIS IS CONSUMING THE FRAMEWORK, NOT REDESIGNING IT
 * ---------------------------------------------------------------------------
 *
 * Nothing below invents a rule. Every claim it makes is one an existing family
 * already makes in its own words:
 *
 *  - exposure is default-closed and checked at MODULE LOAD (`modules/workflows/trpc.ts`)
 *  - membership is checked in BOTH directions against the object that will
 *    actually be served, so an EMPTY surface fails rather than passes
 *    (`modules/settings/trpc.ts`, POD-732's "an empty router satisfies every
 *    absence claim perfectly")
 *  - output types are read off the JOINED HANDLER so `AppRouter` inference
 *    survives the derivation (`modules/workflows/trpc.ts`)
 *  - a query is served because its table entry names the transport, and queries
 *    are NOT contracts because a visibility class describes what a command WRITES
 *    (`modules/workflows/queries.ts`)
 *
 * The eight existing families are deliberately NOT rewritten onto this builder.
 * That would be a nineteen-file diff through eight other issues' cutovers in the
 * one commit that has to be graded as behaviour-preserving, and three of them
 * (fleet's `serverRole` gate, sessions' session-state class, mail's action/verb
 * agreement check) have per-family rules this builder does not model. What it
 * does model is the shape the other eleven share exactly.
 *
 * ---------------------------------------------------------------------------
 * WHY THE SERVICE ARRIVES AS A SELECTOR, AND WHAT THAT BUYS
 * ---------------------------------------------------------------------------
 *
 * `service: (m) => m.approvals` rather than each family reaching for its own
 * state. That is the acceptance criterion "one documented access pattern" made
 * structural rather than asserted: the module seam is read in ONE place in this
 * file, and a family module cannot reach `ctx.registry.sessionStore` or
 * `ctx.registry.modules` because it never sees a `ctx` at all. A handler receives
 * its service and its parsed input; there is no third thing for it to reach
 * through.
 *
 * That is also what makes the no-side-door claim checkable. A handler in a joined
 * table is a function on a service, reachable only by a transport that walks a
 * table — `scripts/audit-derived-families.ts` proves it by resolving the RUNNING
 * objects, not by grepping for an absence.
 */

import type { AnyCommandContract, TransportTag } from '@podium/commands'
import type { UserId } from '@podium/model'
import type { Principal } from '@podium/protocol'
import type { TRPCMutationProcedure, TRPCQueryProcedure } from '@trpc/server'
import type { z } from 'zod'
import type { Capability } from '../issue-authz'
import { type PrivateResourceAccess, privateResourceAccess } from '../private-resources'
import type { RegistryModules, SessionRegistry } from '../relay'
import type { RepoRegistry } from '../repo-registry'
import type { ServerCapabilities } from '../server-mode'
import type { UsersRepository } from '../store/users'
import { type Context, mods, t } from '../trpc'
import { sessionStatePrincipalFor } from './sessions/session-state/registry'

/**
 * THE STATE A FAMILY MAY SELECT FROM — the whole of it, and deliberately a
 * closed list rather than the request context.
 *
 * `modules` is the composed service seam. `repos` is the repo registry, which is
 * ALSO a singleton service (`new RepoRegistry(registry, store)`, built once at
 * assembly and put on every context) that simply never made it onto
 * `RegistryModules`. Two families here — `files` and `hosts` — need it for the
 * repo-root allowlist, and the honest options were to widen `RegistryModules`
 * for everyone or to name it here. Naming it here is the smaller claim: it does
 * not change the seam eight other issues depend on, and it keeps the property
 * that matters, which is that a handler is handed STATE and never a `ctx`.
 *
 * What is NOT on this bundle is the point of it. There is no `capability`, no
 * `overrideScope`, no `registry` — so a handler built through this file cannot
 * make an authorization decision even by accident, and cannot reach
 * `ctx.registry.sessionStore` because it has no `ctx` to reach through.
 * Authorization is the contract's and the service's; this bundle is state.
 */
export interface FamilyState {
  readonly modules: RegistryModules
  readonly repos: RepoRegistry
  /** Server installation capabilities, distinct from the caller's authority. */
  readonly capabilities?: ServerCapabilities | undefined
  /**
   * The opt-in telemetry emitter, present only when the server was
   * assembled with one. On the bundle for the same reason as `repos`: exactly one
   * family (`telemetry.preview`) needs it, and naming it here is a smaller claim
   * than widening `RegistryModules`. Optional, so contexts without one — tests,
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
   * `tabs` lists — and because `RegistryModules` composes SERVICES while these
   * are store tables with no service in front of them.
   *
   * THIS IS THE ONE MEMBER THAT COULD BECOME A BACK DOOR, so it is worth saying
   * what stops it. `store` is the same object `ctx.registry.sessionStore`
   * resolves to; naming it here does not narrow what a determined handler could
   * touch. What it buys is that the reach is DECLARED — a family that wants the
   * store selects it in its `service` function, in one line a reviewer can see,
   * instead of spelling `ctx.registry.sessionStore` inline in a procedure body
   * where no audit attributes it to a family. Putting a service in front of each
   * of these tables is the right end state and is POD-1071's ownership work, not
   * a router cutover's.
   */
  readonly store: SessionRegistry['sessionStore']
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
   * The hosted-runtime provider, absent on deployments with no cloud. On the
   * bundle for `repos`' reason — one family needs it — and left OPTIONAL rather
   * than defaulted here, because `CloudService` substitutes the disabled provider
   * at construction. Defaulting in two places is how the two diverge.
   */
  readonly cloud?: Context['cloud']
  /**
   * The workspace the edge bound this request to (`Context.boundWorkspace`),
   * absent only for callers that are not requests. A family that acts for a
   * workspace outside this database (`cloud`: the provider's tenant) reads it
   * here and never from its input (ADR 13).
   */
  readonly boundWorkspace?: Context['boundWorkspace']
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
   * claim than widening `RegistryModules` — the handle is a property of the
   * PROCESS, not a composed service, and the registry composes services.
   *
   * Optional, and absence is a real state rather than a missing wire: at profile
   * level `off` nothing is installed, so there is no handle to pass.
   */
  readonly loopAccounting?: Context['loopAccounting']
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
  /** The superagent service. On the bundle because it is a request-context
   *  service like the others and two reads need it; it is NOT on
   *  `RegistryModules`, which is why it is named here rather than selected
   *  through the module seam. */
  readonly superagent: Context['superagent']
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
  // the per-query types are re-derived by `QueryProcedures` below.
  readonly run: (svc: Svc, input: any) => unknown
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
   *  Most families select a single service (`(s) => s.modules.approvals`); the two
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
  commands: Record<string, AnyDerivedCommand>,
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
 * this function, and it is the only line in the server that reads `ctx.registry`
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
      sessionOwnerUserId: async (sessionId) =>
        (await ctx.registry.sessionStore.sessions.getSession(sessionId))?.ownerUserId,
      machines: mods(ctx).machines,
    },
    ctx.principal,
  )

export const familyState = (ctx: Context): FamilyState => ({
  modules: mods(ctx),
  repos: ctx.repos,
  capabilities: ctx.registry.capabilities,
  telemetry: ctx.telemetry,
  store: ctx.registry.sessionStore,
  ...(ctx.users ? { users: ctx.users } : {}),
  ...(ctx.registry.memberCredentials ? { credentials: ctx.registry.memberCredentials } : {}),
  ...(ctx.loginRequired ? { loginRequired: ctx.loginRequired } : {}),
  ...(ctx.loginPolicy ? { loginPolicy: ctx.loginPolicy } : {}),
  hostLocalRequest: ctx.hostLocalRequest,
  cloud: ctx.cloud,
  ...(ctx.boundWorkspace ? { boundWorkspace: ctx.boundWorkspace } : {}),
  ...(ctx.readiness ? { readiness: ctx.readiness } : {}),
  ...(ctx.requestCoordinatorRestart
    ? { requestCoordinatorRestart: ctx.requestCoordinatorRestart }
    : {}),
  ...(ctx.handOffActivation ? { handOffActivation: ctx.handOffActivation } : {}),
  ...(ctx.loopAccounting ? { loopAccounting: ctx.loopAccounting } : {}),
  ...(ctx.connect ? { connect: ctx.connect } : {}),
  ...(ctx.tunnelHealth ? { tunnelHealth: ctx.tunnelHealth } : {}),
  caller: {
    userId: callerUserId(ctx),
    sessionState: sessionStatePrincipalFor(ctx.principal),
    actorSessionId: ctx.capability.actorSessionId,
  },
  feedPrincipal: syncFeedPrincipal(ctx.principal),
  privateAccess: privateResourceAccessFor(ctx),
  principal: ctx.principal,
  superagent: ctx.superagent,
})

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
    // THE ONE ACCESS PATTERN: the seam is read here, the service is handed to
    // the query, and the query never sees a ctx.
    built[name] = t.procedure
      .input(query.input)
      .query(({ ctx, input, signal }) =>
        query.run(spec.service(familyState(ctx)), input, { signal }),
      )
  }

  assertSurfaceMatchesDeclarations(spec.family, {}, spec.queries, built)
  return built as QueryProcedures<Q>
}

/**
 * A QUERY-ONLY SURFACE — the same builder over the state bundle itself.
 *
 * Most of what `router.ts` still declares is reads: routers whose writes another
 * issue already derived (`superagent`, `settings`, `automations`,
 * `repos`, `discovery`), and routers that only ever had reads (`search`, `git`,
 * `usage`, `quota`, `features`, `sync`). They go through the SAME code path as
 * every derived family — same state bundle, same both-directions membership
 * check — rather than a second, laxer one, because a query-only shortcut is
 * exactly where a mutation would eventually be added without anyone noticing.
 */
export function queryProcedures<Q extends Record<string, AnyDerivedQuery>>(
  family: string,
  queries: Q,
): QueryProcedures<Q> {
  return derivedFamilyProcedures({ family, service: (state) => state, queries })
}
