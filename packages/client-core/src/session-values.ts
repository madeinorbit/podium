/** Session display joins (POD-4974 S2). The replica keeps only server truth.
 * A present companion wins even when its cell is null, empty or absent. */
import {
  type AgentState,
  agentStateAtStop,
  type Geometry,
  type SessionFinalFacts,
  type SessionMeta,
  type SessionMetaInput,
  type SessionStanding,
} from '@podium/model'
import { formatSessionRef } from '@podium/protocol'
import { sessionUnread } from './values/unread'

export interface SessionValues {
  readAt: string | null
  unread: boolean
  snoozedUntil?: string | null
  displayRef?: string
  machineName?: string
  condition?: 'logged-out'
  handoffTarget?: string
}
/**
 * A SESSION'S LIVE READINGS (POD-6764; ADR 12 D1): what only the running
 * process knows, so never part of the synced record and never stored on this
 * device. The shared session model answers them from the LiveStore
 * (`session.condition`, `session.terminalState`), holding each topic only while
 * a reader watches. A stored row never carries them: read them off the model.
 * Absent means unknown (no reading yet), not "false".
 */
export interface SessionLiveFields {
  /** Live facts on the shared model. A row without a link cannot confirm work. */
  readonly machineOnline?: boolean | undefined
  /** Whether a running session's `agentState` is current; the model's (`agentNow`). */
  readonly agentStateLive?: boolean | undefined
  readonly machineLastSeenAt?: string | undefined
  readonly messageWaiting?: boolean | undefined
  readonly standing?: SessionStanding | undefined
  readonly standingLabel?: string | undefined
  /** The session is writing to its terminal now. */
  readonly busy?: boolean | undefined
  /** The last human input into the session (ISO 8601). */
  readonly lastInputAt?: string | undefined
  /** The terminal's size; the server's stored size while nothing runs it. */
  readonly geometry?: Geometry | undefined
  /** The harness's latest exact context-window use. */
  readonly contextUsagePercent?: number | undefined
  /** Last activity, from the running session's feed or its record after a stop. */
  readonly activityTimeMs?: number | null | undefined
  readonly activityAt: string
  /** Last turn that ended by itself or failed, even while a later turn is running. */
  readonly turnFinishedAt?: string | null | undefined
}
/**
 * What a reader may read of the agent: {@link AgentState}. The shared model answers what it does
 * now (`SessionModel.agentNow`); a row joined here says what its record does, which is the answer
 * for a stopped session only.
 */
export interface SessionAgentField {
  readonly agentState?: AgentState | undefined
}
// LEGACY(remove-after: 2027-02): the record still requires a timestamp until POD-9453.
// Only raw fixture and launch records need it. Joined views drop every key it supplies.
export const rawSessionActivity = (createdAt: string) => ({ lastActiveAt: createdAt })
type SessionFields<T> = Omit<T, 'agentState' | keyof ReturnType<typeof rawSessionActivity>>

export type SessionView = SessionFields<SessionMeta> &
  SessionAgentField &
  SessionValues &
  SessionLiveFields
/**
 * A session as a reader may hold it: a stored row, or the shared session model,
 * which also answers whether it is reconnecting (its machine known offline right
 * now, ADR 12 D1). A row never carries that; read it, never write it.
 */
export type SessionViewWithLink = SessionView & { readonly reconnecting?: boolean }
export type SessionViewInput = SessionFields<SessionMetaInput> &
  SessionAgentField &
  Partial<SessionValues> &
  SessionLiveFields

export function sessionActivityAt(session: { readonly activityAt?: string | null }): string {
  return session.activityAt ?? ''
}

/** The record half of the join, shared by snapshots and the row source. A running
 * session starts in creation order until the activity feed (or its cache) answers. */
export function sessionRecordValues(session: SessionValueInput) {
  const agentState = agentStateAtStop(session)
  const running = session.status === 'live' || session.status === 'starting'
  return {
    agentState,
    activityAt: (!running ? session.finalActivityAt : undefined) ?? session.createdAt ?? '',
    turnFinishedAt: agentState?.turnFinishedAt ?? null,
  }
}

/** Structural inputs also admit cold summaries and unparsed offline rows. */
export type SessionValueInput = SessionFinalFacts & {
  sessionId?: string
  createdAt?: string
  finalActivityAt?: string
  turnFinishedAt?: string | null
  agentKind?: string | null
  machineId?: string
  refRepoId?: string
  refSeq?: number
  refLetter?: string
  refDraft?: number
  handoffTargetMachineId?: string
  credentialId?: string | null
  // LEGACY(remove-after: 2027-02): reads account ids written before credentials existed; removing it stops old spellings from resolving
  accountId?: string | null
}

/**
 * THE MACHINE'S LOGIN SPEAKS ONLY FOR A SESSION ON IT (credential management
 * §9). A session with no credential runs on whatever its harness is signed in
 * to on the machine, so the machine's "logged out" is its condition. A session
 * on a credential (an API key, a subscription home, a token, another member's)
 * never reads the machine's login: its health is the credential's.
 */
export function runsOnOwnLogin(
  session: Pick<SessionValueInput, 'credentialId' | 'accountId'>,
): boolean {
  return !session.credentialId && !session.accountId
}

/** The session's condition from its machine's logged-out harnesses. */
export function loginCondition(
  session: Pick<SessionValueInput, 'agentKind' | 'credentialId' | 'accountId'>,
  loggedOutHarnesses: readonly string[] | undefined,
): 'logged-out' | undefined {
  return runsOnOwnLogin(session) && loggedOutHarnesses?.includes(session.agentKind ?? '')
    ? 'logged-out'
    : undefined
}
export interface SessionHomes {
  /** False while the principal-bound cache has not yet caught up with the feed. */
  userStatesLoaded?: boolean
  userState?: { readAt: string | null; snoozedUntil?: string | null }
  repo?: { prefix?: string | null }
  machine?: { name: string; loggedOutHarnesses: readonly string[] }
  handoffMachine?: { name: string }
}

/** Companions are authoritative, including on old, unparsed offline rows. */
export function sessionValues(
  session: SessionValueInput,
  homes: SessionHomes = {},
  turnFinishedAt = session.turnFinishedAt === undefined
    ? sessionRecordValues(session).turnFinishedAt
    : session.turnFinishedAt,
): SessionValues {
  if (arguments.length === 1) {
    const joined = session as SessionValueInput & Partial<SessionValues>
    return {
      readAt: joined.readAt ?? null,
      unread: joined.unread ?? sessionUnread({ readAt: joined.readAt, turnFinishedAt }),
      snoozedUntil: joined.snoozedUntil,
      displayRef: joined.displayRef,
      machineName: joined.machineName ?? '',
      condition: joined.condition,
      handoffTarget: joined.handoffTarget,
    }
  }
  const { userState, repo, machine, handoffMachine } = homes
  const joined = session as SessionValueInput & Partial<SessionValues>
  const readAt = Object.hasOwn(homes, 'userState')
    ? (userState?.readAt ?? null)
    : (joined.readAt ?? null)
  let displayRef: string | undefined
  if (repo?.prefix) {
    if (session.refSeq !== undefined && session.refLetter) {
      displayRef = formatSessionRef({
        prefix: repo.prefix,
        seq: session.refSeq,
        letter: session.refLetter,
      })
    } else if (session.refDraft !== undefined) {
      displayRef = formatSessionRef({ prefix: repo.prefix, draft: session.refDraft })
    }
  }
  return {
    readAt,
    // No personal source row means no read cursor, just as an explicit null does.
    unread:
      (userState !== undefined || homes.userStatesLoaded !== false) &&
      sessionUnread({ readAt, turnFinishedAt }),
    snoozedUntil: Object.hasOwn(homes, 'userState') ? userState?.snoozedUntil : joined.snoozedUntil,
    displayRef: Object.hasOwn(homes, 'repo') ? displayRef : joined.displayRef,
    machineName: Object.hasOwn(homes, 'machine')
      ? (machine?.name ?? '')
      : (joined.machineName ?? ''),
    condition: Object.hasOwn(homes, 'machine')
      ? loginCondition(session, machine?.loggedOutHarnesses)
      : joined.condition,
    handoffTarget: Object.hasOwn(homes, 'handoffMachine')
      ? handoffMachine?.name
      : joined.handoffTarget,
  }
}

interface Memo {
  next: WeakMap<object, Memo>
  value?: object
}
const views: Memo = { next: new WeakMap() }
const MISSING = Object.freeze({})
const LOADING = Object.freeze({})
/** A row as {@link sessionView} joins it: `agentState` is how its agent stood at the stop. */
export type JoinedSession<T> = SessionFields<T> &
  SessionAgentField &
  SessionValues &
  Pick<SessionLiveFields, 'turnFinishedAt' | 'activityAt'>

/** One frozen shallow read view per row and companion identity.
 * Personal companions include the optimistic paint before this join. */
export function sessionView<T extends SessionValueInput>(
  session: T,
  homes: SessionHomes = {},
): JoinedSession<T> {
  let memo = views
  for (const key of [
    session,
    !homes.userState && homes.userStatesLoaded === false ? LOADING : MISSING,
    homes.userState ?? MISSING,
    homes.repo ?? MISSING,
    homes.machine ?? MISSING,
    homes.handoffMachine ?? MISSING,
  ]) {
    let next = memo.next.get(key)
    if (!next) {
      next = { next: new WeakMap() }
      memo.next.set(key, next)
    }
    memo = next
  }
  if (memo.value) return memo.value as JoinedSession<T>
  const record = sessionRecordValues(session)
  const values = sessionValues(session, homes, record.turnFinishedAt)
  // Reads stay ordinary data-property reads; unchanged inputs reuse this copy.
  // Spread before restoring the prototype so inherited setters cannot intercept
  // the copied cells. Preserve null prototypes as well as custom prototypes.
  // Its old `agentState` is not read: a record knows only how its agent stood at the stop.
  const value = { ...session, ...values, ...record }
  if (record.agentState === undefined) Reflect.deleteProperty(value, 'agentState')
  Object.setPrototypeOf(value, Object.getPrototypeOf(session))
  memo.value = Object.freeze(value)
  return memo.value as JoinedSession<T>
}

/** Snapshot adapter: rows stay raw in storage; only the client's read view joins. */
export function sessionViews<T extends SessionValueInput>(
  sessions: readonly T[],
  homes: {
    userId: string
    userStatesLoaded?: boolean
    userStates: readonly {
      userId: string
      sessionId: string
      readAt: string | null
      snoozedUntil?: string | null
    }[]
    repos: readonly { id: string; prefix?: string | null }[]
    machines: readonly { id: string; name: string; loggedOutHarnesses: readonly string[] }[]
  },
): JoinedSession<T>[] {
  const users = new Map(
    homes.userStates
      .filter((row) => row.userId === homes.userId)
      .map((row) => [row.sessionId, row]),
  )
  const repos = new Map(homes.repos.map((row) => [row.id, row]))
  const machines = new Map(homes.machines.map((row) => [row.id, row]))
  return sessions.map((session) =>
    sessionView(session, {
      userStatesLoaded: homes.userStatesLoaded,
      userState: users.get(session.sessionId ?? ''),
      repo: repos.get(session.refRepoId ?? ''),
      machine: machines.get(session.machineId ?? ''),
      handoffMachine: machines.get(session.handoffTargetMachineId ?? ''),
    }),
  )
}
