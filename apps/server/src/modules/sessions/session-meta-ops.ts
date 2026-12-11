/**
 * Session meta mutations (POD-1396): the machine process's offer clear, snooze,
 * read/unread, auto-archive, continue and transcript path. A request's archive,
 * work state, issue and offer are row writes (`session-column-writes.ts`, POD-8156).
 * Dispose: none.
 */

import type { Attribution, IssueId, SessionId, TranscriptItem, UserId } from '@podium/model'
import { asUserId } from '@podium/model'
import type { ObservationInputOrigin } from '@podium/protocol'
import type { MutationLedgerPort } from '@podium/sync'
import type { SessionStore } from '../../store'
import { afterCommit } from '../../store/executor/executor'
import type { MachinesService } from '../machines/service'
import type { MessageWriter } from '../messages/writer'
import type { SessionRepository } from './repository'
import type { Session, SessionDurableState } from './session'
import type { SessionWriter } from './session-lifecycle-types'
import type { SessionStateRegistry } from './session-state/registry'
import type { SessionTeardown } from './session-teardown'
import type { SessionUserState } from './session-user-state'
import type { SessionView } from './view'

export interface SessionMetaOpsPorts {
  broadcastSessions(): void
  now(): number
  repository: Pick<SessionRepository, 'write'>
  sessionTeardown: Pick<SessionTeardown, 'tryAutoArchiveStoppedObserved'>
  sessions: Map<SessionId, Session>
  /** A person's read marks and snoozes, by row (POD-8157). */
  userState: Pick<
    SessionUserState,
    'markRead' | 'markUnread' | 'setSnooze' | 'clearSnooze' | 'clearAllSnoozes'
  >
  store: SessionStore
  toPtyInput: MachinesService['toPtyInput']
  /**
   * Send an agent's continue as a message from `system:auto-continue`, one per
   * errored turn (POD-4846). Optional only as a fixture affordance, and the
   * missing case REFUSES rather than confirming: a continue that cannot be
   * delivered must say so.
   */
  sendContinue?: (
    writer: MessageWriter,
    input: {
      sessionId: SessionId
      erroredTurn: string
    },
  ) => Promise<{ ok: boolean; reason?: string }>
  view: Pick<SessionView, 'principalForTrustedUser' | 'overlay' | 'wire' | 'buildProjectionPass'>
}

export class SessionMetaOps {
  constructor(private readonly ports: SessionMetaOpsPorts) {}

  /** Clear a session's agent action offer (explicit `offer clear`
   *  or auto-clear on the next user turn). Skips work when nothing changes. */
  async clearOffer(writer: SessionWriter, sessionId: SessionId): Promise<void> {
    const session = this.ports.sessions.get(sessionId)
    // ASKED, NOT DONE [POD-3330]. This used to CLEAR the live offer and read the
    // answer out of the mutation, which put the clear on the shared object
    // before — and, on a durable failure, without — the commit that makes it
    // true. The question it was really asking is whether there is anything to
    // clear, and that is a read.
    const clearedInMemory = session?.offer !== undefined
    // The DURABLE row can outlive the in-memory offer, so memory alone cannot
    // answer "is there anything to clear". It happens for real: `listOffers`
    // DROPS a row whose `actions` JSON is corrupt (store/sessions.ts, "corrupt
    // row -> treat as no offer"), so boot leaves `session.offer` undefined while
    // `offerCreatedAt` — which reads `created_at` without parsing `actions` —
    // still returns its stamp. That row would otherwise survive every turn and
    // every restart. `dismissOffer` reads the row for the same reason.
    //
    // Ordering is deliberate: the read only happens when memory had nothing, so
    // the callers that clear a standing offer (the turn path, the daemon's
    // staleness clears, `retireIssueOffers` — all of which gate on
    // `session.offer !== undefined` first) never pay a SQLite hit per turn.
    // Those callers therefore never retire a corrupt row; only `podium offer
    // clear` and `dismissOffer` reach it, and widening their guards to this
    // read is not worth a per-turn query.
    if (
      !clearedInMemory &&
      (await this.ports.store.sessions.offerCreatedAt(sessionId)) === undefined
    )
      return
    if (!session) {
      await writer.commit({
        write: async (scope) => await this.ports.store.sessions.clearOffer(scope, sessionId),
      })
      return
    }
    // ONE transaction for the DELETE and the change that announces it. Clients
    // hold the last SessionMeta they were sent, so a durable clear that captures
    // no change leaves the offer on screen until a reload — `broadcastSessions()`
    // flushes captures, it does not create one. Going through `persist` rather
    // than a bare DELETE plus a dirty mark also keeps the two from being able to
    // disagree: a rolled-back commit cannot leave the row deleted, and the
    // session's captured durable state is refreshed in the same breath.
    await this.ports.repository.write(
      writer,
      session,
      (draft: SessionDurableState) => {
        draft.offer = undefined
      },
      (scope) => this.ports.store.sessions.clearOffer(scope, sessionId),
    )
    this.ports.broadcastSessions()
  }

  /** Agent kind may be omitted — the settings default decides ('auto' = Claude Code).
   *  `initialPrompt` hands the fresh session the human's first prompt: for argv-capable
   *  agents (claude/codex/grok) it rides the launch command (`claude "<prompt>"`,
   *  race-free); prompts with files and other harnesses use the durable delivery queue. */
  /** Create a session: resolve the request, then spawn it. Delegated to
   *  {@link SessionStart}, which owns both halves. */

  /**
   * Snooze a session for ONE USER (POD-380). Snooze is per-user state keyed
   * `(userId, sessionId)`; `userId` is required so no caller can write a row
   * without saying whose it is.
   *
   * There is no live mirror any more (POD-1076): the broadcast projection reads
   * `viewerOverlay`, so the only thing this writes is the durable row. The
   * projection is still unscoped (ADR 2 D2) and therefore still serves one named
   * viewer, but that choice now lives in ONE method instead of on every session.
   */
  async setSnooze(
    writer: SessionWriter,
    {
      userId,
      sessionId,
      until,
    }: {
      userId: UserId
      sessionId: SessionId
      until: string | null
    },
  ): Promise<void> {
    return this.ports.userState
      .setSnooze(
        writer,
        await this.ports.view.principalForTrustedUser(asUserId(userId)),
        sessionId,
        until,
      )
      .then(() => undefined)
  }

  async clearSnooze(writer: SessionWriter, userId: UserId, sessionId: SessionId): Promise<void> {
    return this.ports.userState
      .clearSnooze(
        writer,
        await this.ports.view.principalForTrustedUser(asUserId(userId)),
        sessionId,
      )
      .then(() => undefined)
  }

  /**
   * OWNER + GRANTS of a session, for the owner-or-grant policy (POD-380).
   *
   * `undefined` means the session does not exist — which the session-state envelope
   * treats identically to a denial (§3.1.5's consistent-error rule).
   *
   * Session rows still have no `owner` column, so existing sessions use
   * the instance's first-admin identity as a transitional owner. This is the ONE place
   * that answer is given; POD-1070 ownership work replaces it here rather than
   * in eleven handlers.
   */

  async markSessionRead(
    writer: SessionWriter,
    userId: UserId,
    sessionId: SessionId,
  ): Promise<void> {
    return this.ports.userState
      .markRead(writer, await this.ports.view.principalForTrustedUser(asUserId(userId)), sessionId)
      .then(() => undefined)
  }

  /** Mark this session UNREAD again (issue #138, the email-style inverse of
   *  markSessionRead): DELETE the actor's marker so the derived `unread` (readAt
   *  null ⇒ unread) flips back to true, then broadcast. Marking MY copy unread
   *  never touches yours. No-op for an unknown session. */
  async markSessionUnread(
    writer: SessionWriter,
    userId: UserId,
    sessionId: SessionId,
  ): Promise<void> {
    return this.ports.userState
      .markUnread(
        writer,
        await this.ports.view.principalForTrustedUser(asUserId(userId)),
        sessionId,
      )
      .then(() => undefined)
  }

  /**
   * Re-arm unread for EVERY reader of a session (POD-1076).
   *
   * A terminal transition used to null the one `read_at` column, which re-armed
   * unread for the whole instance because there was only one marker. Per-user
   * that is a delete across every reader's row, which is what this does — the
   * behaviour is unchanged; what changed is that it is now a statement about all
   * readers rather than an accident of there being one.
   */

  tryAutoArchiveStoppedObserved(
    observed: {
      sessionId: SessionId
      issueId: IssueId | null
      stoppedAt: string
      readerUserId: UserId
      archived: false
    },
    nowMs: number,
  ): ReturnType<SessionTeardown['tryAutoArchiveStoppedObserved']> {
    return this.ports.sessionTeardown.tryAutoArchiveStoppedObserved(observed, nowMs)
  }

  /** `writer` is whoever asked: the `sessions.continue` command's own, or the
   *  auto-continue controller's (POD-6602). The continue is a message. */
  async continueSession(
    writer: MessageWriter,
    {
      sessionId,
    }: {
      sessionId: SessionId
    },
  ): Promise<{ ok: boolean; reason?: string }> {
    const session = this.ports.sessions.get(sessionId)
    if (!session) return { ok: false }
    // Status gate as well as phase: a session can read 'errored' while its
    // process is already gone (hibernated/exited), where typing 'continue' would
    // vanish into a dead PTY yet still report ok. Only a running session can retry.
    if (session.status !== 'live' && session.status !== 'starting') return { ok: false }
    if (session.agentState?.phase !== 'errored') return { ok: false }
    // An agent's continue is a message (POD-4846; the contract send it
    // replaces was POD-4279's): stored, one per errored turn, delivered like
    // every other send. A raw 'continue\r' typed at a session with no PTY
    // bridge is bytes into nothing answered ok:true. Plain-terminal shells
    // (POD-4278) keep the raw keystroke — they have no driver to call.
    // The daemon's activity keeper counts the continue as input (POD-7679): a turn it starts, or
    // the keystroke it hands to a shell.
    if (session.agentKind !== 'shell') {
      const send = this.ports.sendContinue
      if (!send) return { ok: false }
      // The errored turn: the runtime gate's turn epoch when the session has
      // one, else the moment it entered the errored phase.
      const checkpoint = await this.ports.store.events.runtimeEventCheckpoint(sessionId)
      const erroredTurn = checkpoint
        ? `epoch:${checkpoint.turnEpoch}`
        : `since:${session.agentState.since}`
      const result = await send(writer, { sessionId, erroredTurn })
      if (result.ok) return { ok: true }
      return { ok: false, ...(result.reason !== undefined ? { reason: result.reason } : {}) }
    }
    // The keystroke waits for the commit of the write it belongs to (POD-6416,
    // ADR 2 D10): `sessions.continue` runs inside the entry point's unit of
    // work, and a rolled-back continue must type nothing. Outside a unit it is
    // typed now, as before.
    const machineId = session.machineId
    afterCommit(() => {
      this.ports.toPtyInput(machineId, {
        sessionId,
        inputOrigin: 'auto_continue',
        bytes: Buffer.from('continue\r'),
      })
    }, 'session-continue-keystroke')
    return { ok: true }
  }

  /** Durable session-state command envelope, built lazily over the module port. */
  sessionStateRegistry: SessionStateRegistry | undefined

  transcriptFor(sessionId: SessionId): TranscriptItem[] {
    return this.ports.sessions.get(sessionId)?.terminal.transcriptItems() ?? []
  }

  /** Raw fan-out to every connected client. Typed LIVE-ONLY (modules/
   *  message-class, issue #190): durable entity messages must go through the
   *  write funnel's publish tail instead, so passing one here is a type error.
   *  `exceptClientId` skips the originator (draft echo suppression).
   *
   *  The MECHANISM is the gateway registry's (POD-390); this method is the
   *  feature's typed entry point to it, and the LiveServerMessage constraint is
   *  why it stays a method rather than becoming a call to `registry.broadcast`
   *  at 8 sites — the registry deliberately has no opinion about message class. */

  private readonly mutations!: MutationLedgerPort

  /**
   * IDEMPOTENCY IS NOT THIS SERVICE'S ANYMORE (POD-382).
   *
   * `withMutation(mutationId, proc, fn)` lived here and every session write, plus
   * the whole issue registry through an injected reference to it, wrapped itself in
   * it. It is now `@podium/sync`'s `MutationLedger` — one implementation, called by
   * the command envelopes (`SessionStateRegistry.execute`, `dispatchSessionCommand`,
   * `IssueCommandCtx.withMutation`) AFTER they authorize, never by a handler.
   *
   * Deliberately not re-exposed as a delegating method: a method here is a seam a
   * new write can wrap itself in, which is exactly the per-proc shape POD-312 set
   * out to delete. The service holds {@link SessionLifecycle.mutations} privately
   * for the session-state envelope it builds and offers no public wrapper.
   */

  async prepareInboxSend(
    writer: SessionWriter,
    sessionId: SessionId,
    attribution: Attribution,
    kind: 'text' | 'answer',
    origin: ObservationInputOrigin = 'controller',
  ): Promise<void> {
    const session = this.ports.sessions.get(sessionId)
    if (!session) return
    await this.ports.userState.clearAllSnoozes(writer, sessionId)
    // A PERSON sending into the session moves the conversation past the offer.
    // Mail delivery, a cron/automation wake or an auto-continue is not a person
    // — it must leave a standing offer for the human who has not seen it yet
    //, the same rule the turn path applies.
    const userSend = origin === 'human' || origin === 'controller'
    if (userSend && session.offer !== undefined) await this.clearOffer(writer, sessionId)
    await this.ports.store.events.appendEvent({
      ts: new Date(this.ports.now()).toISOString(),
      kind: kind === 'answer' ? 'session.inbox.answer' : 'session.inbox.send',
      subject: sessionId,
      payload: { sessionId, attribution },
    })
  }
}
