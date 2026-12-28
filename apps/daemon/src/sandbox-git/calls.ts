/**
 * A SANDBOX'S GIT CALLS TO THE SERVER (POD-9341): a login for one address, and the commit
 * identity. Git waits for the answer, so a call ends after {@link GIT_CALL_LIMIT_MS} whatever the
 * link does; until then it is asked again on every new link. The answer holds a secret: it goes to
 * the one caller and is never logged or kept.
 */
import { randomUUID } from 'node:crypto'
import type {
  DaemonMessage,
  GitCredentialAsk,
  GitCredentialMessage,
  GitCredentialRequestMessage,
  GitIdentityMessage,
  GitIdentityRequestMessage,
} from '@podium/protocol/daemon'

/** A little over the server's own 30 s. */
export const GIT_CALL_LIMIT_MS = 40_000
/** An agent that asks in a loop fills this, not the server. */
export const GIT_CALLS_AT_ONCE = 16

type Answer = GitCredentialMessage | GitIdentityMessage
type Request = GitCredentialRequestMessage | GitIdentityRequestMessage

interface Pending {
  readonly request: Request
  readonly expects: Answer['type']
  readonly settle: (answer: Answer | string) => void
}

export type GitCallAnswer<T> = { readonly answer: T } | { readonly refused: string }

export class SandboxGitCalls {
  private readonly pending = new Map<string, Pending>()

  constructor(
    private readonly deps: {
      /** Send a frame to the server; one the link cannot take is asked again at `linkUp`. */
      send(message: DaemonMessage): void
      /** The live link's server answers git calls; false while there is no link. */
      accepted(): boolean
      limitMs?: number
    },
  ) {}

  credential(ask: GitCredentialAsk): Promise<GitCallAnswer<GitCredentialMessage>> {
    return this.ask({ type: 'gitCredentialRequest', requestId: randomUUID(), ask }, 'gitCredential')
  }

  identity(): Promise<GitCallAnswer<GitIdentityMessage>> {
    return this.ask({ type: 'gitIdentityRequest', requestId: randomUUID() }, 'gitIdentity')
  }

  /** The server's answer. One for no open call, or of another type, is dropped. */
  answer(message: Answer): void {
    const waiting = this.pending.get(message.requestId)
    if (waiting?.expects === message.type) waiting.settle(message)
  }

  /** A new link: ask every open call again. */
  linkUp(): void {
    for (const { request } of [...this.pending.values()]) this.send(request)
  }

  close(): void {
    for (const { settle } of [...this.pending.values()]) settle('Podium is stopping.')
  }

  private ask<T extends Answer>(request: Request, expects: T['type']): Promise<GitCallAnswer<T>> {
    if (this.pending.size >= GIT_CALLS_AT_ONCE) {
      return Promise.resolve({ refused: 'Too many git logins are being asked for at once.' })
    }
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => settle('Podium did not answer in time. Check the connection, then try again.'),
        this.deps.limitMs ?? GIT_CALL_LIMIT_MS,
      )
      const settle = (answer: Answer | string): void => {
        clearTimeout(timer)
        this.pending.delete(request.requestId)
        resolve(typeof answer === 'string' ? { refused: answer } : { answer: answer as T })
      }
      this.pending.set(request.requestId, { request, expects, settle })
      this.send(request)
    })
  }

  private send(request: Request): void {
    if (!this.deps.accepted()) return
    try {
      this.deps.send(request)
    } catch {
      // The link went: asked again after the next connect.
    }
  }
}
