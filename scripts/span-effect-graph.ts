/**
 * The span-effect call graph (POD-3332, epic POD-3221).
 *
 * WHAT THIS ANSWERS. Spec §6 rule 19 draws a line through a transaction body:
 * *if the transaction rolled back, would anything outside this process be wrong
 * for having seen this?* A `log.warn` recording a quarantined column: no, and it
 * stays. An event, a mail nudge, a cache mirror, a git round trip: yes, and it
 * moves to one of §3.3's post-commit mechanisms. POD-3260 classified every span
 * by hand and said plainly in its ledger §F that two spans
 * (`IssueAttachOrchestrator.execute`, `MaintenanceService.write`) have a fan-out
 * too deep to certify that way. This module is the tool that can.
 *
 * WHY A TYPE CHECKER AND NOT A SCAN. The execution method records POD-3257's
 * proof that a name-matching scan cannot carry a rule of this shape: it loses a
 * site the moment the call goes through a local `const` or a closure, and it
 * floods on `Map.get`. So every callee here is resolved with
 * `checker.getResolvedSignature(...).declaration` — the declaration, not the
 * text. A call through a local const resolves to the arrow it was assigned;
 * `Map.get` resolves into `lib.es*.d.ts` and is dropped by origin rather than by
 * a name list.
 *
 * THE SHAPE. Three passes, and the middle one is what makes it affordable:
 *
 *  1. **Index.** Every function-like node in the scanned files becomes a node
 *     carrying its call edges and its DIRECT capability hits. Nested functions
 *     are folded into their enclosing node (conservative: a callback that only
 *     runs later is still charged to the body that created it) with ONE
 *     exception — the argument subtree of `afterCommit`/`postCommit` and the
 *     registry's own `effect`/`followUp`/`commitApplication` is NOT walked,
 *     because that is precisely the code that has already been moved out.
 *  2. **Propagate.** Capability sets flow along the reversed call edges to a
 *     fixpoint, so a cycle converges instead of recursing and one union is
 *     shared by every root that reaches it. Each capability keeps the edge it
 *     arrived on, so a finding can print the call path that reaches it.
 *  3. **Roots.** Every call whose resolved callee is one of the declared span
 *     openers contributes its body callback as a root; a root reporting an
 *     observable capability is a finding.
 *
 * WHAT IT DELIBERATELY CANNOT SEE, stated here rather than discovered later:
 *
 *  - **A call through an interface or a function-typed property stops at the
 *    declaration.** `this.deps.artifacts.remove(...)` resolves to the port's
 *    member, not to whichever implementation the composition root injected.
 *    Following it would mean choosing an implementation the type does not name.
 *    So a port member is a LEAF, classified by {@link PORT_CAPABILITIES}, and a
 *    port member that is not classified is reported as `unknown` rather than
 *    silently passed. That is the honest boundary, and it is why the residue is
 *    a ledger and not a hidden assumption.
 *  - **Dynamic dispatch.** A callee reached only through `any`, a computed
 *    member, or a value the checker cannot give a signature for, is counted as
 *    `unresolved` and reported in the summary. It is not silently exempt.
 *  - **Reachability, not execution.** An edge is a call the body could make, not
 *    one it does make; a branch that never runs in practice still counts. The
 *    rule is deliberately over-approximate in that direction: a span body that
 *    CAN reach an observable effect is a span body somebody will one day drive
 *    into it.
 */

import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import ts from 'typescript'

/**
 * How a call's callee was classified once resolved — rule 19's question, asked
 * once per callee rather than once per call site.
 */
export type CapabilityKind =
  /**
   * If the transaction rolled back, something outside this process would be
   * wrong for having seen this. Rule 19 moves it to a post-commit mechanism.
   */
  | 'observable'
  /**
   * Nothing outside the process can tell it ran: a database statement, a pure
   * computation, a read, a write that is part of the same unit of work.
   */
  | 'contained'
  /**
   * Not observable under rule 19 (a diagnostic log), or observable but owned by
   * a DIFFERENT issue's model, which this rule must not pre-empt.
   */
  | 'exempt'
  /**
   * A callback-typed port member. The checker resolves the call to the port's
   * signature and there is no body to follow, so what runs is chosen by whoever
   * injected it. Stated rather than assumed: this is the analysis's edge.
   */
  | 'opaque'
  /** A port member nobody has classified yet. Reported, never assumed safe. */
  | 'unknown'

/** One classified capability a body can reach. */
export interface Capability {
  /** Stable identity: `<origin>:<name>`, e.g. `node:child_process.spawn`. */
  readonly key: string
  readonly kind: CapabilityKind
  /** One line a human can act on. */
  readonly what: string
  /** Where the callee is DECLARED — the thing a classification is made about. */
  readonly declaredAt: string
}

/** Where a capability was reached from, for the printed call path. */
export interface CapabilityArrival {
  readonly capability: Capability
  /** The node the edge left from, or undefined when the hit is direct. */
  readonly through: string | undefined
  readonly at: SourceSite
}

export interface SourceSite {
  /** Repo-relative, POSIX separators. */
  readonly file: string
  readonly line: number
}

/** A function-like node in the scanned source. */
interface GraphNode {
  readonly id: string
  readonly name: string
  readonly site: SourceSite
  readonly callees: Set<string>
  /** Capability key -> arrival. Mutated to a fixpoint by {@link propagate}. */
  readonly reached: Map<string, CapabilityArrival>
  /** Calls the checker could not resolve at all. */
  unresolved: number
}

/** A span body found at a call site of a declared opener. */
export interface SpanRoot {
  readonly id: string
  /**
   * Set on an opaque root whose body came in as a PARAMETER of the enclosing
   * function — `transact: (fn) => this.store.transact(fn)`, or
   * `write: () => this.store.transact(operation)`.
   *
   * It is a fact, not an all-clear. Where the caller writes the function down
   * (relay.ts's four port adapters) the body IS analysed, at that call site.
   * Where the caller passes a value chosen at runtime —
   * `MaintenanceService.write`, whose job is whichever one the command named —
   * the fan-out is genuinely not followed, and the gate doc says so.
   */
  readonly forwarded?: boolean
  /** The opener that created it, e.g. `SessionStore.transact`. */
  readonly opener: string
  /** The enclosing named function, for a human-readable span name. */
  readonly enclosing: string
  readonly site: SourceSite
}

export interface SpanFinding {
  readonly root: SpanRoot
  readonly capability: Capability
  /** Call path from the span body to the capability, innermost last. */
  readonly path: readonly SourceSite[]
}

/** One span body and everything it can reach. */
export interface RootReport {
  readonly root: SpanRoot
  readonly capabilities: readonly SpanFinding[]
  /** Calls under this body the checker could give no signature for. */
  readonly unresolved: number
}

export interface AnalysisResult {
  readonly roots: readonly SpanRoot[]
  /** One entry per root, carrying every capability kind it reaches. */
  readonly reports: readonly RootReport[]
  readonly findings: readonly SpanFinding[]
  /** Every `unknown` capability a root reaches, with the roots that reach it. */
  readonly unclassified: ReadonlyMap<string, readonly SpanRoot[]>
  /** Openers the table declares that resolved to nothing in this program. */
  readonly deadOpeners: readonly string[]
  /** Transaction-opener declarations that neither table names. */
  readonly uncoveredOpeners: readonly SourceSite[]
  /**
   * {@link NOT_A_SPAN_OPENER} rows that matched no declaration in this program —
   * the other direction of {@link deadOpeners}, and it had to be added because
   * the table rotted exactly the way the opener table can. The two executor rows
   * are pinned BY LINE so that moving a declaration is reported rather than
   * followed silently; but when POD-3802's fallout moved both of them, the only
   * check that fired was {@link uncoveredOpeners} at the NEW line, and the rows
   * at the old lines went on excusing nothing while looking authoritative. A row
   * here means the pin is stale: re-point it, or delete it with its declaration.
   */
  readonly staleExemptions: readonly SourceSite[]
  /**
   * Span openers whose body argument is a VALUE, not a written-down function —
   * `store.transact(operation)` where `operation` is a parameter. The span
   * exists and the rule cannot see inside it.
   */
  readonly opaqueRoots: readonly SpanRoot[]
  readonly unresolvedCalls: number
  /**
   * Calls REACHABLE FROM A SPAN BODY that the checker could give no signature
   * for, by file, worst first. This is where the rule is blind INSIDE its own
   * scope, so it is the number that bounds the gate — an `any`-typed port
   * defeats a type-checker rule exactly as a name-matching scan is defeated by a
   * closure.
   */
  readonly blindSpots: readonly { readonly file: string; readonly calls: number }[]
}

/* ------------------------------------------------------------------ openers */

/**
 * Where a span opener takes its body.
 *
 * `arg0`/`arg1` is a positional callback; `prop:write` is a property of an
 * options object literal — the shape `ledger.commit`, `authority.commit` and
 * `funnel.run` use, where the body is one field of the op.
 */
type BodyPosition = 'arg0' | 'arg1' | { readonly props: readonly string[] }

export interface OpenerSpec {
  /** Repo-relative path of the file the callee is DECLARED in. */
  readonly file: string
  /** The declaration's own name, or the name of the property it types. */
  readonly symbol: string
  readonly body: BodyPosition
  /** What to call this opener in a finding. */
  readonly label: string
}

/**
 * The four kinds POD-3260's ledger enumerates, by DECLARATION SITE.
 *
 * A declaration site rather than a name because two unrelated `transact`s must
 * not collapse into one rule, and because a rename should make this table fail
 * loudly — {@link AnalysisResult.deadOpeners} reports an entry that matched
 * nothing, and {@link AnalysisResult.uncoveredOpeners} reports a `transact` the
 * table does not name. Neither can go quiet on its own.
 */
export const SPAN_OPENERS: readonly OpenerSpec[] = [
  {
    file: 'apps/server/src/workspace-lifecycle.ts',
    symbol: 'inSystemWrite',
    body: 'arg1',
    label: 'WorkspaceLifecycle.inSystemWrite',
  },
  {
    file: 'apps/server/src/modules/interactions/service.ts',
    symbol: 'transact',
    body: 'arg0',
    label: 'InteractionService.transact',
  },
  {
    file: 'apps/server/src/modules/automations/service.ts',
    symbol: 'transact',
    body: 'arg0',
    label: 'AutomationsDeps.transact',
  },
  {
    file: 'apps/server/src/modules/jobs/kinds.ts',
    symbol: 'commit',
    body: 'arg0',
    label: 'JobRunContext.commit',
  },
  {
    file: 'apps/server/src/modules/jobs/kinds.ts',
    symbol: 'checkpoint',
    body: 'arg0',
    label: 'JobRunContext.checkpoint',
  },
  {
    file: 'apps/server/src/store/machine-record-writes.ts',
    symbol: 'CompareMachineRecords',
    body: 'arg1',
    label: 'MachineRecordWrites.compare',
  },
  {
    file: 'apps/server/src/store/machine-record-context.ts',
    symbol: 'writeFleetChannel',
    body: 'arg1',
    label: 'MachineRecordContextRepository.writeFleetChannel',
  },
  {
    file: 'apps/server/src/modules/updates/recovery-store.ts',
    symbol: 'write',
    body: 'arg0',
    label: 'UpdateRecoveryStore.write',
  },
  {
    file: 'packages/runtime/src/update-signing-key.ts',
    symbol: 'transaction',
    body: 'arg1',
    label: 'UpdateSigningKey.transaction',
  },
  {
    file: 'apps/server/src/store/committed-rows.ts',
    symbol: 'write',
    body: 'arg0',
    label: 'CommittedRows.write',
  },
  {
    file: 'apps/server/src/store.ts',
    symbol: 'transact',
    body: 'arg0',
    label: 'SessionStore.transact',
  },
  {
    // The sign-in carry-over's one transaction (POD-6751): consume the old
    // sign-in, issue the device sign-in, record and audit.
    file: 'apps/server/src/store/sign-in-carry-over.ts',
    symbol: 'transaction',
    body: 'arg0',
    label: 'SignInCarryOverRepository.transaction',
  },
  {
    file: 'apps/server/src/modules/lock/service.ts',
    symbol: 'transact',
    body: 'arg0',
    label: 'LockDeps.transact',
  },
  {
    file: 'apps/server/src/application/issue-attach-orchestrator.ts',
    symbol: 'transact',
    body: 'arg0',
    label: 'IssueAttachPorts.transact',
  },
  {
    // The session inbox's one transaction (POD-7911): a queued row's mark or claim and the
    // effect it guards commit together. The server binds it to SessionStore.transact.
    file: 'apps/server/src/modules/sessions/inbox.ts',
    symbol: 'transact',
    body: 'arg0',
    label: 'SessionInboxDeps.transact',
  },
  {
    // The attention claim and event (POD-7912) commit together through SessionStore.transact.
    file: 'apps/server/src/modules/messages/service.ts',
    symbol: 'transact',
    body: 'arg0',
    label: 'MessageDeliveryDeps.transact',
  },
  {
    // The sync adapter's port over the store's transaction [POD-3338 for the
    // port, POD-3416 for what it carries]. It IS an opener: the server fills it
    // with the nesting-safe runtime helper over the executor's connection, so a
    // body handed to it runs inside a unit of work — or inside a savepoint when
    // a caller already opened one. Declared here rather than in
    // NOT_A_SPAN_OPENER because a package cannot name the server's binding, so
    // this declaration is the only place the call site can be recognised from.
    //
    // THE SYMBOL IS THE TYPE ALIAS, NOT THE PROPERTY [POD-3518], and the same
    // reason applies to the server twin below and to `TransactPort` further
    // down. `createOrJoinTransaction` is declared `readonly
    // createOrJoinTransaction: TransactionRunner`, so a call site's resolved
    // signature is the ALIAS's function type — the declaration the checker
    // hands back is the `<T>(fn) => Promise<T>` node, whose declared name is
    // `TransactionRunner`. Keying this row on the property name matched nothing
    // and the entry read as a DEAD opener while 46 server span openings and 1
    // sync one went unscanned. That is the failure this table's dead-opener
    // check exists to report, and it reported it.
    file: 'packages/sync/src/adapters/sqlite/store-queries.ts',
    symbol: 'TransactionRunner',
    body: 'arg0',
    label: 'StoreQueries.createOrJoinTransaction',
  },
  {
    // The SERVER's own StoreQueries.createOrJoinTransaction —
    // the structural twin of the entry above, and unnamed until now. POD-3416 found it while declaring its port:
    // it is the same shape, on the same connection, and the only reason the sync
    // one was declared first is that a package cannot name the server's binding.
    // Mine had no such excuse. Keyed on `TransactionRunner` for the reason the
    // entry above gives.
    file: 'apps/server/src/store/executor/sync-drizzle.ts',
    symbol: 'TransactionRunner',
    body: 'arg0',
    label: 'StoreQueries.createOrJoinTransaction (server)',
  },
  {
    file: 'packages/sync/src/authority/ports.ts',
    symbol: 'TransactPort',
    body: 'arg0',
    label: 'Authority transact port',
  },
  {
    file: 'apps/server/src/store/sessions.ts',
    symbol: 'writeSessionRows',
    body: 'arg1',
    label: 'session write and message window',
  },
  {
    file: 'apps/server/src/store/sessions.ts',
    symbol: 'SessionMessageWindowWrite',
    body: 'arg1',
    label: 'message window write port',
  },
  {
    file: 'packages/sync/src/ledger.ts',
    symbol: 'commit',
    body: { props: ['write'] },
    label: 'Ledger.commit',
  },
  {
    file: 'packages/sync/src/authority/authority.ts',
    symbol: 'commit',
    body: { props: ['write'] },
    label: 'Authority.commit',
  },
  {
    // The issues service's own narrow face on the same Ledger. Without it a
    // nested commit's write body is attributed to the outer span only, and the
    // ledger's finding 3 — a nested commit publishing inside an outer
    // transaction — has no root of its own to report against.
    file: 'apps/server/src/modules/issues/service/types.ts',
    symbol: 'commit',
    body: { props: ['write'] },
    label: 'IssueLedger.commit',
  },
  {
    // The sessions service's narrow face on the same writer, for the reason the
    // entry above gives. Before POD-6592 its calls resolved through to
    // `Ledger.commit`; the port now holds a scoped `LedgerWriter`, so it is named
    // here in its own right.
    file: 'apps/server/src/modules/sessions/session-lifecycle-types.ts',
    symbol: 'commit',
    body: { props: ['write'] },
    label: 'SessionLedger.commit',
  },
  {
    file: 'apps/server/src/modules/funnel.ts',
    symbol: 'run',
    body: { props: ['write'] },
    label: 'WriteFunnel.run',
  },
  {
    file: 'apps/server/src/modules/interactions/service.ts',
    symbol: 'sessionWrite',
    body: 'arg1',
    label: 'InteractionService.sessionWrite',
  },
  {
    file: 'packages/sync/src/span.ts',
    symbol: 'transact',
    body: 'arg0',
    label: 'SyncUnitOfWork.transact',
  },
]

/**
 * `transact`/`transaction` declarations that are deliberately NOT span openers.
 *
 * The completeness check on {@link SPAN_OPENERS} reports every declaration with
 * one of those names that the opener table does not carry, so that a new one
 * cannot appear unnoticed. These are the answers already given. Each is pinned
 * by LINE, so moving one is a reported change rather than a silent one.
 */
export type OpenerExemption = SourceSite & { readonly why: string }

export const NOT_A_SPAN_OPENER: readonly OpenerExemption[] = [
  {
    file: 'apps/server/src/store/executor/sync-drizzle.ts',
    line: 406,
    why: 'The query source holds ExecutorTransaction, the ambient executor machinery behind the declared TransactionRunner opener. Its callback is forwarded from a query handle, so naming this property as another opener would count the same unit of work twice.',
  },
  {
    file: 'apps/server/src/store/executor/executor.ts',
    line: 230,
    why: "the ASYNC executor's own transact, declared on StoreExecutor. It is the MACHINERY under a span, not the span's mouth: after the flip every repository opens its unit of work through `createOrJoinTransaction`, whose implementation in sync-drizzle.ts calls this. Naming it as well would attribute each repository span twice, once at the call site and once at a body argument that arrives here as a parameter and is therefore opaque. (Was 70, then 81; POD-3498's SpanScopeDrizzle comment moved it once and POD-3802's async-store fallout — `afterCommit`, the refusal reporting and the scheduler types now above it — moved it again. The lint REPORTED each move rather than following it silently, which is what pinning by line is for. Then 212: POD-6189's `openSpanFrame` above it. Then 245: POD-7009's StoreContext and its constructors above it. Then 220: extracting that context into its shared leaf removes the same declarations above this unchanged transaction interface. Then 222: POD-7030 imports scoped read batching above this unchanged declaration. Then 224: POD-8089 imports the WorkspaceId type above it. Then 230: POD-8093 imports the WorkspaceReadLeases type above it.)",
  },
  {
    file: 'apps/server/src/store/executor/executor.ts',
    line: 1212,
    why: "the same declaration's implementation. (Was 676, then 680, then 678; POD-3345's idle-gap clock, the flip's own edits and POD-3802's async-store fallout moved it. Reported each time. Then 1026: POD-6189's `openSpanFrame`. Then 1036: POD-6226's root `effect` on RootStoreExecutor. Then 1078: POD-7009's workspace contexts. Then 1092: POD-6979's query-layer check. Then 1067: extracting StoreContext into its shared leaf moves this unchanged transaction machinery. Then 1106: POD-7030 adds scoped read routing above this unchanged implementation. Then 1201: POD-8089's per-workspace health and effect tracking above it. Then 1210: POD-8093 adds workspace read-lease configuration above it. Then 1212: POD-8103's workspace scope check above it.)",
  },
  {
    file: 'packages/sync/src/authority/authority.ts',
    line: 159,
    why: 'the property that HOLDS the transact port; the port itself is named by its own entry in packages/sync/src/authority/ports.ts. (Was 131; POD-7552 imports the access-move port above it. Then 150: POD-7585 adds the replay bound, the flush wait and their docs above it. Then 155: POD-7593 imports the retention predicate above it. Then 158: POD-7288 imports the committed-batch listener types and the row parser above it. Then 160: POD-7842 imports the reactions port and appended-row type. Then 159: POD-7769 drops the committed-batch listener import.)',
  },
  {
    file: 'packages/sync/src/ledger.ts',
    line: 97,
    why: 'the Ledger deps property; it is handed straight to the Authority, so every call goes through the port entry above. (Was 117; POD-6920 removed the record-naming types above it. Then 96: POD-7552 imports the access-move port. Then 97: POD-7842 imports ReactionsPort.)',
  },
  {
    file: 'packages/sync/src/adapters/indexeddb/idb.ts',
    line: 39,
    why: "IndexedDB's own transaction helper: a browser adapter, no server span.",
  },
  {
    file: 'packages/sync/src/adapters/indexeddb/idb.ts',
    line: 64,
    why: "IndexedDB's own transaction helper: a browser adapter, no server span.",
  },
  {
    file: 'packages/sync/src/adapters/indexeddb/schema.ts',
    line: 153,
    why: "The native IndexedDB versionchange transaction supplied by onupgradeneeded. This property holds a transaction handle; it cannot open a server span. POD-8047's reading-cache row type above it moves it from 127 to 153.",
  },
  {
    file: 'packages/sync/src/adapters/indexeddb/store.ts',
    line: 892,
    why: "Native IndexedDB transaction acquisition and connection recovery, taking store names and a mode without a body callback. Logical span bodies enter through the already-declared SyncUnitOfWork.transact port. POD-8047's reading-cache read and write above it move it from 807 to 816; the later query-handle import moves it to 817. POD-9596's page guard and lock limit above it move it to 892.",
  },
  {
    file: 'packages/identity/src/types.ts',
    line: 193,
    why: "the identity package's database port, SQLite arm (POD-6744): the property that HOLDS the transaction runner an edition hands in. On the server that runner is `createOrJoinTransaction`, which is named as an opener where the server binds it. POD-7766's readOnly option moves this unchanged declaration from 113 to 118; POD-7947's change notices above it move it to 160; later options above it to 166; POD-8439's memberLimit option to 174; later counted-limit imports and sign-in policy options to 181; POD-9044's per-resolution readOnly option to 183. POD-9284's ownTransactions option to 193.",
  },
  {
    file: 'packages/identity/src/types.ts',
    line: 194,
    why: "the identity package's database port, Postgres arm: the same property for the cloud's database. No server span exists there. POD-7766's readOnly option moves it from 114 to 119; POD-7947's change notices move it to 161; later options above it to 167; POD-8439's memberLimit option to 175; later counted-limit imports and sign-in policy options to 182; POD-9044's per-resolution readOnly option to 184. POD-9284's ownTransactions option to 194.",
  },
  {
    file: 'packages/identity/src/runtime.ts',
    line: 112,
    why: "Runtime.transaction joins or delegates to the edition's database port. The server's createOrJoinTransaction binding is already a named opener; classifying this forwarding method as well would count the same span twice. POD-7947's change-notice import moves it from 90 to 91; the counted-limit and conflict-safe bucket imports move it to 96.",
  },
  {
    file: 'packages/identity/src/runtime.ts',
    line: 269,
    why: "The implementation of Runtime.transaction joins the current async-local transaction or delegates to the edition's database port, binding the library adapter to that handle. It does not introduce an independent span. POD-7947's change notices move it from 201 to 211; the counted-limit wiring and conflict-safe bucket adapter move it to 233. POD-9284's driver-code helper is above it too.",
  },
  {
    file: 'packages/identity/src/types.ts',
    line: 255,
    why: "the identity core's `transaction` (PDM-495): forwards to the edition's port above. The server's self-hosted issue and revoke ceremonies run identity and audit statements on that same store connection, then close sockets after commit. POD-7766's readOnly option and membersOfAccount move it from 149 to 160; POD-7295's expiry scheduling port moves it to 164; POD-7947's change notices move it to 206; later options above it to 215; POD-8439's memberLimit option to 223; counted-limit access and later sign-in policy options to 233. POD-9044's per-resolution readOnly option moves it from 243 to 245. POD-9284's ownTransactions option moves it to 255.",
  },
  {
    file: 'packages/identity/src/types.ts',
    line: 656,
    why: 'AppliedCursor.transaction is the hosted applied-cursor port (PDM-509), bound by the server to SessionStore.transact, already classified above. The forwarding port does not introduce an independent span. POD-7766 moves it from 431 to 442 with the readOnly option and membersOfAccount above it; POD-7295 moves it to 450 with expiry scheduling and workspace binding metadata; POD-7947 moves it to 506 with change notices, followChanges and sweepExpired; later additions above it to 521; POD-8439 to 529 with the memberLimit option; subsequent sign-in, membership and delivery policy types move it to 610. POD-8710 documents the admin device list above it, moving it from 612 to 613. POD-9037 documents the cli sign-in kind above it, moving it from 621 to 622. The per-resolution readOnly option (POD-9044) moves it from 622 to 624. MembershipOperations.activeMemberIds (POD-9147) moves it from 624 to 626. The ownTransactions option (POD-9284) moves it to 638. activeMemberOfAccount (POD-9311) moves it to 644, and MemberRows.unlinked with MemberWrite.relink to 656.',
  },
  {
    file: 'apps/daemon/src/db/connection.ts',
    line: 19,
    why: "DaemonDatabase.transaction: a synchronous bun:sqlite transaction on the daemon's own database file (POD-7685), not a server span. Rule 19 as this lint gates it covers the server's and the sync package's spans (ROOT_SCOPE in check-span-effects.ts); a body handed to this lives in apps/daemon, so no root would be collected there even if it were named an opener. The body cannot await: a returned promise throws and rolls back, so it cannot wait on a network round trip, and memory that mirrors committed rows waits for the commit through the connection's own `afterCommit`.",
  },
  {
    file: 'apps/daemon/src/db/open.ts',
    line: 306,
    why: "the implementation of DaemonDatabase.transaction above: BEGIN IMMEDIATE, a nested call joins, COMMIT or ROLLBACK on the daemon's own database. Not a server span, for the reasons the interface row gives.",
  },
  {
    file: 'apps/daemon/src/db/reports.ts',
    line: 157,
    why: "DaemonReports.transaction: forwards to DaemonDatabase.transaction above, so a stored result and its report commit together on the daemon's database. Not a server span, for the reasons that row gives. (Was 154; POD-8054's at-once report mark and its doc moved it to 157.)",
  },
  {
    file: 'apps/server/src/modules/credentials/chatgpt-plan/keeper.ts',
    line: 99,
    why: "the ChatGPT keeper's `transact` dependency (POD-8106): what the renewal's `scheduleJob` runs in. By default it calls its body as it is, one statement on the install table `jobs`, which takes no workspace write lock and opens no span. Only the effect-once restart check passes a store transaction here, to break the schedule.",
  },
  {
    file: 'apps/server/src/modules/credentials/chatgpt-plan/keeper.ts',
    line: 127,
    why: 'the field that holds the keeper dependency above; the same pass-through, not a span opener.',
  },
]

/**
 * Calls whose FUNCTION ARGUMENTS are not part of the span body.
 *
 * This is the one structural exemption, and it is the whole point of the
 * mechanisms: work registered here runs after the outermost commit, so it is
 * outside the transaction by construction. Everything else nested in a body is
 * folded into it.
 */
const POST_COMMIT_REGISTRARS: readonly { readonly file: string; readonly symbol: string }[] = [
  { file: 'apps/server/src/store/executor/executor.ts', symbol: 'afterCommit' },
  { file: 'apps/server/src/store/executor/executor.ts', symbol: 'applyAfterCommit' },
  { file: 'apps/server/src/store/executor/post-commit.ts', symbol: 'effect' },
  { file: 'apps/server/src/store/executor/post-commit.ts', symbol: 'followUp' },
  { file: 'apps/server/src/store/executor/post-commit.ts', symbol: 'commitApplication' },
  { file: 'apps/server/src/store/executor/context.ts', symbol: 'postCommit' },
  // The session inbox's port over the executor's `afterCommit` (POD-7911): the server binds
  // it to that function, so its step runs after the outermost commit like the rows above.
  { file: 'apps/server/src/modules/sessions/inbox.ts', symbol: 'afterCommit' },
  // Both storage resolution and deletion wait for the caller's outer commit.
  // Its immediate arm is reachable only without a transaction, which this
  // context-insensitive graph cannot infer. blob-deletion-job.test.ts pins the
  // commit and rollback behavior; direct blob calls remain observable.
  {
    file: 'apps/server/src/modules/files/immediate-blob-deletions.ts',
    symbol: 'deleteAfterCommit',
  },
  // The replica's own protocol for the same thing, which POD-3260's ledger
  // names as the shape the server-side rows were copied from.
  { file: 'packages/sync/src/span.ts', symbol: 'onCommit' },
  // POD-3328's baseline fold, registered as a commit application so a batch
  // whose span never committed is never promoted. Same category as the rows
  // above: the callback is code already moved OUT of the transaction, so its
  // argument subtree is deliberately not walked.
  { file: 'packages/sync/src/authority/ports.ts', symbol: 'onCommit' },
  // Ledger §A row 3's own mechanism: `AuthorityDeps.postCommit`, which
  // `Authority.finalize` hands subscriber delivery to when the server has wired
  // it. Keyed on the ALIAS, `postCommit?: PostCommitFollowUpPort`, for the same
  // reason the two `createOrJoinTransaction` openers are — a call through a
  // function-typed property resolves to the alias's function type [POD-3518].
  //
  // WHAT THIS DOES NOT DO, and the distinction is the whole point of row 3: it
  // stops the DEFERRED callback's subtree being walked, because that code has
  // already been moved out of the transaction. The `else` arm beside it —
  // delivery straight away, which is what every client adapter and every unit
  // test gets — is still walked, still reaches `ChangeSubscriber`, and is still
  // reported. See the ACCEPTED rows in check-span-effects.ts.
  { file: 'packages/sync/src/authority/ports.ts', symbol: 'PostCommitFollowUpPort' },
]

/* ------------------------------------------------------- capability tables */

/**
 * Node builtins, by module, answering rule 19's question rather than "is this
 * IO". `node:path` computes; `node:fs` changes something a second process can
 * see the moment it runs, and a rollback cannot take it back.
 */
const NODE_MODULE_KIND: Readonly<Record<string, CapabilityKind>> = {
  fs: 'observable',
  'fs/promises': 'observable',
  child_process: 'observable',
  net: 'observable',
  http: 'observable',
  https: 'observable',
  http2: 'observable',
  dgram: 'observable',
  dns: 'observable',
  tls: 'observable',
  cluster: 'observable',
  worker_threads: 'observable',
  readline: 'observable',
  repl: 'observable',
  inspector: 'observable',
  // Computation. Nothing outside the process can tell these ran.
  path: 'contained',
  url: 'contained',
  util: 'contained',
  crypto: 'contained',
  buffer: 'contained',
  // `Buffer.from`/`concat`/`subarray` are declared in @types/node's `buffer.buffer.d.ts`.
  'buffer.buffer': 'contained',
  string_decoder: 'contained',
  querystring: 'contained',
  assert: 'contained',
  os: 'contained',
  zlib: 'contained',
  events: 'contained',
  stream: 'contained',
  'web-globals/timers': 'exempt',
  'web-globals/events': 'contained',
  'web-globals/abort': 'contained',
  // `structuredClone`, and nothing else: the module declares that one global. A
  // deep copy of a value this process already holds — it publishes nothing, and
  // a rollback leaves nothing outside the process wrong for it having run. The
  // session's durable capture uses it for `offer` and `agentState`.
  'web-globals/messaging': 'contained',
  // A timer inside a span is POD-3258's ledger, not this rule's: it schedules,
  // it does not publish. Flagging it here would duplicate that issue's answer
  // with a different one.
  timers: 'exempt',
  'timers/promises': 'exempt',
  perf_hooks: 'exempt',
  async_hooks: 'exempt',
}

/** Globals with no module to key on. */
const GLOBAL_CAPABILITIES: Readonly<Record<string, CapabilityKind>> = {
  fetch: 'observable',
  setTimeout: 'exempt',
  setInterval: 'exempt',
  setImmediate: 'exempt',
  clearTimeout: 'exempt',
  clearInterval: 'exempt',
  queueMicrotask: 'exempt',
  // Rule 11 already owns console; it is a diagnostic under rule 19 either way.
  console: 'exempt',
}

/** Workspace packages a call can land in, and what reaching one means. */
const PACKAGE_KIND: Readonly<Record<string, CapabilityKind>> = {
  'drizzle-orm': 'contained',
  'bun:sqlite': 'contained',
  '@libsql/client': 'contained',
  // Schema validation is pure: it decides, it does not publish.
  zod: 'contained',
  // RULE 19'S NAMED EXEMPTION. A diagnostic has no observer inside the system,
  // and deferring it past a rollback would lose the very diagnostic a corrupt
  // row is being reported for. The store's quarantine warnings live here.
  '@podium/logger': 'exempt',
  // The AWS SDK's request sender, behind the S3 blob store adapter: every call is a
  // request to the bucket, which a rollback cannot take back (POD-7054).
  '@smithy/core': 'observable',
}

/** A port member's classification, and the sentence that justifies it. */
export interface PortRule {
  readonly kind: CapabilityKind
  readonly why: string
}

/**
 * Port members the structural search could not resolve to a body — an external
 * interface, a callback-typed property, an optional hook the composition root
 * injects. This is where rule 19's question is answered by a human, once, per
 * port member, in the open, instead of once per call site in a reviewer's head.
 *
 * A member NOT listed here is `unknown` and appears in the report. That is
 * deliberate and it is the anti-rot property: a port member added tomorrow is
 * unclassified tomorrow, and nobody has to remember to come back.
 *
 * Keyed `<repo-relative file>#<Owner>.<member>`, so two ports that happen to
 * share a member name cannot collapse into one answer.
 */
export const PORT_CAPABILITIES: Readonly<Record<string, PortRule>> = {
  'apps/server/src/modules/sessions/daemon-lifecycle.ts#SessionDaemonLifecyclePorts.moveFinalValues':
    {
      kind: 'contained',
      why: "Writes a stopped session's final values through SessionsRepository.moveFinalValues in the report's commit: one read and one UPDATE of its row, whose change is delivered after the commit.",
    },
  'apps/server/src/modules/issues/service/workflow.ts#IssueGitWorkflowModule.crud': {
    kind: 'contained',
    why: 'Returns the already-composed CRUD collaborator; calling the accessor writes and publishes nothing, and its methods are walked separately.',
  },
  'apps/server/src/modules/concertmaster/service.ts#ConcertmasterDeps.enabled': {
    kind: 'contained',
    why: 'Reads the feature policy and current settings to decide whether Concertmaster is enabled; it publishes nothing.',
  },
  'apps/server/src/modules/concertmaster/service.ts#ConcertmasterDeps.session': {
    kind: 'contained',
    why: 'Reads the session row and its Concertmaster marker; no write or publication.',
  },
  'apps/server/src/modules/concertmaster/service.ts#ConcertmasterDeps.message': {
    kind: 'contained',
    why: 'Reads the delivered message row; no write or publication.',
  },
  'apps/server/src/modules/notices/emit.ts#NoticeService.mintId': {
    kind: 'contained',
    why: 'Generates an in-memory identifier for the notice row; it is published only with the committed row.',
  },
  'apps/server/src/modules/notices/emit.ts#NoticeService.now': {
    kind: 'contained',
    why: 'Reads time for notice row timestamps; nothing outside the process observes the read.',
  },
  'apps/server/src/modules/interactions/service.ts#InteractionServiceDeps.machineOf': {
    kind: 'contained',
    why: 'The answer gateway reads the saved machine of the running session through answerMachineOf; it makes no daemon request.',
  },
  'apps/server/src/modules/interactions/service.ts#InteractionServiceDeps.order': {
    kind: 'contained',
    why: 'The answer gateway writes the session.answer command with its claim in the same store transaction; the machine receives it after commit.',
  },
  'apps/server/src/modules/automations/service.ts#AutomationsDeps.principalForOwner': {
    kind: 'contained',
    why: 'Resolves the automation owner from durable membership and delegation rows; it writes and publishes nothing.',
  },
  'apps/server/src/modules/automations/service.ts#AutomationsDeps.mayResume': {
    kind: 'contained',
    why: 'Reads session ownership and the current machine-use grant before queuing a resume; no daemon request or publication.',
  },
  'apps/server/src/modules/automations/prompt.ts#DeliverAutomationPrompt.DeliverAutomationPrompt': {
    kind: 'contained',
    why: 'automationPromptSender stores an owner-attributed message through the scheduler writer; its queue and run records commit together and delivery waits for commit.',
  },
  'apps/server/src/modules/automations/service.ts#AutomationsDeps.place': {
    kind: 'contained',
    why: 'placeAutomation resolves grants and saved machine inventory to choose the start location; it performs no machine query or external write.',
  },
  'apps/server/src/modules/automations/service.ts#AutomationsDeps.createIssue': {
    kind: 'contained',
    why: 'The composition creates the automation issue through IssueCrudModule in the open store transaction with startNow false; rollback removes its rows and the onIssueCreated observer runs only after the outer commit.',
  },
  'apps/server/src/modules/automations/service.ts#AutomationsDeps.spawnSession': {
    kind: 'contained',
    why: 'The automation start writes the session, launch command and initial queued prompt together; the daemon acts only after their transaction commits.',
  },
  'apps/server/src/modules/automations/service.ts#AutomationsDeps.sessionOwnerUserId': {
    kind: 'contained',
    why: 'Reads the saved owner of the target session to refuse cross-owner automation resumes; no write or publication.',
  },
  'apps/server/src/modules/automations/service.ts#AutomationsDeps.liveSessionIds': {
    kind: 'contained',
    why: 'Reads the running-session facts used by the automation overlap check; it sends and writes nothing.',
  },
  'apps/server/src/modules/cloud/jobs.ts#<module>.now': {
    kind: 'contained',
    why: 'Reads time for the reconcile deadlines and the observed time of a cloud machine row; no external publication.',
  },
  'apps/server/src/modules/cloud/placement.ts#PreparedSandbox.create': {
    kind: 'contained',
    why: "Writes a new sandbox's machine, custody and cloud rows and its create job with the start that asked for it (POD-9344): database rows only, which a rollback takes back. The background worker calls the cloud after the commit.",
  },
  'apps/server/src/modules/cloud/operation-ended-route.ts#<module>.now': {
    kind: 'contained',
    why: 'Reads time for the observed time of a cloud machine row the control plane reported on; no external publication.',
  },
  'apps/server/src/modules/usage/measure-job.ts#<module>.now': {
    kind: 'contained',
    why: 'Reads time for the saved usage measurement; no external publication.',
  },
  'apps/server/src/modules/housekeeping/projector-lag.ts#ProjectorLagWatch.now': {
    kind: 'contained',
    why: 'Reads time to compare saved projector cursors and diagnostic intervals; no external publication.',
  },
  'apps/server/src/modules/housekeeping/projector-lag.ts#ProjectorLagLog.warn': {
    kind: 'exempt',
    why: 'A diagnostic about projector lag, under the same rule 19 diagnostic exemption as the logger package; rollback does not invalidate the observation.',
  },
  'apps/server/src/modules/housekeeping/projector-lag.ts#ProjectorLagLog.info': {
    kind: 'exempt',
    why: 'A diagnostic that a projector caught up, under the logger diagnostic exemption; no state is published to system subscribers.',
  },
  'apps/server/src/plan-limits.ts#WorkspaceLimitsOf.WorkspaceLimitsOf': {
    kind: 'contained',
    why: 'The deployment policy port reads the workspace plan limits and returns their value; it changes no plan, accepts no resource and publishes nothing.',
  },
  'apps/server/src/store/executor/executor.ts#StoreExecutor.transact': {
    kind: 'contained',
    why: 'The ambient executor transaction machinery beneath the declared query-runner opener; its statements join the open unit and follow-up effects wait for commit.',
  },
  'apps/server/src/store.ts#StoreDatabase.fn': {
    kind: 'opaque',
    why: 'The callback forwarded by transactFor to the executor; its body belongs to the caller, rather than to this forwarding database adapter.',
  },
  'packages/identity/src/types.ts#TransactionPort.TransactionPort': {
    kind: 'contained',
    why: 'The edition-supplied identity transaction runner is bound to the server store transaction; its statements and captures join that unit of work.',
  },
  'packages/identity/src/statements.ts#Statement.run': {
    kind: 'contained',
    why: 'Executes the prepared identity SQL statement on its supplied root or transaction handle; rollback discards its database writes and no non-database effect is published.',
  },
  'packages/identity/src/statements.ts#StatementForHandle.StatementForHandle': {
    kind: 'contained',
    why: 'The prepared statement factory reads its handle cache and builds a SQL statement when missing; it does not execute the statement or publish a change.',
  },
  'apps/server/src/store/executor/sync-drizzle.ts#QueryLayer.build': {
    kind: 'contained',
    why: 'Constructs the dialect query layer over the supplied client; creating the adapter executes no SQL and publishes nothing.',
  },
  'apps/server/src/store/executor/driver.ts#QueryClient.batch': {
    kind: 'contained',
    why: 'Runs SQL statements atomically through the ambient store executor; the batch joins the caller transaction and performs no non-database publication.',
  },
  'apps/server/src/store/executor/driver.ts#QueryClient.writeAll': {
    kind: 'contained',
    why: 'Executes a SQL write returning rows through the current transaction client; its writes roll back with that unit and publish nothing before commit.',
  },
  'apps/server/src/store/executor/driver.ts#QueryClient.writeGet': {
    kind: 'contained',
    why: 'Executes a SQL write returning one row through the current transaction client; rollback removes the write and no outside observer is notified.',
  },
  'apps/server/src/store/executor/driver.ts#QueryClient.all': {
    kind: 'contained',
    why: 'Runs a SQL read through the current transaction client; no write or publication outside the database.',
  },
  'apps/server/src/store/executor/driver.ts#QueryClient.get': {
    kind: 'contained',
    why: 'Runs a single-row SQL read through the current transaction client; no external publication.',
  },
  'apps/server/src/store/executor/driver.ts#QueryClient.run': {
    kind: 'contained',
    why: 'Executes a SQL write through the current transaction client; it rolls back with that unit and publishes no non-database effect.',
  },
  'apps/server/src/store/executor/sync-drizzle.ts#<module>.statement': {
    kind: 'opaque',
    why: 'The statement callback handed to the root SQL wrapper; its body is supplied by the query adapter and its SQL remains inside the executor unit.',
  },
  'packages/identity/src/counted-limits.ts#CountedLimits.sweep': {
    kind: 'contained',
    why: 'Deletes one bounded batch of expired counter rows and reads the next deadline on the supplied identity handle; rollback removes the deletion.',
  },
  'apps/server/src/modules/jobs/expiry-kind.ts#ExpiryJobKindOptions.removeExpired': {
    kind: 'contained',
    why: 'The expiry kind contract supplies a bounded SQL deletion and next-deadline read; both run in the job finishing transaction and publish nothing before commit.',
  },
  'apps/server/src/modules/fleet/revoke-after-uninstall-job.ts#<module>.now': {
    kind: 'contained',
    why: 'Reads time for the uninstall revocation command rows; no external publication.',
  },
  'apps/server/src/workspace-lifecycle.ts#WorkspaceLifecycle.clock': {
    kind: 'contained',
    why: 'Reads the injected lifecycle clock for transaction timestamps; it publishes nothing.',
  },
  'apps/server/src/workspace-lifecycle.ts#WorkspaceLifecycle.write': {
    kind: 'opaque',
    why: "The importer's last writes, supplied to finishImport and run in the workspace's system write; their bodies are checked where the importer declares them, and the job wake-up waits for the outer commit.",
  },
  'apps/server/src/workspace-lifecycle.ts#WorkspaceLifecycle.deleteFeed': {
    kind: 'opaque',
    why: "The aborted import's last purge delete (the feed row), supplied to forgetAbortedImport and run in the workspace's system write; it is SQL in that transaction and publishes nothing.",
  },
  'apps/server/src/workspace-lifecycle.ts#WorkspaceLifecycle.change': {
    kind: 'opaque',
    why: 'The operation supplied to inSystemWrite; its body is checked at that declared span opener, and the workspace-state wake-up waits for the outer commit.',
  },
  'packages/identity/src/counted-limits.ts#CountedLimits.count': {
    kind: 'contained',
    why: 'The identity counter UPSERT and its expiry trigger use the supplied database handle; they join the current transaction and publish nothing before commit.',
  },
  'apps/server/src/hub/pairing.ts#PairingManager.installationId': {
    kind: 'contained',
    why: 'Reads the installation identity through the injected store accessor to bind a pairing code; it sends and writes nothing.',
  },
  'apps/server/src/store/machine-links.ts#MachineLinksRepository.scheduleScan': {
    kind: 'contained',
    why: 'The store binding schedules the connect-scans housekeeping row in the link write transaction; the worker wake-up follows commit and rollback discards the job.',
  },
  'packages/protocol/src/command-status/define.ts#CommandStatusDeclaration.outcome': {
    kind: 'contained',
    why: 'A command kind computes its record end from the supplied command, record and machine name; the declaration requires a pure function and publishes nothing.',
  },
  'apps/server/src/workspace-rates.ts#WorkspaceRateLimiter.exemptOf': {
    kind: 'contained',
    why: 'Checks whether the workspace belongs to the configured set of permanently held workspaces; a policy read with no external effect.',
  },
  'apps/server/src/workspace-rates.ts#WorkspaceRateLimiter.now': {
    kind: 'contained',
    why: 'Reads time to refill process-local token buckets; no I/O or external publication.',
  },
  'apps/server/src/modules/operations/store.ts#OperationStore.cleanupPending': {
    kind: 'contained',
    why: 'The store binding schedules operations.cleanup in the transaction marking cleanup pending; rollback removes the job and its wake-up waits for commit.',
  },
  'apps/server/src/modules/credentials/chatgpt-plan/authorize.ts#ChatgptSignIn.alsoSave': {
    kind: 'contained',
    why: 'The sign-in service adds the chatgpt.listen machine-command rows in the attempt insert transaction; no daemon is contacted and rollback removes both.',
  },
  'apps/server/src/modules/credentials/chatgpt-plan/authorize.ts#ChatgptSignIn.alsoOnClaim': {
    kind: 'contained',
    why: 'The pasted sign-in binding cancels the saved listener command in the claim transaction; delivery of the cancellation follows commit.',
  },
  'apps/server/src/modules/credentials/durable-stops.ts#DurableStops.now': {
    kind: 'contained',
    why: 'Reads time for durable stop deadlines; nothing outside the process observes the read.',
  },
  'apps/server/src/modules/logs/fleet-director.ts#FleetLogLevelDeps.settingChanged': {
    kind: 'contained',
    why: 'Composition binds this to nudgeMachine, which writes the setting nudge in the setting transaction and publishes its wake-up after commit.',
  },
  'packages/identity/src/types.ts#AppliedCursor.run': {
    kind: 'opaque',
    why: 'The member apply callback forwarded through AppliedCursor.transaction to the edition transaction runner; it is the caller-supplied body, not an external publication.',
  },
  'apps/server/src/modules/machines/machine-reads.ts#MachineReads.presenceNow': {
    kind: 'contained',
    why: 'Takes one presence snapshot from the machine process memory or saved machine-link rows; it neither contacts a daemon nor publishes a change.',
  },
  'apps/server/src/modules/machines/machine-reads.ts#MachinePresence.daemon': {
    kind: 'contained',
    why: 'Tests the already-read presence snapshot for a daemon link; no I/O or publication.',
  },
  'apps/server/src/modules/files/stored-bytes.ts#UploadBytes.releaseUploadBytes': {
    kind: 'contained',
    why: 'The storedByteUploads binding defers the global reservation release with afterCommit while a span is open, so a rollback gives no bytes back.',
  },
  'apps/server/src/modules/files/immediate-blob-deletions.ts#BlobDeletions.delete': {
    kind: 'contained',
    why: 'Both production and standalone bindings use deleteAfterCommit: inside a span they either enqueue deletion rows in that unit or defer all storage access until its commit.',
  },
  'apps/server/src/modules/messages/service.ts#SpawnOnWake.spawn': {
    kind: 'contained',
    why: 'makeSpawnOnWake writes a session.launch record through the supplied message writer; the launch and message hand-off share the transaction and the machine acts after commit.',
  },
  'apps/server/src/modules/interactions/service.ts#AskGuard.AskGuard': {
    kind: 'opaque',
    why: 'The caller-supplied guard of the ask insert, operating on the stored session row; its body is checked where the caller supplies it inside a span.',
  },
  'apps/server/src/modules/interactions/service.ts#InteractionService.only': {
    kind: 'contained',
    why: 'The settleMatching callers supply predicates over an interaction row to select which asks to settle; those predicates only inspect the row.',
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.issueMemberRows': {
    kind: 'contained',
    why: 'Reads the durable member-session facts of the issue through issueMemberRows in the API composition; no write or external publication.',
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.endIssueMail': {
    kind: 'contained',
    why: "IssueSessionRows.endIssueMail ends the queued mail of the issue's stopped sessions in the close's or archive's transaction (POD-9031): queue rows deleted, `session.custody` release commands stored, messages failed or marked unknown with their sender notices stored; the notices' delivery waits for commit through afterCommit.",
  },
  'apps/server/src/modules/sessions/custody-command.ts#SessionMailEnds.stoppedSessions': {
    kind: 'contained',
    why: 'MessageDeliveryService.endMailOfStoppedSessions fails or marks unknown the waiting mail of stopped sessions through the supplied write scope and stores the sender notices; their delivery waits for commit through afterCommit (POD-9031).',
  },
  'apps/server/src/modules/sessions/custody-command.ts#SessionMailEnds.messages': {
    kind: 'contained',
    why: "MessageDeliveryService.endQueuedMessages ends the named rows' messages through the supplied write scope, as endMailOfStoppedSessions does; notice delivery waits for commit through afterCommit (POD-9031).",
  },
  'apps/server/src/modules/issue-session-rows.ts#IssueSessionRowsDeps.failMessagesToRemovedSessions':
    {
      kind: 'contained',
      why: 'The message service fails waiting mail and stores sender notices in the removal transaction through the supplied write scope; subscriber delivery waits for commit.',
    },
  'apps/server/src/modules/sessions/turn-rows.ts#TurnRowParts.handingOn': {
    kind: 'contained',
    why: 'MessageDeliveryService.onQueuedInputHandingOn moves the message ledger row through the supplied writer in the queued-input transaction; rollback discards both.',
  },
  'apps/server/src/modules/sessions/turn-rows.ts#TurnRowParts.onWakeUnavailable': {
    kind: 'contained',
    why: 'MessageDeliveryService.onWakeUnavailable records sender notices and message state in the wake transaction; notice delivery waits for its commit.',
  },
  'apps/server/src/modules/sessions/turn-rows.ts#TurnRowParts.now': {
    kind: 'contained',
    why: 'Reads time for queued input and run-command rows; no external publication.',
  },
  'apps/server/src/modules/sessions/turn-rows.ts#TurnRetractParts.withdrawn': {
    kind: 'contained',
    why: 'The API composition binds this to onQueuedInputWithdrawn: it marks the message cancelled and appends its event in the withdrawal transaction; feed publication waits for commit.',
  },
  'apps/server/src/modules/sessions/queued-input-authz.ts#QueuedInputAuthzPorts.authorizeQueuedMessage':
    {
      kind: 'contained',
      why: 'The message apply check reads the queued message and its sender authorization from rows; it sends no message and changes no external state.',
    },
  'apps/server/src/modules/sessions/session-principals.ts#SessionPrincipalPorts.issueForCwd': {
    kind: 'contained',
    why: 'Reads the issue whose worktree contains the path through the issue access index; no write or publication.',
  },
  'apps/server/src/modules/sessions/session-principals.ts#SessionPrincipalPorts.get': {
    kind: 'contained',
    why: 'Looks up resident session ownership facts in this process, falling back to durable rows elsewhere; the lookup has no external effect.',
  },
  'apps/server/src/modules/sessions/session-access.ts#SessionAccessDeps.sessionById': {
    kind: 'contained',
    why: 'Reads one session row for authorization through SessionRecords; no write or publication.',
  },
  'apps/server/src/modules/sessions/session-access.ts#SessionAccessDeps.sessionIdsWithPrefix': {
    kind: 'contained',
    why: 'Reads matching session identifiers by primary-key range to resolve a prefix; no write or publication.',
  },
  'apps/server/src/modules/sessions/session-access.ts#SessionAccessDeps.ownerOf': {
    kind: 'contained',
    why: 'Reads the durable session owner for the private-session access gate; no write or publication.',
  },
  'apps/server/src/application/issue-attach-orchestrator.ts#IssueAttachOrchestratorPorts.ownerOf': {
    kind: 'contained',
    why: 'Reads the durable session owner through SessionRecords.ownershipOf before rehoming; no write or publication.',
  },
  'apps/server/src/modules/sessions/session-access.ts#SessionVisibility.SessionVisibility': {
    kind: 'contained',
    why: 'The visibility policy only narrows access by inspecting the principal and session; the production default returns true without I/O.',
  },
  'apps/server/src/log-rate.ts#LogRate.now': {
    kind: 'contained',
    why: 'Reads the diagnostic rate limiter clock; only the process-local log suppression count can change.',
  },
  'apps/server/src/command-principal.ts#AsyncDelegationIndex.isMember': {
    kind: 'contained',
    why: 'Reads whether the human is an active member of this workspace while resolving a principal; no write or publication.',
  },
  'apps/server/src/command-principal.ts#AsyncDelegationIndex.parentSessionOf': {
    kind: 'contained',
    why: 'Reads the stored parent session to resolve a delegation chain; no write or publication.',
  },
  'apps/server/src/command-principal.ts#AsyncDelegationIndex.onBehalfOfFor': {
    kind: 'contained',
    why: 'Reads the human owner of the root delegated session; no write or publication.',
  },
  'packages/sync/src/adapters/sqlite/sync-repository.ts#SyncRepository.queueDeadlineScheduled': {
    kind: 'contained',
    why: 'The store binding schedules queued-messages-expiry in the queue insert transaction; rollback removes the deadline and the worker wake-up waits for commit.',
  },
  'apps/server/src/api-services.ts#NoticeReassignment.NoticeReassignment': {
    kind: 'contained',
    why: 'The named composition callback reads participant names and stores reassignment mail with sendInTransaction in the issue write; delivery follows the outer commit.',
  },
  'packages/model/src/ids/device-id.ts#<module>.randomUUID': {
    kind: 'contained',
    why: 'The locally typed crypto.randomUUID generates a record identifier in memory; no value is published until the surrounding write commits.',
  },
  'apps/server/src/modules/workspace-purge/purge-rows.ts#<module>.write': {
    kind: 'opaque',
    why: 'The purge batch callback, supplied by untilEmpty for bounded SQL deletes; the batch runs in the declared job checkpoint and system transaction.',
  },
  'apps/server/src/modules/workspace-purge/purge-rows.ts#PurgeRowsInput.run': {
    kind: 'opaque',
    why: "The caller's wrapper of one purge transaction: the purge job's checkpoint under its hold, or the import abort's plain call; it runs the checked batch body inside the declared system transaction.",
  },
  'packages/sync/src/adapters/sqlite/prepared.ts#<module>.queryHandle': {
    kind: 'contained',
    why: 'The queryHandle overload constructs a scoped database capability and its proxy; it performs no statement, I/O or publication.',
  },
  'apps/server/src/store/executor/sync-drizzle.ts#ExecutorTransaction.ExecutorTransaction': {
    kind: 'contained',
    why: 'The ambient executor runner behind the declared TransactionRunner opener; it forwards the already-checked span body into the same unit of work.',
  },
  'packages/protocol/src/refs.ts#<module>.isTaken': {
    kind: 'opaque',
    why: 'The synchronous collision predicate supplied to derivePrefix: the repository passes Set.has over already-read prefixes, and the supplied callback body is walked at its call site, so prefix selection adds no external effect.',
  },
  'apps/server/src/modules/machine-queries/stored-access.ts#<module>.check': {
    kind: 'opaque',
    why: "memberMay's synchronous access predicate: its callers pass checkMachineUse or checkMachineVerb over the principal and the ownership index already read from stored rows, and the supplied callback body is walked at its call site, so the check adds no external effect (the session handoff move's opening asks it inside its transaction).",
  },
  'apps/server/src/store/pending-uploads.ts#PendingUploadsRepository.write': {
    kind: 'contained',
    why: 'Only the five guarded pending-upload UPDATE statements are supplied to this private callback, all on the enclosing workspace transaction; rollback undoes them and no storage or wake-up runs before commit.',
  },
  'apps/server/src/store/messages.ts#MessageDeliveryJobs.inserted': {
    kind: 'contained',
    why: "The send's safety net (POD-7917): the message store's insert hook schedules the target's messages.deliver job row 30 s ahead through jobs.schedule in the insert transaction, so a rollback discards it; a job due later publishes no wake-up, and the runners' poll finds it.",
  },
  'apps/server/src/store/credentials.ts#CredentialsRepository.vault': {
    kind: 'contained',
    why: "The workspace's opened vault, read through a getter: a credential read asks it only `canOpen(keyId)`, an in-memory check of the data keys it holds. It writes nothing and publishes nothing.",
  },
  'apps/server/src/store/credentials.ts#CredentialsRepository.expiryChanged': {
    kind: 'contained',
    why: 'The workspace-store hook schedules or cancels the credential expiry row in the credential write transaction; rollback discards the job and its worker wake-up waits for the outer commit.',
  },
  'apps/server/src/store/pending-uploads.ts#PendingUploadsRepository.expiryCreated': {
    kind: 'contained',
    why: 'The workspace-store hook saves the earliest pending-upload expiry in the upload insert transaction; it performs no file I/O and registers its worker wake-up after the outer commit.',
  },
  'apps/server/src/store/artifact-uploads.ts#ArtifactUploadsRepository.expiryCreated': {
    kind: 'contained',
    why: 'The workspace-store hook saves the earliest artifact-upload expiry in the upload creation transaction; it performs no file I/O and registers its worker wake-up after the outer commit.',
  },
  'apps/server/src/store/artifact-uploads.ts#ArtifactUploadsRepository.accept': {
    kind: 'contained',
    why: 'The chunk cursor winner reserves completed blob bytes through WorkspaceLifecycle in the same transaction; plan lookup and file storage already finished, and rollback undoes both the reservation and cursor without an external effect.',
  },
  'apps/server/src/modules/sessions/inbox.ts#SessionInboxDeps.enqueueWithWake': {
    kind: 'contained',
    why: 'The parked queue port (POD-7919) checks authorization, then writes the queued row and session.run command through one SessionStore.transact. Nested queue, command and machine-nudge writes join it; the run broadcast and nudge signal register with afterCommit. It awaits no machine link, command reply or network effect.',
  },
  'apps/server/src/modules/sessions/inbox.ts#SessionInboxDeps.onWakeUnavailable': {
    kind: 'contained',
    why: "The message service's saved attention claim and event for a refused wake (POD-7912) join the caller's transaction; its optional external notification follows the outermost commit.",
  },
  'apps/server/src/modules/sessions/inbox.ts#InboxQueuePort.enqueue': {
    kind: 'contained',
    why: "The queue insertion wired in session-wiring.ts writes through store.sync.enqueueMessage; its session capture joins the caller's transaction and the Ledger publishes after the outermost commit.",
  },
  'apps/server/src/modules/sessions/session-revival.ts#SessionRevivalPorts.withSession': {
    kind: 'opaque',
    why: 'SessionResidency.withSession holds a counted residency lease, materializing through store reads only. It invokes the supplied request callback, whose body is walked at the call site; it neither serializes on a second lock nor contacts the machine.',
  },
  'apps/server/src/modules/sessions/session-run.ts#SessionRunPorts.withSession': {
    kind: 'opaque',
    why: 'The run request reenters SessionResidency.withSession, a residency lease over the held session or store reads. The supplied callback is walked at its call site and the lease adds no external effect.',
  },
  'apps/server/src/modules/sessions/session-run.ts#SessionRun.fn': {
    kind: 'opaque',
    why: 'The callback passed to SessionRun.withSession, invoked directly only in bare fixtures without a residency port. Its written body is walked at the call site; the wrapper adds no work of its own.',
  },
  'apps/server/src/modules/sessions/session-run.ts#SessionRunPorts.explicitSelectionFor': {
    kind: 'contained',
    why: 'SessionRevival.explicitSelectionFor reads stored settings and the model catalog and validates a launch choice, without requesting a secret or contacting a machine. Queued wakes supply no explicit choice and do not reach this branch.',
  },
  'apps/server/src/modules/sessions/inbox.ts#InboxQueuePort.claim': {
    kind: 'contained',
    why: "The settlement's claim (POD-7911): store.sync.claimQueuedMessage, one DELETE ... RETURNING of the queued row through the capture form in the inbox's transaction; its session change commits or rolls back with it, and subscriber delivery follows the outermost commit.",
  },
  'apps/server/src/modules/sessions/inbox.ts#InboxQueuePort.markFailureReported': {
    kind: 'contained',
    why: "The reported-once mark (POD-7911): store.sync.markQueuedFailureReported, one guarded UPDATE of a column no record reads, in the inbox's transaction. It appends no change and publishes nothing.",
  },
  'apps/server/src/modules/sessions/inbox.ts#InboxAttentionPort.promptFailed': {
    kind: 'contained',
    why: "Writes the owner's prompt-failure event row in the inbox's transaction; the wiring hands the attention.raised bus signal to afterCommit, so nothing leaves the process before the commit.",
  },
  'apps/server/src/modules/sessions/inbox.ts#InboxAuthorizationPort.unconfirmed': {
    kind: 'contained',
    why: "The message row's guarded move to unconfirmed through commitMessages: Ledger.commit runs on SessionStore.transact, which joins the inbox's transaction as a savepoint; its change and subscriber delivery follow the outermost commit or roll back with it.",
  },
  'apps/server/src/modules/sessions/inbox.ts#SessionInboxDeps.ownerOf': {
    kind: 'contained',
    why: "Reads the session's owner (ownership.sessionOwner) to address the failure notice; a read, it writes and publishes nothing.",
  },
  'packages/blob-store/src/local.ts#LocalBlobStore.writer': {
    kind: 'opaque',
    why: "The write callback the local blob store hands its transfer fence. Its body is the adapter's own put, delete or copy, declared in the same file and walked there.",
  },
  'packages/blob-store/src/local.ts#LocalBlobStore.section': {
    kind: 'opaque',
    why: "The work the local blob store runs while it holds a key's lock file (POD-8128): the adapter's own compare and rename or unlink, declared at the call site in local.ts and walked there.",
  },
  'packages/blob-store/src/local.ts#LocalBlobStore.stillOurs': {
    kind: 'opaque',
    why: "The lock-file token re-read the local blob store hands its locked section (POD-8128); its body is declared in local.ts's underLock and walked there.",
  },
  'packages/blob-store/src/local.ts#LocalBlobStore.op': {
    kind: 'opaque',
    why: "The single file call the local blob store retries while Windows reports the file busy (POD-8128); the body is the adapter's own call, declared at the call site in local.ts and walked there.",
  },
  'packages/blob-store/src/local.ts#LockTuning.onStep': {
    kind: 'contained',
    why: 'A test-only hook of the local blob store (POD-8128): the composition root never sets it, so in a server it is undefined and nothing runs.',
  },
  'packages/blob-store/src/internal.ts#KeyedMutex.task': {
    kind: 'opaque',
    why: "The work the local blob store's per-key mutex runs; the body is the adapter's own file operation, declared at the call site in local.ts and walked there.",
  },
  'packages/blob-store/src/internal.ts#KeyedMutex.release': {
    kind: 'contained',
    why: 'Resolves an in-process promise that hands the key to the next waiter; nothing outside the process can see it.',
  },
  'packages/sync/src/replica/side-state.ts#SideStateHook.read': {
    kind: 'contained',
    why: 'The side-state guard (POD-7454): checks whether a side-state read runs inside a MobX derivation, then warns, records or throws in process; production installs none. It reads and writes nothing outside the process.',
  },
  'packages/sync/src/replica/side-state.ts#SideStateHook.signalled': {
    kind: 'contained',
    why: "The side-state guard's reviewed-read wrapper: runs its callback with the current derivation marked as covered, in process. The callback's own body is walked where it is declared.",
  },
  'packages/sync/src/adapters/indexeddb/idb.ts#IdbKeyRangeLike.bound': {
    kind: 'contained',
    why: 'Builds an IndexedDB key range value (the marker rows of one principal, POD-7086) for a delete staged in the same native transaction; constructing it reads and writes nothing.',
  },
  'apps/server/src/store/events.ts#EventFeedCapture.EventFeedCapture': {
    kind: 'contained',
    why: 'The event append capture names window changes through Ledger.commit in the event insert transaction; rollback discards the row and log entries together, and subscriber delivery follows the outermost commit.',
  },
  'apps/server/src/store/interactions.ts#InteractionFeedCapture.InteractionFeedCapture': {
    kind: 'contained',
    why: 'The interaction capture names successful guarded row changes through Ledger.commit in the source transaction; subscriber delivery follows its outermost commit and rollback discards both row and log writes.',
  },
  'apps/server/src/store/interactions.ts#InteractionsRepository.query': {
    kind: 'opaque',
    why: 'The interaction repository supplies its own prepared SQL write callbacks in this file, as MessagesRepository.query does; those callback bodies are checked where they are declared.',
  },
  'apps/server/src/store/grants.ts#GrantsRepository.hasMemberRow': {
    kind: 'contained',
    why: "Answers which of the given people still have a member row while a removed member's credential grants are handed over (POD-7594): UsersRepository.hasMemberRow, a read through the per-operation account loader on the store's drizzle handle inside the removal's transaction. It writes nothing and publishes nothing.",
  },
  'apps/server/src/store/users.ts#UsersRepository.memberCreated': {
    kind: 'contained',
    why: 'Creates the member default thread through the repository write funnel in the account transaction; its log capture joins the transaction and delivers to subscribers only after commit.',
  },
  'apps/server/src/store/users.ts#UsersRepository.memberRemoved': {
    kind: 'contained',
    why: "Deletes a removed member's person-memory facts and evidence (POD-7745) through PersonMemoryRepository's write funnel in the removal's transaction; its change-log capture joins that transaction and delivers only after commit.",
  },
  'apps/server/src/store/machine-record-writes.ts#CompareMachineRecords.CompareMachineRecords': {
    kind: 'contained',
    why: 'Builds records around the source write and appends their changes with checkout reach in the same store transaction. Its write callback is a declared span root and delivery follows the outermost commit.',
  },
  'apps/server/src/store/machine-record-writes.ts#MachineIds.MachineIds': {
    kind: 'contained',
    why: 'Selects affected machine identifiers through prepared store reads in the current transaction. The providers read machine IDs or grant resource IDs.',
  },
  'apps/server/src/store/machine-record-context.ts#MachineRecordContextRepository.write': {
    kind: 'opaque',
    why: 'The settings source write supplied to writeFleetChannel. Its body is checked at that declared span opener and commits with the resolved fleet channel.',
  },
  'apps/server/src/modules/updates/recovery-store.ts#UpdateRecoveryStore.snapshot': {
    kind: 'opaque',
    why: 'Builds the checkpoint after acquiring the write lane. The caller supplies its body at the declared UpdateRecoveryStore.write span opener.',
  },
  'apps/server/src/modules/updates/recovery-store.ts#UpdateRecoveryPersistence.write': {
    kind: 'contained',
    why: 'Persists the checkpoint and compares any affected machine records in the same store transaction. The snapshot callback is checked at the declared write opener.',
  },
  'apps/server/src/modules/updates/service.ts#UpdatesDeps.now': {
    kind: 'contained',
    why: 'The injected updater clock supplies checkpoint timestamps through a read of time with no external publication.',
  },
  'apps/server/src/store/user-preferences.ts#UserPreferencesRepository.written': {
    kind: 'contained',
    why: "The settings repository's per-operation memo invalidation after a preference row write [POD-6218]: it forgets an in-process resolution, performs no I/O and publishes nothing, so a rollback leaves nothing outside the process changed.",
  },
  'apps/server/src/modules/user-records/records.ts#UserRecordDeps.sessions': {
    kind: 'contained',
    why: "The sessions repository's pin and tab-order reads and writes [POD-6673]: composition binds it to SessionsRepository, whose statements join the entry point's transaction; the change entries go through Ledger.commit in the same unit, so a rollback takes them with it and nothing outside the process saw them.",
  },
  'packages/runtime/src/settings.ts#<module>.<anonymous>': {
    kind: 'contained',
    why: 'The legacy harness-backend migration callback only maps one settings value to another; it performs no I/O or publication, so rollback leaves nothing outside the process changed.',
  },
  'packages/harness/src/manifest.ts#<module>.canonicalDriverId': {
    kind: 'contained',
    why: 'Pure string normalisation of a driver id (claude-pty -> generic-pty); no I/O, no state, nothing observable outside this process.',
  },
  'apps/server/src/modules/issues/issue-reader.ts#CommittedIssueReader.rows': {
    kind: 'contained',
    why: 'Reads the existing committed IssueStore map without I/O or publication; rollback leaves nothing observable outside this process.',
  },
  'apps/server/src/identity/member-credentials.ts#MemberCredentials.hasPassword': {
    kind: 'contained',
    why: "Reads whether the member's account has a password login method (POD-6746): the member row through UsersRepository and one read of the identity package, both on the store's one drizzle handle inside the open transaction. No I/O outside the database and nothing is published.",
  },
  'apps/server/src/identity/member-credentials.ts#MemberCredentials.setPasswordHash': {
    kind: 'contained',
    why: "Writes the password login method of the member's account from a hash made before the transaction opened (POD-6746). The identity package's transaction is the store's `createOrJoinTransaction`, so the write joins the setup transaction and rolls back with it; a password write steps no membership version, writes no member row and publishes nothing.",
  },
  'packages/identity/src/types.ts#MembershipOperations.list': {
    kind: 'contained',
    why: "Reads the workspace's memberships with the identity package's own statements on the store's drizzle handle (POD-6746, `ensureLocalIdentity`); it joins the open transaction and has no effect outside the database.",
  },
  'packages/identity/src/types.ts#MembershipOperations.firstTwoActiveMembers': {
    kind: 'contained',
    why: 'One bounded membership read. During setup it joins the local workspace transaction and publishes nothing.',
  },
  // THE SIGN-IN CARRY-OVER'S ONE TRANSACTION (POD-6751; docs/design/sign-in-carry-over.md, section 4.2).
  'apps/server/src/sign-in-carry-over.ts#SignInCarryOverDeps.now': {
    kind: 'contained',
    why: 'Reads the clock, so that the consuming statement, the carry record and the repeat use one instant. No I/O and nothing is published.',
  },
  'apps/server/src/sign-in-carry-over.ts#SignInCarryOverDeps.audit': {
    kind: 'contained',
    why: "Inserts the one audit row of a carry through UsersRepository.audit on the store's drizzle handle; it joins the carry's transaction and rolls back with it. Nothing leaves the database.",
  },
  'packages/identity/src/types.ts#MembershipOperations.accountOfActiveMember': {
    kind: 'contained',
    why: "One read of a membership by primary key with the identity package's own statement on the store's drizzle handle; it joins the carry's transaction and has no effect outside the database. An assistant's check at a hand-over (POD-9295) reads it the same way; on hosted Podium that is one read of the platform's database, which publishes nothing either.",
  },
  'packages/identity/src/types.ts#DeviceSignInOperations.create': {
    kind: 'contained',
    why: "Creates the device sign-in an old sign-in is exchanged for. The identity package writes the row through the sign-in library's adapter on the store's drizzle handle, so it joins the carry's transaction and rolls back with it (pinned by the injected-fault test of sign-in-carry-over.carry.test.ts). It sends nothing: the cookie it returns is added to the response after the commit, and no socket, agent or daemon learns of a sign-in that did not commit.",
  },
  'apps/server/src/identity/member-of-request.ts#MemberOfRequest.<anonymous>': {
    kind: 'contained',
    why: "Resolves the cookie of a carry record inside the carry's transaction (the repeat, section 4.3): one read of the identity package on the store's drizzle handle and one read of the member row, plus the package's hourly last-seen touch, which joins the transaction. No effect outside the database.",
  },
  'packages/identity/src/types.ts#MembershipOperations.adopt': {
    kind: 'contained',
    why: "Gives a member row its membership and account at boot (POD-6746, `ensureLocalIdentity`): membership, account and workspace revision rows written by the identity package through the store's `createOrJoinTransaction`, and the member row through `UsersRepository.writeMemberRow`, whose own effects are analysed where it is declared. Everything joins the one boot transaction and rolls back with it; nothing is sent outside the process.",
  },
  'packages/identity/src/types.ts#AccountOperations.create': {
    kind: 'contained',
    why: 'The local upgrade creates the account and copies an existing hash through the identity port. Those writes use the same store transaction as the member and membership rows.',
  },
  'packages/identity/src/types.ts#AccountOperations.updateProfile': {
    kind: 'contained',
    why: 'The local upgrade copies the avatar before adopting the member. The account write joins the store transaction, and there is no membership for that account to notify yet.',
  },
  'packages/identity/src/membership/legacy-link.ts#LegacyLinkImporter.<anonymous>': {
    kind: 'contained',
    why: 'The internal legacy link import writes the stored hash and expiry through the workspace transaction. It does not issue or send a link.',
  },
  'packages/identity/src/types.ts#TransactionPort.fn': {
    kind: 'opaque',
    why: "the body the identity package runs in a transaction of the server's store (POD-6746): `SessionStore.identityDatabase()` hands the package `createOrJoinTransaction`, and this is the package's callback inside it. Its statements go through the store's one drizzle handle and join that transaction; what the package does there is its own membership, account and device sign-in writes, and the member row write, which is `UsersRepository.writeMemberRow` and is analysed where it is declared.",
  },
  'apps/server/src/store/committed-rows.ts#CommittedRows.query': {
    kind: 'opaque',
    why: 'The repository-supplied write callback; every CommittedRows.write argument is a span root, so its effects are checked where the query is declared.',
  },
  'packages/model/src/identity/first-admin.ts#<module>.firstAdminMemberId': {
    kind: 'contained',
    why: 'Resolves the active administrator through the owning store’s earliestAdmin query; it only reads database state, so rollback leaves no externally observed effect.',
  },
  'apps/server/src/store/change-log-commit.ts#ChangeLogCommit.ChangeLogCommit': {
    kind: 'contained',
    why: "a repository's change-log hook (POD-6920): inside an open change-log commit it runs the write as is; otherwise it runs it as a Ledger commit, a savepoint of the enclosing transaction whose delivery waits for the outermost commit (`postCommit`), so nothing outside the process sees it before then",
  },
  'apps/server/src/store/change-log-commit.ts#ChangeLogCommit.write': {
    kind: 'contained',
    why: "the repository write a change-log hook runs (POD-6920): the repository's own statements on the store connection, inside the span",
  },
  'apps/server/src/store/change-log-commit.ts#<module>.write': {
    kind: 'contained',
    why: "the repository write `throughChangeLog` and `inChangeLogTransaction` run (POD-6920): the repository's own statements on the store connection, inside the span",
  },
  'apps/server/src/store/change-log-commit.ts#<module>.transaction': {
    kind: 'contained',
    why: "the repository's own transaction runner, used by `inChangeLogTransaction` when no hook is installed (a store-level test): `createOrJoinTransaction` over the same connection",
  },
  'apps/server/src/store/settings.ts#SettingsRepository.write': {
    kind: 'contained',
    why: "the preference write `inSettingsCommit` runs inside the instance capture's change-log commit (POD-6920): the settings repository's own statements on the store connection",
  },
  'apps/server/src/store/messages.ts#MessagesRepository.query': {
    kind: 'opaque',
    why: "The messages repository's own write callback, handed to its write funnel [POD-4764]; every caller's query is declared in the same file and is checked there, exactly as CommittedRows.query is.",
  },
  'apps/server/src/store/effects.ts#EffectsRepository.query': {
    kind: 'opaque',
    why: "The effects repository's own write callback, handed to its write funnel [POD-6357]; every caller's query is declared in the same file and is checked there, exactly as MessagesRepository.query is.",
  },
  'apps/server/src/store/effects.ts#EffectFeedCapture.EffectFeedCapture': {
    kind: 'contained',
    why: "The effect record feed's capture [POD-6357]: it appends the rows' feed changes to the change log through Ledger.commit, which joins this same transaction and defers subscriber delivery past the outermost commit. The trigger is registered separately with afterCommit. A rollback takes the appended changes with it and nothing outside the process saw them.",
  },
  'apps/server/src/store/notices.ts#NoticesRepository.query': {
    kind: 'opaque',
    why: "The notices repository's own write callback, handed to its write funnel (write) [POD-6881]; every caller's query is declared in the same file and is checked there, exactly as EffectsRepository.query is.",
  },
  'apps/server/src/store/notices.ts#NoticeFeedCapture.NoticeFeedCapture': {
    kind: 'contained',
    why: "The inboxNotice record feed's capture [POD-6881]: it appends the written rows' inboxNotice changes to the change log through Ledger.capture, which joins this same transaction and defers subscriber delivery past the outermost commit. A rollback takes the appended changes with it and nothing outside the process saw them.",
  },
  'apps/server/src/modules/notices/mentions.ts#CommentMentionsDeps.activeMembers': {
    kind: 'contained',
    why: "POD-7674's worktree-free comment reaches the mention resolver (POD-6881): active members are read through UsersRepository on the store handle; no write or publication leaves the transaction.",
  },
  'apps/server/src/modules/notices/mentions.ts#CommentMentionsDeps.readersOf': {
    kind: 'contained',
    why: "POD-7674's worktree-free comment asks which mentioned members may read the issue. The composition returns the supplied member ids; this access read writes and publishes nothing.",
  },
  'apps/server/src/modules/notices/mentions.ts#CommentMentionsDeps.emitNotice': {
    kind: 'contained',
    why: "POD-7674's worktree-free comment reaches NoticeService.emitNotice: the notice row and feed change join the comment's transaction, and external push is registered with afterCommit. Rollback removes the notice and prevents the push.",
  },

  'apps/server/src/store/settings.ts#InstancePreferencesFeedCapture.InstancePreferencesFeedCapture':
    {
      kind: 'contained',
      why: "The instance settings record feed's capture [POD-6677]: it appends the written blob's instancePreferences change to the change log through Ledger.commit, which joins this same transaction and defers subscriber delivery past the outermost commit. A rollback takes the appended change with it and nothing outside the process saw it.",
    },

  'apps/server/src/store/messages.ts#MessagesRepository.fail': {
    kind: 'opaque',
    why: "The status move a failure runs beside its sender's notice [POD-4778], handed to the repository's own failWith; every such move is declared in the same file, through its write funnel, and is checked there, exactly as MessagesRepository.query is.",
  },
  'apps/server/src/store/guarded-move.ts#GuardedMove.write': {
    kind: 'opaque',
    why: "The owning repository's guarded UPDATE, handed to moveStatus [POD-4765]; each is declared in its repository through that repository's write funnel and is checked there.",
  },
  'apps/server/src/store/guarded-move.ts#GuardedMove.read': {
    kind: 'opaque',
    why: "The owning repository's one-row status SELECT, read only when a guarded move did not apply [POD-4765]; declared beside the write in its repository and checked there.",
  },
  'packages/model/src/records/index.ts#<module>.recordOf': {
    kind: 'contained',
    why: 'A lookup in the declared record table by kind: the marker map sorts a marker it sets by the links its collection declares (POD-7119). Pure data; no I/O, nothing observable outside the process.',
  },
  'packages/model/src/state-machine.ts#StateMachine.allowedFrom': {
    kind: 'contained',
    why: 'A lookup in the declared transition table: the states a row may be in for a move into one state. Pure data; no I/O, nothing observable outside the process.',
  },
  'apps/server/src/store/messages.ts#MessageFeedCapture.MessageFeedCapture': {
    kind: 'contained',
    why: 'The chat message feed capture names the changed records through Ledger.commit in the source transaction. Subscriber delivery follows the outermost commit, and a rollback discards the row writes and their log appends together.',
  },
  'apps/server/src/store/events.ts#EventPruneFeedCapture.EventPruneFeedCapture': {
    kind: 'contained',
    why: 'The retention capture reads the event window and names its changed records through Ledger.commit inside the deletion transaction. Subscriber delivery follows the outermost commit.',
  },
  'apps/server/src/store/sessions.ts#SessionsRepository.purgeObservationCheckpoint': {
    kind: 'contained',
    why: 'The awaited observation-checkpoint repository delete joins the session purge transaction and writes only database rows.',
  },
  'apps/server/src/modules/machines/records.ts#MachineRecordsDeps.facts': {
    kind: 'contained',
    why: "The machine records' read of the machines' record facts [POD-6644]: composition binds it to the machines service's store reads, which join the records write's transaction; it writes and publishes nothing.",
  },
  'apps/server/src/modules/machines/records.ts#MachineRecordsDeps.grants': {
    kind: 'contained',
    why: "The machine records' one grouped read of the machines' grant edges [POD-6644], on the store inside the same transaction; it writes and publishes nothing.",
  },
  'apps/server/src/modules/machines/records.ts#MachineRecordsDeps.members': {
    kind: 'contained',
    why: "The machine records' read of the enabled members and their roles [POD-6644], on the store inside the same transaction; it writes and publishes nothing.",
  },
  'apps/server/src/modules/machines/records.ts#MachineRecordsDeps.of': {
    kind: 'contained',
    why: 'The recorded checkout reach of the machines whose access rows this write appended [POD-6644]: one grouped read of checkout_reach inside the same transaction; it writes and publishes nothing.',
  },
  'apps/server/src/modules/machines/records.ts#MachineRecordsDeps.lost': {
    kind: 'contained',
    why: 'The lost checkouts of the machines whose access rows this write appended [POD-6644]: one grouped read of checkout_lost inside the same transaction; it writes and publishes nothing.',
  },
  'apps/server/src/modules/machines/records.ts#MachineRecordsDeps.paths': {
    kind: 'contained',
    why: "The live checkouts of the machines where a member's reach shrank [POD-6644]: one grouped read of checkouts inside the same transaction, only on a shrink; it writes and publishes nothing.",
  },
  'apps/server/src/modules/machines/records.ts#MachineRecordsDeps.apply': {
    kind: 'contained',
    why: "The appended members' new checkout reach and the checkouts a shrink took from them or a re-grant gave back, written to the server-only checkout_reach and checkout_lost tables [POD-6644] in the same transaction as the access rows' capture. Nothing outside the process reads them until commit, and a rollback takes them with the rows.",
  },
  'apps/server/src/machine-access.ts#MachineOwnershipIndex.rowFor': {
    kind: 'contained',
    why: 'A lookup in the ownership index the machine records built from rows they already read [POD-6644]; pure over that map.',
  },
  'apps/server/src/machine-access.ts#MachineOwnershipIndex.delegatedMachines': {
    kind: 'contained',
    why: 'A lookup in the same in-memory ownership index [POD-6644]; pure over rows already read, no I/O.',
  },
  'apps/server/src/modules/checkouts/service.ts#CheckoutsDeps.writer': {
    kind: 'contained',
    why: "The checkout record feed's writer [POD-6644]: composition binds it to the server's system-scoped writer, whose commit compares the scan's checkout records around the row write and appends changes in the same transaction, and subscriber delivery waits for the outermost commit. A rollback takes the appended changes with the checkout rows and nothing outside the process saw them.",
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.arbitrate': {
    kind: 'contained',
    why: 'Wraps a writer in the issue revision arbitration (IssueAuthorityArbitration.wrap, POD-6594): it returns a writer and does no I/O itself; the commit it later makes is analysed at its own call.',
  },
  /* --- captured projection inputs (POD-3855) ------------------------------ */
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.sessionFacts': {
    kind: 'contained',
    why: 'a zero-IO snapshot of the live session registry; reading it publishes nothing outside this process',
  },
  'apps/server/src/modules/machines/service.ts#MachineFactsSnapshot.loginCondition': {
    kind: 'contained',
    why: 'a login predicate over the captured machine facts map, with no store or service access',
  },
  'apps/server/src/modules/machines/service.ts#MachineFactsSnapshot.name': {
    kind: 'contained',
    why: 'a display-name lookup in the captured machine facts map, with no externally observable effect',
  },
  'apps/server/src/store/executor/sync-drizzle.ts#PreparedQueryForDb.PreparedQueryForDb': {
    kind: 'opaque',
    why: 'the caller-supplied prepared-query builder behind a per-drizzle-instance cache; current factories only prepare queries, but the generic callback is judged at its declaration rather than assumed pure here',
  },
  /* --- POD-3366's shared staged layer -------------------------------------- */
  'packages/sync/src/authority/staged-projection.ts#StagedOverlay.commit': {
    kind: 'contained',
    why: "the promotion step of the shared staged layer: it writes ONE already-committed entry into whatever in-memory projection its holder keeps. Constructor-injected, and every holder's implementation is a map write — change-log's baseline, the session repository's durable states, the issue row map. Nothing outside the process can tell it ran, and it runs only from a commit application, i.e. after the outermost commit has already happened.",
  },
  /* --- POD-3328's baseline fold port -------------------------------------- */
  'packages/sync/src/authority/ports.ts#BaselineFoldPort.spanOpen': {
    kind: 'contained',
    why: 'a predicate asking whether an enclosing unit of work is open. It reads the ambient span state and returns a boolean; it writes nothing, and nothing outside the process can tell it was called. Its ANSWER decides whether the fold applies at once or waits for the outermost commit, which is the rule-19 judgement — but asking the question is not itself an effect.',
  },
  'packages/sync/src/authority/ports.ts#CommitRegistration.live': {
    kind: 'contained',
    why: 'a predicate asking whether ONE registered commit application is still going to run, which is `BaselineFoldPort.spanOpen` at frame granularity [POD-3364]. It reads a flag the registry cleared on the rollback path and returns a boolean; it writes nothing, registers nothing, and nothing outside the process can tell it was called. Its ANSWER decides whether a staged entry is dropped on the way in — the same rule-19 judgement `spanOpen` carries, and asking the question is not itself an effect.',
  },
  /* --- the sync adapter's narrow port over the store's query capability
         [POD-3338 for the port, POD-3416 for what it carries] --------------- */
  'packages/sync/src/adapters/sqlite/store-queries.ts#StoreQueries.createOrJoinTransaction': {
    kind: 'contained',
    why: "the sync adapter's port over the store's transaction. The server's implementation is the nesting-safe runtime helper over the SAME connection the composition root's own spans run on, so this OPENS a unit of work or degrades to a savepoint inside one; it performs no effect of its own and nothing outside the process can tell it ran until the outermost commit. Declared separately from the server's `StoreQueries` only because a package may not import an app.",
  },
  'apps/server/src/store/executor/sync-drizzle.ts#StoreQueries.createOrJoinTransaction': {
    kind: 'contained',
    why: "the store's own synchronous span, and the twin of the sync adapter's port above. It runs the nesting-safe runtime helper over the executor's connection, so it OPENS a unit of work or degrades to a savepoint inside one; it performs no effect of its own and nothing outside the process can tell it ran until the outermost commit.",
  },
  /* --- the raw SQLite handle, still in place until the flip ---------------- */
  'packages/runtime/src/sqlite/types.ts#SqlStatement.run': {
    kind: 'contained',
    why: 'a SQL statement',
  },
  'packages/runtime/src/sqlite/types.ts#SqlStatement.get': {
    kind: 'contained',
    why: 'a SQL statement',
  },
  'packages/runtime/src/sqlite/types.ts#SqlStatement.all': {
    kind: 'contained',
    why: 'a SQL statement',
  },
  'packages/runtime/src/sqlite/types.ts#SqlStatement.values': {
    kind: 'contained',
    why: 'a SQL statement',
  },
  'packages/runtime/src/sqlite/types.ts#SqlDatabase.prepare': {
    kind: 'contained',
    why: 'a SQL statement',
  },
  'packages/runtime/src/sqlite/types.ts#SqlDatabase.exec': {
    kind: 'contained',
    why: 'a SQL statement',
  },
  'packages/runtime/src/sqlite/types.ts#SqlDatabase.close': {
    kind: 'contained',
    why: 'the connection, not an effect a caller outside the process observes',
  },

  /* --- the executor's own scope ------------------------------------------- */
  'apps/server/src/store/executor/read-scope.ts#ReadScope.slot': {
    kind: 'contained',
    why: 'a read scope slot: a cache of query results inside the frame',
  },
  'apps/server/src/store/executor/read-scope.ts#ReadScopeSlotKey.create': {
    kind: 'contained',
    why: 'a read scope slot key: pure',
  },
  // POD-6147/6149/6155 (prepared queries, per-operation loaders, world index
  // removal): the members below were added by those lanes and judged here.
  'packages/sync/src/adapters/sqlite/prepared.ts#<module>.build': {
    kind: 'opaque',
    why: 'the caller-supplied builder of a prepared query or query family; current definitions only build drizzle statements, but the generic callback is judged at each declaration rather than assumed pure here',
  },
  'packages/sync/src/adapters/sqlite/prepared.ts#<module>.<anonymous>': {
    kind: 'opaque',
    why: 'the memoising wrapper around a caller-supplied prepared-query builder; it adds no I/O of its own, and the builder is judged at its declaration',
  },
  // POD-6959 (workspace store context, POD-7009): a workspace definition's
  // accessor, and the bound view's `execute` that executeRaw calls.
  'packages/sync/src/adapters/sqlite/prepared.ts#PreparedAccessor.<anonymous>': {
    kind: 'opaque',
    why: "a workspace definition's accessor: it returns the definition's statement prepared once per drizzle instance, or that statement's bound view for a workspace handle, which fills workspaceId and checks the open transaction's workspace; no I/O of its own, and the builder is judged at its declaration",
  },
  'packages/sync/src/adapters/sqlite/prepared.ts#PreparedFamilyAccessor.<anonymous>': {
    kind: 'opaque',
    why: "a workspace family's accessor: the same as PreparedAccessor, per shape; no I/O of its own, and the builder is judged at its declaration",
  },
  'apps/server/src/store/executor/sync-drizzle.ts#<module>.execute': {
    kind: 'contained',
    why: "executeRaw's call of a prepared raw statement (or its bound view, which adds the workspace): one statement on the store's drizzle instance, routed to the open transaction's connection; no effect outside the database",
  },
  // POD-7013: the first repositories that run workspace statements through a handle.
  'packages/sync/src/adapters/sqlite/prepared.ts#Bound.<anonymous>': {
    kind: 'contained',
    why: "a bound view's get, all, run, values or execute: the definition's prepared statement with workspaceId filled from the handle, after checking the open transaction is the same workspace's; one statement on the store's drizzle instance, routed to the open transaction's connection, so no effect outside the database",
  },
  // POD-6977 (tables from the binding): the store's and the sync adapter's
  // typed names for the same two helpers of prepared.ts.
  'apps/server/src/store/executor/sync-drizzle.ts#<module>.prepared': {
    kind: 'opaque',
    why: "prepared.ts's prepared under the store's types (the same function): it memoises a caller-supplied builder per drizzle instance and adds no I/O of its own; the builder is judged at its declaration",
  },
  'apps/server/src/store/executor/sync-drizzle.ts#<module>.preparedFamily': {
    kind: 'opaque',
    why: "prepared.ts's preparedFamily under the store's types (the same function): it memoises a caller-supplied builder per drizzle instance and shape and adds no I/O of its own; the builder is judged at its declaration",
  },
  'apps/server/src/store/executor/sync-drizzle.ts#<module>.<anonymous>': {
    kind: 'opaque',
    why: 'the memoising wrapper a store definition is (prepared.ts, typed for the store); it adds no I/O of its own, and the builder is judged at its declaration',
  },
  // POD-6995 (two-engine slice): a two-form definition's statement, typed with its
  // declared values.
  'apps/server/src/store/executor/dialect-prepared.ts#DialectStatement.<anonymous>': {
    kind: 'contained',
    why: "a two-form definition's run method (get, all, run, values, execute): the statement of the form the store's engine built, one statement on the store's drizzle instance, routed to the open transaction's connection; no effect outside the database",
  },
  // POD-6985: change capture's Postgres form (sync/capture-pg.ts), reached from a span
  // through the message status move, which the repository prepares on its first call.
  // Each renders SQL with drizzle's Postgres dialect; none runs a statement.
  'apps/server/src/sync/capture-pg.ts#PgWriteBuilder.buildUpdateSet': {
    kind: 'contained',
    why: "drizzle's Postgres dialect renders an update's SET list as SQL text; a pure computation, no statement runs",
  },
  'apps/server/src/sync/capture-pg.ts#PgWriteBuilder.buildInsertQuery': {
    kind: 'contained',
    why: "drizzle's Postgres dialect renders an insert as SQL text for the capture form; a pure computation, no statement runs",
  },
  'apps/server/src/sync/capture-pg.ts#PgWriteBuilder.buildDeleteQuery': {
    kind: 'contained',
    why: "drizzle's Postgres dialect renders a delete as SQL text for the capture form; a pure computation, no statement runs",
  },
  'apps/server/src/sync/capture-pg.ts#PgWriteBuilder.buildSelection': {
    kind: 'contained',
    why: "drizzle's Postgres dialect renders a RETURNING selection as SQL text; a pure computation, no statement runs",
  },
  'apps/server/src/sync/capture-pg.ts#PgWriteBuilder.sqlToQuery': {
    kind: 'contained',
    why: "drizzle's Postgres dialect turns a SQL fragment into query text and parameters; a pure computation, no statement runs",
  },
  'apps/server/src/sync/capture-pg.ts#RowRef.RowRef': {
    kind: 'contained',
    why: 'the capture form names one column of the old or new row as an SQL expression string; a pure computation, no statement runs',
  },
  // POD-7123: the shared asking derivation and its Postgres write form only
  // construct SQL. These callbacks never execute a statement or publish an effect.
  'apps/server/src/migrations/session-asks-user.ts#AskingRowRef.AskingRowRef': {
    kind: 'contained',
    why: 'the asking derivation names a proposed or stored row column as an SQL expression string; a pure computation, no statement runs',
  },
  'apps/server/src/migrations/session-asks-user.ts#AskingRelation.AskingRelation': {
    kind: 'contained',
    why: 'the asking derivation renders a table name or its post-write SQL relation; a pure computation, no statement runs',
  },
  'apps/server/src/sync/asking-pg.ts#ConflictSet.replace': {
    kind: 'contained',
    why: 'rebuilds the Drizzle upsert SET syntax tree with the derived boolean assignment while retaining parameter encoders; no statement runs and rollback leaves no outside effect',
  },
  'packages/sync/src/collections/rule-sql.ts#RuleSqlDialect.jsonTextPath': {
    kind: 'contained',
    why: 'renders the dialect-specific SQL expression for a JSON text path; a pure computation, no statement runs',
  },
  'packages/sync/src/collections/rule-sql.ts#RuleSqlDialect.jsonObject': {
    kind: 'contained',
    why: 'renders the dialect-specific SQL expression that admits a JSON object; a pure computation, no statement runs',
  },
  'packages/sync/src/collections/rule-sql.ts#RuleSqlDialect.jsonObjectMember': {
    kind: 'contained',
    why: 'renders the dialect-specific SQL expression that admits an object member; a pure computation, no statement runs',
  },
  'packages/sync/src/collections/rule-sql.ts#RuleSqlDialect.bool': {
    kind: 'contained',
    why: 'returns the dialect boolean literal value as a boolean or zero/one; a pure computation with no I/O or publication',
  },
  'packages/sync/src/adapters/sqlite/sync-repository.ts#<module>.<anonymous>': {
    kind: 'opaque',
    why: 'the memoising wrapper a sync-repository definition is (prepared.ts, typed for the adapter); it adds no I/O of its own, and the builder is judged at its declaration',
  },
  'apps/server/src/store/executor/operation-loader.ts#OperationLoader.loadMany': {
    kind: 'contained',
    why: "POD-6189: reads rows through the loader's batch on the store's own database (inside a span, on the span's connection) and memoises them for the operation in this process; no publication, and a rollback leaves no memo behind (a span that wrote the rows reads into a frame memo)",
  },
  // POD-6158 (issue map removal, D1a): the point reads that replace the map,
  // and the old/new comparison beside them until the map is deleted.
  'apps/server/src/store/executor/operation-loader.ts#OperationLoader.load': {
    kind: 'contained',
    why: "POD-6158: reads one row through the loader's batch on the store's own database (inside a span, on the span's connection) and memoises it for the operation in this process, as loadMany does; no publication, and a rollback leaves no memo behind",
  },
  'apps/server/src/store/executor/operation-scope.ts#OperationScope.slot': {
    kind: 'contained',
    why: "POD-6158: an operation's memo slot (the broadcast viewer's id), held in this process and dropped when the operation ends; no I/O or publication",
  },
  'apps/server/src/store/issue-listings.ts#<module>.run': {
    kind: 'contained',
    why: "POD-6192: perChunk's per-chunk callback, a prepared read of issue rows or their joins on the store's own database (inside a span, on the span's connection); no write or publication",
  },
  'apps/server/src/modules/issues/service/core.ts#<module>.rowOf': {
    kind: 'contained',
    why: "POD-6158: inBootOrder's accessor from a truth entry to the issue row it was read from; pure, no I/O",
  },
  'apps/server/src/modules/issues/service/core.ts#<module>.resolve': {
    kind: 'contained',
    why: "POD-6158: the repository registry's path-to-repo-id resolver, a pure function over the roots it read; no I/O of its own",
  },
  'apps/server/src/store/executor/operation-loader.ts#OperationLoader.invalidate': {
    kind: 'contained',
    why: 'drops the per-operation loader cache held in the read scope; no I/O or publication, so a rollback leaves nothing outside this process changed',
  },
  'apps/server/src/store/issues.ts#IssueRowsWrite.all': {
    kind: 'contained',
    why: "runs a prepared issues-table write against the store's own database inside the span; the transaction's rollback undoes it",
  },
  'apps/server/src/store/issues.ts#IssuesRepository.upsert': {
    kind: 'contained',
    why: "the repository's cached prepared issue upsert, run on the store's own database inside the span; rollback undoes it",
  },
  'apps/server/src/store/issues.ts#IssuesRepository.remove': {
    kind: 'contained',
    why: "the repository's cached prepared issue delete, run on the store's own database inside the span; rollback undoes it",
  },
  'apps/server/src/store/issues.ts#IssuesRepository.seq': {
    kind: 'contained',
    why: "the repository's cached prepared sequence write, run on the store's own database inside the span; rollback undoes it",
  },
  'apps/server/src/store/issues.ts#IssuesRepository.repoIdAndSeq': {
    kind: 'contained',
    why: "the repository's cached prepared repo-id and sequence backfill, run on the store's own database inside the span; rollback undoes it",
  },
  'apps/server/src/store/issues.ts#IssuesRepository.legacyMachine': {
    kind: 'contained',
    why: "the repository's cached prepared legacy-machine backfill, run on the store's own database inside the span; rollback undoes it",
  },
  'apps/server/src/store/issues.ts#IssuesRepository.worktreeEnd': {
    kind: 'contained',
    why: "the repository's cached prepared worktree-end write, run on the store's own database inside the span; rollback undoes it",
  },
  'apps/server/src/store/messages.ts#MoveSpec.set': {
    kind: 'contained',
    why: 'builds the SET clause of a prepared message move; pure statement construction, no I/O',
  },
  'apps/server/src/store/messages.ts#MoveSpec.where': {
    kind: 'contained',
    why: 'builds the WHERE guard of a prepared message move; pure statement construction, no I/O',
  },
  'apps/server/src/store/messages.ts#MoveWrite.all': {
    kind: 'contained',
    why: "runs a prepared message move against the store's own database inside the span; rollback undoes it",
  },
  'apps/server/src/store/messages.ts#MessagesRepository.<anonymous>': {
    kind: 'contained',
    why: 'the per-(variant, target) builder of a prepared message move statement; it prepares a drizzle statement and performs no I/O itself',
  },

  /* --- pure resolvers and predicates a method hands back ------------------ */
  'apps/server/src/modules/live-readings/saved-readings.ts#MachineLinks.linkedHere': {
    kind: 'contained',
    why: 'Tests membership in the local daemon map, or returns false in a process without links.',
  },
  'apps/server/src/modules/live-readings/saved-readings.ts#SavedTable.resting': {
    kind: 'contained',
    why: 'Projects the saved value of a stopped session without writing or publishing it.',
  },
  'apps/server/src/modules/live-readings/saved-readings.ts#SavedTable.moved': {
    kind: 'contained',
    why: 'Returns an unknown state for a reading from the previous machine using only the supplied value.',
  },
  'apps/server/src/store/issues.ts#IssuesRepository.resolveRepoIdForPath': {
    kind: 'contained',
    why: 'a pure repo-id resolver injected at construction',
  },
  'apps/server/src/store/issues.ts#IssuesRepository.sessionRefWrite': {
    kind: 'opaque',
    why: 'The composition hook compares dependent session records around an issue source write; its callback body is supplied and analysed at the call site.',
  },
  'apps/server/src/store/events.ts#EventsRepository.sessionPruneWrite': {
    kind: 'opaque',
    why: 'The injected retention wrapper compares dependent session records around the source delete; its body is supplied and analysed at the call site.',
  },
  'apps/server/src/store/events.ts#EventsRepository.write': {
    kind: 'opaque',
    why: 'The retention source write handed to its comparison wrapper; its body is supplied and analysed at the call site.',
  },
  'apps/server/src/store/repos.ts#ReposRepository.sessionRecordWrite': {
    kind: 'opaque',
    why: 'The injected repository-root wrapper compares dependent session records around the source write; its body is supplied and analysed at the call site.',
  },
  'apps/server/src/store/repos.ts#ReposRepository.write': {
    kind: 'opaque',
    why: 'The repository-root source write handed to its comparison wrapper; its body is supplied and analysed at the call site.',
  },
  'apps/server/src/modules/checkouts/service.ts#CheckoutsDeps.commitRepoWrite': {
    kind: 'contained',
    why: 'The checkout origin write joins the reconciliation transaction through IssueService.commitRepoWrite and its Ledger writer; the supplied write is analysed at its call site and subscriber delivery waits for the outermost commit.',
  },
  'apps/server/src/store/repos.ts#RepoWrite.RepoWrite': {
    kind: 'opaque',
    why: 'The repository supplies its own prepared SQL write factories in this file; their bodies are analysed where declared and their statements use the enclosing workspace transaction.',
  },
  'apps/server/src/store/repos.ts#RepoReturningWrite.RepoReturningWrite': {
    kind: 'opaque',
    why: 'The repository supplies its own prepared SQL write factories with returning rows in this file; their bodies are analysed where declared and their statements use the enclosing workspace transaction.',
  },
  'apps/server/src/store/repos.ts#ReposRepository.registered': {
    kind: 'contained',
    why: 'The store injects wakeJobKind, which updates saved diagnostic jobs in the registration transaction and publishes the worker wake only after commit, so rollback exposes neither a newly runnable job nor a wake.',
  },
  'apps/server/src/store/repos.ts#ReposRepository.assignRepoIdToIssuesUnder': {
    kind: 'contained',
    why: 'The store injects IssuesRepository.assignRepoIdToIssuesUnder, which reads and updates issue identity through the same workspace handle and write funnel; it contacts no machine, provider or file store.',
  },
  'apps/server/src/store/conversations/registry.ts#ConversationRegistryRepository.sessionRecordWrite':
    {
      kind: 'opaque',
      why: 'The injected native-conversation mapping wrapper compares dependent session records around the source write; its body is supplied and analysed at the call site.',
    },
  'apps/server/src/store/conversations/registry.ts#ConversationRegistryRepository.write': {
    kind: 'opaque',
    why: 'The native-conversation mapping source write handed to its comparison wrapper; its body is supplied and analysed at the call site.',
  },
  'apps/server/src/store/issues.ts#IssuesRepository.write': {
    kind: 'opaque',
    why: 'The issue source write handed to its dependent-session comparison wrapper; its body is supplied and analysed at the call site.',
  },
  'apps/server/src/modules/sessions/session-start.ts#SessionStart.withStart': {
    kind: 'opaque',
    why: "The caller's additional write inside the session start's commit; its callback body is supplied and analysed at the call site.",
  },
  'apps/server/src/modules/sessions/session-start.ts#SessionSpawn.withStart': {
    kind: 'opaque',
    why: "The rows-only spawn's (POD-8117) additional write of the caller inside the start's commit; its callback body is supplied and analysed at the call site.",
  },
  'apps/server/src/modules/sessions/session-start.ts#SessionStartPorts.now': {
    kind: 'contained',
    why: "The start's injected clock (Date.now or a test clock) for the row's and the run's timestamps; it writes nothing and publishes nothing.",
  },
  'apps/server/src/modules/sessions/session-start.ts#SessionStartPorts.durableLabelFor': {
    kind: 'contained',
    why: "The session's durable process label, computed from its id and the instance id (durableSessionLabel); pure, it writes nothing and publishes nothing.",
  },
  'apps/server/src/modules/sessions/session-start.ts#SessionStartPorts.defaultMachine': {
    kind: 'contained',
    why: 'The machine a start without one runs on: the rows-only shell spawn answers the machine it was given, the session module reads the machine records and the connected-daemon map and refuses when none fits. A read; it contacts no machine.',
  },
  'apps/server/src/modules/sessions/session-start.ts#SessionStartPorts.machineName': {
    kind: 'contained',
    why: "The machine's label for the spawn result, read from its machine row; it writes nothing and publishes nothing.",
  },
  'apps/server/src/modules/sessions/session-start.ts#SessionStartPorts.ownerMayUseMachine': {
    kind: 'contained',
    why: "Whether the owner may use the machine (POD-7758), the machine-command hand-over's own decision over the machine access rows; a read, it sends nothing to the machine.",
  },
  'apps/server/src/modules/sessions/session-start.ts#SessionStartPorts.recordIssueParticipation': {
    kind: 'contained',
    why: "The issue attention module records the member's participation (POD-6290) through the start's own writer, so the row joins the start's transaction and a rollback discards it; the Ledger publishes after the outermost commit.",
  },
  'apps/server/src/modules/credentials/attach-access.ts#AttachAccessDeps.daemonSupports': {
    kind: 'contained',
    why: "Whether the machine's connected daemon negotiated a capability: a lookup in the machines service's in-memory capability map (the rows-only shell spawn binds a refusal that throws). It sends nothing over the link.",
  },
  'apps/server/src/modules/credentials/attach-access.ts#AttachAccessDeps.daemonLinkKind': {
    kind: 'contained',
    why: "The server's judgement of the machine's daemon connection, from the held link and the workspace's trusted networks read now (the rows-only shell spawn binds a refusal that throws). It writes nothing and sends nothing over the link.",
  },
  'apps/server/src/modules/sessions/session-rows.ts#SessionRows.plan': {
    kind: 'opaque',
    why: "A login switch's move decision (POD-8118), handed to SessionRows.switchCredential with the row's stored move; its callback body is supplied and analysed at the call site.",
  },
  'packages/harness/src/adapters/codex/plan-provider.ts#<module>.readTypes': {
    kind: 'opaque',
    why: "The credential-type reader codexModelProviderChange calls for a Codex move: planConversationMove supplies two credential reads on the caller's store; its body is supplied and analysed at the call site.",
  },
  'packages/sync/src/adapters/sqlite/sync-repository.ts#SyncRepository.sessionRecordWrite': {
    kind: 'opaque',
    why: 'The injected queue-write wrapper compares its dependent session records in the source commit; its callback body is supplied and analysed at the call site.',
  },
  'packages/sync/src/adapters/sqlite/sync-repository.ts#SyncRepository.onAppended': {
    kind: 'contained',
    why: "The change-log append's wake-up hook (POD-7292): the server's only installation registers a post-commit effect (`StoreDatabase.effect`) that publishes the workspace wake-up, so nothing leaves the process until the outermost commit, and a rolled-back append publishes nothing.",
  },
  'packages/sync/src/adapters/sqlite/sync-repository.ts#SyncRepository.write': {
    kind: 'opaque',
    why: 'The source queue write passed through writeQueue and sessionRecordWrite; its body is supplied and analysed at the call site.',
  },
  'apps/server/src/store/repos.ts#ReposRepository.repoIdResolver()': {
    kind: 'contained',
    why: 'the resolver closure repoIdResolver() returns: pure over a snapshot',
  },
  'apps/server/src/store/repos.ts#ReposRepository.issueRepoIdResolver()': {
    kind: 'contained',
    why: 'the resolver closure issueRepoIdResolver() returns: pure over a snapshot',
  },
  'apps/server/src/modules/issues/service/core.ts#IssueStore.repoScopeFilter()': {
    kind: 'contained',
    why: 'the predicate repoScopeFilter() returns: pure',
  },

  /* --- lazy module accessors: `() => Module`, so the call is the getter ---- */
  'apps/server/src/modules/issues/service/workflow.ts#IssueGitWorkflowModule.commentsMail': {
    kind: 'contained',
    why: "POD-7674's worktree-free comment uses this lazy module accessor; the returned comment module is followed structurally, and the getter itself does no I/O.",
  },
  'apps/server/src/modules/issues/service/mail.ts#IssueCommentsMailModule.reports': {
    kind: 'contained',
    why: "POD-7674's worktree-free comment reaches this lazy reports accessor; the returned read module is followed structurally, and the getter itself publishes nothing.",
  },
  'apps/server/src/modules/issues/service/attention.ts#IssueAttentionModule.crud': {
    kind: 'contained',
    why: 'a lazy module accessor; the module it returns is followed structurally',
  },
  'apps/server/src/modules/issues/service/attention.ts#IssueAttentionModule.hierarchy': {
    kind: 'contained',
    why: 'a lazy module accessor; the module it returns is followed structurally',
  },
  'apps/server/src/modules/issues/service/attention.ts#IssueAttentionModule.reports': {
    kind: 'contained',
    why: 'a lazy module accessor; the module it returns is followed structurally',
  },
  'apps/server/src/modules/issues/service/crud.ts#IssueCrudModule.hierarchy': {
    kind: 'contained',
    why: 'a lazy module accessor; the module it returns is followed structurally',
  },
  'apps/server/src/modules/issues/service/crud.ts#IssueCrudModule.attention': {
    kind: 'contained',
    why: 'a lazy module accessor; the module it returns is followed structurally',
  },
  'apps/server/src/modules/issues/service/crud.ts#IssueCrudModule.gitWorkflow': {
    kind: 'contained',
    why: 'a lazy module accessor; the module it returns is followed structurally',
  },

  /* --- reads, clocks and same-unit writes --------------------------------- */
  'apps/server/src/modules/settings/service.ts#SettingsService.now': {
    kind: 'contained',
    why: 'a clock read for the preference timestamp; a rollback publishes no observation outside this process',
  },
  'apps/server/src/modules/lock/service.ts#LockServiceDeps.now': {
    kind: 'contained',
    why: 'a clock read',
  },
  'apps/server/src/modules/lock/service.ts#LockServiceDeps.sessionAlive': {
    kind: 'contained',
    why: "a liveness read: the resident session's status, else its row through the operation's session loader (POD-6160). It writes nothing.",
  },
  'apps/server/src/modules/lock/service.ts#LockServiceDeps.sessionWorkspace': {
    kind: 'contained',
    why: "a session's cwd for co-location: the resident session's, else its row through the operation's session loader (POD-6160, async since then, which is when the lint began to see it). It writes nothing.",
  },
  'apps/server/src/modules/sessions/repository.ts#SessionRepositoryPorts.onRoutingChanged': {
    kind: 'contained',
    why: "publishes `session.routingChanged` on the event bus (POD-6160), which runs its listeners OUTSIDE the emitter's span, after the outermost commit (bus.ts emit, POD-3806); inside the span it only hands the payload over.",
  },
  'apps/server/src/modules/sessions/repository.ts#SessionRepositoryPorts.savedActivity': {
    kind: 'contained',
    why: "The stop rule's input (POD-8055): one read of the session's saved `session.activity` row, in the stopping write's own transaction, through the saved readings module; it writes nothing and publishes nothing.",
  },
  'apps/server/src/modules/sessions/repository.ts#SessionRepositoryPorts.onStatusChanged': {
    kind: 'contained',
    why: "publishes `session.statusChanged` on the event bus (POD-7681), which runs its listeners OUTSIDE the emitter's span, after the outermost commit (bus.ts emit, POD-3806); its one listener refreshes the parking facts with afterCommit.",
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.onIssueClosedChanged': {
    kind: 'contained',
    why: "publishes `issue.closed` or `issue.reopened` on the event bus (POD-7681), which runs its listeners OUTSIDE the emitter's span, after the outermost commit (bus.ts emit, POD-3806); its one listener refreshes the parking facts with afterCommit.",
  },
  'apps/server/src/modules/lock/service.ts#LockServiceDeps.sessionRunning': {
    kind: 'contained',
    why: 'the second in-process liveness read, added by POD-3807 so a WAITER is judged by whether it can take a grant rather than merely by existing. Same shape and same answer as `sessionAlive` above: it asks the live session registry a question and returns a boolean. It writes nothing and nothing outside the process can tell it was called.',
  },
  'apps/server/src/modules/assistant-connections/service.ts#AssistantConnectionDeps.now': {
    kind: 'contained',
    why: 'a clock read',
  },
  'apps/server/src/modules/issues/service/creation.ts#IssueCreationDeps.now': {
    kind: 'contained',
    why: "The shared issue creator's injected clock (POD-8006): IssueStore.now or the wall clock returns an ISO timestamp and has no outside effect.",
  },
  'apps/server/src/modules/issues/service/text-revisions.ts#<module>.now': {
    kind: 'contained',
    why: "The text revision writer's injected clock, moved from IssueCrudModule (POD-8006): it returns the creation/edit timestamp and changes nothing outside the process.",
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.now': {
    kind: 'contained',
    why: 'a clock read',
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.getSettings': {
    kind: 'contained',
    why: 'a settings read',
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.listSessions': {
    kind: 'contained',
    why: 'a session read',
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.readSessionFactsByIssue': {
    kind: 'contained',
    why: "POD-6158: one issue's member sessions' facts, read from the session records (POD-6160); a read, it publishes nothing",
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.listSessionsForIssue': {
    kind: 'contained',
    why: 'a session read',
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.readSessionIssueId': {
    kind: 'contained',
    why: "POD-6158: a session's explicit issue attachment, read from its record (POD-6160); a read, it publishes nothing",
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.resolveMachine': {
    kind: 'contained',
    why: 'a machine-identity read',
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.machineName': {
    kind: 'contained',
    why: 'reads the machine label through MachinesService; it writes nothing and publishes nothing',
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.findRepoOnMachine': {
    kind: 'contained',
    why: 'looks up an existing checkout by repository identity in the workspace store; it clones nothing and contacts no machine',
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.spawnSession': {
    kind: 'contained',
    why: "POD-8068 creates the session row, its ref, first prompt and session.run command in the caller's transaction; the machine process hands the run to the daemon after commit, so rollback leaves no external start",
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.requireIssueHomeMachine': {
    kind: 'contained',
    why: 'an authorization check: it refuses, it does not publish',
  },
  'packages/sync/src/change-log.ts#ChangeLogStore.appendChanges': {
    kind: 'contained',
    why: 'the durable change append: mechanism 1, atomic with the entity write',
  },
  'packages/sync/src/replica/overlay.ts#OptimisticOverlayPort.retire': {
    kind: 'contained',
    why: "the replica's own overlay bookkeeping, retired inside its own span",
  },
  'packages/sync/src/authority/ports.ts#AccessMoveLogPort.movesAccess': {
    kind: 'contained',
    why: "a predicate over a change's entity kind (POD-7552): whether a visibility edge on it moves anyone's access. The server's implementation is a pure comparison (`edgeMovesAccess`); it reads nothing, writes nothing, and nothing outside the process can tell it was called.",
  },
  'packages/sync/src/authority/ports.ts#AccessMoveLogPort.onMoved': {
    kind: 'observable',
    why: "POD-7766's access-move signal can revalidate another process's sockets. It belongs to the Authority's delivery pass, deferred by the server's postCommit binding; the optional immediate-delivery branch is adjudicated at its exact Authority span root in check-span-effects.ts.",
  },
  'packages/sync/src/authority/ports.ts#ReactionsPort.detailKinds': {
    kind: 'contained',
    why: 'POD-7842 reads the registered record kinds needing capture detail from the in-process reaction registry. It runs no statement and publishes nothing.',
  },
  'packages/sync/src/authority/ports.ts#ReactionsPort.schedule': {
    kind: 'contained',
    why: "POD-7842 saves reaction job rows through jobs.scheduleMany inside the change's transaction, so rollback removes the jobs. The scheduler registers the job wake-up with afterCommit and runs no handler or external effect here.",
  },
  'packages/sync/src/authority/authority.ts#Authority.wake': {
    kind: 'contained',
    why: "a waiter on the recorded-through mark (POD-7585): it clears the waiter's timer and resolves an in-process promise a refusal awaits. It reads nothing, writes nothing, and nothing outside the process can tell it was called.",
  },
  'packages/sync/src/authority/ports.ts#AuthorityClock.AuthorityClock': {
    kind: 'contained',
    why: 'a clock read',
  },
  'packages/sync/src/authority/arbitration.ts#CommandArbitrationRule.CommandArbitrationRule': {
    kind: 'contained',
    why: 'an arbitration decision: pure, and it publishes nothing',
  },
  'apps/server/src/modules/sessions/view.ts#SessionViewPorts.sessionOccupancyCount': {
    kind: 'contained',
    why: "a presence read (POD-1081): how many clients are in the session's room, asked while wiring a `SessionMeta` so `clientCount` reports occupancy rather than the PTY attach set. It reads an in-memory room registry and returns a number; it joins nobody, notifies nobody, and a rollback leaves nothing outside the process wrong for it having been asked.",
  },
  'apps/server/src/modules/machines/service.ts#MachinesDeps.targetVersion': {
    kind: 'contained',
    why: "an update-target read: the version this deployment's selected authority would serve one machine. The composition root fills it from the updates service's already-resolved target descriptor (relay.ts), so it answers from state this process holds; it publishes no grant and starts no update — `MachinesService` only stamps the answer onto the machine row it is projecting.",
  },
  'apps/server/src/modules/machines/service.ts#MachinesDeps.targetUnavailableReason': {
    kind: 'contained',
    why: 'the twin of `targetVersion` above and the negative half of the same read: the actionable sentence for why the selected authority has no trusted target for this machine. It reads the resolved channel and the retraction reasons this process already holds and returns a string; nothing is issued and nothing is announced.',
  },
  'apps/server/src/modules/machines/service.ts#MachinesDeps.onMachineRevoked': {
    kind: 'contained',
    why: "the machine-command half of a revocation (POD-7688), called inside the revoking transaction. The composition root binds it to `MachineCommandService.onMachineDeleted` (relay.ts): two UPDATEs that end the machine's commands, on the store connection and in the same unit of work, then the kind's ended handlers, which run in that transaction by contract and are classified as `CommandEndedHandler` below. The service forgets its in-memory link to the machine through `afterCommit`, so a revocation that rolls back still hands commands over; nothing is sent to the daemon from here.",
  },
  'apps/server/src/modules/machines/revoke.ts#<module>.onRevoked': {
    kind: 'contained',
    why: "The shared machine revocation's hook (POD-8116) ends machine-command rows in the revoking transaction: the serving process calls MachinesDeps.onMachineRevoked, classified above, and the uninstall job calls endCommandsOfDeletedMachine on the same store. Ended handlers run in that unit of work; transport cleanup waits for commit, so rollback leaves no outside effect.",
  },
  'apps/server/src/modules/machines/revoke.ts#<module>.now': {
    kind: 'contained',
    why: 'Reads the injected clock for the machine revocation audit timestamp; it writes nothing and publishes nothing.',
  },
  'apps/server/src/hub/pairing.ts#PairingManager.now': {
    kind: 'contained',
    why: "the pairing manager's clock (`Date.now` unless a test injects one), read by `mint` for the code's creation and expiry times and its rate-limit window. It returns a number and touches nothing.",
  },
  'apps/server/src/hub/pairing.ts#PairingManager.randomCode': {
    kind: 'contained',
    why: "the pairing manager's code generator (`defaultCode`: eight characters from `randomBytes`, unless a test injects one), called by `mint` before the code's row is inserted in the caller's unit. It returns a string and touches nothing; a rolled-back code was never saved and is never shown.",
  },
  'apps/server/src/modules/machines/service.ts#PairingCodes.mintPrepared': {
    kind: 'contained',
    why: "The enrollment callers prepare workspace-keyed HMAC candidates before opening their transaction. PairingManager.mintPrepared only reads the clock and installation identity, counts the mint in the database, and inserts the chosen hash, grant and expiry job in the caller's unit. Vault access stays in prepareMint; the job's wake-up waits for commit, and rollback publishes no code or grant.",
  },
  'packages/protocol/src/schema-digest.ts#<module>.<anonymous>': {
    kind: 'contained',
    why: "the zod-internal thunks the digest's structural walk calls — `def.shape()` for an object's fields and `def.getter()` for a lazy schema. They are declared as anonymous function types on the casts in this module, which is why they arrive as a port member with no owner. Both return SCHEMA OBJECTS and nothing else: the digest is computed at run time from the schemas themselves and is deliberately used to tell a human that a bundle and a server were built from different protocol source, never to refuse anything. Pure computation, no observer.",
  },

  /* --- OBSERVABLE: rule 19 moves these ------------------------------------ */
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.onIssueCreated': {
    kind: 'observable',
    why: "its own doc: 'for a composition root that publishes it'",
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.onIssueClosed': {
    kind: 'contained',
    why: "The close's cleanup as rows in the issue update's own transaction (POD-8069): stopClosedIssue parks the closer's running sessions through stopIssueRows (each row and its `session.park` command) and stores the worktree's `worktree.free` command when nothing uses it. It asks no machine anything, so a rollback discards all of it. (Was observable while the close tore sessions down in this process.)",
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.onIssueReassigned': {
    kind: 'contained',
    why: 'the composition root only registers an afterCommit step; the two inbox notices are sent after the commit (POD-6287)',
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.onMailSent': {
    kind: 'observable',
    why: 'the mail delivery nudge — POD-3260 ledger A row 2',
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.onWorktreesChanged': {
    kind: 'observable',
    why: 'tells connected clients to re-fetch repos',
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.readRepo': {
    kind: 'contained',
    why: "a read-only git probe (rev-parse --verify, status --no-optional-locks) that picks a new issue's parent branch [POD-2065]; it changes nothing in the repo, so a rollback leaves nothing outside this process wrong",
  },
  'apps/server/src/modules/issues/service/parent-branch.ts#RepoOpPort.RepoOpPort': {
    kind: 'contained',
    why: 'the read-only probe callback defaultParentBranchFor is handed: IssueDeps.readRepo from create, or a revParseVerify/statusProbe-only call from start; both only read the repo',
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.repoOp': {
    kind: 'observable',
    why: "a git round trip to a machine; a rollback cannot take the repo's state back",
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.snapshot': {
    kind: 'observable',
    why: 'writes bytes into the permanent artifact store',
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.remove': {
    kind: 'observable',
    why: "deletes an artifact's stored bytes; nothing rolls that back",
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.removeIssue': {
    kind: 'observable',
    why: "deletes an issue's artifact directory; nothing rolls that back",
  },
  'apps/server/src/modules/sessions/session.ts#Send.Send': {
    kind: 'observable',
    why: 'writes to a live agent process',
  },
  'apps/server/src/gateway/daemon-ports.ts#ControlSend.ControlSend': {
    kind: 'observable',
    why: 'sends a control frame to a daemon',
  },
  'packages/sync/src/authority/ports.ts#ChangeSubscriber.ChangeSubscriber': {
    kind: 'observable',
    why: 'subscriber delivery — POD-3260 ledger A row 3',
  },

  /* --- the two choke points POD-3260 already fixed ------------------------ */
  /*
   * BOTH OF THESE READ AS OBSERVABLE AND ARE NOT, and the reason is the whole
   * value of POD-3260's ledger: the effect they used to carry has already been
   * moved, INSIDE the implementation, at a choke point. What is left at the port
   * is a durable write that belongs to the unit of work.
   *
   * The rule does not have to take that on trust everywhere. Both
   * implementations are reached directly, body and all, from the repository
   * spans that call them without going through a deps port — so deleting either
   * `afterCommit` turns the deferred call back into a direct hit and the lint
   * fires. It is only THROUGH these two wide deps interfaces that the mechanism
   * is asserted rather than seen.
   */
  'apps/server/src/modules/lock/service.ts#LockServiceDeps.sendMail': {
    kind: 'contained',
    why: 'the durable mail row is mechanism 1; its nudge moved to afterCommit (ledger A row 2)',
  },
  'apps/server/src/modules/lock/service.ts#LockServiceDeps.appendEvent': {
    kind: 'contained',
    why: 'the event row is a database write; its announcement moved to afterCommit (ledger A row 1)',
  },

  /* --- POD-3261's feed visibility: reads and decisions, never publication -- */
  /*
   * The four members `prepareBatch` asks on the way to a delivery. Each one
   * READS — a declared class, a grant edge, a row's keyed user — or PREPARES a
   * request-scoped copy of those reads. None writes, and none tells anything
   * outside the process anything: rule 19's question is answered by the
   * DELIVERY, which is `ChangeSubscriber` and is classified observable below.
   * Deciding who may see a row is not the same act as showing it to them, and a
   * rolled-back transaction leaves no trace of a decision nobody was told.
   */
  'packages/sync/src/feed/visibility.ts#VisibilityStatePort.classOf': {
    kind: 'contained',
    why: "a read of an entity kind's DECLARED visibility class, or null when nothing declared one. It decides; it publishes nothing.",
  },
  'packages/sync/src/feed/visibility.ts#VisibilityStatePort.mayRead': {
    kind: 'contained',
    why: 'an authorization read: does this human hold read on this entity, as owner or through a grant edge. It refuses or permits, it does not publish.',
  },
  'packages/sync/src/feed/visibility.ts#VisibilityStatePort.keyedUserOf': {
    kind: 'contained',
    why: "a read of the user in a per-user-state row's own key. Pure over the row.",
  },
  'packages/sync/src/feed/visibility.ts#VisibilityStatePort.forBatch': {
    kind: 'contained',
    why: 'the batching seam: it returns a request-scoped port that memoises the named refs and stays live outside them. It performs the same reads as the members above, once per batch instead of once per row; nothing outside the process can tell it ran.',
  },

  /* --- the executor's post-commit machinery, seen from inside a span ------- */
  'apps/server/src/store/executor/post-commit.ts#PostCommitStep.PostCommitStep': {
    kind: 'exempt',
    why: 'a registered post-commit step being RUN — the drain, not the span. Its body is code already moved out of the transaction by `effect`/`followUp`/`commitApplication`, all three of which are post-commit registrars whose argument subtree is deliberately not walked. Calling it is the mechanism working, which is the fix and not the defect (compare `PostCommitEffectPort` below).',
  },
  'apps/server/src/store/executor/context.ts#TransactionFrame.alive': {
    kind: 'contained',
    why: "a liveness predicate on the frame's external lifetime — the same family as `BaselineFoldPort.spanOpen` and `CommitRegistration.live`. It reads whether the scope that owns this frame is still going and returns a boolean; it writes nothing and registers nothing.",
  },

  /* --- EXEMPT: another issue owns the model, or it IS the mechanism -------- */
  'packages/sync/src/authority/ports.ts#PostCommitEffectPort.PostCommitEffectPort': {
    kind: 'exempt',
    why: 'the post-commit port itself: registering here is the fix, not the defect',
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.setSessionIssueId': {
    kind: 'exempt',
    why: 'in-process live-session state, which POD-3259 owns (POD-3260 ledger §D)',
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.setSessionArchived': {
    kind: 'exempt',
    why: 'in-process live-session state, which POD-3259 owns (POD-3260 ledger §D)',
  },
  'apps/server/src/modules/issues/service/types.ts#IssueDeps.clearSessionOffer': {
    kind: 'exempt',
    why: 'in-process live-session state, which POD-3259 owns (POD-3260 ledger §D)',
  },

  /* --- OPAQUE: a callback the analysis cannot follow ----------------------- */
  'apps/server/src/modules/issues/service/crud.ts#IssueLifecyclePlan.write': {
    kind: 'opaque',
    why: 'the plan callback; its body is supplied by whoever built the plan',
  },
  'apps/server/src/modules/issues/service/crud.ts#IssueLifecyclePlan.changes': {
    kind: 'opaque',
    why: 'the plan callback; its body is supplied by whoever built the plan',
  },
  'apps/server/src/modules/issues/service/core.ts#IssueStore.write': {
    kind: 'opaque',
    why: 'a persist-options callback, supplied at the call site inside the span',
  },
  'apps/server/src/modules/issues/service/core.ts#IssueStore.events': {
    kind: 'opaque',
    why: 'a persist-options callback, supplied at the call site inside the span',
  },
  'apps/server/src/modules/issues/service/core.ts#IssueStore.extraWrite': {
    kind: 'opaque',
    why: 'a persist-options callback, supplied at the call site inside the span',
  },
  'apps/server/src/modules/issues/service/core.ts#IssueStore.decide': {
    kind: 'contained',
    why: 'a personal-record decision (POD-6290): maps the stored user-state row to a patch, computation only',
  },
  'apps/server/src/modules/issues/service/core.ts#IssueStore.afterWrite': {
    kind: 'opaque',
    why: 'a persist-options callback, supplied at the call site inside the span (POD-6289: the description and brief history rows)',
  },
  'packages/sync/src/authority/ports.ts#AuthorityCommit.write': {
    kind: 'opaque',
    why: "the commit's own write body; it is a SPAN ROOT in its own right",
  },
  'packages/sync/src/authority/ports.ts#RecordSourcePort.drainCapture': {
    kind: 'contained',
    why: "derived change capture (POD-6920): deletes and returns the capture rows this transaction's triggers wrote, through the commit's own connection, and maps them to record ids with batched reads of the model tables; it runs inside the span and rolls back with it",
  },
  'packages/sync/src/authority/ports.ts#RecordSourcePort.inCommit': {
    kind: 'contained',
    why: 'runs the commit body inside an AsyncLocalStorage marker so a repository change-log hook joins the open commit instead of opening its own (POD-6920); it calls the body and does no I/O of its own',
  },
  'packages/sync/src/authority/ports.ts#RecordSourcePort.build': {
    kind: 'contained',
    why: "the record builders' reads of the model tables (POD-6769): composition binds it to the server's builder registry over the same store, so the reads join the commit's transaction and see its writes; it writes nothing",
  },
  'packages/sync/src/authority/ports.ts#RecordSourcePort.buildMany': {
    kind: 'contained',
    why: "The grouped builders read the model tables through the commit's store connection and map those rows within the same transaction (POD-6791).",
  },
  'apps/server/src/store/settings.ts#InstancePreferencesFeedCapture.write': {
    kind: 'opaque',
    why: "the settings repository's own blob write, handed to the feed capture so it runs inside the capture's commit between the two builds of the instance preferences record (POD-6769); it is declared in the same file and is checked there",
  },
  'packages/sync/src/authority/ports.ts#AuthorityCommit.current': {
    kind: 'opaque',
    why: 'an arbitration read supplied by the caller',
  },
  'packages/sync/src/ledger.ts#LedgerCommitOp.write': {
    kind: 'opaque',
    why: "the commit's own write body, now called by `Ledger.commit` with its write scope (`write: () => op.write(scope)`, POD-6594) rather than handed on as is. It is a SPAN ROOT in its own right: `Ledger.commit` is declared with `{ props: ['write'] }`, so wherever the object literal is written down its body is analysed there, the twin of `AuthorityCommit.write`.",
  },
  'packages/sync/src/replica/replica.ts#Replica.write': {
    kind: 'opaque',
    why: "the replica's own write body, passed to commitRegions",
  },
  'apps/server/src/modules/server-transfer/portable-fence.ts#PortableStateFence.writer': {
    kind: 'opaque',
    why: 'the fenced writer callback, supplied by the caller',
  },
  'apps/server/src/modules/server-transfer/portable-fence.ts#PortableStateFence.<anonymous>': {
    kind: 'contained',
    why: 'a waiter continuation held in a Set',
  },

  /* --- the session repository's write seam, and the plans built on it ------
   *
   * Every row below is a CALLBACK the caller writes down, so the body that
   * actually runs is analysed at the site that writes it — inside whichever
   * span opened there — and never here. `opaque` is the honest answer for the
   * same reason it is for `IssueStore.write` and `IssueLifecyclePlan.write`
   * above: the port's declaration names a signature, not a body, and claiming
   * `contained` for it would be asserting something about code this table
   * cannot see. It is not an exemption — an observable effect written into one
   * of these lambdas is reported against the span it is written inside.
   */
  'apps/server/src/modules/sessions/repository.ts#SessionRepository.mutate': {
    kind: 'opaque',
    why: 'THE session mutation seam [POD-3330]: the callback `SessionRepository.write` runs against a DRAFT of the durable half. Supplied at the call site, analysed there.',
  },
  'apps/server/src/modules/sessions/repository.ts#SessionRepository.additionalWrite': {
    kind: 'opaque',
    why: 'the extra write a persist lands inside the same transaction — the shape `persist` already had. Supplied at the call site, analysed there.',
  },
  'apps/server/src/modules/sessions/repository.ts#SessionAdditionalWrite.SessionAdditionalWrite': {
    kind: 'opaque',
    why: "the named type of `additionalWrite` above (POD-6601: it takes the commit's write scope). The same callback, supplied at the call site and analysed there.",
  },
  'apps/server/src/modules/sessions/repository.ts#SessionRepository.write': {
    kind: 'opaque',
    why: "a prepared stored-session install's write (`prepareStoredSessionInstall`): the one stale-offer clear it holds, which the boot runs inside its own commit (POD-6601). Its body is written down in that method and analysed there.",
  },
  'apps/server/src/modules/sessions/session-teardown.ts#SessionTeardownPorts.failMessagesToRemovedSessions':
    {
      kind: 'contained',
      why: "fails every message still waiting for an unresumable parked session, with each sender's notice, inside the park's own commit (POD-5284, POD-6602): database rows only; the notices' delivery waits for that commit.",
    },
  'apps/server/src/modules/sessions/stop-rows.ts#StopRowsPorts.failMessagesToRemovedSessions': {
    kind: 'contained',
    why: "fails every message still waiting for a stopped session that cannot resume, with each sender's notice, inside the stop's own commit (POD-8069): database rows only; the notices' delivery waits for that commit.",
  },
  'apps/server/src/modules/sessions/stop-rows.ts#StopRowsPorts.savedActivity': {
    kind: 'contained',
    why: "The stop rule's input (POD-8055): one read of the session's saved `session.activity` row, in the stop's own transaction, through the saved readings module; it writes nothing and publishes nothing.",
  },
  'apps/server/src/modules/sessions/stop-rows.ts#StopRowsPorts.now': {
    kind: 'contained',
    why: "The rows-only stop's injected clock for the row's `stoppedAt`; it writes nothing and publishes nothing.",
  },
  'apps/server/src/modules/issues/service/worktree-gc.ts#FreeWorktree.FreeWorktree': {
    kind: 'contained',
    why: "The worktree reclaim's injected free (IssueGitWorkflowModule.freeWorktreeKeepBranch): freeWorktreeIfUnused stores the `worktree.free` machine command in the caller's transaction and the issue is read again; it contacts no machine, and a rollback discards the command.",
  },
  'apps/server/src/modules/issues/service/attention.ts#IssueAttentionModule.gitWorkflow': {
    kind: 'contained',
    why: "The archive's lazy accessor of the git workflow module; the returned module's releaseWorktreeIfIdle is followed structurally, and the getter itself does no I/O.",
  },
  'apps/server/src/modules/sessions/session-kill.ts#SessionKillPorts.failMessagesToRemovedSessions':
    {
      kind: 'contained',
      why: "fails every message still waiting for the removed session, and writes each sender's notice, inside the removal's own transaction (POD-4816): database rows only, and a removal that cannot end its messages does not commit.",
    },
  'apps/server/src/modules/sessions/repository.ts#SessionRepository.additionalAffects': {
    kind: 'opaque',
    why: 'The satellite callback names affected records before the session write; its body is supplied and analysed at the call site, and this port publishes nothing itself.',
  },
  'apps/server/src/modules/sessions/repository.ts#SessionRepository.<anonymous>': {
    kind: 'opaque',
    why: "the follow-up write `mutate` may RETURN in place of assigning (`void | (() => void | Promise<void>)`), which `persistDraftUnlocked` then runs as the additional write. An anonymous function type declared inline on `write`'s signature, so it has no member name of its own; it is the same callback as `additionalWrite` above, reached by the other of the two routes.",
  },
  'apps/server/src/modules/sessions/repository.ts#SessionRepository.fn': {
    kind: 'opaque',
    why: "the body `enqueueSessionWrite` runs on this session's write turn [POD-3720]. It queues and serialises; it does not decide what the body does, and every one of them is written down at a call site in this file and analysed there.",
  },
  'apps/server/src/modules/sessions/session-lifecycle-types.ts#SessionDeletePlan.write': {
    kind: 'opaque',
    why: "the plan callback; its body is supplied by whoever built the plan. The session twin of `IssueLifecyclePlan.write` — `prepareIssueSessionDelete` writes the object literal down, and because `Ledger.commit` is declared with `{ props: ['write'] }` that literal is a SPAN ROOT in its own right there.",
  },
  'apps/server/src/modules/sessions/session-lifecycle-types.ts#SessionDeletePlan.affects': {
    kind: 'opaque',
    why: 'the plan callback; its body is supplied by whoever built the plan. The twin of `SessionDeletePlan.write` above, and a span root at the same site.',
  },
  'apps/server/src/modules/sessions/session-lifecycle-types.ts#SessionRestorePlan.write': {
    kind: 'opaque',
    why: 'the plan callback; its body is supplied by whoever built the plan. `prepareIssueSessionRestore` writes it down, and it is a span root there.',
  },
  'apps/server/src/modules/sessions/session-lifecycle-types.ts#SessionRestorePlan.affects': {
    kind: 'opaque',
    why: 'the plan callback; its body is supplied by whoever built the plan. The twin of `SessionRestorePlan.write` above, and a span root at the same site.',
  },
  'packages/sync/src/ledger.ts#LedgerCommitOp.apply': {
    kind: 'opaque',
    why: "the commit's POST-COMMIT half: the Ledger runs it on the OUTERMOST commit, which is one of spec §3.3's mechanisms and therefore outside the transaction by construction. Its body is written down beside the `write` and `changes` it belongs to, and analysed there.",
  },
  'apps/server/src/modules/lock/service.ts#LockService.probe': {
    kind: 'opaque',
    why: 'the liveness question `principalLiveness` asks once the sentinel principals (operator, in-process system job, unknown-relay) have been answered without asking anything. A private parameter, not an injected port: the two callers write down `deps.sessionAlive` and `deps.sessionRunning`, and both of those are classified as reads above — but they are classified AT THOSE SITES, so a third caller passing something observable is reported rather than covered by this row.',
  },
  'apps/server/src/modules/machines/service.ts#MachineUseResolver.MachineUseResolver': {
    kind: 'opaque',
    why: "one principal's `use` decision per machine, supplied by the command layer (`apps/server/src/machine-access.ts`) because that is where the principal lives. `MachinesService` carries only the answer. A caller-supplied decision callback, analysed where it is written down.",
  },
  'apps/server/src/modules/machines/service.ts#MachineOwnedResolver.MachineOwnedResolver': {
    kind: 'opaque',
    why: "one principal's OWNERSHIP answer per machine (POD-1495), supplied from the same place and for the same reason as `MachineUseResolver` above. A caller-supplied decision callback, analysed where it is written down.",
  },
  // POD-7852: transactional notice saves expose queue callbacks and local clocks.
  'apps/server/src/modules/lock/queue.ts#<module>.running': {
    kind: 'opaque',
    why: 'Caller-supplied waiter liveness predicate. The caller bodies are checked at their queue call sites; the queue itself reads no external state.',
  },
  'apps/server/src/modules/lock/queue.ts#<module>.grant': {
    kind: 'opaque',
    why: 'Caller-supplied grant write, run while advancing the queue in its transaction. The supplied body is checked where the caller declares it.',
  },
  'apps/server/src/modules/lock/queue.ts#<module>.advance': {
    kind: 'opaque',
    why: "Caller-supplied queue advancement used when releasing a session's locks; its body is checked where the release call supplies it.",
  },
  // POD-7880: access stops are cancelled and cleared in the store transaction that owns them.
  'apps/server/src/modules/sessions/access-stop-command.ts#<module>.match': {
    kind: 'opaque',
    why: "Caller-supplied predicate that picks which of a session's open access stops to cancel. It decides over the stop already read and writes nothing; the caller bodies in durable-stops.ts are checked where they are declared.",
  },
  'apps/server/src/modules/sessions/access-stop-command.ts#<module>.ended': {
    kind: 'opaque',
    why: "Predicate over a command id that says whether the row's stopping view names a stop being cancelled or ended. It is declared beside its callers in this file, decides over values in hand and writes nothing.",
  },
  'apps/server/src/live/relay.ts#SessionRegistry.<anonymous>': {
    kind: 'opaque',
    why: 'Construction-time notice callbacks assigned in this composition root. Their real bodies and transaction calls are checked at their declarations.',
  },
  'apps/server/src/system-notices.ts#<module>.<anonymous>': {
    kind: 'opaque',
    why: 'The notice-sender closure returned by the factory; its body is checked where the factory declares it, including the explicit transactional send boundary.',
  },
  'apps/server/src/modules/messages/service.ts#MessageDeliveryService.perform': {
    kind: 'opaque',
    why: 'The send continuation supplied by each entry point to shared per-ID serialization. Both literal bodies are checked at their entry points; the transactional one only saves and defers delivery.',
  },
  'apps/server/src/modules/messages/service.ts#MessageDeliveryDeps.now': {
    kind: 'contained',
    why: 'Reads the injected clock for message and audit timestamps; it writes nothing and publishes nothing.',
  },
  'apps/server/src/modules/messages/mailbox.ts#MessageMailboxDeps.sessionById': {
    kind: 'contained',
    why: 'The API composition reads the sender session record to route a stored failure notice; this lookup neither enqueues nor delivers a turn.',
  },
  'apps/server/src/modules/issues/service/reads.ts#IssueReader.viewer': {
    kind: 'contained',
    why: 'Returns the report reader user id, or null for a server read; it selects per-user markers and publishes nothing.',
  },
  'apps/server/src/modules/issues/service/reads.ts#IssueReportBatch.prefixOf': {
    kind: 'contained',
    why: 'Resolves an issue label from the repository prefixes read for this report batch; it only computes text.',
  },
  'apps/server/src/modules/issues/service/reads.ts#<module>.key': {
    kind: 'opaque',
    why: 'The groupBy key selector is supplied at each call site; its literal row-to-key callback body is checked where it is written.',
  },
  'apps/server/src/modules/issues/service/reads.ts#<module>.value': {
    kind: 'opaque',
    why: 'The groupBy value selector is supplied at each call site; its literal row projection callback body is checked where it is written.',
  },
  'apps/server/src/modules/credentials/sign-in.ts#<module>.now': {
    kind: 'contained',
    why: 'Reads the injected clock for the home login verification timestamp saved in its workspace transaction; it writes nothing and publishes nothing.',
  },
  'apps/server/src/modules/messages/brakes.ts#DeliveryBrakeDeps.now': {
    kind: 'contained',
    why: 'Reads the injected UTC clock to choose the day of a saved spawn-budget unit; it writes nothing and publishes nothing.',
  },
  'apps/server/src/store/notification-facts.ts#NotificationArbiter.now': {
    kind: 'contained',
    why: 'Reads the injected clock to timestamp and expire a saved claim; it writes nothing and publishes nothing.',
  },
  'apps/server/src/live/relay.ts#SessionRegistry.now': {
    kind: 'contained',
    why: 'Reads the injected registry clock to timestamp the audit row in its transaction; no value is published outside the database.',
  },
  'apps/server/src/modules/interactions/service.ts#InteractionServiceDeps.now': {
    kind: 'contained',
    why: 'Reads the injected clock when saving an interaction in its session write; it publishes nothing outside the database.',
  },
  'apps/server/src/modules/interactions/service.ts#InteractionServiceDeps.write': {
    kind: 'opaque',
    why: 'The interaction write body supplied to sessionWrite; that method is a declared span opener, so the callback is checked where it is supplied.',
  },
  'apps/server/src/modules/sessions/session-state/service.ts#SessionStatePorts.sessionOwner': {
    kind: 'contained',
    why: 'Resolves session ownership from resident facts, the current read-pass memo or a prepared row read; no write or publication leaves the database.',
  },
  'apps/server/src/modules/sessions/session-state/service.ts#SessionStatePorts.primeOwnerMemo': {
    kind: 'contained',
    why: 'Batches ownership rows into the caller-owned read-pass memo and clears stale memo entries inside a write span; it publishes nothing and persists no cache.',
  },
  'apps/server/src/modules/messages/service.ts#MessageDeliveryDeps.legacyRowOwner': {
    kind: 'contained',
    why: 'Reads the earliest admin member for legacy message attribution through the workspace store; no external effect is performed.',
  },
  'apps/server/src/modules/messages/service.ts#MessageDeliveryDeps.soleActiveMember': {
    kind: 'contained',
    why: 'Reads the sole active workspace member from UsersRepository to resolve a message principal; it neither changes membership nor publishes a decision.',
  },
  'apps/server/src/modules/messages/service.ts#MessageDeliveryDeps.authorizeAtApply': {
    kind: 'contained',
    why: 'The principal-mail ceiling adapter re-resolves the sender and reads issue visibility, returning a verdict without a hand-on, wake or external publication.',
  },
  'apps/server/src/store/server-secrets.ts#ServerSecretsRepository.decide': {
    kind: 'contained',
    why: "The last check before an assistant's alert key is saved (POD-9406): it reads the connection's row, throws a refusal, and writes the alert settings beside it in the same transaction; the key was sealed before the span opened.",
  },
  'apps/server/src/store/server-secrets.ts#ServerSecretsRepository.authorize': {
    kind: 'contained',
    why: "The saved project value's last check: it reads the caller's role and the workspace's repositories from rows and throws a refusal; the value was sealed before the span opened.",
  },
  'apps/server/src/modules/messages/service.ts#MessageDeliveryDeps.queuedMessagePosition': {
    kind: 'contained',
    why: 'Reads the current durable inbox queue and computes the source message ordinal; it never enqueues, drains or delivers input.',
  },
  'packages/model/src/state-machine.ts#StateMachine.isTerminal': {
    kind: 'contained',
    why: 'The declared machine tests membership in its immutable terminal-state Set; it is pure computation with no publication.',
  },
  'packages/model/src/state-machine.ts#StateMachine.isState': {
    kind: 'contained',
    why: 'The declared machine checks a string against its immutable state Set; it performs no I/O or publication.',
  },
  // Machine commands (POD-7688). The kind table is an object literal built by
  // `createMachineCommandKinds`, not a class, so the structural search has no
  // implementation to follow; its two lookups are answered here. A kind's own
  // callbacks are supplied by the feature that defines the kind and no
  // production kind exists yet, so they are opaque until one does.
  'apps/server/src/modules/machine-commands/kinds.ts#MachineCommandKinds.get': {
    kind: 'contained',
    why: 'a lookup in the in-memory map of kind definitions that `defineCommandKind` fills at module load. It reads code, not data, and publishes nothing.',
  },
  'apps/server/src/modules/machine-commands/kinds.ts#MachineCommandKinds.endedHandlers': {
    kind: 'contained',
    why: 'the twin of `MachineCommandKinds.get`: a lookup of the handlers registered for a kind, in the same in-memory map. Running them is `CommandEndedHandler` below.',
  },
  'apps/server/src/modules/machine-commands/kinds.ts#CommandBodySchema.safeParse': {
    kind: 'contained',
    why: "a kind's body schema (a zod schema in practice) checking a new command's body. Validation decides and returns; it writes nothing and tells no one.",
  },
  'apps/server/src/modules/jobs/kinds.ts#JobPayloadSchema.safeParse': {
    kind: 'contained',
    why: "a job kind's payload schema (a zod schema in practice) checking the payload a schedule stores (POD-7291). Validation decides and returns; it writes nothing and tells no one.",
  },
  'apps/server/src/modules/housekeeping/schedule.ts#<module>.housekeepingJob': {
    kind: 'contained',
    why: 'Selects immutable housekeeping kind metadata (name, lane and payload schema); it neither reads stored rows nor schedules or publishes work.',
  },
  'apps/server/src/store/events.ts#EventsRepository.eventAppended': {
    kind: 'contained',
    why: 'The workspace-store hook reads the steward policy and schedules its job in the event append transaction; rollback discards the job and its wake-up runs only after the outer commit.',
  },
  'apps/server/src/store/messages.ts#MessagesRepository.expiryScheduled': {
    kind: 'contained',
    why: 'The workspace-store hook upserts the earliest expiry job inside the message insert transaction; it sends no message and defers the worker wake-up until the outer commit.',
  },
  'apps/server/src/store/machines.ts#MachinesRepository.connectionScheduled': {
    kind: 'contained',
    why: 'The workspace-store hook schedules the keyed connect-scan job in the enrollment or reconnect transaction; it makes no daemon request, and the wake-up waits for the outer commit.',
  },
  'apps/server/src/store/executor/post-commit.ts#CommitRegistration.live': {
    kind: 'contained',
    why: 'Reads whether a transaction registration survived rollback, so the housekeeping producer memo can discard an aborted savepoint deadline; it returns a boolean and writes or publishes nothing.',
  },
  'apps/server/src/modules/machine-commands/kinds.ts#CommandEndedHandler.CommandEndedHandler': {
    kind: 'opaque',
    why: "a feature's reaction to the end of one of its commands, registered with `onCommandEnded` and run inside the transaction that ended the command, with that transaction's store: a throw rolls it back. That contract makes it part of the unit of work; anything it must announce belongs in that store's post-commit mechanisms. The body is the feature's, analysed where the feature writes it down.",
  },
  'apps/server/src/modules/machine-commands/kinds.ts#ServerCommandKind.writeTurns': {
    kind: 'opaque',
    why: "POD-7759's feature-supplied selector of the sessions whose write turns the hand-over takes before its lease: session.run only reads sessionId from the command body and publishes nothing; the callback's body is analysed where the feature defines it.",
  },
  'apps/server/src/modules/machine-commands/kinds.ts#ServerCommandKind.prepare': {
    kind: 'opaque',
    why: "a kind's optional hand-over step: it builds the body to send from current data, inside the hand-over transaction, with that transaction's store. The frame goes to the daemon only after that transaction commits (`MachineCommandService.handOver`). The body is the feature's, analysed where the feature writes it down.",
  },
  // Command status (POD-8015): a kind's declaration and the record writes of its commands.
  'apps/server/src/modules/machine-commands/command-status.ts#<module>.write': {
    kind: 'contained',
    why: "the record write `systemWrite` hands to the store's system writer (`effects.command-status`): it writes the effect row through the scope of that writer's commit, inside the command's own transaction, so a rollback takes it back; the feed publishes it after the outer commit.",
  },
  'apps/server/src/modules/machine-commands/command-status.ts#ServerCommandStatus.ended': {
    kind: 'opaque',
    why: "a kind's database-only completion before its record settles, called in the ending transaction with its store and ledger. It writes rows that roll back with that transaction and returns an amended record outcome; it never sends to a machine, emits on a bus or runs storage I/O. The feature's body is analysed where it is declared, as CommandEndedHandler is.",
  },
  'apps/server/src/modules/machine-commands/command-status.ts#ServerCommandStatus.about': {
    kind: 'contained',
    why: "a kind's declared mapping from a command body to its record's target (the issue of a worktree free). It computes and returns; it reads no store and publishes nothing.",
  },
  'packages/protocol/src/command-status/define.ts#CommandStatusDeclaration.shortfall': {
    kind: 'contained',
    why: "a kind's declared mapping from a succeeded command's result to the reason it fell short (a worktree kept for its changes). It computes and returns; it reads no store and publishes nothing.",
  },
  'apps/server/src/modules/machine-commands/service.ts#MachineCommandServiceDeps.mayUseMachine': {
    kind: 'contained',
    why: "the hand-over's access recheck for kinds declared with `recheck` (ADR 15). The composition root (relay.ts) reads the member's user row, then the fleet's ownership rows and machine grants, and returns `checkMachineUse`'s answer. Reads only; nothing is written or sent.",
  },
  'apps/server/src/modules/machine-commands/service.ts#MachineCommandServiceDeps.mayManageMachine':
    {
      kind: 'contained',
      why: "the hand-over's access recheck for kinds declared with `recheck: 'manage'` (POD-8074). The composition root (relay.ts) reads the member's user row, then the fleet's ownership rows and machine grants, and returns `checkMachineVerb`'s answer for `manage`. Reads only; nothing is written or sent.",
    },
  // Machine reports (POD-7725). A kind is defined once with `defineReportKind`; the mechanism
  // runs its `apply` inside the batch's transaction, by contract, after it checked the report.
  'apps/server/src/modules/machine-reports/service.ts#MachineReportService.now': {
    kind: 'contained',
    why: "a clock read (Date.now unless a test passes its own) for the report record's and the parked report's timestamps; a rollback publishes no observation outside this process",
  },
  'apps/server/src/modules/machine-reports/registry.ts#ReportKindDefinition.key': {
    kind: 'contained',
    why: 'A value kind purely computes its daemon key from the supplied value or removal body; it performs no I/O and publishes nothing (POD-8225).',
  },
  'apps/server/src/modules/machine-reports/registry.ts#ReportKindDefinition.apply': {
    kind: 'opaque',
    why: "a report kind's save, run by the machine report mechanism inside the batch's transaction with that transaction's store, after the mechanism checked the report's number, shape, size and ownership: a throw rolls the batch back and the report is parked. By contract it only writes to the database; what follows from the report runs in the kind's `afterCommit`, after the commit. The body is the feature's (`modules/machine-reports/definitions.ts` binds each kind to the feature that owns the record), analysed where the feature writes it down.",
  },
  'apps/server/src/modules/machine-reports/registry.ts#ReportKindDefinition.applyMany': {
    kind: 'opaque',
    why: "a value report kind's save of a run of its consecutive reports (POD-8012), run by the machine report mechanism inside the batch's transaction with that transaction's store, after each report was checked: a throw rolls the batch back and the whole run is parked. By contract it only writes to the database. The body is the feature's, analysed where the feature writes it down.",
  },
  'apps/server/src/modules/machine-reports/registry.ts#ReportKindDefinition.remove': {
    kind: 'opaque',
    why: "a value report kind's removal of a key the machine no longer has (POD-8012), run by the machine report mechanism inside the batch's transaction with that transaction's store, after the removal body's shape, size and ownership were checked: a throw rolls the batch back and the removal is parked. By contract it only writes to the database. The body is the feature's, analysed where the feature writes it down.",
  },
  'apps/server/src/modules/machine-reports/registry.ts#ReportKindDefinition.restated': {
    kind: 'opaque',
    why: "a value report kind's step after the machine reported every current value again in an epoch (POD-8012), run by the machine report mechanism inside the batch's transaction with that transaction's store: it may delete the machine's rows not written in that epoch. A throw rolls the batch back and the mark is parked. By contract it only writes to the database. The body is the feature's, analysed where the feature writes it down.",
  },
  // Machine settings (POD-7689). A definition's members are supplied by the
  // feature that owns the setting, with `defineMachineSetting`; each runs in
  // the caller's transaction with that transaction's store, by contract. No
  // production setting exists yet, so they are opaque until one does.
  'apps/server/src/modules/machine-settings/registry.ts#DefinitionBase.read': {
    kind: 'opaque',
    why: "a setting's read of its current value and revision from the record the feature owns, in the caller's transaction (`tx`). The registry holds code, never values; the body is the feature's, analysed where the feature writes it down.",
  },
  'apps/server/src/modules/machine-settings/registry.ts#DefinitionBase.recordObserved': {
    kind: 'opaque',
    why: "a setting's own store for the revision a daemon acted on, written to the feature's record in the caller's transaction (`tx`); without it the shared `machine_setting_state` table keeps it. The confirmation frame goes to the daemon only after that transaction commits (`MachineSettingsService.onHeld`). The body is the feature's, analysed where the feature writes it down.",
  },
  'apps/server/src/modules/machine-settings/registry.ts#SessionScopedSetting.scopesOn': {
    kind: 'opaque',
    why: "a session-scoped setting's list of the sessions on one machine it exists for, read in the caller's transaction (`tx`) so a connecting daemon can be sent them. The body is the feature's, analysed where the feature writes it down.",
  },
}

/* --------------------------------------------------------------- utilities */

function toPosix(path: string): string {
  return sep === '/' ? path : path.split(sep).join('/')
}

function siteOf(node: ts.Node, repoRoot: string): SourceSite {
  const file = node.getSourceFile()
  const { line } = file.getLineAndCharacterOfPosition(node.getStart(file))
  return { file: toPosix(relative(repoRoot, file.fileName)), line: line + 1 }
}

function idOf(node: ts.Node, repoRoot: string): string {
  const site = siteOf(node, repoRoot)
  return `${site.file}:${node.getStart(node.getSourceFile())}`
}

/** The nearest enclosing declaration a human would name this function by. */
function nameOf(node: ts.Node): string {
  let current: ts.Node | undefined = node
  while (current) {
    if (
      (ts.isFunctionDeclaration(current) ||
        ts.isMethodDeclaration(current) ||
        ts.isMethodSignature(current) ||
        ts.isPropertyDeclaration(current) ||
        ts.isPropertySignature(current) ||
        ts.isVariableDeclaration(current)) &&
      current.name &&
      ts.isIdentifier(current.name)
    ) {
      const owner = current.parent?.parent
      const cls =
        owner && (ts.isClassDeclaration(owner) || ts.isInterfaceDeclaration(owner)) && owner.name
          ? `${owner.name.text}.`
          : ''
      return `${cls}${current.name.text}`
    }
    current = current.parent
  }
  return '<anonymous>'
}

function isFunctionWithBody(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return ts.isFunctionLike(node) && (node as ts.FunctionLikeDeclaration).body !== undefined
}

/** The module specifier a `@types/node` declaration belongs to. */
function nodeModuleOf(fileName: string): string | undefined {
  const match = /node_modules\/@types\/node\/(.+)\.d\.ts$/.exec(toPosix(fileName))
  if (!match) return undefined
  const name = match[1]
  if (name === undefined) return undefined
  return name.replace(/\/index$/, '')
}

/** The workspace or npm package a declaration belongs to. */
function packageOf(fileName: string, repoRoot: string): string | undefined {
  const posix = toPosix(fileName)
  const nm = posix.lastIndexOf('node_modules/')
  if (nm >= 0) {
    const rest = posix.slice(nm + 'node_modules/'.length)
    const parts = rest.split('/')
    return parts[0]?.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]
  }
  const rel = toPosix(relative(repoRoot, fileName))
  const workspace = /^packages\/([^/]+)\//.exec(rel)
  if (workspace) return `@podium/${workspace[1]}`
  return undefined
}

/* ------------------------------------------------------------------ engine */

export interface AnalyzeOptions {
  readonly repoRoot: string
  /**
   * Repo-relative directory prefixes whose span bodies are ROOTS. B0.5's
   * acceptance sentence names `apps/server/src` and `packages/sync/src`.
   */
  readonly roots: readonly string[]
  /**
   * Repo-relative directory prefixes the walk may FOLLOW INTO. Wider than the
   * roots on purpose: a span body in the server reaches `@podium/model` and
   * `@podium/protocol`, and stopping at the package boundary would turn every
   * one of those calls into an unclassified port.
   */
  readonly walk: readonly string[]
  readonly openers?: readonly OpenerSpec[]
  readonly ports?: Readonly<Record<string, PortRule>>
  /**
   * The `transact`/`transaction` declarations that are deliberately NOT span
   * openers. Injectable for the same reason {@link openers} is: a fixture world
   * contains none of the production rows, and every one of them would then be
   * reported stale.
   */
  readonly exemptions?: readonly OpenerExemption[]
}

export function analyze(program: ts.Program, options: AnalyzeOptions): AnalysisResult {
  const checker = program.getTypeChecker()
  const repoRoot = options.repoRoot
  const openers = options.openers ?? SPAN_OPENERS
  const ports = options.ports ?? PORT_CAPABILITIES
  const exemptions = options.exemptions ?? NOT_A_SPAN_OPENER

  const openerByKey = new Map<string, OpenerSpec>()
  for (const spec of openers) openerByKey.set(`${spec.file}#${spec.symbol}`, spec)
  const matchedOpeners = new Set<string>()
  const registrarKeys = new Set(
    POST_COMMIT_REGISTRARS.map((entry) => `${entry.file}#${entry.symbol}`),
  )

  const nodes = new Map<string, GraphNode>()
  const reverse = new Map<string, Set<string>>()
  /** Every class in the walk scope, for the structural implementation search. */
  const classes: ts.ClassDeclaration[] = []
  /** Port declaration -> the implementing methods found for it, memoised. */
  const implementations = new Map<ts.Declaration, ts.FunctionLikeDeclaration[]>()
  const roots: SpanRoot[] = []
  const opaqueRoots: SpanRoot[] = []
  const uncoveredOpeners: SourceSite[] = []
  /** `<file>:<line>` of every exemption row a declaration in this program hit. */
  const matchedExemptions = new Set<string>()
  let unresolvedCalls = 0

  const relOf = (fileName: string): string => toPosix(relative(repoRoot, fileName))
  const inWalk = (fileName: string): boolean => {
    const rel = relOf(fileName)
    return !isTestPath(rel) && options.walk.some((prefix) => rel.startsWith(prefix))
  }
  const inRoots = (fileName: string): boolean => {
    const rel = relOf(fileName)
    return !isTestPath(rel) && options.roots.some((prefix) => rel.startsWith(prefix))
  }

  /* -- pass 1: index every function-like node in scope ---------------------- */

  const declKey = (decl: ts.Node): string => {
    const rel = toPosix(relative(repoRoot, decl.getSourceFile().fileName))
    return `${rel}#${declaredName(decl)}`
  }

  const sourceFiles = program
    .getSourceFiles()
    .filter((file) => !file.isDeclarationFile && inWalk(file.fileName))

  for (const file of sourceFiles) {
    collectClasses(file)
  }
  for (const file of sourceFiles) {
    indexFile(file)
  }

  function collectClasses(file: ts.SourceFile): void {
    const visit = (node: ts.Node): void => {
      if (ts.isClassDeclaration(node) && node.name) classes.push(node)
      node.forEachChild(visit)
    }
    visit(file)
  }

  /**
   * The bodies a call through a PORT can actually reach.
   *
   * A narrow internal port — `IssueCrudAttentionPort`, `IssueLedger` — is an
   * interface the same codebase satisfies with a class; the checker resolves the
   * call to the signature and stops, and stopping there is what would push the
   * judgement back onto a hand-maintained table. So the port's OWNER TYPE is
   * matched structurally against every class in the walk scope, and each
   * assignable class's same-named method becomes a call edge. That is how the
   * orchestrator's span reaches `IssueAttentionModule` and `IssueCrudModule` at
   * all.
   *
   * WHOLE-INTERFACE, NOT MEMBER-BY-MEMBER, and the difference is not stylistic.
   * Matching a port member against every same-named class method that is
   * signature-assignable was tried and it FLOODS: `run`, `get`, `send` and
   * `handler` are everywhere, the graph joins up into one component, and 95 span
   * bodies each reach 72 capabilities — a result no reader can act on. Whole
   * interfaces are specific enough to mean something.
   *
   * THE COST, stated rather than discovered: a wide deps interface satisfied by
   * an object literal a composition root builds out of several modules —
   * `LockServiceDeps`, `IssueDeps` — has no assignable class, so its members
   * stay leaves and are answered in {@link PORT_CAPABILITIES} by hand. Those
   * entries are the hand-judged part of this rule, and each carries its reason.
   */
  function implementationsFor(decl: ts.Declaration): ts.FunctionLikeDeclaration[] {
    const cached = implementations.get(decl)
    if (cached) return cached
    implementations.set(decl, [])
    const member = decl as ts.NamedDeclaration
    if (!member.name || !ts.isIdentifier(member.name)) return []
    const memberName = member.name.text
    const owner = decl.parent
    if (
      !owner ||
      !(ts.isInterfaceDeclaration(owner) || ts.isTypeLiteralNode(owner)) ||
      !inWalk(owner.getSourceFile().fileName)
    ) {
      return []
    }
    const portType = checker.getTypeAtLocation(owner)
    const found: ts.FunctionLikeDeclaration[] = []
    for (const cls of classes) {
      const method = cls.members.find(
        (m) =>
          (ts.isMethodDeclaration(m) || ts.isPropertyDeclaration(m)) &&
          m.name !== undefined &&
          ts.isIdentifier(m.name) &&
          m.name.text === memberName,
      )
      if (!method) continue
      const symbol = cls.name ? checker.getSymbolAtLocation(cls.name) : undefined
      if (!symbol) continue
      const declared = checker.getDeclaredTypeOfSymbol(symbol)
      if (!declared || !checker.isTypeAssignableTo(declared, portType)) continue
      if (isFunctionWithBody(method)) found.push(method)
      else if (
        ts.isPropertyDeclaration(method) &&
        method.initializer &&
        isFunctionWithBody(method.initializer)
      ) {
        found.push(method.initializer)
      }
    }
    implementations.set(decl, found)
    return found
  }

  function indexFile(file: ts.SourceFile): void {
    // The module's own top level is a node too: a span opener can be called
    // from it, and so can a capability.
    const topLevel = createNode(file, `${toPosix(relative(repoRoot, file.fileName))}#<module>`)
    walk(file, topLevel)

    function walk(node: ts.Node, owner: GraphNode): void {
      node.forEachChild((child) => {
        if (isFunctionWithBody(child)) {
          const inner = createNode(child, idOf(child, repoRoot))
          // A nested function is charged to whoever created it: it closes over
          // the body's state and, unless it was handed to a registrar, nothing
          // says it runs later.
          owner.callees.add(inner.id)
          addReverse(inner.id, owner.id)
          walk(child, inner)
          return
        }
        if (ts.isCallExpression(child)) {
          visitCall(child, owner)
          return
        }
        walk(child, owner)
      })
    }

    function visitCall(call: ts.CallExpression, owner: GraphNode): void {
      const decl = resolveCallee(call)
      const key = decl ? declKey(decl) : undefined

      // A span opener: its body callback becomes a root, and the CALL itself is
      // not an edge — the body is walked as a root, and the opener's own
      // machinery is not part of anybody's span.
      const opener = key ? openerByKey.get(key) : undefined
      if (opener && decl) {
        matchedOpeners.add(key as string)
        if (inRoots(file.fileName)) collectRoot(call, opener, owner)
        walk(call.expression, owner)
        for (const arg of call.arguments) walk(arg, owner)
        return
      }

      // A registrar: everything in its argument list has already been moved out
      // of the span, so it is not walked at all.
      if (key && registrarKeys.has(key)) {
        walk(call.expression, owner)
        return
      }

      if (!decl) {
        unresolvedCalls += 1
        owner.unresolved += 1
        walkArgs(call, owner)
        return
      }

      if (isFunctionWithBody(decl) && inWalk(decl.getSourceFile().fileName)) {
        const calleeId = idOf(decl, repoRoot)
        owner.callees.add(calleeId)
        addReverse(calleeId, owner.id)
        walkArgs(call, owner)
        return
      }

      const impls = implementationsFor(decl)
      if (impls.length > 0) {
        for (const impl of impls) {
          if (!inWalk(impl.getSourceFile().fileName)) continue
          const implId = idOf(impl, repoRoot)
          owner.callees.add(implId)
          addReverse(implId, owner.id)
        }
        walkArgs(call, owner)
        return
      }

      const capability = classify(decl, call, ports, repoRoot)
      if (capability) {
        record(owner, capability, undefined, siteOf(call, repoRoot))
      }
      walkArgs(call, owner)
    }

    function walkArgs(call: ts.CallExpression, owner: GraphNode): void {
      walk(call.expression, owner)
      for (const arg of call.arguments) walk(arg, owner)
    }

    function collectRoot(call: ts.CallExpression, opener: OpenerSpec, owner: GraphNode): void {
      for (const body of bodyArguments(call, opener.body)) {
        const target = resolveFunction(body)
        if (!target) {
          // `MaintenanceService.write` is the live example: the job is whichever
          // function the command named, so the callee is a value and there is no
          // body to walk. Counted, never quietly dropped.
          opaqueRoots.push({
            id: idOf(call, repoRoot),
            opener: opener.label,
            enclosing: owner.name,
            site: siteOf(call, repoRoot),
            forwarded: isForwardedParameter(body),
          })
          continue
        }
        const id = idOf(target, repoRoot)
        if (!nodes.has(id)) {
          const created = createNode(target, id)
          walk(target, created)
        }
        roots.push({
          id,
          opener: opener.label,
          enclosing: owner.name,
          site: siteOf(call, repoRoot),
        })
      }
    }
  }

  function createNode(node: ts.Node, id: string): GraphNode {
    const existing = nodes.get(id)
    if (existing) return existing
    const created: GraphNode = {
      id,
      name: ts.isSourceFile(node) ? '<module>' : nameOf(node),
      site: siteOf(node, repoRoot),
      callees: new Set(),
      reached: new Map(),
      unresolved: 0,
    }
    nodes.set(id, created)
    return created
  }

  function addReverse(callee: string, caller: string): void {
    let callers = reverse.get(callee)
    if (!callers) {
      callers = new Set()
      reverse.set(callee, callers)
    }
    callers.add(caller)
  }

  function record(
    owner: GraphNode,
    capability: Capability,
    through: string | undefined,
    at: SourceSite,
  ): boolean {
    if (owner.reached.has(capability.key)) return false
    owner.reached.set(capability.key, { capability, through, at })
    return true
  }

  function resolveCallee(call: ts.CallExpression): ts.Declaration | undefined {
    const signature = checker.getResolvedSignature(call)
    const declared = signature?.declaration
    if (declared) return declared as ts.Declaration
    // No signature: an `any`, a computed member, or a union the checker gave up
    // on. Fall back to the symbol, which still resolves a plain identifier.
    let symbol = checker.getSymbolAtLocation(call.expression)
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol)
    return symbol?.declarations?.[0]
  }

  /** Is this body argument simply the enclosing function's own parameter? */
  function isForwardedParameter(node: ts.Expression): boolean {
    const base = ts.isPropertyAccessExpression(node) ? node.expression : node
    if (!ts.isIdentifier(base)) return false
    const symbol = checker.getSymbolAtLocation(base)
    return (symbol?.declarations ?? []).some((decl) => ts.isParameter(decl))
  }

  function resolveFunction(node: ts.Expression): ts.FunctionLikeDeclaration | undefined {
    if (isFunctionWithBody(node)) return node
    let symbol = checker.getSymbolAtLocation(node)
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol)
    for (const decl of symbol?.declarations ?? []) {
      if (isFunctionWithBody(decl)) return decl
      if (
        ts.isVariableDeclaration(decl) &&
        decl.initializer &&
        isFunctionWithBody(decl.initializer)
      )
        return decl.initializer
      if (ts.isPropertyAssignment(decl) && decl.initializer && isFunctionWithBody(decl.initializer))
        return decl.initializer
    }
    return undefined
  }

  /* -- pass 1b: the opener table's own completeness ------------------------ */

  /*
   * THE WHOLE WALK SCOPE, not just the roots [POD-3518]. The scan costs ONE
   * declaration outside `apps/server/src` and `packages/sync/src` — the
   * runtime's `transaction(db, fn)` — and buying that one row is what lets an
   * opener the flip left with no caller be DECLARED not-a-span-opener instead of
   * silently deleted from the table. A row deleted from both tables is a span
   * nobody would scan if a caller came back.
   */
  for (const file of sourceFiles) {
    findUncoveredOpeners(file)
  }

  /**
   * A `transact`/`transaction`/`createOrJoinTransaction` declaration that
   * neither table names.
   *
   * WHAT IT MEANS FOR A DECLARATION TO BE NAMED, and this is the part POD-3518
   * had to fix: a call through a function-typed PROPERTY —
   * `readonly createOrJoinTransaction: TransactionRunner`, `transact:
   * TransactPort` — resolves to the ALIAS's function type, so the opener table
   * keys that row on the alias and not on the property. Asking only whether the
   * property's own name is in the table therefore reports a property whose
   * opener IS declared. So the property's type is resolved here the same way
   * {@link resolveCallee} resolves a call: through the checker, to the
   * declaration a call site would land on. That replaces a hard-coded
   * `#TransactPort` special case, which covered exactly one of the three ports
   * that have this shape and was why the two `createOrJoinTransaction` ports
   * could go dead without this check saying so.
   */
  function findUncoveredOpeners(file: ts.SourceFile): void {
    const visit = (node: ts.Node): void => {
      if (
        (ts.isMethodDeclaration(node) ||
          ts.isMethodSignature(node) ||
          ts.isPropertySignature(node) ||
          ts.isPropertyDeclaration(node) ||
          ts.isFunctionDeclaration(node) ||
          ts.isTypeAliasDeclaration(node)) &&
        node.name &&
        ts.isIdentifier(node.name) &&
        (node.name.text === 'createOrJoinTransaction' ||
          node.name.text === 'transact' ||
          node.name.text === 'transaction')
      ) {
        const site = siteOf(node, repoRoot)
        const exempt = exemptions.some(
          (entry) => entry.file === site.file && entry.line === site.line,
        )
        // BEFORE the `known` short-circuit: a declaration that is BOTH in the
        // opener table and pinned here must still mark the pin used, or the row
        // reads stale the moment the opener table starts covering it too.
        if (exempt) matchedExemptions.add(`${site.file}:${site.line}`)
        const known =
          openerByKey.has(`${site.file}#${node.name.text}`) ||
          openerKeysBehind(node).some((key) => openerByKey.has(key)) ||
          exempt
        if (!known) uncoveredOpeners.push(site)
      }
      node.forEachChild(visit)
    }
    visit(file)
  }

  /** The table keys a CALL through this declaration would be looked up under. */
  function openerKeysBehind(node: ts.NamedDeclaration): string[] {
    const type = checker.getTypeAtLocation(node)
    return type
      .getCallSignatures()
      .map((signature) => signature.declaration)
      .filter((declaration): declaration is ts.SignatureDeclaration => declaration !== undefined)
      .map((declaration) => declKey(declaration))
  }

  /* -- pass 2: propagate to a fixpoint ------------------------------------- */

  propagate(nodes, reverse)

  /* -- pass 3: findings ---------------------------------------------------- */

  const findings: SpanFinding[] = []
  const reports: RootReport[] = []
  const unclassified = new Map<string, SpanRoot[]>()
  for (const root of roots) {
    const node = nodes.get(root.id)
    if (!node) continue
    const capabilities: SpanFinding[] = []
    for (const arrival of node.reached.values()) {
      const entry = {
        root,
        capability: arrival.capability,
        path: pathTo(nodes, node, arrival),
      }
      capabilities.push(entry)
      if (arrival.capability.kind === 'observable') findings.push(entry)
      else if (arrival.capability.kind === 'unknown') {
        const seen = unclassified.get(arrival.capability.key) ?? []
        seen.push(root)
        unclassified.set(arrival.capability.key, seen)
      }
    }
    reports.push({ root, capabilities, unresolved: node.unresolved })
  }

  const deadOpeners = [...openerByKey.keys()].filter((key) => !matchedOpeners.has(key))
  const staleExemptions = exemptions
    .filter((entry) => !matchedExemptions.has(`${entry.file}:${entry.line}`))
    .map(({ file, line }) => ({ file, line }))

  const blind = new Map<string, number>()
  const seenNodes = new Set<string>()
  const stack = roots.map((root) => root.id)
  while (stack.length > 0) {
    const id = stack.pop() as string
    if (seenNodes.has(id)) continue
    seenNodes.add(id)
    const node = nodes.get(id)
    if (!node) continue
    if (node.unresolved > 0) {
      blind.set(node.site.file, (blind.get(node.site.file) ?? 0) + node.unresolved)
    }
    for (const callee of node.callees) stack.push(callee)
  }
  const blindSpots = [...blind.entries()]
    .map(([file, calls]) => ({ file, calls }))
    .sort((a, b) => b.calls - a.calls)

  return {
    roots,
    reports,
    findings,
    unclassified,
    deadOpeners,
    uncoveredOpeners,
    staleExemptions,
    opaqueRoots: dedupeSites(opaqueRoots),
    unresolvedCalls,
    blindSpots,
  }
}

/** One entry per source position: the same call reached twice is one site. */
function dedupeSites(roots: readonly SpanRoot[]): SpanRoot[] {
  const seen = new Map<string, SpanRoot>()
  for (const root of roots) {
    const key = `${root.site.file}:${root.site.line}:${root.opener}`
    if (!seen.has(key)) seen.set(key, root)
  }
  return [...seen.values()]
}

function propagate(nodes: Map<string, GraphNode>, reverse: Map<string, Set<string>>): void {
  const work: string[] = [...nodes.keys()]
  while (work.length > 0) {
    const id = work.pop() as string
    const node = nodes.get(id)
    if (!node) continue
    for (const caller of reverse.get(id) ?? []) {
      const target = nodes.get(caller)
      if (!target) continue
      let changed = false
      for (const arrival of node.reached.values()) {
        if (target.reached.has(arrival.capability.key)) continue
        target.reached.set(arrival.capability.key, {
          capability: arrival.capability,
          through: id,
          at: node.site,
        })
        changed = true
      }
      if (changed) work.push(caller)
    }
  }
}

function pathTo(
  nodes: Map<string, GraphNode>,
  from: GraphNode,
  arrival: CapabilityArrival,
): SourceSite[] {
  const path: SourceSite[] = [from.site]
  let current = arrival
  const guard = new Set<string>([from.id])
  while (current.through) {
    const next = nodes.get(current.through)
    if (!next || guard.has(next.id)) break
    guard.add(next.id)
    path.push(next.site)
    const onward = next.reached.get(current.capability.key)
    if (!onward) break
    current = onward
  }
  path.push(current.at)
  return path
}

/** The name a declaration is keyed by in the opener/port tables. */
function declaredName(decl: ts.Node): string {
  if (ts.isFunctionTypeNode(decl)) {
    // `transact: TransactPort` resolves here: name it by the alias or the
    // property that declares it, whichever the source wrote. A function arm of
    // a union (`(() => T) | T`) is named for the property, not for the union.
    let parent: ts.Node = decl.parent
    while (
      ts.isUnionTypeNode(parent) ||
      ts.isParenthesizedTypeNode(parent) ||
      isPromiseWrapper(parent)
    )
      parent = parent.parent
    if (ts.isTypeAliasDeclaration(parent)) return parent.name.text
    if (
      (ts.isPropertySignature(parent) ||
        ts.isPropertyDeclaration(parent) ||
        ts.isParameter(parent)) &&
      ts.isIdentifier(parent.name)
    )
      return parent.name.text
    if (ts.isMethodSignature(parent) || ts.isMethodDeclaration(parent)) {
      // A method's RETURN type is a function type: name it for the method that
      // hands it out, which is how a reader finds it (`repoIdResolver()`).
      if (parent.name && ts.isIdentifier(parent.name)) return `${parent.name.text}()`
    }
  }
  const named = decl as ts.NamedDeclaration
  if (named.name && ts.isIdentifier(named.name)) return named.name.text
  if (ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name)) return decl.name.text
  const parent = decl.parent
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name))
    return parent.name.text
  if (parent && ts.isPropertyAssignment(parent) && ts.isIdentifier(parent.name))
    return parent.name.text
  if (
    parent &&
    (ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isParameter(parent)) &&
    parent.name &&
    ts.isIdentifier(parent.name)
  )
    return parent.name.text
  return '<anonymous>'
}

/**
 * `Promise<(x) => y>` around a function type — an ASYNC method that hands one
 * back [POD-3518].
 *
 * The flip made `ReposRepository.repoIdResolver` and `IssueStore.repoScopeFilter`
 * async, and their return types went from `(x) => y` to `Promise<(x) => y>`. The
 * function type's parent stopped being the method and became the type reference,
 * so both stopped resolving to `repoIdResolver()` / `repoScopeFilter()` and both
 * appeared as `<anonymous>` — while their PORT_CAPABILITIES rows, which have no
 * slack check of their own, went quietly stale. Seeing through the wrapper is
 * what keeps a classification about a resolver a classification about the SAME
 * resolver once it is awaited.
 *
 * Only `Promise` and `Awaited`, deliberately: a function type inside any other
 * generic — `Map<string, () => void>` — is not the same declaration wearing a
 * different type, and naming it for the property that holds the Map would be
 * wrong in the direction that hides things.
 */
function isPromiseWrapper(node: ts.Node): boolean {
  return (
    ts.isTypeReferenceNode(node) &&
    ts.isIdentifier(node.typeName) &&
    (node.typeName.text === 'Promise' || node.typeName.text === 'Awaited')
  )
}

function bodyArguments(call: ts.CallExpression, position: BodyPosition): ts.Expression[] {
  if (position === 'arg0') return call.arguments[0] ? [call.arguments[0]] : []
  if (position === 'arg1') return call.arguments[1] ? [call.arguments[1]] : []
  const options = call.arguments[0]
  if (!options || !ts.isObjectLiteralExpression(options)) return []
  const found: ts.Expression[] = []
  for (const property of options.properties) {
    if (!property.name || !ts.isIdentifier(property.name)) continue
    if (!position.props.includes(property.name.text)) continue
    if (ts.isPropertyAssignment(property)) found.push(property.initializer)
    else if (ts.isShorthandPropertyAssignment(property)) found.push(property.name)
    else if (ts.isMethodDeclaration(property)) found.push(property as unknown as ts.Expression)
  }
  return found
}

function classify(
  decl: ts.Declaration,
  call: ts.CallExpression,
  ports: Readonly<Record<string, PortRule>>,
  repoRoot: string,
): Capability | undefined {
  const fileName = decl.getSourceFile().fileName
  const name = declaredName(decl)

  const nodeModule = nodeModuleOf(fileName)
  if (nodeModule !== undefined) {
    const kind = NODE_MODULE_KIND[nodeModule] ?? 'unknown'
    return {
      key: `node:${nodeModule}.${name}`,
      kind,
      what: `node:${nodeModule} ${name}()`,
      declaredAt: `node:${nodeModule}`,
    }
  }

  if (/\/lib\.[a-z0-9.]*d\.ts$/.test(toPosix(fileName))) {
    // A standard-library call. Only the handful of globals that reach outside
    // the process matter; `Map.get` and `Array.map` land here and are dropped.
    const global = GLOBAL_CAPABILITIES[name] ?? rootObjectOf(call)
    if (typeof global === 'string' && global !== 'exempt' && global !== 'contained') {
      return { key: `global.${name}`, kind: global, what: `global ${name}()`, declaredAt: 'global' }
    }
    return undefined
  }

  const pkg = packageOf(fileName, repoRoot)
  if (pkg && (toPosix(fileName).includes('node_modules/') || PACKAGE_KIND[pkg])) {
    // A third-party dependency. It has no port to classify member by member, so
    // the whole package carries one answer and an unlisted one is `unknown`.
    const kind = PACKAGE_KIND[pkg] ?? 'unknown'
    return { key: `${pkg}.${name}`, kind, what: `${pkg} ${name}()`, declaredAt: pkg }
  }

  // A project declaration with no body: an interface member, a function-typed
  // property, an overload signature. This is the port boundary.
  const rel = toPosix(relative(repoRoot, fileName))
  const owner = ownerNameOf(decl)
  const key = `${owner}.${name}`
  const rule = ports[`${rel}#${key}`]
  const { line } = decl
    .getSourceFile()
    .getLineAndCharacterOfPosition(decl.getStart(decl.getSourceFile()))
  return {
    key: `${rel}#${key}`,
    kind: rule?.kind ?? 'unknown',
    what: rule ? `${key} — ${rule.why}` : `${key} — UNCLASSIFIED port member`,
    declaredAt: `${rel}:${line + 1}`,
  }
}

/** `fetch(...)` has no module; a bare identifier call names its own capability. */
function rootObjectOf(call: ts.CallExpression): CapabilityKind | undefined {
  const expression = call.expression
  if (ts.isIdentifier(expression)) return GLOBAL_CAPABILITIES[expression.text]
  if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression))
    return GLOBAL_CAPABILITIES[expression.expression.text]
  return undefined
}

function ownerNameOf(decl: ts.Node): string {
  let current: ts.Node | undefined = decl
  while (current) {
    if (
      (ts.isInterfaceDeclaration(current) ||
        ts.isClassDeclaration(current) ||
        ts.isTypeAliasDeclaration(current)) &&
      current.name
    ) {
      return current.name.text
    }
    current = current.parent
  }
  return '<module>'
}

export function isTestPath(rel: string): boolean {
  return (
    rel.endsWith('.test.ts') ||
    rel.includes('/test-support/') ||
    rel.includes('/fixtures/') ||
    rel.includes('/conformance/') ||
    rel.includes('test-doubles') ||
    rel.includes('test-plumbing') ||
    rel.includes('characterization-support')
  )
}

/* --------------------------------------------------------- program loading */

export function createProjectProgram(repoRoot: string, tsconfig: string): ts.Program {
  const configPath = resolve(repoRoot, tsconfig)
  const config = ts.readConfigFile(configPath, (path) => readFileSync(path, 'utf8'))
  if (config.error) {
    throw new Error(
      `could not read ${tsconfig}: ${ts.flattenDiagnosticMessageText(config.error.messageText, ' ')}`,
    )
  }
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(configPath))
  return ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options })
}

/** The virtual repo root the fixture program is rooted at. */
export const FIXTURE_ROOT = '/repo'

/**
 * Build a program from in-memory sources, for the fixture suite.
 *
 * The paths are the REAL repo-relative ones — `apps/server/src/store.ts`,
 * `packages/logger/src/logger.ts` — because the opener, registrar and package
 * tables all key on a declaration's path. A fixture on invented paths would
 * exercise a parallel lookup and pin nothing about the production run.
 *
 * Module resolution is done here rather than left to the compiler host: the
 * virtual files exist nowhere on disk, so a relative specifier is resolved
 * against the virtual map and a `@podium/<name>` specifier against
 * `packages/<name>/src/<name>.ts`, which is where the real ones live.
 */
export function createFixtureProgram(files: Readonly<Record<string, string>>): ts.Program {
  const root = FIXTURE_ROOT
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    types: [],
  }
  const virtual = new Map<string, string>()
  for (const [path, text] of Object.entries(files)) {
    virtual.set(toPosix(isAbsolute(path) ? path : `${root}/${path}`), text)
  }
  const host = ts.createCompilerHost(options, true)
  const original = host.getSourceFile.bind(host)
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
    const text = virtual.get(toPosix(fileName))
    if (text !== undefined) {
      return ts.createSourceFile(fileName, text, languageVersion, true, ts.ScriptKind.TS)
    }
    return original(fileName, languageVersion, onError, shouldCreate)
  }
  const originalExists = host.fileExists.bind(host)
  host.fileExists = (fileName) => virtual.has(toPosix(fileName)) || originalExists(fileName)
  const originalRead = host.readFile.bind(host)
  host.readFile = (fileName) => virtual.get(toPosix(fileName)) ?? originalRead(fileName)
  host.getCurrentDirectory = () => root

  const resolve = (specifier: string, containingFile: string): string | undefined => {
    const candidates: string[] = []
    if (specifier.startsWith('.')) {
      const base = toPosix(join(dirname(containingFile), specifier))
      candidates.push(base, `${base}.ts`, `${base}/index.ts`, base.replace(/\.js$/, '.ts'))
    } else if (specifier.startsWith('@podium/')) {
      const name = specifier.slice('@podium/'.length)
      candidates.push(
        `${root}/packages/${name}/src/${name}.ts`,
        `${root}/packages/${name}/src/index.ts`,
      )
    }
    return candidates.find((candidate) => virtual.has(candidate))
  }
  host.resolveModuleNameLiterals = (literals, containingFile) =>
    literals.map((literal) => {
      const resolvedFileName = resolve(literal.text, containingFile)
      if (!resolvedFileName) return { resolvedModule: undefined }
      return { resolvedModule: { resolvedFileName, extension: ts.Extension.Ts } }
    })

  return ts.createProgram({ rootNames: [...virtual.keys()], options, host })
}
