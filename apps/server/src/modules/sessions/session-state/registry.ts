/**
 * DURABLE SESSION-STATE HANDLERS + THE FRAMEWORK ENVELOPE (POD-380, under POD-312).
 *
 * The L3 half of the split: contracts live in `@podium/protocol`
 * (`session-commands.ts`) and carry policy / exposure / offline / redaction; this
 * file registers a HANDLER per contract and wraps every one in the same envelope.
 *
 * ## What the envelope owns, and why that is the point of the migration
 *
 * Each hand-written router procedure used to wrap itself in
 * `sessionsSvc.withMutation(input.mutationId, 'sessions.rename', …)`. Eleven
 * procedures, eleven chances to forget — POD-379's idempotency oracle exists
 * because omitting the wrapper on ONE route is a real, silent regression class.
 * {@link SessionStateRegistry.execute} does it ONCE, for every contract, ahead of the
 * handler, using the same durable mechanism (`store.sync.getAppliedMutation` /
 * `recordAppliedMutation`). A new session-state command cannot opt out: there is no
 * per-handler seam to omit it from.
 *
 * The envelope also owns, in this order:
 *
 *   1. EXPOSURE — the transport must be declared on the contract
 *      (default-closed). A command reached through a transport it does not declare
 *      is refused before its input is parsed.
 *   2. INPUT VALIDATION — the contract's schema is the one validation source.
 *   3. AUTHORIZATION — resolved LIVE from the principal and the CURRENT stored
 *      owner/grants, at every apply including an outbox drain (ADR 3 D8, §3.1.3
 *      A1). This is the step that makes an offline-queued write safe.
 *   4. IDEMPOTENCY — mutationId dedup.
 *   5. the handler.
 *
 * Authorization precedes idempotency deliberately. A replay of a write whose
 * grant has since been revoked must be REJECTED, not served from the dedup cache;
 * the reverse order would let the cache launder a write the principal may no
 * longer make.
 *
 * ## Consistent errors (§3.1.5)
 *
 * Writing to a session the principal cannot see must fail IDENTICALLY to writing
 * to a session that does not exist. POD-379 pins today's not-found shape for the
 * session-state writes: a SILENT NO-OP (no throw, no row, no reason). So a denial here
 * is the same silent no-op — see {@link DENIED}. That is what keeps the command
 * surface from being an existence oracle, and it is why these handlers do not
 * throw a "forbidden" error the way an issue command does.
 */

import { type CommandDef, isExposedOn, sessionStateCommand } from '@podium/commands'
import {
  type AuthTarget,
  asIssueId,
  asMutationId,
  asSessionId,
  authorize,
  type IssueId,
  type SessionId,
  type UserId,
  type WorkState,
} from '@podium/model'

import type { MutationLedgerPort } from '@podium/sync'
import { actsInOrReport, type CommandPrincipal } from '../../../command-principal'
import type { SessionColumnWrites } from '../session-column-writes'
import type { SessionWriter } from '../session-lifecycle-types'
import type { SessionUserState } from '../session-user-state'
import type { SessionStatePrincipal, SessionStateService } from './service'

export type { SessionStatePrincipal } from './service'

/**
 * The transport a call arrived on. Checked against the contract's declared
 * exposure, so "which transports serve this command" is a contract fact rather
 * than a per-transport allowlist that can drift from it.
 */
export type SessionStateTransport = 'trpc' | 'relay' | 'cli' | 'mcp' | 'ws'

/**
 * WHO is calling — the transport principal (ADR 3 D7: never read from payload).
 *
 * `userId` is the identity per-user rows are keyed by and owner/grant checks are
 * resolved against. For an agent it is its DELEGATING HUMAN, because §3.1.3 A1
 * resolves an agent's rights as its own scope intersected with its human's
 * CURRENT rights — so the identity a grant matches is always the human at the root
 * of the delegation chain, evaluated now and not at spawn.
 *
 * The attribution PAIR (§3.1.3 A3) is carried separately and is never collapsed
 * into `userId`: "which agent did this" and "which human was it for" are two
 * questions, and `nameSource` is the shipped feature that depends on the answer.
 */
/**
 * The principal for a WebSocket client message. Same sole human as the tRPC seam
 * (both are the one shared password today) but carrying the attached client's id,
 * which the draft handler needs.
 */
export function sessionStatePrincipalFor(
  principal: CommandPrincipal,
  clientId?: string,
): SessionStatePrincipal {
  if (principal.kind === 'system') throw new Error('system principal has no per-user session state')
  // An outside assistant never writes its member's marks, drafts or snoozes (POD-9275).
  if (principal.kind === 'connection')
    throw new Error('an assistant connection has no per-user session state')
  const userId = principal.kind === 'user' ? principal.user : principal.onBehalfOf
  return {
    workspaceId: principal.workspaceId,
    userId,
    capability: principal.capability,
    ...(principal.kind === 'agent' ? { actorSessionId: principal.agentSessionId } : {}),
    onBehalfOf: userId,
    humanDirect: principal.kind === 'user',
    ...(clientId ? { clientId } : {}),
  }
}

/** What a refused session-state write returns: nothing. See the §3.1.5 note above. */
const DENIED = Symbol('session-state-write-denied')

/** Outcome of the envelope's checks, for the tests and for the audit trail. */
export type SessionStateOutcome =
  | 'applied'
  | 'replayed'
  | 'denied'
  | 'not-exposed'
  | 'invalid-input'

export interface SessionStateResult {
  outcome: SessionStateOutcome
  /** The handler's return value; undefined for every refusal (§3.1.5). */
  value?: unknown
}

/**
 * What the per-person commands need (POD-8157): the rows only, so the api services serve them
 * with no session service (`session-user-state-sync-write.ts`).
 */
export interface SessionUserStateDeps {
  userState: Pick<
    SessionUserState,
    'mayRead' | 'markRead' | 'markUnread' | 'setSnooze' | 'clearSnooze' | 'listSnoozes'
  >
}

/**
 * What the commands on an owned session's columns need (POD-8156): the session's owner and the
 * column writes, both rows only, so the api services serve them with no session service
 * (`session-column-sync-write.ts`).
 */
export interface SessionColumnDeps {
  /** The session's owner, from its row; undefined: no such session (or a tombstone). */
  sessionOwner(sessionId: SessionId): Promise<{ readonly owner: UserId } | undefined>
  columns: Pick<SessionColumnWrites, 'setArchived' | 'setWorkState' | 'setIssue' | 'dismissOffer'>
}

/** What the draft command needs besides: the session-state service (POD-8113). */
export interface SessionStateDeps extends SessionColumnDeps {
  state: SessionStateService
  /**
   * FRAMEWORK IDEMPOTENCY (POD-382) — `@podium/sync`'s `MutationLedger`, the ONE
   * implementation, injected rather than re-implemented here.
   *
   * This envelope used to hold its own copy of check-run-record over
   * `store.sync`. Two copies over one durable table is how a replay applies
   * twice, and the copy here was the second of three; the third was
   * `SessionLifecycle.withMutation`, which this issue deleted.
   */
  mutations: MutationLedgerPort
}

/**
 * One handler: the L3 body of a contract. It receives PARSED input and a
 * principal that has ALREADY been authorized — a handler never re-checks policy,
 * because a second check is a second place for the two to disagree.
 */
type SessionStateHandler<D = SessionStateDeps> = (
  input: Record<string, unknown>,
  principal: SessionStatePrincipal,
  deps: D,
  /** The writer of the command that asked (ADR 12 D9, POD-6601). */
  writer: SessionWriter,
) => unknown

/**
 * How a command names its authorization target. Returning `undefined` means "the
 * target does not exist", which the envelope treats EXACTLY as a denial — that
 * equivalence is §3.1.5's consistent-error rule expressed as one code path rather
 * than as two branches a later edit could pull apart.
 */
type TargetResolver<D = SessionStateDeps> = (
  input: Record<string, unknown>,
  principal: SessionStatePrincipal,
  deps: D,
) => Promise<AuthTarget | undefined>

interface Registration<D = SessionStateDeps> {
  handler: SessionStateHandler<D>
  target: TargetResolver<D>
}

/** The envelope's deps: both kinds of command run through it. */
export type SessionStateEnvelopeDeps = SessionStateDeps & SessionUserStateDeps

// ---------------------------------------------------------------------------
// Target resolvers
// ---------------------------------------------------------------------------

/**
 * A session as an OWNED entity. Owner and grants are read from the STORE, never
 * from the payload (ADR 3 D7), and re-read on every apply so a revoked grant bites
 * on an outbox drain (ADR 3 D8).
 *
 * Until POD-1075 there is no `owner` column, so today every existing session is
 * owned by the instance's first admin. That is a TRANSITIONAL read, not a
 * fallback: an
 * unknown session resolves to `undefined` (⇒ denied ⇒ silent no-op), which is what
 * makes today's not-found behaviour and tomorrow's invisible-session behaviour the
 * same code path.
 */
const ownedSession: TargetResolver<SessionColumnDeps> = async (input, _principal, deps) => {
  // Same decode edge as `sessionIdOf` below; kept inline because the empty-string
  // case returns EARLY here rather than being handed on.
  const sessionId = typeof input.sessionId === 'string' ? asSessionId(input.sessionId) : ''
  if (!sessionId) return undefined
  const owner = await deps.sessionOwner(sessionId)
  if (owner === undefined) return undefined
  // Private class (design §4.1, POD-6283): owner only, admin scope included.
  return { kind: 'private', id: sessionId, owner: owner.owner }
}

/** A per-user row: always the CALLER's own. The payload cannot name a user, so
 *  "set another user's readAt" is not expressible on the wire at all — the
 *  self-scoping check below is the second line of defence, not the only one. */
const ownPerUserRow: TargetResolver = async (_input, principal) => ({
  kind: 'per-user-row',
  userId: principal.userId,
})

/** The caller's own row of a session it may read: the session's row says so (POD-8157). */
const ownPerUserSessionRow: TargetResolver<SessionUserStateDeps> = async (
  input,
  principal,
  deps,
) => {
  const sessionId = typeof input.sessionId === 'string' ? asSessionId(input.sessionId) : undefined
  if (!sessionId || !(await deps.userState.mayRead(principal, sessionId))) return undefined
  return { kind: 'per-user-row', userId: principal.userId }
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/**
 * DECODE EDGE for a contract-parsed payload (POD-362) — the one place a branded
 * id is recovered from this registry's `Record<string, unknown>` input.
 *
 * Not a POD-361 adapter cast, and not a trust-the-caller cast either:
 * `SessionStateRegistry.execute` has ALREADY run the contract's zod schema over
 * `input` before a handler sees it (see the file header). The `Record<string,
 * unknown>` erasure is the registry's deliberate design — one parse for every
 * contract — so the brand cannot be carried in through the parameter type and is
 * re-applied here instead.
 */
const sessionIdOf = (v: unknown): SessionId => asSessionId(str(v))
const issueIdOrNull = (v: unknown): IssueId | null => (typeof v === 'string' ? asIssueId(v) : null)

/**
 * THE PER-PERSON COMMANDS (POD-8157): a person's read mark and snooze, rows only. Served by
 * the api services in every process (`session-user-state-sync-write.ts`), and by this
 * envelope for its in-process callers.
 */
export const SESSION_USER_STATE_COMMANDS = [
  'sessions.markRead',
  'sessions.markUnread',
  'snoozes.set',
  'snoozes.clear',
] as const
export type SessionUserStateCommand = (typeof SESSION_USER_STATE_COMMANDS)[number]

const USER_STATE_REGISTRATIONS: Record<
  SessionUserStateCommand,
  Registration<SessionUserStateDeps>
> = {
  'sessions.markRead': {
    // PER-USER state by contract: the caller's own `session_user_state` row.
    target: ownPerUserSessionRow,
    handler: async (input, principal, deps, writer) => {
      await deps.userState.markRead(
        writer,
        principal,
        sessionIdOf(input.sessionId),
        input.readAt as string | undefined,
      )
    },
  },
  'sessions.markUnread': {
    target: ownPerUserSessionRow,
    handler: async (input, principal, deps, writer) => {
      await deps.userState.markUnread(writer, principal, sessionIdOf(input.sessionId))
    },
  },
  'snoozes.set': {
    target: ownPerUserSessionRow,
    handler: async (input, principal, deps, writer) => {
      await deps.userState.setSnooze(
        writer,
        principal,
        sessionIdOf(input.sessionId),
        typeof input.until === 'string' ? input.until : null,
      )
      return await deps.userState.listSnoozes(principal)
    },
  },
  'snoozes.clear': {
    target: ownPerUserSessionRow,
    handler: async (input, principal, deps, writer) => {
      await deps.userState.clearSnooze(writer, principal, sessionIdOf(input.sessionId))
      return await deps.userState.listSnoozes(principal)
    },
  },
}

/**
 * THE COMMANDS ON AN OWNED SESSION'S COLUMNS (POD-8156): archive, work state, issue and offer
 * dismissal, one row statement each with no session object. Served by the api services in every
 * process (`session-column-sync-write.ts`).
 */
export const SESSION_COLUMN_COMMANDS = [
  'sessions.setArchived',
  'sessions.setWorkState',
  'sessions.setIssueId',
  'sessions.dismissOffer',
] as const
export type SessionColumnCommand = (typeof SESSION_COLUMN_COMMANDS)[number]

const COLUMN_REGISTRATIONS: Record<SessionColumnCommand, Registration<SessionColumnDeps>> = {
  'sessions.setArchived': {
    target: ownedSession,
    handler: async (input, _principal, deps, writer) => {
      await deps.columns.setArchived(writer, sessionIdOf(input.sessionId), input.archived === true)
    },
  },
  'sessions.setWorkState': {
    target: ownedSession,
    handler: async (input, _principal, deps, writer) => {
      await deps.columns.setWorkState(
        writer,
        sessionIdOf(input.sessionId),
        (input.workState ?? null) as WorkState | null,
      )
    },
  },
  'sessions.setIssueId': {
    target: ownedSession,
    handler: async (input, _principal, deps, writer) => {
      await deps.columns.setIssue(
        writer,
        sessionIdOf(input.sessionId),
        issueIdOrNull(input.issueId),
      )
    },
  },
  'sessions.dismissOffer': {
    target: ownedSession,
    handler: async (input, _principal, deps, writer) => {
      // The stale-stamp case returns false and writes nothing — see the contract:
      // a dismissal names ONE offer, so a click aimed at a replaced offer must not
      // clear the one that replaced it.
      await deps.columns.dismissOffer(
        writer,
        sessionIdOf(input.sessionId),
        str(input.offerCreatedAt),
      )
    },
  },
}

const OWNED_REGISTRATIONS: Record<string, Registration> = {
  ...COLUMN_REGISTRATIONS,
  'sessions.setDraft': {
    target: ownedSession,
    handler: async (input, principal, deps) => {
      const edit = input.edit as { kind: 'replace'; text: string }
      // The op-stream RESERVATION's one enforced rule (see the contract): a stale
      // baseRevision is REJECTED rather than applied, so a second writer's text is
      // never silently overwritten. Absent baseRevision = today's unconditional
      // write, byte-for-byte. The check is the draft row's own (POD-8153): the
      // write reads the stored revision and writes on condition that it held.
      const baseRevision = typeof input.baseRevision === 'number' ? input.baseRevision : undefined
      // `clientId` is what suppresses the echo to the author (see SessionStatePrincipal).
      const stale = await deps.state.setDraft(
        { sessionId: sessionIdOf(input.sessionId), text: edit.text, baseRevision },
        principal.clientId,
      )
      return stale === undefined
        ? undefined
        : { ok: false, reason: 'stale-revision', revision: stale.staleRevision }
    },
  },
}

/** Every command the envelope runs. */
const REGISTRATIONS: Record<string, Registration<SessionStateEnvelopeDeps>> = {
  ...OWNED_REGISTRATIONS,
  ...USER_STATE_REGISTRATIONS,
}

// ---------------------------------------------------------------------------
// The envelope
// ---------------------------------------------------------------------------

export class SessionStateRegistry {
  /**
   * `writer` is what the envelope's handlers write with: it serves the
   * composer's draft over the live stream (POD-6601), so it is the session
   * service's live writer.
   */
  constructor(
    private readonly deps: SessionStateEnvelopeDeps,
    private readonly writer: SessionWriter,
  ) {}

  /** Every migrated command name — what a cutover audit reads. */
  static names(): string[] {
    return Object.keys(REGISTRATIONS)
  }

  /**
   * Run one session-state command through the whole envelope. Never throws for a
   * refusal: see the §3.1.5 note in the file header — a denial and a not-found are
   * the same silent no-op, so a caller cannot tell them apart.
   */
  async execute(
    name: string,
    rawInput: unknown,
    principal: SessionStatePrincipal,
    transport: SessionStateTransport = 'trpc',
  ): Promise<SessionStateResult> {
    const contract = sessionStateCommand(name)
    const registration = REGISTRATIONS[name]
    // Own-prototype lookup only: `REGISTRATIONS['toString']` must not resolve.
    if (!contract || !Object.hasOwn(REGISTRATIONS, name) || !registration) {
      return { outcome: 'not-exposed' }
    }

    // 0. THE WORKSPACE (POD-7483): a caller of another workspace is nobody here,
    //    refused like any denial and logged as the routing defect it is.
    if (!actsInOrReport(principal, this.deps.state.workspaceId, `session-state:${transport}`)) {
      return { outcome: 'denied' }
    }

    // 1. EXPOSURE, before anything reads the input.
    if (!isExposedOn(contract, transport)) return { outcome: 'not-exposed' }

    // 2. INPUT — the contract's schema is the one validation source.
    const parsed = contract.input.safeParse(rawInput)
    if (!parsed.success) return { outcome: 'invalid-input' }
    const input = parsed.data as Record<string, unknown>

    // 3. AUTHORIZATION, live, BEFORE idempotency (see the header: a replay whose
    //    grant was revoked must be rejected, not served from the dedup cache).
    if ((await this.authorizeOrDeny(contract, registration, input, principal)) === DENIED) {
      return { outcome: 'denied' }
    }

    // 4. IDEMPOTENCY + 5. THE HANDLER — the framework's ledger runs the handler at
    //    most once per mutationId and reports which happened. One implementation,
    //    shared with the command plane and the issue registry, and no per-handler
    //    seam to omit it from.
    const mutationId =
      typeof input.mutationId === 'string' ? asMutationId(input.mutationId) : undefined
    const run = async () =>
      await this.deps.mutations.apply(mutationId, name, () =>
        registration.handler(input, principal, this.deps, this.writer),
      )
    // No session is made resident for the command (POD-8153, POD-8156): the per-user rows, the
    // draft and the session's columns are written by row.
    const applied = await run()
    return { outcome: applied.outcome, value: applied.value }
  }

  private async authorizeOrDeny(
    contract: CommandDef,
    registration: Registration<SessionStateEnvelopeDeps>,
    input: Record<string, unknown>,
    principal: SessionStatePrincipal,
  ): Promise<typeof DENIED | 'allow'> {
    const target = await targetFor(contract, registration, input, principal, this.deps)
    if (!target || !contract.policy) return DENIED
    return authorize(principal.capability, contract.policy.action, target) === 'allow'
      ? 'allow'
      : DENIED
  }
}

/**
 * Everything this envelope checks before `authorize`, answering the target it
 * would authorize, or `undefined` to deny. One function for both callers: this
 * envelope, and the sync write entry point's resolver (POD-6350), which runs
 * `authorize` itself.
 */
async function targetFor<D>(
  contract: CommandDef,
  registration: Registration<D>,
  input: Record<string, unknown>,
  principal: SessionStatePrincipal,
  deps: D,
): Promise<AuthTarget | undefined> {
  if (principal.onBehalfOf !== undefined && principal.onBehalfOf !== principal.userId) {
    return undefined
  }
  const policy = contract.policy
  // A contract with no declared policy is refused, not waved through: the
  // default-closed rule applies to policy exactly as it does to exposure.
  if (!policy) return undefined
  const target = await registration.target(input, principal, deps)
  // Target absent = does not exist. Same answer as denied, one code path.
  if (!target) return undefined
  // The self-scoping check, stated positively rather than relying on the target
  // resolver having built the row from the principal: a resolver that ever reads
  // a userId out of the payload would be caught here.
  if (
    policy.scope === 'self' &&
    (target.kind !== 'per-user-row' || target.userId !== principal.userId)
  ) {
    return undefined
  }
  return target
}

/**
 * A SESSION-STATE COMMAND AS THE SYNC WRITE ENTRY POINT RUNS IT (POD-6350).
 *
 * The entry point owns exposure, parsing, `authorize`, dedup and the unit of
 * work; this hands it the two halves that are this family's: the target (every
 * check above except `authorize` itself) and the handler, with the command's
 * session held resident as the envelope holds it. The handler runs WITHOUT this
 * envelope's dedup: the entry point has already deduplicated by the envelope's
 * mutationId, and a second `apply` under the same id would wait on itself.
 */
/** One command of a table as the sync write entry point runs it (see below). */
export interface SessionStateSyncCommand<D> {
  readonly def: CommandDef
  target(
    input: Record<string, unknown>,
    principal: SessionStatePrincipal,
    deps: D,
  ): Promise<AuthTarget | undefined>
  handle(
    input: Record<string, unknown>,
    principal: SessionStatePrincipal,
    deps: D,
    writer: SessionWriter,
  ): Promise<unknown>
}

function commandForSync<D>(
  table: Readonly<Record<string, Registration<D>>>,
  name: string,
): SessionStateSyncCommand<D> | undefined {
  const def = sessionStateCommand(name)
  const registration = Object.hasOwn(table, name) ? table[name] : undefined
  if (!def || !registration) return undefined
  return {
    def,
    target: async (input, principal, deps) =>
      await targetFor(def, registration, input, principal, deps),
    handle: async (input, principal, deps, writer) => {
      return await registration.handler(input, principal, deps, writer)
    },
  }
}

/** A command on an owned session's columns (POD-8156): archive, work state, issue, offer. */
export function sessionColumnCommandForSync(
  name: SessionColumnCommand,
): SessionStateSyncCommand<SessionColumnDeps> {
  const command = commandForSync(COLUMN_REGISTRATIONS, name)
  if (command === undefined) throw new Error(`no session column command named ${name}`)
  return command
}

/** A per-person command (POD-8157): the read mark and the snooze, rows only. */
export function sessionUserStateCommandForSync(
  name: SessionUserStateCommand,
): SessionStateSyncCommand<SessionUserStateDeps> {
  const command = commandForSync(USER_STATE_REGISTRATIONS, name)
  if (command === undefined) throw new Error(`no per-person session command named ${name}`)
  return command
}
