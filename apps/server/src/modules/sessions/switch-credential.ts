/**
 * SWITCHING A SESSION TO ANOTHER CREDENTIAL (credential management §9;
 * epic plan Task 11; rows only since POD-8118).
 *
 * `sessions.switchCredential` ({@link switchSessionCredential}) reads the session's ROW, resolves
 * the new credential for its harness and machine (a refusal changes nothing), and in ONE
 * transaction writes the credential and the conversation's move on the row
 * (`pending_conversation_move_json`, `conversation-move.ts`), a `switch` event, and what the
 * session's standing asks for. It asks no machine and holds nothing in memory, so any process
 * serves it, an api process included, and it succeeds while the machine is offline:
 *
 * - stopped or hibernated: nothing more; the next wake places the conversation for the new
 *   login (`next-wake`).
 * - between turns: ONE RESTART (POD-7759 part C; ADR 15 D2, D4, D5), a `session.run` command
 *   whose wish says `replace`, created in the same transaction. Its hand-over reads the move from
 *   the row; the daemon stops the process, places the conversation for the target home and
 *   account (POD-6893 §3: the one file, Codex without the old account's reasoning) and starts it
 *   again on the credential the row names, and reports one result (`resume`).
 * - in a turn: the machine process restarts it at the turn's end, from the row
 *   (`CredentialHealth.onTurnBoundary` reads the saved move); `interrupt` also stops the turn
 *   with a `session.interrupt` command in the same transaction (`waitingForTurnEnd`).
 *
 * The run's end clears the move once a run placed it; until then every start places it again.
 *
 * In the machine process, {@link CredentialSwitcher} keeps what follows a restart: where the
 * restart does not come to a running session (the conversation cannot be placed, the new process
 * does not come up, the restart was refused), a new session on the same issue opens with a
 * handoff summary and the old one stops (`handoff`, {@link CredentialSwitcher.restartEnded}). The
 * same restart serves a renewal and a plan token's replacement, with no move: its failure is
 * logged, and nothing hands off.
 *
 * The secret is never read here: the daemon's start material delivers it.
 */

import { randomUUID } from 'node:crypto'
import type { SessionSwitchCredentialInput, SessionSwitchCredentialOutput } from '@podium/commands'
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
import { DEFAULT_HOME_ID, HOME_HARNESSES } from '@podium/protocol'
import { TRPCError } from '@trpc/server'
import { driverFamilyForId } from '../../harness-manifest'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionRow, SessionStore } from '../../store'
import { type AccessDeps, resolveSessionAccess } from '../credentials/access'
import { recordCredentialEvent } from '../credentials/events'
import { type RestartAnswer, type SessionStanding, standingOf } from '../credentials/health'
import { credentialRefusedError } from '../credentials/refusal-error'
import { sessionNowOf } from '../live-readings/session-now'
import { MachineCommandRefusedError } from '../machine-commands'
import {
  accountOf,
  type ConversationMove,
  credentialOfAccount,
  parseConversationMove,
  planConversationMove,
} from './conversation-move'
import { createInterruptCommand } from './interrupt-command'
import { runCommandId } from './run-command'
import { createRunCommand, HANDOFF_OPEN_TEXT } from './run-request'
import type { SessionWriter } from './session-lifecycle-types'
import { SessionRows } from './session-rows'
import type { RestartEnd } from './session-run'

const log = createLogger('server:credential-switch')

/** What a hand-off reads of a session. */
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

// Keep the existing public helper at the server entrypoint; the vendor format lives in its adapter.
export { codexModelProvider } from '@podium/harness/metadata'

/** The home a delivery runs the harness in. */
export const homeIdOfDelivery = (
  delivery: { kind: 'env' } | { kind: 'home'; homeId: string } | undefined,
): string => (delivery?.kind === 'home' ? delivery.homeId : DEFAULT_HOME_ID)

/** The driver a session row asks for, as a launch reads it (`Session.lifecycleDriverRequest`). */
function driverRequestOf(row: SessionRow): string | undefined {
  if (row.requestedDriverId) return row.requestedDriverId
  if (row.selectedDriverId && driverFamilyForId(row.selectedDriverId) === 'server') {
    return row.selectedDriverId
  }
  return undefined
}

async function recordSwitch(
  store: AccessDeps,
  i: {
    sessionId: SessionId
    machineId: MachineId
    actorUserId: UserId
    /** The account the session left (`none`: the harness's own login). */
    from: string
    to: CredentialId | null
    when: 'now' | 'turn-end' | 'next-wake' | 'handoff' | 'taken back'
    handoffSessionId?: SessionId
  },
): Promise<void> {
  await recordCredentialEvent(store, {
    kind: 'switch',
    credentialId: i.to,
    actorUserId: i.actorUserId,
    sessionId: i.sessionId,
    machineId: i.machineId,
    detail: `from ${i.from} to ${accountOf(i.to)} (${i.when}${
      i.handoffSessionId ? `: continued in ${i.handoffSessionId}` : ''
    })`,
  })
}

const refused = (message: string): TRPCError =>
  new TRPCError({ code: 'PRECONDITION_FAILED', message })

/** What the switch request needs: rows and a writer, nothing of a live session. */
export interface SwitchRequestDeps {
  readonly store: SessionStore
  /** The writer of the session's columns (the change log entry with them). */
  readonly writer: SessionWriter
}

/**
 * THE SWITCH, ROWS ONLY (POD-8118). Every read is of a row and every write is in one
 * transaction: the credential and the move (`SessionRows.switchCredential`), the `switch`
 * event, and the restart or the stop of the turn the standing asks for. A switch while another
 * waits for a start keeps the first `fromAccount` (the conversation is still where the first
 * login left it) and the provider it records is the one from that account to the new login; a
 * switch back to that account clears the move.
 */
export async function switchSessionCredential(
  deps: SwitchRequestDeps,
  input: SessionSwitchCredentialInput,
  actorUserId: UserId,
): Promise<SessionSwitchCredentialOutput> {
  const { store } = deps
  const read = await store.sessions.getSession(input.sessionId)
  if (!read || read.deletedAt)
    throw new TRPCError({ code: 'NOT_FOUND', message: 'unknown session' })
  if (read.agentKind === 'shell') throw refused('A shell session runs on no credential.')
  const driverId = driverRequestOf(read)
  const harness = read.agentKind as AgentKind
  const plan = await resolveSessionAccess(store, {
    harness,
    ...(driverId ? { driverId } : {}),
    credentialId: input.credentialId,
    actingUserId: read.ownerUserId as UserId,
    machineId: read.machineId,
    sessionId: read.id,
  })
  if (!plan.ok) throw credentialRefusedError(plan.refusal, plan.message)
  const to = plan.credentialId
  // Only a harness that keeps its conversation in a home has one to move, and only a session
  // with a conversation to resume.
  const moves =
    (HOME_HARNESSES as readonly string[]).includes(read.agentKind) && read.resumeValue !== null
  const rows = new SessionRows(store)
  // The switch's writes are the server's own inside the `sessions.switchCredential` command.
  const committed = await asSystemWrite(
    async () =>
      await deps.writer.commit({
        write: async (scope): Promise<SessionSwitchCredentialOutput> => {
          // The row as it is in this transaction decides: its credential and its standing.
          const row = await store.sessions.getSession(read.id)
          if (!row || row.deletedAt)
            throw new TRPCError({ code: 'NOT_FOUND', message: 'unknown session' })
          // A session under an open move takes no switch (POD-8072): its machine is changing.
          if (row.handoffTargetMachineId) throw refused(HANDOFF_OPEN_TEXT)
          const from = (row.credentialId ?? null) as CredentialId | null
          const standing: SessionStanding = standingOf({
            status: row.status,
            agentState: (await sessionNowOf(store, row.id))?.state,
          })
          // Already on it: nothing to record and nothing to restart.
          if (to === from) {
            return { continuedAs: standing === 'not-running' ? 'next-wake' : 'resume' } as const
          }
          const saved = await rows.switchCredential(scope, row.id, {
            credentialId: to,
            plan: async (stored): Promise<ConversationMove | null> => {
              if (!moves) return null
              // From the account the conversation is still under (a switch saved earlier and not
              // yet placed keeps its account); back where it is, nothing to move.
              return await planConversationMove(
                store,
                harness,
                stored?.fromAccount ?? accountOf(from),
                to,
              )
            },
          })
          if (saved === 'absent')
            throw new TRPCError({ code: 'NOT_FOUND', message: 'unknown session' })
          await recordSwitch(store, {
            sessionId: row.id,
            machineId: row.machineId,
            actorUserId,
            from: accountOf(from),
            to,
            when:
              standing === 'not-running'
                ? 'next-wake'
                : standing === 'in-turn'
                  ? 'turn-end'
                  : 'now',
          })
          if (standing === 'not-running') return { continuedAs: 'next-wake' } as const
          if (standing === 'in-turn') {
            // The machine process restarts it at the turn's end, from the row.
            if (input.whenBusy === 'interrupt') {
              await createInterruptCommand(store, {
                sessionId: row.id,
                machineId: row.machineId,
                onBehalfOf: actorUserId,
              })
            }
            return { continuedAs: 'resume', waitingForTurnEnd: true } as const
          }
          // Between turns: the restart, in this transaction. A machine that takes no more work
          // now leaves the switch saved: the turn's end or the next start places it.
          try {
            await createRunCommand(store, {
              id: runCommandId.fresh(row.id, randomUUID()),
              sessionId: row.id,
              machineId: row.machineId,
              cwd: row.cwd,
              wish: { origin: 'request', replace: true },
            })
          } catch (error) {
            if (!(error instanceof MachineCommandRefusedError)) throw error
            log.warn('a switched session’s restart was refused; the next start places it', {
              sessionId: row.id,
              reason: error.refusal,
            })
            return { continuedAs: 'resume', waitingForTurnEnd: true } as const
          }
          return { continuedAs: 'resume' } as const
        },
      }),
  )
  return committed.result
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

/** What the restart's follow-ups ask of the session lifecycle, in the machine process. Bound in relay.ts. */
export interface CredentialSwitchSessionPort {
  read(sessionId: SessionId): Promise<SwitchSession | undefined>
  standing(sessionId: SessionId): Promise<SessionStanding>
  /**
   * THE RESTART (POD-7759): one `session.run` command with `replace`, created in one
   * transaction; its hand-over reads a saved switch from the row. `ok` once it exists; its end
   * comes to {@link CredentialSwitcher.restartEnded}.
   */
  restart(sessionId: SessionId): Promise<{ ok: boolean; reason?: string }>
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

export interface CredentialSwitchDeps extends SwitchRequestDeps {
  sessions: CredentialSwitchSessionPort
  /** Credential health (`CredentialHealth.restartIfOwed`): a restart its daemon ended `in-turn`
   *  is owed by that row and runs at the turn's end, or now when the turn already ended. */
  restarts: { restartIfOwed(sessionId: SessionId): Promise<void> }
}

export class CredentialSwitcher {
  constructor(private readonly deps: CredentialSwitchDeps) {}

  /** The switch request: rows only ({@link switchSessionCredential}). */
  async switchCredential(
    input: SessionSwitchCredentialInput,
    actorUserId: UserId,
  ): Promise<SessionSwitchCredentialOutput> {
    return await switchSessionCredential(this.deps, input, actorUserId)
  }

  /**
   * THE RESTART WITH RESUME (`CredentialSessionPort.restartWithResume`), for a renewal, a plan
   * token's replacement and a switch saved on the row alike: one `session.run` command with
   * `replace`, which the daemon runs from stop to start on the credential the row names. `ok`
   * once the command exists. A switched session whose restart is refused outright while it is
   * between turns hands off; `ok: false` otherwise makes the caller ask again later.
   */
  async restartWithResume(sessionId: SessionId): Promise<RestartAnswer> {
    const asked = await this.deps.sessions.restart(sessionId)
    if (asked.ok) return { ok: true }
    const movedFrom = await this.pendingMoveFrom(sessionId)
    if (movedFrom === undefined) return asked
    if ((await this.deps.sessions.standing(sessionId)) !== 'between-turns') return asked
    const handoffSessionId = await this.handoff(
      sessionId,
      movedFrom,
      asked.reason ?? 'it could not be restarted',
    )
    return { ok: true, ...(handoffSessionId ? { handoffSessionId } : {}) }
  }

  /**
   * A RESTART ENDED (POD-7759), after the run's end handler wrote its row. Run in the
   * process that heard the end, from the stored command alone:
   *
   * - succeeded: nothing; the `switch` event was written when the switch was asked.
   * - `in-turn` (nothing touched): owed by this ended command (POD-7832), asked again at that
   *   turn's end by whichever machine process hears it, or now when it has already ended; a
   *   switch stays on the row.
   * - a renewal's failure: logged, as before; no hand-off.
   * - a switch's failure: a hand-off with the daemon's reason, unless a newer wish cancelled the
   *   restart (that wish decides; the row names the new credential for the next start) or the
   *   old process was not touched and no longer runs. One refused because the conversation is
   *   gone takes the switch back and leaves the process alone (POD-9290).
   */
  async restartEnded(ended: RestartEnd): Promise<void> {
    const { sessionId } = ended
    if (ended.failure === undefined) return
    if (ended.inTurn) {
      await this.deps.restarts.restartIfOwed(sessionId)
      return
    }
    // The plan the run carried, or (a restart refused before its plan was made) the switch the
    // row still holds: a failed end keeps it.
    const movedFrom = ended.movedFrom ?? (await this.pendingMoveFrom(sessionId))
    if (movedFrom === undefined) {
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
    // THE CONVERSATION IS GONE AND NOTHING WAS TOUCHED (POD-9290): the running process alone still
    // knows it, and a hand-off would stop it. The switch is taken back instead.
    if (!ended.oldStopped && ended.result.step === 'conversation') {
      await this.takeBack(sessionId, movedFrom, ended.failure)
      return
    }
    if (!ended.oldStopped && (await this.deps.sessions.read(sessionId))?.status !== 'live') return
    await this.handoff(sessionId, movedFrom, ended.failure)
  }

  /**
   * A SWITCH THAT CANNOT HAPPEN: the row names the credential the process runs on again, and the
   * saved move is cleared, unless another switch was asked meanwhile (that one decides).
   */
  private async takeBack(sessionId: SessionId, fromAccount: string, reason: string): Promise<void> {
    const { store, writer } = this.deps
    const taken = await asSystemWrite(
      async () =>
        await writer.commit({
          write: async (scope): Promise<boolean> => {
            const row = await store.sessions.getSession(sessionId)
            // The row, not the session in memory: that one still reads `starting` here.
            if (!row || row.deletedAt || row.status !== 'live') return false
            const move = parseConversationMove(row.pendingConversationMoveJson)
            const to = (row.credentialId ?? null) as CredentialId | null
            if (move?.fromAccount !== fromAccount || move.toAccount !== accountOf(to)) return false
            const credentialId = credentialOfAccount(fromAccount)
            await new SessionRows(store).switchCredential(scope, sessionId, {
              credentialId,
              plan: async () => null,
            })
            await recordSwitch(store, {
              sessionId,
              machineId: row.machineId,
              actorUserId: row.ownerUserId as UserId,
              from: accountOf(to),
              to: credentialId,
              when: 'taken back',
            })
            return true
          },
        }),
    )
    log.warn('a switched session keeps its login: its conversation cannot be resumed', {
      sessionId,
      reason,
      takenBack: taken.result,
    })
  }

  /** The account a switch saved on the row moves the conversation from, if one is saved. */
  private async pendingMoveFrom(sessionId: SessionId): Promise<string | undefined> {
    const row = await this.deps.store.sessions.getSession(sessionId)
    if (!row || row.deletedAt || !row.pendingConversationMoveJson) return undefined
    return parseConversationMove(row.pendingConversationMoveJson)?.fromAccount
  }

  /**
   * THE HAND-OFF: the tail of the transcript from the machine, a new session on the credential
   * the row names with a summary as its first prompt, the old session stopped, and a `switch`
   * event naming the new one.
   */
  private async handoff(
    sessionId: SessionId,
    fromAccount: string,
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
    await recordSwitch(this.deps.store, {
      sessionId,
      machineId: session.machineId,
      actorUserId: session.ownerUserId,
      from: fromAccount,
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
}
