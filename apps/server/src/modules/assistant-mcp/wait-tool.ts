/**
 * WAITING FOR A RESULT (POD-9317): `wait_for_tasks`, so an assistant that was told "tell me when
 * it is done" does not ask get_task again and again.
 *
 * ONE CALL HOLDS ONE REQUEST, for at most {@link WAIT_MAX_SECONDS}: the clients that call this
 * give up after about a minute. It answers at once when a task needs the person, failed or is
 * done, and as soon as a task's word changes. The caller calls again to wait on; nothing is
 * remembered between two calls, so any process serves the next one.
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
import { type IssueDeckNode, TASK_WORD_LABEL, type TaskWord } from '@podium/model'
import type { LocalRefreshChange } from '../local-refresh'
import { issueUrl, readTask, TASK_LINE_PROPERTIES, taskState, textResult } from './task-tools'
import { ToolRefusal } from './tool-refusal'
import type { AssistantTool, AssistantToolContext } from './tools'
import { until } from './until'

export const WAIT_MAX_SECONDS = 50
export const WAIT_MAX_TASKS = 20
export const WAITS_AT_ONCE = 2
const READ_GAP_MS = 2_000

/** The words that end a wait whenever they are read: the person, or the assistant, has to act. */
const ENDS: ReadonlySet<TaskWord> = new Set(['needs-you', 'error', 'done'])

interface Watched {
  readonly id: string
  readonly ref: string
  /** The word at the start of the call. */
  first: TaskWord | undefined
  word: TaskWord
  stage: string
  /** The issues and sessions its word is made of, as last read. */
  records: ReadonlySet<string>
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

const newsOf = (task: Watched): TaskWord | 'changed' | null =>
  ENDS.has(task.word) ? task.word : task.first !== task.word ? 'changed' : null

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
      for (const task of due) {
        const state = await taskState(ctx, task.id)
        task.word = state.word
        task.stage = state.stage
        task.first ??= state.word
        task.records = recordsOf(state.node)
      }
    },
    reached: () => tasks.some((task) => newsOf(task) !== null),
    timeoutMs,
    gapMs: READ_GAP_MS,
    signal: ctx.signal,
  })
}

const NEWS_TEXT: Readonly<Record<string, string>> = {
  'needs-you': 'needs the person: get_task shows the question or the offer',
  error: 'failed: get_task shows why, continue_task tries again',
  done: 'is done',
  changed: 'changed',
}

const NULLABLE_WORD: JsonSchemaType = { type: ['string', 'null'] }

export const WAIT_FOR_TASKS_TOOL: AssistantTool = {
  name: 'wait_for_tasks',
  title: 'Wait for tasks',
  description: `Wait until something happens on one or more tasks, instead of calling get_task again and again. Use it when the person wants to hear when work is done. It answers at once when a task needs the person, failed or is done, and as soon as a task's word changes; otherwise after ${WAIT_MAX_SECONDS} seconds with stillWaiting true. Then call it again with the same tasks, as long as you can stay in this turn. Before the next call leave out every task whose news you have told the person, or it answers at once with the same news. Put all tasks in one call. Coding tasks take minutes to hours: when you cannot keep waiting, tell the person where it stands and look again when they ask.`,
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
        description: 'true: nothing happened yet; call again to wait on.',
      },
      tasks: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            ...TASK_LINE_PROPERTIES,
            news: {
              ...NULLABLE_WORD,
              enum: ['needs-you', 'error', 'done', 'changed', null],
              description: 'What ended the wait for this task; null when nothing happened on it.',
            },
            was: { ...NULLABLE_WORD, description: 'The word when this call began.' },
          },
          required: ['task', 'url', 'word', 'wordLabel', 'stage', 'news', 'was'],
        },
      },
    },
    required: ['stillWaiting', 'tasks'],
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
    const byId = new Map<string, Watched>()
    for (const ref of refs) {
      const { id, displayRef } = await readTask(ctx, ref)
      byId.set(id, {
        id,
        ref: displayRef,
        first: undefined,
        word: 'not-started',
        stage: '',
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
    const structured = {
      stillWaiting: tasks.every((task) => newsOf(task) === null),
      tasks: tasks.map((task) => ({
        task: task.ref,
        url: issueUrl(ctx, task.ref),
        word: task.word,
        wordLabel: TASK_WORD_LABEL[task.word],
        stage: task.stage,
        news: newsOf(task),
        was: task.first ?? null,
      })),
    }
    const lines = structured.tasks.map((task) =>
      task.news
        ? `${task.task} ${NEWS_TEXT[task.news]}: ${task.wordLabel} · ${task.stage}\n${task.url}`
        : `${task.task} ${task.wordLabel} · ${task.stage}`,
    )
    const resting = structured.tasks.filter((task) => !task.news && task.word === 'idle')
    const advice = !structured.stillWaiting
      ? []
      : [
          leave
            ? 'Nothing happened yet. Call wait_for_tasks again to wait on.'
            : 'This was not waited for: other calls already wait. Put all tasks in one call, or call again in half a minute.',
          ...(resting.length > 0
            ? [
                `No agent works on ${resting.map((task) => task.task).join(', ')} now; waiting changes nothing there. get_task shows where it stands, continue_task gets it going.`,
              ]
            : []),
        ]
    return textResult([...lines, ...advice].join('\n'), structured)
  },
}
