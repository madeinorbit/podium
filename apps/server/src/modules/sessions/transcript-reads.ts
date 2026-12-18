/**
 * A SESSION'S TRANSCRIPT FOR ANOTHER READER: `podium session read` and `podium session recap`
 * (read toolkit tier 2 and tier 3, #237), from rows and the conversation item store (POD-9056).
 * Any process serves them; the session's row says it exists, its conversation comes from the
 * store (`transcript-read.ts`), the same with its machine off or gone.
 *
 *  - read: a bounded raw-transcript window over the uuid-cursor transcript read, hard-capped
 *    per call.
 *  - recap: a server-side summary since a watermark, persisted per (reader, target).
 *
 * Authorization is the caller's (the tRPC arm and the relay's arm); every read is
 * event-logged here, because a transcript can carry secrets.
 */
import type {
  SessionId,
  SessionReadResult,
  SessionRecapResult,
  TranscriptItem,
} from '@podium/model'
import { TRPCError } from '@trpc/server'
import type { SessionStore } from '../../store'
import type { EventsRepository } from '../../store/events'
import type { ReadWatermarksRepository } from '../../store/read-watermarks'
import type { ReaderRef } from './read-toolkit'
import { readConversation } from './transcript-conversation'
import type { SessionTranscripts, TranscriptReadInput } from './transcript-read'
import { buildTranscriptDelta, buildTranscriptRecap, lineForItem } from './transcript-recap'

/** Hard caps: transcript lines per read call and turns per window. */
export const READ_LINE_CAP = 200
export const READ_TURN_CAP = 50
/** Recap (tier 3): max transcript items summarized per call and max recap chars. */
export const RECAP_ITEM_CAP = 400
export const RECAP_CHAR_CAP = 12_000

export interface SessionTranscriptReadsDeps {
  readonly sessions: Pick<SessionStore['sessions'], 'getSession'>
  readonly events: Pick<EventsRepository, 'appendEvent'>
  /** Persisted per-(reader, target) recap watermarks (tier 3). */
  readonly watermarks: Pick<ReadWatermarksRepository, 'getRecapWatermark' | 'setRecapWatermark'>
  readonly transcripts: Pick<SessionTranscripts, 'read'>
  now(): string
}

export class SessionTranscriptReads {
  constructor(private readonly deps: SessionTranscriptReadsDeps) {}

  /** The session, when its row exists and is not deleted. */
  private async visible(sessionId: SessionId): Promise<{ sessionId: SessionId } | undefined> {
    const row = await this.deps.sessions.getSession(sessionId)
    return row && !row.deletedAt ? { sessionId: row.id } : undefined
  }

  /** The conversation read as the toolkit's own reader: the caller checked the person.
   *  Recorded thinking is not part of what was said, so neither the read nor the recap
   *  shows it, and their windows hold as many said rows as without it (POD-9052). */
  private async readTranscript(input: TranscriptReadInput) {
    return await readConversation(
      async (page) =>
        await this.deps.transcripts.read(page, {
          kind: 'system',
          id: 'session-read-toolkit',
        }),
      input,
    )
  }

  async read(
    input: { sessionId: SessionId; turns?: number; cursor?: string },
    reader: ReaderRef,
  ): Promise<SessionReadResult> {
    const target = await this.visible(input.sessionId)
    if (!target)
      throw new TRPCError({ code: 'NOT_FOUND', message: `unknown session ${input.sessionId}` })
    await this.logRead('session.transcript_read', target.sessionId, reader)
    const limit = Math.min(Math.max(1, input.turns ?? 20), READ_TURN_CAP)
    const slice = await this.readTranscript({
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
      // Truncation can remove the oldest rows. Ask the same store for the
      // retained window's boundary.
      cursor:
        kept.length > 0 && kept.length < slice.items.length
          ? ((
              await this.readTranscript({
                sessionId: target.sessionId,
                ...(input.cursor ? { anchor: input.cursor } : {}),
                direction: 'before',
                limit: kept.length,
              })
            ).head ?? null)
          : (slice.head ?? null),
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
    const target = await this.visible(input.sessionId)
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
      ? await this.readTranscript({
          sessionId: target.sessionId,
          anchor: since,
          direction: 'after',
          limit: RECAP_ITEM_CAP,
        })
      : await this.readTranscript({
          sessionId: target.sessionId,
          direction: 'before',
          limit: RECAP_ITEM_CAP,
        })
    // A position the store did not give (saved before conversations were stored on the
    // server): the recap starts at the newest items and saves a new position (POD-9056).
    const restarted = since !== undefined && slice.reset === true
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
        ...(restarted ? { restarted: true } : {}),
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
    // The watermark is the page's tail: the store's anchor of its newest item.
    const watermark = slice.tail ?? effectiveSince ?? null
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
      ...(restarted ? { restarted: true } : {}),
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
