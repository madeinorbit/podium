/**
 * THE HISTORY BACKFILL'S CALLS ON A MACHINE'S LINK (POD-9060), as the relay wires them.
 *
 * Each of the daemon's three calls waits for one answer. A call the service cannot answer (the
 * database refused the result's write, a pack file could not be read) is never swallowed: it is
 * logged with the machine and, for a result, the session, and the daemon gets an answer with
 * `ok: false` and the reason, so its pass goes on and the session is listed again on a later
 * pass instead of the call waiting until the link drops (POD-9119). Only an answer the link
 * cannot carry is logged alone; the daemon asks again after its next connect.
 */
import { createLogger, type Logger } from '@podium/logger'
import type { MachineId } from '@podium/model'
import type {
  ChatHistoryListMessage,
  ChatHistoryResultSavedMessage,
  ControlMessage,
  MachineUploadTokenMessage,
} from '@podium/protocol/daemon'
import type { ChatHistoryDaemonPort } from '../../gateway/daemon-ports'
import type { ChatHistoryService } from './service'

const defaultLog = createLogger('server:chat-history')

/** The longest reason a refusal answer carries (the protocol's bound). */
const REASON_MAX = 2000

export interface ChatHistoryLinkDeps {
  readonly history: Pick<ChatHistoryService, 'uploadToken' | 'list' | 'result'>
  /** Send an answer on the machine's link. */
  readonly toMachine: (machineId: MachineId, message: ControlMessage) => void | Promise<void>
  readonly log?: Pick<Logger, 'warn'>
}

function reasonOf(err: unknown): string {
  const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
  return `the server could not answer: ${message}`.slice(0, REASON_MAX)
}

export function chatHistoryLinkHandlers(deps: ChatHistoryLinkDeps): ChatHistoryDaemonPort {
  const log = deps.log ?? defaultLog
  const answer = async (
    machineId: MachineId,
    what: string,
    context: Record<string, unknown>,
    build: () => Promise<ControlMessage>,
    refusal: (reason: string) => ControlMessage,
  ): Promise<void> => {
    let message: ControlMessage
    try {
      message = await build()
    } catch (err) {
      log.warn('a history backfill call was refused', { machineId, what, ...context, err })
      message = refusal(reasonOf(err))
    }
    try {
      await deps.toMachine(machineId, message)
    } catch (err) {
      log.warn('a history backfill call was not answered', { machineId, what, ...context, err })
    }
  }
  return {
    onUploadTokenRequest: (machineId, msg) =>
      answer(
        machineId,
        'upload token',
        {},
        () => deps.history.uploadToken(machineId, msg),
        (reason): MachineUploadTokenMessage => ({
          type: 'machineUploadToken',
          requestId: msg.requestId,
          ok: false,
          reason,
        }),
      ),
    onListRequest: (machineId, msg) =>
      answer(
        machineId,
        'list',
        {},
        () => deps.history.list(machineId, msg),
        (reason): ChatHistoryListMessage => ({
          type: 'chatHistoryList',
          requestId: msg.requestId,
          ok: false,
          sessions: [],
          reason,
        }),
      ),
    onResult: (machineId, msg) =>
      answer(
        machineId,
        'result',
        { sessionId: msg.sessionId, state: msg.state },
        () => deps.history.result(machineId, msg),
        (reason): ChatHistoryResultSavedMessage => ({
          type: 'chatHistoryResultSaved',
          requestId: msg.requestId,
          ok: false,
          reason,
        }),
      ),
  }
}
