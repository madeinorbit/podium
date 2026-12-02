/**
 * A CONCERTMASTER'S ACTIVITY LABELS (POD-7528): the `session.murmurLabel`
 * topic's producer.
 *
 * The murmur at the end of a Concertmaster's chat says what the agent is doing
 * in fixed phrases ("Running the tests", `murmurOf` in client-core). While
 * someone watches that chat, this producer asks the person's background model
 * (`modules/inference/complete.ts`, the `background` role, the same path the
 * issue assistant takes) for a phrase in terms of the person's request
 * ("Checking why the login test fails") and publishes it for the call in
 * flight. The client shows it only while that call is still the one in flight;
 * until a label arrives, and whenever none can be had, the fixed phrase stands.
 *
 * WHAT GOES TO THE MODEL. The tool's name, the first line of its one-line
 * input preview and the agent's own note on the call, the person's latest
 * message and the last few curated messages: each redacted of anything that
 * looks like a secret ({@link redactSecrets}), paths cut to their last two
 * parts, and capped. Never a tool result, never a file's contents (the full
 * input JSON, which carries an edit's text, is not read), never more than
 * {@link PROMPT_MAX} characters.
 *
 * WHAT COMES BACK. One short phrase, checked by {@link cleanModelLabel}: an
 * answer with a path, a command, code or more than {@link LABEL_WORDS_MAX}
 * words is thrown away, never trimmed into shape.
 *
 * WHAT IT COSTS. Only while the key is held (someone has the chat open); at most
 * one call per session every {@link LABEL_MIN_GAP_MS}, the newest call in flight
 * winning; each answer cached per (session, call); an answer slower than
 * {@link LABEL_TIMEOUT_MS} is dropped; after {@link LABEL_FAILURES_BEFORE_BACKOFF}
 * failures in a row, or when no background model is configured, the session
 * keeps its fixed phrases for a while. The person can turn labels off
 * (`concertmaster.activityLabels`); `actor` answers null then.
 *
 * Memory: the held keys (what is on screen), a bounded label cache and a pace
 * entry per labelled session. No stored fact is copied.
 */

import { createLogger } from '@podium/logger'
import {
  MURMUR_LABEL_MAX,
  type SessionId,
  type SessionMurmurLabelLive,
  type TranscriptItem,
  type UserId,
} from '@podium/model'
import type { TopicProducer } from '../../../gateway/topic-routing'
import type { LlmMessage } from '../../../llm'
import { LlmConfigError } from '../../../llm-error'
import { CredentialRefusal } from '../../sessions/launch-config'

const log = createLogger('server:concertmaster-labels')

/** An answer slower than this is dropped; the fixed phrase stands. */
export const LABEL_TIMEOUT_MS = 1_500
/** At most one model call per session in this window. */
export const LABEL_MIN_GAP_MS = 4_000
/** Failures in a row (errors, timeouts, unusable answers) before backing off. */
export const LABEL_FAILURES_BEFORE_BACKOFF = 3
/** How long a session keeps its fixed phrases after repeated failures. */
export const LABEL_FAILURE_BACKOFF_MS = 60_000
/** How long a session keeps its fixed phrases when labels are off or no model is set. */
export const LABEL_UNAVAILABLE_BACKOFF_MS = 5 * 60_000
/** Labels remembered across all sessions, oldest dropped first. */
export const LABEL_CACHE_MAX = 500
/** Sessions whose pacing is remembered, oldest dropped first. */
const PACE_MAX = 1_000
/** The longest label kept, in words. */
export const LABEL_WORDS_MAX = 7

/** Input caps, in characters. */
const TOOL_INPUT_MAX = 160
const TOOL_NOTE_MAX = 120
const REQUEST_MAX = 400
const MESSAGE_MAX = 200
const MESSAGES_MAX = 3
export const PROMPT_MAX = 1_500
/** How far back the call in flight is looked for. */
const TAIL_SCAN = 64

// ---------------------------------------------------------------------------
// The call in flight
// ---------------------------------------------------------------------------

/** The id a label is keyed on: the harness's tool-use id, else the item's. */
export function murmurCallId(item: Pick<TranscriptItem, 'id' | 'toolUseId'>): string {
  return item.toolUseId ?? item.id
}

/**
 * The tool call at the end of the transcript that has no result yet, or
 * undefined when the agent has moved past its last call (it wrote text, or the
 * person spoke) or every call has its result.
 */
export function callInFlight(items: readonly TranscriptItem[]): TranscriptItem | undefined {
  const answered = new Set<string>()
  const stop = Math.max(0, items.length - TAIL_SCAN)
  for (let i = items.length - 1; i >= stop; i--) {
    const item = items[i]!
    if (item.role === 'tool') {
      if (item.toolResult !== undefined) {
        if (item.toolUseId) answered.add(item.toolUseId)
        continue
      }
      if (!item.toolName) continue
      if (item.toolUseId && answered.has(item.toolUseId)) return undefined
      return item
    }
    if ((item.role === 'assistant' || item.role === 'user') && item.text.trim()) return undefined
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

const SECRET = '[secret]'

/** Words that name a secret when a value follows them. */
const SECRET_NAMES =
  'api[-_]?key|apikey|access[-_]?key|secret[-_]?key|private[-_]?key|client[-_]?secret|secret|token|auth|authorization|password|passwd|pwd|passphrase|cookie|session[-_]?key|credentials?'

const REDACTIONS: readonly [RegExp, string | ((...m: string[]) => string)][] = [
  // A PEM block, whole.
  [/-----BEGIN [A-Z ]*-----[\s\S]*?(?:-----END [A-Z ]*-----|$)/g, SECRET],
  // Credentials inside a URL.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+(?::[^\s/@]*)?@/gi, `$1${SECRET}@`],
  // `Authorization: Bearer x`, `Bearer x`, `Basic x`.
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${SECRET}`],
  // `--token x`, `--api-key=x`, `-p x` is too ambiguous to touch.
  [new RegExp(`(--?(?:${SECRET_NAMES}))(?:[= ]+)("[^"]*"|'[^']*'|\\S+)`, 'gi'), `$1 ${SECRET}`],
  // `token: x`, `password=x`, `"apiKey": "x"`.
  [
    new RegExp(
      `\\b((?:\\w*[-_])?(?:${SECRET_NAMES}))(["']?\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^\\s,;&|)]+)`,
      'gi',
    ),
    `$1$2${SECRET}`,
  ],
  // Any environment assignment's value: `FOO=bar`, `export FOO=bar`.
  [/\b([A-Z][A-Z0-9_]*)=("[^"]*"|'[^']*'|\S+)/g, `$1=${SECRET}`],
  // Tokens with a known shape.
  [
    /\b(?:sk-(?:ant-)?[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|npm_[A-Za-z0-9]{30,})\b/g,
    SECRET,
  ],
  // A JSON web token.
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, SECRET],
  // Long opaque strings: hex, base64 and the like, with letters and digits mixed.
  [/[A-Za-z0-9+/_=-]{32,}/g, (m) => (/\d/.test(m) && /[A-Za-z]/.test(m) ? SECRET : m)],
]

/** The text with anything that looks like a secret replaced by `[secret]`. */
export function redactSecrets(text: string): string {
  let out = text
  for (const [pattern, replacement] of REDACTIONS) {
    out = out.replace(pattern, replacement as string)
  }
  return out
}

/** Absolute and home paths cut to their last two parts: no user name, no layout. */
export function shortenPaths(text: string): string {
  return text.replace(/(?:~|[A-Za-z]:)?(?:[\\/][^\s\\/'"`]+){3,}/g, (path) => {
    const parts = path.split(/[\\/]/).filter(Boolean)
    return `…/${parts.slice(-2).join('/')}`
  })
}

function cap(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`
}

/** Text as it may reach the model: redacted, paths cut, one line, capped. */
export function sanitizeForLabel(text: string | undefined, max: number): string {
  if (!text) return ''
  return cap(shortenPaths(redactSecrets(text)), max)
}

/** A tool's name as the model sees it: `mcp__gmail__search` is `gmail search`. */
function toolNameForLabel(name: string): string {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name)
  const plain = mcp ? `${mcp[1]} ${mcp[2]}` : name
  return cap(plain.replace(/[_]+/g, ' '), 60)
}

// ---------------------------------------------------------------------------
// The prompt
// ---------------------------------------------------------------------------

/** One curated entry, as the label reads it. */
export interface LabelEntry {
  kind: string
  body: string
}

export interface LabelContext {
  call: Pick<TranscriptItem, 'toolName' | 'toolInput' | 'toolTitle'>
  /** The conversation's newest entries, oldest first. */
  conversation: readonly LabelEntry[]
}

const SYSTEM_PROMPT = [
  'You write the one-line status an assistant shows while it works on a request from a person.',
  'Reply with ONE short phrase, at most six words, starting with a verb ending in -ing, that says what the assistant is doing right now in terms of what the person asked for.',
  'Example: "Checking why the login test fails" rather than "Running the tests".',
  'Use plain everyday words. Never include file names, paths, commands, code, numbers from the input, quotes or a final full stop.',
  'If you cannot tell, describe the step plainly ("Looking over the code").',
  'Reply with the phrase only.',
].join(' ')

/** The messages one label call sends. Everything in it went through {@link sanitizeForLabel}. */
export function buildLabelMessages(context: LabelContext): LlmMessage[] {
  const entries = context.conversation
  const request = [...entries].reverse().find((e) => e.kind === 'user')
  const recent = entries
    .filter((e) => e !== request)
    .slice(-MESSAGES_MAX)
    .map(
      (e) =>
        `- ${e.kind === 'user' ? 'Person' : 'Assistant'}: ${sanitizeForLabel(e.body, MESSAGE_MAX)}`,
    )
    .filter((line) => !line.endsWith(': '))
  const lines: string[] = []
  const asked = sanitizeForLabel(request?.body, REQUEST_MAX)
  if (asked) lines.push(`The person asked: ${asked}`)
  if (recent.length > 0) lines.push('Recent messages:', ...recent)
  lines.push(
    `The assistant is now using the tool "${toolNameForLabel(context.call.toolName ?? 'tool')}".`,
  )
  const input = sanitizeForLabel(context.call.toolInput?.split('\n', 1)[0], TOOL_INPUT_MAX)
  if (input) lines.push(`Its input starts: ${input}`)
  const note = sanitizeForLabel(context.call.toolTitle, TOOL_NOTE_MAX)
  if (note) lines.push(`Its own note on the step: ${note}`)
  let user = lines.join('\n')
  if (user.length > PROMPT_MAX) user = `${user.slice(0, PROMPT_MAX - 1)}…`
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: user },
  ]
}

// ---------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------

/** Characters no label has: paths, commands, code, markup, placeholders. */
const FORBIDDEN = /[\\/`$<>{}[\]|;=~@#*_]|https?:|www\.|\.\w{1,5}\b|\[secret\]|…/i

/**
 * The model's answer as a label, or null when it is not one: the first line,
 * quotes and a final stop removed, and refused when it carries a path, a
 * command or code, or runs past {@link LABEL_WORDS_MAX} words. Nothing is cut
 * to fit: an answer that does not fit is not used.
 */
export function cleanModelLabel(raw: string): string | null {
  let line = raw.split('\n').find((l) => l.trim()) ?? ''
  line = line
    .trim()
    .replace(/^(?:label|status)\s*:\s*/i, '')
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .replace(/[.!:,]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!line || line.length > MURMUR_LABEL_MAX) return null
  if (FORBIDDEN.test(line)) return null
  if (!/^\p{L}/u.test(line)) return null
  const words = line.split(' ')
  if (words.length < 2 || words.length > LABEL_WORDS_MAX) return null
  return line[0]!.toUpperCase() + line.slice(1)
}

// ---------------------------------------------------------------------------
// The producer
// ---------------------------------------------------------------------------

export interface MurmurLabelTimers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface MurmurLabelDeps {
  /**
   * Who a label for this session acts for (whose background model and
   * credential it spends): its person, when the `concertmaster` feature is on,
   * the session is a Concertmaster and its person has not turned labels off.
   * Null otherwise.
   */
  actor(sessionId: SessionId): Promise<UserId | null>
  /** The running session's transcript as the server holds it; undefined when it is not running here. */
  transcript(sessionId: SessionId): readonly TranscriptItem[] | undefined
  /** The conversation's newest curated entries, oldest first. */
  conversation(sessionId: SessionId): Promise<readonly LabelEntry[]>
  /** One background-model call (`modules/inference/complete.ts`). */
  complete(input: {
    role: 'background'
    messages: LlmMessage[]
    actingUserId: UserId
  }): Promise<{ text: string }>
  publish(sessionId: string, value: SessionMurmurLabelLive): void
  now(): number
  timers?: MurmurLabelTimers
  /** Overrides {@link LABEL_TIMEOUT_MS} (tests). */
  timeoutMs?: number
  /** Overrides {@link LABEL_MIN_GAP_MS} (tests). */
  minGapMs?: number
}

interface Held {
  /** The call the held key last considered. */
  callId?: string
  value?: SessionMurmurLabelLive
  /** A deferred ask, waiting out the gap. */
  timer?: unknown
}

interface Pace {
  lastAskedAt: number
  asking: boolean
  failures: number
  backoffUntil: number
}

class LabelTimeout extends Error {
  override readonly name = 'LabelTimeout'
}

const realTimers: MurmurLabelTimers = {
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms)
    ;(handle as { unref?: () => void }).unref?.()
    return handle
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

const cacheKey = (sessionId: string, callId: string) => `${sessionId}\u0000${callId}`

export class MurmurLabelTopic implements TopicProducer {
  private readonly held = new Map<string, Held>()
  private readonly pace = new Map<string, Pace>()
  /** Label per (session, call), oldest first; bounded by {@link LABEL_CACHE_MAX}. */
  private readonly cache = new Map<string, string>()
  private readonly timers: MurmurLabelTimers

  constructor(private readonly deps: MurmurLabelDeps) {
    this.timers = deps.timers ?? realTimers
  }

  start(id: string): void {
    if (!this.held.has(id)) this.held.set(id, {})
    this.consider(id)
  }

  stop(id: string): void {
    const held = this.held.get(id)
    if (held?.timer !== undefined) this.timers.clearTimeout(held.timer)
    this.held.delete(id)
  }

  snapshot(id: string): SessionMurmurLabelLive | undefined {
    const held = this.held.get(id)
    return held ? (held.value ?? null) : undefined
  }

  /** The session's transcript moved: label the new call in flight, if any. */
  transcriptChanged(id: string): void {
    if (this.held.has(id)) this.consider(id)
  }

  /** Whether a label for this call is cached (tests and diagnostics). */
  cachedLabel(sessionId: string, callId: string): string | undefined {
    return this.cache.get(cacheKey(sessionId, callId))
  }

  private consider(id: string): void {
    const held = this.held.get(id)
    if (!held) return
    const call = callInFlight(this.deps.transcript(id as SessionId) ?? [])
    if (!call) {
      held.callId = undefined
      return
    }
    const callId = murmurCallId(call)
    if (callId === held.callId) return
    held.callId = callId
    const cached = this.cache.get(cacheKey(id, callId))
    if (cached !== undefined) {
      this.show(id, { callId, label: cached })
      return
    }
    this.schedule(id)
  }

  private paceOf(id: string): Pace {
    let pace = this.pace.get(id)
    if (pace) {
      // Most recently used last, so the oldest is dropped first.
      this.pace.delete(id)
    } else {
      pace = { lastAskedAt: -Infinity, asking: false, failures: 0, backoffUntil: 0 }
    }
    this.pace.set(id, pace)
    if (this.pace.size > PACE_MAX) {
      const oldest = this.pace.keys().next().value
      if (oldest !== undefined && oldest !== id) this.pace.delete(oldest)
    }
    return pace
  }

  private schedule(id: string): void {
    const held = this.held.get(id)
    if (!held || held.timer !== undefined) return
    const pace = this.paceOf(id)
    // A call in progress re-considers when it settles; the newest call wins.
    if (pace.asking) return
    const now = this.deps.now()
    if (now < pace.backoffUntil) return
    const wait = pace.lastAskedAt + (this.deps.minGapMs ?? LABEL_MIN_GAP_MS) - now
    if (wait > 0) {
      held.timer = this.timers.setTimeout(() => {
        const still = this.held.get(id)
        if (!still) return
        still.timer = undefined
        void this.ask(id)
      }, wait)
      return
    }
    void this.ask(id)
  }

  private async ask(id: string): Promise<void> {
    const held = this.held.get(id)
    const callId = held?.callId
    if (!held || callId === undefined) return
    const cached = this.cache.get(cacheKey(id, callId))
    if (cached !== undefined) {
      this.show(id, { callId, label: cached })
      return
    }
    const call = callInFlight(this.deps.transcript(id as SessionId) ?? [])
    if (!call || murmurCallId(call) !== callId) return
    const pace = this.paceOf(id)
    pace.lastAskedAt = this.deps.now()
    pace.asking = true
    try {
      const actor = await this.deps.actor(id as SessionId)
      if (actor === null) {
        pace.backoffUntil = this.deps.now() + LABEL_UNAVAILABLE_BACKOFF_MS
        return
      }
      const conversation = await this.deps.conversation(id as SessionId)
      const messages = buildLabelMessages({ call, conversation })
      const answer = await this.withTimeout(
        this.deps.complete({ role: 'background', messages, actingUserId: actor }),
      )
      const label = cleanModelLabel(answer.text)
      if (label === null) {
        this.failed(pace)
        return
      }
      pace.failures = 0
      this.remember(id, callId, label)
      const now = this.held.get(id)
      if (now && now.callId === callId) this.show(id, { callId, label })
    } catch (err) {
      if (err instanceof LlmConfigError || err instanceof CredentialRefusal) {
        // No background model, or its credential is refused: fixed phrases for a while.
        pace.backoffUntil = this.deps.now() + LABEL_UNAVAILABLE_BACKOFF_MS
        log.debug('activity labels unavailable', { sessionId: id, reason: String(err) })
      } else {
        this.failed(pace)
        if (!(err instanceof LabelTimeout)) {
          log.warn('activity label call failed', { sessionId: id, err })
        }
      }
    } finally {
      pace.asking = false
      // The call moved on while this one was asked: label the newest.
      const now = this.held.get(id)
      if (now?.callId !== undefined && now.callId !== callId) {
        const next = this.cache.get(cacheKey(id, now.callId))
        if (next !== undefined) this.show(id, { callId: now.callId, label: next })
        else this.schedule(id)
      }
    }
  }

  private failed(pace: Pace): void {
    pace.failures += 1
    if (pace.failures >= LABEL_FAILURES_BEFORE_BACKOFF) {
      pace.failures = 0
      pace.backoffUntil = this.deps.now() + LABEL_FAILURE_BACKOFF_MS
    }
  }

  private remember(id: string, callId: string, label: string): void {
    const key = cacheKey(id, callId)
    this.cache.delete(key)
    this.cache.set(key, label)
    while (this.cache.size > LABEL_CACHE_MAX) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
  }

  private show(id: string, value: NonNullable<SessionMurmurLabelLive>): void {
    const held = this.held.get(id)
    if (!held) return
    if (held.value?.callId === value.callId && held.value.label === value.label) return
    held.value = value
    this.deps.publish(id, value)
  }

  private async withTimeout<T>(work: Promise<T>): Promise<T> {
    const ms = this.deps.timeoutMs ?? LABEL_TIMEOUT_MS
    let handle: unknown
    const timeout = new Promise<never>((_, reject) => {
      handle = this.timers.setTimeout(() => reject(new LabelTimeout()), ms)
    })
    try {
      return await Promise.race([work, timeout])
    } finally {
      this.timers.clearTimeout(handle)
      // A late answer is dropped; its rejection must not go unhandled.
      work.catch(() => {})
    }
  }
}
