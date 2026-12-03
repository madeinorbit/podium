/**
 * THE START MATERIAL OF A `session.run` COMMAND, ASKED OF THE SERVER (POD-7680 part A).
 *
 * The secret a session runs on and the instructions it starts with never enter a machine
 * command: the run asks the server for them in one call when it is about to start the process.
 * A question waits for its answer without a time limit (a run for an offline machine waits, and
 * so does its start); it is asked again after every reconnect, and the server answers the same
 * question the same way. The answer carries a secret: it is never logged here.
 */
import { randomUUID } from 'node:crypto'
import type { SessionId } from '@podium/model'
import type {
  DaemonMessage,
  SessionStartMaterialMessage,
  SessionStartMaterialRequestMessage,
} from '@podium/protocol/daemon'

interface Pending {
  readonly request: SessionStartMaterialRequestMessage
  readonly resolve: (answer: SessionStartMaterialMessage) => void
}

export class SessionStartMaterialClient {
  private readonly pending = new Map<string, Pending>()

  constructor(
    private readonly deps: {
      /** Send a frame to the server; a frame the link cannot take is asked again at `linkUp`. */
      send(message: DaemonMessage): void
      newId?: () => string
    },
  ) {}

  /** Ask for the start material of `commandId`'s session; rejects only when `signal` aborts. */
  fetch(
    input: { commandId: string; sessionId: SessionId; cwd: string },
    signal?: AbortSignal,
  ): Promise<SessionStartMaterialMessage> {
    const requestId = (this.deps.newId ?? randomUUID)()
    const request: SessionStartMaterialRequestMessage = {
      type: 'sessionStartMaterialRequest',
      requestId,
      commandId: input.commandId,
      sessionId: input.sessionId,
      cwd: input.cwd,
    }
    return new Promise<SessionStartMaterialMessage>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('the start was cancelled'))
        return
      }
      const onAbort = (): void => {
        this.pending.delete(requestId)
        reject(new Error('the start was cancelled'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(requestId, {
        request,
        resolve: (answer) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(answer)
        },
      })
      this.send(request)
    })
  }

  /** The server's answer. One for no open question is dropped. */
  answer(message: SessionStartMaterialMessage): void {
    const waiting = this.pending.get(message.requestId)
    if (!waiting) return
    this.pending.delete(message.requestId)
    waiting.resolve(message)
  }

  /** A new link: ask every open question again. */
  linkUp(): void {
    for (const { request } of this.pending.values()) this.send(request)
  }

  /** How many questions wait for an answer. */
  get waiting(): number {
    return this.pending.size
  }

  private send(request: SessionStartMaterialRequestMessage): void {
    try {
      this.deps.send(request)
    } catch {
      // No link: asked again after the next connect.
    }
  }
}
