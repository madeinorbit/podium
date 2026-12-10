/**
 * CREDENTIAL HEALTH AND RENEWAL (credential management §7 "Health and renewal",
 * §8 "cleanup"; epic Task 13).
 *
 * One place decides what happens to a credential that stopped working, is
 * about to expire, was renewed or was removed:
 *
 *  - VERIFY: a pasted key is tried with one cheap provider call before it is
 *    stored, and a Claude token is checked for its shape; a refusal stores
 *    nothing and names the provider's reason.
 *  - ATTENTION: a launch or a call the provider rejects moves the credential to
 *    `attention` with the reason, once: the store moves it only from `ok`, so a
 *    second rejection raises no second notice. A plan or rate limit is not a
 *    broken credential: it sets `limitReachedUntil` and nothing else.
 *  - EXPIRY: a recorded expiry two weeks ahead raises one notice; a passed one
 *    is `attention`.
 *  - RENEW: the same id and the next version; the notices resolve, the status
 *    returns to `ok`, and every session that holds the old secret restarts with
 *    resume at its next turn boundary. A turn in progress is never interrupted.
 *  - REMOVE EVERYWHERE: the secrets go, the record becomes `revoked`, each
 *    placement is removed (or stays `removal-pending` until its machine
 *    confirms), and each session still running on it is stopped at once, its
 *    turn cut, by a saved stop its machine takes when it connects (POD-7880;
 *    `durable-stops.ts`).
 *
 * It reaches sessions, notices and machines only through the ports below, which
 * the composition root binds; a port left out does nothing, so a hand-built
 * module set is a server that does less, not a broken one.
 *
 * WHAT IS KEPT IN MEMORY. A restart waiting for a session's turn boundary is an
 * intent, not a copy of a table: if the server restarts first it is lost, and the
 * session keeps its old process until it is revived (when it gets the new secret).
 * Every stop is a saved machine command (POD-7880, `durable-stops.ts`): its wait for
 * the turn's end, its deadline and its input hold live in the database, not here.
 * This process keeps only a short input hold while it judges a session, until the
 * saved stop's own hold (`AccessStopHolds`) has taken over; a stop its machine
 * refused to take keeps that hold and is saved again at the session's next turn
 * boundary.
 *
 *  - WITHDRAWN: a grant that ends or a machine withdrawn re-judges each running
 *    session on the credential; a refresh refused for a running process does the
 *    same. A member removed or disabled is the member access follow-up's
 *    (`durable-stops.ts`). A withdrawal (`WITHDRAWS_ACCESS`) saves a stop: now, its
 *    turn cut, when the credential is gone or its grant was taken back
 *    (`STOPS_AT_ONCE`); otherwise at the end of its current turn, and at the latest
 *    {@link TURN_STOP_CEILING_MS} later, by the daemon (POD-7594). The process that
 *    hands the stop over flags the session. Until the stop has run, no queued input
 *    reaches it.
 */

import { createLogger, describeError } from '@podium/logger'
import {
  asUserId,
  CREDENTIAL_TYPES,
  type CredentialId,
  type CredentialTypeId,
  isCredentialTypeId,
  type SessionId,
  type UserId,
} from '@podium/model'
import type { SessionStore } from '../../store'
import type { CredentialRecord, CredentialRemovalCursor } from '../../store/credentials'
import { type AccessRefusal, STOPS_AT_ONCE, WITHDRAWS_ACCESS } from './access'
import { MEMBERSHIP_ACTOR, recordCredentialEvent, type SystemCredentialActor } from './events'
import { EXPIRY_NOTICE_MS } from './expiry'
import { CREDENTIAL_RESOURCE_KIND } from './may-use'
import type { Placements } from './placements'

const log = createLogger('server:credentials')

const DAY_MS = 86_400_000

/** A notice goes out this long before a recorded expiry (spec §7). */
export { EXPIRY_NOTICE_MS } from './expiry'
/** A Claude token is issued for a year (`claude setup-token`). */
export const CLAUDE_TOKEN_LIFETIME_MS = 365 * DAY_MS
/** How long a limit is assumed to last when the provider does not say. */
export const DEFAULT_LIMIT_MS = 60 * 60_000
/** How often the server looks for credentials that expire soon or expired. */
/**
 * The agent phases that are between turns: entering one is the turn boundary a
 * restart after renewal, or a stop after removal, waits for.
 */
export const CREDENTIAL_TURN_BOUNDARY: ReadonlySet<string> = new Set([
  'idle',
  'needs_user',
  'errored',
  'ended',
])
/** A reason is cut to this length before it is stored or shown. */
const REASON_MAX = 300
/**
 * The longest a stop waits for a turn boundary (POD-7594). A turn that never
 * ends (a hung tool, a harness that never reports `idle`) is cut then, so "at its
 * next turn boundary" has a worst case. It is the saved stop's `afterTurn.by`,
 * counted from the change, and the daemon keeps it (POD-7880).
 */
export const TURN_STOP_CEILING_MS = 30 * 60_000

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

export type CredentialNoticeKind = 'credential-attention' | 'credential-shared'

/** The input of `emitNotice` (epic Task 16), as this module raises it. */
export interface CredentialNotice {
  recipientUserId: UserId
  kind: CredentialNoticeKind
  subject: { kind: 'credential'; id: CredentialId }
  title: string
  body?: string
  dedupeKey: string
}

/**
 * The notification inbox (Task 16). Until it is bound this does nothing; the
 * composition root binds `emitNotice` and `resolveNotices` to it.
 */
export interface CredentialNoticePort {
  emit(notice: CredentialNotice): Promise<void>
  resolve(dedupeKey: string): Promise<void>
}

export const NO_NOTICES: CredentialNoticePort = {
  emit: async () => {},
  resolve: async () => {},
}

/** Where a session stands for a restart or stop that must not cut a turn. */
export type SessionStanding = 'in-turn' | 'between-turns' | 'not-running'

/**
 * A session's standing from its facts (its row, or the resident copy's): parked or ended is
 * `not-running`, a start in flight or a working turn `in-turn`, otherwise `between-turns`.
 */
export function standingOf(session: {
  readonly status: string
  readonly agentState?: { readonly phase?: string } | null
}): SessionStanding {
  if (session.status === 'hibernated' || session.status === 'exited') return 'not-running'
  if (session.status === 'starting') return 'in-turn'
  const phase = session.agentState?.phase
  if (phase === 'ended') return 'not-running'
  return phase === 'working' || phase === 'compacting' ? 'in-turn' : 'between-turns'
}

/** What this module asks of the running sessions. Bound by the composition root. */
export interface CredentialSessionPort {
  /**
   * The live sessions that run on this credential: by the session's credential,
   * and the headless sessions that name it as their account (POD-7594, F5).
   */
  liveSessionIds(credentialId: CredentialId): Promise<SessionId[]>
  standing(sessionId: SessionId): Promise<SessionStanding>
  /**
   * Stop the harness and start it again with resume, under the same session: one `session.run`
   * restart command (POD-7759). `ok` once it is asked for; its end is the run's.
   */
  restartWithResume(sessionId: SessionId): Promise<RestartAnswer>
  /**
   * Whether the session's row holds a login switch its next start places (POD-8118): read from
   * the row, so a switch any process saved restarts the session at its turn's end.
   */
  conversationMovePending(sessionId: SessionId): Promise<boolean>
  /**
   * Judge a running session's credential again for its owner and machine, as a
   * launch would: no secret is read and nothing is delivered. A refusal is
   * recorded on the trail by the resolver, and names the credential the session
   * runs on, read as a revival reads it (its account for a headless session or
   * one from before credentials, POD-7594). A session on no credential is `ok`.
   */
  accessOf(
    sessionId: SessionId,
  ): Promise<{ ok: true } | { ok: false; refusal: AccessRefusal; credentialId: CredentialId }>
  /** The session's input hold ended without a stop: deliver what waited for it. */
  inputReleased(sessionId: SessionId): void
}

export const NO_SESSIONS: CredentialSessionPort = {
  liveSessionIds: async () => [],
  standing: async () => 'not-running',
  restartWithResume: async () => ({ ok: false, reason: 'no session runtime' }),
  conversationMovePending: async () => false,
  accessOf: async () => ({ ok: true }),
  inputReleased: () => {},
}

/**
 * The saved stops (POD-7880, `durable-stops.ts`): what a removal or a withdrawal asks of the
 * sessions on the credential, from any process. Left out, nothing is stopped.
 */
export interface DurableStopPort {
  /** Save a stop now for every running session on this removed credential. */
  credentialRemoved(credentialId: CredentialId): Promise<void>
  /**
   * Save the stop of one running session that may no longer use this credential: `now`, its
   * turn cut, or at the end of its current turn by {@link TURN_STOP_CEILING_MS}. `refusal` is
   * what withdrew it, which its flag names.
   */
  credentialWithdrawn(
    sessionId: SessionId,
    credentialId: CredentialId,
    refusal: AccessRefusal,
    mode: 'now' | 'at-turn-end',
  ): Promise<DurableStopOutcome>
}

/**
 * What saving a stop came to: `saved`; `already` (a stop open for the session ends it at least
 * as soon, or a headless session's turn may end and its next is refused); `not-running` (no
 * process holds the secret); `refused` (its machine takes no commands now).
 */
export type DurableStopOutcome = 'saved' | 'already' | 'not-running' | 'refused'

/** The input holds of open saved stops in this process (POD-7880, `AccessStopHolds`). */
export interface DurableHoldPort {
  holds(sessionId: SessionId, credentialId: CredentialId | null): boolean
  /** Whether the session has an open saved stop, whatever it is for. */
  isStopping(sessionId: SessionId): boolean
  /** Read these sessions' stops from the database now: a stop this process just saved. */
  reread(sessionIds: readonly SessionId[]): Promise<void>
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export type HealthStore = Pick<
  SessionStore,
  'credentials' | 'settingsAudit' | 'users' | 'grants' | 'transact'
>

export interface CredentialHealthDeps {
  store: HealthStore
  notices?: CredentialNoticePort
  sessions?: CredentialSessionPort
  /**
   * Removes what Podium placed on machines (POD-8075): each removal is a machine command, made in
   * the transaction that sets its placement `removal-pending`, in any role.
   */
  placements?: Pick<Placements, 'removePlacement'>
  durableStops?: DurableStopPort
  /** The input holds of open saved stops (POD-7880, `AccessStopHolds`), in this process. */
  durableHolds?: DurableHoldPort
  /** The provider calls of verification. Defaults to the global `fetch`. */
  fetch?: FetchLike
  now?: () => number
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

/**
 * `providerChecked`: a provider call accepted it (a key), as opposed to a shape
 * check (a Claude token). Only the first sets `verifiedAt`.
 */
export type Verification =
  | { ok: true; providerChecked: boolean; expiresAt?: string }
  | { ok: false; reason: string }

/** One cheap, read-only call per key type that answers "is this key accepted". */
const VERIFY_CALLS: Partial<
  Record<CredentialTypeId, (secret: string) => { url: string; headers: Record<string, string> }>
> = {
  'anthropic.api-key': (secret) => ({
    url: 'https://api.anthropic.com/v1/models?limit=1',
    headers: { 'x-api-key': secret, 'anthropic-version': '2023-06-01' },
  }),
  'openai.api-key': (secret) => ({
    url: 'https://api.openai.com/v1/models',
    headers: { authorization: `Bearer ${secret}` },
  }),
  'openrouter.api-key': (secret) => ({
    url: 'https://openrouter.ai/api/v1/key',
    headers: { authorization: `Bearer ${secret}` },
  }),
}

/** The shape `claude setup-token` prints. */
const CLAUDE_TOKEN = /^sk-ant-oat\d{2}-[A-Za-z0-9_-]{20,}$/

const VERIFY_TIMEOUT_MS = 15_000

function providerTitle(type: string): string {
  if (!isCredentialTypeId(type)) return 'The provider'
  const provider = CREDENTIAL_TYPES[type].provider
  return provider === 'anthropic'
    ? 'Anthropic'
    : provider === 'openai'
      ? 'OpenAI'
      : provider === 'openrouter'
        ? 'OpenRouter'
        : provider === 'xai'
          ? 'xAI'
          : provider
}

/** A short reason, with the secret cut out if a provider echoed it. */
export function cleanReason(text: string, secret?: string): string {
  let out = text
  if (secret) out = out.split(secret).join('[redacted]')
  out = out.replace(/\s+/g, ' ').trim()
  return out.length > REASON_MAX ? `${out.slice(0, REASON_MAX - 1)}…` : out
}

/** The provider's own sentence from an error body, if it has one. */
async function providerMessage(res: Response): Promise<string | undefined> {
  try {
    const body: unknown = await res.json()
    const error = (body as { error?: unknown })?.error
    if (typeof error === 'string') return error
    const message = (error as { message?: unknown })?.message
    return typeof message === 'string' ? message : undefined
  } catch {
    return undefined
  }
}

/**
 * Is this pasted secret accepted by its provider? A key is tried with one
 * read-only call; a Claude token, which has no call that is not a model call,
 * is checked for its shape and given its one-year expiry. A rate limit means
 * the provider recognised the key, so it is accepted.
 */
export async function verifyPastedSecret(
  type: string,
  secret: string,
  opts: { fetch: FetchLike; now: number },
): Promise<Verification> {
  if (type === 'anthropic.claude-token') {
    if (!CLAUDE_TOKEN.test(secret.trim())) {
      return {
        ok: false,
        reason:
          'This does not look like a Claude token. Run `claude setup-token` and paste the token it prints; it starts with sk-ant-oat.',
      }
    }
    return {
      ok: true,
      providerChecked: false,
      expiresAt: new Date(opts.now + CLAUDE_TOKEN_LIFETIME_MS).toISOString(),
    }
  }
  const call = isCredentialTypeId(type) ? VERIFY_CALLS[type] : undefined
  if (!call) return { ok: true, providerChecked: false }
  const provider = providerTitle(type)
  const { url, headers } = call(secret)
  let res: Response
  try {
    res = await opts.fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    })
  } catch (err) {
    return {
      ok: false,
      reason: cleanReason(
        `Could not reach ${provider} to check this key (${describeError(err)}). Nothing was stored; try again.`,
        secret,
      ),
    }
  }
  if (res.ok || res.status === 429) return { ok: true, providerChecked: true }
  const said = await providerMessage(res)
  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      reason: cleanReason(`${provider} rejected this key: ${said ?? `HTTP ${res.status}`}`, secret),
    }
  }
  return {
    ok: false,
    reason: cleanReason(
      `${provider} could not check this key (HTTP ${res.status}${said ? `: ${said}` : ''}). Nothing was stored; try again.`,
      secret,
    ),
  }
}

// ---------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------

/** What a failed launch or call says about its credential. */
export type CredentialFailure = 'rejected' | 'limit' | 'other'

const LIMIT_CLASS = /usage[_ -]?limit|rate[_ -]?limit|quota|billing|credit|spend|overloaded/i
const AUTH_CLASS = /auth|login|credential|unauthor|forbidden|api[_-]?key/i

/**
 * Classify a failure from whichever signal the caller has: a harness error
 * class (`agentState.error.class`), a runtime turn failure reason, or an HTTP
 * status. A limit is checked first: "billing_error" is not a bad key.
 */
export function classifyCredentialFailure(signal: {
  errorClass?: string
  turnFailure?: string
  httpStatus?: number
}): CredentialFailure {
  if (signal.turnFailure === 'rate-limit') return 'limit'
  if (signal.turnFailure === 'auth-expired') return 'rejected'
  if (signal.httpStatus !== undefined) {
    if (signal.httpStatus === 429 || signal.httpStatus === 402) return 'limit'
    if (signal.httpStatus === 401 || signal.httpStatus === 403) return 'rejected'
  }
  if (signal.errorClass !== undefined) {
    if (LIMIT_CLASS.test(signal.errorClass)) return 'limit'
    if (AUTH_CLASS.test(signal.errorClass)) return 'rejected'
  }
  return 'other'
}

/** The HTTP status a provider adapter put in its error (`"<base> 401: …"`). */
export function httpStatusOf(err: unknown): number | undefined {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  const match = /(?:^|\s)(\d{3}):/.exec(message)
  return match ? Number(match[1]) : undefined
}

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

export const attentionNoticeKey = (id: CredentialId): string => `credential-attention:${id}`
export const expiringNoticeKey = (id: CredentialId): string => `credential-expiring:${id}`

/**
 * What an input hold here is for: the credential being judged or withdrawn. It is the session's
 * only while it still runs on that credential (review F1 of POD-7591).
 */
type StopKey = CredentialId

type StopMode = 'now' | 'at-turn-end'

/** Now when the credential is gone or its grant was taken back; otherwise at the turn's end. */
const modeOf = (refusal: AccessRefusal, stops?: 'at-turn-end'): StopMode =>
  stops !== 'at-turn-end' && STOPS_AT_ONCE.has(refusal) ? 'now' : 'at-turn-end'

/** What asking for a restart came to (POD-7759). */
export interface RestartAnswer {
  readonly ok: boolean
  readonly reason?: string
  /** A credential switch whose restart was refused continued in this new session. */
  readonly handoffSessionId?: SessionId
}

export class CredentialHealth {
  private readonly store: HealthStore
  private readonly fetchImpl: FetchLike
  private readonly now: () => number
  notices: CredentialNoticePort
  sessions: CredentialSessionPort
  placements: Pick<Placements, 'removePlacement'> | undefined
  durableStops: DurableStopPort | undefined
  /** The input holds of open saved stops (POD-7880). */
  private readonly durableHolds: DurableHoldPort | undefined
  /** Restarts waiting for a session's next turn boundary. */
  private readonly restarts = new Set<SessionId>()
  /**
   * Sessions that take no input while this process judges them or saves their stop
   * (POD-7591), keyed by the credential: a session that moved to another credential
   * takes input again (review F1). Set before any await (review F3), already when a
   * reattach probe's refresh was refused; cleared once the saved stop's own hold is
   * read here (POD-7880), when the judgement passes, or when the session is found not
   * running.
   */
  private readonly holding = new Map<SessionId, StopKey>()
  /**
   * Stops its machine would not take (unknown, revoked, its backlog full): the hold
   * above stays (fail closed) and the stop is saved again at the session's next turn
   * boundary.
   */
  private readonly unsaved = new Map<
    SessionId,
    { key: StopKey; refusal: AccessRefusal; mode: StopMode }
  >()

  constructor(deps: CredentialHealthDeps) {
    this.store = deps.store
    this.fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init))
    this.now = deps.now ?? Date.now
    this.notices = deps.notices ?? NO_NOTICES
    this.sessions = deps.sessions ?? NO_SESSIONS
    this.placements = deps.placements
    this.durableStops = deps.durableStops
    this.durableHolds = deps.durableHolds
  }

  /** Try a pasted secret with its provider before it is stored. */
  async verify(type: string, secret: string): Promise<Verification> {
    return await verifyPastedSecret(type, secret, { fetch: this.fetchImpl, now: this.now() })
  }

  /** It worked just now: record when. */
  async markVerified(credentialId: CredentialId): Promise<void> {
    await this.store.credentials.markVerified(credentialId, new Date(this.now()).toISOString())
  }

  /**
   * A launch or a call failed in a way that names the credential. A rejection
   * moves it to `attention` (once); a limit records until when; anything else
   * says nothing about the credential.
   */
  async noteFailure(i: {
    credentialId: CredentialId
    failure: CredentialFailure
    reason: string
    /** Whose launch or call it was; the owner when nobody else is known. */
    actorUserId?: UserId
    sessionId?: SessionId
    limitUntil?: string
  }): Promise<void> {
    if (i.failure === 'limit') {
      const until = i.limitUntil ?? new Date(this.now() + DEFAULT_LIMIT_MS).toISOString()
      await this.store.credentials.setLimitReachedUntil(i.credentialId, until)
      return
    }
    if (i.failure !== 'rejected') return
    const actor = i.actorUserId ?? (await this.store.credentials.get(i.credentialId))?.ownerUserId
    if (!actor) return
    await this.markAttention(i.credentialId, cleanReason(i.reason), actor, i.sessionId)
  }

  /** Move to `attention` with an event and one notice; nothing if it already needs it. */
  private async markAttention(
    credentialId: CredentialId,
    reason: string,
    actorUserId: UserId,
    sessionId?: SessionId,
  ): Promise<boolean> {
    if (!(await this.store.credentials.markAttention(credentialId, reason))) return false
    await recordCredentialEvent(this.store, {
      kind: 'attention',
      credentialId,
      actorUserId,
      ...(sessionId ? { sessionId } : {}),
      detail: reason,
    })
    const record = await this.store.credentials.get(credentialId)
    if (record) {
      await this.safeEmit({
        recipientUserId: record.ownerUserId,
        kind: 'credential-attention',
        subject: { kind: 'credential', id: credentialId },
        title: `${record.label} needs attention`,
        body: `${reason} Renew it, or switch its sessions to another credential.`,
        dedupeKey: attentionNoticeKey(credentialId),
      })
    }
    return true
  }

  /**
   * The expiry sweep: a credential past its recorded expiry needs attention;
   * one within two weeks of it raises a notice (the inbox keeps one per key).
   */
  async checkExpiry(): Promise<void> {
    const now = this.now()
    for (const record of await this.store.credentials.listWithExpiry()) {
      if (!record.expiresAt) continue
      const at = Date.parse(record.expiresAt)
      if (!Number.isFinite(at)) continue
      if (at <= now) {
        await this.markAttention(
          record.id,
          `It expired on ${record.expiresAt.slice(0, 10)}.`,
          record.ownerUserId,
        )
        continue
      }
      if (record.status !== 'ok' || at - now > EXPIRY_NOTICE_MS) continue
      const days = Math.max(1, Math.ceil((at - now) / DAY_MS))
      await this.safeEmit({
        recipientUserId: record.ownerUserId,
        kind: 'credential-attention',
        subject: { kind: 'credential', id: record.id },
        title: `${record.label} expires in ${days} ${days === 1 ? 'day' : 'days'}`,
        body: 'Renew it before then: create a new token and paste it into Renew.',
        dedupeKey: expiringNoticeKey(record.id),
      })
    }
  }

  /**
   * After a renewal is stored: its notices resolve, any limit is cleared, and
   * every running session on it restarts with resume at its next turn boundary
   * (now, when it is between turns). The renew event itself is the command's.
   */
  async afterRenew(
    record: Pick<CredentialRecord, 'id'>,
    verification: { providerChecked: boolean },
  ): Promise<void> {
    await this.store.credentials.setLimitReachedUntil(record.id, null)
    if (verification.providerChecked) await this.markVerified(record.id)
    await this.safeResolve(attentionNoticeKey(record.id))
    await this.safeResolve(expiringNoticeKey(record.id))
    for (const sessionId of await this.sessions.liveSessionIds(record.id)) {
      if (this.stopWaits(sessionId)) continue
      this.restarts.add(sessionId)
      await this.actIfBetweenTurns(sessionId)
    }
  }

  /**
   * Remove everywhere (§8): secrets deleted and the record `revoked`, its grants
   * gone, every placement's removal a machine command (POD-8075), every running
   * session flagged and stopped at once, its turn cut (POD-7591), and the event.
   */
  async removeEverywhere(
    credentialId: CredentialId,
    actorUserId: UserId | SystemCredentialActor,
  ): Promise<void> {
    const record = await this.store.transact(async () => {
      const current = await this.store.credentials.get(credentialId)
      if (!current) return undefined
      // The status and audit commit together, once, even when removals race.
      // A revoked record can still owe placement or session cleanup after a crash.
      if (current.status !== 'revoked') {
        await this.store.credentials.remove(credentialId)
        await recordCredentialEvent(this.store, { kind: 'remove', credentialId, actorUserId })
      }
      // Also finish grants left by a removal from before the atomic write above.
      await this.store.grants.removeAllForResource(CREDENTIAL_RESOURCE_KIND, credentialId)
      return current
    })
    if (!record) return
    await this.safeResolve(attentionNoticeKey(credentialId))
    await this.safeResolve(expiringNoticeKey(credentialId))
    // Each placement's removal is a machine command, made with its `removal-pending` row; it
    // waits for an offline machine. One already pending has its command (POD-8075).
    // A throw here is no outcome (a refused command is one, written on the row): the removal
    // stops, and running it again finishes the rest.
    for (const placement of await this.store.credentials.listPlacements(credentialId)) {
      if (placement.state !== 'present') continue
      await this.placements?.removePlacement(placement)
    }
    // Saved, so a session on an offline machine stops when it connects (POD-7880).
    await this.durableStops?.credentialRemoved(credentialId)
  }

  /**
   * A grant on the credential ended or a machine was withdrawn from it
   * (`credentials.unshare`, `credentials.disallowMachine`), POD-7591. Each
   * session running on it is judged again; one the resolver now refuses with a
   * withdrawal is flagged and stopped: at once when the grant was taken back,
   * at its next turn boundary when a machine was withdrawn.
   * A session that does not run holds no secret: its next revival is judged
   * then.
   */
  async afterWithdraw(record: Pick<CredentialRecord, 'id' | 'label'>): Promise<void> {
    for (const sessionId of await this.sessions.liveSessionIds(record.id)) {
      await this.judgeRunning(sessionId, record)
    }
  }

  /**
   * Judge one running session's credential again and stop it on a withdrawal.
   * When the credential is known, the session is held from before the first
   * await (review N-b), and the hold is released when the judgement passes or
   * the saved stop holds it, unless someone else held it first. A thrown error
   * is logged and leaves the process (fail-open: its next revival is judged).
   */
  private async judgeRunning(
    sessionId: SessionId,
    expected?: Pick<CredentialRecord, 'id'> & Partial<Pick<CredentialRecord, 'label'>>,
    /** `at-turn-end`: let the current turn finish even for an at-once refusal. */
    stops?: 'at-turn-end',
    /** The caller already held it for this judgement (review F5). */
    opts: { preHeld?: boolean } = {},
  ): Promise<void> {
    const heldHere =
      opts.preHeld === true || (expected !== undefined && !this.holding.has(sessionId))
    if (heldHere && expected) this.holding.set(sessionId, expected.id)
    try {
      if ((await this.sessions.standing(sessionId)) === 'not-running') return
      const access = await this.sessions.accessOf(sessionId)
      if (access.ok || !WITHDRAWS_ACCESS.has(access.refusal)) return
      await this.saveStop(
        sessionId,
        access.credentialId,
        access.refusal,
        modeOf(access.refusal, stops),
      )
    } catch (err) {
      log.warn('could not judge a running session after its access was withdrawn', {
        err,
        sessionId,
      })
    } finally {
      if (heldHere && expected) this.releaseHold(sessionId, expected.id)
    }
  }

  /**
   * A running session's credential was refused when it was judged again (a
   * refresh to a daemon that reattached it, POD-7591). A withdrawal saves its
   * stop, now or at the end of its turn by the refusal; any other refusal leaves
   * the process alone.
   */
  async accessWithdrawn(
    sessionId: SessionId,
    credentialId: CredentialId,
    refusal: AccessRefusal,
  ): Promise<void> {
    if (!WITHDRAWS_ACCESS.has(refusal)) return
    await this.saveStop(sessionId, credentialId, refusal, modeOf(refusal))
  }

  /**
   * A member was removed: each of their credentials is removed everywhere. Run
   * from the membership change itself, so a removal by the control plane or by
   * single sign-on deletes the secrets and the home placements too (POD-7594,
   * security review F2), recorded as the system's act.
   */
  async removeMemberCredentials(
    memberId: UserId,
    actorUserId: UserId | SystemCredentialActor = MEMBERSHIP_ACTOR,
  ): Promise<void> {
    const errors: unknown[] = []
    let after: CredentialRemovalCursor | undefined
    for (;;) {
      const records = await this.store.credentials.listForRemoval(memberId, after)
      if (records.length === 0) break
      // Include revoked rows: an earlier attempt may have stopped after revocation.
      // One failure does not keep the rest, but the job must retry unfinished cleanup.
      for (const record of records) {
        try {
          await this.removeEverywhere(record.id, actorUserId)
        } catch (err) {
          errors.push(err)
          log.warn('could not remove a credential of a removed member', {
            err,
            credentialId: record.id,
          })
        }
      }
      after = records.at(-1)
    }
    if (errors.length > 0)
      throw new AggregateError(errors, 'could not remove all credentials of a removed member')
  }

  /** Someone was given use or manage of a credential: tell them. */
  async afterShare(
    record: Pick<CredentialRecord, 'id' | 'label' | 'ownerUserId'>,
    grantee: 'all-members' | { userId: UserId },
    verb: 'use' | 'manage',
    sharedBy: UserId,
  ): Promise<void> {
    const recipients =
      grantee === 'all-members'
        ? (await this.store.users.list())
            .filter((u) => !u.disabledAt)
            .map((u) => asUserId(u.id))
            .filter((id) => id !== sharedBy && id !== record.ownerUserId)
        : [grantee.userId]
    const by = (await this.store.users.get(sharedBy))?.displayName ?? 'Another member'
    for (const recipientUserId of recipients) {
      await this.safeEmit({
        recipientUserId,
        kind: 'credential-shared',
        subject: { kind: 'credential', id: record.id },
        title: `${by} shared ${record.label} with you`,
        body:
          verb === 'manage'
            ? 'You may use it for your sessions and model calls, and rename, renew, share or remove it.'
            : 'You may use it for your sessions and model calls.',
        dedupeKey: `credential-shared:${record.id}:${recipientUserId}:${verb}`,
      })
    }
  }

  /**
   * A session reached a turn boundary (or is between turns now). A restart
   * waiting for it runs, unless a stop is open; a stop its machine would not take
   * is saved again; a session whose credential was removed gets its stop saved
   * even when the removal's own was lost.
   */
  async onTurnBoundary(sessionId: SessionId, credentialId: CredentialId | null): Promise<void> {
    const unsaved = this.unsaved.get(sessionId)
    if (unsaved && unsaved.key !== credentialId) {
      // The session moved to another credential: that stop is not its own any
      // more, and a revival never inherits it (review F1).
      this.unsaved.delete(sessionId)
      this.releaseHold(sessionId, unsaved.key)
    } else if (unsaved) {
      await this.saveStop(sessionId, unsaved.key, unsaved.refusal, unsaved.mode)
      return
    }
    if (this.restarts.has(sessionId)) {
      // A restart behind a stop would start the session again: the stop wins.
      if (this.stopWaits(sessionId)) this.restarts.delete(sessionId)
      else await this.run(sessionId)
      return
    }
    if (credentialId !== null) {
      const record = await this.store.credentials.get(credentialId)
      if (record?.status === 'revoked') {
        await this.saveStop(sessionId, record.id, 'revoked', 'now')
        return
      }
    }
    // A LOGIN SWITCH SAVED ON THE ROW (POD-8118) waits for this boundary too, whichever process
    // saved it: the switch of a session in a turn asks for no restart of its own. Nothing is
    // kept here: a restart that cannot be asked for now is asked at the next boundary, which
    // reads the row again.
    if (!this.stopWaits(sessionId) && (await this.sessions.conversationMovePending(sessionId))) {
      try {
        const restarted = await this.sessions.restartWithResume(sessionId)
        if (!restarted.ok) {
          log.info('a switched session was not restarted at its turn end', {
            sessionId,
            reason: restarted.reason,
          })
        }
      } catch (err) {
        log.warn('credential follow-up on a session failed', { err, sessionId, kind: 'switch' })
      }
    }
  }

  /**
   * Restart one session with resume at its next turn boundary (now, when it is
   * between turns), so that it starts again on freshly delivered access. A
   * stop already waiting wins. Used to hand a running Codex engine a new
   * ChatGPT plan token before the one it holds runs out (epic Task 15); the
   * same path `afterRenew` takes for every session on a renewed credential.
   * Answers what the restart said when it was asked for now; nothing when it waits (for the
   * turn's end, or behind a stop) or there was nothing to restart.
   */
  async restartAtTurnBoundary(sessionId: SessionId): Promise<RestartAnswer | undefined> {
    if (this.stopWaits(sessionId)) return undefined
    this.restarts.add(sessionId)
    return await this.actIfBetweenTurns(sessionId)
  }

  /** Whether a stop (open, or held here) or a restart waits for this session. */
  waitingFor(sessionId: SessionId): 'restart' | 'stop' | undefined {
    if (this.stopWaits(sessionId)) return 'stop'
    return this.restarts.has(sessionId) ? 'restart' : undefined
  }

  /** A saved stop is open for the session, or one is being judged or saved here. */
  private stopWaits(sessionId: SessionId): boolean {
    return this.durableHolds?.isStopping(sessionId) === true || this.holding.has(sessionId)
  }

  /**
   * Whether the session must take no input: its credential was withdrawn or
   * removed, or the person it runs for left (POD-7594), and its stop has not
   * run yet (POD-7591). The inbox keeps its queued rows queued (review F6).
   */
  holdsInput(sessionId: SessionId, credentialId: CredentialId | null): boolean {
    if (this.durableHolds?.holds(sessionId, credentialId)) return true
    const held = this.holding.get(sessionId)
    if (held === undefined) return false
    return held === credentialId
  }

  /**
   * A reattach probe's refresh was refused and its reattach went out (POD-7591,
   * review F3): hold the session's input now, so nothing starts a turn between
   * its bind going live and the refusal being acted on.
   */
  holdFor(sessionId: SessionId, credentialId: CredentialId, refusal: AccessRefusal): void {
    if (WITHDRAWS_ACCESS.has(refusal)) this.hold(sessionId, credentialId)
  }

  /** Hold the session's input while its credential is judged again (review F3). */
  hold(sessionId: SessionId, credentialId: CredentialId): void {
    if (this.holding.has(sessionId)) return
    this.holding.set(sessionId, credentialId)
  }

  /**
   * A hold above ended (a dropped refusal, a judgement that passed, a saved stop
   * that holds the input itself): release it, unless a stop its machine would not
   * take keeps it.
   */
  releaseHold(sessionId: SessionId, credentialId: CredentialId): void {
    if (this.unsaved.get(sessionId)?.key === credentialId) return
    if (this.holding.get(sessionId) === credentialId) this.unhold(sessionId)
  }

  /** End a hold, and let what waited for it go out (POD-7594). */
  private unhold(sessionId: SessionId): void {
    this.holding.delete(sessionId)
    try {
      this.sessions.inputReleased(sessionId)
    } catch (err) {
      log.warn('could not deliver the input a hold kept', { err, sessionId })
    }
  }

  /**
   * Save the stop of a session for `key` (POD-7880). The session is held here before
   * any await (review F3) until the saved stop's own hold is read in this process,
   * so no input slips through between the two. A stop its machine would not take
   * keeps the hold and is saved again at the next turn boundary (fail closed). The
   * process that hands the stop over flags the session, once per stop and again
   * when one at the turn's end becomes one now (POD-7594, review F7, F8).
   */
  private async saveStop(
    sessionId: SessionId,
    key: StopKey,
    refusal: AccessRefusal,
    mode: StopMode,
  ): Promise<void> {
    this.holding.set(sessionId, key)
    let outcome: DurableStopOutcome
    try {
      outcome = this.durableStops
        ? await this.durableStops.credentialWithdrawn(sessionId, key, refusal, mode)
        : 'not-running'
    } catch (err) {
      log.warn('could not save the stop of a session', { err, sessionId })
      outcome = 'refused'
    }
    if (outcome === 'refused') {
      // A stop now never weakens to one at the turn's end.
      const was = this.unsaved.get(sessionId)
      const kept = was?.key === key && was.mode === 'now' && mode !== 'now' ? was : undefined
      this.unsaved.set(sessionId, kept ?? { key, refusal, mode })
      return
    }
    this.unsaved.delete(sessionId)
    if (outcome !== 'not-running') {
      try {
        await this.durableHolds?.reread([sessionId])
      } catch (err) {
        log.warn('could not read the stop just saved', { err, sessionId })
      }
    }
    this.releaseHold(sessionId, key)
  }

  private async actIfBetweenTurns(sessionId: SessionId): Promise<RestartAnswer | undefined> {
    const standing = await this.sessions.standing(sessionId)
    if (standing === 'in-turn') return undefined
    if (!this.restarts.has(sessionId)) return undefined
    if (standing === 'not-running') {
      // Nothing holds the old secret; the next revival resolves afresh.
      this.restarts.delete(sessionId)
      return undefined
    }
    return await this.run(sessionId)
  }

  private async run(sessionId: SessionId): Promise<RestartAnswer | undefined> {
    this.restarts.delete(sessionId)
    try {
      // ONE run command (POD-7759); a turn the daemon finds running ends it `in-turn`, and the
      // run's end asks here again.
      const restarted = await this.sessions.restartWithResume(sessionId)
      if (!restarted.ok) {
        // A turn began between the check and the ask: wait for its end.
        if ((await this.sessions.standing(sessionId)) === 'in-turn') {
          this.restarts.add(sessionId)
          return undefined
        }
        log.warn('session did not restart after its credential was renewed', {
          sessionId,
          reason: restarted.reason,
        })
      }
      return restarted
    } catch (err) {
      log.warn('credential follow-up on a session failed', { err, sessionId, kind: 'restart' })
      return undefined
    }
  }

  private async safeEmit(notice: CredentialNotice): Promise<void> {
    try {
      await this.notices.emit(notice)
    } catch (err) {
      log.warn('credential notice failed', { err, kind: notice.kind })
    }
  }

  private async safeResolve(key: string): Promise<void> {
    try {
      await this.notices.resolve(key)
    } catch (err) {
      log.warn('credential notice resolve failed', { err })
    }
  }
}
