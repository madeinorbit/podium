/**
 * MESSAGE CONTEXT PROVIDERS (POD-7777): server code that may put text in front
 * of one message when it is typed to an agent. Shaped like the session
 * instruction registry (`../sessions/instructions.ts`): a provider has a stable
 * `source`, `prepare` returns a text or nothing, and registration order is
 * output order.
 *
 * WHEN THEY RUN. For a message addressed to a session, after its row is
 * committed and before its text is first handed to the session's queue: in the
 * delivery attempt, never inside the send's unit of work. A provider may read a
 * transcript from a machine, and a machine call must not happen inside a write.
 * A message that waits (a parked session, an offline machine) gets its context
 * when it is first handed on, so the context is of that moment.
 *
 * ONCE. The composed text is stored on the message (`messages.context`,
 * `context_at`) before the text is queued, and a message whose context is
 * stored never runs providers again. A server that stops after the providers
 * ran and before that write runs them again at the next attempt, so a provider
 * must tolerate a second `prepare` for the same message id; `afterStored` runs
 * only once the write landed, so a watermark moves only for context that was
 * really stored.
 *
 * THE PERSON'S MESSAGE IS WHAT MUST LAND. A provider that throws is logged with
 * its source and left out; the message goes without its text. A text holding a
 * context marker line is refused here, so a block can be neither forged nor cut
 * short, and the whole context is capped at {@link MESSAGE_CONTEXT_MAX_BYTES}.
 */

import type { SenderFocus } from '@podium/commands'
import { createLogger, describeError } from '@podium/logger'
import { containsMessageContextMarker, type SessionId } from '@podium/model'
import type { MessageRow } from '../../store'

const log = createLogger('server:message-context')

/** The most one message's context may hold, in UTF-8 bytes. */
export const MESSAGE_CONTEXT_MAX_BYTES = 64 * 1024

/** What a provider is told about the message it may add context to. */
export interface MessageContextInput {
  /** The session the message is being handed to. */
  readonly sessionId: SessionId
  readonly messageId: string
  /** Who sent it, as the stored row says. */
  readonly sender: Pick<
    MessageRow,
    'fromKind' | 'fromSession' | 'fromIssue' | 'fromName' | 'attribution'
  >
  /** The message's own text, as the person (or agent) wrote it. */
  readonly body: string
  /** What the sending client app had on screen, when the send carried it. */
  readonly focus?: SenderFocus
}

export interface MessageContextContribution {
  content: string
  /** Runs once, after the composed context is stored on the message. */
  afterStored?(): Promise<void>
}

export interface MessageContextProvider {
  /** Stable attribution key; a duplicate fails at registration (server start). */
  source: string
  prepare(input: MessageContextInput): Promise<MessageContextContribution | null>
}

export interface ComposedMessageContext {
  /** The joined text, or null when no provider gave any. */
  readonly context: string | null
  /** Run each contributing provider's `afterStored`. Call only after the write. */
  afterStored(): Promise<void>
}

export class MessageContextRegistry {
  private readonly providers = new Map<string, MessageContextProvider>()

  register(provider: MessageContextProvider): void {
    const source = provider.source.trim()
    if (!source) throw new Error('message context provider needs a source')
    if (this.providers.has(source))
      throw new Error(`duplicate message context provider: ${source}`)
    this.providers.set(source, { ...provider, source })
  }

  /** How many providers are registered. None: nothing to compose. */
  get size(): number {
    return this.providers.size
  }

  async compose(input: MessageContextInput): Promise<ComposedMessageContext> {
    const contributions: Array<{ source: string; prepared: MessageContextContribution }> = []
    const texts: string[] = []
    for (const provider of this.providers.values()) {
      let prepared: MessageContextContribution | null
      try {
        prepared = await provider.prepare(input)
      } catch (error) {
        log.warn('message context provider failed; the message goes without its text', {
          source: provider.source,
          messageId: input.messageId,
          error: describeError(error),
        })
        continue
      }
      const content = prepared?.content.trim()
      if (!prepared || !content) continue
      if (containsMessageContextMarker(content)) {
        log.warn('message context refused: the text holds a context marker line', {
          source: provider.source,
          messageId: input.messageId,
        })
        continue
      }
      contributions.push({ source: provider.source, prepared })
      texts.push(content)
    }
    let ran = false
    return {
      context: texts.length ? capMessageContext(texts.join('\n\n')) : null,
      async afterStored() {
        if (ran) return
        ran = true
        for (const { source, prepared } of contributions) {
          try {
            await prepared.afterStored?.()
          } catch (error) {
            log.warn('message context provider afterStored failed', {
              source,
              messageId: input.messageId,
              error: describeError(error),
            })
          }
        }
      },
    }
  }
}

/**
 * Cut a context longer than {@link MESSAGE_CONTEXT_MAX_BYTES} at the limit,
 * with a visible last line saying so. Whole characters only.
 */
export function capMessageContext(text: string): string {
  const encoder = new TextEncoder()
  const bytes = encoder.encode(text)
  if (bytes.length <= MESSAGE_CONTEXT_MAX_BYTES) return text
  const note = `\n[context cut at ${MESSAGE_CONTEXT_MAX_BYTES / 1024} KB: ${bytes.length} bytes in all]`
  const room = MESSAGE_CONTEXT_MAX_BYTES - encoder.encode(note).length
  // A cut inside a multi-byte character decodes to U+FFFD; drop it.
  let kept = new TextDecoder().decode(bytes.subarray(0, room)).replace(/\uFFFD+$/, '')
  // A line cut short can become a marker line (`[/PODIUM CONTEXT]xyz`): drop it.
  if (containsMessageContextMarker(kept)) kept = kept.slice(0, Math.max(0, kept.lastIndexOf('\n')))
  return kept + note
}
