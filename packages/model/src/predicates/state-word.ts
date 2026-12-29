/**
 * THE STATE WORDS — what a session and a task say they are doing, in one
 * vocabulary for the deck, the CLI and mobile (flight deck v6; decisions D5 and
 * D6 in `docs/design/flight-deck-v6/ANALYSIS.md`; POD-6110).
 *
 * Pure and structural, so the server's deck text view and every client compute
 * the same word from the same facts: a stored session row, a wire `SessionView`
 * and a client-graph model all satisfy {@link SessionWordFacts}.
 *
 * THE ONE RULE (POD-9385). {@link sessionStanding} decides a session's word and
 * whether it is stale; every other answer about a session (its group, dot tone,
 * motion phase, whether it counts as working) is a lookup on that standing.
 *
 * SESSION (D5): `error` · `needs-you` · `working` · `waiting` · `unknown` ·
 * `idle` · `done`.
 * TASK (D6), most urgent first: `error` > `needs-you` > `working` > `waiting` >
 * either of these two when stale > `unknown` > `idle` > `blocked` >
 * `not-started`, and `done` only when the issue is closed. A task's
 * word rolls up from its own sessions AND its sub-issues' words, so a parent
 * always shows its most urgent descendant, except that under a live
 * coordinator only exceptions ask (POD-2171, {@link taskWords}).
 */

import { issueAbandoned } from './issue-landing'
import { isFinished } from './issue-lifecycle'
import {
  type CoordinatedSeat,
  coordinatedSeat,
  seatAsks,
  type SeatSessionFacts,
  type SessionActivity,
  seatAttention,
  sessionActivity,
  sessionErrorFact,
} from './seat-attention'

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

export const SESSION_WORDS = [
  'error',
  'needs-you',
  'working',
  'waiting',
  'unknown',
  'idle',
  'done',
] as const
export type SessionWord = (typeof SESSION_WORDS)[number]

export const SESSION_WORD_LABEL: Readonly<Record<SessionWord, string>> = {
  error: 'Error',
  'needs-you': 'Needs you',
  working: 'Working',
  waiting: 'Waiting',
  unknown: 'Unknown',
  idle: 'Idle',
  done: 'Done',
}

/** The session facts the word reads. Every field is optional so a stored row,
 *  a wire view and a model can all be passed as they are. */
export type SessionWordFacts = SeatSessionFacts

export interface SessionWordContext {
  /** The session's issue is closed. Closing clears Error and Needs you (D5). */
  readonly issueClosed?: boolean
  /** Unanswered pending interactions (permission requests, questions) for
   *  this session, from the `pendingInteractions` rows. */
  readonly pendingInteractions?: number
}

/** A session's word, and whether it is only the last thing heard. */
export interface SessionStanding {
  readonly word: SessionWord
  /** Only Working and Waiting can be: there is no live link to the machine.
   *  A stale one is shown as "was working" and does not count as active. */
  readonly stale: boolean
}

/**
 * Needs you (D5): a question or permission dialog, an open pending interaction,
 * or an offer. The facts and the policy are `seatAttention` and `seatAsks`: an
 * offer and a pending interaction outlive the process, a dialog read from the
 * phase counts only while the process can still take the answer.
 */
export function sessionAsksFact(
  session: SessionWordFacts,
  context: SessionWordContext = {},
): boolean {
  return seatAsks(seatAttention(session, context.pendingInteractions))
}

const settled = (word: SessionWord): SessionStanding => ({ word, stale: false })

/** What a session does, as a standing: what is left once it neither errs nor asks. */
const standingOf = ({ doing, stale }: SessionActivity): SessionStanding => ({
  word: doing === 'ended' ? 'done' : doing,
  stale,
})

/**
 * THE ONE RULE (D5, POD-9385): a session's word, first match wins.
 *
 * Done: its issue is closed or it is archived. Closing outranks everything else,
 * because it is the user's own "this is finished" and nothing on the task may
 * keep asking (POD-1072). Then Error, then Needs you, then what the session does
 * ({@link sessionActivity}): Done once its process or agent is gone, Working,
 * Waiting, Unknown, or Idle.
 */
export function sessionStanding(
  session: SessionWordFacts,
  context: SessionWordContext = {},
): SessionStanding {
  if (context.issueClosed || session.archived) return settled('done')
  if (sessionErrorFact(session)) return settled('error')
  if (sessionAsksFact(session, context)) return settled('needs-you')
  return standingOf(sessionActivity(session))
}

/** {@link sessionStanding} without the stale mark, for readers of the word alone. */
export function sessionWord(
  session: SessionWordFacts,
  context: SessionWordContext = {},
): SessionWord {
  return sessionStanding(session, context).word
}

/** It works right now, as far as this reader can know: what "agents working" counts. */
export function countsAsWorking(standing: SessionStanding): boolean {
  return standing.word === 'working' && !standing.stale
}

interface StandingLook {
  readonly group: 'needsYou' | 'working' | 'idle'
  readonly tone: 'working' | 'attention' | 'error' | 'ready' | 'neutral'
  readonly motion: 'queued' | 'working' | 'waiting' | 'done'
}

/** How each word looks. No rule may be added here: a word decides, this maps. */
const STANDING_LOOK: Readonly<Record<SessionWord, StandingLook>> = {
  error: { group: 'needsYou', tone: 'error', motion: 'waiting' },
  'needs-you': { group: 'needsYou', tone: 'attention', motion: 'waiting' },
  working: { group: 'working', tone: 'working', motion: 'working' },
  waiting: { group: 'idle', tone: 'ready', motion: 'queued' },
  unknown: { group: 'idle', tone: 'neutral', motion: 'queued' },
  idle: { group: 'idle', tone: 'ready', motion: 'queued' },
  done: { group: 'idle', tone: 'neutral', motion: 'done' },
}
/** Stale work reads as nothing in particular: not active, and not ready either. */
const STALE_LOOK: StandingLook = { group: 'idle', tone: 'neutral', motion: 'queued' }

const lookOf = ({ word, stale }: SessionStanding): StandingLook =>
  stale ? STALE_LOOK : STANDING_LOOK[word]

/** The attention group a session is listed under. */
export function standingGroup(standing: SessionStanding): StandingLook['group'] {
  return lookOf(standing).group
}

/** The tone of its status dot. */
export function standingTone(standing: SessionStanding): StandingLook['tone'] {
  return lookOf(standing).tone
}

/** Its motion phase. `turnFinished` (`sessionTurnFinished`) tells an Idle that
 *  finished something from one that has nothing to show yet. */
export function standingMotion(
  standing: SessionStanding,
  turnFinished: boolean,
): StandingLook['motion'] {
  return standing.word === 'idle' && turnFinished ? 'done' : lookOf(standing).motion
}

/** A word as text: its label, or for a stale one "was working, 12 min ago".
 *  `heardAt` is when its machine was last heard from; without it no age is given. */
export function standingText(
  standing: { readonly word: TaskWord; readonly stale?: boolean },
  heardAt?: string | null,
  now: number = Date.now(),
): string {
  const label = TASK_WORD_LABEL[standing.word]
  if (!standing.stale) return label
  const was = `was ${label.toLowerCase()}`
  const minutes = Math.floor((now - Date.parse(heardAt ?? '')) / 60_000)
  if (!Number.isFinite(minutes)) return was
  if (minutes < 1) return `${was}, just now`
  if (minutes < 60) return `${was}, ${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${was}, ${hours} h ago` : `${was}, ${Math.floor(hours / 24)} d ago`
}

/** Error and Needs you are the two words that carry colour and a dot. */
export function wordWantsAttention(word: SessionWord | TaskWord): boolean {
  return word === 'error' || word === 'needs-you'
}

// ---------------------------------------------------------------------------
// Task
// ---------------------------------------------------------------------------

export const TASK_WORDS = [
  'error',
  'needs-you',
  'working',
  'waiting',
  'unknown',
  'idle',
  'blocked',
  'not-started',
  'done',
] as const
export type TaskWord = (typeof TASK_WORDS)[number]

export const TASK_WORD_LABEL: Readonly<Record<TaskWord, string>> = {
  error: 'Error',
  'needs-you': 'Needs you',
  working: 'Working',
  waiting: 'Waiting',
  unknown: 'Unknown',
  idle: 'Idle',
  blocked: 'Blocked',
  'not-started': 'Not started',
  done: 'Done',
}

/** The issue facts the task word reads. `blocked` is the feed's own verdict:
 *  open, with a `blocked-by` dependency that is not closed. A closed dependency
 *  counts as met whatever its close reason, cancelled included (D6). */
export interface TaskWordFacts {
  readonly type?: string | null
  readonly stage?: unknown
  readonly closedReason?: unknown
  readonly needsHuman?: boolean | null
  readonly blocked?: boolean | null
}

/** A task's word, and whether it is only the last thing heard ({@link SessionStanding}). */
export interface TaskStanding {
  readonly word: TaskWord
  readonly stale: boolean
}

/** What a task rolls up from: its own sessions' standings and its direct
 *  sub-issues' (phases included; they pass their children's urgency through). */
export interface TaskStandingParts {
  readonly sessions?: Iterable<SessionStanding>
  readonly children?: Iterable<TaskStanding>
  /** The word as the task shows a coordinated ancestor (POD-2171): its own
   *  requests are for the coordinator, so they do not ask. */
  readonly delegated?: boolean
}

/**
 * The task's OWN request to a human, before its sessions: a decision-type issue
 * or the explicit needs-human flag. An open review is not one here: the offer
 * posted with it is (the deck's rule; the sidebar row differs, see
 * `seat-attention.ts`). A closed task asks nothing of its own.
 */
export function taskOwnAsks(task: TaskWordFacts): boolean {
  if (isFinished(task)) return false
  return task.type === 'decision' || task.needsHuman === true
}

/** Stages that mean somebody already took the work up. */
const STARTED_STAGES: ReadonlySet<unknown> = new Set(['planning', 'in_progress', 'review'])

/**
 * One task's word (D6).
 *
 *  - Done only when the issue is closed; see {@link taskHidden} for the closes
 *    that also hide the row. A phase only groups (D1, POD-2178): it is also
 *    Done once it has sub-issues, all of them Done, and nothing on it (a
 *    session or its own request) errs, asks, works or waits,
 *    whether or not anyone closed the phase itself.
 *  - Error > Needs you > Working > Waiting > stale Working or Waiting > Unknown
 *    come from any session or sub-issue. The task's own requests
 *    ({@link taskOwnAsks}: an open decision, an explicit `needs-human` flag)
 *    are Needs you, except in its `delegated` word.
 *  - A live Idle (an idle session, or a sub-issue that reads Idle) outranks
 *    Blocked. Blocked is an unmet dependency (own or a sub-issue's) with
 *    nothing running.
 *  - A started task with nothing running reads Idle, never "stalled" or
 *    "retired": it had a session, a sub-issue moved, or its stage says it was
 *    taken up. Everything else is Not started.
 */
export function taskStanding(task: TaskWordFacts, parts: TaskStandingParts = {}): TaskStanding {
  if (isFinished(task)) return { word: 'done', stale: false }
  const live = new Set<TaskWord>()
  const stale = new Set<TaskWord>()
  const hear = (standing: TaskStanding) => (standing.stale ? stale : live).add(standing.word)
  let started = STARTED_STAGES.has(task.stage)
  let childCount = 0
  let childrenDone = true
  if (task.blocked === true) live.add('blocked')
  if (!parts.delegated && taskOwnAsks(task)) live.add('needs-you')
  for (const session of parts.sessions ?? []) {
    started = true
    hear(session)
  }
  for (const child of parts.children ?? []) {
    childCount += 1
    if (child.word !== 'done') childrenDone = false
    if (child.word !== 'not-started' && child.word !== 'blocked') started = true
    hear(child)
  }
  for (const word of ['error', 'needs-you', 'working', 'waiting'] as const)
    if (live.has(word)) return { word, stale: false }
  for (const word of ['working', 'waiting'] as const)
    if (stale.has(word)) return { word, stale: true }
  // A phase only groups (D1, POD-2178): Done once every sub-issue is, unless
  // something on it still errs, asks, works or waits (an idle lead does not count).
  if (task.type === 'phase' && childCount > 0 && childrenDone) return { word: 'done', stale: false }
  for (const word of ['unknown', 'idle', 'blocked'] as const)
    if (live.has(word)) return { word, stale: false }
  return { word: started ? 'idle' : 'not-started', stale: false }
}

/** {@link TaskStandingParts} for a reader that has only the words. */
export interface TaskWordParts {
  readonly sessions?: Iterable<SessionWord>
  readonly children?: Iterable<TaskWord>
  readonly delegated?: boolean
}

/** A bare word as a standing: its reader knows of no stale mark. */
const fresh = <W>(word: W): { readonly word: W; readonly stale: false } => ({ word, stale: false })

/** {@link taskStanding} without the stale mark, from words alone. */
export function taskWord(task: TaskWordFacts, parts: TaskWordParts = {}): TaskWord {
  return taskStanding(task, {
    sessions: [...(parts.sessions ?? [])].map(fresh),
    children: [...(parts.children ?? [])].map(fresh),
    delegated: parts.delegated === true,
  }).word
}

/** One session as a task's standing reads it (POD-2171). */
export interface SeatStandings {
  /** On an uncoordinated task: what its own line shows. */
  readonly own: SessionStanding
  /** As the coordinator of a coordinated task: every ask counts. */
  readonly coordinator: SessionStanding
  /** As a delegate: only an exception asks. */
  readonly delegate: SessionStanding
  /** It holds the task's coordinator seat. */
  readonly lead?: boolean
}

/** {@link SeatStandings} without the stale marks. */
export interface SeatWords {
  readonly word: SessionWord
  readonly coordinator: SessionWord
  readonly delegate: SessionWord
  readonly lead?: boolean
}

/**
 * The standing of a seat on a coordinated task: its {@link coordinatedSeat}
 * verdict in D5's words, with the same precedence as {@link sessionStanding}.
 * Only a translation; the verdict decides.
 */
export function coordinatedStanding(seat: CoordinatedSeat): SessionStanding {
  if (!seat.counted) return settled('done')
  if (seat.error) return settled('error')
  if (seat.asks) return settled('needs-you')
  return standingOf(seat.activity)
}

/** {@link coordinatedStanding} without the stale mark. */
export function coordinatedWord(seat: CoordinatedSeat): SessionWord {
  return coordinatedStanding(seat).word
}

/**
 * A session's {@link SeatStandings}. The role standings are
 * {@link coordinatedStanding} of its {@link coordinatedSeat} verdicts and read
 * `roleInteractions`, its open pending interactions (a seat fact on every
 * coordinated surface); its own reads `context` as given, so a reader that never
 * counted them on an uncoordinated task need not start.
 */
export function seatStandings(
  session: SessionWordFacts,
  context: SessionWordContext = {},
  lead = false,
  roleInteractions = context.pendingInteractions,
): SeatStandings {
  const interactions = { count: roleInteractions ?? 0 }
  const role = (name: 'coordinator' | 'delegate') =>
    coordinatedStanding(coordinatedSeat(session, name, interactions, context.issueClosed !== true))
  return {
    own: sessionStanding(session, context),
    coordinator: role('coordinator'),
    delegate: role('delegate'),
    lead,
  }
}

/** {@link seatStandings} without the stale marks. */
export function seatWords(...args: Parameters<typeof seatStandings>): SeatWords {
  const { own, coordinator, delegate, lead } = seatStandings(...args)
  return {
    word: own.word,
    coordinator: coordinator.word,
    delegate: delegate.word,
    lead: lead === true,
  }
}

const freshSeat = (seat: SeatWords): SeatStandings => ({
  own: fresh(seat.word),
  coordinator: fresh(seat.coordinator),
  delegate: fresh(seat.delegate),
  lead: seat.lead === true,
})

/** A task's two standings (POD-2171, `seat-attention.ts`). */
export interface TaskStandings {
  /** On the task's own row. */
  readonly own: TaskStanding
  /** What it shows an ancestor whose coordinator is live: only work and exceptions. */
  readonly delegated: TaskStanding
}

/** {@link TaskStandings} without the stale marks. */
export interface TaskWords {
  readonly word: TaskWord
  readonly delegated: TaskWord
}

/**
 * A task's standing and its delegated standing. On a task whose coordinator is
 * live (`coordinated`), its sessions other than the coordinator speak as
 * delegates and its sub-tasks show their delegated words, so asks come only from
 * the coordinator and the task's own requests, while work and errors still roll
 * up.
 *
 * The delegated word is what the task is to a coordinated ancestor: every
 * session a delegate, every sub-task's delegated word, and none of its own
 * requests (a decision type, needs-human). Those stay on its own
 * row; the ancestor's coordinator is the one they are for.
 */
export function taskStandings(
  task: TaskWordFacts,
  parts: {
    readonly seats?: Iterable<SeatStandings>
    readonly children?: Iterable<TaskStandings>
    readonly coordinated?: boolean
  } = {},
): TaskStandings {
  const seats = [...(parts.seats ?? [])]
  const children = [...(parts.children ?? [])]
  const coordinated = parts.coordinated === true
  return {
    own: taskStanding(task, {
      sessions: seats.map((seat) =>
        coordinated ? (seat.lead ? seat.coordinator : seat.delegate) : seat.own,
      ),
      children: children.map((child) => (coordinated ? child.delegated : child.own)),
    }),
    delegated: taskStanding(task, {
      sessions: seats.map((seat) => seat.delegate),
      children: children.map((child) => child.delegated),
      delegated: true,
    }),
  }
}

/** {@link taskStandings} without the stale marks, from words alone. */
export function taskWords(
  task: TaskWordFacts,
  parts: {
    readonly seats?: Iterable<SeatWords>
    readonly children?: Iterable<TaskWords>
    readonly coordinated?: boolean
  } = {},
): TaskWords {
  const { own, delegated } = taskStandings(task, {
    seats: [...(parts.seats ?? [])].map(freshSeat),
    children: [...(parts.children ?? [])].map((child) => ({
      own: fresh(child.word),
      delegated: fresh(child.delegated),
    })),
    coordinated: parts.coordinated === true,
  })
  return { word: own.word, delegated: delegated.word }
}

/** Cancelled, duplicate and superseded issues count as done and are hidden
 *  (D6). A done row that is not abandoned shows under "Show done". */
export function taskHidden(task: TaskWordFacts): boolean {
  return isFinished(task) && issueAbandoned(task)
}

// ---------------------------------------------------------------------------
// Trees: roll-up and counting
// ---------------------------------------------------------------------------

/** The tree the roll-up and the counts walk. `children` lists direct
 *  sub-issues; a callback rather than a map so a pool, a store read and a
 *  fixture all answer it without copying. */
export interface WordTree<Id, Seat = SeatWords> {
  readonly task: (id: Id) => TaskWordFacts | undefined
  readonly children: (id: Id) => Iterable<Id>
  readonly sessions: (id: Id) => Iterable<Seat>
  /** The task's coordinator is live (POD-2171, {@link taskStandings}). */
  readonly coordinated?: (id: Id) => boolean
}

/**
 * Every task standing under (and including) `root`, children before parents.
 *
 * The server-side entry point: the deck text view and `epic-status` call this
 * with store reads. A client keeps one standing per issue model instead and gets
 * the same answer from {@link taskStanding}, one level at a time. A cycle in
 * the parent links reads the revisited issue as Not started rather than
 * recursing.
 */
export function rollUpTaskStandings<Id>(
  root: Id,
  tree: WordTree<Id, SeatStandings>,
): Map<Id, TaskStanding> {
  const standings = new Map<Id, TaskStandings>()
  const visiting = new Set<Id>()
  const NOT_STARTED: TaskStandings = { own: fresh('not-started'), delegated: fresh('not-started') }
  const visit = (id: Id): TaskStandings => {
    const known = standings.get(id)
    if (known !== undefined) return known
    if (visiting.has(id)) return NOT_STARTED
    const task = tree.task(id)
    if (!task) return NOT_STARTED
    visiting.add(id)
    const children: TaskStandings[] = []
    for (const child of tree.children(id)) if (tree.task(child)) children.push(visit(child))
    const both = taskStandings(task, {
      seats: tree.sessions(id),
      children,
      coordinated: tree.coordinated?.(id) === true,
    })
    visiting.delete(id)
    standings.set(id, both)
    return both
  }
  visit(root)
  return new Map([...standings].map(([id, both]) => [id, both.own]))
}

/** {@link rollUpTaskStandings} without the stale marks, from words alone. */
export function rollUpTaskWords<Id>(root: Id, tree: WordTree<Id>): Map<Id, TaskWord> {
  const standings = rollUpTaskStandings(root, {
    task: (id: Id) => tree.task(id),
    children: (id) => tree.children(id),
    sessions: (id) => [...tree.sessions(id)].map(freshSeat),
    coordinated: (id) => tree.coordinated?.(id) === true,
  })
  return new Map([...standings].map(([id, standing]) => [id, standing.word]))
}

/** A phase groups work and is never itself a unit of work in counts (D1). */
const isPhase = (task: TaskWordFacts | undefined): boolean => task?.type === 'phase'

/**
 * The units a row counter counts: a task's direct sub-issues, looking through
 * phases, so a phase's own counter and its parent's both count tasks (D1).
 */
export function counterChildren<Id>(id: Id, tree: Pick<WordTree<Id>, 'task' | 'children'>): Id[] {
  const out: Id[] = []
  const seen = new Set<Id>([id])
  const walk = (parent: Id): void => {
    for (const child of tree.children(parent)) {
      if (seen.has(child)) continue
      seen.add(child)
      const task = tree.task(child)
      if (!task) continue
      if (isPhase(task)) walk(child)
      else out.push(child)
    }
  }
  walk(id)
  return out
}

/**
 * The units the gauge, the done line and the filter totals count: the leaves
 * under `root` (D1). A leaf is a non-phase issue with no non-phase issue below
 * it. The root itself is the mission, not a unit, unless it is the only issue.
 */
export function leafTasks<Id>(root: Id, tree: Pick<WordTree<Id>, 'task' | 'children'>): Id[] {
  const out: Id[] = []
  const seen = new Set<Id>()
  const walk = (id: Id): boolean => {
    let hasUnit = false
    for (const child of tree.children(id)) {
      if (seen.has(child)) continue
      seen.add(child)
      const task = tree.task(child)
      if (!task) continue
      const below = walk(child)
      if (isPhase(task)) {
        hasUnit ||= below
        continue
      }
      hasUnit = true
      if (!below) out.push(child)
    }
    return hasUnit
  }
  seen.add(root)
  if (!walk(root) && !isPhase(tree.task(root))) out.push(root)
  return out
}

/** The deck's filters, as predicates on a task word (v6 mockup). */
export const TASK_WORD_FILTERS = {
  all: (_word: TaskWord) => true,
  'needs-you': (word: TaskWord) => wordWantsAttention(word),
  /** Started tasks, whatever they do right now; not the count of working agents. */
  active: (word: TaskWord) =>
    word === 'working' ||
    word === 'waiting' ||
    word === 'unknown' ||
    word === 'idle' ||
    word === 'error' ||
    word === 'needs-you',
  'up-next': (word: TaskWord) => word === 'blocked' || word === 'not-started',
  done: (word: TaskWord) => word === 'done',
} as const satisfies Record<string, (word: TaskWord) => boolean>
export type TaskWordFilter = keyof typeof TASK_WORD_FILTERS

export type TaskWordTally = Record<TaskWord, number> & { readonly total: number }

/** The word a task is counted under: stale work is not active, so it counts as Idle. */
export function countedWord(standing: TaskStanding): TaskWord {
  return standing.stale ? 'idle' : standing.word
}

/** How many of `ids` read each word. Feed it {@link leafTasks} for the gauge,
 *  the done line and the filter totals, or {@link counterChildren} for a row's
 *  `done/total`. Abandoned closes are counted as done (D6). */
export function tallyTaskWords<Id>(ids: Iterable<Id>, wordOf: (id: Id) => TaskWord): TaskWordTally {
  const tally = {
    error: 0,
    'needs-you': 0,
    working: 0,
    waiting: 0,
    unknown: 0,
    idle: 0,
    blocked: 0,
    'not-started': 0,
    done: 0,
    total: 0,
  }
  for (const id of ids) {
    tally[wordOf(id)] += 1
    tally.total += 1
  }
  return tally
}
