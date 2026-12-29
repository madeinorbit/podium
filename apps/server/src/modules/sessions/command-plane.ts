/**
 * COMMAND-PLANE HANDLERS (POD-381) — the L3 half of
 * `@podium/commands`'s `sessions/command-plane.ts` (moved there by POD-311).
 *
 * ---------------------------------------------------------------------------
 * WHAT THE CONTRACT OWNS AND WHAT THE HANDLER OWNS
 * ---------------------------------------------------------------------------
 *
 * The CONTRACT owns authz (its `policy`, enforced by the two gates below),
 * idempotency (whether a `mutationId` is honoured) and the envelope (the dotted
 * name every receipt is recorded under). The HANDLER owns only the daemon
 * control leg: it calls `SessionLifecycle` and returns what the service returns.
 *
 * That split is why the two transports stop diverging. Today `sessions.sendText`
 * is authorized one way on tRPC (operator, no gate at all) and another way in
 * `relay.ts` (a hand-written subtree check with its own strings), and the
 * idempotency wrapper is applied in two places under two spellings of the proc
 * name. Both now call {@link dispatchSessionCommand}; the gates run once, and a
 * third transport cannot forget either of them.
 *
 * ---------------------------------------------------------------------------
 * BEHAVIOUR PRESERVATION
 * ---------------------------------------------------------------------------
 *
 * Every not-found shape stays as POD-379's oracle pinned it — a silent no-op for
 * `kill`, `{ok:false, reason:'unknown session'}` for the lifecycle primitives, a
 * `dead_letter` disposition for the tRPC sends, a thrown `session not found` for
 * a relayed send, a bare `{ok:false}` for `answer` and `continue`. What changed
 * is that the question "is this target addressable at all" is now asked ONCE, in
 * `session-access.ts`, so an invisible id and a nonexistent id reach the same
 * answer by the same path instead of by two coincidences.
 */

import {
  type CommandDef,
  type DraftIssueArtifactInput,
  type SenderFocus,
  sessionCommandPlane,
  type sessionCommandPlaneInputs,
} from '@podium/commands'
import { attachmentKindFor } from '@podium/harness/driver'
import type {
  AgentKind,
  Attribution,
  IssueId,
  MachineId,
  SessionDesired,
  SessionId,
  SessionMeta,
  UserId,
} from '@podium/model'
import {
  actorAgent,
  actorSystem,
  actorUser,
  asAgentIdentityId,
  asMutationId,
  asUserId,
  CLOUD_PLACE,
  type SpawnedByRef,
  STOPPED_SEND_REASON,
  spawnedByTag,
  UNADDRESSABLE_SEND_REASON,
} from '@podium/model'
import type { SessionBindingSpawnPrincipal } from '@podium/protocol'
import type { RuntimeAttachmentRef } from '@podium/protocol/daemon'

import type { MutationLedgerPort } from '@podium/sync'
import { TRPCError } from '@trpc/server'
import type { z } from 'zod'
import type { CommandPrincipal } from '../../command-principal'
import { attributionOf } from '../../command-principal'
import {
  checkMachineUse,
  type MachineOwnershipIndex,
  machineAccessMessage,
  machineUseDecision,
} from '../../machine-access'
import type { OwnCheckout } from '../cloud/own-checkout'
import { UPLOAD_MOVE_UNAVAILABLE } from '../files/upload-move-refs'
import type { IssueSessionLifecycle } from '../issue-session-lifecycle'
import type { MachineUseResolver } from '../machines/service'
import type { SendDisposition } from '../messages/service'
import { scopedMutationId } from '../sync-write/legacy-receipt'
import { type AnswerChoice, inboxPrincipalFromCommand } from './inbox'
import type { InterruptOutcome } from './interrupt-submit'
import type { LaunchAccepted } from './launch-submit'
import type { SessionLifecycle } from './lifecycle'
import type { LifecycleOutcome } from './lifecycle-wish'
import type { ConfigureOutcome } from './runtime-gateway'
import {
  ambiguousSessionPrefixMessage,
  assertMayCommandSession,
  resolveSessionTarget,
  SESSION_NOT_FOUND,
  type SessionAccessDeps,
  SessionGateRefusal,
  type SessionTargetRow,
} from './session-access'
import type { ExplicitWake, ExplicitWakeAnswer } from './session-revival'
import type { CredentialSwitcher } from './switch-credential'
import type { ShellImageUploadPort } from './upload-submit'
// ---------------------------------------------------------------------------
// Execution context
// ---------------------------------------------------------------------------

/**
 * The daemon control leg, as the handlers need it.
 *
 * A `Pick` of the real service rather than a hand-written port: a restated
 * signature is a second declaration that typechecks while drifting, and the
 * service is where these methods are already documented.
 */
export type SessionCommandServices = Pick<
  SessionLifecycle,
  | 'createSession'
  | 'workspace'
  | 'hibernateSession'
  | 'continueSession'
  // POD-1646: the by-id read. POD-3857 removed the full-list member beside it:
  // no command handler ever read it, and leaving it exposed the projection to
  // every handler that takes this bundle.
  | 'sessionById'
> & {
  /** The direct kill of a hand-built context, written as the composition gives it. */
  killSession(input: { sessionId: SessionId }): Promise<void>
  /** The context binds the writer (POD-6602): the command's own, or for a
   *  hand-built context the composition's. */
  answerAskUserQuestion(
    input: Omit<Parameters<SessionLifecycle['answerAskUserQuestion']>[0], 'writer'>,
  ): ReturnType<SessionLifecycle['answerAskUserQuestion']>
} & Pick<IssueSessionLifecycle, 'resumeSession' | 'resurrectSession' | 'stopSession'> &
  // POD-6160 D2f: the command's session stays resident while it runs.
  Partial<Pick<SessionLifecycle, 'residency'>> &
  // Epic Task 10: the named credential, checked before anything is prepared.
  // Optional: a hand-built context that names none composes without it.
  Partial<Pick<SessionLifecycle, 'launchCredential'>>

/**
 * THE SUBSTRATE BOTH CHAT PATHS RIDE (#237) — as a dispatch of
 * the `mail.send` CONTRACT, not as a call on the delivery service.
 *
 * This is POD-729's second deletion and the one that matters for security.
 * Until now `sessions.sendText` and `sessions.resumeAndSend` called
 * `MessageDeliveryService.send` directly: they went through the session command
 * plane's own gates and then reached delivery WITHOUT passing the mail
 * contract's policy. Two consequences, both of which multi-user turns from
 * untidiness into a hole (readiness §3.1.5, §3.1.3 A3):
 *
 *  - the send was not bounded by the delegating human's ceiling, because the
 *    ceiling is applied when an ADDRESS is resolved and these two never resolved
 *    an address; and
 *  - the sender was stamped by a private four-line `from` expression here rather
 *    than by `senderFromCapability`, so the attribution PAIR came from a second
 *    site that could drift from the one every other send uses.
 *
 * The port is bound at the composition root with the caller's capability already
 * closed over, exactly like every other transport binding — a handler cannot
 * invent a principal, and there is no argument here through which it could pass
 * one.
 */
export type MailSendPort = (input: {
  to: string
  body: string
  urgency?: 'fyi' | 'next-turn' | 'interrupt'
  lifecycle?: 'wait' | 'wake'
  attachments?: readonly RuntimeAttachmentRef[]
  /** The chat send's mutationId, which is the message's own id (POD-4763). */
  messageId?: string
  /** What the sender has on screen, for the message context providers (POD-7777). */
  focus?: SenderFocus
}) => Promise<unknown>

/**
 * THE LIFECYCLE ROUTES AS ADAPTERS (POD-6356, plan Global Constraints).
 *
 * `sessions.stop`, `hibernate` and `resurrect` edit the session's desired state
 * through `records.session.edit` on the entry point, and `sessions.kill` removes
 * the record, so the CLI, MCP and older apps take the same path as the queue.
 *
 * ONLY THE PATH ACTS (POD-6416). `desire` answers the outcome of the
 * controller's action for that edit, in the route's own shape, and when the
 * controller took none it answers what the record now shows (already so,
 * waiting for its machine): the route never calls the service itself, so no
 * daemon is reached from inside a request.
 */
export interface LifecycleEditsPort {
  desire(sessionId: SessionId, desired: SessionDesired, force: boolean): Promise<LifecycleOutcome>
  /** Kill through `records.session.remove`; a session already gone is a no-op. */
  kill(sessionId: SessionId): Promise<void>
  /**
   * `sessions.create` as a `session.launch` effect record (POD-6398), answered
   * at once with the record (POD-8365): it waits for its machine, however long,
   * and the route never waits on it. A create the kind refuses is refused with
   * no record. The route never starts a session itself (POD-6416).
   */
  create(input: CreateInput): Promise<LaunchAccepted>
  /**
   * `sessions.interrupt` as a `session.interrupt` effect record (POD-6397), in
   * the route's shape. The route never interrupts directly (POD-6416).
   */
  interrupt(input: { sessionId: SessionId; messageId?: string }): Promise<InterruptOutcome>
  /**
   * `sessions.configure` as a `session.configure` machine command (POD-8065),
   * in the route's shape. The route never asks the driver itself.
   */
  configure(input: {
    sessionId: SessionId
    model?: string
    effort?: string
  }): Promise<ConfigureOutcome>
  /**
   * `sessions.resume` as a `session.launch` record carrying the resume ref
   * (POD-6416), answered at once with the record (POD-8365). The route never
   * spawns itself.
   */
  resume(input: ResumeInput): Promise<LaunchAccepted>
  /**
   * `sessions.answerAskUserQuestion` as a `session.answer` effect record
   * (POD-6415), in the route's shape. The route never types at the menu itself.
   */
  answer(input: AnswerInput): Promise<{ ok: boolean; reason?: string }>
  /**
   * A chat send's explicit wake (--model/--effort, POD-6415) as a
   * `session.launch` resume record created IN THE SEND'S UNIT OF WORK: the
   * record's run wakes the parked session with these choices after the commit,
   * and the queued message drains on its bind. The send never spawns itself.
   */
  wakeWith(input: { session: WakeTarget; wake: ExplicitWake }): Promise<void>
}

/** What a wake record names of the parked session it wakes. */
export interface WakeTarget {
  sessionId: SessionId
  agentKind: AgentKind
  cwd: string
  resume: { kind: string; value: string }
  machineId?: MachineId
}

export interface SessionCommandDeps {
  /**
   * The session as stored, with its machine: what the gate decides on (POD-8161: the row in a
   * request; the machine process's own read there).
   */
  sessionRow(sessionId: SessionId): Promise<SessionMeta | undefined>
  mailSend: MailSendPort
  /** Draft-issue vessel creation for the low-friction start path. */
  createDraftIssue(
    repoPath: string,
    agentKind: AgentKind | undefined,
    issueId: IssueId | undefined,
    ownership: {
      ownerUserId: import('@podium/model').UserId
      createdByActor: string
      createdByOnBehalfOf: import('@podium/model').UserId
    },
  ): Promise<{ id: IssueId }>
  /** Persist user uploads on the draft issue before its agent can run prime. */
  attachDraftArtifacts(
    issueId: IssueId,
    artifacts: readonly DraftIssueArtifactInput[],
  ): Promise<void>
  /** Compensate only the draft created by this launch when createSession throws. */
  discardUnlaunchedDraft(issueId: IssueId): Promise<boolean>

  /** Hold a composer upload on the server until a send or create claims it
   *  (POD-2148). */
  holdUpload(input: {
    ownerUserId: UserId
    filename: string
    mediaType: string
    bytes: Uint8Array
  }): Promise<{ id: string; filename: string; mediaType: string }>
  /** Claim a held upload into an issue; throws the refusal to show. */
  claimUploads(
    issueId: IssueId,
    inputs: readonly { uploadId: string; ownerUserId: UserId }[],
  ): Promise<void>
  /** Every held upload is claimed into the issue and at rest: a read, safe in a write. */
  uploadsAtRest(
    issueId: IssueId,
    inputs: readonly { uploadId: string; ownerUserId: UserId }[],
  ): Promise<boolean>
  /** True for agent sessions (agentKind !== 'shell'), which take the driver
   *  path; a shell's rows are typed by its machine. Taxonomy, not a flag — renamed
   *  POD-4440 from `runtimeContractActive`, which read as the deleted switch. */
  isAgentDriven(sessionId: SessionId): Promise<boolean>
  /** A shell upload asks for a saved command, then waits on its database record. */
  placeShellImage: ShellImageUploadPort
  /**
   * A send's explicit wake choice, checked before anything is queued (POD-6415): the session is
   * parked, nothing runs it yet, and the model and effort resolve on its machine. From rows in a
   * request (POD-8161).
   */
  explicitWakeSelection(sessionId: SessionId, wake: ExplicitWake): Promise<ExplicitWakeAnswer>
  /** What a wake record names of the parked session: its row's agent, folder and conversation. */
  wakeTarget(sessionId: SessionId): Promise<WakeTarget | undefined>
  /**
   * `sessions.continue` for a session the gate let through (POD-8161): an errored agent's
   * continue is a message, decided from the row in a request.
   */
  continueSession(input: { sessionId: SessionId }): Promise<{ ok: boolean; reason?: string }>
  /**
   * POD-6356. Every composed server has it (`sessionCommandCtx`), and then the
   * lifecycle routes act only through the path. It is absent only in the
   * hand-built contexts of the plane's unit tests, which call the services.
   */
  lifecycleEdits?: LifecycleEditsPort
  /** `sessions.switchCredential` (credential management §9). Absent in the
   *  plane's hand-built test contexts. */
  credentialSwitch?: Pick<CredentialSwitcher, 'switchCredential'>
  access: SessionAccessDeps
  ownership: MachineOwnershipIndex
  /**
   * FRAMEWORK IDEMPOTENCY (POD-382) — applied by {@link dispatchSessionCommand}
   * for EVERY command in the table, after its gates and before its handler.
   *
   * It used to be `ctx.machineSessions.withMutation(input.mutationId, proc, …)` written
   * out inside three of the nine handlers, which is the per-proc shape POD-312
   * exists to delete: the other six were correct only because their inputs carry
   * no `mutationId`, and the tenth handler added would have had to remember.
   */
  mutations: MutationLedgerPort
}

/** Per-call execution context: who is calling, and what they may reach. */
export class SessionCommandCtx {
  constructor(
    readonly deps: SessionCommandDeps,
    readonly principal: CommandPrincipal,
    readonly overrideScope?: boolean,
    /**
     * THE SESSION SERVICES, IN THE MACHINE PROCESS ONLY (POD-8161): what a `session.launch`
     * run and the relay arm act through. A request's context is built on rows
     * (`command-ctx-rows.ts`) and has none: its handlers write rows and records.
     */
    readonly machine?: SessionCommandServices,
  ) {}

  get machineSessions(): SessionCommandServices {
    if (this.machine === undefined) {
      throw new Error('this session command runs in the machine process, not in a request')
    }
    return this.machine
  }

  /**
   * This principal's `use` decision per machine, in the form `MachinesService`
   * threads into `agentCapabilityRejection`. Passing it is what stops the
   * IMPLICIT placement path from picking a machine the principal may not
   * execute on (readiness §3.1.4 M5, "must not offer").
   */
  get machineUse(): MachineUseResolver {
    return (machineId) => machineUseDecision(this.principal, machineId, this.deps.ownership)
  }

  /**
   * Gate an EXPLICIT machine reference, before any side effect.
   *
   * One machine per call, deliberately: a caller needing two (handoff checks its
   * source and its target) calls twice, so the refusal names WHICH machine and
   * so a re-check at apply time reads as the re-authorization it is rather than
   * as a repeat.
   */
  assertMachineUse(machineId: MachineId): void {
    assertMachineUseFor(this.principal, machineId, this.deps.ownership)
  }

  /**
   * Resolve an existing target through the ONE shared helper, run both gates,
   * and hand back the row — or `undefined` when the target is absent, which is
   * the caller's cue to produce that command's pinned not-found shape.
   *
   * An ambiguous prefix THROWS naming the candidates, so it can never read as
   * "the session is gone".
   */
  async target(
    sessionId: SessionId,
    proc: string,
  ): Promise<(SessionTargetRow & { machineId?: MachineId }) | undefined> {
    const gated = await commandSessionTarget(this.principal, sessionId, proc, {
      access: this.deps.access,
      ownership: this.deps.ownership,
      sessionById: async (id) => await this.deps.sessionRow(id),
      ...(this.overrideScope !== undefined ? { overrideScope: this.overrideScope } : {}),
    })
    return gated === undefined ? undefined : (gated.row ?? gated.target)
  }
}

/**
 * Machine `use` for `principal` on `machineId`, or a throw naming the machine.
 *
 * No sentinel exemption here: `machine-access.ts` resolves the local sentinels
 * to a SYNTHESIZED host row owned by the instance owner, so they go through the
 * same rules as any other machine. An early return here would have been an
 * exemption, and M4 is precisely the case where the host machine must NOT be
 * ambient team compute.
 */
export function assertMachineUseFor(
  principal: CommandPrincipal,
  machineId: MachineId,
  ownership: MachineOwnershipIndex,
): void {
  const failure = checkMachineUse(principal, machineId, ownership)
  if (!failure) return
  throw new SessionGateRefusal(
    machineAccessMessage(failure, machineId, ownership.rowFor(machineId)?.name),
  )
}

/** What {@link commandSessionTarget} reads through. */
export interface SessionTargetGateDeps {
  readonly access: SessionAccessDeps
  readonly ownership: MachineOwnershipIndex
  readonly sessionById: SessionCommandServices['sessionById']
  readonly overrideScope?: boolean
}

/**
 * THE GATE ON AN EXISTING SESSION TARGET: may `principal` command it?
 *
 * Resolve the id through the ONE shared helper, run both gates (the owner, then
 * an agent's issue scope), then machine `use` on the session's host, and hand
 * back the full row. `undefined` when the target is absent OR out of the
 * principal's reach: one answer, so the gate is no existence oracle, and
 * nothing is acted on before the owner check passes.
 *
 * An ambiguous prefix THROWS naming the candidates, so it can never read as
 * "the session is gone". A refusal past the owner check (scope, machine use)
 * throws naming its rule: the target is the caller's own, so there is nothing
 * left to hide.
 *
 * The session commands use it through {@link SessionCommandCtx.target}.
 */
export async function commandSessionTarget(
  principal: CommandPrincipal,
  sessionId: SessionId,
  proc: string,
  deps: SessionTargetGateDeps,
): Promise<
  | {
      readonly target: SessionTargetRow
      readonly row: Awaited<ReturnType<SessionCommandServices['sessionById']>>
    }
  | undefined
> {
  const resolved = await resolveSessionTarget(principal, sessionId, deps.access)
  if (resolved.kind === 'absent') return undefined
  if (resolved.kind === 'ambiguous') {
    throw new SessionGateRefusal(
      ambiguousSessionPrefixMessage(resolved.prefix, resolved.candidates),
    )
  }
  await assertMayCommandSession(principal, resolved.session, proc, deps.access, deps.overrideScope)
  const row = await deps.sessionById(resolved.session.sessionId)
  // Commanding an existing session is execution on the machine it lives on.
  if (row?.machineId !== undefined) assertMachineUseFor(principal, row.machineId, deps.ownership)
  return { target: resolved.session, row }
}

// ---------------------------------------------------------------------------
// Attribution and ownership, both read off the principal
// ---------------------------------------------------------------------------

/**
 * Today's `spawnedBy` value for this principal — the ACTOR half of ADR 3 D17's
 * pair, in the vocabulary the column already speaks.
 *
 * `'user'` for a human is a ROLE, not a person, because the column cannot yet
 * hold one (POD-1075 widens it); `session:<id>` for an agent is exactly what
 * `relay.ts` already stamps from the capability. Reading it from the principal
 * rather than hard-coding `'user'` at the tRPC seam is what makes the pair come
 * from the TRANSPORT on every path (D7.3) instead of from whichever router the
 * call happened to enter through.
 *
 * It maps the principal to a `SpawnedByRef` and lets `spawnedByTag` spell it
 * (POD-1133) rather than borrowing `attributionOf(...).actor`, which is a
 * DIFFERENT vocabulary that happens to agree on the agent arm: its user arm is a
 * `UserId`, not the `'user'` role, so the two only coincided because this
 * function special-cased the human. The switch is exhaustive over the three
 * principal kinds.
 */
export function spawnedByFor(principal: CommandPrincipal): string {
  return spawnedByTag(spawnedByRefFor(principal))
}

function spawnedByRefFor(principal: CommandPrincipal): SpawnedByRef {
  switch (principal.kind) {
    case 'user':
      return { kind: 'user' }
    case 'agent':
      return { kind: 'session', id: principal.agentSessionId }
    case 'connection':
      return { kind: 'connection', id: principal.connectionId }
    case 'system':
      return { kind: 'system', job: principal.job }
  }
}
/** Binding authority from the already-resolved transport principal. There is no
 * payload parameter from which a caller could forge either identity half. */
export function bindingPrincipalFor(principal: CommandPrincipal): SessionBindingSpawnPrincipal {
  switch (principal.kind) {
    case 'user':
      return { kind: 'user', userId: principal.user }
    case 'agent':
      return { kind: 'agent', parentBindingId: principal.agentSessionId }
    case 'connection':
      // An outside assistant starts a session only through its task's start, which binds the
      // session to its member; never through the session commands.
      throw new Error('an assistant connection cannot start a session directly')
    case 'system':
      return { kind: 'system', job: principal.job }
  }
}

/**
 * THE SESSION'S ATTRIBUTION PAIR (POD-1516, ADR 9 D5 A3) — who created it, and
 * for whom, from the ALREADY-TRANSPORT-DERIVED binding principal.
 *
 * ONE DERIVATION, and it is deliberately this one. The binding principal is what
 * {@link bindingPrincipalFor} just built out of the authenticated
 * `CommandPrincipal`, and the protocol declares it "server-authored identity
 * input … no command payload has this shape". Deriving the pair from it — rather
 * than from `ownerUserId`, from `spawnedBy`, or from anything on the spawn input
 * — is what makes ADR 3 D7 structural instead of a convention: there is no
 * parameter here a caller could use to assert an actor.
 *
 * WHY NOT `ownerUserId`, WHICH IS RIGHT THERE. Under ADR 9 D5 A4 the owner IS
 * the pair's on-behalf-of half in the ordinary case, which is exactly what makes
 * it a trap: a session spawned under a SHARED issue inherits THAT ISSUE's owner,
 * who is not the human that delegated the spawn. Reading the human off the
 * principal keeps "who authorised this" and "whose tree it lands in" separable,
 * which is the whole content of A3.
 *
 * `delegatingHuman` IS ONLY THE AGENT ARM'S ANSWER. An agent acts for exactly
 * one human (D1, D5 A1) and the caller resolves which by walking the parent
 * binding; it is never consulted for the other two arms, so no arm can quietly
 * inherit another's human.
 *
 * TOTAL BY CONSTRUCTION — every arm returns a pair, none returns `undefined`.
 * That is what lets `SessionMeta.createdBy`'s absence mean "no attribution was
 * ever recorded" and never "not evaluated": there is no path through this
 * function that declines to stamp.
 */
export function createdByForBinding(
  principal: SessionBindingSpawnPrincipal,
  delegatingHuman: UserId,
): Attribution {
  switch (principal.kind) {
    case 'user':
      // A person acting directly: both halves name the same human.
      return { actor: actorUser(principal.userId), onBehalfOf: principal.userId }
    case 'agent':
      // POD-1164: the agent-session mint and the agent-identity mint are the
      // same, which is why this coercion is a re-brand and not a lookup.
      return {
        actor: actorAgent(asAgentIdentityId(principal.parentBindingId)),
        onBehalfOf: delegatingHuman,
      }
    case 'system':
      // ADR 9 D8 S5: a system job never acts AS a person, so the human half is
      // an explicit `null` — representable "there is none", never a failure to
      // record one, and never defaulted to the row's owner.
      return { actor: actorSystem(principal.job ?? 'unnamed-job'), onBehalfOf: null }
  }
}

/**
 * Ownership of a session this command creates (ADR 9 D5 A4; design §2.3).
 *
 * A session belongs to the person who started it, or to the person on whose
 * behalf an agent started it: the principal's `onBehalfOf` human, with the
 * agent as actor. The task it is started on changes NOTHING (POD-6283): Bob's
 * agent on Alice's task is Bob's, so sharing a task never shares its sessions.
 *
 * Persisted by the lifecycle module as `sessions.owner_user_id`. This function
 * remains the ONE producer of the rule, so storage consumes the decision
 * without re-deciding it.
 */
export interface CreatedOwnership {
  readonly owner: string | null
  readonly actor: string
}

export function createdOwnership(principal: CommandPrincipal): CreatedOwnership {
  const attribution = attributionOf(principal)
  return { owner: attribution.onBehalfOf, actor: attribution.actor }
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/**
 * The handler-side input types are INFERRED from the contract schemas, never
 * restated beside them.
 *
 * A hand-written mirror of a zod object is a second declaration of the session
 * vocabulary: it typechecks, it encodes identically, and it drifts the first
 * time either side gains a field. `scripts/rearch-audit.ts` counts exactly that
 * as debt, and it counted these two before they were derived.
 */
export type CreateInput = z.infer<typeof sessionCommandPlaneInputs.create>
export type SwitchCredentialInput = z.infer<typeof sessionCommandPlaneInputs.switchCredential>
export type ResumeInput = z.infer<typeof sessionCommandPlaneInputs.resume>
type InterruptInput = z.infer<typeof sessionCommandPlaneInputs.interrupt>
type SendInput = z.infer<typeof sessionCommandPlaneInputs.sendText>
type TargetInput = { sessionId: SessionId }
export type AnswerInput = {
  sessionId: SessionId
  interactionId?: string
  choices?: AnswerChoice[]
  skip?: true
}

/** What `mail.send` answers with, narrowed to the keys the chat paths return.
 *  Exported because it is the INFERRED return type of two tRPC procedures — an
 *  unnameable local type here becomes `unknown` on the client. */
export interface SubstrateOutcome {
  ok: boolean
  queued?: boolean
  reason?: string
  position?: number
  disposition: SendDisposition
  wakeSelection?: { model: string; effort: string }
}

/**
 * The substrate send both chat paths ride — one dispatch of `mail.send`.
 *
 * The sender is stamped from the CAPABILITY inside the mail handler
 * (`senderFromCapability`), so an operator's send stays unwrapped and unclamped
 * and an agent's rides as that agent: decided by who called, never by which
 * router they reached, and now by the SAME expression every other send uses.
 *
 * The address is the raw session id, deliberately. It is re-resolved under the
 * human ceiling by the handler rather than handed over pre-resolved, which is
 * what makes the absent-target case converge: an id that names nothing and an id
 * beyond the ceiling both resolve to `unresolvable`, are both written to the one
 * UNADDRESSABLE address and both dead-letter — which is exactly POD-379's pinned
 * shape for a send to an unknown session. Pre-resolving here would have been a
 * second answer to "who may this caller address".
 *
 * The RETURN is narrowed back to the five pinned keys, including queue position.
 * `mail.send` answers with
 * more (id, urgency, lifecycle, clamped), and the oracle asserts these results
 * with `toEqual` — widening the chat path's reply is a wire change and not this
 * issue's to make.
 */
async function substrateSend(
  ctx: SessionCommandCtx,
  input: SendInput,
  lifecycle: 'wait' | 'wake',
): Promise<SubstrateOutcome> {
  const { ok, queued, reason, position, disposition } = (await ctx.deps.mailSend({
    to: input.sessionId,
    body: input.text,
    ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    urgency: 'next-turn',
    lifecycle,
    ...(input.mutationId ? { messageId: input.mutationId } : {}),
    ...(input.focus ? { focus: input.focus } : {}),
  })) as SubstrateOutcome
  return {
    ok,
    ...(queued !== undefined ? { queued } : {}),
    ...(reason !== undefined ? { reason } : {}),
    // Honest outcome (#834): a send to a gone target dead-letters rather than
    // silently queueing into a black hole.
    ...(position !== undefined ? { position } : {}),
    disposition,
  }
}

/**
 * A relayed send whose target is absent throws; the operator's returns the
 * substrate's `dead_letter`. Both are POD-379-pinned, and they differ because
 * the transports differ, not because the check does.
 *
 * NO `withMutation` HERE ANY MORE (POD-729). Idempotency is the framework
 * envelope's, applied once in {@link dispatchSessionCommand} for every command
 * in the table — the same move POD-380 made for the presence class. A wrapper
 * per handler is how two commands end up recording receipts under two spellings
 * of their own proc name, which is the defect the relay arm already had.
 */
/**
 * A send whose target is ABSENT — nonexistent, or invisible to the principal's
 * delegating human — never reaches the substrate.
 *
 * FOUND BY POD-382's CROSS-COMMAND SWEEP, and it is the finding the gate existed
 * for. The handler used to fall through to `substrateSend` whenever the caller was
 * not an agent, and the substrate resolves the target from its OWN session list,
 * which knows nothing about a principal. So a nonexistent id dead-lettered while an
 * INVISIBLE-BUT-EXISTING session was `queued` — two observable answers, i.e. the
 * existence oracle §3.1.5 forbids, and worse: the message was actually DELIVERED to
 * a session the principal may not see.
 *
 * The shape is the substrate's own, reproduced rather than imported because it is
 * built inside a private `deadLetter` path. `session-cutover.audit.test.ts` asserts
 * this value equals what the substrate returns for a real ghost send, so the two
 * cannot drift: the duplication is checked, not trusted. POD-379 pins `ok:false` +
 * `disposition:'dead_letter'` for that path and asserts nothing about a ledger row,
 * which is what makes not writing one behaviour-preserving.
 */
const UNADDRESSABLE_SEND = {
  ok: false,
  // One literal with the client that resolves this reply (POD-4660).
  reason: UNADDRESSABLE_SEND_REASON,
  disposition: 'dead_letter',
} as const

/** A stop may arrive before its send request. Reserve the send's mutation id
 * so that late request replays this refusal instead of creating new work. */
const INTERRUPTED_SEND: SubstrateOutcome = {
  ok: false,
  reason: STOPPED_SEND_REASON,
  disposition: 'dead_letter',
}

/** File prerequisites for synced sends, before the entry opens its message/receipt write.
 * The claim commits its rows/jobs first and only then waits for the worker. */
export async function prepareSendUploads(
  ctx: SessionCommandCtx,
  input: { sessionId: SessionId; attachments?: readonly RuntimeAttachmentRef[] },
  proc: string,
): Promise<string | undefined> {
  if (!input.attachments?.some((attachment) => attachment.path === undefined)) return
  const target = await ctx.target(input.sessionId, proc)
  // The handler preserves its existing refusal for these targets and claims nothing.
  if (
    !target ||
    target.archived ||
    ((target.status === 'exited' || target.status === 'hibernated') &&
      target.agentKind !== 'shell' &&
      !target.resumable)
  )
    return
  return await claimHeldUploads(ctx, target.issueId, input.attachments)
}

function sendHandler(lifecycle: 'wait' | 'wake', proc: string) {
  return async (ctx: SessionCommandCtx, input: SendInput): Promise<SubstrateOutcome> => {
    const target = await ctx.target(input.sessionId, proc)
    if (!target) {
      // A relayed agent's absent target throws; an operator's dead-letters. Both
      // POD-379-pinned, and they differ because the TRANSPORTS differ — not because
      // the target resolution does.
      if (ctx.principal.kind === 'agent')
        throw new TRPCError({ code: 'NOT_FOUND', message: SESSION_NOT_FOUND })
      return { ...UNADDRESSABLE_SEND }
    }
    // NO REFUSAL FOR A MACHINE THAT IS `reconnecting` (POD-4775). The server
    // stores and forwards; it never decides on its view of the machine. The
    // row waits in the session's durable queue and the next bind drains it —
    // a dead-letter here lost every message sent during a link cut.
    if (target.archived) {
      return {
        ok: false,
        reason: 'session archived',
        disposition: 'dead_letter',
      }
    }
    if (
      (target.status === 'exited' || target.status === 'hibernated') &&
      target.agentKind !== 'shell' &&
      !target.resumable
    ) {
      return { ok: false, reason: 'no resume ref', disposition: 'dead_letter' }
    }
    // Files held on the server joined the session's issue before this write opened (the send's
    // prerequisite, `prepareSendUploads`, POD-8109): the write only reads that they are at rest,
    // so a refused or unfinished claim leaves no wake or message behind (POD-2148, POD-8062).
    const uploadsRefusal = await heldUploadsAtRestRefusal(ctx, target.issueId, input.attachments)
    if (uploadsRefusal) return { ok: false, reason: uploadsRefusal, disposition: 'dead_letter' }
    // A wait-send may be held behind a LIVE turn, but it cannot be held behind
    // a dead process: no turn boundary will ever arrive to re-arm delivery.
    // Upgrade only that process-gone state to the durable wake path. This keeps
    // ordinary sendText non-waking for live/starting sessions while ensuring a
    // row accepted after agentExit has both a resurrection trigger and a drain.
    const effectiveLifecycle =
      lifecycle === 'wait' && (target.status === 'exited' || target.status === 'hibernated')
        ? 'wake'
        : lifecycle
    let wakeSelection: SubstrateOutcome['wakeSelection']
    if (input.model !== undefined || input.effort !== undefined || input.forceUnknownModel) {
      if (target.status !== 'exited' && target.status !== 'hibernated') {
        return {
          ok: false,
          reason:
            '--model/--effort apply only when the session is woken; this session is already running and will not respawn.',
          disposition: 'dead_letter',
        }
      }
      // ON THE ONE WRITE PATH (POD-6415): the choice is checked now, in the
      // send's unit (reads only), so an invalid one queues nothing; then the
      // wake is a `session.launch` resume record and the message waits for it.
      // The direct wake below serves only the plane's hand-built test contexts.
      const edits = ctx.deps.lifecycleEdits
      if (edits) {
        const wake = {
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.effort !== undefined ? { effort: input.effort } : {}),
          ...(input.forceUnknownModel ? { forceUnknownModel: true } : {}),
        }
        const checked = await ctx.deps.explicitWakeSelection(target.sessionId, wake)
        if (!checked.ok) return { ok: false, reason: checked.reason, disposition: 'dead_letter' }
        const session = await ctx.deps.wakeTarget(target.sessionId)
        if (!session) return { ok: false, reason: 'no resume ref', disposition: 'dead_letter' }
        await edits.wakeWith({ session, wake })
        // 'wait', never 'wake': the record wakes it, with the caller's choice.
        const result = await substrateSend(ctx, input, 'wait')
        return result.ok ? { ...result, wakeSelection: checked.selection } : result
      }
      // The target and machine-use gates above authorize this wake just like
      // sessions.resurrect. Validate and finish the explicit launch before mail
      // dispatch: an invalid selection must not queue input or start a process.
      const woke = await ctx.machineSessions.resurrectSession({
        sessionId: target.sessionId,
        model: input.model,
        effort: input.effort,
        forceUnknownModel: input.forceUnknownModel,
      })
      if (!woke.ok) return { ok: false, reason: woke.reason, disposition: 'dead_letter' }
      wakeSelection = woke.wakeSelection
    }
    const result = await substrateSend(ctx, input, effectiveLifecycle)
    return wakeSelection ? { ...result, wakeSelection } : result
  }
}

/**
 * CLAIM THE HELD UPLOADS A SEND OR CREATE CARRIES (POD-2148): each ref with no
 * path names a file the sender uploaded, which moves into the issue now and is
 * staged on the agent's machine when the message is delivered. Only the person
 * who uploaded a file may send it, into one issue; a replay claims nothing
 * twice. A session with no issue has nowhere to keep it. Answers the refusal,
 * or undefined when every ref is claimed (or none needed claiming).
 */
async function heldUploadsAtRestRefusal(
  ctx: SessionCommandCtx,
  issueId: IssueId | null | undefined,
  attachments: readonly RuntimeAttachmentRef[] | undefined,
): Promise<string | undefined> {
  const held = attachments?.filter((attachment) => attachment.path === undefined) ?? []
  if (held.length === 0) return undefined
  if (!issueId) return 'this agent cannot accept file attachments'
  const ownerUserId = attributionOf(ctx.principal).onBehalfOf
  if (!ownerUserId) return 'file attachments need a person to send them'
  const atRest = await ctx.deps.uploadsAtRest(
    issueId,
    held.map((attachment) => ({ uploadId: attachment.id, ownerUserId })),
  )
  return atRest ? undefined : UPLOAD_MOVE_UNAVAILABLE
}

async function claimHeldUploads(
  ctx: SessionCommandCtx,
  issueId: IssueId | null | undefined,
  attachments: readonly RuntimeAttachmentRef[] | undefined,
): Promise<string | undefined> {
  const held = attachments?.filter((attachment) => attachment.path === undefined) ?? []
  if (held.length === 0) return undefined
  if (!issueId) return 'this agent cannot accept file attachments'
  const ownerUserId = attributionOf(ctx.principal).onBehalfOf
  if (!ownerUserId) return 'file attachments need a person to send them'
  try {
    await ctx.deps.claimUploads(
      issueId,
      held.map((attachment) => ({ uploadId: attachment.id, ownerUserId })),
    )
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  return undefined
}

// biome-ignore lint/suspicious/noExplicitAny: the table is heterogeneous by construction
type Handler = (ctx: SessionCommandCtx, input: any) => unknown

/**
 * One handler per contract. `satisfies` against the contract table's own keys,
 * so adding a contract without a handler — or a handler for a command no
 * contract declares — is a compile error rather than a 404 at runtime.
 */
/** A create whose place is a machine: the launch has found or made the sandbox (POD-9344). */
export type PlacedCreateInput = Omit<CreateInput, 'machineId'> & {
  readonly machineId?: MachineId | undefined
}

/**
 * START A SESSION NOW, in the request (the body `sessions.create` always had).
 * Since POD-6398 the route submits `records.session.create` and the lifecycle
 * launcher runs this after the commit, under the writer's principal; the route
 * runs it directly only when nothing could be submitted.
 */
export async function createSessionNow(
  ctx: SessionCommandCtx,
  input: PlacedCreateInput,
  /** The agent's own checkout beside its task's worktree (POD-9345). */
  own?: OwnCheckout,
) {
  const {
    draftIssue,
    draftArtifacts,
    attachments,
    mutationId: _mutationId,
    cloud: _cloud,
    ...rest
  } = input
  // A shell has no driver to hand files to, so it refuses them before any
  // claim or spawn, as a send to one does (POD-2148).
  if (attachments?.length && rest.agentKind === 'shell') {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'this agent cannot accept file attachments',
    })
  }
  // Explicit placement is gated BEFORE the target is prepared, because the
  // start may clone a repository onto the target machine — a side effect a
  // denied principal must never cause.
  if (rest.machineId !== undefined) ctx.assertMachineUse(rest.machineId)
  const ownership = createdOwnership(ctx.principal)
  if (!ownership.owner)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'session creation requires an accountable human owner',
    })
  // THE NAMED CREDENTIAL, BEFORE ANYTHING IS PREPARED (credential management
  // §9): an id the owner cannot use creates no clone, no draft and no session.
  if (rest.credentialId) {
    if (!ctx.machineSessions.launchCredential)
      throw new Error('credential choice is not wired here')
    await ctx.machineSessions.launchCredential(rest.credentialId, asUserId(ownership.owner))
  }
  const createdDraftId =
    !rest.issueId && draftIssue
      ? (
          await ctx.deps.createDraftIssue(draftIssue.repoPath, rest.agentKind, draftIssue.issueId, {
            ownerUserId: ownership.owner as import('@podium/model').UserId,
            createdByActor: attributionOf(ctx.principal).actor,
            createdByOnBehalfOf: ownership.owner as import('@podium/model').UserId,
          })
        ).id
      : undefined
  const issueId = rest.issueId ?? createdDraftId
  // The draft-issue vessel path produces an OWNED draft, not an ownerless
  // one: the session and its vessel resolve the same owner because they
  // resolve it from the same principal.
  try {
    if (draftArtifacts?.length) {
      if (!createdDraftId)
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'draft artifacts require a newly-created draft issue',
        })
      await ctx.deps.attachDraftArtifacts(createdDraftId, draftArtifacts)
    }
    // The task's files join its issue before the session exists, so the
    // first prompt's row can be staged the moment it is forwarded (POD-2148).
    if (attachments?.length) {
      if (!rest.initialPrompt?.trim())
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'file attachments need a first prompt',
        })
      const refusal = await claimHeldUploads(ctx, issueId, attachments)
      if (refusal) throw new TRPCError({ code: 'BAD_REQUEST', message: refusal })
    }
    return await ctx.machineSessions.createSession({
      ...rest,
      // Where it runs on its machine is the start's, from rows only (POD-8115): a machine that
      // lacks the repository gets its clone in the start's own transaction, and nothing waits.
      ...(own ?? (rest.machineId ? { planTarget: true as const } : {})),
      ...(issueId ? { issueId } : {}),
      ...(attachments?.length ? { initialAttachments: attachments } : {}),
      use: ctx.machineUse,
      spawnedBy: spawnedByFor(ctx.principal),
      ownerUserId: ownership.owner as import('@podium/model').UserId,
      binding: {
        principal: bindingPrincipalFor(ctx.principal),
        ...(ctx.overrideScope && ctx.principal.kind !== 'system'
          ? {
              requestedScope: ctx.principal.capability.scope,
              scopeOverrideConfirmed: true,
            }
          : {}),
      },
    })
  } catch (error) {
    // A discarded draft hands its claimed uploads back to pending (POD-2148);
    // one kept because its session registered keeps them.
    if (createdDraftId) await ctx.deps.discardUnlaunchedDraft(createdDraftId)
    throw error
  }
}

/**
 * `sessions.resume`'s own work under the caller's gates: reuse the row that
 * holds the conversation (resurrecting a parked one) or spawn a fresh session.
 * The `session.launch` executor runs it (POD-6416), with the record's target as
 * the id a fresh spawn takes; the route never runs it in a request.
 */
export async function resumeSessionNow(
  ctx: SessionCommandCtx,
  input: ResumeInput,
  sessionId?: SessionId,
  /** An explicit wake selection for the parked row it lands on (POD-6415). */
  wake?: ExplicitWake,
): Promise<{ sessionId: SessionId }> {
  if (input.machineId !== undefined) ctx.assertMachineUse(input.machineId)
  const ownership = createdOwnership(ctx.principal)
  if (!ownership.owner)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'session resume requires an accountable human owner',
    })
  // A resume landing on an EXISTING row keeps that row's provenance; the stamp
  // here is the fresh-spawn fallback only.
  return await ctx.machineSessions.resumeSession({
    ...input,
    resume: input.resume as ResumeInput['resume'] & { kind: string; value: string },
    use: ctx.machineUse,
    spawnedBy: spawnedByFor(ctx.principal),
    ownerUserId: ownership.owner as import('@podium/model').UserId,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(wake !== undefined ? { wake } : {}),
  })
}

export const SESSION_COMMAND_HANDLERS = {
  create: async (ctx: SessionCommandCtx, input: CreateInput) => {
    // A `session.launch` effect record (POD-6398): the start happens in its
    // run, after its commit; a legacy create's browser bytes are held and named
    // by id (POD-6601). The direct call serves only the plane's hand-built test
    // contexts, which compose no effects.
    const edits = ctx.deps.lifecycleEdits
    if (edits) return await edits.create(input)
    const { machineId, ...create } = input
    if (machineId === CLOUD_PLACE) throw new Error('a start in the cloud is a launch record')
    return await createSessionNow(ctx, { ...create, machineId })
  },

  resume: async (ctx: SessionCommandCtx, input: ResumeInput) => {
    // A `session.launch` record with a resume ref (POD-6416): the reattach,
    // the resurrect or the fresh spawn happen in its run, after its commit.
    // The direct call serves only the plane's hand-built test contexts.
    const edits = ctx.deps.lifecycleEdits
    if (edits) return await edits.resume(input)
    return await resumeSessionNow(ctx, input)
  },

  kill: async (ctx: SessionCommandCtx, input: TargetInput) => {
    // Absent ⇒ the pinned shape: kill neither throws nor tombstones.
    if (!(await ctx.target(input.sessionId, 'sessions.kill'))) return undefined
    const edits = ctx.deps.lifecycleEdits
    if (edits) return await edits.kill(input.sessionId)
    return await ctx.machineSessions.killSession(input)
  },

  hibernate: async (ctx: SessionCommandCtx, input: TargetInput) => {
    if (!(await ctx.target(input.sessionId, 'sessions.hibernate'))) {
      return { ok: false, reason: 'unknown session' }
    }
    const edits = ctx.deps.lifecycleEdits
    if (!edits) return await ctx.machineSessions.hibernateSession(input)
    return (await edits.desire(input.sessionId, 'hibernated', false)) as Awaited<
      ReturnType<SessionCommandServices['hibernateSession']>
    >
  },

  interrupt: async (ctx: SessionCommandCtx, input: InterruptInput) => {
    const target = await ctx.target(input.sessionId, 'sessions.interrupt')
    if (!target) return { ok: false, reason: 'unknown session' }
    // The reservation's body only answers a constant, so it is decided inside
    // the workspace's write transaction like every database write (POD-8100).
    const reserved = input.messageId
      ? (
          await ctx.deps.mutations.apply(
            scopedMutationId(ctx.principal, asMutationId(input.messageId)),
            'sessions.sendText',
            () => ({
              ...INTERRUPTED_SEND,
            }),
          )
        ).outcome === 'applied'
      : false
    // A `session.interrupt` effect record (POD-6397, POD-8016): every client app sees the stop
    // until it ends. It names the session by its full id, which the gate resolved from what may
    // have been a prefix. A context that composes no effect records cannot stop a turn.
    const edits = ctx.deps.lifecycleEdits
    const result: InterruptOutcome = edits
      ? await edits.interrupt({
          sessionId: target.sessionId,
          ...(input.messageId ? { messageId: input.messageId } : {}),
        })
      : { ok: false, reason: 'this server cannot stop turns' }
    // Reserving the not-yet-arrived send still completed the person's stop request.
    return reserved && !result.ok ? { ok: true, requested: 'retraction' } : result
  },

  /**
   * STICKY MODEL / EFFORT ON A RUNNING SESSION (POD-3081).
   *
   * The driver's answer travels back UNFLATTENED: `{ ok, effective }` on a
   * grant, and `{ reason, detail }` on a refusal. A boolean here would throw
   * away the two things the caller needs — whether to say "switched" or "from
   * your next message", and whether the refusal means "pick another value" or
   * "this session cannot do this at all".
   */
  configure: async (
    ctx: SessionCommandCtx,
    input: { sessionId: SessionId; model?: string; effort?: string },
  ) => {
    const target = await ctx.target(input.sessionId, 'sessions.configure')
    if (!target) {
      return await Promise.resolve({ reason: 'not_running' as const, detail: 'unknown session' })
    }
    // The change is a `session.configure` machine command (POD-8065), for the full
    // id the gate resolved. A hand-built context composes no effects: it has
    // nothing that could reach the session's driver.
    const edits = ctx.deps.lifecycleEdits
    if (edits) return await edits.configure({ ...input, sessionId: target.sessionId })
    return { reason: 'not_running' as const, detail: 'no machine command path is composed' }
  },

  resurrect: async (ctx: SessionCommandCtx, input: TargetInput) => {
    if (!(await ctx.target(input.sessionId, 'sessions.resurrect'))) {
      return await Promise.resolve({ ok: false, reason: 'unknown session' })
    }
    const edits = ctx.deps.lifecycleEdits
    if (!edits) return await ctx.machineSessions.resurrectSession(input)
    return (await edits.desire(input.sessionId, 'running', false)) as Awaited<
      ReturnType<SessionCommandServices['resurrectSession']>
    >
  },

  /**
   * ANOTHER CREDENTIAL FOR THE SAME CONVERSATION (credential management §9).
   * The session gate first; the credential is then resolved for the person the
   * session runs for, and the switch is recorded with the caller's person as
   * the one who switched.
   */
  switchCredential: async (ctx: SessionCommandCtx, input: SwitchCredentialInput) => {
    const target = await ctx.target(input.sessionId, 'sessions.switchCredential')
    if (!target) throw new TRPCError({ code: 'NOT_FOUND', message: 'unknown session' })
    const switcher = ctx.deps.credentialSwitch
    const actor = createdOwnership(ctx.principal).owner
    if (!switcher || !actor) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'switching is not available here',
      })
    }
    return await switcher.switchCredential(
      { ...input, sessionId: target.sessionId },
      asUserId(actor),
    )
  },

  sendText: sendHandler('wait', 'sessions.sendText'),

  resumeAndSend: sendHandler('wake', 'sessions.resumeAndSend'),

  answerAskUserQuestion: async (ctx: SessionCommandCtx, input: AnswerInput) => {
    // WHICH HUMAN answered is the transport's answer: the contract's schema
    // carries no identity field, so there is nothing to ignore and nothing to
    // spoof. The pair comes from `ctx.principal`.
    const target = await ctx.target(input.sessionId, 'sessions.answerAskUserQuestion')
    if (!target) return { ok: false }
    // LEGACY(remove-after: 2027-03): app builds before POD-6415 answer on this route; removing it drops their answers.
    // Delivered by the record's run, after its commit (POD-6415), for the full
    // id the gate resolved. The direct call serves only the plane's hand-built
    // test contexts, which compose no effects.
    const edits = ctx.deps.lifecycleEdits
    if (edits) return await edits.answer({ ...input, sessionId: target.sessionId })
    return ctx.machineSessions.answerAskUserQuestion({
      ...input,
      principal: inboxPrincipalFromCommand(ctx.principal),
    })
  },

  continue: async (ctx: SessionCommandCtx, input: TargetInput) => {
    if (!(await ctx.target(input.sessionId, 'sessions.continue'))) return { ok: false }
    return await ctx.deps.continueSession(input)
  },

  /**
   * Clean end, OPERATOR path (POD-382). The refusal is RETURNED, never thrown —
   * POD-379 pins that for tRPC — so an absent target answers with the service's own
   * `unknown session`, which is also what an invisible one must answer once
   * visibility is real. The relay arm keeps its self-stop resolution and its throw;
   * see the contract.
   */
  stop: async (ctx: SessionCommandCtx, input: { sessionId: SessionId; force?: boolean }) => {
    if (!(await ctx.target(input.sessionId, 'sessions.stop'))) {
      return await Promise.resolve({ ok: false, reason: 'unknown session' })
    }
    const edits = ctx.deps.lifecycleEdits
    if (edits) {
      return (await edits.desire(input.sessionId, 'stopped', input.force === true)) as Awaited<
        ReturnType<SessionCommandServices['stopSession']>
      >
    }
    // Thread the transport principal so free-worktree audit comments name the
    // caller rather than system:stop (POD-1344).
    return await ctx.machineSessions.stopSession({ ...input, principal: ctx.principal })
  },

  /**
   * Bytes onto the session's machine, an absolute path back.
   *
   * NO EXISTENCE GATE, deliberately, and this is the one handler where that is a
   * preservation rather than an omission: POD-379 pins that an upload for an
   * unknown session is dispatched to the default machine anyway, and tags the
   * change as POD-1073's. Adding the gate here would silently take a pinned
   * behaviour from another issue.
   *
   * The MACHINE gate is applied, because it is this class's whole point: the bytes
   * land on the machine that runs the session (routing is a must-not-change
   * invariant), so putting them there is the `use` verb. With no owner column yet
   * an ownerless machine still allows — which is exactly POD-379's `willChange`
   * characterization for POD-1079, unchanged by this migration.
   *
   * THE SESSION STILL DECIDES WHEREVER IT CAN (POD-1203). `input.machineId` is
   * consulted only when the session names no machine, so the routing invariant
   * above is untouched and a caller cannot steer a known session's bytes
   * elsewhere. It exists for the home composer, which uploads before its session
   * exists; the gate then runs on the target it actually chose, so the explicit
   * arm is no weaker than the derived one.
   */
  uploadImage: async (
    ctx: SessionCommandCtx,
    input: {
      sessionId: SessionId
      filename: string
      mimeType: string
      dataBase64: string
      machineId?: MachineId
      pending?: true
    },
  ) => {
    const row = await ctx.deps.sessionRow(input.sessionId)
    // Files into an EXISTING session are input to it, which only its own human
    // may give (design §2.3, POD-6283); another person's answers as unknown.
    if (row && !(await ctx.target(input.sessionId, 'sessions.uploadImage'))) {
      return { refusal: { reason: 'unsupported' as const, detail: 'unknown session' } }
    }
    const machineId = row?.machineId ?? input.machineId
    if (machineId !== undefined) ctx.assertMachineUse(machineId)
    // HELD ON THE SERVER (POD-2148): an agent session's upload, and one for a
    // task not created yet, wait here for the send or create that claims them;
    // the agent's machine gets the file when the message is delivered. The ref
    // has no path, and `path: ''` keeps an old client from sending one.
    const agentDriven = row ? await ctx.deps.isAgentDriven(input.sessionId) : false
    if (agentDriven || (!row && input.pending)) {
      const ownerUserId = attributionOf(ctx.principal).onBehalfOf
      if (!ownerUserId) {
        return {
          refusal: {
            reason: 'unsupported' as const,
            detail: 'file attachments need a person to send them',
          },
        }
      }
      const held = await ctx.deps.holdUpload({
        ownerUserId,
        filename: input.filename,
        mediaType: input.mimeType,
        bytes: new Uint8Array(Buffer.from(input.dataBase64, 'base64')),
      })
      const attachment: RuntimeAttachmentRef = {
        id: held.id,
        filename: held.filename,
        mediaType: held.mediaType,
        kind: attachmentKindFor(held.mediaType),
      }
      return { path: '', attachment }
    }

    // A shell's file is placed on its machine by a command (`upload.place`). Its refusal is
    // answered field by field: the route's answer names no daemon type (the api types).
    const placed = await ctx.deps.placeShellImage(input)
    if (!('refusal' in placed)) return { path: placed.path }
    const { reason, detail } = placed.refusal
    return { refusal: { reason, ...(detail === undefined ? {} : { detail }) } }
  },
} satisfies Record<keyof typeof sessionCommandPlane.defs, Handler>

export type SessionCommandKey = keyof typeof SESSION_COMMAND_HANDLERS

/**
 * What one command returns.
 *
 * Derived from the handler table rather than declared beside it: a hand-written
 * result map is a second declaration that drifts silently, and the drift here
 * would land on the CLIENT's inferred tRPC types — where it reads as `unknown`
 * at every call site rather than as an error at the source.
 */
export type SessionCommandResult<K extends SessionCommandKey> = ReturnType<
  (typeof SESSION_COMMAND_HANDLERS)[K]
>

/**
 * Dispatch one command: parse against the CONTRACT's schema, then run its
 * handler behind the gates the contract declares — inside the FRAMEWORK's
 * idempotency envelope.
 *
 * Deliberately the only way in. A transport asks for a command by name; it
 * cannot reach a handler with an unparsed input or with a principal it invented.
 *
 * IDEMPOTENCY IS HERE, ONCE (POD-729), not in the handlers and not in the
 * transports. Two properties fall out of that which a per-handler wrapper never
 * gave us. First, the receipt's proc name is DERIVED from the key rather than
 * spelled by hand at each site — the relay arm used to apply the wrapper again
 * under a locally-spelled name, so one command wrote receipts under two names
 * and neither deduped the other. Second, a NEW command is idempotent by
 * existing: forgetting the wrapper is no longer possible, because there is no
 * wrapper to forget.
 *
 * A command with no `mutationId` in its input is unaffected — `withMutation`
 * with an undefined id runs the function and records nothing, which is what a
 * command that declares no idempotency key means.
 */
export async function dispatchSessionCommand<K extends SessionCommandKey>(
  ctx: SessionCommandCtx,
  key: K,
  rawInput: unknown,
): Promise<Awaited<SessionCommandResult<K>>> {
  const contract = (sessionCommandPlane.defs as Record<string, CommandDef>)[key]
  if (!contract) throw new Error(`unknown session command '${key}'`)
  const handler = SESSION_COMMAND_HANDLERS[key] as (
    ctx: SessionCommandCtx,
    input: unknown,
  ) => SessionCommandResult<K>
  const input = contract.input.parse(rawInput)
  const name = `sessions.${key}`
  // IDEMPOTENCY, FRAMEWORK-OWNED AND APPLIED HERE FOR EVERY COMMAND (POD-382).
  //
  // Scope the outer receipt to the authenticated actor, as SyncWriteEntry does.
  // AFTER the parse and INSIDE the handler's gates: the handler runs its machine
  // `use` and owner checks, so a replay whose grant was revoked is refused by
  // those gates on the way in rather than served out of the dedup cache (ADR 3 D8
  // / readiness §3.1.3 A1). The ledger is entered before the handler and the
  // handler is what re-authorizes, which is the same order the session-state envelope
  // states explicitly.
  //
  // A command whose input carries no `mutationId` passes through unchanged — the
  // ledger's own documented no-dedup case — so this is behaviour-identical for the
  // six lifecycle commands and identical-by-construction for the three that do.
  //
  // UNFENCED (POD-8100): a session command waits for a machine or changes the
  // session held in memory, so it cannot run inside a write transaction. The
  // receipt answers a later retry only and orders nothing (POD-7832): the "once"
  // belongs to the sync write entry point that routes these commands (its
  // receipt is decided in the write transaction), to the sends' message row
  // (POD-8062) and to the launch records, not to this receipt.
  const mutationId = (input as { mutationId?: unknown }).mutationId
  const run = async () =>
    // The handlers' answers differ by command; the cast below names this command's.
    (
      await ctx.deps.mutations.applyUnfenced<unknown>(
        typeof mutationId === 'string'
          ? scopedMutationId(ctx.principal, asMutationId(mutationId))
          : undefined,
        name,
        async () => await handler(ctx, input),
      )
    ).value as Awaited<SessionCommandResult<K>>
  // THE COMMAND'S SESSION IS RESIDENT WHILE IT RUNS (POD-6160 D2f): a parked
  // session is restored from its row for the command, gates included, and may
  // leave memory again once the command has settled.
  const sessionId = (input as { sessionId?: unknown }).sessionId
  const residency = ctx.machine?.residency
  return typeof sessionId === 'string' && residency
    ? await residency.withSession(sessionId as SessionId, name, run)
    : await run()
}
