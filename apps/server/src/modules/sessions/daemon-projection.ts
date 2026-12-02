import { compareProviderCursor } from '@podium/harness/metadata'
import { createLogger } from '@podium/logger'
import type { CredentialId, IssueId, MachineId, SessionId, TranscriptItem } from '@podium/model'
import type {
  DaemonMessage,
  MachineReportBody,
  RuntimeEvent,
  SessionMetadataChange,
  SessionMetadataObservation,
  SessionSnapshot,
  SessionTitleSource,
} from '@podium/protocol/daemon'
import { contextObservationFromMetadata } from '@podium/protocol/daemon'
import type { SessionsDaemonFrame } from '../../gateway/daemon-frame-routing'
import { harnessCapabilitiesFor, harnessUsesPromptTitleFallback } from '../../harness-manifest'
import {
  isCommandWrapperText,
  isGenericClaudeTitle,
  stableSessionTitle,
  titleFromPrompt,
} from '../../title-filter'
import { type ChosenCredential, judgeEffectiveAuth } from './effective-auth'
import type { Session, SessionDurableState } from './session'
import type { SessionBindingReceipts } from './session-binding'

export type SessionProjectionDaemonFrame = Extract<
  SessionsDaemonFrame,
  {
    type:
      | 'agentColor'
      | 'agentModel'
      | 'agentMode'
      | 'agentContext'
      | 'sessionAuth'
      | 'sessionResumeRef'
      | 'sessionCwd'
      | 'sessionGitActivity'
      | 'transcriptDelta'
  }
>

export interface SessionDaemonProjectionPorts {
  sessions: ReadonlyMap<SessionId, Session>
  /** A restored parked session's transcript, replayed before it is read (POD-6160). */
  ensureTranscript?(session: Session): Promise<void>
  recordSessionGitActivity(
    sessionId: SessionId,
    input: { commits?: string[]; touched?: string[] },
  ): void
  binding: SessionBindingReceipts
  /** Persist a session whose durable half this pass did not change. */
  persist(session: Session): Promise<void>
  /** Mutate the durable half as a DRAFT and persist it [POD-3330]. */
  write(session: Session, mutate: (draft: SessionDurableState) => void): Promise<void>
  /** A draft for the sites that must ask "did this actually change?" before
   *  deciding to write at all. */
  draft(session: Session): SessionDurableState
  persistDraft(session: Session, draft: SessionDurableState): Promise<void>
  broadcastSessions(): void
  /** The credential a session was given, as its record holds it (epic Task 10). */
  credentialOf?(
    id: CredentialId,
  ): Promise<{ type: string; identity: ChosenCredential['identity'] } | undefined>
  transcriptDelta(sessionId: SessionId, items: TranscriptItem[], reset?: boolean): void
  adoptWorktree(
    issueId: IssueId,
    machineId: MachineId,
    message: Extract<DaemonMessage, { type: 'sessionCwd' }>,
  ): void
}

const log = createLogger('server:sessions')

/** Applies daemon-observed metadata to the session projection and its module views. */
export class SessionDaemonProjection {
  private readonly metadataSeen = new Map<SessionId, Map<string, SessionMetadataObservation>>()
  private readonly metadataQueue = new Map<SessionId, Promise<void>>()

  constructor(private readonly ports: SessionDaemonProjectionPorts) {}

  /** Called only after causal admission. Compatibility frames share the same
   * setters and title history, so a dual-delivered sighting is idempotent. */
  async metadata(sessionId: SessionId, change: SessionMetadataChange): Promise<void> {
    const session = this.ports.sessions.get(sessionId)
    if (!session) return
    switch (change.kind) {
      case 'title':
        return this.title(session, change.title, change.source)
      case 'model':
        return this.handle(session.machineId, {
          type: 'agentModel',
          sessionId,
          model: change.model,
          effort: change.effort,
        })
      case 'color':
        return this.handle(session.machineId, {
          type: 'agentColor',
          sessionId,
          color: change.color,
        })
      case 'context':
        return this.handle(session.machineId, {
          type: 'agentContext',
          sessionId,
          percent: change.percent,
        })
    }
  }

  async runtimeEvent(sessionId: SessionId, event: RuntimeEvent): Promise<void> {
    if (event.t !== 'metadata') return
    if (event.change.kind === 'context-observation') {
      const session = this.ports.sessions.get(sessionId)
      if (!session) return
      const observation = contextObservationFromMetadata(event)
      if (observation && session.setContextObservation(observation)) this.ports.broadcastSessions()
      return
    }
    const previous = this.metadataQueue.get(sessionId) ?? Promise.resolve()
    const completion = previous
      .catch(() => {})
      .then(async () => {
        const seen =
          this.metadataSeen.get(sessionId) ?? new Map<string, SessionMetadataObservation>()
        const prior = seen.get(event.change.kind)
        if (prior) {
          if (event.observerGeneration < prior.observerGeneration) return
          if (event.observerGeneration === prior.observerGeneration) {
            const before = prior.cursor.components.seq
            const next = event.cursor.components.seq
            // Metadata of one kind is sparse: native segment rotations may have
            // been admitted between its sightings. The runtime stream sequence
            // orders those values even when neither cursor is a direct successor.
            if (before !== undefined && next !== undefined) {
              if (next <= before) return
            } else if (compareProviderCursor(prior.cursor, event.cursor) !== 'after') return
          }
        }
        await this.metadata(sessionId, event.change)
        seen.set(event.change.kind, event)
        this.metadataSeen.set(sessionId, seen)
      })
    this.metadataQueue.set(sessionId, completion)
    try {
      await completion
    } finally {
      if (this.metadataQueue.get(sessionId) === completion) this.metadataQueue.delete(sessionId)
    }
  }

  async metadataSnapshot(
    sessionId: SessionId,
    snapshot: SessionSnapshot,
    options: { contextReplay?: boolean } = {},
  ): Promise<void> {
    if (snapshot.binding.sessionId !== sessionId) return
    const session = this.ports.sessions.get(sessionId)
    if (snapshot.context) {
      const context = snapshot.context
      const value = context.context
      const identity =
        value.status === 'available' || value.status === 'stale'
          ? value.sample
          : value.status === 'pending' || value.status === 'unavailable'
            ? value.revision
            : undefined
      if (
        context.observerGeneration === snapshot.observerGeneration &&
        (!identity || identity.bindingVersion === snapshot.binding.bindingVersion)
      ) {
        await this.runtimeEvent(sessionId, {
          ...context,
          t: 'metadata',
          change: { kind: 'context-observation', context: value },
        })
      }
    } else if (session && (session.contextObservation || options.contextReplay)) {
      await this.runtimeEvent(sessionId, {
        t: 'metadata',
        change: {
          kind: 'context-observation',
          context: {
            version: 1,
            status: 'unavailable',
            revision: {
              bindingVersion: snapshot.binding.bindingVersion,
              observerGeneration: snapshot.observerGeneration,
              turnEpoch: snapshot.turnEpoch,
              contextRevision: 0,
            },
            reason: {
              code: 'no-replay',
              message: 'This binding has no attributable context observation',
            },
          },
        },
        at: snapshot.at,
        cursor: snapshot.cursor,
        observerGeneration: snapshot.observerGeneration,
        turnEpoch: snapshot.turnEpoch,
        provenance: 'bootstrap',
      })
    }
    // Each value keeps its own original envelope, not the snapshot request time.
    // The same per-kind fence handles snapshots racing newer live observations.
    for (const observation of snapshot.metadata ?? [])
      await this.runtimeEvent(sessionId, observation)
    if (
      snapshot.title !== undefined &&
      !snapshot.metadata?.some((event) => event.change.kind === 'title')
    ) {
      await this.runtimeEvent(sessionId, {
        t: 'metadata',
        change: { kind: 'title', source: 'native', title: snapshot.title },
        at: snapshot.at,
        cursor: snapshot.cursor,
        observerGeneration: snapshot.observerGeneration,
        turnEpoch: snapshot.turnEpoch,
        provenance: 'bootstrap',
      })
    }
  }

  async promptTitle(sessionId: SessionId): Promise<void> {
    const session = this.ports.sessions.get(sessionId)
    if (!session || !harnessUsesPromptTitleFallback(session.agentKind) || session.titleLocked)
      return
    await this.ports.ensureTranscript?.(session)
    const firstUser = session.terminal
      .transcriptItems()
      .find(
        (item) =>
          item.role === 'user' && item.text.trim().length > 0 && !isCommandWrapperText(item.text),
      )
    const title = firstUser ? titleFromPrompt(firstUser.text) : undefined
    if (!title) return
    await this.ports.write(session, (draft) => {
      session.setTitle(title, draft)
      draft.titleLocked = true
    })
  }

  /**
   * THE DAEMON'S `sessionTitle` REPORT (POD-7671), applied in its batch's transaction. The
   * daemon filtered the title before it reported it; {@link title} runs the same stateless
   * filters again and keeps what needs this server's state. A report for a session this server
   * does not hold resident (it is not running) is ignored.
   */
  async reportTitle(
    machineId: MachineId,
    report: MachineReportBody<'sessionTitle'>,
  ): Promise<undefined> {
    const session = this.ports.sessions.get(report.sessionId as SessionId)
    if (!session || session.machineId !== machineId) return undefined
    await this.title(session, report.title, report.source)
    return undefined
  }

  /**
   * ONE TERMINAL TITLE, from the `sessionTitle` report or the runtime event stream (POD-7671).
   *
   * - The stateless filters run again ({@link stableSessionTitle}): the daemon is not trusted,
   *   and a title they drop is ignored, not an error.
   * - A generic Claude title does not replace a specific one; a specific one replaces it.
   * - A specific title LOCKS the title (`title_locked`, stored with the session): the prompt
   *   fallback ({@link promptTitle}) never overwrites a locked title, also after a restart, when
   *   no title is reported again because the daemon's value did not change.
   * - The row is written only when the title or the lock changes, so a title that arrives both
   *   as a report and on the runtime event stream is written once.
   */
  private async title(session: Session, raw: string, source: SessionTitleSource): Promise<void> {
    const title = stableSessionTitle(raw, {
      source,
      oscTitle: harnessCapabilitiesFor(session.agentKind)?.oscTitle,
    })
    if (title === undefined) {
      log.debug('session title ignored', { sessionId: session.sessionId, source })
      return
    }
    const generic = isGenericClaudeTitle(title)
    if (generic && session.title && !isGenericClaudeTitle(session.title)) return
    const lock = !generic
    if (session.title === title && (session.titleLocked || !lock)) return
    await this.ports.write(session, (draft) => {
      session.setTitle(title, draft)
      if (lock) draft.titleLocked = true
    })
  }

  async handle(machineId: MachineId, message: SessionProjectionDaemonFrame): Promise<void> {
    switch (message.type) {
      // The three sightings below all ASK before they write [POD-3330]: the
      // setter answers whether the value actually moved, and only then is there
      // anything to persist. The draft is where the answer is computed, so a
      // sighting that changes nothing leaves the live session untouched exactly
      // as it did before, and one that does is on the object only once its row
      // says so.
      case 'agentColor': {
        const session = this.ports.sessions.get(message.sessionId)
        if (!session) break
        const draft = this.ports.draft(session)
        if (session.setAgentColor(message.color, draft)) {
          const result: Promise<void> = this.ports.persistDraft(session, draft)
          await result
          this.ports.broadcastSessions()
        }
        break
      }
      case 'agentModel': {
        const session = this.ports.sessions.get(message.sessionId)
        if (!session) break
        const draft = this.ports.draft(session)
        if (session.setObservedModel(message.model, message.effort, draft)) {
          const result: Promise<void> = this.ports.persistDraft(session, draft)
          await result
          this.ports.broadcastSessions()
        }
        break
      }
      case 'agentMode': {
        const session = this.ports.sessions.get(message.sessionId)
        if (!session) break
        const draft = this.ports.draft(session)
        if (session.setObservedMode(message.mode, draft)) {
          const result: Promise<void> = this.ports.persistDraft(session, draft)
          await result
          this.ports.broadcastSessions()
        }
        break
      }
      // WHAT THE HARNESS SAID IT AUTHENTICATED WITH (credential management §9).
      // Only the machine the session runs on may say so for it.
      case 'sessionAuth': {
        const session = this.ports.sessions.get(message.sessionId)
        if (!session || session.machineId !== machineId) break
        const { type: _type, sessionId: _sessionId, ...report } = message
        const record = session.credentialId
          ? await this.ports.credentialOf?.(session.credentialId)
          : undefined
        const chosen =
          session.credentialId && record
            ? { credentialId: session.credentialId, type: record.type, identity: record.identity }
            : null
        const judged = judgeEffectiveAuth(report, chosen)
        const draft = this.ports.draft(session)
        if (session.setEffectiveAuth(judged.effectiveAuth, judged.credentialMismatch, draft)) {
          const result: Promise<void> = this.ports.persistDraft(session, draft)
          await result
          this.ports.broadcastSessions()
        }
        break
      }
      case 'agentContext': {
        const session = this.ports.sessions.get(message.sessionId)
        if (!session) break
        // A live reading (POD-6764): nothing to persist. The broadcast
        // rechecks the session's held `session.condition` key.
        if (session.setContextUsagePercent(message.percent)) this.ports.broadcastSessions()
        break
      }
      case 'sessionResumeRef':
        await this.ports.binding.observeResumeRef(machineId, message)
        break
      case 'sessionCwd': {
        const session = this.ports.sessions.get(message.sessionId)
        if (!session || session.machineId !== machineId) break
        // Driver-bound sessions project cwd through the runtime workspace
        // port, not this legacy frame. The daemon sends both (tap + legacy);
        // ignoring the legacy here is what keeps the projection single-writer
        // while plain shell/login sessions keep their existing path.
        if (session.hasBoundDriver) break
        if (message.cwd && session.cwd !== message.cwd) {
          const cwd = message.cwd
          const result: Promise<void> = this.ports.write(session, (draft) => {
            draft.cwd = cwd
          })
          await result
          this.ports.broadcastSessions()
        }
        if (message.cwd && session.issueId)
          this.ports.adoptWorktree(session.issueId, machineId, message)
        break
      }
      case 'sessionGitActivity':
        this.ports.recordSessionGitActivity(message.sessionId, {
          ...(message.commits ? { commits: message.commits } : {}),
          ...(message.touched ? { touched: message.touched } : {}),
        })
        break
      case 'transcriptDelta': {
        const session = this.ports.sessions.get(message.sessionId)
        if (
          session?.terminal.applyDelta(message.items, {
            ...(message.reset !== undefined ? { reset: message.reset } : {}),
            ...(message.tail !== undefined ? { tail: message.tail } : {}),
          })
        ) {
          // A PLAIN PERSIST, deliberately [POD-3330]: what moved is the LIVE
          // half — the terminal adopted the delta and, through its own
          // callback, promoted `transcriptAvailable` and the conversation
          // binding on the session itself. Nothing in this span assigned a
          // durable field, so the row restates what the live object already
          // says rather than carrying a write of its own.
          const result: Promise<void> = this.ports.persist(session)
          await result
          this.ports.broadcastSessions()
        }
        if (session) this.ports.transcriptDelta(message.sessionId, message.items, message.reset)
        await this.promptTitle(message.sessionId)
        break
      }
    }
  }
}
