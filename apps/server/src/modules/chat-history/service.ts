/**
 * THE MACHINE ROLE'S SIDE OF THE HISTORY BACKFILL (POD-9060; design POD-9047).
 *
 * A daemon asks, over its link, for three things; each is answered from the database (and, for
 * a packed session, its lowest pack file), and nothing is held between two frames:
 *
 * - an upload token (`machineUploadTokenRequest`), signed with the workspace's key;
 * - a page of its sessions whose history is not handled (`chatHistoryListRequest`), newest
 *   first, each with where its source is (as the transcript read builds it) and the key and seq
 *   of its lowest stored item. A session that is running and has no stored item yet is left out
 *   until its first item is stored: the upload and the live path could both carry the same item.
 *   While the copy of the event log's items (`chat.copy-runtime-items`, POD-9054) has not
 *   finished, no page is served: a history range numbered now could meet the rows it copies.
 *   While the person keeps transcripts off the server (`copies.ts`), no session is named: what is
 *   not handled stays on its machine and is read from there (`older-on-machine.ts`);
 * - what became of one session (`chatHistoryResult`), written to `sessions.history_state` once,
 *   only for a session of that machine. The column is part of the synced session record, so the
 *   write is a ledger commit on the daemon's writer (`sessions.daemon`): the commit drains the
 *   row's change capture and the session's new state reaches every client (POD-9119; a bare
 *   transaction is refused with `UndrainedChangeCapture` once the store's change log is attached).
 *   A machine that keeps failing says why instead (`sessions.history_problem`, POD-9195). A
 *   `none` for a session the server holds a raw copy of schedules, in the same commit, the job
 *   that fills its chat from that copy (`from-copy.ts`, POD-9204).
 */
import type { BlobKey, BlobStore } from '@podium/blob-store'
import { itemFingerprint } from '@podium/harness/driver'
import { createLogger } from '@podium/logger'
import {
  AgentKind,
  type MachineId,
  type ResumeRef,
  type SessionId,
  TranscriptItem,
} from '@podium/model'
import {
  CHAT_HISTORY_LIST_PAGE,
  type ChatHistoryJoin,
  type ChatHistoryListMessage,
  type ChatHistoryListRequestMessage,
  type ChatHistoryResultMessage,
  type ChatHistoryResultSavedMessage,
  type ChatHistorySession,
  type MachineUploadTokenMessage,
  type MachineUploadTokenRequestMessage,
} from '@podium/protocol/daemon'
import { chatPackSha256, decodeChatPackWithHeader } from '@podium/runtime/chat-pack'
import type { LedgerWriter } from '@podium/sync'
import type { SessionStore } from '../../store'
import type { ChatHistoryCandidate, ChatHistoryCursor } from '../../store/chat-history'
import { scheduleJob } from '../jobs/schedule'
import { CHAT_COPY_RUNTIME_ITEMS } from '../sessions/chat-copy'
import { keepsTranscriptCopies } from './copies'
import { CHAT_HISTORY_FROM_COPY } from './from-copy'
import { mintMachineUploadToken } from './upload-token'

const log = createLogger('server:chat-history')

/** How long a daemon waits before it asks again while the copy of older items runs. */
export const CHAT_HISTORY_COPY_WAIT_MS = 10 * 60 * 1000

/** A pass of a machine's backfill reports many sessions: the fill from the raw copy starts after. */
const CHAT_HISTORY_FROM_COPY_DELAY_MS = 60 * 1000

/** Session states with a process: a running session with no stored item is left out. */
const RUNNING = new Set(['starting', 'live'])

export interface ChatHistoryServiceDeps {
  readonly store: Pick<
    SessionStore,
    'chatHistory' | 'conversations' | 'database' | 'secrets' | 'settings' | 'workspaceId'
  >
  /**
   * The writer of a daemon's reports about its sessions (`sessions.daemon`): the result's row
   * write commits through it, so its change capture drains and its record reaches clients.
   */
  readonly writer: Pick<LedgerWriter, 'commit'>
  /** The workspace's file storage: a packed session's lowest item is read from its file. */
  readonly files: Pick<BlobStore, 'get'>
  readonly now?: () => number
}

/** A stored item's body, read back; undefined when it does not parse. */
function parsedItem(body: string | undefined): TranscriptItem | undefined {
  if (body === undefined) return undefined
  try {
    const parsed = TranscriptItem.safeParse(JSON.parse(body))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

/**
 * What finds the join item in a source that names it differently: its content fingerprint, the
 * one the daemon's read-on keeps, and its time. Nothing when the item did not parse: the join is
 * then by key alone.
 */
function contentOf(item: TranscriptItem | undefined): Pick<ChatHistoryJoin, 'fingerprint' | 'ts'> {
  if (!item) return {}
  return { fingerprint: itemFingerprint(item), ...(item.ts ? { ts: item.ts } : {}) }
}

/** The list cursor as the daemon carries it: opaque to it. */
function encodeCursor(cursor: ChatHistoryCursor): string {
  return Buffer.from(JSON.stringify([cursor.createdAt, cursor.id]), 'utf8').toString('base64url')
}

function decodeCursor(text: string | undefined): ChatHistoryCursor | undefined | 'bad' {
  if (text === undefined) return undefined
  try {
    const [createdAt, id] = JSON.parse(Buffer.from(text, 'base64url').toString('utf8')) as unknown[]
    if (typeof createdAt !== 'string' || typeof id !== 'string') return 'bad'
    return { createdAt, id }
  } catch {
    return 'bad'
  }
}

/**
 * The session's lowest stored item: its lowest row, or the first item of its lowest pack of
 * rows when that is lower (a session packed before its machine came back).
 */
export async function historyJoinOf(
  files: Pick<BlobStore, 'get'>,
  candidate: Pick<ChatHistoryCandidate, 'sessionId' | 'lowestRow' | 'lowestPack'>,
): Promise<ChatHistoryJoin | undefined | 'unreadable'> {
  const { lowestRow, lowestPack } = candidate
  if (
    lowestPack === undefined ||
    (lowestRow !== undefined && lowestRow.seq < lowestPack.firstSeq)
  ) {
    if (!lowestRow) return undefined
    return { key: lowestRow.key, seq: lowestRow.seq, ...contentOf(parsedItem(lowestRow.body)) }
  }
  try {
    const found = await files.get(lowestPack.fileKey as BlobKey)
    if (!found) throw new Error('the pack file is missing')
    const bytes = new Uint8Array(await new Response(found.body).arrayBuffer())
    if (chatPackSha256(bytes) !== lowestPack.sha256)
      throw new Error('the pack file does not match its row')
    const first = (await decodeChatPackWithHeader(bytes)).items[0]
    if (!first) throw new Error('the pack file holds no item')
    return { key: first.key, seq: first.seq, ...contentOf(first.item) }
  } catch (err) {
    log.warn('the lowest pack of a session could not be read; its history waits', {
      sessionId: candidate.sessionId,
      fileKey: lowestPack.fileKey,
      err,
    })
    return 'unreadable'
  }
}

export class ChatHistoryService {
  private readonly now: () => number
  constructor(private readonly deps: ChatHistoryServiceDeps) {
    this.now = deps.now ?? Date.now
  }

  /** An upload token for the machine on this link. */
  async uploadToken(
    machineId: MachineId,
    msg: MachineUploadTokenRequestMessage,
  ): Promise<MachineUploadTokenMessage> {
    const key = await this.deps.store.secrets.machineUploadTokenKey()
    const { token, expiresAt } = mintMachineUploadToken(
      key,
      { workspaceId: this.deps.store.workspaceId, machineId },
      this.now(),
    )
    return { type: 'machineUploadToken', requestId: msg.requestId, ok: true, token, expiresAt }
  }

  /** A page of the machine's sessions whose history is not handled. */
  async list(
    machineId: MachineId,
    msg: ChatHistoryListRequestMessage,
  ): Promise<ChatHistoryListMessage> {
    const answer = (
      fields: Omit<ChatHistoryListMessage, 'type' | 'requestId'>,
    ): ChatHistoryListMessage => ({ type: 'chatHistoryList', requestId: msg.requestId, ...fields })
    const after = decodeCursor(msg.after)
    if (after === 'bad') return answer({ ok: false, sessions: [], reason: 'bad cursor' })
    const store = this.deps.store
    if (!(await keepsTranscriptCopies(store)))
      return answer({ ok: true, sessions: [], reason: 'transcripts stay on their machines' })
    const copying = await store.database.jobs.get(
      store.workspaceId,
      CHAT_COPY_RUNTIME_ITEMS.kind,
      '',
    )
    if (copying)
      return answer({
        ok: true,
        sessions: [],
        waitMs: CHAT_HISTORY_COPY_WAIT_MS,
        reason: 'older items are still being copied into the store',
      })
    const page = await store.chatHistory.candidates(machineId, after, CHAT_HISTORY_LIST_PAGE)
    const nativeIds = page.flatMap((c) => (c.resumeValue ? [c.resumeValue] : []))
    const paths =
      nativeIds.length > 0
        ? await store.conversations.registry.pathsByNativeIds(machineId, nativeIds)
        : new Map<string, string>()
    const sessions: ChatHistorySession[] = []
    for (const candidate of page) {
      const session = await this.sessionOf(candidate, paths)
      if (session) sessions.push(session)
    }
    const last = page.at(-1)
    return answer({
      ok: true,
      sessions,
      ...(last && page.length === CHAT_HISTORY_LIST_PAGE
        ? { next: encodeCursor({ createdAt: last.createdAt, id: last.sessionId }) }
        : {}),
    })
  }

  /** What the daemon needs for one candidate, or undefined to leave it out of this page. */
  private async sessionOf(
    candidate: ChatHistoryCandidate,
    paths: ReadonlyMap<string, string>,
  ): Promise<ChatHistorySession | undefined> {
    const agentKind = AgentKind.safeParse(candidate.agentKind)
    if (!agentKind.success || candidate.cwd === '') return undefined
    const join = await historyJoinOf(this.deps.files, candidate)
    if (join === 'unreadable') return undefined
    if (join === undefined && RUNNING.has(candidate.status)) return undefined
    const resume: ResumeRef | undefined =
      candidate.resumeKind && candidate.resumeValue
        ? { kind: candidate.resumeKind, value: candidate.resumeValue }
        : undefined
    const pathHint = candidate.resumeValue ? paths.get(candidate.resumeValue) : undefined
    return {
      sessionId: candidate.sessionId,
      agentKind: agentKind.data,
      cwd: candidate.cwd,
      ...(resume ? { resume } : {}),
      ...(pathHint ? { pathHint } : {}),
      ...(join ? { join } : {}),
    }
  }

  /** Record what became of one session's history. */
  async result(
    machineId: MachineId,
    msg: ChatHistoryResultMessage,
  ): Promise<ChatHistoryResultSavedMessage> {
    const store = this.deps.store
    const { result: changed } = await this.deps.writer.commit({
      write: async (scope) => {
        const { state } = msg
        const sessionId = msg.sessionId as SessionId
        if (state === 'unreadable' || state === 'not-sent')
          return await store.chatHistory.setProblem(scope, sessionId, machineId, state)
        const recorded = await store.chatHistory.setState(scope, sessionId, machineId, state)
        if (recorded && state === 'none' && (await store.chatHistory.hasRawCopy(sessionId)))
          await scheduleJob(store.database, CHAT_HISTORY_FROM_COPY, {
            workspaceId: store.workspaceId,
            payload: undefined,
            due: { delayMs: CHAT_HISTORY_FROM_COPY_DELAY_MS },
          })
        return recorded
      },
    })
    if (!changed)
      log.info('history result for a session not open to it', {
        machineId,
        sessionId: msg.sessionId,
        state: msg.state,
      })
    return { type: 'chatHistoryResultSaved', requestId: msg.requestId, ok: true }
  }
}
