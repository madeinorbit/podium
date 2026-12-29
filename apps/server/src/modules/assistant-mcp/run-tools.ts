/**
 * STEERING THE AGENT OF A TASK (POD-9317): `interrupt_task`, `continue_task`, `change_model`.
 *
 * "Stop what it is doing but keep the task", "it is stuck, kick it", "use a stronger model for
 * this". Each does what the person's own buttons in Podium do (run-control.ts) to ONE agent, and
 * names it (seats.ts).
 *
 * WHICH WAY AN AGENT GOES ON. One that runs, in an error too, takes the person's words as its
 * next turn; one that sleeps is woken by them with its conversation; one that left no
 * conversation is replaced by a new agent on the same branch, through `issues.addSession`, which
 * makes the working folder again when it was freed.
 *
 * ANOTHER MODEL. An agent program that can change it while it runs is asked to. One that takes
 * its model at launch cannot, and nothing is restarted unasked: the refusal says so and names the
 * two ways of `restart`. TWO AGENTS NEVER WORK IN ONE FOLDER because of a call here: the old one
 * is asleep before the new one is asked for, or nothing is started.
 *
 * TWICE IS ONCE. A new agent's session id comes from the task, the agent it replaces and the
 * attempt, so a repeated call, in any process, asks for the same one.
 */

import type { CallToolResult, JsonSchemaType } from '@modelcontextprotocol/server'
import {
  asIssueId,
  asSessionId,
  type IssueDeckSession,
  isIssueClosed,
  type SessionId,
} from '@podium/model'
import { formatPodiumLink } from '@podium/protocol'
import { connectionName } from '../assistant-connections/service'
import { NO_TURN_RUNNING } from '../sessions/interrupt-submit'
import { labelledText } from './reply-tool'
import {
  isRunning,
  isWorking,
  mayHaveTurn,
  type RunSession,
  runControl,
  type TaskProfile,
} from './run-control'
import { agentNameOf, namedSeat, SESSION_ARG, seatOf } from './seats'
import {
  agentName,
  choiceOf,
  matchAgent,
  matchModelChoice,
  plannedStart,
  resolveStartChoice,
} from './start-options'
import { assistantSteering } from './steering'
import {
  asksOf,
  derivedUuid,
  issueUrl,
  readTask,
  startFiled,
  TASK_LINE_PROPERTIES,
  type TaskReport,
  taskState,
  textResult,
} from './task-tools'
import { literal, ToolRefusal } from './tool-refusal'
import type { AssistantTool, AssistantToolContext } from './tools'
import { patience, until } from './until'

const TEXT_MAX = 32_000
const GO_ON = 'Continue where you left off.'
const TAKE_OVER =
  'You take over this task from another agent. Its work so far is on this branch and in this folder; its conversation is not. Read the task and the recent changes first, then go on.'

/** How long a tool waits to say what came of it, before it answers that it is on its way. */
const SEEN_WITHIN_MS = 10_000
const PARKED_WITHIN_MS = 12_000

type TaskState = Awaited<ReturnType<typeof taskState>>

interface Opened {
  readonly report: TaskReport
  readonly state: TaskState
  readonly seat: IssueDeckSession | undefined
  /** The seat's row now; undefined without a seat. */
  readonly session: RunSession | undefined
}

async function open(ctx: AssistantToolContext, args: Record<string, unknown>): Promise<Opened> {
  const report = await readTask(ctx, String(args.task ?? ''))
  if (isIssueClosed(report)) {
    throw new ToolRefusal(
      `${report.displayRef} is closed, so no agent works on it. The person can reopen it in Podium: ${issueUrl(ctx, report.displayRef)}`,
    )
  }
  const state = await taskState(ctx, report.id)
  const seat = namedSeat(report, state.node, wordsOf(args, 'session'))
  const session = seat && (await ctx.runs.session(seat.sessionId))
  return { report, state, seat: session && seat, session }
}

const wordsOf = (args: Record<string, unknown>, name = 'text'): string | undefined => {
  const value = args[name]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

/** The agent a call acted on, as Podium names it. */
function agentView(ctx: AssistantToolContext, seat: IssueDeckSession) {
  return {
    name: agentNameOf(seat),
    sessionId: seat.sessionId,
    agent: seat.agentKind,
    model: seat.model ?? null,
    effort: seat.effort ?? null,
    state: seat.status,
    url: formatPodiumLink(ctx.origin, { kind: 'session', session: seat.sessionId }),
  }
}

const NULLABLE_STRING: JsonSchemaType = { type: ['string', 'null'] }

const AGENT_SCHEMA: JsonSchemaType = {
  type: ['object', 'null'],
  description: 'The one agent this call acted on; null when none was on the task yet.',
  properties: {
    name: { type: 'string', description: 'The agent’s name in Podium, e.g. POD-123-A.' },
    sessionId: { type: 'string' },
    agent: { type: 'string', description: 'The agent program, e.g. claude-code.' },
    model: { ...NULLABLE_STRING, description: 'The model it was last seen on.' },
    effort: NULLABLE_STRING,
    state: { type: 'string', description: 'starting, live, hibernated (asleep) or exited.' },
    url: { type: 'string', description: 'Its conversation in Podium.' },
  },
  required: ['name', 'sessionId', 'agent', 'model', 'effort', 'state', 'url'],
}

const answerSchema = (outcomes: readonly string[], description: string): JsonSchemaType => ({
  type: 'object',
  properties: {
    ...TASK_LINE_PROPERTIES,
    outcome: { type: 'string', enum: [...outcomes], description },
    agent: AGENT_SCHEMA,
    otherAgents: {
      type: 'array',
      items: { type: 'string' },
      description: 'The other agents on the task; pass one as session to act on it instead.',
    },
  },
  required: ['task', 'url', 'word', 'wordLabel', 'stage', 'outcome', 'agent', 'otherAgents'],
})

/** The task and its agent as they are now, with what came of the call. */
async function answer(
  ctx: AssistantToolContext,
  report: TaskReport,
  outcome: string,
  said: string,
  /** The agent it acted on; absent: the one on the task now. */
  sessionId?: SessionId,
): Promise<CallToolResult> {
  const state = await taskState(ctx, report.id)
  const seat =
    (sessionId && state.node.sessions.find((each) => each.sessionId === sessionId)) ??
    seatOf(state.node)
  const agent = seat ? agentView(ctx, seat) : null
  const ref = report.displayRef
  const structured = {
    task: ref,
    url: issueUrl(ctx, ref),
    word: state.word,
    wordLabel: state.wordLabel,
    stage: state.stage,
    outcome,
    agent,
    otherAgents: state.node.sessions
      .filter((each) => each.sessionId !== agent?.sessionId)
      .map(agentNameOf),
  }
  const others = structured.otherAgents
  const who = agent
    ? `\nAgent: ${agent.name} (${agentName(agent.agent)}${agent.model ? `, ${literal(agent.model)}` : ''}), ${agent.state}${others.length > 0 ? `; also on the task: ${others.join(', ')}` : ''}`
    : ''
  return textResult(
    `${ref}: ${said}\nNow: ${state.wordLabel} · ${state.stage}${who}\n${structured.url}`,
    structured,
  )
}

/** The session once `reached` holds for it, or as it stands after `timeoutMs`. */
const sessionUntil = async (
  ctx: AssistantToolContext,
  id: SessionId,
  reached: (session: RunSession | undefined) => boolean,
  timeoutMs = SEEN_WITHIN_MS,
): Promise<RunSession | undefined> =>
  await until({
    runs: ctx.runs,
    kinds: ['session'],
    matters: (change) => 'all' in change || change.ids.includes(id),
    read: async () => await ctx.runs.session(id),
    reached,
    timeoutMs: patience(ctx, timeoutMs),
    signal: ctx.signal,
  })

// ---------------------------------------------------------------------------
// Another agent on the task
// ---------------------------------------------------------------------------

/** Ask for one new agent in place of `previous`, and wait a moment for it to appear. */
async function newAgent(
  ctx: AssistantToolContext,
  report: TaskReport,
  previous: SessionId | undefined,
  words: string | undefined,
): Promise<{ sessionId: SessionId; started: boolean }> {
  const prompt = words
    ? `${TAKE_OVER}\n\n${labelledText(words, connectionName(ctx.connection))}`
    : TAKE_OVER
  for (let attempt = 1; ; attempt++) {
    const place = [ctx.connection.id, report.id, previous ?? '', attempt]
    const sessionId = asSessionId(derivedUuid('assistant-agent', ...place))
    const mutationId = derivedUuid('assistant-agent-start', ...place)
    const asked = await ctx.runs.startOf(sessionId, `eff_${mutationId}`)
    if (asked === 'over') continue
    if (asked === 'no') {
      await runControl(ctx).addAgent(asIssueId(report.id), { sessionId, mutationId, prompt })
    }
    const session = await sessionUntil(ctx, sessionId, (row) => row !== undefined && isRunning(row))
    return { sessionId, started: session !== undefined }
  }
}

const startedText = (started: boolean): string =>
  started
    ? 'a new agent works on it, on the same branch and files. It does not know the earlier conversation.'
    : 'a new agent is asked for, on the same branch and files; it starts as soon as its machine takes it. Do not call this again for it.'

/**
 * Put the agent to sleep, its turn stopped first, so nothing works in the folder. Refused, with
 * nothing else done, when it does not happen now.
 */
async function putToSleep(
  ctx: AssistantToolContext,
  report: TaskReport,
  session: RunSession,
): Promise<void> {
  if (!isRunning(session)) return
  const control = runControl(ctx)
  const task = asIssueId(report.id)
  const notNow = (why: string) =>
    new ToolRefusal(`The agent could not be put to sleep first: ${why}. Its model is unchanged.`)
  if (session.status === 'starting') throw notNow('it is still starting; try again in a minute')
  if (!(await ctx.services.machines.connectedSet()).has(session.machineId)) {
    throw notNow('its machine is not connected to Podium now')
  }
  if (isWorking(session)) {
    const stopped = await control.stopTurn(task, session.id, session.turn)
    if (!stopped.ok && stopped.reason !== NO_TURN_RUNNING) throw notNow(literal(stopped.reason))
    await sessionUntil(ctx, session.id, (now) => !now || !isWorking(now), PARKED_WITHIN_MS)
  }
  const parked = await control.park(task, session.id)
  const now = await sessionUntil(ctx, session.id, (row) => !row || !isRunning(row), 2_000)
  if (now && isRunning(now)) {
    throw notNow(
      parked.reason ? literal(parked.reason) : 'it has not stopped yet; try again in a minute',
    )
  }
}

// ---------------------------------------------------------------------------
// interrupt_task
// ---------------------------------------------------------------------------

const TASK_ARG: JsonSchemaType = {
  type: 'string',
  minLength: 1,
  description: 'The task ref, e.g. POD-123.',
}

export const INTERRUPT_TASK_TOOL: AssistantTool = {
  name: 'interrupt_task',
  title: 'Stop the agent, keep the task',
  description:
    'Stop what the agent on a task is doing right now. Use it when the person says "stop", "wait" or "that is the wrong way". The agent stops in the middle of its turn and waits; the task stays open, and its files, branch and conversation stay as they are. Go on with continue_task, or send new instructions with reply. This does not end the task: stop_task does that, it closes the task as cancelled.',
  inputSchema: {
    type: 'object',
    properties: {
      task: TASK_ARG,
      session: SESSION_ARG,
      turn: {
        type: 'string',
        minLength: 1,
        maxLength: 64,
        description:
          'The turn you saw: turn.startedAt from get_task. When the agent is on a newer one by now, nothing is stopped. Without it, the turn that runs when this call arrives is stopped.',
      },
    },
    required: ['task'],
    additionalProperties: false,
  },
  outputSchema: answerSchema(
    ['stopped', 'stopping', 'not-working', 'newer-turn'],
    'stopping: the agent was asked and has not stopped yet. newer-turn: the turn you named is over, so nothing was stopped. not-working: it was doing nothing, so nothing was stopped.',
  ),
  annotations: {
    title: 'Stop the agent, keep the task',
    readOnlyHint: false,
    // The turn's work so far stays; its unfinished step is lost.
    destructiveHint: true,
    // Without the turn, a second call may stop the next one.
    idempotentHint: false,
    openWorldHint: false,
  },
  async run(args, ctx) {
    const { report, seat, session } = await open(ctx, args)
    if (!seat || !session) {
      return await answer(ctx, report, 'not-working', 'no agent works on it; nothing was stopped.')
    }
    const idle = async () =>
      await answer(
        ctx,
        report,
        'not-working',
        'its agent was not working; nothing was stopped.',
        seat.sessionId,
      )
    if (!mayHaveTurn(session)) return await idle()
    const turn = wordsOf(args, 'turn') ?? session.turn
    if (turn !== session.turn) {
      return await answer(
        ctx,
        report,
        'newer-turn',
        'the turn you saw is over and its agent is on a newer one; nothing was stopped. get_task shows what it does now.',
        seat.sessionId,
      )
    }
    const stopped = await runControl(ctx).stopTurn(asIssueId(report.id), seat.sessionId, turn)
    if (!stopped.ok) {
      if (stopped.reason === NO_TURN_RUNNING) return await idle()
      throw new ToolRefusal(`The agent was not stopped: ${literal(stopped.reason)}`)
    }
    if (stopped.requested === 'retraction') {
      return await answer(
        ctx,
        report,
        'stopped',
        'the message waiting for its agent was taken back before the agent read it.',
        seat.sessionId,
      )
    }
    const now = await sessionUntil(ctx, seat.sessionId, (row) => !row || !isWorking(row))
    const over = !now || !isWorking(now)
    return await answer(
      ctx,
      report,
      over ? 'stopped' : 'stopping',
      over
        ? 'its agent stopped and waits. The task is open; continue_task or reply carries on.'
        : 'its agent was asked to stop and has not stopped yet.',
      seat.sessionId,
    )
  },
}

// ---------------------------------------------------------------------------
// continue_task
// ---------------------------------------------------------------------------

export const CONTINUE_TASK_TOOL: AssistantTool = {
  name: 'continue_task',
  title: 'Get a task going again',
  description:
    'Get the agent on a task working again. Look at turn.state in get_task first: use it when that is failed, interrupted or waiting-for-open-todos, or when no agent works and turn is null. Not when it is finished: that agent is done, not stuck, even when it is asleep, and needs new instructions (text here, or reply) only when the person has some. The agent goes on with its conversation and files; when it cannot be woken, a new agent takes over on the same branch. When the task waits for an answer (needs-you with an ask in get_task), use reply instead.',
  inputSchema: {
    type: 'object',
    properties: {
      task: TASK_ARG,
      session: SESSION_ARG,
      text: {
        type: 'string',
        maxLength: TEXT_MAX,
        description: 'What the agent should do next, from the person. Without it, it just goes on.',
      },
    },
    required: ['task'],
    additionalProperties: false,
  },
  outputSchema: answerSchema(
    ['continued', 'woken', 'new-agent', 'started', 'already-working'],
    'continued: the running agent got the message. woken: it was asleep and goes on with its conversation. new-agent: another agent took over. started: the task had never been started. already-working: nothing was sent.',
  ),
  annotations: {
    title: 'Get a task going again',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  async run(args, ctx) {
    const { report, state, seat, session } = await open(ctx, args)
    const text = wordsOf(args)
    const asks = await asksOf(ctx, report, state.node)
    const waiting = asks.find((ask) => ask.kind !== 'offer' || text === undefined)
    if (waiting) {
      throw new ToolRefusal(
        `${report.displayRef} waits for the person's answer (${literal(waiting.id)}). Answer it with reply and choice; get_task shows it. Nothing was sent.`,
      )
    }
    if (!seat || !session) {
      if (report.worktreePath || report.branch) {
        const fresh = await newAgent(ctx, report, undefined, text)
        return await answer(
          ctx,
          report,
          'new-agent',
          startedText(fresh.started),
          fresh.started ? fresh.sessionId : undefined,
        )
      }
      if (text !== undefined) {
        throw new ToolRefusal(
          `${report.displayRef} was never started, so no agent can take your text yet. Call continue_task without text to start it, then send the text with reply.`,
        )
      }
      const { remembered } = await startFiled(ctx, { task: report.displayRef })
      return await answer(
        ctx,
        report,
        'started',
        `its first agent is starting${remembered ? `, with the ${remembered.join(', ')} this connection remembers` : ''}.`,
      )
    }
    const running = isRunning(session)
    if (text === undefined && (isWorking(session) || session.status === 'starting')) {
      return await answer(
        ctx,
        report,
        'already-working',
        'its agent is already working; nothing was sent.',
        seat.sessionId,
      )
    }
    if (!running && !session.resumable) {
      const fresh = await newAgent(ctx, report, seat.sessionId, text)
      return await answer(
        ctx,
        report,
        'new-agent',
        `its agent could not be woken, so ${startedText(fresh.started)}`,
        fresh.started ? fresh.sessionId : undefined,
      )
    }
    const sent = await assistantSteering(ctx.services, ctx.principal).sendAsPerson({
      task: asIssueId(report.id),
      to: { kind: 'session', sessionId: seat.sessionId },
      body: labelledText(text ?? GO_ON, connectionName(ctx.connection)),
    })
    if (sent.disposition === 'dead_letter') {
      throw new ToolRefusal(
        `The agent did not get the message: ${literal(sent.reason ?? 'it cannot take one now')}.`,
      )
    }
    const now = await sessionUntil(ctx, seat.sessionId, (row) => !row || isWorking(row))
    const works = now !== undefined && isWorking(now)
    return await answer(
      ctx,
      report,
      running ? 'continued' : 'woken',
      works
        ? `${running ? 'its agent' : 'its agent woke up and'} works on it again.`
        : 'the message is on its way; its agent has not started on it yet, so the word below is still the old one. If it stays so for minutes, its machine may be offline.',
      seat.sessionId,
    )
  },
}

// ---------------------------------------------------------------------------
// change_model
// ---------------------------------------------------------------------------

const RESTARTS = ['same-agent', 'new-agent'] as const

const BOTH_WAYS =
  'Ask the person which they want: restart "same-agent" stops it and wakes it on the new model with its conversation; restart "new-agent" lets a new agent take over the branch and files without the conversation. Nothing was changed.'

export const CHANGE_MODEL_TOOL: AssistantTool = {
  name: 'change_model',
  title: 'Change the model of a running task',
  description:
    'Switch the model or the effort (how hard it thinks) of the agent already on a task, e.g. "use Opus for this" or "let it think harder". For a new task pass the model to start_task instead. Without restart nothing is stopped: the agent keeps its work and conversation and uses the new model from its next message. Some agents take their model only when they start, and a sleeping agent has to be woken; the answer then says so. Tell the person what a restart does and ask before you call again with restart: same-agent stops its current step, new-agent also loses the conversation. The task, its branch and its files stay in every case.',
  inputSchema: {
    type: 'object',
    properties: {
      task: TASK_ARG,
      session: SESSION_ARG,
      model: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description:
          'The model in the person’s words, e.g. "Opus", "GPT Astra", or a model id. It must be one the same agent program offers.',
      },
      effort: {
        type: 'string',
        minLength: 1,
        maxLength: 64,
        description: 'How hard the model thinks, e.g. "low", "high", "max".',
      },
      agent: {
        type: 'string',
        minLength: 1,
        maxLength: 100,
        description:
          'Only when the person wants another agent program on the task, e.g. "Codex" in place of "Claude Code". That always takes restart "new-agent".',
      },
      restart: {
        type: 'string',
        enum: [...RESTARTS],
        description:
          'Only when the change cannot be made while the agent runs, or the agent sleeps. same-agent: stop its current step and wake it on the new model; it keeps its conversation. new-agent: a new agent takes over the branch and files, without the earlier conversation.',
      },
      text: {
        type: 'string',
        maxLength: TEXT_MAX,
        description: 'With restart: what to do next, from the person. Without it, it just goes on.',
      },
    },
    required: ['task'],
    additionalProperties: false,
  },
  outputSchema: answerSchema(
    ['from-next-message', 'changed', 'restarted', 'new-agent', 'saved-for-start'],
    'from-next-message: its current step still runs on the old model. saved-for-start: no agent has started yet; the first one uses it.',
  ),
  annotations: {
    title: 'Change the model of a running task',
    readOnlyHint: false,
    // With restart it stops the agent's current step.
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  async run(args, ctx) {
    const model = wordsOf(args, 'model')
    const effort = wordsOf(args, 'effort')
    const asked = { ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
    const agent = wordsOf(args, 'agent')
    if (!model && !effort && !agent) throw new ToolRefusal('Pass a model, an effort or an agent.')
    const restart = RESTARTS.find((each) => each === args.restart)
    const text = wordsOf(args)
    if (text !== undefined && restart === undefined) {
      throw new ToolRefusal(
        'text goes with restart. To change the model and send words to an agent that runs, call change_model, then reply.',
      )
    }
    const { report, seat, session } = await open(ctx, args)
    if (!seat || !session) {
      if (report.worktreePath || report.branch) {
        throw new ToolRefusal(
          `No agent is on ${report.displayRef} now. continue_task puts a new one on it; then call change_model.`,
        )
      }
      return await saveForStart(ctx, report, agent, asked)
    }
    const kind = agent ? await matchAgent(ctx, agent, session.machineId) : session.agentKind
    const other = kind !== session.agentKind
    if (other && restart !== 'new-agent') {
      throw new ToolRefusal(
        `${agentName(session.agentKind)} works on ${report.displayRef}. Another agent program cannot take over its conversation: call again with restart "new-agent", and a new agent goes on with the branch and files. Nothing was changed.`,
      )
    }
    const choice = await matchModelChoice(ctx, {
      agentKind: kind,
      machineId: session.machineId,
      ...asked,
      ...(seat.model && !other ? { current: seat.model } : {}),
    })
    if (restart === 'new-agent') {
      return await replaceAgent(ctx, report, seat, session, { agent: kind, ...choice }, text)
    }
    if (!choice.model && !choice.effort) {
      throw new ToolRefusal(
        `${agentName(kind)} already works on ${report.displayRef}. Pass a model or an effort to change. Nothing was changed.`,
      )
    }
    return restart === undefined
      ? await changeWhileRunning(ctx, report, session, choice)
      : await restartSame(ctx, report, session, choice, text)
  },
}

type ModelChoice = Awaited<ReturnType<typeof matchModelChoice>>
type RunChoice = ModelChoice & { readonly agent?: string }

const profileOf = (choice: RunChoice): TaskProfile => ({
  ...(choice.agent ? { defaultAgent: choice.agent } : {}),
  ...(choice.model ? { defaultModel: choice.model } : {}),
  ...(choice.effort ? { defaultEffort: choice.effort } : {}),
})

const chosen = (choice: RunChoice): string =>
  [
    ...(choice.agent ? [agentName(choice.agent)] : []),
    ...(choice.model ? [literal(choice.model)] : []),
    ...(choice.effort ? [`effort ${literal(choice.effort)}`] : []),
  ].join(', ')

/** Nothing has started yet: the task's own fields say what its first agent runs. */
async function saveForStart(
  ctx: AssistantToolContext,
  report: TaskReport,
  agent: string | undefined,
  asked: { model?: string; effort?: string },
): Promise<CallToolResult> {
  const task = { id: report.id, repoPath: report.repoPath, parentId: report.parentId ?? null }
  const held = choiceOf(report)
  const { profileId } = held
  const place = report.machineId ?? ctx.connection.defaults.machineId
  if (
    (await plannedStart(ctx, task, { ...(place ? { machineId: place } : {}), profileId }))
      .machineId === null
  ) {
    throw new ToolRefusal(
      'No machine is connected to Podium now, so the model cannot be checked. Nothing was changed.',
    )
  }
  // What was named, over the task's own picks and what the connection remembers, as a start takes it.
  const named = { ...(agent ? { agent } : {}), ...asked }
  const picked = await resolveStartChoice(ctx, named, { ...task, held })
  const kind = picked.agent ?? held.agent
  const machine = picked.machineId ?? held.machineId
  const planned = await plannedStart(ctx, task, {
    ...(kind ? { agent: kind } : {}),
    ...(machine ? { machineId: machine } : {}),
    profileId,
  })
  const choice = {
    agent: planned.agent,
    ...(picked.model ? { model: picked.model } : {}),
    ...(picked.effort ? { effort: picked.effort } : {}),
  }
  await runControl(ctx).setProfile(asIssueId(report.id), profileOf(choice))
  return await answer(ctx, report, 'saved-for-start', `its first agent will use ${chosen(choice)}.`)
}

async function changeWhileRunning(
  ctx: AssistantToolContext,
  report: TaskReport,
  session: RunSession,
  choice: ModelChoice,
): Promise<CallToolResult> {
  if (!isRunning(session)) {
    throw new ToolRefusal(
      `The agent of ${report.displayRef} is asleep; it takes another model when it is woken. ${BOTH_WAYS}`,
    )
  }
  const fixed = () =>
    new ToolRefusal(
      `The agent of ${report.displayRef} (${agentName(session.agentKind)}) takes ${choice.model ? 'its model' : 'its effort'} only when it starts. ${BOTH_WAYS}`,
    )
  const wanted = [...(choice.model ? ['model'] : []), ...(choice.effort ? ['effort'] : [])]
  const fields = session.configureFields
  if (fields !== undefined && wanted.some((field) => !fields.includes(field))) throw fixed()
  const changed = await runControl(ctx).configure(asIssueId(report.id), session.id, choice)
  if ('ok' in changed) {
    return changed.effective === 'immediate'
      ? await answer(ctx, report, 'changed', `its agent now uses ${chosen(choice)}.`, session.id)
      : await answer(
          ctx,
          report,
          'from-next-message',
          `its agent uses ${chosen(choice)} from its next message; what it does now ends on the old model.`,
          session.id,
        )
  }
  if (changed.reason === 'unsupported') throw fixed()
  throw new ToolRefusal(
    `The model was not changed: ${literal(changed.detail ?? changed.reason)}. The agent runs as before.`,
  )
}

/** Stop the agent and wake it on the new model, with its conversation. */
async function restartSame(
  ctx: AssistantToolContext,
  report: TaskReport,
  session: RunSession,
  choice: ModelChoice,
  text: string | undefined,
): Promise<CallToolResult> {
  if (!session.resumable) {
    throw new ToolRefusal(
      `The agent of ${report.displayRef} has no conversation to go back to. Use restart "new-agent". Nothing was changed.`,
    )
  }
  await putToSleep(ctx, report, session)
  const woken = await runControl(ctx).wakeOn(
    asIssueId(report.id),
    session.id,
    labelledText(text ?? GO_ON, connectionName(ctx.connection)),
    choice,
  )
  if (!woken.ok) {
    throw new ToolRefusal(
      `The agent sleeps and was not woken on ${chosen(choice)}: ${literal(woken.reason ?? 'it cannot be woken now')}. continue_task wakes it as it was.`,
    )
  }
  const now = await sessionUntil(ctx, session.id, (row) => !row || isWorking(row))
  return await answer(
    ctx,
    report,
    'restarted',
    now && isRunning(now)
      ? `its agent restarted on ${chosen(choice)} with its conversation.`
      : `its agent stopped and is about to wake on ${chosen(choice)} with its conversation. Do not call this again for it.`,
    session.id,
  )
}

/** Put the agent to sleep and let a new one take over the branch and files. */
async function replaceAgent(
  ctx: AssistantToolContext,
  report: TaskReport,
  seat: IssueDeckSession,
  session: RunSession,
  choice: RunChoice,
  text: string | undefined,
): Promise<CallToolResult> {
  const control = runControl(ctx)
  const task = asIssueId(report.id)
  await putToSleep(ctx, report, session)
  // An effort alone keeps the model that ran; adding a session drops one its machine lacks.
  const keeps = !choice.model && seat.model && choice.agent === session.agentKind
  await control.setProfile(task, profileOf(keeps ? { ...choice, model: seat.model } : choice))
  if (seat.coordinator) await control.clearLead(task)
  const fresh = await newAgent(ctx, report, session.id, text)
  return await answer(
    ctx,
    report,
    'new-agent',
    `the earlier agent sleeps and ${startedText(fresh.started)} It uses ${chosen(choice)}.`,
    fresh.started ? fresh.sessionId : undefined,
  )
}

export const RUN_TOOLS: readonly AssistantTool[] = [
  INTERRUPT_TASK_TOOL,
  CONTINUE_TASK_TOOL,
  CHANGE_MODEL_TOOL,
]
