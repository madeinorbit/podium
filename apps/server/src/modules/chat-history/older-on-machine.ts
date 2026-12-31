/**
 * OLDER MESSAGES, READ FROM THEIR MACHINE (POD-9520).
 *
 * While the person keeps transcripts off the server (`copies.ts`), the messages a harness wrote
 * before the item store existed are only in its own files on the session's machine. A read that
 * reaches the end of what the store holds goes on here: the machine is asked for the page below
 * (`transcript.older`), and what it answers goes to the reader and is stored nowhere.
 *
 * THE NUMBERS ARE THE BACKFILL'S. The machine numbers those messages down from the session's
 * lowest stored item, exactly as it would to copy them up, so the read's anchors mean the same
 * place whether a page came from the store or the machine, and a chat that is open when copies
 * are turned on again goes on from where it stands.
 *
 * WHAT A READER IS TOLD. `onMachine` says how that went, so a chat can say why messages are
 * missing: `more` and `end` for a page that worked, else that the machine is offline, cannot read
 * them, cannot find where they belong, or gave no answer.
 *
 * Nothing is asked while the copy of the event log's items (POD-9054) runs after an update: the
 * numbers would move under the reader.
 */
import type { BlobStore } from '@podium/blob-store'
import { createLogger } from '@podium/logger'
import type { SessionId, TranscriptItem } from '@podium/model'
import { MACHINE_QUERY_KINDS as K } from '@podium/protocol'
import type { SessionStore } from '../../store'
import { MachineQueryRefused, type MachineQueryService } from '../machine-queries'
import { CHAT_COPY_RUNTIME_ITEMS } from '../sessions/chat-copy'
import { keepsTranscriptCopies } from './copies'
import { historyJoinOf } from './service'

const log = createLogger('server:chat-history')

/** How reading the messages that are only on the machine went. */
export type OlderOnMachine = 'more' | 'end' | 'offline' | 'lost' | 'unreadable' | 'failed'

export interface OlderPage {
  readonly onMachine: OlderOnMachine
  /** Oldest first. */
  readonly items: readonly { readonly seq: number; readonly item: TranscriptItem }[]
}

export interface OlderOnMachineDeps {
  readonly store: Pick<SessionStore, 'chatHistory' | 'database' | 'settings' | 'workspaceId'>
  /** The workspace's files: a packed session's lowest stored item is read from its file. */
  readonly files: Pick<BlobStore, 'get'>
  readonly queries: Pick<MachineQueryService, 'ask'>
}

export class OlderOnMachineReads {
  constructor(private readonly deps: OlderOnMachineDeps) {}

  /** Whether a session's older messages stay on its machine and are read there. */
  async staysThere(): Promise<boolean> {
    return !(await keepsTranscriptCopies(this.deps.store))
  }

  /**
   * The page that ends below `before` (absent: the newest one below everything stored);
   * undefined when there is nothing to read from the machine.
   */
  async page(
    sessionId: SessionId,
    input: { readonly before: number | undefined; readonly limit: number },
  ): Promise<OlderPage | undefined> {
    const { store, files, queries } = this.deps
    if (await store.database.jobs.get(store.workspaceId, CHAT_COPY_RUNTIME_ITEMS.kind, ''))
      return undefined
    const session = await store.chatHistory.candidate(sessionId)
    if (!session) return undefined
    const join = await historyJoinOf(files, session)
    if (join === 'unreadable') return { onMachine: 'unreadable', items: [] }
    try {
      const answer = await queries.ask(K.transcriptOlder, session.machineId, {
        sessionId,
        limit: input.limit,
        ...(join ? { join } : {}),
        ...(input.before === undefined ? {} : { before: input.before }),
      })
      if (answer.state !== 'read') return { onMachine: answer.state, items: [] }
      return { onMachine: answer.hasMore ? 'more' : 'end', items: answer.items }
    } catch (err) {
      if (!(err instanceof MachineQueryRefused)) throw err
      const offline = err.reason === 'machine-offline' || err.reason === 'link-lost'
      if (!offline) log.warn('older messages were not read from their machine', { sessionId, err })
      return { onMachine: offline ? 'offline' : 'failed', items: [] }
    }
  }
}
