/**
 * THE JOB `chat.history-from-copy` (POD-9204): see `from-copy.ts` for what it does and when.
 *
 * ONE RUN, ONE CHAT. A run looks at a page of sessions after its cursor for the next one that said
 * `none` (or whose machine was removed before it said anything), stored nothing, does not run and
 * has a raw copy with bytes (`copyCandidate`); a page without one is a run of its own. It reads the
 * copy once through, newest first, in windows of 1 MiB (`readChainNewestFirst`), and cuts it into
 * packs with the daemon's own cutter (`HistoryCut`): the same format, sizes, keys and numbering.
 * Each file is written as it is closed, outside any transaction. Then ONE commit, with the cursor
 * and the run's finish, stores every pack's row and turns the session to `done`. `more` until no
 * session is left.
 *
 * ALL OR NOTHING. No row says a chat is half filled. A run that dies leaves files without rows: the
 * next one cuts the same copy into the same files and adopts them. A session that stored an item,
 * started, moved or was deleted meanwhile fails the commit's check and is left as it is; its files
 * are orphans the file audit removes after a day.
 *
 * NOT READ AGAIN. A filled session is `done`. A copy that filled nothing (no item the grammar
 * reads, or more than one session is read for) is marked on its segment with the bytes that were
 * read (`conversation_segments.history_read_bytes`) and passed over while it holds as many. Its
 * chat stays `none`.
 *
 * A COPY THAT CANNOT BE READ (a missing part, a storage that does not answer) is tried again with
 * the kind's backoff. The last attempt logs it and passes it by, unmarked: it is looked at again
 * when the job is next scheduled. So is one whose reading ended the process each time.
 *
 * A COPY THAT LOST BYTES. Where the last parts of its newest incarnation are gone, what is stored
 * before them fills the chat, which then ends early, and a warning says how many bytes miss. Where
 * a part in the middle or an older incarnation's end is gone, the chat stays empty: it never has a
 * hole.
 *
 * IT WAITS for the copy of the event log's items (`chat.copy-runtime-items`, POD-9054), as a
 * machine's own backfill does: a pack numbered now could meet the rows it writes.
 *
 * IT IS SLOW ON PURPOSE: after each window it rests as long as the window took
 * (`restAfterWindow`). It never writes to the raw copy.
 */
import { createLogger } from '@podium/logger'
import type { AgentKind } from '@podium/model'
import type { SessionStore } from '../../store'
import type { ChatCopyCandidate, ChatHistoryPack } from '../../store/chat-history'
import { chatPackKey, writeChatPackFile } from '../../store/chat-pack-file'
import { fileJobStorage, filePassFenced, transcriptLakeOn } from '../files/job-storage'
import { type JobKinds, type JobRunContext, jobKinds } from '../jobs/kinds'
import {
  type RetiredCopyRefusal,
  RetiredCopyRefused,
  WholeFileLake,
} from '../memory/lake-whole-files'
import { transcriptLakeReadsOf } from '../memory/service'
import { CHAT_COPY_RUNTIME_ITEMS } from '../sessions/chat-copy'
import { CHAT_HISTORY_FROM_COPY, cutCopy, restAfterWindow } from './from-copy'
import { CHAT_HISTORY_COPY_WAIT_MS } from './service'

const log = createLogger('server:chat-history')

export interface FromCopyJobOptions {
  /** Tests only: the hold, for a crash test's takeover. */
  readonly holdMs?: number
  /** Tests only: the bytes one window reads. */
  readonly windowBytes?: number
  /** Tests only: the items one file takes. */
  readonly itemsPerFile?: number
}

/** What reading one session's copy came to. */
type Filling =
  /**
   * Its files are stored: their rows, oldest first. `missingBytes`: mirrored, but no longer
   * stored; the chat then ends where the stored bytes do.
   */
  | {
      readonly kind: 'packs'
      readonly packs: readonly ChatHistoryPack[]
      readonly items: number
      readonly missingBytes: number
    }
  /** Read to its end, and nothing in it can fill the chat. */
  | { readonly kind: 'nothing'; readonly reason: 'no-item' | 'too-long' }
  /** Nothing was read: no grammar for the harness, its bytes (or some in the middle) are gone, or not its copy. */
  | {
      readonly kind: 'not-read'
      readonly reason: 'no-grammar' | 'missing' | RetiredCopyRefusal
    }

export function defineFromCopyJob(registry: JobKinds, options: FromCopyJobOptions = {}) {
  const kind = registry.define({
    ...CHAT_HISTORY_FROM_COPY,
    // One chat a run.
    maxItems: 1,
    // A long chat takes longer than one hold.
    held: true,
    ...(options.holdMs === undefined ? {} : { holdMs: options.holdMs }),
    // A copy that cannot be read holds up the others: few tries, then it is passed by.
    retry: { limit: 3, baseMs: 5_000 },
    run: async (ctx) => {
      const store = ctx.store
      if (!store) throw new Error(`${CHAT_HISTORY_FROM_COPY.kind} requires a workspace`)
      // The lake is off (a hosted server): there is no raw copy.
      if (!(await transcriptLakeOn(ctx.database, store))) return 'done'
      const { workspaceId } = store
      if (await ctx.database.jobs.get(workspaceId, CHAT_COPY_RUNTIME_ITEMS.kind, ''))
        return { again: { delayMs: CHAT_HISTORY_COPY_WAIT_MS } }

      const { session, next } = await store.chatHistory.copyCandidate(ctx.payload?.after ?? '')
      if (!session) {
        if (next === undefined) return 'done'
        return await ctx.commit(async () => await store.chatHistory.saveCopyCursor(next), 'more')
      }
      const { sessionId, agentKind } = session
      let filling: Filling | undefined
      let failure: unknown = 'every attempt ended with its process'
      // Past the limit without an error of its own: the process died while it read this copy.
      if (ctx.attempt <= kind.retry.limit) {
        try {
          filling = await readCopy(ctx, store, session, options)
        } catch (err) {
          ctx.signal.throwIfAborted()
          if (filePassFenced(err)) return { again: { delayMs: 60_000 } }
          if (err instanceof RetiredCopyRefused) filling = { kind: 'not-read', reason: err.reason }
          else {
            if (ctx.attempt < kind.retry.limit) throw err
            failure = err
          }
        }
      }
      let filled = false
      await ctx.commit(async () => {
        if (filling?.kind === 'packs')
          filled = await store.chatHistory.fillFromCopy(session, filling.packs)
        else if (filling?.kind === 'nothing')
          await store.conversations.mirror.setHistoryRead(
            session.machineId,
            session.nativeId,
            session.bytes,
          )
        await store.chatHistory.saveCopyCursor(sessionId)
      }, 'more')
      const what = { sessionId, agentKind }
      if (!filling)
        log.error('a raw copy could not be read; its chat stays empty', { ...what, err: failure })
      else if (filling.kind !== 'packs')
        log.info('a raw copy does not fill its chat', { ...what, reason: filling.reason })
      else if (filled && filling.missingBytes > 0)
        log.warn('a chat was filled from a raw copy that lost its end: its newest messages miss', {
          ...what,
          items: filling.items,
          missingBytes: filling.missingBytes,
        })
      else if (filled)
        log.info('a chat was filled from its raw copy', {
          ...what,
          files: filling.packs.length,
          items: filling.items,
        })
      else log.info('a chat changed while its raw copy was read; it is left as it is', what)
      return undefined
    },
  })
  return kind
}

/** Read one session's raw copy and store it as pack files, outside any transaction. */
async function readCopy(
  ctx: Pick<JobRunContext<unknown>, 'database' | 'signal'>,
  store: SessionStore,
  session: ChatCopyCandidate,
  options: FromCopyJobOptions,
): Promise<Filling> {
  const { files: storage, fence } = fileJobStorage(ctx.database)
  const files = storage.forWorkspace(store.workspaceId)
  const { sessionId } = session
  const copy = await transcriptLakeReadsOf(store, {
    blobs: files,
    workspaceId: store.workspaceId,
    lake: new WholeFileLake(files, store.workspaceId, store.conversations.mirror),
  }).readNewestFirst(
    {
      machineId: session.machineId,
      agentKind: session.agentKind as AgentKind,
      resume: { kind: session.resumeKind, value: session.nativeId },
    },
    options.windowBytes,
  )
  if (!copy) return { kind: 'not-read', reason: 'no-grammar' }
  if (copy.storedBytes === 0 || copy.holed) return { kind: 'not-read', reason: 'missing' }
  const packs: ChatHistoryPack[] = []
  const cut = await cutCopy(copy, {
    signal: ctx.signal,
    pause: async (tookMs) => await restAfterWindow(tookMs, ctx.signal),
    maxItems: options.itemsPerFile,
    write: async (pack) => {
      const fileKey = chatPackKey(sessionId, pack.firstSeq, pack.sha256)
      await fence.runWriter(async () => await writeChatPackFile(files, fileKey, pack))
      packs.unshift({
        firstSeq: pack.firstSeq,
        lastSeq: pack.lastSeq,
        sha256: pack.sha256,
        fileKey,
        bytes: pack.bytes.byteLength,
        items: pack.items,
      })
    },
  })
  if (cut.kind === 'too-long') return { kind: 'nothing', reason: 'too-long' }
  if (packs.length === 0) return { kind: 'nothing', reason: 'no-item' }
  return {
    kind: 'packs',
    packs,
    items: cut.items,
    missingBytes: Math.max(0, session.bytes - copy.storedBytes),
  }
}

export const CHAT_HISTORY_FROM_COPY_JOB = defineFromCopyJob(jobKinds)
