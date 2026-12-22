import { createLogger } from '@podium/logger'
import type { MachineId, SessionId, UserId } from '@podium/model'
import type { ControlMessage, DaemonMessage } from '@podium/protocol/daemon'
import { harnessRequiresExclusiveInteractiveResume } from '../../harness-manifest'
import type { SessionStore } from '../../store'
import type { MemoryService } from '../memory/service'
import type { SessionAdditionalWrite } from './repository'
import type { Session, SessionDurableState } from './session'

const log = createLogger('server:sessions')

type ResumeObservation = Extract<DaemonMessage, { type: 'sessionResumeRef' }>

interface SessionOwnership {
  owner: UserId
}

export interface SessionBindingReceiptsDeps {
  memory: Pick<MemoryService, 'ensureConversationIdentity' | 'linkConversationSegment'>
  now(): number
  sessions(): Iterable<Session>
  session(sessionId: SessionId): Session | undefined
  sessionOwner(sessionId: SessionId): Promise<SessionOwnership | undefined>
  /** Mutate the durable half as a DRAFT and persist it [POD-3330]. */
  write(
    session: Session,
    mutate: (draft: SessionDurableState) => void,
    additionalWrite?: SessionAdditionalWrite,
  ): Promise<void>
  /** Its older history is asked for again (POD-9195); see `ChatHistoryRepository.reopen`. */
  chatHistory: Pick<SessionStore['chatHistory'], 'reopen'>
  broadcastSessions(): void
  toMachine(machineId: MachineId, message: ControlMessage): void
}

/**
 * Server-side SessionBinding observation and receipt acknowledgement seam.
 *
 * Native resume references are binding observations, not lifecycle transitions
 * and never authority. The daemon's machine principal gates the observation;
 * the durable session owner scopes the acknowledgement.
 */
export class SessionBindingReceipts {
  /** Provenance for the current scalar projection during this server lifetime.
   * Absence is deliberately treated as exact after restart: losing provenance
   * must make arbitration conservative, never destructive. */
  private readonly projectedConfidence = new WeakMap<Session, 'exact' | 'heuristic'>()

  constructor(private readonly deps: SessionBindingReceiptsDeps) {}

  async observeResumeRef(machineId: MachineId, message: ResumeObservation): Promise<void> {
    const session = this.deps.session(message.sessionId)
    if (!session) return
    // A daemon may bind only sessions owned by its authenticated machine.
    if (session.machineId !== machineId) {
      log.warn('ignored a resume binding from a non-owner machine', {
        sessionId: message.sessionId,
        machineId,
      })
      return
    }
    if (message.receipt) {
      const owner = (await this.deps.sessionOwner(message.sessionId))?.owner
      if (
        !owner ||
        message.receipt.ownerId !== owner ||
        (message.receipt.machineId !== undefined && message.receipt.machineId !== machineId)
      )
        return
    }
    const confidence = message.confidence ?? 'heuristic'
    if (
      confidence !== 'exact' &&
      session.resume &&
      this.projectedConfidence.get(session) !== 'heuristic'
    )
      return
    const conflicts = harnessRequiresExclusiveInteractiveResume(session.agentKind)
      ? [...this.deps.sessions()].filter(
          (other) =>
            other.sessionId !== session.sessionId &&
            ['starting', 'live'].includes(other.status) &&
            harnessRequiresExclusiveInteractiveResume(other.agentKind) &&
            other.resume?.kind === message.resume.kind &&
            other.resume.value === message.resume.value,
        )
      : []
    if (conflicts.length > 0) {
      if (confidence !== 'exact') {
        log.warn('ignored a heuristic native identity collision', {
          sessionId: session.sessionId,
          resume: message.resume.value,
        })
        return
      }
      // Missing provenance means a durable projection survived a server restart;
      // treat it as exact rather than destructively guessing it was heuristic.
      const exactConflicts = conflicts.filter(
        (conflict) => this.projectedConfidence.get(conflict) !== 'heuristic',
      )
      if (exactConflicts.length > 0) {
        const participants = [session, ...exactConflicts].sort((a, b) =>
          a.sessionId.localeCompare(b.sessionId),
        )
        const participantIds = participants.map((participant) => participant.sessionId)
        const conflictId = `resume-conflict:${message.resume.kind}:${message.resume.value}:${participantIds.join(',')}`
        const observedAt = new Date(this.deps.now()).toISOString()
        for (const participant of participants) {
          this.deps.toMachine(participant.machineId, {
            type: 'sessionResumeRefConflict',
            sessionId: participant.sessionId,
            resume: message.resume,
            conflictId,
            conflictingSessionIds: participantIds.filter((id) => id !== participant.sessionId),
            observedAt,
          })
        }
        log.warn('exact native identity conflict across sessions', {
          resume: message.resume.value,
          participants: participantIds,
        })
        return
      }
      for (const conflict of conflicts) {
        // The ref goes; `conversationBinding` deliberately does NOT (POD-2392).
        // Losing an identity contest is not evidence that this session never had
        // a conversation — it is evidence that we no longer know which one — so
        // the row keeps its `'bound'` claim and stays out of the fresh-relaunch
        // path. `Session`'s setter enforces the direction; this is the case it
        // exists for.
        // Drop the projection only AFTER the durable write lands: deleting it
        // first leaves in-memory claiming no projected confidence while the row
        // still claims 'bound' if the write rejects [POD-3641].
        await this.deps.write(conflict, (draft) => {
          conflict.setResume(undefined, draft)
          draft.conversationPodiumId = undefined
        })
        this.projectedConfidence.delete(conflict)
      }
      this.deps.broadcastSessions()
    }

    if (
      session.resume?.kind !== message.resume.kind ||
      session.resume?.value !== message.resume.value
    ) {
      const prior = session.resume?.value
      // THE IDENTITY IS RESOLVED BEFORE THE DRAFT IS CUT [POD-3330]. Both
      // branches below are memory-service calls that mint or link a durable
      // conversation identity, so they are the kind of work rule 26 says a draft
      // may not be held across; the values they return are what the write needs.
      const conversationPodiumId = prior
        ? await this.deps.memory.linkConversationSegment({
            machineId: session.machineId,
            newNativeId: message.resume.value,
            priorNativeId: prior,
            providerId: session.agentKind,
          })
        : await this.deps.memory.ensureConversationIdentity({
            machineId: session.machineId,
            nativeId: message.resume.value,
            providerId: session.agentKind,
          })
      let saved: SessionDurableState | undefined
      await this.deps.write(
        session,
        (draft) => {
          saved = draft
          // Through `setResume`, because a draft is a bag: assigning `resume` on
          // one would skip the `conversationBinding` promotion the class's setter
          // performs and leave a bound session claiming it never bound.
          session.setResume(message.resume, draft)
          draft.conversationPodiumId = conversationPodiumId
        },
        async (scope) => {
          const reopened = await this.deps.chatHistory.reopen(scope, session.sessionId, machineId, {
            nativeId: message.resume.value,
            replaced: prior !== undefined,
          })
          // The resident copy says what the row says now.
          if (reopened && saved) saved.historyState = undefined
        },
      )
      this.deps.broadcastSessions()
    }
    this.projectedConfidence.set(session, confidence)

    // Ack only after the exact mapping is already in durable server state.
    if (message.ackRequested && message.confidence === 'exact') {
      const owner = (await this.deps.sessionOwner(message.sessionId))?.owner
      if (!owner) return
      this.deps.toMachine(machineId, {
        type: 'sessionResumeRefAck',
        sessionId: message.sessionId,
        resume: message.resume,
        ownerId: owner,
        ...(message.receipt ? { receipt: message.receipt } : {}),
      })
    }
  }
}
