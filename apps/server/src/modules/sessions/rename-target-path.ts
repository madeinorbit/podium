/**
 * `sessions.rename` ON THE TARGET PATH — POD-351's L3 half.
 *
 * This is the composition root's join for the walking skeleton: the L1 contract
 * (`@podium/commands`' `sessionRenameContract`) meets an L3 handler here, because
 * a handler needs services and co-locating one with its contract would make an L1
 * package depend on L3 (POD-311's finding 1).
 *
 * ---------------------------------------------------------------------------
 * WHAT MAKES THIS THE "TARGET" PATH AND THE PRESENCE REGISTRY THE "LEGACY" ONE
 * ---------------------------------------------------------------------------
 *
 * The hand-written `sessions.rename` procedure with its own `withMutation`
 * wrapper is GONE — POD-380 deleted it along with ten siblings. So the honest
 * pairing for this issue's shadow comparison is not "new versus the original
 * procedure" but:
 *
 *   LEGACY  `SessionStateRegistry.execute('sessions.rename', …)` — POD-380's
 *           envelope, driven by `@podium/protocol`'s presence `CommandDef`, with
 *           a `SessionStatePrincipal`, returning `undefined` on success.
 *   TARGET  this module — driven by `@podium/commands`' full ADR 3 contract, with
 *           the real `CommandPrincipal` (delegation chain resolved live),
 *           returning the contract's `SessionRenameOutcome` union.
 *
 * They are genuinely different code over the same services, which is what makes
 * `rename-shadow.test.ts` a comparison rather than a tautology.
 *
 * ---------------------------------------------------------------------------
 * THE ENVELOPE ORDER IS POD-380'S, AND IT IS NOT REDECIDED HERE
 * ---------------------------------------------------------------------------
 *
 * exposure → parse → AUTHORIZE → idempotency → handler.
 *
 * Authorization precedes idempotency deliberately: a replay of a write whose
 * grant has since been revoked must be REJECTED, not served from the dedup cache
 * (ADR 3 D8). The reverse order would let the cache launder a write the principal
 * may no longer make — and the offline drain is exactly where a replay meets a
 * changed world, so this is the order the skeleton's offline case depends on.
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS PATH ADDS THAT THE LEGACY ONE CANNOT EXPRESS
 * ---------------------------------------------------------------------------
 *
 * 1. THE DELEGATION CHAIN, resolved LIVE (readiness §3.1.3 A1, ADR 3 D16). An
 *    agent's effective rights are its own scope INTERSECTED with its delegating
 *    human's CURRENT rights. The legacy `SessionStatePrincipal` carries a `userId`
 *    and cannot express the intersection at all, so "revoke the human and the
 *    agent loses it" is not a question it can be asked.
 * 2. THE OUTCOME. Legacy rename returns `undefined` for both "renamed" and
 *    "refused because a human named it" — the refusal is reachable only through
 *    `setAgentName`'s separate return, which the tRPC procedure discards. The
 *    contract's union carries accept-versus-reject-with-reason to the caller and
 *    into the outbox's dead-letter surface.
 *
 * NO CAPABILITY IS EVER STORED. Rights are resolved from the principal at each
 * call; there is nowhere in this module to put a snapshot, which is ADR 3 D16
 * held structurally rather than remembered.
 */

import {
  type SessionRenameInput,
  type SessionRenameOutcome,
  sessionRenameContract,
} from '@podium/commands'
import {
  type AuthTarget,
  authorize,
  type MutationId,
  type SessionId,
  type UserId,
} from '@podium/model'
import type { MutationLedgerPort } from '@podium/sync'
import { TRPCError } from '@trpc/server'
import type { ApiServices } from '../../api-services'
import type { CommandPrincipal } from '../../command-principal'
import { onBehalfOfUser } from '../../command-principal'
import { mayReachPrivate } from '../../issue-authz'
import { SyncWriteRefused } from '../sync-write/entry'
import type { SyncWriteRegistry } from '../sync-write/registry'
import { nameByAgent } from './naming'
import type { SessionWriter } from './session-lifecycle-types'

/** The transports this command may arrive on. Checked against the CONTRACT's
 *  declared exposure, never against a local allowlist that could drift from it. */
export type RenameTransport = 'trpc' | 'outbox' | 'cli' | 'mcp' | 'relay' | 'peer'

/**
 * The services the handler needs: the session's row, read for its owner, and the row
 * statements that write the name (POD-8186). No session object: any process serves it.
 */
export type RenameServices = Pick<ApiServices, 'sessionRows' | 'sessionRecords'>

export interface RenameTargetDeps {
  sessions: RenameServices
  /**
   * THE composition root's mutation ledger (POD-382), not a second dedup table.
   *
   * This path originally reached `store.sync.getAppliedMutation` /
   * `recordAppliedMutation` directly. Integration landed one `MutationLedger`
   * owning idempotency for every family, so reaching past it would have been a
   * second implementation of the one thing framework idempotency exists to make
   * unforgettable — and the two could disagree about whether a replay had been
   * seen. The ORDER is unchanged and is what matters here: authorization runs
   * BEFORE this is consulted.
   */
  mutations: MutationLedgerPort
}

/**
 * The envelope's verdict. `denied` carries NO reason and NO detail, and that is
 * the §3.1.5 consistent-error rule rather than laziness: an invisible target and
 * a nonexistent id must be indistinguishable, or the command becomes an existence
 * oracle a caller could use to enumerate other people's session ids.
 *
 * Note the asymmetry with `applied`+`{ok:false}`: a REJECTION is a policy outcome
 * about a session the principal was already authorized to write (SP-eb60's
 * arbitration), so it may carry a reason. A DENIAL is an authorization outcome and
 * may not. Collapsing the two would leak exactly what the rule protects.
 */
export type RenameDispatch =
  | { readonly outcome: 'applied'; readonly result: SessionRenameOutcome }
  | { readonly outcome: 'replayed'; readonly result: SessionRenameOutcome }
  | { readonly outcome: 'denied' }
  | { readonly outcome: 'not-exposed' }
  | { readonly outcome: 'invalid-input' }

/** The one silent refusal, built once so denial and not-found cannot diverge. */
const DENIED: RenameDispatch = { outcome: 'denied' }

/**
 * Resolve the authorization target from the STORE — owner and grants, read live,
 * never from payload (ADR 3 D7) and never cached (ADR 3 D8).
 *
 * An unknown session returns `undefined`, which the caller treats EXACTLY as a
 * denial. That equivalence is one code path rather than two branches a later edit
 * could pull apart, and it is what makes today's not-found behaviour and
 * tomorrow's invisible-session behaviour the same observable answer.
 */
export async function ownedTarget(
  deps: Pick<RenameTargetDeps, 'sessions'>,
  sessionId: SessionId,
): Promise<AuthTarget | undefined> {
  const owner = (await deps.sessions.sessionRecords.ownershipOf(sessionId, 'rename'))?.ownerUserId
  if (owner === undefined) return undefined
  // Private class (design §4.1, POD-6283): owner only, admin scope included.
  return { kind: 'private', id: sessionId, owner }
}

/**
 * THE LIVE DELEGATION-CHAIN INTERSECTION (readiness §3.1.3 A1, ADR 3 D16.2).
 *
 * An agent's effective rights are its own scope INTERSECTED with its delegating
 * human's CURRENT rights. Both halves are evaluated HERE, at apply time, against
 * the target's current owner and grants:
 *
 *   - the AGENT's own capability must permit the write, and
 *   - the HUMAN at the root of the chain must still hold the session.
 *
 * Why the second check cannot be skipped: without it, revoking a person leaves
 * their unattended agents writing with rights that person no longer holds — a
 * privilege leak with no cleanup trigger, in a system where agents run for hours
 * unsupervised. With it, "revoke the human" transitively disables their agents
 * and there is no reaper to forget to write.
 *
 * Why this is not a snapshot: nothing here is stored. The chain is walked at
 * resolution (`resolvePrincipal`) and the rights are read at THIS call, so there
 * is nothing to invalidate because there is nothing cached. That is what makes
 * the offline case work — a drain hours later re-runs exactly this function
 * against the world as it is then.
 */
export function mayWrite(principal: CommandPrincipal, target: AuthTarget): boolean {
  // A system principal (steward, expiry, boot reconcile) may act across owners but
  // never AS a person (§3.1.6 S5). It has no human, so there is no intersection to
  // evaluate — and no rename command routes to one today.
  if (principal.kind === 'system') return false

  if (authorize(principal.capability, 'write', target) !== 'allow') return false
  if (principal.kind === 'user') return true

  // The agent half: the CEILING. The human at the root of the chain must still be
  // able to reach this row, evaluated against the row's CURRENT owner and grants.
  const human = onBehalfOfUser(principal)
  if (human === null) return false
  return holdsTarget(human, target)
}

/**
 * THE TWO CONSTANTS ARE NOW ONE, AND THE BRIDGE THAT SPANNED THEM IS GONE
 * (POD-1172, closed by POD-1075).
 *
 * This is where a `samePrincipal` bridge used to live. `SOLE_USER_ID`
 * (`'user:sole'`, what `SessionLifecycle.sessionOwner` stamps as every session's
 * owner) and `INSTANCE_OWNER` (`'instance-owner'`, what `resolvePrincipal`
 * minted as every human's `UserId`) both named the instance's one pre-accounts
 * human and DISAGREED. Each was internally consistent, so nothing ever put one
 * beside the other until the delegation ceiling below needed BOTH — where,
 * unreconciled, the intersection denied every agent write. It failed closed, so
 * a liveness defect rather than a leak, but it would have surfaced as "agents
 * inexplicably cannot rename".
 *
 * The bridge was deliberately ONE named place rather than an inline `||`, with a
 * tripwire asserting the constants still differed, so that whoever reconciled
 * them would be told to delete it. POD-1075's `firstAdminMemberId()` is that
 * reconciliation — `'user:sole'` won, because it is the value the POD-380
 * migration already wrote into the database — and the comparison below has
 * collapsed to the plain equality it always should have been. The tripwire in
 * `rename-shadow.test.ts` went with it.
 */

/** Does this human currently own, or hold a grant on, the target? Read live. */
function holdsTarget(human: UserId, target: AuthTarget): boolean {
  if (target.kind !== 'private') return false
  // The private class: the session's own owner, nobody else (POD-6283).
  return mayReachPrivate(human, target)
}

/**
 * Run `sessions.rename` through the target path.
 *
 * `transport` is checked against the CONTRACT's exposure, so "which transports
 * serve this command" stays a contract fact. `outbox` is the offline drain, and
 * it reaches this same function — which is the point: a queued write is
 * re-authorized by the identical code that authorized the online one, rather than
 * by a replay path with its own weaker checks.
 */
export async function renameOnTargetPath(
  deps: RenameTargetDeps,
  writer: SessionWriter,
  rawInput: unknown,
  principal: CommandPrincipal,
  transport: RenameTransport = 'trpc',
): Promise<RenameDispatch> {
  // 1. EXPOSURE, before anything reads the input (ADR 3 D3, default-closed).
  if (!sessionRenameContract.exposure.includes(transport as never)) {
    return { outcome: 'not-exposed' }
  }

  // 2. INPUT — the contract's schema is the one validation source. Identity keys
  //    a caller may have put on the wire are stripped here and are inert.
  const parsed = sessionRenameContract.input.safeParse(rawInput)
  if (!parsed.success) return { outcome: 'invalid-input' }
  const input = parsed.data as SessionRenameInput & { mutationId?: MutationId }

  // 3. AUTHORIZATION — LIVE, over the delegation chain, BEFORE idempotency.
  const target = await ownedTarget(deps, input.sessionId)
  if (target === undefined) return DENIED
  if (!mayWrite(principal, target)) return DENIED

  // 4. IDEMPOTENCY + 5. THE HANDLER — through the shared ledger, which dedupes and
  //    records in one call. Reached only AFTER authorization, so a replay whose
  //    grant was revoked is refused above rather than served from the cache
  //    (ADR 3 D8). That ordering is the property `rename-offline.test.ts` pins and
  //    a mutant reversing it kills.
  const applied = await deps.mutations.apply(input.mutationId, sessionRenameContract.name, () =>
    applyRename(deps, writer, input, principal),
  )
  return applied.outcome === 'replayed'
    ? { outcome: 'replayed', result: applied.value }
    : { outcome: 'applied', result: applied.value }
}

/**
 * The write itself, and the WRITER-ARBITRATION branch.
 *
 * `nameSource` is decided from the ON-BEHALF-OF structure of the principal, not
 * from which transport was used and never from payload: an agent acting for a
 * human still writes an agent-sourced name, because SP-eb60's precedence rule
 * protects the HUMAN's choice and an agent's pick is not the human's just because
 * it was delegated.
 *
 * BY ROW (POD-8186): each branch is one statement on the session's row
 * (`SessionRows`), in the command's own transaction, with no session object and
 * no lease. The precedence rule is the agent statement's condition, so two
 * processes cannot both read "not user-named" and then write. A machine process
 * that holds the session learns the name through its follower (POD-8153).
 */
export async function applyRename(
  deps: Pick<RenameTargetDeps, 'sessions'>,
  /** The writer of the command that asked (ADR 12 D9, POD-6601). */
  writer: SessionWriter,
  input: SessionRenameInput,
  principal: CommandPrincipal,
): Promise<SessionRenameOutcome> {
  if (principal.kind === 'user') {
    const saved = (
      await writer.commit({
        write: async (scope) =>
          await deps.sessions.sessionRows.rename(scope, input.sessionId, { name: input.name }),
      })
    ).result
    if (saved === 'absent') return { ok: false, reason: 'session not found' }
    return { ok: true, name: saved.name, nameSource: 'user' }
  }

  // Non-human actor: the agent-naming path, which enforces the precedence rule and
  // REFUSES a user-set name instead of overwriting it.
  const result = await nameByAgent(deps.sessions.sessionRows, writer, {
    sessionId: input.sessionId,
    name: input.name,
  })
  if (result.ok) return { ok: true, name: result.name, nameSource: 'agent' }
  return {
    ok: false,
    reason: result.reason,
    ...(result.name === undefined ? {} : { name: result.name }),
  }
}

/**
 * `sessions.rename` ON THE SYNC WRITE ENTRY POINT (POD-6350; by row since POD-8186): the
 * owned target and the live delegation ceiling, read from the row; a rename the precedence rule
 * refuses (SP-eb60) is a definitive `conflict`. Registered by the api services
 * (`api-services.ts`), so every process serves it with the same services.
 */
export function registerRename(registry: SyncWriteRegistry, services: RenameServices): void {
  const deps = { sessions: services }
  registry.register({
    contract: sessionRenameContract,
    target: async (input, { principal }) => {
      const target = await ownedTarget(deps, (input as SessionRenameInput).sessionId)
      // The live delegation ceiling: an agent's human must still hold the
      // session. `authorize` alone cannot ask that.
      return target !== undefined && mayWrite(principal, target) ? target : undefined
    },
    handle: async (ctx, input) => {
      const outcome = await applyRename(
        deps,
        ctx.ledger,
        input as SessionRenameInput,
        ctx.principal,
      )
      if (!outcome.ok) {
        throw new SyncWriteRefused(
          { kind: 'conflict' },
          { cause: new TRPCError({ code: 'CONFLICT', message: outcome.reason }) },
        )
      }
      return outcome
    },
  })
}
