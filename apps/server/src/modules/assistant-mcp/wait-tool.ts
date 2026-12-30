/**
 * WAITING FOR A RESULT (POD-9317): `wait_for_tasks`, so an assistant that was told "tell me when
 * it is done" does not ask get_task again and again.
 *
 * ONE CALL HOLDS ONE REQUEST, for at most {@link WAIT_MAX_SECONDS}: the clients that call this
 * give up after about a minute. The caller calls again to wait on.
 *
 * NOTHING IS MISSED BETWEEN TWO CALLS, and nothing is remembered here. Every answer carries a
 * `cursor`: what the caller was told of each task ({@link Seen}: its word, its open asks, its
 * agents' turns). The next call passes it back as `after`, to any process, and is answered at once
 * when something is different by then: an agent that finished in between, a second question. The
 * cursor only says what counts as news; what may be read is the connection guard's as always.
 *
 * WHAT IT COSTS. It hangs on the change notices (until.ts) and reads a task's deck again only
 * after a record of that deck changed, at most every {@link READ_GAP_MS}. No transaction is open
 * between reads. A hosted workspace may have only a few requests in flight in one process
 * (`PODIUM_WORKSPACE_HTTP_REQUESTS`, shared with its web app), so at most
 * {@link WAITS_AT_ONCE} of them wait here; one more is answered at once with the words as they
 * are. That count is this process's own load and nothing else depends on it.
 *
 * A REVOKE ENDS IT. The connection is resolved again before every later read, since the call
 * may be under way for most of a minute.
 */

import type { JsonSchemaType } from '@modelcontextprotocol/server'
import { type IssueDeckNode, TASK_WORD_LABEL, TASK_WORDS, type TaskWord } from '@podium/model'
import { type Turn, type TurnSeat, taskTurnOf } from '../assistant-connections/turn'
import type { LocalRefreshChange } from '../local-refresh'
import { isRunning } from './run-control'
import {
  ASK_SCHEMA,
  type AskView,
  askLine,
  asksOf,
  issueUrl,
  readTask,
  TASK_LINE_PROPERTIES,
  taskState,
  textResult,
} from './task-tools'
import { ToolRefusal } from './tool-refusal'
import type { AssistantTool, AssistantToolContext } from './tools'
import {
  answerLine,
  answerOf,
  RESULT_SCHEMA,
  shownText,
  TURN_SCHEMA,
  turnView,
  turnWords,
} from './turns'
import { until } from './until'

export const WAIT_MAX_SECONDS = 50
export const WAIT_MAX_TASKS = 20
export const WAITS_AT_ONCE = 2
const READ_GAP_MS = 2_000
/** This much of an answer comes with the news; get_task shows more. */
const ANSWER_MAX = 1_500

/** What the caller was told of a task. */
interface Seen {
  readonly word: TaskWord
  /** The ids of its open asks. */
  readonly asks: readonly string[]
  /** Each agent's last turn by its session: when it began, with a `+` while it is open. */
  readonly turns: Readonly<Record<string, string>>
}

type News = 'needs-you' | 'error' | 'done' | 'changed' | 'turn-ended'

interface Watched {
  readonly id: string
  readonly ref: string
  /** What news is measured from: the caller's cursor, else the first read of this call. */
  before: Seen | undefined
  now: Seen
  /** Its news was there before this call. */
  early: boolean
  stage: string
  turn: Turn | null
  /** The open asks behind `now`. */
  asks: readonly AskView[]
  news: News | null
  /** The issues and sessions its word is made of, as last read. */
  records: ReadonlySet<string>
}

const isOpenTurn = (turn: string): boolean => turn.endsWith('+')

/** Whether one of the agents ended a turn since. One that only began a turn is no news. */
function turnEnded(before: Seen, now: Seen): boolean {
  return Object.entries(before.turns).some(([session, turn]) => {
    const latest = now.turns[session]
    if (latest === undefined || latest === turn) return false
    return isOpenTurn(turn) || !isOpenTurn(latest)
  })
}

/**
 * `ended`: the task's latest turn is over. It counts when the caller was told nothing yet: the
 * agent may have been through before the first wait began.
 */
export function newsSince(before: Seen | undefined, now: Seen, ended: boolean): News | null {
  const { word } = now
  const ends = word === 'needs-you' || word === 'error' || word === 'done' ? word : null
  if (before === undefined) return ends ?? (word === 'idle' && ended ? 'turn-ended' : null)
  if (before.word !== word) {
    if (ends) return ends
    if (turnEnded(before, now)) return 'turn-ended'
    // An agent that only began, or was only woken.
    return before.word === 'idle' && word === 'working' ? null : 'changed'
  }
  if (now.asks.some((ask) => !before.asks.includes(ask))) return 'needs-you'
  // The same word again after another turn: it failed again, or finished another step.
  return turnEnded(before, now) ? (word === 'error' ? word : 'turn-ended') : null
}

const cursorOf = (tasks: readonly Watched[]): string =>
  Buffer.from(
    JSON.stringify(tasks.map(({ id, now }) => [id, now.word, now.asks, now.turns])),
  ).toString('base64url')

/** The caller's cursor, by task. A part that is not ours counts as absent. */
function readCursor(cursor: string | undefined): Map<string, Seen> {
  const seen = new Map<string, Seen>()
  if (cursor === undefined) return seen
  let parts: unknown
  try {
    parts = JSON.parse(Buffer.from(cursor, 'base64url').toString())
  } catch {
    parts = undefined
  }
  if (!Array.isArray(parts)) {
    throw new ToolRefusal('after is not a cursor from wait_for_tasks. Call again without it.')
  }
  for (const part of parts) {
    if (!Array.isArray(part)) continue
    const [id, word, asks, turns] = part
    if (typeof id !== 'string' || !TASK_WORDS.includes(word) || !Array.isArray(asks)) continue
    if (turns === null || typeof turns !== 'object') continue
    const text = Object.entries(turns).filter((turn): turn is [string, string] =>
      turn.every((each) => typeof each === 'string'),
    )
    seen.set(id, { word, asks: asks.map(String), turns: Object.fromEntries(text) })
  }
  return seen
}

/** The task as it is now. Its asks are read only while it waits for the person. */
async function readNow(ctx: AssistantToolContext, task: Watched): Promise<void> {
  const { node, word, stage } = await taskState(ctx, task.id)
  const asks = word === 'needs-you' ? await asksOf(ctx, await readTask(ctx, task.ref), node) : []
  const turns: Record<string, string> = {}
  const seats: TurnSeat[] = []
  for (const seat of node.sessions) {
    const session = await ctx.runs.session(seat.sessionId)
    if (session) {
      const { id: sessionId, status, agentState } = session
      seats.push({ sessionId, status, word: seat.word, agentState })
    }
    if (session?.turn) {
      turns[seat.sessionId] = `${session.turn}${isRunning(session) && session.turnOpen ? '+' : ''}`
    }
  }
  task.now = { word, asks: asks.map((ask) => ask.id), turns }
  task.stage = stage
  task.asks = asks
  task.turn = taskTurnOf(seats)
  task.records = recordsOf(node)
  task.news = newsSince(task.before, task.now, task.turn !== null && !task.turn.open)
  task.early = task.news !== null && task.before === undefined
  task.before ??= task.now
}

/** Every record the task's word is rolled up from. */
function recordsOf(node: IssueDeckNode, into = new Set<string>()): Set<string> {
  into.add(node.id)
  for (const seat of node.sessions) into.add(seat.sessionId)
  for (const blocker of node.blockers) into.add(blocker.id)
  for (const child of node.children) recordsOf(child, into)
  return into
}

const waiting = new Map<string, number>()

/** Take one of the workspace's places for a wait in this process; `undefined`: none is free. */
function takePlace(workspaceId: string): (() => void) | undefined {
  const held = waiting.get(workspaceId) ?? 0
  if (held >= WAITS_AT_ONCE) return undefined
  waiting.set(workspaceId, held + 1)
  return () => {
    const left = (waiting.get(workspaceId) ?? 1) - 1
    if (left <= 0) waiting.delete(workspaceId)
    else waiting.set(workspaceId, left)
  }
}

/** The connection still stands as it did when the call began. */
async function requireSameReach(ctx: AssistantToolContext): Promise<void> {
  const now = await ctx.services.assistantConnections.resolvePrincipal(ctx.connection.id)
  if (!now.ok) throw new ToolRefusal(now.message)
  if (JSON.stringify(now.principal) !== JSON.stringify(ctx.principal)) {
    throw new ToolRefusal('What this assistant may use changed meanwhile. Call again.')
  }
}

async function watch(
  ctx: AssistantToolContext,
  tasks: readonly Watched[],
  timeoutMs: number,
): Promise<void> {
  const dirty = new Set<Watched>(tasks)
  /** Sessions seen for the first time may be a watched task's new agent: each is read for once. */
  const seen = new Set<string>()
  const matters = (change: LocalRefreshChange): boolean => {
    if ('all' in change) {
      for (const task of tasks) dirty.add(task)
      return true
    }
    let any = false
    for (const id of change.ids) {
      const known = tasks.filter((task) => task.records.has(id))
      const unknown = known.length === 0 && change.kind === 'session' && !seen.has(id)
      seen.add(id)
      // A question's id says nothing of its session, so every task is read.
      for (const task of unknown || change.kind === 'pendingInteraction' ? tasks : known) {
        dirty.add(task)
        any = true
      }
    }
    return any
  }
  const endsAt = performance.now() + timeoutMs
  let again = false
  await until({
    runs: ctx.runs,
    kinds: ['session', 'issueProjection', 'pendingInteraction'],
    // Heard while a read runs too: `dirty` keeps what that read may have missed.
    matters,
    read: async () => {
      if (again) await requireSameReach(ctx)
      const due = !again || performance.now() >= endsAt ? tasks : [...dirty]
      again = true
      dirty.clear()
      for (const task of due) await readNow(ctx, task)
    },
    reached: () => tasks.some((task) => task.news !== null),
    timeoutMs,
    gapMs: READ_GAP_MS,
    signal: ctx.signal,
  })
}

/** Words under which nothing goes on by itself. */
const AT_REST: ReadonlySet<TaskWord> = new Set(['idle', 'error', 'done'])

const NEWS_TEXT: Readonly<Record<News, string>> = {
  'needs-you': 'needs the person',
  error: 'failed; continue_task tries again',
  done: 'is done',
  changed: 'changed',
  'turn-ended': 'finished a step',
}

const NULLABLE_WORD: JsonSchemaType = { type: ['string', 'null'] }

export const WAIT_FOR_TASKS_TOOL: AssistantTool = {
  name: 'wait_for_tasks',
  title: 'Wait for tasks',
  description: `Wait until something happens on up to ${WAIT_MAX_TASKS} tasks, instead of calling get_task again and again. It answers when a task needs the person, failed, is done, changes its word or finishes a step (which can leave the work open), with the new question or the agent's answer, so get_task is not needed after it; else after ${WAIT_MAX_SECONDS} seconds. An agent that was through before your first call is answered at once. While stillWaiting is true, call it again with the last cursor as after; nothing in between is missed. When it is false and next says that nothing runs, stop. Put all tasks in one call. Podium sends nothing after you stop calling, unless alerts are on (connection.alerts in list_options): when you cannot keep waiting and they are not, tell the person so.`,
  inputSchema: {
    type: 'object',
    properties: {
      tasks: {
        type: 'array',
        items: { type: 'string', minLength: 1 },
        minItems: 1,
        maxItems: WAIT_MAX_TASKS,
        description: 'The task refs, e.g. ["POD-123", "POD-124"].',
      },
      after: {
        type: 'string',
        maxLength: 60_000,
        description:
          'The cursor of your last wait_for_tasks answer. Leave it out in the first call.',
      },
      seconds: {
        type: 'integer',
        minimum: 1,
        maximum: WAIT_MAX_SECONDS,
        default: WAIT_MAX_SECONDS,
        description: 'Wait at most this long. Shorter only when your own calls time out sooner.',
      },
    },
    required: ['tasks'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      stillWaiting: {
        type: 'boolean',
        description:
          'true: the time is up, nothing happened yet and something may still; call again. false: there is news, or nothing runs on any of these tasks, so waiting on is no use: see next.',
      },
      cursor: { type: 'string', description: 'Pass it as after in the next call.' },
      next: { type: 'string', description: 'What to do now.' },
      tasks: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            ...TASK_LINE_PROPERTIES,
            news: {
              ...NULLABLE_WORD,
              enum: ['needs-you', 'error', 'done', 'changed', 'turn-ended', null],
              description:
                'What is new on this task. turn-ended: an agent ended its turn; turn says how. changed: only its word. null: nothing.',
            },
            was: {
              ...NULLABLE_WORD,
              description: 'The word you were told before, or when this call began.',
            },
            turn: TURN_SCHEMA,
            result: {
              ...RESULT_SCHEMA,
              description:
                'With news, the last thing the agent said in that turn: its answer when turn is finished. Else null.',
            },
            asks: {
              type: 'array',
              description: 'With news, what waits for the person; answer one with reply.',
              items: ASK_SCHEMA,
            },
          },
          required: [
            'task',
            'url',
            'word',
            'wordLabel',
            'stage',
            'news',
            'was',
            'turn',
            'result',
            'asks',
          ],
        },
      },
    },
    required: ['stillWaiting', 'cursor', 'next', 'tasks'],
  },
  annotations: {
    title: 'Wait for tasks',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  async run(args, ctx) {
    const refs = [...new Set((args.tasks as string[]).map((ref) => ref.trim()))]
    const seconds = typeof args.seconds === 'number' ? args.seconds : WAIT_MAX_SECONDS
    const told = readCursor(typeof args.after === 'string' ? args.after : undefined)
    const byId = new Map<string, Watched>()
    for (const ref of refs) {
      const { id, displayRef } = await readTask(ctx, ref)
      byId.set(id, {
        id,
        ref: displayRef,
        before: told.get(id),
        early: false,
        now: { word: 'not-started', asks: [], turns: {} },
        stage: '',
        turn: null,
        asks: [],
        news: null,
        records: new Set([id]),
      })
    }
    const tasks = [...byId.values()]
    const leave = takePlace(ctx.principal.workspaceId)
    try {
      await watch(ctx, tasks, leave ? seconds * 1_000 : 0)
    } finally {
      leave?.()
    }
    const news = tasks.some((task) => task.news !== null)
    const resting = tasks.filter((task) => AT_REST.has(task.now.word))
    const allRest = resting.length === tasks.length
    const stillWaiting = !news && !allRest
    const refsOf = (some: readonly Watched[]) => some.map((task) => task.ref).join(', ')
    // One that was over before anybody waited may be older than words just sent to the agent.
    const early = tasks.filter((task) => task.early && task.news === 'turn-ended')
    const next = [
      news ? 'Tell the person what is new.' : allRest ? 'Nothing new.' : 'Nothing happened yet.',
      ...(allRest
        ? [
            'Nothing runs on these tasks now, so stop waiting; reply gives an agent new instructions.',
          ]
        : leave
          ? ['To wait on, call wait_for_tasks again with this cursor as after.']
          : [
              'Other calls already wait, so this one did not. Put all tasks in one call, or call again with this cursor in half a minute.',
            ]),
      ...(!allRest && resting.length > 0
        ? [`Leave out ${refsOf(resting)}: nothing runs there.`]
        : []),
      ...(early.length > 0
        ? [
            `The turn on ${refsOf(early)} was over before this call. If you have only just sent that agent something, call again with this cursor for what comes of it.`,
          ]
        : []),
    ].join(' ')
    const shown = await shownText(ctx)
    const structured = {
      stillWaiting,
      cursor: cursorOf(tasks),
      next,
      tasks: await Promise.all(
        tasks.map(async ({ ref, now, before, stage, news, turn, asks }) => ({
          task: ref,
          url: issueUrl(ctx, ref),
          word: now.word,
          wordLabel: TASK_WORD_LABEL[now.word],
          stage,
          news,
          was: before?.word ?? null,
          turn: turnView(turn, shown),
          result: news === null ? null : await answerOf(ctx, turn, shown, ANSWER_MAX),
          asks: news === null ? [] : asks,
        })),
      ),
    }
    const lines = structured.tasks.flatMap((task) => [
      `${task.task}${task.news ? ` ${NEWS_TEXT[task.news]}:` : ''} ${task.wordLabel} · ${task.stage}${task.turn ? ` · its agent ${turnWords(task.turn)}` : ''}`,
      ...task.asks.map(askLine),
      ...(task.result ? [answerLine(task.result)] : []),
      ...(task.news ? [task.url] : []),
    ])
    return textResult([...lines, next, `cursor: ${structured.cursor}`].join('\n'), structured)
  },
}
