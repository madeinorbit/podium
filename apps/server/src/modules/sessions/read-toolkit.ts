/**
 * Read toolkit tiers 1–2 (#237): the escalation
 * ladder's cheap rungs.
 *
 *  - status: structured snapshot — phase, issue stage/todos, last commits on
 *    the session's branch, files touched, unacked message count. NO transcript
 *    text, ~200 tokens.
 *  - read: bounded raw-transcript window over the existing uuid-cursor
 *    transcriptRead infra, hard-capped per call.
 *
 * Authz mirrors messaging (the caller gates live in the relay/router arms);
 * every cross-session read is event-logged here (transcripts can carry secrets).
 */

import type {
  IssueId,
  MachineId,
  SessionId,
  SessionMeta,
  SessionReadResult,
  SessionRecapResult,
  SessionStatusResult,
  SessionStatusSubagent,
  TranscriptItem,
} from '@podium/model'
import { shownSessionStatus } from '@podium/model'
import { parseSessionRef, type SessionIdentifierResolution } from '@podium/protocol'
import { TRPCError } from '@trpc/server'
import { selectMailNudgeSession } from '../../issue-util'
import type { EventsRepository } from '../../store/events'
import type { ReadWatermarksRepository } from '../../store/read-watermarks'
import type { IssueService } from '../issues/service'
import type { MessageDeliveryService } from '../messages/service'
import type { SessionFacts } from './facts'
import type { SessionRefFacts } from './refs'
import { ambiguousSessionPrefixMessage } from './session-access'
import { buildTranscriptDelta, buildTranscriptRecap, lineForItem } from './transcript-recap'

/** Hard caps: transcript lines per read call and turns per window. */
export const READ_LINE_CAP = 200
export const READ_TURN_CAP = 50
/** Recap (tier 3): max transcript items summarized per call and max recap chars. */
export const RECAP_ITEM_CAP = 400
export const RECAP_CHAR_CAP = 12_000

/** The read models now live in `@podium/model` so `apps/cli` can name them too
 *  (POD-366, inventory §2.1 #22). Re-exported here because this module is the
 *  server's read-toolkit entry point and its consumers import them from it — the
 *  definition moved, the import surface did not. `SessionStatusSubagent` and the
 *  runtime keys ab75ab1e added to `SessionStatusResult` moved with them. */
export type { SessionReadResult, SessionRecapResult, SessionStatusResult, SessionStatusSubagent }

export interface SessionReadToolkitDeps {
  /**
   * THE CHEAP FLEET READ [POD-3857]. Every question this toolkit asks of the
   * fleet — which session does this ref name, which issue's members are
   * candidates, which sessions descend from this one — is decided by fields the
   * live registry already holds. Only the sessions that SURVIVE those decisions
   * are wired, through the two narrow reads below.
   */
  /** These sessions' facts (POD-6160: from the database where they are not
   *  resident); unknown ids are absent. */
  readSessionFactsByIds(sessionIds: readonly SessionId[]): Promise<SessionFacts[]>
  /** Sessions whose id starts with a short id. */
  readSessionFactsByIdPrefix(prefix: string): Promise<SessionFacts[]>
  /** The candidates a birth ref can name. */
  readSessionFactsByBirthRef(
    ref: { seq: number; letter: string } | { draft: number },
  ): Promise<SessionFacts[]>
  /** The member sessions of one issue. */
  readSessionFactsByIssue(worktreePath: string | null, issueId: IssueId): Promise<SessionFacts[]>
  /** The sessions spawned by any of these sessions. */
  readSessionFactsSpawnedBy(parentIds: readonly SessionId[]): Promise<SessionFacts[]>
  /**
   * R6 (POD-8050): the sessions among these whose saved `session.activity` is LIVE and busy. A
   * last-known busy (the machine is offline) answers not busy.
   */
  liveBusy(sessionIds: readonly SessionId[]): Promise<ReadonlySet<SessionId>>
  /** ONE session by id, wired [POD-1646]. */
  sessionById(sessionId: SessionId): Promise<SessionMeta | undefined>
  /** A KNOWN SET, wired [POD-2322] — the subagent tree, once it is known. */
  sessionsById(sessionIds: Iterable<SessionId>): Promise<SessionMeta[]>
  /** Refs from durable session inputs and the current issue/repo source rows. */
  sessionRefs(sessions: readonly SessionRefFacts[]): Promise<ReadonlyMap<SessionId, string>>
  /** Current machine label from the machines service, including its id fallback. */
  machineName(machineId: MachineId): Promise<string>
  /** The server's own daemon link to a machine, for the shown status
   *  (`shownSessionStatus`, ADR 12 D1). */
  machineOnline(machineId: MachineId): boolean
  issues: IssueService
  messages: MessageDeliveryService
  events: Pick<EventsRepository, 'appendEvent'>
  /** Persisted per-(reader, target) recap watermarks (tier 3). */
  watermarks: Pick<ReadWatermarksRepository, 'getRecapWatermark' | 'setRecapWatermark'>
  /** Allowlisted daemon git op ('log' → oneline -20, 'status' → porcelain -b). */
  readRepo(
    op: 'log' | 'status',
    cwd: string,
    machineId?: MachineId,
  ): Promise<{ ok: boolean; output: string }>
  /** The uuid-cursor transcript window read (modules/machines/rpc.readTranscript). */
  readTranscript(input: {
    sessionId: SessionId
    anchor?: string
    direction: 'before' | 'after'
    limit: number
  }): Promise<{
    items: TranscriptItem[]
    head?: string
    tail?: string
    reset?: boolean
    hasMore: boolean
  }>
  now(): string
}

/**
 * WHO is reading — a Podium session, or the operator (POD-362).
 *
 * NOT a bare `SessionId`: `router.ts` passes `capability.actorSessionId ??
 * 'operator'`, and `'operator'` is a SENTINEL, not an id. Branding it would
 * launder a non-id into the session space — the same mistake ADR 1 Am2 D16.2
 * carves MachineId's 'local' out to prevent. As a union the sentinel stays
 * visible and every consumer that cares must narrow.
 */
export type ReaderRef = SessionId | 'operator'

// needed a cast there and buried a third reader kind.

export class SessionReadToolkit {
  constructor(private readonly deps: SessionReadToolkitDeps) {}

  /** The phase a reader is shown; `busy` is the live shell busy (R6), for a session with none. */
  private phaseOf(
    session: { agentState?: { phase?: string | undefined } | undefined },
    busy: boolean,
  ): string {
    const phase = session.agentState?.phase
    if (phase === 'needs_user') return 'blocked'
    return phase ?? (busy ? 'working' : 'idle')
  }

  /**
   * The spawn subtree under one session.
   *
   * The WALK runs on facts — `spawnedBy` is a plain durable field — and only
   * the descendants it finds are wired [POD-3857]. That matters here more than
   * anywhere else in this file: the walk is over the WHOLE fleet at every level
   * of the queue, and a status read on a session with no children used to build
   * the full reader-scoped projection to discover exactly that.
   *
   * The narrow wired read establishes visibility. Labels then come directly
   * from the source rows through the same helper as typed-ref resolution.
   */
  private async subagentsOf(target: { sessionId: SessionId }): Promise<SessionStatusSubagent[]> {
    const found: Array<{ child: SessionFacts; parentSessionId: SessionId }> = []
    const seen = new Set([target.sessionId])
    // One read per LEVEL of the tree, never per session: each level's children
    // are asked for together, then queued under their parents in level order.
    let level: SessionId[] = [target.sessionId]
    while (level.length > 0) {
      const children = (await this.deps.readSessionFactsSpawnedBy(level)).filter(
        (child) => !seen.has(child.sessionId),
      )
      const next: SessionId[] = []
      for (const parentSessionId of level) {
        for (const child of children) {
          if (seen.has(child.sessionId)) continue
          if (child.spawnedBy !== `session:${parentSessionId}`) continue
          seen.add(child.sessionId)
          next.push(child.sessionId)
          found.push({ child, parentSessionId })
        }
      }
      level = next
    }
    if (found.length === 0) return []
    const wired = new Map(
      (await this.deps.sessionsById(found.map((f) => f.child.sessionId))).map((s) => [
        s.sessionId,
        s,
      ]),
    )
    // AN INVISIBLE ANCESTOR HIDES ITS DESCENDANTS, as it did before POD-3857.
    //
    // The walk above runs on facts, which have no visibility rule, so it
    // reaches children the old walk never got to: that one enumerated a
    // reader-scoped list, so an unreadable child was simply not there to be
    // queued, and its own children were unreachable through it. Dropping only
    // the unreadable rows at the end would therefore PROMOTE a hidden session's
    // children into a reader's view. Re-walk from the target instead, admitting
    // a session only when it is readable AND its parent was kept.
    const visible = new Set([target.sessionId])
    let grew = true
    while (grew) {
      grew = false
      for (const { child, parentSessionId } of found) {
        if (visible.has(child.sessionId)) continue
        if (!visible.has(parentSessionId) || !wired.has(child.sessionId)) continue
        visible.add(child.sessionId)
        grew = true
      }
    }
    const result: SessionStatusSubagent[] = []
    const busy = await this.deps.liveBusy(
      found.filter(({ child }) => visible.has(child.sessionId)).map(({ child }) => child.sessionId),
    )
    const refs = await this.deps.sessionRefs(
      found.filter(({ child }) => visible.has(child.sessionId)).map(({ child }) => child),
    )
    for (const { child, parentSessionId } of found) {
      if (!visible.has(child.sessionId)) continue
      const displayRef = refs.get(child.sessionId)
      result.push({
        sessionId: child.sessionId,
        ...(displayRef ? { displayRef } : {}),
        parentSessionId,
        harness: child.agentKind,
        model: child.observedModel ?? child.requestedModel ?? child.model ?? null,
        effort: child.observedEffort ?? child.requestedEffort ?? child.effort ?? null,
        contextUsagePercent: child.contextUsagePercent ?? null,
        contextUse: child.contextUse ?? null,
        status: this.shownStatus(child),
        phase: this.phaseOf(child, busy.has(child.sessionId)),
      })
    }
    return result
  }

  /**
   * A SESSION IDENTIFIER, RESOLVED WITHOUT A FLEET PASS [POD-3857].
   *
   * An internal id answers off facts alone — that is the overwhelmingly common
   * case and it costs a `find`. A human-facing BIRTH REF cannot: `displayRef`
   * is formatted from the ref issue's row and its repo's current prefix.
   *
   * What makes the ref case cheap anyway is that the ref's own SHAPE narrows
   * the candidates first. `PREFIX-seq-LETTER` can only be a session holding
   * that letter, and `PREFIX-DRAFT-n` only one holding that draft ordinal — a
   * handful of sessions across the fleet, and usually exactly one. Those are
   * visibility-checked, then their refs are read from those sources. Matching
   * keeps the protocol's trimmed, exact comparison.
   */
  private async resolveFacts(identifier: string): Promise<SessionFacts | undefined> {
    const match = await this.matchFacts(identifier)
    if (match.kind === 'ambiguous') {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: ambiguousSessionPrefixMessage(identifier, match.candidates),
      })
    }
    return match.kind === 'session' ? match.facts : undefined
  }

  /** {@link resolveFacts}' rule with the ambiguous outcome as a VALUE, so a link
   *  resolver can say "ambiguous" without parsing an error string (POD-4637).
   *  There is one rule; the throwing form above is this plus a throw. */
  private async matchFacts(
    identifier: string,
  ): Promise<
    | { kind: 'session'; facts: SessionFacts }
    | { kind: 'ambiguous'; candidates: SessionId[] }
    | { kind: 'absent' }
  > {
    const [direct] = identifier
      ? await this.deps.readSessionFactsByIds([identifier as SessionId])
      : []
    if (direct) return { kind: 'session', facts: direct }
    // Unambiguous id PREFIX (POD-4536) — the short id the UI shows. Exact first
    // so a full uuid never scans; a prefix matching exactly one session resolves,
    // several is ambiguous naming the candidates (never silently picks), none
    // falls through to the birth-ref / issue-ref arms below.
    if (identifier) {
      const prefixed = await this.deps.readSessionFactsByIdPrefix(identifier)
      if (prefixed.length === 1 && prefixed[0]) return { kind: 'session', facts: prefixed[0] }
      if (prefixed.length > 1) {
        return { kind: 'ambiguous', candidates: prefixed.map((s) => s.sessionId) }
      }
    }
    const parsed = parseSessionRef(identifier)
    if (!parsed) return { kind: 'absent' }
    const candidates = await this.deps.readSessionFactsByBirthRef(
      parsed.letter !== undefined && parsed.seq !== undefined
        ? { seq: parsed.seq, letter: parsed.letter }
        : { draft: parsed.draft ?? -1 },
    )
    if (candidates.length === 0) return { kind: 'absent' }
    const wired = await this.deps.sessionsById(candidates.map((c) => c.sessionId))
    const readable = new Set(wired.map((session) => session.sessionId))
    const refs = await this.deps.sessionRefs(candidates.filter((c) => readable.has(c.sessionId)))
    const facts = candidates.find((c) => refs.get(c.sessionId) === identifier.trim())
    return facts ? { kind: 'session', facts } : { kind: 'absent' }
  }

  /**
   * WHAT A SESSION LINK NAMES (POD-4637) — the web `?pane=` link and the phone
   * session route ask this instead of matching prefixes themselves, so a link
   * and `podium session status` can never disagree about a short id.
   *
   * A SESSION identifier only: unlike {@link resolveTarget} it does not fall back
   * to an issue ref, because a session link naming an issue is a wrong link, not
   * a request for "that issue's best session". Visibility is the caller's gate
   * (the tRPC arm filters by the reader), since facts carry none.
   */
  async resolveIdentifier(identifier: string): Promise<SessionIdentifierResolution> {
    const match = await this.matchFacts(identifier)
    if (match.kind === 'session') return { kind: 'session', sessionId: match.facts.sessionId }
    if (match.kind === 'absent') return match
    const candidates = [...match.candidates].sort()
    return {
      kind: 'ambiguous',
      prefix: identifier,
      candidates,
      message: ambiguousSessionPrefixMessage(identifier, candidates),
    }
  }

  /**
   * A session identifier the READER MAY SEE.
   *
   * Facts carry no visibility — they are the server's own view of its fleet —
   * so a transcript read resolves through them and then confirms against the
   * by-id projection, which applies `canReadSession` for the same principal the
   * full list applied it for. Before POD-3857 the visibility check came for
   * free, because the list this resolved against was already reader-scoped;
   * this keeps that property rather than inheriting it. It matters here more
   * than anywhere else in this file: what follows a successful resolve is
   * transcript text, which can carry secrets.
   */
  private async resolveVisible(identifier: string): Promise<SessionMeta | undefined> {
    const found = await this.resolveFacts(identifier)
    return found ? await this.deps.sessionById(found.sessionId) : undefined
  }

  /** Resolve a status ref — a session id/birth ref, or an issue ref
   *  (#N/seq/id) whose best member session (live preferred, else most recent
   *  agent) is picked. */
  async resolveTarget(ref: string): Promise<SessionFacts | undefined> {
    const direct = await this.resolveFacts(ref)
    if (direct) return direct
    let issueId: string
    try {
      issueId = await this.deps.issues.reports.resolveRef(ref)
    } catch {
      return undefined
    }
    const issue = await this.deps.issues.reports.getMeta(issueId)
    if (!issue) return undefined
    const members = await this.deps.readSessionFactsByIssue(issue.worktreePath ?? null, issue.id)
    const live = selectMailNudgeSession(members)
    if (live) return members.find((s) => s.sessionId === live)
    // Most recent by the record's time (POD-8055): a stopped session's carries its final activity.
    return [...members]
      .filter((s) => s.agentKind !== 'shell')
      .sort((a, b) => (b.lastActiveAt ?? '').localeCompare(a.lastActiveAt ?? ''))
      .at(0)
  }

  /** The status as the CLI shows it: `reconnecting` over a running session
   *  whose machine this server has no daemon link to now. */
  private shownStatus(s: { status: string; machineId?: MachineId | undefined }): string {
    return shownSessionStatus(
      s.status,
      s.machineId ? this.deps.machineOnline(s.machineId) : undefined,
    )
  }

  async status(ref: string, reader: ReaderRef): Promise<SessionStatusResult> {
    const found = await this.resolveTarget(ref)
    if (!found) throw new TRPCError({ code: 'NOT_FOUND', message: `no session found for ${ref}` })
    // SELECTED from facts, WIRED once [POD-3857]. The status payload names the
    // bound driver and checks visibility on this one session. Its machine
    // label is read directly from the machines service.
    const target = await this.deps.sessionById(found.sessionId)
    if (!target) throw new TRPCError({ code: 'NOT_FOUND', message: `no session found for ${ref}` })
    await this.logRead('session.status_read', target.sessionId, reader)
    const issues = this.deps.issues
    const issueId = target.issueId ?? (await issues.reports.issueForCwd(target.cwd))
    // Full wire is intentional: status surfaces the derived panel todo projection.
    const issue = issueId ? await issues.reports.get(issueId) : null
    const [log, status] = await Promise.all([
      this.deps.readRepo('log', target.cwd, target.machineId).catch(() => ({
        ok: false,
        output: '',
      })),
      this.deps.readRepo('status', target.cwd, target.machineId).catch(() => ({
        ok: false,
        output: '',
      })),
    ])
    const lines = (r: { ok: boolean; output: string }): string[] =>
      r.ok ? r.output.split('\n').filter(Boolean) : []
    const todos = (issue?.panel?.todos ?? []).map(
      (t: { text: string; done: boolean }) => `[${t.done ? 'x' : ' '}] ${t.text}`,
    )
    const agentPhase = target.agentState?.phase
    const phase = this.phaseOf(
      target,
      (await this.deps.liveBusy([target.sessionId])).has(target.sessionId),
    )
    const error = agentPhase === 'errored' ? (target.agentState?.error ?? null) : null
    return {
      sessionId: target.sessionId,
      agentKind: target.agentKind,
      harness: target.agentKind,
      driverId: target.driverId ?? null,
      requestedDriverId: target.requestedDriverId ?? null,
      status: this.shownStatus(target),
      phase,
      machine:
        (target.machineId ? await this.deps.machineName(target.machineId) : null) ||
        target.machineId ||
        null,
      /**
       * OBSERVED, THEN REQUESTED, THEN LAUNCHED (POD-3081).
       *
       * ONE FIELD CANNOT SAY "asked for Y, still answering as X", so this read
       * answers the question it is actually asked — WHAT IS ANSWERING — and the
       * observation keeps precedence even right after a sticky configure. That
       * is not a gap: `configure` on every headless driver is `next-turn`, so a
       * session mid-turn genuinely IS still on the old model, and reporting the
       * new one here would be the change-looks-applied misreport this whole axis
       * exists to stop. The next assistant turn re-stamps `observedModel` and
       * the two agree again.
       *
       * The REQUESTED arm is what makes the window between them honest rather
       * than blank: a session configured before it has ever been observed has no
       * observation to fall back on, and the launch value — the weakest of the
       * three claims — would otherwise name a model nobody is on any more.
       * Consumers that need to show BOTH halves read `requestedModel` and
       * `observedModel` off `SessionMeta`; this is the single-value read.
       */
      model: target.observedModel ?? target.requestedModel ?? target.model ?? null,
      effort: target.observedEffort ?? target.requestedEffort ?? target.effort ?? null,
      // The facts reader joins the saved measurement, independent of this process's sessions.
      contextUsagePercent: found.contextUsagePercent ?? null,
      contextUse: found.contextUse ?? null,
      account: target.credentialId ?? target.accountId ?? null,
      error,
      draft: target.draftUpdatedAt !== undefined,
      nativeSubagentCount: target.agentState?.nativeSubagentCount ?? 0,
      nativeSubagents: target.agentState?.nativeSubagents ?? [],
      subagents: await this.subagentsOf(target),
      issue: issue
        ? {
            seq: issue.seq,
            stage: issue.stage,
            title: issue.title,
            todos,
            ...(issue.closedReason != null ? { closedReason: issue.closedReason } : {}),
          }
        : null,
      commits: lines(log).slice(0, 5),
      // First porcelain -b line is the branch header — keep it (names the branch),
      // then the touched files, capped so status stays ~200 tokens.
      files: lines(status).slice(0, 21),
      unackedMessages: (await this.deps.messages.deliveredUnacked(target.sessionId)).length,
    }
  }

  async read(
    input: { sessionId: SessionId; turns?: number; cursor?: string },
    reader: ReaderRef,
  ): Promise<SessionReadResult> {
    const target = await this.resolveVisible(input.sessionId)
    if (!target)
      throw new TRPCError({ code: 'NOT_FOUND', message: `unknown session ${input.sessionId}` })
    await this.logRead('session.transcript_read', target.sessionId, reader)
    const limit = Math.min(Math.max(1, input.turns ?? 20), READ_TURN_CAP)
    const slice = await this.deps.readTranscript({
      sessionId: target.sessionId,
      ...(input.cursor ? { anchor: input.cursor } : {}),
      direction: 'before',
      limit,
    })
    // Hard line cap across the whole window: drop OLDER items first so the most
    // recent context survives, and truncate any single oversized body.
    let lines = 0
    let truncated = false
    const kept: TranscriptItem[] = []
    for (const item of [...slice.items].reverse()) {
      const text = item.text.split('\n').slice(0, READ_LINE_CAP).join('\n')
      const n = text.split('\n').length + 1
      if (lines + n > READ_LINE_CAP) {
        truncated = true
        break
      }
      lines += n
      kept.unshift({ ...item, text })
    }
    if (kept.length < slice.items.length) truncated = true
    return {
      sessionId: target.sessionId,
      items: kept.map((i) => ({
        role: i.role,
        text: i.text,
        ...(i.toolName ? { toolName: i.toolName } : {}),
        ...(i.toolInput ? { toolInput: i.toolInput } : {}),
        ...(i.ts ? { ts: i.ts } : {}),
      })),
      // Truncation can remove the oldest rows. Ask the same source for the
      // retained window's boundary instead of manufacturing a provider cursor.
      cursor:
        kept.length > 0 && kept.length < slice.items.length
          ? ((
              await this.deps.readTranscript({
                sessionId: target.sessionId,
                ...(input.cursor ? { anchor: input.cursor } : {}),
                direction: 'before',
                limit: kept.length,
              })
            ).head ??
            kept[0]?.cursor ??
            null)
          : (slice.head ?? kept[0]?.cursor ?? null),
      hasMore: slice.hasMore || truncated,
      truncated,
    }
  }

  /**
   * Tier 3 — `podium session recap <id> [--since <watermark>]`: a server-side
   * summary of the session's transcript SINCE a watermark, over the existing
   * transcript recap formatters. The advanced watermark is returned
   * AND persisted per (reader, target), so a parent polling its child pays
   * only for the delta on every check-in. Explicit --since overrides the
   * persisted mark (re-summarize from an older point without losing it is not
   * a goal — the persisted mark still advances).
   */
  async recap(
    input: { sessionId: SessionId; since?: string },
    reader: ReaderRef,
  ): Promise<SessionRecapResult> {
    const target = await this.resolveVisible(input.sessionId)
    if (!target)
      throw new TRPCError({ code: 'NOT_FOUND', message: `unknown session ${input.sessionId}` })
    await this.logRead('session.recap_read', target.sessionId, reader)
    const since =
      input.since ??
      (await this.deps.watermarks.getRecapWatermark(reader, target.sessionId)) ??
      undefined
    // Delta read when a watermark exists ('after' the cursor); first contact
    // summarizes the latest window instead of the whole history.
    const slice = since
      ? await this.deps.readTranscript({
          sessionId: target.sessionId,
          anchor: since,
          direction: 'after',
          limit: RECAP_ITEM_CAP,
        })
      : await this.deps.readTranscript({
          sessionId: target.sessionId,
          direction: 'before',
          limit: RECAP_ITEM_CAP,
        })
    const effectiveSince = slice.reset ? undefined : since
    const items = slice.items
    if (items.length === 0) {
      return {
        sessionId: target.sessionId,
        recap: effectiveSince
          ? `No new activity since watermark ${since}.`
          : 'No transcript items found for this session.',
        watermark: effectiveSince ?? null,
        newItems: 0,
        delta: effectiveSince !== undefined,
      }
    }
    const head = buildTranscriptRecap(items)
    const body = effectiveSince
      ? buildTranscriptDelta({
          prev: { itemId: effectiveSince },
          delta: items,
          now: this.deps.now(),
        })
      : `Latest activity (${items.length} items):\n${items.map(lineForItem).join('\n')}`
    const recap = `${head}\n\n${body}`.slice(0, RECAP_CHAR_CAP)
    // The watermark is the newest item's cursor (the transcriptRead paging
    // anchor). Items without a cursor keep the previous mark rather than
    // corrupting it.
    const last = [...items].reverse().find((i) => i.cursor)
    const watermark = slice.tail ?? last?.cursor ?? effectiveSince ?? null
    if (watermark) {
      await this.deps.watermarks.setRecapWatermark(
        reader,
        target.sessionId,
        watermark,
        this.deps.now(),
      )
    }
    return {
      sessionId: target.sessionId,
      recap,
      watermark,
      newItems: items.length,
      delta: effectiveSince !== undefined,
    }
  }

  /** Event-log every cross-session read. */
  private async logRead(kind: string, sessionId: SessionId, reader: ReaderRef): Promise<void> {
    try {
      await this.deps.events.appendEvent({
        ts: this.deps.now(),
        kind,
        subject: sessionId,
        payload: { reader },
      })
    } catch {}
  }
}
