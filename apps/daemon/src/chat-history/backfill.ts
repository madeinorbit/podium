/**
 * THE DAEMON'S HISTORY BACKFILL (POD-9060; design POD-9047, "transcript proposal by role").
 *
 * After its link is established, the daemon asks the server for its sessions whose history from
 * before the item store is not handled, 50 at a time, newest first. For each it reads the native
 * source, cuts what lies before the session's lowest stored item into pack files
 * (`history-packs.ts`) and uploads them, newest first, to the api role's
 * `PUT /machine-upload/history/...`, then reports what became of it (`done`, `none`,
 * `cannot-join`). The machine role writes the report to the session row. A join found neither
 * by key nor by content (`history-packs.ts`) is logged with its reason, and each pass logs how
 * many sessions ended each way.
 *
 * NEWEST FIRST (POD-9195): what is there always reaches from the join down without a hole, so a
 * reader who pages back while the upload runs, or after it stopped, meets an end and never a
 * jump. A daemon from before that sent the oldest files first; the server answers those as done
 * and the files between them and the join close the hole.
 *
 * IT KEEPS NO LIST OF ITS OWN. After a restart or a reconnect, and every
 * {@link HISTORY_LOOK_MS} while linked (POD-9195), it asks for the list again; a session still
 * not handled is read and cut again, the same way, and the server answers the ranges it holds as
 * done. So a session that comes up after the link (its first item is stored, it moved here) is
 * copied without waiting for the next link. A look does nothing while live items wait to leave.
 *
 * A SESSION THAT FAILS (an unreadable source, a refused or broken upload) is tried again after
 * one look's time, then after twice that, and so on up to a day, however often the link comes
 * back: a big source is not read over and over. One that cannot be cut at all (too long, an item
 * too large) is not read again while the server names the same start for it. After
 * {@link FAILURES_BEFORE_SAID} failures (at once when it cannot be cut) the server is told, and
 * the chat says that its older messages can't be shown; a later success takes that back. A server
 * that did not save the problem, or that is too old to read one, is told again at every look and
 * link, without reading the source again. The failures are kept in memory: a new daemon tries
 * everything again.
 *
 * IT NEVER SLOWS A RUNNING SESSION. One file at a time, and a file goes only while the
 * runtime-event outbox is empty: a live item waiting to leave always goes first. Reads yield to
 * the event loop between pages.
 *
 * WHILE COPIES ARE OFF (POD-9520) nothing is asked and nothing goes: {@link ChatHistoryBackfill.stop}
 * ends a pass between two requests, and the next link or the setting's end starts one. The server
 * names no session then either, and refuses a file that was already on its way.
 *
 * A session this daemon holds running with no stored item is left out, here and by the server:
 * its live path and the upload could carry the same item. Once its first item is stored, the
 * server lists it with that item as its join.
 */
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { TranscriptSource } from '@podium/harness/store'
import { createLogger } from '@podium/logger'
import type { SessionId } from '@podium/model'
import {
  CHAT_HISTORY_BELOW_HEADER,
  type ChatHistoryProblem,
  type ChatHistorySession,
  type ChatHistoryState,
  chatHistoryUploadPath,
  MACHINE_UPLOAD_SHA256_HEADER,
} from '@podium/protocol/daemon'
import { ChatHistoryCallAborted, type ChatHistoryCalls } from './calls'
import {
  buildHistoryPacks,
  type CannotJoinReason,
  type HistoryPackPlan,
  type SpooledHistoryPack,
} from './history-packs'

const log = createLogger('daemon:chat-history')

/** How often the outbox is looked at while a file waits for it to empty. */
export const OUTBOX_POLL_MS = 250
/** How long after a pass the list is asked for again (POD-9195). */
export const HISTORY_LOOK_MS = 10 * 60_000
/** A look that found live items waiting looks again this much later. */
const BUSY_LOOK_MS = 60_000
/** The longest a failing session waits for its next try. */
const RETRY_MAX_MS = 24 * 60 * 60_000
/** Failures of one session before its chat says so. */
export const FAILURES_BEFORE_SAID = 3
/** A token is asked for again this long before it expires. */
const TOKEN_MARGIN_MS = 60_000
/** How long one upload may take. */
const UPLOAD_TIMEOUT_MS = 120_000

export interface ChatHistoryBackfillDeps {
  readonly calls: Pick<ChatHistoryCalls, 'uploadToken' | 'list' | 'result' | 'problem'>
  /** The session's native source, as the transcript read builds it. */
  readSource(session: ChatHistorySession): Promise<TranscriptSource>
  /** Live items waiting in the runtime-event outbox. */
  outboxPending(): number
  /** Whether this daemon holds the session with a process. */
  holdsRunning(sessionId: SessionId): boolean
  /** Whether chats may be copied up (POD-9520); absent: they may. */
  copies?(): boolean
  /** The upload URL for a path, or undefined while there is no server to send to. */
  uploadUrl(path: string): string | undefined
  /** The folder history files are spooled in, one sub-folder a session. */
  spoolRoot: string
  fetch?: typeof fetch
  now?: () => number
  /** Runs `run` once after `ms`; answers how to cancel it. Tests pass their own. */
  later?: (run: () => Promise<void> | undefined, ms: number) => () => void
  /** Tests: the outbox poll and the copy wait. */
  pollMs?: number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

/** Why one session stopped short: its files stay unfinished until a later try. */
class SessionStopped extends Error {}

/** A session that failed, until it succeeds or the server names another start for it. */
interface FailedSession {
  /** What was tried: its source and its lowest stored item, as the server named them. */
  readonly of: string
  readonly failures: number
  /** Not before this (epoch ms). */
  readonly nextAt: number
  /** What its chat shall say, once it failed often enough. */
  readonly problem: ChatHistoryProblem | undefined
  /** What the server saved. */
  said: ChatHistoryProblem | undefined
}

/** What one pass did, by outcome; a cannot-join by its reason. */
export interface ChatHistoryPassCounts {
  done: number
  none: number
  cannotJoin: Record<CannotJoinReason, number>
  /** Left for a later try: unfit, unreadable, stopped, or not due yet. */
  left: number
}

const emptyCounts = (): ChatHistoryPassCounts => ({
  done: 0,
  none: 0,
  cannotJoin: { 'not-found': 0, ambiguous: 0, 'no-time': 0 },
  left: 0,
})

export class ChatHistoryBackfill {
  private run: AbortController | undefined
  private cancelLook: (() => void) | undefined
  private readonly failed = new Map<SessionId, FailedSession>()
  /** The last finished pass's counts (tests, diagnostics). */
  lastPass: ChatHistoryPassCounts | undefined
  private token: { value: string; expiresAt: number } | undefined
  private readonly now: () => number
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
  private readonly later: NonNullable<ChatHistoryBackfillDeps['later']>

  constructor(private readonly deps: ChatHistoryBackfillDeps) {
    this.now = deps.now ?? Date.now
    this.sleep = deps.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }))
    this.later =
      deps.later ??
      ((look, ms) => {
        const timer = setTimeout(() => void look(), ms)
        timer.unref()
        return () => clearTimeout(timer)
      })
  }

  /** A link is established: start a pass unless one runs. Answers the pass. */
  linkUp(): Promise<void> | undefined {
    if (this.run || this.deps.copies?.() === false) return undefined
    this.cancelLook?.()
    this.cancelLook = undefined
    const run = new AbortController()
    this.run = run
    return this.pass(run.signal)
      .catch((err) => {
        if (!run.signal.aborted && !(err instanceof ChatHistoryCallAborted))
          log.warn('history backfill pass failed', { err })
      })
      .finally(() => {
        if (this.run !== run) return
        this.run = undefined
        this.lookIn(HISTORY_LOOK_MS)
      })
  }

  /** Ask for the list again after `ms`, unless live items wait to leave then. */
  private lookIn(ms: number): void {
    this.cancelLook = this.later(() => {
      this.cancelLook = undefined
      if (this.deps.outboxPending() === 0) return this.linkUp()
      this.lookIn(BUSY_LOOK_MS)
      return undefined
    }, ms)
  }

  /** Copies were turned off: stop the pass and look no more until the next {@link linkUp}. */
  stop(): void {
    this.close()
  }

  /** The daemon closes: stop the pass. */
  close(): void {
    this.cancelLook?.()
    this.cancelLook = undefined
    this.run?.abort()
    this.run = undefined
  }

  private async pass(signal: AbortSignal): Promise<void> {
    const counts = emptyCounts()
    await this.sessions(signal, counts)
    this.lastPass = counts
    const cannotJoin = Object.values(counts.cannotJoin).reduce((sum, n) => sum + n, 0)
    if (counts.done + counts.none + counts.left + cannotJoin > 0)
      log.info('history backfill pass finished', { ...counts })
  }

  private async sessions(signal: AbortSignal, counts: ChatHistoryPassCounts): Promise<void> {
    let after: string | undefined
    for (;;) {
      const page = await this.deps.calls.list(after, signal)
      if (!page.ok) {
        log.warn('history backfill list refused', { reason: page.reason })
        return
      }
      if (page.waitMs !== undefined && page.sessions.length === 0) {
        await this.sleep(page.waitMs, signal)
        after = undefined
        continue
      }
      for (const session of page.sessions) {
        signal.throwIfAborted()
        await this.session(session, signal, counts)
      }
      if (!page.next) return
      after = page.next
    }
  }

  /** One session: read, cut, upload, report. A failure leaves it for a later try. */
  private async session(
    session: ChatHistorySession,
    signal: AbortSignal,
    counts: ChatHistoryPassCounts,
  ): Promise<void> {
    const { sessionId } = session
    if (session.join === undefined && this.deps.holdsRunning(sessionId)) return
    // Counted as left until it ends one of the reported ways.
    counts.left += 1
    const { resume, pathHint, join: start } = session
    const of = JSON.stringify([session.cwd, resume?.value, pathHint, start?.key, start?.seq])
    const before = this.failed.get(sessionId)
    if (before?.of === of && this.now() < before.nextAt) {
      await this.tell(sessionId, before, signal)
      return
    }
    const spoolDir = join(this.deps.spoolRoot, encodeURIComponent(sessionId))
    try {
      let plan: HistoryPackPlan
      try {
        const source = await this.deps.readSource(session)
        plan = await buildHistoryPacks({
          source,
          join: session.join,
          spoolDir,
          signal,
          pause: () => new Promise((resolve) => setImmediate(resolve)),
        })
      } catch (err) {
        if (signal.aborted) throw err
        log.warn('history backfill could not read a session', { sessionId, err })
        await this.failure(sessionId, of, 'unreadable', signal)
        return
      }
      switch (plan.kind) {
        case 'unfit':
          log.warn('history backfill left a session', { sessionId, reason: plan.reason })
          await this.failure(sessionId, of, 'unreadable', signal, 'never-again')
          return
        case 'none':
          await this.report(sessionId, plan.kind, signal)
          counts.left -= 1
          counts.none += 1
          return
        case 'cannot-join':
          log.info('history backfill cannot join a session', {
            sessionId,
            reason: plan.reason,
            agentKind: session.agentKind,
          })
          await this.report(sessionId, plan.kind, signal)
          counts.left -= 1
          counts.cannotJoin[plan.reason] += 1
          return
        case 'packs':
          break
      }
      if (plan.skipped > 0)
        log.info('history backfill left out items', { sessionId, items: plan.skipped })
      const below = session.join === undefined ? 'none' : String(session.join.seq)
      for (const pack of plan.packs.toReversed()) await this.upload(sessionId, below, pack, signal)
      await this.report(sessionId, 'done', signal)
      counts.left -= 1
      counts.done += 1
      log.info('history backfill copied a session', {
        sessionId,
        files: plan.packs.length,
        first: plan.packs[0]?.firstSeq,
      })
    } catch (err) {
      if (signal.aborted || err instanceof ChatHistoryCallAborted) throw err
      await this.failure(sessionId, of, 'not-sent', signal)
      if (err instanceof SessionStopped) return
      // The connection broke: the pass ends here, and the next one goes past this session.
      throw err
    } finally {
      await rm(spoolDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  /** One more failure of a session: when it is tried again, and whether its chat says so now. */
  private async failure(
    sessionId: SessionId,
    of: string,
    problem: ChatHistoryProblem,
    signal: AbortSignal,
    again: 'later' | 'never-again' = 'later',
  ): Promise<void> {
    const before = this.failed.get(sessionId)
    const same = before?.of === of ? before : undefined
    const failures = (same?.failures ?? 0) + 1
    const nextAt =
      again === 'never-again'
        ? Number.POSITIVE_INFINITY
        : this.now() + Math.min(HISTORY_LOOK_MS * 2 ** (failures - 1), RETRY_MAX_MS)
    const say = again === 'never-again' || failures >= FAILURES_BEFORE_SAID
    const failed: FailedSession = {
      of,
      failures,
      nextAt,
      problem: say ? problem : undefined,
      said: same?.said,
    }
    this.failed.set(sessionId, failed)
    await this.tell(sessionId, failed, signal)
  }

  /** Tell the server a session's problem, until it saved it. */
  private async tell(
    sessionId: SessionId,
    failed: FailedSession,
    signal: AbortSignal,
  ): Promise<void> {
    if (failed.problem === undefined || failed.said === failed.problem) return
    if (await this.deps.calls.problem(sessionId, failed.problem, signal))
      failed.said = failed.problem
  }

  /** What became of a session. Not saved: a failure like any other, tried again later. */
  private async report(
    sessionId: SessionId,
    state: ChatHistoryState,
    signal: AbortSignal,
  ): Promise<void> {
    const saved = await this.deps.calls.result(sessionId, state, signal)
    if (!saved.ok) {
      log.warn('history result not saved', { sessionId, reason: saved.reason })
      throw new SessionStopped()
    }
    this.failed.delete(sessionId)
  }

  /** One file, once the outbox is empty. */
  private async upload(
    sessionId: SessionId,
    below: string,
    pack: SpooledHistoryPack,
    signal: AbortSignal,
  ): Promise<void> {
    const bytes = new Uint8Array(await readFile(pack.path))
    for (let attempt = 0; ; attempt++) {
      await this.outboxEmpty(signal)
      const token = await this.uploadToken(signal)
      const url = this.deps.uploadUrl(chatHistoryUploadPath(sessionId, pack.firstSeq, pack.lastSeq))
      if (!url) throw new ChatHistoryCallAborted()
      const response = await (this.deps.fetch ?? fetch)(url, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/zstd',
          [MACHINE_UPLOAD_SHA256_HEADER]: pack.sha256,
          [CHAT_HISTORY_BELOW_HEADER]: below,
        },
        body: bytes,
        signal: AbortSignal.any([signal, AbortSignal.timeout(UPLOAD_TIMEOUT_MS)]),
      })
      if (response.ok) {
        await response.body?.cancel()
        return
      }
      const reason = await response
        .json()
        .then((body) => (body as { reason?: string }).reason)
        .catch(() => undefined)
      // A token the server no longer takes (a restart of its key's row, a clock step): once more.
      if (response.status === 401 && attempt === 0) {
        this.token = undefined
        continue
      }
      log.warn('history upload refused', {
        sessionId,
        first: pack.firstSeq,
        last: pack.lastSeq,
        status: response.status,
        reason,
      })
      throw new SessionStopped()
    }
  }

  private async uploadToken(signal: AbortSignal): Promise<string> {
    const held = this.token
    if (held && held.expiresAt - TOKEN_MARGIN_MS > this.now()) return held.value
    const answer = await this.deps.calls.uploadToken(signal)
    if (!answer.ok || !answer.token || answer.expiresAt === undefined) {
      log.warn('no upload token', { reason: answer.reason })
      throw new SessionStopped()
    }
    this.token = { value: answer.token, expiresAt: answer.expiresAt }
    return answer.token
  }

  /** Wait until no live item waits to leave. */
  private async outboxEmpty(signal: AbortSignal): Promise<void> {
    while (this.deps.outboxPending() > 0) {
      await this.sleep(this.deps.pollMs ?? OUTBOX_POLL_MS, signal)
    }
  }
}
