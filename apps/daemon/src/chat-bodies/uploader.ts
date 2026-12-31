/**
 * THE BODY UPLOADER (POD-9059): the spool's bodies go to the api role, after their items.
 *
 * One body at a time, oldest first, and only while the runtime-event outbox is empty: an item
 * always leaves before any body. For each body it asks the server what it holds
 * (`GET /machine-upload/chat-body/<session>/<sha256>`) and sends only the parts it lacks, each
 * exactly `OUTPUT_BODY_PART_BYTES` but the last, with the machine upload token of POD-9060. The
 * server checks the whole body when its last part is in and answers `stored`; then the spool
 * lets the body go. A body the spool had to drop is reported lost instead.
 *
 * AN IMAGE (POD-9064) gets its preview made here (`image-preview.ts`), from the spooled bytes,
 * and sent first as a body of its own; then the image's parts name it
 * (`x-podium-body-preview`). An image larger than the server keeps sends only its preview and
 * a `preview-only` report with its true size. A pass that stops makes the preview again: the
 * same bytes give the same preview, which the server answers as stored.
 *
 * WHILE COPIES ARE OFF (POD-9520) no body goes: what waits is reported lost (`copies-off`), here or
 * when the server says so in its answer to the first question about a body, which carries none of
 * its bytes. So a reader learns that the rest stays on the machine.
 *
 * IT KEEPS NOTHING OF ITS OWN: the spool is on disk. A link break stops the pass; the next link
 * starts another, which asks again and sends what is missing, so a body ends stored once. A new
 * body starts a pass while the link is up.
 */
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { createLogger } from '@podium/logger'
import { IMAGE_PREVIEW_MEDIA_TYPE, OUTPUT_BODY_PART_BYTES } from '@podium/model'
import {
  CHAT_BODY_BYTES_HEADER,
  CHAT_BODY_LOST_REASON_HEADER,
  CHAT_BODY_MEDIA_TYPE_HEADER,
  CHAT_BODY_PREVIEW_HEADER,
  ChatBodyUploadAnswer,
  COPIES_OFF_REASON,
  chatBodyUploadPath,
} from '@podium/protocol'
import { MACHINE_UPLOAD_SHA256_HEADER } from '@podium/protocol/daemon'
import type { ChatHistoryCalls } from '../chat-history/calls'
import { type MakeImagePreview, makeImagePreview } from './image-preview'
import type { ChatBodyEntry, ChatBodySpool } from './spool'

const log = createLogger('daemon:chat-bodies')

const OUTBOX_POLL_MS = 250
const TOKEN_MARGIN_MS = 60_000
const REQUEST_TIMEOUT_MS = 120_000

export interface ChatBodyUploaderDeps {
  readonly spool: ChatBodySpool
  readonly calls: Pick<ChatHistoryCalls, 'uploadToken'>
  /** Live items waiting in the runtime-event outbox. */
  outboxPending(): number
  /** The upload URL for a path, or undefined while there is no server to send to. */
  uploadUrl(path: string): string | undefined
  /** Whether the link is up. */
  linked(): boolean
  /** Whether bodies may be copied up (POD-9520); absent: they may. */
  copies?(): boolean
  fetch?: typeof fetch
  /** Makes an image's preview from the file holding its bytes (tests stand in for it). */
  makePreview?: MakeImagePreview
  now?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

/** The server keeps no copies now: the body is reported lost instead. */
class CopiesOff extends Error {}
/** This body cannot go now; the next pass tries again. */
class Stopped extends Error {}
/** The server cannot be reached: the pass ends; the next link starts another. */
class Unreachable extends Error {}

export class ChatBodyUploader {
  private run: AbortController | undefined
  private again = false
  private token: { value: string; expiresAt: number } | undefined
  private readonly unsubscribe: () => void

  constructor(private readonly deps: ChatBodyUploaderDeps) {
    this.unsubscribe = deps.spool.onAdd(() => {
      if (deps.linked()) void this.start()
    })
  }

  /** A link is established: send what waits. */
  linkUp(): Promise<void> | undefined {
    return this.start()
  }

  /** The link went: stop the pass; the next link starts another. */
  linkDown(): void {
    this.run?.abort()
    this.run = undefined
  }

  close(): void {
    this.unsubscribe()
    this.linkDown()
  }

  /** Start a pass unless one runs; one that runs goes round again. Answers the pass. */
  start(): Promise<void> | undefined {
    if (this.run) {
      this.again = true
      return undefined
    }
    const run = new AbortController()
    this.run = run
    return this.pass(run.signal)
      .catch((err) => {
        if (!run.signal.aborted && !(err instanceof Unreachable))
          log.warn('tool output body upload pass failed', { err })
      })
      .finally(() => {
        if (this.run === run) this.run = undefined
      })
  }

  private async pass(signal: AbortSignal): Promise<void> {
    do {
      this.again = false
      for (const entry of this.deps.spool.list()) {
        signal.throwIfAborted()
        await this.outboxEmpty(signal)
        try {
          if (await this.sendOrGiveUp(entry, signal)) this.deps.spool.remove(entry)
        } catch (err) {
          if (err instanceof Stopped) continue
          throw err
        }
      }
    } while (this.again && !signal.aborted)
  }

  private async sendOrGiveUp(entry: ChatBodyEntry, signal: AbortSignal): Promise<boolean> {
    if (!entry.lost && this.deps.copies?.() === false)
      return await this.reportLost(entry, COPIES_OFF_REASON, signal)
    try {
      return await this.send(entry, signal)
    } catch (err) {
      if (err instanceof CopiesOff) return await this.reportLost(entry, COPIES_OFF_REASON, signal)
      throw err
    }
  }

  /** One body (or its lost report). True when the server holds what it should. */
  private async send(entry: ChatBodyEntry, signal: AbortSignal): Promise<boolean> {
    const base = { sessionId: entry.sessionId, sha256: entry.sha256 }
    if (entry.lost) return await this.reportLost(entry, entry.lost, signal)
    const state = await this.call(
      chatBodyUploadPath(entry.sessionId, entry.sha256),
      { method: 'GET' },
      signal,
      base,
    )
    if (!state) return true
    if (state.state === 'stored' || state.state === 'lost') return true
    let preview: string | undefined
    if (entry.image) {
      const made = await this.sendPreview(entry, signal)
      if (made === 'refused') return true
      preview = made
      if (entry.image.previewOnly) {
        // The image is larger than the server keeps: its preview and its true size only.
        if (!preview) return await this.reportLost(entry, 'too-large', signal)
        const answer = await this.call(
          chatBodyUploadPath(entry.sessionId, entry.sha256, 'preview-only'),
          {
            method: 'PUT',
            headers: {
              [CHAT_BODY_BYTES_HEADER]: String(entry.bytes),
              [CHAT_BODY_MEDIA_TYPE_HEADER]: entry.mediaType,
              [CHAT_BODY_PREVIEW_HEADER]: preview,
            },
          },
          signal,
          base,
        )
        return answer !== undefined
      }
    }
    return await this.sendParts(
      { sessionId: entry.sessionId, sha256: entry.sha256, bytes: entry.bytes },
      entry.mediaType,
      (offset, length) => this.deps.spool.read(entry, offset, length),
      new Set(state.have ?? []),
      preview,
      signal,
    )
  }

  private async reportLost(
    entry: ChatBodyEntry,
    reason: NonNullable<ChatBodyEntry['lost']>,
    signal: AbortSignal,
  ): Promise<boolean> {
    const answer = await this.call(
      chatBodyUploadPath(entry.sessionId, entry.sha256, 'lost'),
      { method: 'PUT', headers: { [CHAT_BODY_LOST_REASON_HEADER]: reason } },
      signal,
      { sessionId: entry.sessionId, sha256: entry.sha256 },
    )
    return answer !== undefined
  }

  /**
   * An image's preview, made from its spooled bytes and sent as a body of its own. Answers its
   * SHA-256 once the server holds it; undefined when none could be made; `refused` when the
   * server refused it for good (the session is gone or not this machine's).
   */
  private async sendPreview(
    entry: ChatBodyEntry,
    signal: AbortSignal,
  ): Promise<string | 'refused' | undefined> {
    const bytes = await (this.deps.makePreview ?? makeImagePreview)(this.deps.spool.bodyPath(entry))
    signal.throwIfAborted()
    if (!bytes) return undefined
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const target = { sessionId: entry.sessionId, sha256, bytes: bytes.byteLength }
    const state = await this.call(
      chatBodyUploadPath(entry.sessionId, sha256),
      { method: 'GET' },
      signal,
      { sessionId: entry.sessionId, sha256 },
    )
    if (!state) return 'refused'
    if (state.state === 'stored') return sha256
    const stored = await this.sendParts(
      target,
      IMAGE_PREVIEW_MEDIA_TYPE,
      (offset, length) => bytes.slice(offset, offset + length),
      new Set(state.have ?? []),
      undefined,
      signal,
    )
    return stored ? sha256 : 'refused'
  }

  /** The parts of one body the server lacks. True when it is stored (or refused for good). */
  private async sendParts(
    body: { sessionId: ChatBodyEntry['sessionId']; sha256: string; bytes: number },
    mediaType: string,
    read: (offset: number, length: number) => Uint8Array<ArrayBuffer> | undefined,
    have: ReadonlySet<number>,
    preview: string | undefined,
    signal: AbortSignal,
  ): Promise<boolean> {
    const base = { sessionId: body.sessionId, sha256: body.sha256 }
    const parts = Math.max(1, Math.ceil(body.bytes / OUTPUT_BODY_PART_BYTES))
    let last: ChatBodyUploadAnswer | undefined
    for (let part = 0; part < parts; part++) {
      if (have.has(part) && part < parts - 1) continue
      await this.outboxEmpty(signal)
      const offset = part * OUTPUT_BODY_PART_BYTES
      const bytes = read(offset, Math.min(OUTPUT_BODY_PART_BYTES, body.bytes - offset))
      if (!bytes) {
        log.warn('a waiting body is gone from the spool', base)
        return true
      }
      last = await this.call(
        chatBodyUploadPath(body.sessionId, body.sha256, part),
        {
          method: 'PUT',
          headers: {
            'content-type': 'application/octet-stream',
            [MACHINE_UPLOAD_SHA256_HEADER]: createHash('sha256').update(bytes).digest('hex'),
            [CHAT_BODY_BYTES_HEADER]: String(body.bytes),
            [CHAT_BODY_MEDIA_TYPE_HEADER]: mediaType,
            ...(preview ? { [CHAT_BODY_PREVIEW_HEADER]: preview } : {}),
          },
          body: bytes,
        },
        signal,
        base,
      )
      if (!last) return true
      if (last.ok && last.state === 'stored') return true
    }
    log.warn('body not stored after its last part', { ...base, answer: last })
    throw new Stopped()
  }

  /**
   * One request. The answer when the server took it; undefined when it refused the body for good
   * (the session is gone or not this machine's, the bytes are wrong): the entry is let go.
   * Throws {@link Stopped} when it may go later.
   */
  private async call(
    path: string,
    init: RequestInit,
    signal: AbortSignal,
    about: Record<string, unknown>,
  ): Promise<Extract<ChatBodyUploadAnswer, { ok: true }> | undefined> {
    for (let attempt = 0; ; attempt++) {
      const url = this.deps.uploadUrl(path)
      if (!url) throw new Stopped()
      const token = await this.uploadToken(signal)
      let response: Response
      try {
        response = await (this.deps.fetch ?? fetch)(url, {
          ...init,
          headers: {
            ...(init.headers as Record<string, string>),
            authorization: `Bearer ${token}`,
          },
          signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        })
      } catch (err) {
        signal.throwIfAborted()
        log.warn('tool output body upload failed', { ...about, err })
        throw new Unreachable()
      }
      const parsed = ChatBodyUploadAnswer.safeParse(await response.json().catch(() => undefined))
      if (response.ok && parsed.success && parsed.data.ok) return parsed.data
      // A token the server no longer takes: once more with a new one.
      if (response.status === 401 && attempt === 0) {
        this.token = undefined
        continue
      }
      const reason = parsed.success && !parsed.data.ok ? parsed.data.reason : undefined
      if (response.status === 403 && reason === COPIES_OFF_REASON) throw new CopiesOff()
      log.warn('tool output body refused', { ...about, status: response.status, reason })
      // Refused for good: the session is gone, or not this machine's, or the bytes are wrong.
      if (response.status === 400 || response.status === 403 || response.status === 404)
        return undefined
      throw new Stopped()
    }
  }

  private async uploadToken(signal: AbortSignal): Promise<string> {
    const now = (this.deps.now ?? Date.now)()
    const held = this.token
    if (held && held.expiresAt - TOKEN_MARGIN_MS > now) return held.value
    const answer = await this.deps.calls.uploadToken(signal)
    if (!answer.ok || !answer.token || answer.expiresAt === undefined) {
      log.warn('no upload token for tool output bodies', { reason: answer.reason })
      throw new Stopped()
    }
    this.token = { value: answer.token, expiresAt: answer.expiresAt }
    return answer.token
  }

  private async outboxEmpty(signal: AbortSignal): Promise<void> {
    const sleep = this.deps.sleep ?? ((ms, s) => delay(ms, undefined, { signal: s }))
    while (this.deps.outboxPending() > 0) await sleep(OUTBOX_POLL_MS, signal)
  }
}
