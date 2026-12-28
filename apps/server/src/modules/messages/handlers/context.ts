import { commandAccess } from '../../issues/command-ctx'
/**
 * The L3 handler context for the agent-mail contracts (POD-728).
 *
 * ADR 3 D1's split: the CONTRACT is L1 data in `@podium/commands`; the HANDLER
 * is here, with the feature, where it may call `IssueService`,
 * `MessageDeliveryService` and the spawn seam. This module holds what all six
 * handlers share — the authz arithmetic, the mailbox principals, and the wire
 * projection — so there is exactly ONE authz path rather than one per transport
 * and one per command.
 *
 * The two structural properties this migration must not weaken:
 *
 *  - Validation and authz stay shared VERBATIM with the daemon relay arm. Both
 *    the relay and the tRPC router reach the same `MailAccess`; neither has a
 *    copy.
 *  - Sender identity is stamped from the capability. `senderFromCapability` is
 *    the single site, and there is no path by which client input contributes a
 *    sender field (ADR 3 D7, the mailIdentity pattern). Under multi-user this
 *    now stamps BOTH halves of the attribution pair (§3.1.3 A3) — the actor from
 *    `Capability.actorSessionId`, the on-behalf-of human from the resolved
 *    delegation — and neither half is reachable from payload.
 */

import {
  type AddressResolution,
  type HumanCeiling,
  type PlacementDecision,
  placementDecision,
  resolveAddress,
  SINGLE_USER_CEILING,
} from '@podium/commands'
import {
  asIssueId,
  asSessionId,
  type IssueId,
  isAdminPersonCapability,
  isPersonCapability,
  isSpawnedBy,
  type MachineId,
  type SessionId,
  type UserId,
} from '@podium/model'
import type { LedgerWriter } from '@podium/sync'
import { type CommandPrincipal, onBehalfOfUser } from '../../../command-principal'
import { type Capability, checkIssueAccess, mayReachPrivate } from '../../../issue-authz'
import { failureNoticeId } from '../../../message-ids'
import type { MessageRow } from '../../../store'
import { withReadScope } from '../../../store/executor/read-scope'
import type { MessageGateDeps, MessageWire } from '../gate'
import { MailRefusal } from '../refusal'
import type { MessageDeliveryDeps } from '../service'

/** Wake-path placement port — see {@link MessageDeliveryDeps.placementAtWake}. */
export type WakePlacementPort = NonNullable<MessageDeliveryDeps['placementAtWake']>

/** The signed-in PERSON behind a mail caller: a user principal with a
 *  person's scope (`owned`, admins included since POD-6288; a legacy `all`
 *  still parses as one). Undefined for an agent, and for a capability scoped
 *  to nothing, which has no mailbox. */
export function personOf(caller: MailCaller): UserId | undefined {
  const scope = caller.capability.scope.kind
  return caller.principal.kind === 'user' && (scope === 'all' || scope === 'owned')
    ? caller.principal.user
    : undefined
}

export interface MailCaller {
  capability: Capability
  principal: CommandPrincipal
  overrideScope?: boolean
}

/**
 * Whether the effective principal may `use` a machine, and whether the machine
 * is reachable — readiness §3.1.4 M1/M5/M6. A PORT: the answer comes from the
 * machine ownership + grant tables (POD-1079), resolved against the EFFECTIVE
 * principal (the agent's scope intersected with its human's current rights), not
 * from a separate fleet ACL.
 */
export interface MachineAccess {
  mayUse(machineId: MachineId): boolean
  isReachable(machineId: MachineId): boolean
}

/**
 * Machine access as it stands until POD-1079 lands the grant model.
 *
 * The honest statement of today's fact, in the same shape as
 * `SINGLE_USER_CEILING`: one human owns every paired machine, so `use` is held
 * on all of them, and reachability is not yet observable from this seam so a
 * machine is assumed reachable and the spawn's own failure reports otherwise.
 *
 * EXPIRES WHEN: POD-1079 lands machine ownership and grants. The composition root
 * then resolves this against the effective principal and this constant is
 * DELETED — not reconfigured. A code-execution boundary that can be widened by
 * configuration is one that can be widened by accident (readiness §3.1.4 M2).
 */
export const SINGLE_USER_MACHINE_ACCESS: MachineAccess = {
  mayUse: () => true,
  isReachable: () => true,
}

/**
 * THE OTHER HALF OF THE CEILING, and it must be wired from the SAME object.
 *
 * `MailAccess` applies the ceiling when an address is RESOLVED. That closes the
 * ordinary case, but not the collision case: a caller who supplies the literal
 * internal id of an issue beyond its human's visibility gets an address that
 * looks unresolvable to the gate and resolvable to the delivery path. The
 * apply-time port is what closes it, at both sites that could act on the row
 * (the legacy mirror write and every delivery attempt).
 *
 * So a composition root that hands a real ceiling to `MessageGate` must hand
 * THIS to `MessageDeliveryService`, built from the same object. Two ceilings
 * that could disagree is the defect; one object read twice is the fix.
 *
 * The refusal reason is byte-identical to the one an id that does not exist
 * produces, so the queue cannot be read as an existence oracle one step removed
 * (ADR 3 Amendment 1 D20.2).
 */
export type ApplyCeilingPort = NonNullable<MessageDeliveryDeps['authorizeAtApply']> & {
  /** The object this port was built from. Read by {@link MessageGate}'s boot
   *  check — the reason the port is tagged rather than anonymous. */
  readonly ceiling?: HumanCeiling
}

export const applyAuthFromCeiling = (ceiling: HumanCeiling): ApplyCeilingPort =>
  Object.assign(
    // ASYNC because `canSee` is: `authorizeAtApply` already declares a
    // `Promise` return and both of its consumers (`MessageDeliveryService`'s
    // applyAuth and `QueuedMessageApply.authorize`) await it, so awaiting the
    // ceiling here yields where the callers already yield. It is not a widening
    // of this port and it does not put a promise in a boolean position — the
    // reason the refusal below was unreachable when this callback was sync.
    async (message: Parameters<NonNullable<MessageDeliveryDeps['authorizeAtApply']>>[0]) => {
      if (message.toKind !== 'issue' || !message.toId) return { ok: true } as const
      if (await ceiling.canSee({ kind: 'issue', id: message.toId })) return { ok: true } as const
      return { ok: false, reason: 'issue no longer exists' } as const
    },
    { ceiling },
  )

/**
 * BOTH HALVES OF THE CEILING, FROM ONE OBJECT — POD-728's review request, made
 * structural by POD-729 rather than left as a comment at the site.
 *
 * A composition root calls this ONCE and hands `gateOptions` to `MessageGate`
 * and `authorizeAtApply` to `MessageDeliveryService`. It cannot hand out two
 * different ceilings by accident, because there is only one object to hand out;
 * and `MessageGate`'s constructor refuses at BOOT if what the delivery service
 * carries is not the very object it was given (see its ceiling check). That is
 * the difference between "documented" and "enforced": the failure mode this
 * closes — a gate that refuses an address while the delivery path still accepts
 * it — is silent, so it had to fail loudly somewhere, and boot is the only place
 * where failing loudly costs nobody a message.
 *
 * POD-1193 adds the wake-path machine half from the SAME `policyFor`:
 * `placementAtWake` re-resolves the sender and calls `placementDecision` against
 * that principal's machines. spawnAgent still reads machines via the gate's
 * MailAccess (M5, distinguishable); the delivery wake path collapses the two
 * non-allowed outcomes (D20.2) inside MessageDeliveryService.
 */
export interface PrincipalMailPolicy {
  principalForCapability(capability: Capability): CommandPrincipal | Promise<CommandPrincipal>
  principalForMessage(
    message: MessageRow,
  ): CommandPrincipal | undefined | Promise<CommandPrincipal | undefined>
  policyFor(
    principal: CommandPrincipal,
  ):
    | { ceiling: HumanCeiling; machines: MachineAccess }
    | Promise<{ ceiling: HumanCeiling; machines: MachineAccess }>
  /** The ceiling half of `policyFor` alone, for the apply-time check, which
   *  asks nothing of machines: without it that check builds the machine half
   *  too, a fleet ownership read per queued row (POD-6229). */
  ceilingFor?(principal: CommandPrincipal): HumanCeiling | Promise<HumanCeiling>
  /**
   * THE CONNECTION A ROW WAS SENT THROUGH, CHECKED AT EVERY APPLY (POD-9278), whatever the row
   * addresses and before its person's ceiling: an assistant's reply waits for the agent's next
   * turn, and its person may revoke the assistant meanwhile. `undefined`: the row names none.
   */
  connectionAtApply?(
    message: MessageRow,
  ): Promise<{ ok: true } | { ok: false; reason: string } | undefined>
}

/** What {@link principalMailPolicy} gives the message gate and the delivery. */
export interface PrincipalMailPolicyPorts {
  authorizeAtApply: ApplyCeilingPort
  placementAtWake: WakePlacementPort
  gateOptions: {
    principalForCapability(capability: Capability): CommandPrincipal | Promise<CommandPrincipal>
    policyFor(
      principal: CommandPrincipal,
    ):
      | { ceiling: HumanCeiling; machines: MachineAccess }
      | Promise<{ ceiling: HumanCeiling; machines: MachineAccess }>
  }
}

export function principalMailPolicy(opts: PrincipalMailPolicy): PrincipalMailPolicyPorts {
  const authorizeAtApply = Object.assign(
    async (message: MessageRow) => {
      const connection = await opts.connectionAtApply?.(message)
      if (connection?.ok === false) return connection
      if (message.toKind !== 'issue' || !message.toId) return { ok: true } as const
      const principal = await opts.principalForMessage(message)
      if (!principal)
        return { ok: false, reason: 'sender authorization is no longer valid' } as const
      const ceiling = opts.ceilingFor
        ? await opts.ceilingFor(principal)
        : (await opts.policyFor(principal)).ceiling
      if (await ceiling.canSee({ kind: 'issue', id: message.toId })) {
        return { ok: true } as const
      }
      return { ok: false, reason: 'issue no longer exists' } as const
    },
    { dynamic: true as const },
  )
  const placementAtWake: WakePlacementPort = (message, machineId) =>
    withReadScope(async () => {
      const principal = await opts.principalForMessage(message)
      // No principal left to re-resolve → deny. A wake is code execution; the
      // single-user default only applies when the port is ABSENT, not when the
      // sender cannot be found.
      if (!principal) return 'unauthorized'
      return placementDecision(machineId, (await opts.policyFor(principal)).machines)
    })
  return {
    authorizeAtApply,
    placementAtWake,
    gateOptions: {
      principalForCapability: opts.principalForCapability,
      policyFor: opts.policyFor,
    },
  }
}

export function mailPolicy(opts?: { ceiling?: HumanCeiling; machines?: MachineAccess }): {
  ceiling: HumanCeiling
  machines: MachineAccess
  authorizeAtApply: ApplyCeilingPort
  placementAtWake: WakePlacementPort
  gateOptions: { ceiling: HumanCeiling; machines: MachineAccess }
} {
  const ceiling = opts?.ceiling ?? SINGLE_USER_CEILING
  const machines = opts?.machines ?? SINGLE_USER_MACHINE_ACCESS
  return {
    ceiling,
    machines,
    authorizeAtApply: applyAuthFromCeiling(ceiling),
    // Static machines for the whole harness — same object the gate's placement()
    // reads. The wake path collapses non-allowed outcomes; spawnAgent's handler
    // still surfaces them distinctly via access.placement().
    placementAtWake: (_message, machineId) => placementDecision(machineId, machines),
    gateOptions: { ceiling, machines },
  }
}

export interface MailHandlerContext {
  caller: MailCaller
  deps: MessageGateDeps
  access: MailAccess
  /**
   * The handler runs as a write on the sync write entry point (POD-6525), in
   * its unit of work: a send answers an undeliverable address with its dead
   * letter in the write, and work outside the database waits for the commit.
   * Absent for a direct dispatch (a read, a fixture, a caller already inside
   * someone else's write).
   */
  inEntry?: boolean
  /**
   * The write's own writer, when it runs on the entry point (ADR 12 D9,
   * POD-6601): what the write creates in its unit (an agent spawn's launch
   * record) is written with it.
   */
  writer?: Pick<LedgerWriter, 'commit'>
  /**
   * An await saw the child settle (POD-6525): the gate retires the parent's
   * wake claim as its own write once the wait is over. Absent = the await
   * retires it itself, directly.
   */
  observed?(child: SessionId): void
}

/**
 * The shared authz + projection arithmetic. Extracted from `MessageGate` with
 * its behaviour unchanged — POD-727's characterization suite is the oracle for
 * that claim, and it drives the same `gate.dispatch` entry point it always did.
 */
export class MailAccess {
  constructor(
    private readonly deps: MessageGateDeps,
    /** The delegating human's visibility (readiness §3.1.5 / ADR 3 Amd 1 D20). */
    readonly ceiling: HumanCeiling = SINGLE_USER_CEILING,
    /** Owned-compute grants (readiness §3.1.4). */
    readonly machines: MachineAccess = SINGLE_USER_MACHINE_ACCESS,
  ) {}

  /**
   * `to` is a session id when it names a known session, else an issue ref —
   * resolved UNDER THE HUMAN CEILING. An address beyond the ceiling collapses to
   * `unresolvable`, which is the same value an id that does not exist produces:
   * the consistent-error rule (ADR 3 Amendment 1 D20.2) enforced by construction
   * rather than by two error strings kept in sync.
   */
  async resolveRecipient(to: string): Promise<AddressResolution> {
    // RESOLVED IN FRONT OF resolveAddress, which calls `isKnownSession` exactly
    // once and with this same `to`. The session lookup is a durable read now,
    // and an async predicate here would be truthy for every ref — turning "is
    // this a live session?" into "yes", which is the permissive direction on an
    // address that then decides what the caller may see.
    const knownSession = (await this.deps.sessionById(asSessionId(to))) !== undefined
    return await resolveAddress(to, {
      isKnownSession: () => knownSession,
      resolveIssueRef: async (ref) => await this.deps.issues.reports.resolveRef(ref),
      issueExists: async (id) => await this.deps.issues.reports.has(id),
      ceiling: this.ceiling,
    })
  }

  /**
   * The same resolution for a ref that is KNOWN to name an issue (`inbox
   * --issue`, the ledger filters) — the session arm is skipped so an issue ref
   * that happens to match a session id cannot be re-routed. Same ceiling, same
   * single `unresolvable` value.
   */
  async resolveIssueAddress(ref: string): Promise<AddressResolution> {
    return await resolveAddress(ref, {
      isKnownSession: () => false,
      resolveIssueRef: async (r) => await this.deps.issues.reports.resolveRef(r),
      issueExists: async (id) => await this.deps.issues.reports.has(id),
      ceiling: this.ceiling,
    })
  }

  /** Placement, authorization decided before reachability (§3.1.4 M5). */
  placement(machineId: MachineId): PlacementDecision {
    return placementDecision(machineId, this.machines)
  }

  /** The session-target gate. Sessions are private (design §2.3, POD-6283):
   *  only the session's own human may send to it or ask it, a person directly
   *  or through their own agents; anyone else's session answers as a missing
   *  one. A person needs nothing more. An agent keeps the relay sessions
   *  slice's posture (#237 authz): issue-bound targets need write access to that
   *  issue; issueless targets are parent-only (--outside-scope never
   *  substitutes there). */
  async assertSessionTargetAccess(
    caller: MailCaller,
    sessionId: SessionId,
    proc: string,
  ): Promise<void> {
    const target = await this.deps.sessionById(sessionId)
    if (!target) throw new MailRefusal('target-not-found', 'session not found')
    if (caller.principal.kind !== 'system') {
      const owner = await this.deps.sessionOwnerUserId?.(sessionId)
      if (!mayReachPrivate(onBehalfOfUser(caller.principal), { id: sessionId, owner })) {
        throw new MailRefusal('target-not-found', 'session not found')
      }
      if (caller.principal.kind === 'user') return
    }
    const issues = this.deps.issues
    const targetIssueId = target.issueId ?? (await issues.reports.issueForCwd(target.cwd))
    if (targetIssueId) {
      await checkIssueAccess(caller, commandAccess(issues), proc, 'write', targetIssueId)
      return
    }
    const isOperator = caller.principal.kind === 'system'
    const isParent =
      caller.capability.actorSessionId !== undefined &&
      isSpawnedBy(target.spawnedBy, { kind: 'session', id: caller.capability.actorSessionId })
    if (!isOperator && !isParent) {
      throw new MailRefusal(
        'unauthorized',
        'target session has no issue; only its parent or the operator may message it',
      )
    }
  }

  /** The mailbox principals a capability owns: its issue subtree root and its
   *  own session; the operator owns the operator box. */
  callerPrincipals(
    capability: Capability,
  ): { kind: 'issue' | 'session' | 'operator'; id?: string }[] {
    if (isPersonCapability(capability)) return [{ kind: 'operator' }]
    const out: { kind: 'issue' | 'session' | 'operator'; id?: string }[] = []
    if (capability.scope.kind === 'subtree') {
      out.push({ kind: 'issue', id: capability.scope.rootId })
    }
    if (capability.actorSessionId) out.push({ kind: 'session', id: capability.actorSessionId })
    return out
  }

  isRecipient(capability: Capability, m: MessageRow): boolean {
    if (m.deliveredTo && m.deliveredTo === capability.actorSessionId) return true
    return this.callerPrincipals(capability).some(
      (p) => p.kind === m.toKind && (p.kind === 'operator' || p.id === m.toId),
    )
  }

  /** The exact author of a row. Human/admin visibility is intentionally not a
   * substitute: retraction belongs to the principal that sent the message. */
  isSender(caller: MailCaller, m: MessageRow): boolean {
    const human = onBehalfOfUser(caller.principal)
    if (human === null || m.attribution?.onBehalfOf !== human) return false
    if (caller.principal.kind === 'user') return m.fromKind === 'operator'
    if (caller.principal.kind === 'agent') {
      return m.fromKind === 'agent' && m.fromSession === caller.principal.agentSessionId
    }
    return false
  }

  mayView(capability: Capability, m: MessageRow): boolean {
    // No admin arm (POD-6288): mail is private, and the admin role adds nothing.
    if (this.isRecipient(capability, m)) return true
    // The sender may re-read what it sent.
    if (m.fromSession && m.fromSession === capability.actorSessionId) return true
    return (
      m.fromKind === 'agent' &&
      capability.scope.kind === 'subtree' &&
      m.fromIssue === capability.scope.rootId
    )
  }

  /**
   * ONE RULE FOR BOTH ENDS (POD-2143, POD-2146, narrowed by POD-6284): the
   * OWNER of a session may read mail sent from it or delivered to it. They can
   * already read that session's transcript, where the note is shown; `mayView`
   * misses them because a person's capability names no session. A session
   * grant admits nobody (design §2.3: sessions are private), and nothing wider
   * does either: no issue membership, no other session.
   */
  async mayReadAsSessionReader(caller: MailCaller, m: MessageRow): Promise<boolean> {
    if (caller.principal.kind !== 'user') return false
    return await this.ownsAnEnd(caller.principal.user, m)
  }

  /** `user` owns the session the row was sent from or delivered to. */
  private async ownsAnEnd(user: UserId, m: MessageRow): Promise<boolean> {
    const receiver = m.deliveredTo ?? (m.toKind === 'session' ? m.toId : null)
    for (const session of new Set([m.fromSession, receiver])) {
      if (session && (await this.deps.sessionOwnerUserId?.(asSessionId(session))) === user)
        return true
    }
    return false
  }

  /**
   * MAY THIS CALLER SEE THIS ROW (POD-6284) — the one read gate for show,
   * status, the ledger and the inbox.
   *
   * A PERSON sees their own mail: what was sent on their behalf (by them or by
   * their agents, `attribution.onBehalfOf`), and what was sent from or
   * delivered to a session they own. The admin role adds nothing: Bob's agent
   * asking "the operator" is asking Bob, and Alice never reads it. The one
   * exception keeps an upgraded instance's history readable: a row written
   * before attribution existed, with no session at either end, stays with the
   * admins who could read it before.
   *
   * An AGENT keeps its capability rule (`mayView`).
   */
  async mayViewAs(caller: MailCaller, m: MessageRow): Promise<boolean> {
    const human = personOf(caller)
    if (human === undefined) return this.mayView(caller.capability, m)
    const onBehalfOf = m.attribution?.onBehalfOf
    if (onBehalfOf) return onBehalfOf === human || (await this.ownsAnEnd(human, m))
    if (await this.ownsAnEnd(human, m)) return true
    const sessionless = !m.fromSession && !m.deliveredTo && m.toKind !== 'session'
    return sessionless && isAdminPersonCapability(caller.capability)
  }

  /**
   * MAY THIS CALLER REPLY TO THIS ROW (POD-6288). A reply routes to the
   * original's sender, so it is the recipient's to send. An AGENT is the
   * recipient by its capability (`isRecipient`). A PERSON is the recipient of
   * a row delivered to a session they own (replying for their own agent), and
   * of an operator-box row meant for them: sent on their behalf, or from a
   * session of theirs. Nobody else, admins included: replying to Bob's agent
   * is driving it. A row from before attribution with no session at either
   * end stays with whoever may read it (`mayViewAs`).
   */
  async mayReplyAs(caller: MailCaller, m: MessageRow): Promise<boolean> {
    const human = personOf(caller)
    if (human === undefined) return this.isRecipient(caller.capability, m)
    const receiver = m.deliveredTo ?? (m.toKind === 'session' ? m.toId : null)
    if (receiver) return (await this.deps.sessionOwnerUserId?.(asSessionId(receiver))) === human
    if (m.toKind !== 'operator') return false
    const onBehalfOf = m.attribution?.onBehalfOf
    if (onBehalfOf) return onBehalfOf === human
    if (m.fromSession)
      return (await this.deps.sessionOwnerUserId?.(asSessionId(m.fromSession))) === human
    return await this.mayViewAs(caller, m)
  }

  /** The rows of `rows` this caller may see, in order. */
  async visibleTo(caller: MailCaller, rows: readonly MessageRow[]): Promise<MessageRow[]> {
    const verdicts = await Promise.all(rows.map(async (m) => await this.mayViewAs(caller, m)))
    return rows.filter((_, index) => verdicts[index] === true)
  }

  async wire(m: MessageRow): Promise<MessageWire> {
    const issues = this.deps.issues
    const notice =
      m.deliveryStatus === 'failed' ? await this.deps.messages.message(failureNoticeId(m.id)) : null
    const label = async (
      kind: string,
      issueId: IssueId | null,
      sessionId: SessionId | null,
    ): Promise<string> => {
      if (kind === 'agent' || kind === 'issue') {
        if (issueId) {
          const issue = await issues.reports.getMeta(issueId)
          // Nice-id form (#474), matching the envelope labels.
          if (issue) return `issue:${await issues.reports.niceRef(issue)}`
          return issueId
        }
        if (sessionId) return `session:${sessionId}`
      }
      if (kind === 'session' && sessionId) return `session:${sessionId}`
      return kind
    }
    return {
      id: m.id,
      threadId: m.threadId,
      inReplyTo: m.inReplyTo,
      from:
        m.fromKind === 'system' && m.fromName
          ? `system:${m.fromName}`
          : await label(m.fromKind, m.fromIssue, m.fromSession),
      // `toId` is polymorphic by `toKind` (see the MessageRow field's note), so the
      // brand is recovered inside each discriminated branch — never once, up front.
      to: await label(
        m.toKind,
        m.toKind === 'issue' && m.toId ? asIssueId(m.toId) : null,
        m.toKind === 'session' && m.toId ? asSessionId(m.toId) : null,
      ),
      kind: m.kind,
      urgency: m.urgency,
      lifecycle: m.lifecycle,
      body: m.body,
      createdAt: m.createdAt,
      deliveryStatus: m.deliveryStatus,
      ...(m.held ? { held: m.held } : {}),
      ...(m.queuePosition !== undefined ? { queuePosition: m.queuePosition } : {}),
      ackedBy: m.ackedBy,
      deliveredAt: m.deliveredAt,
      deliveredTo: m.deliveredTo,
      injectedAt: m.injectedAt ?? null,
      expiresAt: m.expiresAt,
      clampedFrom: m.clampedFrom,
      hop: m.hop,
      readAt: m.readAt ?? null,
      deadLetteredAt: m.deadLetteredAt ?? null,
      deliveryDeferredAt: m.deliveryDeferredAt ?? null,
      deliveryDeferredReason: m.deliveryDeferredReason ?? null,
      ...(notice ? { noticeId: notice.id } : {}),
      ...(m.transcriptItem ? { transcriptItem: m.transcriptItem } : {}),
      ...(m.harnessRef?.length ? { harnessRef: m.harnessRef } : {}),
      expectsResponse: m.expectsResponse ?? false,
    }
  }
}

/**
 * THE COMMAND'S WRITER, for a mail write (ADR 12 D9, POD-6602): every row a mail
 * command stores or moves is written with it, in the command's unit, so its
 * change rows carry the command's mutationId. A handler reached without one (a
 * direct dispatch from outside every write) has nothing to write with.
 */
export function mailWriter(
  ctx: Pick<MailHandlerContext, 'writer'>,
  what: string,
): Pick<LedgerWriter, 'commit'> {
  if (ctx.writer === undefined)
    throw new Error(`${what}: a mail write runs with its command's writer`)
  return ctx.writer
}
