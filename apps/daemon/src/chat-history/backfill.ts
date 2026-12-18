/**
 * THE DAEMON'S HISTORY BACKFILL (POD-9060; design POD-9047, "transcript proposal by role").
 *
 * After its link is established, the daemon asks the server for its sessions whose history from
 * before the item store is not handled, 50 at a time, newest first. For each it reads the native
 * source, cuts what lies before the session's lowest stored item into pack files
 * (`history-packs.ts`) and uploads them, oldest first, to the api role's
 * `PUT /machine-upload/history/...`, then reports what became of it (`done`, `none`,
 * `cannot-join`). The machine role writes the report to the session row. A join found neither
 * by key nor by content (`history-packs.ts`) is logged with its reason, and each pass logs how
 * many sessions ended each way.
 *
 * IT KEEPS NO LIST OF ITS OWN. After a restart or a reconnect it asks for the list again; a
 * session still not handled is read and cut again, the same way, and the server answers the
 * ranges it holds as done. A session that cannot be finished now (a refusal, an unreadable
 * source) is left as it is and logged; the next link asks for it again.
 *
 * IT NEVER SLOWS A RUNNING SESSION. One file at a time, and a file goes only while the
 * runtime-event outbox is empty: a live item waiting to leave always goes first. Reads yield to
 * the event loop between pages.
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
/** A token is asked for again this long before it expires. */
const TOKEN_MARGIN_MS = 60_000
/** How long one upload may take. */
const UPLOAD_TIMEOUT_MS = 120_000

export interface ChatHistoryBackfillDeps {
  readonly calls: Pick<ChatHistoryCalls, 'uploadToken' | 'list' | 'result'>
  /** The session's native source, as the transcript read builds it. */
  readSource(session: ChatHistorySession): Promise<TranscriptSource>
  /** Live items waiting in the runtime-event outbox. */
  outboxPending(): number
  /** Whether this daemon holds the session with a process. */
  holdsRunning(sessionId: SessionId): boolean
  /** The upload URL for a path, or undefined while there is no server to send to. */
  uploadUrl(path: string): string | undefined
  /** The folder history files are spooled in, one sub-folder a session. */
  spoolRoot: string
  fetch?: typeof fetch
  now?: () => number
  /** Tests: the outbox poll and the copy wait. */
  pollMs?: number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

/** Why one session stopped short: its files stay unfinished until a later link. */
class SessionStopped extends Error {}

/** What one pass did, by outcome; a cannot-join by its reason. */
export interface ChatHistoryPassCounts {
  done: number
  none: number
  cannotJoin: Record<CannotJoinReason, number>
  /** Left for a later link: unfit, unreadable or stopped. */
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
  /** The last finished pass's counts (tests, diagnostics). */
  lastPass: ChatHistoryPassCounts | undefined
  private token: { value: string; expiresAt: number } | undefined
  private readonly now: () => number
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>

  constructor(private readonly deps: ChatHistoryBackfillDeps) {
    this.now = deps.now ?? Date.now
    this.sleep = deps.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }))
  }

  /** A link is established: start a pass unless one runs. Answers the pass. */
  linkUp(): Promise<void> | undefined {
    if (this.run) return undefined
    const run = new AbortController()
    this.run = run
    return this.pass(run.signal)
      .catch((err) => {
        if (!run.signal.aborted && !(err instanceof ChatHistoryCallAborted))
          log.warn('history backfill pass failed', { err })
      })
      .finally(() => {
        if (this.run === run) this.run = undefined
      })
  }

  /** The daemon closes: stop the pass. */
  close(): void {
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

  /** One session: read, cut, upload, report. A failure leaves it for a later link. */
  private async session(
    session: ChatHistorySession,
    signal: AbortSignal,
    counts: ChatHistoryPassCounts,
  ): Promise<void> {
    const { sessionId } = session
    if (session.join === undefined && this.deps.holdsRunning(sessionId)) return
    // Counted as left until it ends one of the reported ways.
    counts.left += 1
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
        return
      }
      switch (plan.kind) {
        case 'unfit':
          log.warn('history backfill left a session', { sessionId, reason: plan.reason })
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
      for (const pack of plan.packs) await this.upload(sessionId, below, pack, signal)
      await this.report(sessionId, 'done', signal)
      counts.left -= 1
      counts.done += 1
      log.info('history backfill copied a session', {
        sessionId,
        files: plan.packs.length,
        first: plan.packs[0]?.firstSeq,
      })
    } catch (err) {
      if (err instanceof SessionStopped) return
      throw err
    } finally {
      await rm(spoolDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  private async report(
    sessionId: SessionId,
    state: ChatHistoryState,
    signal: AbortSignal,
  ): Promise<void> {
    const saved = await this.deps.calls.result(sessionId, state, signal)
    if (!saved.ok) log.warn('history result not saved', { sessionId, reason: saved.reason })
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
