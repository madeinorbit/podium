/**
 * SWITCHING A SESSION TO ANOTHER CREDENTIAL (credential management §9;
 * epic plan Task 11).
 *
 * `sessions.switchCredential`: resolve the new credential for the session's
 * harness and machine (a refusal changes nothing), record it on the session
 * with a `switch` event, then
 *
 * - stopped or hibernated: nothing more; the next wake resolves the stored
 *   credential (`next-wake`). When the machine is connected the conversation is
 *   placed for it now; otherwise the wake places it (`placeConversation`).
 * - between turns: ONE RESTART (POD-7759 part C; ADR 15 D2, D4, D5): a
 *   `session.run` command whose wish says `replace` and carries the move (the
 *   account the conversation leaves, the model provider to record). The daemon
 *   stops the process, places the conversation for the target home and account
 *   (POD-6893 §3: the one file, Codex without the old account's reasoning) and
 *   starts it again on the credential the row names, and reports one result.
 *   The answer is `resume` as soon as the command exists; nothing here waits for
 *   the process.
 * - in a turn: `wait` asks for the same at the turn's end (credential health's
 *   wait, in memory); `interrupt` stops the turn first. Nothing is dropped
 *   without one of the two having been chosen.
 * - where the restart does not come to a running session (the conversation
 *   cannot be placed, the new process does not come up, the restart was refused):
 *   when it ends, a new session on the same issue opens with a handoff summary
 *   and the old one stops (`handoff`, {@link CredentialSwitcher.restartEnded}).
 *
 * The same restart serves a renewal and a plan token's replacement, with no move:
 * its failure is logged, and nothing hands off.
 *
 * The secret is never read here: the daemon's start material delivers it.
 */

import type { SessionSwitchCredentialInput, SessionSwitchCredentialOutput } from '@podium/commands'
import { codexModelProviderChange } from '@podium/harness/metadata'
import { createLogger } from '@podium/logger'
import type {
  AgentKind,
  CredentialId,
  IssueId,
  MachineId,
  ResumeRef,
  SessionId,
  UserId,
} from '@podium/model'
import {
  CAP_CONVERSATION_PREPARE,
  type ConversationPrepareRequestMessage,
  type ConversationPrepareResultMessage,
  DEFAULT_HOME_ID,
  HOME_HARNESSES,
  type HomeHarness,
  homeCapabilities,
} from '@podium/protocol'
import type { SessionRunMove } from '@podium/protocol/daemon'
import { TRPCError } from '@trpc/server'
import { type AccessDeps, resolveSessionAccess } from '../credentials/access'
import { recordCredentialEvent } from '../credentials/events'
import type { RestartAnswer, SessionStanding } from '../credentials/health'
import { credentialRefusedError } from '../credentials/refusal-error'
import type { RestartEnd } from './session-run'

const log = createLogger('server:credential-switch')

/** The account name of the harness's own login on the wire. */
const NO_CREDENTIAL = 'none'

const accountOf = (credentialId: CredentialId | null | undefined): string =>
  credentialId ?? NO_CREDENTIAL

/** What a switch reads of a session. */
export interface SwitchSession {
  sessionId: SessionId
  agentKind: AgentKind
  machineId: MachineId
  ownerUserId: UserId
  credentialId: CredentialId | null
  cwd: string
  resume?: ResumeRef
  status: 'starting' | 'live' | 'hibernated' | 'exited'
  driverId?: string
  issueId?: IssueId
  title?: string
}

export interface ConversationPlacementPort {
  daemonSupports(machineId: MachineId, capability: string): boolean
  conversationPrepare(
    input: Omit<ConversationPrepareRequestMessage, 'type' | 'requestId'>,
    machineId: MachineId,
  ): Promise<Omit<ConversationPrepareResultMessage, 'type' | 'requestId'>>
}

export type Placement =
  | { kind: 'skipped' }
  | { kind: 'placed'; placed: string; droppedReasoning: boolean }
  | { kind: 'failed'; error: string }

/**
 * Put the session's conversation where a resume in `toHomeId` on `account`
 * finds it. Skipped for a harness that keeps no conversation in a home, a
 * session with nothing to resume, and a daemon that does not offer it.
 */
export async function placeConversation(
  port: ConversationPlacementPort,
  session: Pick<SwitchSession, 'sessionId' | 'agentKind' | 'machineId' | 'cwd' | 'resume'>,
  to: { credentialId: CredentialId | null; homeId: string; delivery?: 'env' | 'home' },
  fromCredentialId?: CredentialId | null,
  modelProvider?: string,
): Promise<Placement> {
  if (!(HOME_HARNESSES as readonly string[]).includes(session.agentKind)) return { kind: 'skipped' }
  if (!session.resume) return { kind: 'skipped' }
  if (!port.daemonSupports(session.machineId, CAP_CONVERSATION_PREPARE)) return { kind: 'skipped' }
  // A daemon that keeps no homes of this harness keeps its conversations
  // where they always were; it is not asked to move one.
  const homeCaps = homeCapabilities(session.agentKind as HomeHarness)
  if (!homeCaps.every((cap) => port.daemonSupports(session.machineId, cap))) {
    return { kind: 'skipped' }
  }
  const result = await port.conversationPrepare(
    {
      sessionId: session.sessionId,
      agentKind: session.agentKind,
      cwd: session.cwd,
      resume: session.resume,
      toHomeId: to.homeId,
      ...(to.delivery !== undefined ? { toDelivery: to.delivery } : {}),
      account: accountOf(to.credentialId),
      ...(fromCredentialId !== undefined ? { fromAccount: accountOf(fromCredentialId) } : {}),
      ...(modelProvider !== undefined ? { modelProvider } : {}),
    },
    session.machineId,
  )
  if (!result.ok) return { kind: 'failed', error: result.error ?? 'the machine could not place it' }
  return {
    kind: 'placed',
    placed: result.placed ?? 'in-place',
    droppedReasoning: result.droppedReasoning === true,
  }
}

// Keep the existing public helper at the server entrypoint; the vendor format lives in its adapter.
export { codexModelProvider } from '@podium/harness/metadata'

/** The home a delivery runs the harness in. */
export const homeIdOfDelivery = (
  delivery: { kind: 'env' } | { kind: 'home'; homeId: string } | undefined,
): string => (delivery?.kind === 'home' ? delivery.homeId : DEFAULT_HOME_ID)

/** What the switch asks of the session lifecycle. Bound in relay.ts. */
export interface CredentialSwitchSessionPort {
  read(sessionId: SessionId): Promise<SwitchSession | undefined>
  standing(sessionId: SessionId): Promise<SessionStanding>
  /** Store the credential on the session's record. */
  record(sessionId: SessionId, credentialId: CredentialId | null): Promise<void>
  /**
   * THE RESTART (POD-7759): one `session.run` command with `replace` (and a switch's move),
   * created in one transaction. `ok` once it exists; its end comes to {@link
   * CredentialSwitcher.restartEnded}.
   */
  restart(sessionId: SessionId, move?: SessionRunMove): Promise<{ ok: boolean; reason?: string }>
  interrupt(sessionId: SessionId): Promise<{ ok: boolean; reason?: string }>
  stop(sessionId: SessionId): Promise<void>
  /** The latest user and agent messages, oldest first. */
  transcriptTail(sessionId: SessionId, limit: number): Promise<{ role: string; text: string }[]>
  /** A new session continuing `from` on `credentialId`, with `prompt` as its first turn. */
  startHandoff(input: {
    from: SwitchSession
    credentialId: CredentialId | null
    prompt: string
  }): Promise<SessionId>
}

export interface CredentialSwitchDeps {
  store: AccessDeps
  sessions: CredentialSwitchSessionPort
  /** Credential health's scheduler (`CredentialHealth.restartAtTurnBoundary`): it calls
   *  {@link CredentialSwitcher.restartWithResume} now, answering what it said, or at the turn's
   *  end, answering nothing. */
  restarts: { restartAtTurnBoundary(sessionId: SessionId): Promise<RestartAnswer | undefined> }
  placement: ConversationPlacementPort
}

/** The transcript items a handoff summary carries. */
export const HANDOFF_TAIL = 30
const HANDOFF_ITEM_CHARS = 2_000

/** The first turn of a session that continues a conversation it could not resume. */
export function handoffPrompt(
  from: Pick<SwitchSession, 'sessionId' | 'title'>,
  tail: readonly { role: string; text: string }[],
  reason: string,
): string {
  const lines = tail.map((item) => {
    const text =
      item.text.length > HANDOFF_ITEM_CHARS
        ? `${item.text.slice(0, HANDOFF_ITEM_CHARS)}…`
        : item.text
    return `[${item.role}] ${text}`
  })
  return [
    `You continue the work of session ${from.sessionId}${from.title ? ` ("${from.title}")` : ''}, which moved to another credential and could not resume its conversation (${reason}).`,
    'Its latest messages follow, oldest first. Read them, then carry on with the work where it stopped.',
    '',
    ...(lines.length ? lines : ['(no messages could be read)']),
  ].join('\n')
}

const refused = (message: string): TRPCError =>
  new TRPCError({ code: 'PRECONDITION_FAILED', message })

export class CredentialSwitcher {
  /**
   * Switches whose restart waits for the turn's end (credential health's wait, in memory): the
   * move the restart carries. Gone once the restart command exists; an `in-turn` end puts it
   * back from the command.
   */
  private readonly moves = new Map<SessionId, SessionRunMove>()

  constructor(private readonly deps: CredentialSwitchDeps) {}

  /** Whether a switch is waiting for this session's restart. */
  waiting(sessionId: SessionId): boolean {
    return this.moves.has(sessionId)
  }

  async switchCredential(
    input: SessionSwitchCredentialInput,
    actorUserId: UserId,
  ): Promise<SessionSwitchCredentialOutput> {
    const session = await this.deps.sessions.read(input.sessionId)
    if (!session) throw new TRPCError({ code: 'NOT_FOUND', message: 'unknown session' })
    if (session.agentKind === 'shell') throw refused('A shell session runs on no credential.')
    const plan = await resolveSessionAccess(this.deps.store, {
      harness: session.agentKind,
      ...(session.driverId ? { driverId: session.driverId } : {}),
      credentialId: input.credentialId,
      actingUserId: session.ownerUserId,
      machineId: session.machineId,
      sessionId: session.sessionId,
    })
    if (!plan.ok) throw credentialRefusedError(plan.refusal, plan.message)
    const from = session.credentialId
    const to = plan.credentialId
    const standing = await this.deps.sessions.standing(session.sessionId)
    // Already on it: nothing to record and nothing to restart.
    if (to === from) return { continuedAs: standing === 'not-running' ? 'next-wake' : 'resume' }
    await this.deps.sessions.record(session.sessionId, to)
    await this.event(session.sessionId, session.machineId, actorUserId, {
      from: accountOf(from),
      to,
      when: standing === 'not-running' ? 'next-wake' : standing === 'in-turn' ? 'turn-end' : 'now',
    })
    const modelProvider = await this.providerChange(session.agentKind, from, to)

    if (standing === 'not-running') {
      // Placed now while the machine is here; otherwise the wake places it.
      await placeConversation(
        this.deps.placement,
        session,
        {
          credentialId: to,
          homeId: homeIdOfDelivery(plan.delivery),
          ...(plan.delivery ? { delivery: plan.delivery.kind } : {}),
        },
        from,
        modelProvider,
      ).catch((err: unknown) => {
        log.warn('placing a stopped session’s conversation failed; the wake retries', {
          sessionId: session.sessionId,
          err,
        })
      })
      return { continuedAs: 'next-wake' }
    }
    this.moves.set(session.sessionId, {
      fromAccount: accountOf(from),
      ...(modelProvider !== undefined ? { modelProvider } : {}),
      by: actorUserId,
    })
    if (standing === 'in-turn' && input.whenBusy === 'interrupt') {
      const stopped = await this.deps.sessions.interrupt(session.sessionId)
      if (!stopped.ok) {
        log.warn('could not stop the turn for a switch; it waits for the turn end', {
          sessionId: session.sessionId,
          reason: stopped.reason,
        })
      }
    }
    // ONE RESTART PATH (credential health, epic Tasks 13 and 15): it runs the
    // restart now between turns, or at the turn's end, through
    // `restartWithResume` below. Nothing here waits for the process.
    const answer = await this.deps.restarts.restartAtTurnBoundary(session.sessionId)
    if (answer?.handoffSessionId) {
      return { continuedAs: 'handoff', handoffSessionId: answer.handoffSessionId }
    }
    if (answer?.ok) return { continuedAs: 'resume' }
    return { continuedAs: 'resume', waitingForTurnEnd: true }
  }

  /**
   * THE RESTART WITH RESUME (`CredentialSessionPort.restartWithResume`), for a renewal, a plan
   * token's replacement and a switch alike: one `session.run` command with `replace`, which the
   * daemon runs from stop to start on the credential the row names; for a switch it carries the
   * move. `ok` once the command exists. A switch whose restart is refused outright hands off;
   * `ok: false` with the session in a turn makes the caller wait for the turn's end and ask again.
   */
  async restartWithResume(sessionId: SessionId): Promise<RestartAnswer> {
    const move = this.moves.get(sessionId)
    const asked = await this.deps.sessions.restart(sessionId, move)
    if (asked.ok) {
      // The move travels in the command now; its end brings it back if it must wait again.
      this.moves.delete(sessionId)
      return { ok: true }
    }
    if (!move || (await this.deps.sessions.standing(sessionId)) === 'in-turn') return asked
    this.moves.delete(sessionId)
    const handoffSessionId = await this.handoff(
      sessionId,
      move,
      asked.reason ?? 'it could not be restarted',
    )
    return { ok: true, ...(handoffSessionId ? { handoffSessionId } : {}) }
  }

  /**
   * A RESTART ENDED (POD-7759), after the run's end handler wrote its row. Run in the
   * process that heard the end, from the stored command alone:
   *
   * - succeeded: nothing; the `switch` event was written when the switch was asked.
   * - `in-turn` (nothing touched): asked again at that turn's end, with the same move.
   * - a renewal's failure: logged, as before; no hand-off.
   * - a switch's failure: a hand-off with the daemon's reason, unless a newer wish cancelled the
   *   restart (that wish decides; the row names the new credential for the next start) or the
   *   old process was not touched and no longer runs.
   */
  async restartEnded(ended: RestartEnd): Promise<void> {
    const { sessionId } = ended
    if (ended.failure === undefined) return
    if (ended.inTurn) {
      if (ended.move) this.moves.set(sessionId, ended.move)
      await this.deps.restarts.restartAtTurnBoundary(sessionId)
      return
    }
    if (!ended.move) {
      log.warn('session did not restart after its credential was renewed', {
        sessionId,
        reason: ended.failure,
      })
      return
    }
    if (ended.command.cancelRequested) {
      log.info('a switched session’s restart was cancelled by a newer wish', { sessionId })
      return
    }
    if (!ended.oldStopped && (await this.deps.sessions.read(sessionId))?.status !== 'live') return
    await this.handoff(sessionId, ended.move, ended.failure)
  }

  /** The provider a Codex thread must record, when the switch changes it. */
  private async providerChange(
    harness: AgentKind,
    from: CredentialId | null,
    to: CredentialId | null,
  ): Promise<string | undefined> {
    const typeOf = async (id: CredentialId | null) =>
      id ? (await this.deps.store.credentials.get(id))?.type : undefined
    return await codexModelProviderChange(harness, async () => ({
      from: await typeOf(from),
      to: await typeOf(to),
    }))
  }

  /**
   * THE HAND-OFF: the tail of the transcript from the machine, a new session on the credential
   * the row names with a summary as its first prompt, the old session stopped, and a `switch`
   * event naming the new one.
   */
  private async handoff(
    sessionId: SessionId,
    move: SessionRunMove,
    reason: string,
  ): Promise<SessionId | undefined> {
    const session = await this.deps.sessions.read(sessionId)
    if (!session) return undefined
    const to = session.credentialId
    const tail = await this.deps.sessions.transcriptTail(sessionId, HANDOFF_TAIL).catch(() => [])
    const handoffSessionId = await this.deps.sessions.startHandoff({
      from: session,
      credentialId: to,
      prompt: handoffPrompt(session, tail, reason),
    })
    await this.deps.sessions.stop(sessionId)
    await this.event(sessionId, session.machineId, move.by ?? session.ownerUserId, {
      from: move.fromAccount,
      to,
      when: 'handoff',
      handoffSessionId,
    })
    log.info('a switched session continued in a new session', {
      sessionId,
      handoffSessionId,
      reason,
    })
    return handoffSessionId
  }

  private async event(
    sessionId: SessionId,
    machineId: MachineId,
    actorUserId: UserId,
    i: {
      /** The account the session left (`none`: the harness's own login). */
      from: string
      to: CredentialId | null
      when: 'now' | 'turn-end' | 'next-wake' | 'handoff'
      handoffSessionId?: SessionId
    },
  ): Promise<void> {
    await recordCredentialEvent(this.deps.store, {
      kind: 'switch',
      credentialId: i.to,
      actorUserId,
      sessionId,
      machineId,
      detail: `from ${i.from} to ${accountOf(i.to)} (${i.when}${
        i.handoffSessionId ? `: continued in ${i.handoffSessionId}` : ''
      })`,
    })
  }
}
