/**
 * LISTENING FOR A CHATGPT SIGN-IN'S RETURN, AS A MACHINE COMMAND (POD-8189; credential
 * management §11).
 *
 * The server stores one `chatgpt.listen` per sign-in attempt that names this machine. Its run
 * does every step here and reports one result:
 *
 * 1. Listen on `127.0.0.1:<port>` (`../control/oauth-loopback.ts`). A port another program holds
 *    ends the command `failed` `port-in-use` with the sentence a person reads.
 * 2. Wait for the one return whose `state` hashes to the body's `stateHash`. A return with
 *    another state gets a 404 and the listener keeps waiting.
 * 3. Relay it as `oauthLoopbackCallback` (the command id and the return's fields) and wait for the
 *    server's `oauthLoopbackCallbackAck`, sent once the machine process applied it. The frame is
 *    held in memory only, since the code in it is a secret, and sent again after every connect
 *    until it is acknowledged ({@link ChatgptCallbackRelay}).
 * 4. End `succeeded` `{ relayed: true }`. The result never holds the code or the state.
 *
 * Its own limit is the attempt's end (`notAfter`): a listener that relayed nothing by then, or
 * whose relay was not acknowledged by then, ends `failed` `timed-out`. A cancel (the person pasted
 * the address) closes the listener and ends it `cancelled`. A listener cannot be resumed after a
 * restart, so the restart check ends it `failed` `interrupted`: the person pastes instead, and
 * nothing listens again by itself.
 */
import type {
  OauthLoopbackCallbackAckMessage,
  OauthLoopbackCallbackMessage,
} from '@podium/protocol'
import {
  type ChatgptListenCommandBody,
  ChatgptListenCommandBody as ChatgptListenCommandBodySchema,
  type ChatgptListenCommandResult,
  type DaemonMessage,
} from '@podium/protocol/daemon'
import { listenForOauthReturn, type OauthLoopbackListen } from '../control/oauth-loopback'
import type { CommandKindDefinition, CommandRunOutcome } from './kinds'

interface Pending {
  readonly message: OauthLoopbackCallbackMessage
  readonly resolve: () => void
}

/**
 * The relayed returns that wait for the server's acknowledgement, by command id: memory only,
 * sent again on every new link.
 */
export class ChatgptCallbackRelay {
  private readonly pending = new Map<string, Pending>()

  constructor(
    private readonly deps: {
      /** Send a frame to the server; one the link cannot take is sent again at `linkUp`. */
      send(message: DaemonMessage): void
    },
  ) {}

  /** Send the return and resolve once the server acknowledged it; never rejects. */
  relay(message: OauthLoopbackCallbackMessage): Promise<void> {
    return new Promise<void>((resolve) => {
      this.pending.set(message.commandId, { message, resolve })
      this.send(message)
    })
  }

  /** The command stopped waiting (cancelled, timed out): its frame is not sent again. */
  forget(commandId: string): void {
    this.pending.delete(commandId)
  }

  /** The server applied the return of `commandId`. One for no waiting relay is dropped. */
  answer(message: OauthLoopbackCallbackAckMessage): void {
    const waiting = this.pending.get(message.commandId)
    if (!waiting) return
    this.pending.delete(message.commandId)
    waiting.resolve()
  }

  /** A new link: send every unacknowledged return again. */
  linkUp(): void {
    for (const { message } of this.pending.values()) this.send(message)
  }

  /** How many returns wait for an acknowledgement. */
  get waiting(): number {
    return this.pending.size
  }

  private send(message: OauthLoopbackCallbackMessage): void {
    try {
      this.deps.send(message)
    } catch {
      // No link: sent again after the next connect.
    }
  }
}

export interface ChatgptListenCommandDeps {
  readonly relay: ChatgptCallbackRelay
  /** For tests: the clock the limit is read with. */
  readonly now?: () => number
  /** For tests: another listener. */
  readonly listen?: (i: { port: number; stateHash: string }) => Promise<OauthLoopbackListen>
}

type Stop = { readonly stop: 'cancelled' } | { readonly stop: 'timed-out' }

/** The longest delay a timer takes; a sign-in's end is minutes away. */
const MAX_TIMER_MS = 2 ** 31 - 1

const TIMED_OUT: CommandRunOutcome = { state: 'failed', reason: 'timed-out' }

export function chatgptListenCommand(
  deps: ChatgptListenCommandDeps,
): CommandKindDefinition<ChatgptListenCommandBody> {
  const now = deps.now ?? Date.now
  const listen = deps.listen ?? listenForOauthReturn
  return {
    schema: ChatgptListenCommandBodySchema,
    // A listener cannot be resumed: the person pastes the address instead.
    onRestart: { check: async () => ({ state: 'failed', reason: 'interrupted' }) },
    run: async (body, context): Promise<CommandRunOutcome> => {
      if (body.notAfter <= now()) return TIMED_OUT
      const opened = await listen({ port: body.port, stateHash: body.stateHash })
      if (!opened.listening) {
        return {
          state: 'failed',
          reason: opened.reason,
          result: { message: opened.message } satisfies ChatgptListenCommandResult,
        }
      }
      // The stop: a cancel, or the attempt's end. A daemon timer; the server keeps none.
      let timer: ReturnType<typeof setTimeout> | undefined
      let onAbort: (() => void) | undefined
      const stopped = new Promise<Stop>((resolve) => {
        timer = setTimeout(
          () => resolve({ stop: 'timed-out' }),
          Math.min(body.notAfter - now(), MAX_TIMER_MS),
        )
        timer.unref?.()
        onAbort = () => resolve({ stop: 'cancelled' })
        if (context.signal.aborted) onAbort()
        else context.signal.addEventListener('abort', onAbort, { once: true })
      })
      const ended = (stop: Stop): CommandRunOutcome =>
        stop.stop === 'cancelled' ? { state: 'cancelled' } : TIMED_OUT
      try {
        const first = await Promise.race([opened.returned.then((fields) => ({ fields })), stopped])
        if ('stop' in first) return ended(first)
        opened.close()
        const acked = await Promise.race([
          deps.relay
            .relay({ type: 'oauthLoopbackCallback', commandId: context.commandId, ...first.fields })
            .then(() => ({ acked: true as const })),
          stopped,
        ])
        if ('stop' in acked) return ended(acked)
        return {
          state: 'succeeded',
          result: { relayed: true } satisfies ChatgptListenCommandResult,
        }
      } finally {
        opened.close()
        deps.relay.forget(context.commandId)
        if (timer !== undefined) clearTimeout(timer)
        if (onAbort) context.signal.removeEventListener('abort', onAbort)
      }
    },
  }
}
