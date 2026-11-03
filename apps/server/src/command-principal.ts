/**
 * THE command principal — `(user, device, capability)` resolved from the
 * authenticated transport, with an agent's delegation chain walked LIVE
 * (ADR 3 D7, ADR 3 Amendment 1 D14/D16, docs/multi-user-readiness.md §3.1.3).
 *
 * ---------------------------------------------------------------------------
 * WHY THIS EXISTS NOW, BEFORE ACCOUNTS DO
 * ---------------------------------------------------------------------------
 *
 * POD-1075 has landed the `User` aggregate, the `users` table and the per-user
 * `client_sessions` column, so a person is now a real row. What has NOT changed
 * is the AUTHENTICATOR: `packages/runtime/src/auth-store.ts` is still one
 * password per instance, so every authenticated human still resolves to the SAME
 * person — the first admin. Per-user credentials and login are Phase 3
 * (POD-315), and until they land, `resolvePrincipal` returning one identity is
 * the honest answer rather than a placeholder.
 *
 * That is precisely why the resolution has to be a PORT rather than a constant.
 * ADR 3 Amendment 1's rejected-alternatives table says it directly: keeping
 * `OPERATOR` (role `admin`, scope `all`) as the tRPC principal and adding users
 * later means "every ownership check would be dead code on the one transport
 * humans actually use, so nothing would be tested until the flip". A port with a
 * single-user default is the same behaviour today and a POLICY CHANGE — not a
 * second migration — when accounts arrive.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS IS NOT `@podium/protocol`'s `Principal`, THOUGH IT LOOKS LIKE ONE
 * ---------------------------------------------------------------------------
 *
 * `planes/principal.ts` declares `UserPrincipal` / `AgentPrincipal` / … with
 * nearly these arms, and the next reader will reasonably suspect a fork. It is
 * not one, and the difference is a single field carrying the whole distinction:
 * there, `capability` is a `CapabilityRef` — an OPAQUE server-minted reference
 * the ports may carry and must never inspect, because "a port that could read a
 * scope out of it would be a port that could evaluate policy". Here it is the
 * live `Capability`, role and scope included, because THIS is the layer ADR 3 D8
 * charges with evaluating policy at every apply.
 *
 * Two types, one vocabulary, opposite obligations: the ports must not look, and
 * the command layer must. Collapsing them would either blind this module or hand
 * the transport ports a policy engine. Same-shaped is not same-fact.
 *
 * ---------------------------------------------------------------------------
 * WHAT IS DELIBERATELY NOT HERE
 * ---------------------------------------------------------------------------
 *
 * No stored capability, no serialized rights, no "allow" bit. ADR 9 D5 A1 and
 * ADR 3 D16: effective rights are the agent's own scope INTERSECTED with its
 * human's CURRENT rights, resolved at every apply. A snapshot leaves an
 * unattended agent running with rights its human no longer holds, and nothing in
 * the system knows the copy exists. `packages/model`'s
 * `annotations/capability-snapshot.ts` enforces the same rule over schemas; this
 * module is the runtime half, and the shape below is a resolution INPUT, never a
 * cached decision.
 */

import type { AssistantConnectionId, Capability, IssueId, SessionId, UserRole } from '@podium/model'
import {
  type AgentIdentityId,
  asAgentIdentityId,
  firstAdminMemberId,
  spawnedByTag,
  type UserId,
} from '@podium/model'
import type { Principal } from '@podium/protocol'

/**
 * THE INSTANCE'S FIRST ADMIN — re-exported from `@podium/model`, which is its
 * single home.
 *
 * This module used to declare `INSTANCE_OWNER = 'instance-owner'` here, with a
 * promise attached: *"when that table lands, this constant is replaced by a
 * lookup and every call site below is unchanged."* POD-1075 landed the table and
 * kept half of it — the constant became `FIRST_ADMIN_USER_ID`, still a constant,
 * just one spelled `'user:sole'` because that is what the POD-380 migration had
 * already written into every pin, snooze and saved tab order.
 *
 * A2 keeps the other half. `firstAdminMemberId()` is a LOOKUP now — the earliest
 * admin member of this instance, resolved from the database when the store opens
 * and read from there — because the migration gives that member an ordinary
 * `mem_` id minted per installation, so no build can name it. The call sites
 * below are, as promised, unchanged apart from the parentheses.
 *
 * NOT a "default identity" — ADR 3 Amendment 1 D14's rule that there is no
 * default identity is about a principal being SYNTHESIZED for an unauthenticated
 * caller, and nothing here does that: an unauthenticated request never reaches a
 * resolver at all. This is the instance's own first admin, a row in `users` with
 * `role = 'admin'`, and asking for it before any instance is open throws rather
 * than inventing one.
 */
export { firstAdminMemberId }

/** A person acting directly (tRPC cookie, local CLI, in-process MCP). */
export interface UserCommandPrincipal {
  readonly kind: 'user'
  readonly user: UserId
  readonly capability: Capability
  /** The person's own path run for them by this ASSISTANT CONNECTION (POD-6337):
   *  set only by the steering port (assistant-mcp/steering.ts). Mail stamps it
   *  as the row's delegation ref, so delivery re-runs the connection's live
   *  checks before typing a queued message. The authority stays the person's. */
  readonly via?: AssistantConnectionId
}

/**
 * An agent session acting FOR exactly one human.
 *
 * `onBehalfOf` is resolved from the delegation record — never from payload,
 * where identity is inert (D7.1, strengthened by D14.3). `chain` is the
 * agent-session ancestry from this agent up to the root agent, nearest first; it
 * exists so the intersection of D16.2 is evaluated over the WHOLE chain rather
 * than over the leaf alone.
 */
export interface AgentCommandPrincipal {
  readonly kind: 'agent'
  readonly agentSessionId: SessionId
  readonly onBehalfOf: UserId
  readonly capability: Capability
  readonly chain: readonly SessionId[]
}

/**
 * An in-process job (steward, expiry, boot reconcile). ADR 3 Amendment 1 D21: it
 * may read across owners, but it has NO human and must never be assigned one,
 * and it is unreachable from every transport.
 */
export interface SystemCommandPrincipal {
  readonly kind: 'system'
  readonly job: string
}

/**
 * An outside assistant acting through its ASSISTANT CONNECTION (POD-6313,
 * design §2.1) for exactly one member.
 *
 * ADR 9's agent shape, keyed by the connection rather than by a session: the
 * actor is `connection:<id>`, `onBehalfOf` is the connection's member, and
 * `capability` is the connection's OWN scope — role `worker`, `subtree` rooted
 * at its home issue. `memberCapability` is the member's capability as resolved
 * from the live account row AT THIS CALL; a command must pass both (the
 * intersection of ADR 9 D5 A1). Neither is stored: the connection service
 * mints this principal per request (`resolvePrincipal`), so a disabled member
 * or a revoked connection takes effect on the next call.
 *
 * Unlike an agent session, a connection is bounded to its subtree for READS
 * too and can never confirm `--outside-scope`: the D20.2 reason agents read
 * outside their subtree (an agent addresses whatever its human can see) does
 * not carry over to an assistant outside Podium. `guardConnectionCommand` in
 * `modules/assistant-connections/guard.ts` enforces it.
 */
export interface ConnectionCommandPrincipal {
  readonly kind: 'connection'
  readonly connectionId: AssistantConnectionId
  readonly onBehalfOf: UserId
  readonly capability: Capability
  readonly memberCapability: Capability
  readonly homeIssueId: IssueId
  /** Repo allowlist; `null` = no narrowing beyond the member's own rights. */
  readonly repos: readonly string[] | null
  /** Profile a task starts with; `null` = the member's default. */
  readonly agentProfileId: string | null
}

export type CommandPrincipal =
  | UserCommandPrincipal
  | AgentCommandPrincipal
  | ConnectionCommandPrincipal
  | SystemCommandPrincipal

/** Mint the live human principal from the authenticated account row. */
export function userCommandPrincipal(user: UserId, role: UserRole): UserCommandPrincipal {
  return {
    kind: 'user',
    user,
    capability: {
      role: role === 'admin' ? 'admin' : 'worker',
      scope: role === 'admin' ? { kind: 'all' } : { kind: 'owned', userId: user },
      actorUser: user,
      onBehalfOf: user,
    },
  }
}

/** The human behind a principal, or `null` where there deliberately is none. */
export function onBehalfOfUser(principal: CommandPrincipal): UserId | null {
  switch (principal.kind) {
    case 'user':
      return principal.user
    case 'agent':
    case 'connection':
      return principal.onBehalfOf
    case 'system':
      // Representable "none", never defaulted to an operator or to a row's
      // owner (ADR 3 Amendment 1 D17.5 / D21.2).
      return null
  }
}

/**
 * ADR 3 D17's attribution PAIR for this principal: which agent acted, and which
 * human it acted for. Both halves come from here — i.e. from the transport —
 * so no handler is ever tempted to read either from its input.
 */
export interface CommandAttribution {
  /** The actor half. `session:<id>` for an agent, matching today's `spawnedBy`
   *  vocabulary; `connection:<id>` for an assistant connection; `system:<job>`
   *  for a system job; the user id for a human. */
  readonly actor: string
  readonly onBehalfOf: UserId | null
}

export function attributionOf(principal: CommandPrincipal): CommandAttribution {
  switch (principal.kind) {
    case 'user':
      return { actor: principal.user, onBehalfOf: principal.user }
    case 'agent':
      return { actor: `session:${principal.agentSessionId}`, onBehalfOf: principal.onBehalfOf }
    case 'connection':
      return { actor: connectionActor(principal.connectionId), onBehalfOf: principal.onBehalfOf }
    case 'system':
      return { actor: `system:${principal.job}`, onBehalfOf: null }
  }
}

/** The actor string of an assistant connection: the same spelling as its
 *  `spawnedBy` tag, so attribution and spawn provenance name it one way. */
export function connectionActor(id: AssistantConnectionId): string {
  return spawnedByTag({ kind: 'connection', id })
}

/** ADR 9's `agentIdentity` for a connection: `connection:<id>`, the value an
 *  `ActorRef` of kind `agent` carries when the agent is a connection. */
export function connectionAgentIdentity(id: AssistantConnectionId): AgentIdentityId {
  return asAgentIdentityId(connectionActor(id))
}

/**
 * What the resolver needs to know about the world. Both members are read LIVE at
 * every resolution, which is the whole mechanism of D16: there is nothing to
 * invalidate because there is nothing cached.
 */
export interface DelegationIndex {
  /** The session that spawned this one, if it was spawned by another session.
   *  Read with `spawnedByParentSessionId` — the one reader of the `spawnedBy`
   *  tag (POD-1133); nothing here matches the string itself. */
  parentSessionOf(sessionId: SessionId): SessionId | undefined
  /** The human a root agent session was spawned for. Absent ⇒ the instance's
   *  one account, which is the only answer available before POD-1075. */
  onBehalfOfFor?(sessionId: SessionId): UserId | undefined
}

/** Chain depth ceiling. A cycle in `spawnedBy` would otherwise hang the resolve;
 *  this is a fail-loud bound, not a policy about how deep agents may nest. */
const MAX_CHAIN_DEPTH = 64

/**
 * Resolve the transport principal for a call that arrived with `capability`.
 *
 * Today's two shapes map exactly onto D14's table: a capability with an
 * `actorSessionId` is the daemon-authenticated relay path (an agent), and one
 * without is the cookie/in-process operator channel (a human). Neither reads
 * anything from payload.
 */
export interface AsyncDelegationIndex {
  parentSessionOf(sessionId: SessionId): SessionId | undefined | Promise<SessionId | undefined>
  onBehalfOfFor?(sessionId: SessionId): UserId | undefined | Promise<UserId | undefined>
}

/** Resolve a principal where the live delegation index reads durable async state. */
export async function resolvePrincipalAsync(
  capability: Capability,
  delegations: AsyncDelegationIndex,
): Promise<CommandPrincipal> {
  const actorSessionId = capability.actorSessionId
  if (actorSessionId === undefined) {
    const user = capability.onBehalfOf
    if (user === undefined || capability.actorUser !== user) {
      throw new Error('human capability has no authenticated user attribution')
    }
    return { kind: 'user', user, capability }
  }
  const chain: SessionId[] = []
  let cursor = await delegations.parentSessionOf(actorSessionId)
  while (cursor !== undefined && chain.length < MAX_CHAIN_DEPTH) {
    if (cursor === actorSessionId || chain.includes(cursor)) break
    chain.push(cursor)
    cursor = await delegations.parentSessionOf(cursor)
  }
  const root: SessionId = chain[chain.length - 1] ?? actorSessionId
  const onBehalfOf = (await delegations.onBehalfOfFor?.(root)) ?? capability.onBehalfOf
  if (onBehalfOf === undefined) {
    throw new Error(`agent capability has no delegation owner: ${actorSessionId}`)
  }
  return { kind: 'agent', agentSessionId: actorSessionId, onBehalfOf, capability, chain }
}

export function resolvePrincipal(
  capability: Capability,
  delegations: DelegationIndex,
): CommandPrincipal {
  const actorSessionId = capability.actorSessionId
  if (actorSessionId === undefined) {
    const user = capability.onBehalfOf
    if (user === undefined || capability.actorUser !== user) {
      throw new Error('human capability has no authenticated user attribution')
    }
    return { kind: 'user', user, capability }
  }
  const chain: SessionId[] = []
  let cursor: SessionId | undefined = delegations.parentSessionOf(actorSessionId)
  while (cursor !== undefined && chain.length < MAX_CHAIN_DEPTH) {
    if (cursor === actorSessionId || chain.includes(cursor)) break
    chain.push(cursor)
    cursor = delegations.parentSessionOf(cursor)
  }
  // D16.2: exactly ONE human, at the ROOT of the chain. Reading it off the leaf
  // would let a sub-agent carry a delegator its parent does not have.
  const root: SessionId = chain[chain.length - 1] ?? actorSessionId
  const onBehalfOf = delegations.onBehalfOfFor?.(root) ?? capability.onBehalfOf
  if (onBehalfOf === undefined) {
    throw new Error(`agent capability has no delegation owner: ${actorSessionId}`)
  }
  return { kind: 'agent', agentSessionId: actorSessionId, onBehalfOf, capability, chain }
}

/** A system principal. Constructed in-process only — it has no transport row. */
export function systemPrincipal(job: string): SystemCommandPrincipal {
  return { kind: 'system', job }
}
