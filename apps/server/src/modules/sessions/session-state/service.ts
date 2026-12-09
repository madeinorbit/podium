/**
 * DURABLE SESSION STATE — viewer state plus shared session-surface state.
 *
 * This module deliberately is NOT called "presence". Live co-presence is the
 * ephemeral, room-scoped stream-plane concern owned by POD-1078: it is derived
 * from live connections, has no durable rows, and never touches the oplog. This
 * module owns durable state around a session and keeps its three subjects
 * explicit:
 *
 * - viewer state (`readAt`, snooze, pins, tab order), keyed by the calling
 *   principal's HUMAN user id and never shared;
 * - shared session facts (`archived`, `workState`), one owner/grant-governed
 *   value visible to every authorized viewer;
 * - the shared composer document, deliberately NOT keyed by user. Its stored
 *   materialized text, revision, origin and bounded history are the seam for the
 *   reserved future op stream; this module does not implement that op stream.
 * Sidebar/tab/pane layout has no server row and remains client-local; personal
 * preferences already have their own principal-scoped settings module and store.
 * This module does not reach into either sibling merely to make the family appear
 * co-located: they share the `(userId, entityId)` contract, not protected state.
 *
 *
 * Focus/visibility is viewer-scoped EPHEMERAL input. The priority sent to a
 * daemon is only the strongest derived aggregate across current viewers; it is
 * neither a durable session field nor shared viewer state.
 *
 * The class owns every mutable cache/timer for these concerns. Its host receives
 * changes only through the explicit ports below, so lifecycle/inbox siblings do
 * not reach protected state and this module does not reach theirs.
 */

import { createLogger } from '@podium/logger'
import {
  applyDraftEdit,
  type Capability,
  computePriorities,
  type DraftDoc,
  emptyDraftDoc,
  type IssueId,
  type MachineId,
  type SessionId,
  type SessionUserOverlay,
  type UserId,
  type WorkState,
  type WorkspaceId,
} from '@podium/model'
import type { DraftEditMessage, LiveServerMessage } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { actsInOrReport } from '../../../command-principal'
import type { ClientConn } from '../../../gateway/client-registry'
import { mayReachPrivate } from '../../../issue-authz'
import type { SessionStore, SnoozeMap } from '../../../store'
import type { Session, SessionDurableState } from '../session'

const log = createLogger('server:sessions')

import type { WriteScope } from '@podium/sync'
import type { SessionWriter } from '../session-lifecycle-types'

export interface SessionStatePrincipal {
  /** The workspace the caller acts in: its command principal's (POD-7483). */
  readonly workspaceId: WorkspaceId
  /** The human row owner. For an agent this is its on-behalf-of human. */
  readonly userId: UserId
  readonly capability: Capability
  /** Acting agent, when delegated. Attribution never collapses into userId. */
  readonly actorSessionId?: SessionId
  /** Must equal userId for an agent; retained as the explicit attribution pair. */
  readonly onBehalfOf?: UserId
  readonly humanDirect: boolean
  /** Sending websocket connection, used only for draft echo suppression. */
  readonly clientId?: string
}

/** The only live-session fields this module may touch; derived from the canonical Session. */
export type SessionStateRecord = Pick<
  Session,
  'sessionId' | 'machineId' | 'lastActiveAt' | 'draftUpdatedAt' | 'archived' | 'workState'
> & { hasBoundDriver?: boolean }

/**
 * The only DURABLE fields this module may WRITE [POD-3330], as they appear on a
 * draft rather than on the live session. Read state through
 * {@link SessionStateRecord}; change it through one of these.
 */
export type SessionStateDraft = Pick<
  SessionDurableState,
  'draftUpdatedAt' | 'archived' | 'workState' | 'concertmaster'
>

/**
 * The half of a full-list pass's memo that ownership resolution reads
 * [POD-1618]. Structural, so `SessionListMemo` (which also carries repo
 * prefixes) satisfies it without either module importing the other.
 *
 * Lifetime is one list pass — see {@link SessionListMemo} for why that makes
 * staleness unobservable.
 */
export interface SessionOwnerMemo {
  /**
   * Who owns each session of the pass and which issue it is on (POD-6160): the
   * candidates a projection already read (a parked session's record carries
   * both), and the rows `primeOwnerMemo` reads in one batch for the rest, so a
   * session that is not in memory is not read again per check. `null` records
   * a LOOKED-UP-AND-ABSENT id. Optional: a single-session check reads its row.
   */
  sessions?: Map<SessionId, SessionOwnerFacts | null>
}

/** The ownership fields a visibility check reads off a session. */
export interface SessionOwnerFacts {
  ownerUserId?: UserId | null | undefined
  issueId?: IssueId | null | undefined
}

export interface SessionStatePorts {
  readonly store: Pick<SessionStore, 'sessions' | 'workspaceId'>
  readonly now: () => number
  readonly getSession: (sessionId: SessionId) => SessionStateRecord | undefined
  readonly sessionIds: () => Iterable<SessionId>
  readonly clients: () => Iterable<ClientConn>
  /**
   * ONE OBJECT ARGUMENT, DELIBERATELY [POD-1653].
   *
   * This was `(sessionId, memo?)`, and the wiring passed
   * `(sessionId) => bag.sessionOwner(sessionId)`. TypeScript accepts that — a
   * 1-arg function IS assignable to a 2-arg function type — so the compiler
   * could not go red, and POD-1618's memo was silently discarded at the wiring
   * for every full-list pass. The only symptom was that an optimisation quietly
   * did nothing, which is why it survived POD-1618, POD-1638 and POD-1639 and
   * corrupted the per-session cost those issues attributed.
   *
   * An OPTIONAL TRAILING PARAMETER threaded through a function-typed port is
   * invisible to the compiler when a call site drops it. The object form does
   * NOT restore a compile error here — `bag.sessionOwner` is `(...args: any[])`,
   * so a wiring that destructures nothing still type-checks (verified: the old
   * shape compiles clean against this port). What it changes is the FAILURE
   * MODE, and that is the point. Dropping the parameter now passes the whole
   * input object where a `SessionId` is expected, so ownership resolves to
   * undefined and the suite goes red — 150 tests in `modules/sessions` alone.
   * The two-parameter form failed silently and cost nothing but speed, which is
   * exactly why it survived three issues. Loud beats invisible; prefer this
   * shape for any port threading a memo, cache, principal or cancellation
   * token.
   */
  readonly sessionOwner: (input: {
    sessionId: SessionId
    /** Per-pass read-through memo for full-list callers [POD-1618]. */
    memo?: SessionOwnerMemo
  }) => Promise<{ owner: UserId | null } | undefined>
  /** Fill a pass's grant memo in one read per resource kind [POD-1653].
   *  Optional: a fixture that omits it is slow, never wrong, because every key
   *  it would have primed is still computed on demand by `sessionOwner`. */
  readonly primeOwnerMemo?: (
    memo: SessionOwnerMemo,
    sessionIds: readonly SessionId[],
  ) => Promise<void>
  /** Persist one session and an optional satellite-row write atomically. The
   *  session's own durable fields are UNCHANGED by this write — one that changes
   *  them goes through {@link writeSession} or {@link mutateSession}. */
  readonly persistSession: (
    writer: SessionWriter,
    sessionId: SessionId,
    additionalWrite?: (scope: WriteScope) => void | Promise<void>,
  ) => Promise<void>
  /** {@link persistSession} with a durable-field write applied to the draft the
   *  commit persists [POD-3330]. Persist-only, like the method it sits beside:
   *  no funnel span and no broadcast of its own. */
  readonly writeSession: (
    writer: SessionWriter,
    sessionId: SessionId,
    mutate: (draft: SessionStateDraft) => void,
  ) => Promise<void>
  /** Shared session-field mutation through the host's canonical metadata seam
   *  — the funnel span and the broadcast that makes it visible. */
  readonly mutateSession: (
    writer: SessionWriter,
    sessionId: SessionId,
    mutate: (draft: SessionStateDraft) => void,
  ) => Promise<void>
  /** The draft tag a composer's live edits write (`sessions.live`, POD-6601). */
  readonly liveWriter: SessionWriter
  readonly broadcastSessions: () => void
  readonly broadcastToClients: (
    message: LiveServerMessage,
    options?: {
      exceptClientId?: string
      /** Only these connections receive it: a draft names one session's text. */
      to?: (conn: Pick<ClientConn, 'principal' | 'workspaceId'>) => boolean
    },
  ) => void
  readonly deliverToClient: (clientId: string, message: LiveServerMessage) => void
  readonly toMachine: (machineId: MachineId, message: ControlMessage) => void
  /** Re-arm durable inbox delivery after native terminal control is released. */
  readonly onNativeViewReleased?: (sessionId: SessionId) => Promise<void>
  /**
   * The first device took the session or the last one let it go (POD-7681): its parking fact
   * `heldByDevice` changed. Called from {@link SessionStateService.pushPriorities}, not awaited.
   */
  readonly onHeldChanged?: (sessionId: SessionId) => void

  /** Lifecycle owns process parking and issue cleanup after archive. */
  readonly onArchived: (writer: SessionWriter, sessionId: SessionId) => Promise<void>
}

export type SessionStateReadResult<T> =
  | { readonly kind: 'found'; readonly value: T }
  /** Invisible and nonexistent intentionally collapse to the same result. */
  | { readonly kind: 'absent' }

const DRAFT_WRITE_DEBOUNCE_MS = 750

export class SessionStateService {
  /**
   * Draft documents of the sessions whose draft was used in this process
   * (POD-6160): read from `session_drafts` on first use ({@link docOf}), never
   * loaded at boot, and dropped with the session.
   */
  private readonly draftDocs = new Map<SessionId, DraftDoc>()
  private readonly draftEdits = new Map<SessionId, { tail: Promise<void>; cancelled: boolean }>()
  /** Draft times read for sessions about to be installed, consumed by
   *  {@link installSession} (POD-6160: one batched read, not every draft). */
  private readonly stagedDraftTimes = new Map<SessionId, string>()
  private readonly draftDocWriteTimers = new Map<SessionId, ReturnType<typeof setTimeout>>()

  private readonly lastPriority = new Map<SessionId, string>()
  /** The sessions some device held at the last {@link pushPriorities} (POD-7681). */
  private readonly heldAtLastPush = new Set<SessionId>()
  /**
   * THE LAST TIME NATIVE VIEW WENT AWAY (POD-4524): the newest pass at which a
   * session stopped being rendered in native mode. Ephemeral, never persisted —
   * the attach-TUI warm-park trigger measures unwatchedMs from here, and absent
   * means "never seen watched-then-unwatched", which disables the row rather
   * than arming it (a session with no client terminal has nothing to park, and
   * a blip must never look like abandonment).
   *
   * Survives `resetPriorities` on purpose: a daemon reconnect re-fans every
   * priority, and the warm deadline of an adopted master must continue across
   * it rather than restart. Cleared when the session is watched again (the next
   * unwatch starts a fresh window) and when the session is removed.
   */
  private readonly lastUnwatchedAt = new Map<SessionId, number>()
  /**
   * THE LAST TIME ANYTHING HELD A SESSION (POD-4435): the newest pass at which
   * some connected client rendered it (viewVisible) or streamed it (attached).
   * Ephemeral, never persisted — the shell policy's unheld grace reads it, and
   * absent means "never seen held", which disables the grace rather than
   * arming it (a network blip must never look like abandonment).
   */
  private readonly lastHeldAt = new Map<SessionId, number>()

  constructor(private readonly ports: SessionStatePorts) {}

  /** The workspace of the store this state lives in. */
  get workspaceId(): WorkspaceId {
    return this.ports.store.workspaceId
  }

  /**
   * Forget what this process holds about drafts. Nothing is loaded: a draft
   * document is read when its session's draft is used (POD-6160).
   *
   * `session_drafts` is ONE row per session, and the versioning columns sit
   * beside the text column older builds wrote. So a draft persisted before the
   * versioned columns reads as an ordinary document at rev 0.
   */
  async loadFromStore(): Promise<void> {
    for (const queue of this.draftEdits.values()) queue.cancelled = true
    this.draftEdits.clear()
    this.draftDocs.clear()
    this.stagedDraftTimes.clear()
  }

  /** Read the draft times of sessions about to be installed, in one read; each
   *  {@link installSession} then seeds its session's DRAFT stamp. */
  async stageDraftTimes(sessionIds: readonly SessionId[]): Promise<void> {
    for (const [sessionId, updatedAt] of await this.ports.store.sessions.draftTimesOf(sessionIds)) {
      this.stagedDraftTimes.set(sessionId, updatedAt)
    }
  }

  /** Read restored drafts before commit; install only those sessions after
   *  commit. A cached document of a restored session is dropped, so its next
   *  use reads the restored row. */
  async prepareStoredDrafts(sessionIds: readonly SessionId[]): Promise<() => void> {
    const times = await this.ports.store.sessions.draftTimesOf(sessionIds)
    return () => {
      for (const sessionId of sessionIds) {
        this.draftDocs.delete(sessionId)
        const updatedAt = times.get(sessionId)
        if (updatedAt !== undefined) this.stagedDraftTimes.set(sessionId, updatedAt)
      }
    }
  }

  /** Attach off-row draft metadata to a newly installed runtime session. */
  installSession(sessionId: SessionId): void {
    const session = this.ports.getSession(sessionId)
    const updatedAt = this.stagedDraftTimes.get(sessionId)
    this.stagedDraftTimes.delete(sessionId)
    if (session && updatedAt !== undefined) session.draftUpdatedAt = updatedAt
  }

  /** A session's draft document: the one this process holds, else its row. */
  private async docOf(sessionId: SessionId): Promise<DraftDoc | undefined> {
    const held = this.draftDocs.get(sessionId)
    if (held) return held
    const stored = await this.ports.store.sessions.draftDocOf(sessionId)
    // An edit that landed while the row was read wins over the row.
    const raced = this.draftDocs.get(sessionId)
    if (raced) return raced
    if (!stored) return undefined
    const doc: DraftDoc = {
      sessionId,
      text: stored.text,
      rev: stored.rev,
      origin: stored.origin ?? 'seed',
      editedAt: stored.updatedAt,
      history: stored.history,
    }
    this.draftDocs.set(sessionId, doc)
    return doc
  }

  /**
   * Unfinished draft work for this session lives in this process only: an edit
   * queued or running, or a document write waiting on its timer
   * (POD-6160 D2f: such a session stays resident until it settles).
   */
  holdsWork(sessionId: SessionId): boolean {
    return this.draftEdits.has(sessionId) || this.draftDocWriteTimers.has(sessionId)
  }

  /**
   * The session leaves memory without leaving the database (POD-6160 D2f): its
   * draft document is its row again, read on the next use. The view-history
   * stamps stay; they describe the clients, not the session's residency.
   */
  evictSession(sessionId: SessionId): void {
    this.draftDocs.delete(sessionId)
    this.stagedDraftTimes.delete(sessionId)
  }

  removeSession(sessionId: SessionId): void {
    const queue = this.draftEdits.get(sessionId)
    if (queue) queue.cancelled = true
    this.draftEdits.delete(sessionId)
    this.draftDocs.delete(sessionId)
    this.stagedDraftTimes.delete(sessionId)
    this.lastPriority.delete(sessionId)
    this.lastHeldAt.delete(sessionId)
    this.lastUnwatchedAt.delete(sessionId)
    const versioned = this.draftDocWriteTimers.get(sessionId)
    if (versioned) clearTimeout(versioned)
    this.draftDocWriteTimers.delete(sessionId)
  }

  // -------------------------------------------------------------------------
  // Access and per-user state
  // -------------------------------------------------------------------------

  /**
   * Default-closed visibility check used identically by reads and writes.
   * Absence and invisibility intentionally share one false result, so callers
   * cannot turn this module into a session-existence oracle.
   */
  /** Prime a full-list pass's memo before the per-session questions start
   *  [POD-1653] — see `SessionAuthz.primeOwnerMemo`. */
  async primeOwnerMemo(memo: SessionOwnerMemo, sessionIds: readonly SessionId[]): Promise<void> {
    await this.ports.primeOwnerMemo?.(memo, sessionIds)
  }

  async canReadSession(
    principal: SessionStatePrincipal,
    sessionId: SessionId,
    /** Per-pass memo when a full-list caller is asking [POD-1618]. */
    memo?: SessionOwnerMemo,
  ): Promise<boolean> {
    // Keep single-session reads on their original path: batching inserts an
    // await before ownership resolution and can duplicate durable fallback reads.
    const target = await this.ports.sessionOwner({ sessionId, ...(memo ? { memo } : {}) })
    // Private (design §2.3, POD-6283): the owner only. No grant, no task, and
    // no admin scope reaches another person's session.
    return (
      target !== undefined &&
      mayReachPrivate(principal.userId, { id: sessionId, owner: target.owner })
    )
  }

  /** One reader-scoped set computation. Principals are already admitted by the
   * transport; re-reading account status here would change the existing policy.
   * The memo belongs to this call (or its enclosing projection), never a user cache.
   */
  async visibleSessions(
    principal: SessionStatePrincipal,
    candidates: readonly SessionId[],
    memo: SessionOwnerMemo = {},
  ): Promise<ReadonlySet<SessionId>> {
    const visible = new Set<SessionId>()
    if (candidates.length === 0) return visible
    const ids = [...new Set(candidates)]
    await this.primeOwnerMemo(memo, ids)
    for (const sessionId of ids) {
      const target = await this.ports.sessionOwner({ sessionId, memo })
      if (target && mayReachPrivate(principal.userId, { id: sessionId, owner: target.owner })) {
        visible.add(sessionId)
      }
    }
    return visible
  }

  /**
   * The candidates an IN-PROCESS read (no principal) may see: every session
   * whose owner resolves. This is exactly what the earliest admin's scope `all`
   * used to see when it stood in for such reads; sessions are private now, so
   * it is stated as what it is rather than borrowed from a person (POD-6283).
   */
  async resolvableSessions(
    candidates: readonly SessionId[],
    memo: SessionOwnerMemo = {},
  ): Promise<ReadonlySet<SessionId>> {
    const found = new Set<SessionId>()
    if (candidates.length === 0) return found
    const ids = [...new Set(candidates)]
    await this.primeOwnerMemo(memo, ids)
    for (const sessionId of ids) {
      if (await this.ports.sessionOwner({ sessionId, memo })) found.add(sessionId)
    }
    return found
  }

  /**
   * Projection overlay for a caller already proven able to see the session:
   * the reader's own read marker and snooze, read from the database
   * (POD-6160; there is no per-user cache to drop on every write).
   */
  async overlay(userId: UserId, sessionId: SessionId): Promise<SessionUserOverlay> {
    return (
      (await this.overlaySnapshot(userId, [sessionId])).get(sessionId) ?? {
        readAt: null,
        snoozedUntil: undefined,
      }
    )
  }

  /** One reader's overlays of a set of sessions, read together; the returned
   *  overlays have no service access. */
  async overlaySnapshot(
    userId: UserId,
    sessionIds: readonly SessionId[],
  ): Promise<ReadonlyMap<SessionId, SessionUserOverlay>> {
    const rows = await this.ports.store.sessions.userStateOf(userId, sessionIds)
    return new Map(
      sessionIds.map((id) => {
        const row = rows.get(id)
        return [
          id,
          {
            readAt: row?.readAt ?? null,
            snoozedUntil: row && 'snoozedUntil' in row ? row.snoozedUntil : undefined,
          },
        ]
      }),
    )
  }

  async readOverlay(
    principal: SessionStatePrincipal,
    sessionId: SessionId,
  ): Promise<SessionStateReadResult<SessionUserOverlay>> {
    if (!(await this.canReadSession(principal, sessionId))) return { kind: 'absent' }
    return { kind: 'found', value: await this.overlay(principal.userId, sessionId) }
  }

  async isSnoozed(userId: UserId, sessionId: SessionId): Promise<boolean> {
    return (await this.overlay(userId, sessionId)).snoozedUntil !== undefined
  }

  private async persistPerUser(
    writer: SessionWriter,
    sessionId: SessionId,
    write: (scope: WriteScope) => void | Promise<void>,
  ): Promise<boolean> {
    if (!this.ports.getSession(sessionId)) return false
    await this.ports.persistSession(writer, sessionId, async (scope) => {
      await write(scope)
    })
    this.ports.broadcastSessions()
    return true
  }

  async markRead(
    writer: SessionWriter,
    principal: SessionStatePrincipal,
    sessionId: SessionId,
    observedAt?: string,
  ): Promise<boolean> {
    if (!(await this.canReadSession(principal, sessionId))) return false
    const previous = await this.ports.store.sessions.getReadAt(principal.userId, sessionId)
    const now = new Date(this.ports.now()).toISOString()
    const activity = this.ports.getSession(sessionId)?.lastActiveAt
    // Preserve post-read grace for quiet historical sessions. A delayed receipt
    // cannot advance past activity that arrived after the observation.
    const readAt =
      !observedAt || (activity && activity <= observedAt && now > observedAt) ? now : observedAt
    if (previous && previous >= readAt) return true
    return this.persistPerUser(
      writer,
      sessionId,
      async (scope) =>
        await this.ports.store.sessions.markSessionRead(scope, principal.userId, sessionId, readAt),
    )
  }

  async markUnread(
    writer: SessionWriter,
    principal: SessionStatePrincipal,
    sessionId: SessionId,
  ): Promise<boolean> {
    if (!(await this.canReadSession(principal, sessionId))) return false
    return this.persistPerUser(
      writer,
      sessionId,
      async (scope) =>
        await this.ports.store.sessions.markSessionUnread(scope, principal.userId, sessionId),
    )
  }

  /**
   * Set the caller's read mark to exactly this value (null marks the session
   * unread): the generic record edit (ADR 12 D3, `modules/records`), where the
   * patch the device shows IS the value written. `markRead`'s receipt rules
   * (covering activity, post-read grace) belong to that command, not to a
   * plain edit. False when the session is gone or not the caller's to read.
   */
  async setReadAt(
    writer: SessionWriter,
    principal: SessionStatePrincipal,
    sessionId: SessionId,
    readAt: string | null,
  ): Promise<boolean> {
    if (!(await this.canReadSession(principal, sessionId))) return false
    const store = this.ports.store.sessions
    return this.persistPerUser(writer, sessionId, async (scope) =>
      readAt === null
        ? await store.markSessionUnread(scope, principal.userId, sessionId)
        : await store.markSessionRead(scope, principal.userId, sessionId, readAt),
    )
  }

  /** Forget the caller's own state on this session (read mark and snooze) in one
   *  write: the generic record remove. */
  async clearUserState(
    writer: SessionWriter,
    principal: SessionStatePrincipal,
    sessionId: SessionId,
  ): Promise<boolean> {
    if (!(await this.canReadSession(principal, sessionId))) return false
    const store = this.ports.store.sessions
    return this.persistPerUser(writer, sessionId, async (scope) => {
      await store.markSessionUnread(scope, principal.userId, sessionId)
      await store.clearSnooze(scope, principal.userId, sessionId)
    })
  }

  async rearmUnreadForAll(writer: SessionWriter, sessionId: SessionId): Promise<void> {
    if (!this.ports.getSession(sessionId)) return
    await this.ports.persistSession(writer, sessionId, async (scope) => {
      await this.ports.store.sessions.clearAllReadAt(scope, sessionId)
    })
    this.ports.broadcastSessions()
  }

  async setSnooze(
    writer: SessionWriter,
    principal: SessionStatePrincipal,
    sessionId: SessionId,
    until: string | null,
  ): Promise<boolean> {
    if (!(await this.canReadSession(principal, sessionId))) return false
    return this.persistPerUser(
      writer,
      sessionId,
      async (scope) =>
        await this.ports.store.sessions.setSnooze(scope, principal.userId, sessionId, until),
    )
  }

  async clearSnooze(
    writer: SessionWriter,
    principal: SessionStatePrincipal,
    sessionId: SessionId,
  ): Promise<boolean> {
    if (!(await this.canReadSession(principal, sessionId))) return false
    return this.persistPerUser(
      writer,
      sessionId,
      async (scope) =>
        await this.ports.store.sessions.clearSnooze(scope, principal.userId, sessionId),
    )
  }

  /** Shared session activity invalidates every viewer's snooze independently. */
  async clearAllSnoozes(writer: SessionWriter, sessionId: SessionId): Promise<void> {
    if (!this.ports.getSession(sessionId)) return
    if (!(await this.ports.store.sessions.hasAnySnooze(sessionId))) return
    await this.ports.persistSession(writer, sessionId, async (scope) => {
      await this.ports.store.sessions.clearAllSnoozes(scope, sessionId)
    })
    this.ports.broadcastSessions()
  }

  async listSnoozes(principal: SessionStatePrincipal): Promise<SnoozeMap> {
    const rows = await this.ports.store.sessions.listSnoozes(principal.userId)
    const visible: SnoozeMap = {}
    for (const [rawId, until] of Object.entries(rows)) {
      const sessionId = rawId as SessionId
      if (await this.canReadSession(principal, sessionId)) visible[sessionId] = until
    }
    return visible
  }

  // -------------------------------------------------------------------------
  // Shared session facts
  // -------------------------------------------------------------------------

  async setArchived(writer: SessionWriter, sessionId: SessionId, archived: boolean): Promise<void> {
    await this.ports.mutateSession(writer, sessionId, (draft) => {
      draft.archived = archived
    })
    if (archived) await this.ports.onArchived(writer, sessionId)
  }

  async setWorkState(
    writer: SessionWriter,
    sessionId: SessionId,
    workState: WorkState | null,
  ): Promise<void> {
    await this.ports.mutateSession(writer, sessionId, (draft) => {
      draft.workState = workState ?? undefined
    })
  }

  /** Set or clear the Concertmaster mark (POD-7211). Who may is the command's
   *  to decide (`concertmaster.assign`): the session's own person. */
  async setConcertmaster(
    writer: SessionWriter,
    sessionId: SessionId,
    concertmaster: boolean,
  ): Promise<void> {
    await this.ports.mutateSession(writer, sessionId, (draft) => {
      draft.concertmaster = concertmaster
    })
  }

  // -------------------------------------------------------------------------
  // Viewer-derived relay priority (ephemeral, never persisted)
  // -------------------------------------------------------------------------

  resetPriorities(): void {
    this.lastPriority.clear()
  }

  /**
   * Whether any connected client still holds the session — rendering it on
   * screen (viewState `visible`) or streaming its terminal output (attached).
   * The shell lifetime policy reads this as its "any tab holds it" level.
   *
   * `excludeClientId` drops one connection from the answer: the tab-release
   * path reports for the client that just closed, whose own sets may not have
   * caught up with the close yet. A disconnect never consults this — a dropped
   * WebSocket sends no release, so nothing it held is ever evaluated.
   */
  isHeld(sessionId: SessionId, excludeClientId?: string): boolean {
    for (const client of this.ports.clients()) {
      if (excludeClientId !== undefined && client.id === excludeClientId) continue
      if (client.viewVisible.has(sessionId)) return true
      if (client.attached.has(sessionId)) return true
    }
    return false
  }

  /**
   * When anything last held the session (see {@link isHeld}), or undefined
   * when nothing has since boot. The shell policy's unheld grace measures from
   * here; undefined disables it.
   */
  lastHeldAtMs(sessionId: SessionId): number | undefined {
    return this.lastHeldAt.get(sessionId)
  }

  /**
   * When native view last went away (see {@link lastUnwatchedAt}), or undefined
   * when the session was never seen watched-then-unwatched since boot. The
   * attach-TUI warm-park trigger measures unwatchedMs from here; undefined
   * disables its row.
   */
  lastUnwatchedAtMs(sessionId: SessionId): number | undefined {
    return this.lastUnwatchedAt.get(sessionId)
  }

  /**
   * Whether any connected client renders the session in native mode right now
   * (the shell policy's viewer input for attach TUIs). Same exclusion contract
   * as {@link isHeld}.
   */
  isWatched(sessionId: SessionId, excludeClientId?: string): boolean {
    for (const client of this.ports.clients()) {
      if (excludeClientId !== undefined && client.id === excludeClientId) continue
      if (
        client.viewVisible.has(sessionId) &&
        (client.viewModes[sessionId] ?? 'native') === 'native'
      ) {
        return true
      }
    }
    return false
  }

  pushPriorities(): void {
    const clients = [...this.ports.clients()]
    const heldAt = this.ports.now()
    for (const client of clients) {
      for (const sessionId of client.viewVisible) this.lastHeldAt.set(sessionId, heldAt)
      for (const sessionId of client.attached) this.lastHeldAt.set(sessionId, heldAt)
    }
    const priorities = computePriorities(clients, this.ports.sessionIds())
    // THE PARKING FACT `heldByDevice` (POD-7681): a flip of "some device holds it" is told once.
    const heldNow = new Set<SessionId>()
    for (const client of clients) {
      for (const sessionId of client.viewVisible) heldNow.add(sessionId)
      for (const sessionId of client.attached) heldNow.add(sessionId)
    }
    for (const sessionId of heldNow) {
      if (!this.heldAtLastPush.has(sessionId)) this.ports.onHeldChanged?.(sessionId)
    }
    for (const sessionId of this.heldAtLastPush) {
      if (!heldNow.has(sessionId)) this.ports.onHeldChanged?.(sessionId)
    }
    this.heldAtLastPush.clear()
    for (const sessionId of heldNow) this.heldAtLastPush.add(sessionId)
    for (const [sessionId, priority] of priorities)
      this.sendPriority(clients, sessionId, priority, heldAt)
  }

  /**
   * A TERMINAL CAME BACK (POD-7760): a bind or a birth of this session. The
   * daemon that runs it now may never have been told whether a device watches
   * it (a wake, a restart, a move to another machine), and one that has forgot
   * it with the old terminal, so the frame goes again whatever was sent last.
   * Called before the terminal asks for a picture: the daemon must know the
   * session is watched when the ask arrives, and send the output after it.
   */
  restatePriority(sessionId: SessionId): void {
    const clients = [...this.ports.clients()]
    const priority = computePriorities(clients, [sessionId]).get(sessionId) ?? 3
    this.sendPriority(clients, sessionId, priority, this.ports.now(), true)
  }

  /**
   * Send one session's frame if it changed since the last one (or `again`): its tier,
   * whether a device renders its native surface (`nativeView`), and whether a
   * device has its terminal attached (`attached`, POD-7760: the daemon sends
   * the session's output only then).
   */
  private sendPriority(
    clients: readonly ClientConn[],
    sessionId: SessionId,
    priority: 0 | 1 | 2 | 3,
    heldAt: number,
    again = false,
  ): void {
    const nativeView = clients.some(
      (client) =>
        client.viewVisible.has(sessionId) && (client.viewModes[sessionId] ?? 'native') === 'native',
    )
    const attached = clients.some((client) => client.attached.has(sessionId))
    // `nativeView` stays the last digit: the release test below reads it.
    const state = `${priority}:${attached ? 1 : 0}:${nativeView ? 1 : 0}`
    const previous = this.lastPriority.get(sessionId)
    if (previous === state && !again) return
    this.lastPriority.set(sessionId, state)
    // No live session means no machine to prioritise on. This used to fall back to
    // the placeholder, which sent the frame to a queue keyed by a name no daemon
    // answers to — a message that could only ever be dropped, pretending to be sent.
    const machineId = this.ports.getSession(sessionId)?.machineId
    if (machineId === undefined) return
    this.ports.toMachine(machineId, {
      type: 'sessionPriority',
      sessionId,
      priority,
      nativeView,
      attached,
    })
    if (!nativeView && previous?.endsWith(':1')) {
      // POD-4524: the warm window starts when the last native viewer leaves —
      // tier-only changes (1:1 → 0:1) never touch it, and a repeat unwatched
      // frame never restarts it.
      this.lastUnwatchedAt.set(sessionId, heldAt)
      // NOT awaited: pushPriorities is a synchronous fan-out over clients,
      // and the release only re-arms a drain (rule 57 — same durable-row
      // contract as machine-reconciler's).
      void this.ports.onNativeViewReleased?.(sessionId)
    } else if (nativeView) {
      // Watched again: the next unwatch starts a fresh warm window.
      this.lastUnwatchedAt.delete(sessionId)
    }
  }

  // -------------------------------------------------------------------------
  // Shared composer document
  // -------------------------------------------------------------------------

  async draftRevision(sessionId: SessionId): Promise<number | undefined> {
    return (await this.docOf(sessionId))?.rev
  }

  /** The current server-side composer text, used only to avoid clobbering a
   * human edit while automatic prompt recovery restores or clears its seed. */
  async draftText(sessionId: SessionId): Promise<string | undefined> {
    return (await this.docOf(sessionId))?.text
  }

  /**
   * An UNVERSIONED write — a legacy `setSessionDraft` frame, or the server
   * seeding a draft itself (a spawn's initial prompt).
   *
   * It is sequenced like any other edit, based on whatever rev the document is
   * at, which makes it unconditionally fresh and therefore always accepted. That
   * is precisely the old last-writer-wins behaviour, now expressed inside the
   * one arbitration rather than beside it.
   */
  async setDraft(
    input: { sessionId: SessionId; text: string },
    fromClientId?: string,
  ): Promise<void> {
    await this.applyVersionedEdit(
      input.sessionId,
      { text: input.text, origin: fromClientId ?? 'seed' },
      fromClientId,
    )
  }

  /**
   * A VERSIONED edit: the sender names the rev it typed against, so a race can
   * be arbitrated instead of silently resolved in favour of whoever was last.
   *
   * ONLY A READER OF THE SESSION MAY EDIT ITS DRAFT (POD-7561). The frame came
   * from a `/client` socket, and `principal` is that connection's, never the
   * payload's: of this workspace (POD-7483), and with read rights on the
   * session, which is its owner only (design §2.3). Anything else is dropped
   * with no reply at all. A refused edit is not even answered with the current
   * document, which the arbitration below sends a rejected sender, so the frame
   * can neither overwrite another person's unsent text nor read it, and an
   * absent session and a denied one look the same (§3.1.5).
   */
  async handleDraftEdit(principal: SessionStatePrincipal, input: DraftEditMessage): Promise<void> {
    if (!actsInOrReport(principal, this.workspaceId, 'session-state:draft-edit')) return
    const fromClientId = principal.clientId
    if (!fromClientId) return
    if (!(await this.canReadSession(principal, input.sessionId))) return
    await this.applyVersionedEdit(
      input.sessionId,
      { baseRev: input.baseRev, text: input.text, origin: fromClientId },
      fromClientId,
    )
  }

  /**
   * Serve every draft this principal may see to a freshly connected client.
   *
   * The document carries its rev, and that is what makes the replay SAFE rather
   * than destructive. A client with unsent text of its own compares the rev it
   * is told against the one it last confirmed, keeps whatever the person is
   * mid-sentence on, and re-offers it (POD-2045). An unstamped replay left the
   * receiver no way to tell "newer than you" from "older than you", so it took
   * the server's word — and a reconnect after a slow patch deleted typing.
   */
  async replayDrafts(
    principal: SessionStatePrincipal,
    send: (message: LiveServerMessage) => void,
  ): Promise<void> {
    // Only to a caller of this workspace (POD-7483): another workspace's client
    // is shown nothing.
    if (!actsInOrReport(principal, this.workspaceId, 'session-state:replay')) return
    // Every stored draft (a row exists only while its text is not empty), with
    // the documents this process holds taking precedence (POD-6160). The stored
    // ones are not cached: a draft is held once its session uses it.
    const stored = await this.ports.store.sessions.loadDraftDocs()
    const candidates = new Set<SessionId>([
      ...(Object.keys(stored) as SessionId[]),
      ...this.draftDocs.keys(),
    ])
    // ONE OWNER READ FOR EVERY DRAFT (POD-7036). Asked one session at a time,
    // each parked session was a registry miss and a read of its row, on every
    // client connect: the same ~330 sessions about 5,500 times each in six days
    // on the live server (the POD-7027 audit's finding 11). `visibleSessions`
    // reads the parked ones' rows in one batch and answers as `canReadSession`.
    const visible = await this.visibleSessions(principal, [...candidates])
    const visibleIds = [...candidates].filter((sessionId) => visible.has(sessionId))
    // No await may separate reading a document from sending it. Live edits can
    // replace draftDocs during authorization; replaying a captured older rev
    // afterward would overwrite the client's newer text (POD-3539).
    for (const sessionId of visibleIds) {
      const row = stored[sessionId]
      const doc =
        this.draftDocs.get(sessionId) ??
        (row
          ? {
              sessionId,
              text: row.text,
              rev: row.rev,
              origin: row.origin ?? 'seed',
              editedAt: row.updatedAt,
              history: row.history,
            }
          : undefined)
      if (doc?.text) send(this.draftWire(doc))
    }
  }

  private applyVersionedEdit(
    sessionId: SessionId,
    edit: { baseRev?: number; text: string; origin: string },
    fromClientId?: string,
  ): Promise<void> {
    // The DRAFT-tag commit suspends. Serialize the complete edit so a later
    // clear cannot overtake that commit and leave the older tag installed.
    let queue = this.draftEdits.get(sessionId)
    if (!queue) {
      queue = { tail: Promise.resolve(), cancelled: false }
      this.draftEdits.set(sessionId, queue)
    }
    const currentQueue = queue
    const operation = currentQueue.tail
      .catch(() => {})
      .then(async () => {
        if (!currentQueue.cancelled) await this.commitVersionedEdit(sessionId, edit, fromClientId)
      })
    currentQueue.tail = operation
    return operation.finally(() => {
      if (this.draftEdits.get(sessionId) === currentQueue && currentQueue.tail === operation) {
        this.draftEdits.delete(sessionId)
      }
    })
  }

  private async commitVersionedEdit(
    sessionId: SessionId,
    edit: { baseRev?: number; text: string; origin: string },
    fromClientId?: string,
  ): Promise<void> {
    // WHO HEARS ABOUT IT, resolved before the document is read (an await here
    // separates nothing: the read below is what the send must not be split
    // from). A session whose owner cannot be resolved has no audience.
    const owner = await this.ports.sessionOwner({ sessionId })
    const current = (await this.docOf(sessionId)) ?? emptyDraftDoc(sessionId)
    const result = applyDraftEdit(current, {
      baseRev: edit.baseRev ?? current.rev,
      text: edit.text,
      origin: edit.origin,
      at: new Date().toISOString(),
    })
    if (result.status === 'rejected') {
      if (fromClientId) this.ports.deliverToClient(fromClientId, this.draftWire(result.doc))
      return
    }
    if (!result.changed) {
      // A restored/offline edit may already be the server's current text. It
      // still needs an acknowledgement, especially for a retried clear whose
      // empty document is omitted from reconnect replay. Otherwise that device
      // stays dirty and later re-offers its cache over another device's edit.
      if (fromClientId) this.ports.deliverToClient(fromClientId, this.draftWire(result.doc))
      return
    }
    const doc = result.doc
    this.draftDocs.set(sessionId, doc)
    const session = this.ports.getSession(sessionId)
    const draftNonemptyChanged = session && (session.draftUpdatedAt !== undefined) !== !!doc.text
    // THE TAG IS WRITTEN THROUGH THE WRITE THAT PERSISTS IT [POD-3330] when the
    // DRAFT/no-DRAFT bit flips, because that is the case with a commit in the
    // span. Every other edit leaves the stamp alone: it is the draft's LISTED
    // time (POD-8045), which only the draft row's write statement moves, at most
    // once per `DRAFT_LISTED_AT_MIN_GAP_MS` ({@link writeDraftDoc}).
    if (draftNonemptyChanged) {
      const listedAt = doc.text ? doc.editedAt : undefined
      try {
        await this.ports.writeSession(this.ports.liveWriter, sessionId, (draft) => {
          draft.draftUpdatedAt = listedAt
        })
      } catch (error) {
        log.warn('failed to persist the DRAFT tag', { err: error, sessionId })
      }
    }
    if (this.draftDocs.get(sessionId) !== doc) return
    // TO EVERY CLIENT, THE SENDER INCLUDED (POD-2045).
    //
    // The sender is not being told what it typed — it already knows that. It is
    // being told WHERE IN THE SEQUENCE it landed, and there is no other way for
    // it to find out. Excluding it left its `baseRev` frozen at whatever it knew
    // before its own edit, so the next edit after a typing pause arrived with a
    // stale base, fell outside the soft lease, and was rejected: a wasted round
    // trip on every pause, and a draft that could never be confirmed at all.
    //
    // The echo is safe by construction on the receiving end — a client whose
    // text already equals the document treats it as convergence, not as an
    // instruction to repaint what it is typing into.
    //
    // "Every client" means every client WHO MAY READ THE SESSION (POD-7561): the
    // frame carries the draft's text, and it went to every connection of the
    // workspace, so any member saw another's private composer as it was typed.
    // The audience is the replay's (`replayDrafts`): this workspace's
    // connections whose person may reach the session.
    if (owner) {
      const workspaceId = this.workspaceId
      const target = { id: sessionId, owner: owner.owner }
      this.ports.broadcastToClients(this.draftWire(doc), {
        to: (conn) =>
          conn.workspaceId === workspaceId && mayReachPrivate(conn.principal.user, target),
      })
    }
    await this.persistDraftDoc(sessionId, doc)
    if (draftNonemptyChanged) this.ports.broadcastSessions()
  }

  private draftWire(doc: DraftDoc): LiveServerMessage {
    return {
      type: 'sessionDraftChanged',
      sessionId: doc.sessionId,
      text: doc.text,
      rev: doc.rev,
      origin: doc.origin,
      editedAt: doc.editedAt,
    }
  }

  /**
   * Persist the document behind a FIXED WINDOW, not a per-keystroke debounce
   * (POD-1204).
   *
   * It used to clear the pending timer on every accepted edit and start a new
   * one, which meant continuous typing wrote NOTHING: the window only ever
   * elapsed after the person paused. Meanwhile every one of those revs had been
   * broadcast to the clients — so anything that re-hydrates from the store
   * (a restart, `restoreDeletedForIssue` at runtime) reloaded a document whose
   * rev was BELOW the one the clients had already adopted, and their next edit
   * arrived with a base the arbitration could only reject.
   *
   * A window that is not restarted bounds that loss to one interval however long
   * the burst runs, and the write still lands on the LATEST document — the timer
   * re-reads `draftDocs`, so nothing coalesced away is lost. A clear is written
   * immediately and closes the window: it is the state that must never be a
   * debounce behind, since a stale non-empty row is what holds a session's
   * delivery.
   */
  private async persistDraftDoc(sessionId: SessionId, doc: DraftDoc): Promise<void> {
    if (!doc.text) {
      const pending = this.draftDocWriteTimers.get(sessionId)
      if (pending) clearTimeout(pending)
      this.draftDocWriteTimers.delete(sessionId)
      await this.writeDraftDoc(doc)
      return
    }
    if (this.draftDocWriteTimers.has(sessionId)) return
    const timer = setTimeout(async () => {
      this.draftDocWriteTimers.delete(sessionId)
      await this.writeDraftDoc(this.draftDocs.get(sessionId) ?? doc)
    }, DRAFT_WRITE_DEBOUNCE_MS)
    timer.unref?.()
    this.draftDocWriteTimers.set(sessionId, timer)
  }

  /**
   * Write the document's row. The statement also decides the draft's LISTED
   * time (POD-8045), the coarse `draftUpdatedAt` of the session record, from the
   * stored one, and returns it: the resident session takes that value, so a
   * record built from the session and one built from the table carry the same
   * time. A session whose draft was cleared meanwhile keeps none.
   */
  private async writeDraftDoc(doc: DraftDoc): Promise<void> {
    try {
      const { result: listedAt } = await this.ports.liveWriter.commit({
        write: async () =>
          await this.ports.store.sessions.setDraftDoc(doc.sessionId, {
            text: doc.text,
            updatedAt: doc.editedAt,
            rev: doc.rev,
            origin: doc.origin,
            history: doc.history,
          }),
      })
      const session = this.ports.getSession(doc.sessionId)
      if (listedAt !== undefined && session?.draftUpdatedAt !== undefined) {
        session.draftUpdatedAt = listedAt
      }
    } catch (error) {
      log.warn('failed to persist the versioned draft', { err: error, sessionId: doc.sessionId })
    }
  }
}
