/**
 * EACH FINISHED ITEM LEAVES THE MACHINE ONCE (POD-9055).
 *
 * The daemon keeps each session's last finished item (`item_positions`, moved with the item's
 * outbox row). This module decides where a session's items go on from when the daemon starts or
 * adopts it, and asks the session's driver to read on from there (`readOn`, see
 * `packages/harness/src/driver/read-on.ts`):
 *
 * - A session this daemon starts fresh is marked "from the start": everything in its source is
 *   new. A daemon restart before its first item then reads it all.
 * - A session the daemon adopts (after a restart), or starts on an existing conversation, reads
 *   on from its stored item. With no stored item it starts at the end of its source: older
 *   history belongs to the conversation backfill, not to the live item path.
 *
 * WHERE THE SERVER STANDS (POD-9567). The daemon's own position says what it sent, not what the
 * server took. A daemon from before the positions (0.4.0) left none, so what the agent wrote
 * during the update was never sent; and 0.5.0-edge.1's server refused items that its daemon then
 * took for delivered. So a terminal session's position counts only once it was checked, one time:
 * on the first link after it is picked up, the daemon asks the server for its newest item of the
 * session and reads on from that one. The agent and its driver never wait for the answer. Only
 * the session's messages stay in the outbox meanwhile (`chat-hold.ts`), so the missed ones go
 * first; all of them come from the agent's one file and are stored once, by key.
 *
 * A server from before the older-chats list (0.4.0) is not asked, and nothing is held for it. One
 * that does not know the question, or takes longer than `ASK_MAX_MS`, changes nothing:
 * the messages go, of the sessions still in line too ({@link ASKS_AT_ONCE} are asked about at a
 * time), and they are checked at a later link. By then the server may have newer
 * messages than the missing ones, which are not sent out of their order.
 *
 * The other drivers name an item differently live and in their history (codex's rollout), so the
 * same message could come twice; their items were never refused, and they are not checked.
 *
 * When the stored item is not found in the source and no later file of its chain is, the
 * session continues from the end and the gap is logged with the session id. The session's
 * position then moves to the source's newest item, so a second restart does not read the same
 * stretch again.
 */
import type { AgentSessionHandle, ReadOnOutcome, ReadOnStart } from '@podium/harness/driver/host'
import { createLogger } from '@podium/logger'
import type { SessionId } from '@podium/model'
import type { ChatHistoryListMessage } from '@podium/protocol/daemon'
import { ASK_MAX_MS, type ChatHold } from '../chat-hold'
import type { ItemPositionStore } from '../db'

const log = createLogger('daemon:session-items')

/** Questions on their way at once: after an update a machine asks for every session it holds. */
export const ASKS_AT_ONCE = 4
/** The longest a session's messages wait for its turn to be asked about, and for the answer. */
export const CHECK_MAX_MS = 30_000

/** The server's side of a session's chat, asked over the link. */
export interface ServerChat {
  /** A server that can be asked is linked. */
  answers(): boolean
  /** Undefined from a server that does not know the question. Rejects when it could not answer
   *  for this session, or when `signal` aborts. */
  newestOf(sessionId: SessionId, signal: AbortSignal): Promise<ChatHistoryListMessage['newest']>
  readonly hold: Pick<ChatHold, 'ask' | 'fill' | 'filled' | 'release' | 'settle'>
}

export interface SessionItemFlow {
  /** A session this daemon starts fresh, before any of its items is sent. */
  started(sessionId: SessionId): void
  /** A session adopted, or started on an existing conversation: read on from its position. */
  adopted(handle: AgentSessionHandle): Promise<ReadOnOutcome | undefined>
  /** A new link: ask about the sessions no server has answered for yet. */
  linkUp(): void
}

export function createSessionItemFlow(
  positions: Pick<
    ItemPositionStore,
    'startFor' | 'markStarted' | 'advance' | 'checked' | 'markChecked'
  >,
  server?: ServerChat,
): SessionItemFlow {
  /** The sessions no server has answered for yet, each with its first read-on. */
  const unchecked = new Map<
    SessionId,
    { readonly handle: AgentSessionHandle; readonly first: Promise<unknown>; asking: boolean }
  >()

  const read = async (
    handle: AgentSessionHandle,
    start: ReadOnStart,
  ): Promise<ReadOnOutcome | undefined> => {
    const { sessionId, driver } = handle.binding
    let outcome: ReadOnOutcome | undefined
    try {
      outcome = await handle.readOn?.(start)
    } catch (error) {
      log.warn('session items: read-on failed', { sessionId, driver, err: error })
      return undefined
    }
    switch (outcome?.kind) {
      case 'read':
        if (outcome.items > 0 || outcome.truncated)
          log.info('session items: read on', {
            sessionId,
            from: outcome.from,
            items: outcome.items,
            ...(outcome.truncated ? { truncated: true } : {}),
          })
        if (outcome.from === 'next-file')
          log.warn('session items: stored item not found; continued from the next file', {
            sessionId,
            items: outcome.items,
          })
        break
      case 'gap':
        log.warn('session items: stored item not found; continuing from the end', {
          sessionId,
          reason: outcome.reason,
          scanned: outcome.scanned,
        })
        break
      default:
        break
    }
    // Nothing was sent from where the session now stands: the newest item becomes its place.
    if ((outcome?.kind === 'end' || outcome?.kind === 'gap') && outcome.newest)
      positions.advance(sessionId, outcome.newest)
    return outcome
  }

  /** This link's server did not answer: nobody else is held back to ask it. */
  let silent = false
  let asks = 0
  const line: (() => void)[] = []

  /** Ask in turn. Undefined when there is nothing to learn on this link. */
  const askInTurn = async (
    chat: ServerChat,
    sessionId: SessionId,
  ): Promise<ChatHistoryListMessage['newest']> => {
    const since = performance.now()
    if (asks >= ASKS_AT_ONCE) await new Promise<void>((resolve) => line.push(resolve))
    asks += 1
    try {
      if (silent || performance.now() - since > CHECK_MAX_MS - ASK_MAX_MS) return undefined
      const signal = AbortSignal.timeout(ASK_MAX_MS)
      try {
        const newest = await chat.newestOf(sessionId, signal)
        if (!newest) silent = true
        return newest
      } catch (error) {
        if (signal.aborted) silent = true
        else log.warn('session items: the server could not answer', { sessionId, err: error })
        return undefined
      }
    } finally {
      asks -= 1
      line.shift()?.()
    }
  }

  /** Ask the server where the chat stands, and send what it is missing. */
  const check = async (chat: ServerChat, sessionId: SessionId): Promise<void> => {
    const entry = unchecked.get(sessionId)
    if (!entry || entry.asking) return
    entry.asking = true
    chat.hold.ask(sessionId)
    try {
      const newest = await askInTurn(chat, sessionId)
      if (!newest) {
        log.debug('session items: the server did not say where the chat stands', { sessionId })
        return
      }
      // The driver runs one read-on at a time.
      await entry.first
      if (newest.place) {
        chat.hold.fill(sessionId)
        const outcome = await read(entry.handle, { kind: 'after', ...newest.place })
        if (outcome?.kind === 'stale' && unchecked.get(sessionId) === entry)
          unchecked.delete(sessionId)
        if (!outcome || outcome.kind === 'stale' || !chat.hold.filled(sessionId)) return
      }
      positions.markChecked(sessionId)
      if (unchecked.get(sessionId) === entry) unchecked.delete(sessionId)
      chat.hold.settle(sessionId)
    } catch (error) {
      log.warn('session items: the check with the server failed', { sessionId, err: error })
    } finally {
      entry.asking = false
      chat.hold.release(sessionId)
    }
  }

  return {
    started(sessionId) {
      positions.markStarted(sessionId)
    },
    async adopted(handle) {
      const { sessionId, driver, family } = handle.binding
      const toCheck = server !== undefined && !positions.checked(sessionId)
      if (!handle.readOn) {
        // Items the harness wrote while no daemon watched it are not sent: outbox only.
        log.info('session items: no read-on for this driver', { sessionId, driver })
        if (toCheck) server.hold.settle(sessionId)
        return undefined
      }
      const first = read(handle, positions.startFor(sessionId))
      if (toCheck && family === 'terminal') {
        unchecked.set(sessionId, { handle, first, asking: false })
        if (server.answers()) void check(server, sessionId)
      } else if (toCheck) {
        await first
        positions.markChecked(sessionId)
        server.hold.settle(sessionId)
      }
      return await first
    },
    linkUp() {
      silent = false
      if (server?.answers()) for (const sessionId of unchecked.keys()) void check(server, sessionId)
    },
  }
}
