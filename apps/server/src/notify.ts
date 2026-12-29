import { createLogger } from '@podium/logger'
import type { AgentState } from '@podium/model'

const log = createLogger('server:notify')

/**
 * Notification triage for agent states. High-signal by design: only a request of the agent and an
 * error reach a person. Whether one is new is decided once, where the state is saved
 * (`modules/notify/agent-news.ts`).
 */
export interface AttentionNotice {
  title: string
  body: string
}

const ASKS = {
  permission: { title: ' needs you', body: 'Waiting for permission.' },
  question: { title: ' needs you', body: 'Asked you a question.' },
  plan: { title: ': plan ready', body: 'Waiting for your approval.' },
  auth: { title: ' needs you', body: 'Waiting for you to sign in.' },
} as const

/** What to tell the person about this state; null when it asks for nothing. */
export function attentionNotice(sessionName: string, state: AgentState): AttentionNotice | null {
  if (state.state === 'blocked') {
    const ask = ASKS[state.need?.kind ?? 'permission']
    return { title: `${sessionName}${ask.title}`, body: state.need?.summary ?? ask.body }
  }
  if (state.state === 'error') {
    const cls = state.error?.class ?? 'unknown'
    return {
      title: `${sessionName} hit an error`,
      body: state.error?.retryable ? `${cls} — a retry may work.` : `${cls} — needs a look.`,
    }
  }
  return null
}

/** Best-effort mobile push via ntfy.sh; resolves after the bounded send attempt. */
export async function pushNtfy(topic: string, notice: AttentionNotice): Promise<void> {
  // Publish as a JSON body, NOT via the X-Title header: titles carry the session
  // name, and Claude sets non-ASCII spinner titles (e.g. '✳ …'). undici rejects
  // any header value > U+00FF ('Cannot convert … to a ByteString'), which threw
  // synchronously and dropped the push for exactly the events this exists for.
  // The JSON body is UTF-8 and has no such restriction.
  await fetch('https://ntfy.sh', {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      topic,
      title: notice.title,
      message: notice.body,
      priority: 4, // "high" in ntfy's 1–5 scale
      tags: ['robot'],
    }),
  }).catch((err) => {
    log.warn('ntfy push failed', { err })
  })
}
