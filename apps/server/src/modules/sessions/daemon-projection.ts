import { compareProviderCursor } from '@podium/harness/metadata'
import { createLogger } from '@podium/logger'
import type { CredentialId, IssueId, MachineId, SessionId, TranscriptItem } from '@podium/model'
import type {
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
    type: 'agentContext' | 'sessionResumeRef' | 'transcriptDelta'
  }
>

export interface SessionDaemonProjectionPorts {
  sessions: ReadonlyMap<SessionId, Session>
  /** A restored parked session's transcript, replayed before it is read (POD-6160). */
  ensureTranscript?(session: Session): Promise<void>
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
  /**
   * The issue adopts the worktree its session reported (POD-8004), guarded (only a linked
   * worktree, only into an issue without one, only of the issue's repository). Awaited in the
   * `sessionCwd` report's transaction, so it commits with the report or not at all.
   */
  adoptWorktree(
    issueId: IssueId,
    machineId: MachineId,
    folder: MachineReportBody<'sessionCwd'>,
  ): Promise<void>
  /**
   * The session's issue, from its row: an attach is a request write (POD-8156) that any process
   * makes, and this report can arrive before the follower installed it (THE RULE FOR HANDLERS,
   * `live/session-follower.ts`).
   */
  issueIdOf(sessionId: SessionId): Promise<IssueId | null | undefined>
}

const log = createLogger('server:sessions')

/** What a session fact report runs after its batch committed: the sessions broadcast. */
export type ReportBroadcast = () => Promise<void>

/** Applies daemon-observed metadata to the session projection and its module views. */
export class SessionDaemonProjection {
  private readonly metadataSeen = new Map<SessionId, Map<string, SessionMetadataObservation>>()
  private readonly metadataQueue = new Map<SessionId, Promise<void>>()

  constructor(private readonly ports: SessionDaemonProjectionPorts) {}

  /** Called only after causal admission. The title, model, mode and colour are machine reports
   * (POD-7671, POD-8002), not metadata. */
  async metadata(sessionId: SessionId, change: SessionMetadataChange): Promise<void> {
    const session = this.ports.sessions.get(sessionId)
    if (!session) return
    switch (change.kind) {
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
    // The same per-kind fence handles snapshots racing newer live observations. The snapshot's
    // title is not read: titles arrive as `sessionTitle` reports only (POD-8002).
    for (const observation of snapshot.metadata ?? [])
      await this.runtimeEvent(sessionId, observation)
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
   * THE DAEMON'S `sessionModel`, `sessionMode` AND `sessionColor` REPORTS (POD-8002), applied in
   * their batch's transaction through the session's own setter. The row is written only when the
   * setter says the value moved, and only then do the sessions broadcast, after the commit. Any
   * stored session of the machine, running or not: a model seen just before the session was
   * parked is still true.
   */
  reportModel(
    machineId: MachineId,
    report: MachineReportBody<'sessionModel'>,
  ): Promise<ReportBroadcast | undefined> {
    return this.reportFact(machineId, report.sessionId, (session, draft) =>
      session.setObservedModel(report.model, report.effort, draft),
    )
  }

  /** The `sessionMode` report (POD-8002): see {@link reportModel}. */
  reportMode(
    machineId: MachineId,
    report: MachineReportBody<'sessionMode'>,
  ): Promise<ReportBroadcast | undefined> {
    return this.reportFact(machineId, report.sessionId, (session, draft) =>
      session.setObservedMode(report.mode, draft),
    )
  }

  /** The `sessionColor` report (POD-8002): see {@link reportModel}. */
  reportColor(
    machineId: MachineId,
    report: MachineReportBody<'sessionColor'>,
  ): Promise<ReportBroadcast | undefined> {
    return this.reportFact(machineId, report.sessionId, (session, draft) =>
      session.setAgentColor(report.color, draft),
    )
  }

  /**
   * The harness's sign-in reading (POD-8003), applied in the report batch's transaction. The
   * chosen credential is read here: the server judges the mismatch, never the daemon (ADR 15
   * D7). The row is written only when the setter says it moved; broadcast after commit.
   */
  async reportAuth(
    machineId: MachineId,
    report: MachineReportBody<'sessionAuth'>,
  ): Promise<ReportBroadcast | undefined> {
    const session = this.ports.sessions.get(report.sessionId)
    if (!session || session.machineId !== machineId) return undefined
    const record = session.credentialId
      ? await this.ports.credentialOf?.(session.credentialId)
      : undefined
    const chosen =
      session.credentialId && record
        ? { credentialId: session.credentialId, type: record.type, identity: record.identity }
        : null
    const judged = judgeEffectiveAuth(report, chosen)
    const draft = this.ports.draft(session)
    if (!session.setEffectiveAuth(judged.effectiveAuth, judged.credentialMismatch, draft))
      return undefined
    await this.ports.persistDraft(session, draft)
    return this.broadcastAfterCommit
  }

  /**
   * THE FOLDER A SESSION WORKS IN (POD-8004), from the daemon's `sessionCwd` report, for every
   * session of the machine, with or without a driver, running or not. In the report batch's
   * transaction: the row's `cwd` is written when it moved, and the session's issue adopts the
   * worktree, guarded. Both happen on every report, so a declaration of the folder the session
   * already has still hands it to an issue attached since. The sessions broadcast after the
   * commit, only when the row was written.
   */
  async reportCwd(
    machineId: MachineId,
    report: MachineReportBody<'sessionCwd'>,
  ): Promise<ReportBroadcast | undefined> {
    const session = this.ports.sessions.get(report.sessionId)
    if (!session || session.machineId !== machineId) return undefined
    let moved = false
    if (session.cwd !== report.cwd) {
      const cwd = report.cwd
      await this.ports.write(session, (draft) => {
        draft.cwd = cwd
      })
      moved = true
    }
    const issueId = await this.ports.issueIdOf(session.sessionId)
    if (issueId) await this.ports.adoptWorktree(issueId, machineId, report)
    return moved ? this.broadcastAfterCommit : undefined
  }

  private async reportFact(
    machineId: MachineId,
    sessionId: string,
    set: (session: Session, draft: SessionDurableState) => boolean,
  ): Promise<ReportBroadcast | undefined> {
    const session = this.ports.sessions.get(sessionId as SessionId)
    if (!session || session.machineId !== machineId) return undefined
    const draft = this.ports.draft(session)
    if (!set(session, draft)) return undefined
    await this.ports.persistDraft(session, draft)
    return this.broadcastAfterCommit
  }

  private readonly broadcastAfterCommit: ReportBroadcast = async () => {
    this.ports.broadcastSessions()
  }

  /**
   * ONE TERMINAL TITLE, from the `sessionTitle` report (POD-7671).
   *
   * - The stateless filters run again ({@link stableSessionTitle}): the daemon is not trusted,
   *   and a title they drop is ignored, not an error.
   * - A generic Claude title does not replace a specific one; a specific one replaces it.
   * - A specific title LOCKS the title (`title_locked`, stored with the session): the prompt
   *   fallback ({@link promptTitle}) never overwrites a locked title, also after a restart, when
   *   no title is reported again because the daemon's value did not change.
   * - The row is written only when the title or the lock changes.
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
    const session = this.ports.sessions.get(message.sessionId)
    if (!session) return
    if (session.machineId !== machineId) {
      log.warn('ignored a session frame from a non-owner machine', {
        machineId,
        sessionId: session.sessionId,
        type: message.type,
      })
      return
    }
    switch (message.type) {
      case 'agentContext': {
        // A live reading (POD-6764): nothing to persist. The broadcast
        // rechecks the session's held `session.condition` key.
        if (session.setContextUsagePercent(message.percent)) this.ports.broadcastSessions()
        break
      }
      case 'sessionResumeRef':
        await this.ports.binding.observeResumeRef(machineId, message)
        break
      case 'transcriptDelta': {
        if (
          session.terminal.applyDelta(message.items, {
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
        this.ports.transcriptDelta(message.sessionId, message.items, message.reset)
        await this.promptTitle(message.sessionId)
        break
      }
    }
  }
}
