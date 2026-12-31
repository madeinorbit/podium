/**
 * THE HISTORY BACKFILL'S SERVER CALLS (POD-9060): an upload token, a page of sessions, a result.
 *
 * Each is a request frame the server answers once, from its rows (never a command row). A
 * question waits for its answer; it is asked again after every reconnect, and the server answers
 * the same question the same way. The token answer carries a secret: it is never logged here.
 */
import { randomUUID } from 'node:crypto'
import type { SessionId } from '@podium/model'
import {
  CHAT_HISTORY_NO_PAGE,
  type ChatHistoryListMessage,
  type ChatHistoryProblem,
  type ChatHistoryResultSavedMessage,
  type ChatHistoryState,
  type DaemonMessage,
  type MachineUploadTokenMessage,
} from '@podium/protocol/daemon'

type Answer = MachineUploadTokenMessage | ChatHistoryListMessage | ChatHistoryResultSavedMessage

interface Pending {
  readonly request: DaemonMessage & { requestId: string }
  readonly about: 'problem' | undefined
  readonly expects: Answer['type']
  readonly resolve: (answer: Answer) => void
  readonly reject: (error: Error) => void
}

/** The call was given up: the backfill stopped (its link went, the daemon closes). */
export class ChatHistoryCallAborted extends Error {
  constructor() {
    super('the history backfill call was given up')
  }
}

export class ChatHistoryCalls {
  private readonly pending = new Map<string, Pending>()

  constructor(
    private readonly deps: {
      /** Send a frame to the server; one the link cannot take is asked again at `linkUp`. */
      send(message: DaemonMessage): void
      /** The live link's server reads a problem (POD-9195); false while there is no link. */
      problemsAccepted(): boolean
      newId?: () => string
    },
  ) {}

  uploadToken(signal?: AbortSignal): Promise<MachineUploadTokenMessage> {
    return this.ask(
      { type: 'machineUploadTokenRequest', requestId: this.id() },
      'machineUploadToken',
      signal,
    ) as Promise<MachineUploadTokenMessage>
  }

  list(after: string | undefined, signal?: AbortSignal): Promise<ChatHistoryListMessage> {
    return this.ask(
      { type: 'chatHistoryListRequest', requestId: this.id(), ...(after ? { after } : {}) },
      'chatHistoryList',
      signal,
    ) as Promise<ChatHistoryListMessage>
  }

  /**
   * The newest item the server stored of a session (POD-9567): undefined from a server that does
   * not know the question. Rejects when it could not answer it.
   */
  async newestOf(
    sessionId: SessionId,
    signal?: AbortSignal,
  ): Promise<ChatHistoryListMessage['newest']> {
    const answer = (await this.ask(
      {
        type: 'chatHistoryListRequest',
        requestId: this.id(),
        after: CHAT_HISTORY_NO_PAGE,
        newestOf: sessionId,
      },
      'chatHistoryList',
      signal,
    )) as ChatHistoryListMessage
    if (!answer.ok) throw new Error(answer.reason ?? 'the server could not answer')
    return answer.newest
  }

  result(
    sessionId: SessionId,
    state: ChatHistoryState,
    signal?: AbortSignal,
  ): Promise<ChatHistoryResultSavedMessage> {
    return this.ask(
      { type: 'chatHistoryResult', requestId: this.id(), sessionId, state },
      'chatHistoryResultSaved',
      signal,
    ) as Promise<ChatHistoryResultSavedMessage>
  }

  /**
   * Why a session's history keeps failing (POD-9195). Answers whether the server saved it: an
   * older server, which cannot read the frame and would never answer, is not sent one.
   */
  async problem(
    sessionId: SessionId,
    problem: ChatHistoryProblem,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!this.deps.problemsAccepted()) return false
    const saved = (await this.ask(
      { type: 'chatHistoryResult', requestId: this.id(), sessionId, state: problem },
      'chatHistoryResultSaved',
      signal,
      'problem',
    )) as ChatHistoryResultSavedMessage
    return saved.ok
  }

  /** The server's answer. One for no open question, or of another type, is dropped. */
  answer(message: Answer): void {
    const waiting = this.pending.get(message.requestId)
    if (!waiting || waiting.expects !== message.type) return
    this.pending.delete(message.requestId)
    waiting.resolve(message)
  }

  /** A new link: ask every open question again. A problem its server cannot read is given up. */
  linkUp(): void {
    for (const { request, about } of [...this.pending.values()]) {
      if (about === 'problem' && !this.deps.problemsAccepted())
        this.answer({
          type: 'chatHistoryResultSaved',
          requestId: request.requestId,
          ok: false,
          reason: 'this server does not read history problems',
        })
      else this.deps.send(request)
    }
  }

  private id(): string {
    return (this.deps.newId ?? randomUUID)()
  }

  private ask(
    request: DaemonMessage & { requestId: string },
    expects: Answer['type'],
    signal: AbortSignal | undefined,
    about?: 'problem',
  ): Promise<Answer> {
    return new Promise<Answer>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new ChatHistoryCallAborted())
        return
      }
      const onAbort = (): void => {
        this.pending.delete(request.requestId)
        reject(new ChatHistoryCallAborted())
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(request.requestId, {
        request,
        about,
        expects,
        resolve: (answer) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(answer)
        },
        reject,
      })
      this.deps.send(request)
    })
  }
}
