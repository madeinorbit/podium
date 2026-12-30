/**
 * TELL A BOT ABOUT ITS TASK: THE HANDLER (POD-9406).
 *
 * EVERYTHING IS READ AGAIN, a few seconds after the change and before every try: alerts are still
 * on, the connection may act (live, not paused, its member active), the task is one it started and
 * in a project it may use (the guard, through `get`), and the agent's state is still an alert.
 * Whatever no longer holds ends the job without a word.
 *
 * A TURN THE PERSON STARTED OR STEERED IN PODIUM IS NOT TOLD, when the newest message handed to
 * the agent says so. An answer the person clicked leaves no message, so the turn after it is told.
 *
 * AT MOST ONCE. Before each try a receipt is committed under the event's id and the try's number.
 * A process that dies during the POST finds it and does not send again: the receiver may start a
 * second run for a repeat. Only an outcome that surely did not arrive schedules another try
 * (`notify-send.ts`), under the next number.
 *
 * REPEATED FAILURES SWITCH IT OFF ({@link FAILURES_MAX} in a row, or a 410), and Settings says why.
 */
import {
  type AgentState,
  type AssistantConnectionId,
  agentStateOfRecord,
  asAssistantConnectionId,
  asMutationId,
  asSessionId,
  isIssueClosed,
  messageWaiting,
  type SessionId,
  sessionStanding,
} from '@podium/model'
import { TRPCError } from '@trpc/server'
import type { ApiServices } from '../../api-services'
import { clientRefusalCode } from '../../client-refusal'
import { spawnPromptMessageId } from '../../message-ids'
import type { SessionStore } from '../../store'
import type { SessionRow } from '../../store/types'
import { assistantReads } from '../assistant-mcp/reads'
import { assistantRunReads } from '../assistant-mcp/run-control'
import { asksOf, issueUrl, quoted, readTask, taskState } from '../assistant-mcp/task-tools'
import type { AssistantToolContext } from '../assistant-mcp/tools'
import { answerOf, shownText } from '../assistant-mcp/turns'
import { type JobKinds, type JobRunContext, jobKinds } from '../jobs/kinds'
import { sessionNowOf, stateOfSession } from '../live-readings/session-now'
import { type Alert, alertBody, alertEventId, alertOf, testBody } from './notify-event'
import { type AssistantAlertParts, assistantAlertParts } from './notify-parts'
import { ASSISTANT_ALERT, type AssistantAlertPayload, scheduleAlertRetry } from './notify-refs'
import { type SendOutcome, sendAlert } from './notify-send'
import type { ResolvedConnection } from './service'
import { seatState, turnOf } from './turn'

export const FAILURES_MAX = 5
/** The waits before the tries after the first. */
const RETRY_MS = [15_000, 60_000, 5 * 60_000, 30 * 60_000]
const ANSWER_MAX = 2_000
const QUESTION_MAX = 1_000
/** A message this long before a turn's start may have started it: two machines' clocks. */
const CLOCK_SLACK_MS = 2 * 60_000

type Ctx = JobRunContext<AssistantAlertPayload>

interface Work {
  readonly ctx: Ctx
  readonly store: SessionStore
  readonly services: ApiServices
  readonly parts: AssistantAlertParts
}

/** The person themselves wrote what started this turn, or wrote into it. */
async function byThePerson(
  store: SessionStore,
  row: SessionRow,
  turn: string | undefined,
): Promise<boolean> {
  if (turn === undefined) return false
  const message = await store.messages.newestHandedTo(row.id)
  if (!message || message.fromKind !== 'operator' || message.delegationRef) return false
  // The task's own first prompt is recorded as its owner's, whoever started the task.
  if (message.id === spawnPromptMessageId(row.id)) return false
  const at = Date.parse(message.deliveredAt ?? message.createdAt)
  return at >= Date.parse(turn) - CLOCK_SLACK_MS
}

async function toolContext(
  { ctx, store, services, parts }: Work,
  { principal, connection }: Extract<ResolvedConnection, { ok: true }>,
): Promise<AssistantToolContext> {
  return {
    principal,
    connection,
    issueCommand: async (proc, input) =>
      await services.issueCommands.dispatch(
        { capability: principal.capability, principal },
        'issues',
        proc,
        input,
        'mcp',
      ),
    noteTask: () => undefined,
    noteSteering: () => undefined,
    origin: await parts.workspaceAppUrl(store.workspaceId),
    reads: assistantReads({ store, services }, principal),
    runs: assistantRunReads(store),
    services,
    signal: ctx.signal,
    now: Date.now,
  }
}

const capped = (text: string | undefined, max: number): string | undefined => {
  const flat = text?.trim()
  if (!flat) return undefined
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** What the POST says, or `undefined` when there is nothing to tell any more. */
async function bodyOf(
  tool: AssistantToolContext,
  row: SessionRow,
  state: AgentState | undefined,
  alert: Alert,
  id: string,
): Promise<{ body: Record<string, unknown>; task: string } | undefined> {
  const report = await readTask(tool, String(row.issueId))
  if (isIssueClosed(report) && alert.kind !== 'finished') return undefined
  const { node, word } = await taskState(tool, report.id)
  const ask = (await asksOf(tool, report, node)).find((each) => each.sessionId === row.id)
  // An offer or a question flagged on the task is an ask too, though the turn ended normally.
  const kind = alert.kind === 'finished' && ask ? 'needs-answer' : alert.kind
  const shown = await shownText(tool)
  const said = ask?.agentText.question ?? ask?.agentText.message
  const question =
    (typeof said === 'string' ? said : undefined) ??
    state?.need?.interview?.questions[0]?.question ??
    state?.need?.summary
  // The task is its own, so it may read what the agent said there (turn.ts).
  const answer =
    kind === 'finished'
      ? await answerOf(
          tool,
          turnOf({
            sessionId: row.id,
            // The deck already read the link, messages and pending interactions.
            word:
              node.sessions.find((seat) => seat.sessionId === row.id)?.word ??
              sessionStanding({
                ...row,
                agentState: agentStateOfRecord(row.agentState),
                machineOnline: undefined,
                messageWaiting: messageWaiting(row),
              }).word,
            status: row.status,
            agentState: state,
            quote: seatState(row.agentState).quote,
          }),
          shown,
          ANSWER_MAX,
        )
      : undefined
  const agentText =
    kind === 'needs-answer'
      ? { question: capped(question && shown(question), QUESTION_MAX) }
      : kind === 'finished'
        ? { answer: answer?.agentText.text }
        : {}
  const task = report.displayRef
  return {
    task,
    body: alertBody({
      id,
      at: new Date().toISOString(),
      kind,
      task,
      title: report.title,
      quotedTitle: quoted(report.title, 120),
      url: issueUrl(tool, task),
      status: word,
      ...(Object.values(agentText).some(Boolean) ? { agentText } : {}),
    }),
  }
}

/** Keep the outcome for Settings; true when it was the failure that switched alerts off. */
async function note(
  store: SessionStore,
  connection: AssistantConnectionId,
  url: string,
  outcome: SendOutcome,
  more: { readonly task?: string; readonly again: boolean },
): Promise<void> {
  const { on, settings } = await store.assistantAlerts.get(connection)
  // The person changed the address meanwhile: this says nothing of the new one.
  if (!settings || settings.url !== url) return
  const ok = outcome.kind === 'delivered'
  const failures = ok ? 0 : more.again ? settings.failures : settings.failures + 1
  const stop =
    on && !ok && !more.again && (failures >= FAILURES_MAX || ('gone' in outcome && outcome.gone))
  await store.assistantAlerts.save(connection, {
    on: on && !stop,
    settings: {
      ...settings,
      failures,
      stopped: stop
        ? failures >= FAILURES_MAX
          ? `Switched off after ${FAILURES_MAX} failed deliveries in a row.`
          : 'Switched off: the address no longer exists.'
        : settings.stopped,
      last: {
        at: new Date().toISOString(),
        ok,
        result: more.again ? `${outcome.result} Podium tries again.` : outcome.result,
        ...(more.task ? { task: more.task } : {}),
      },
    },
  })
}

/** The stored key, or why there is none to send with. */
async function keyFor(
  store: SessionStore,
  connection: AssistantConnectionId,
  keyed: boolean,
): Promise<{ key: string | undefined } | { failed: SendOutcome }> {
  if (!keyed) return { key: undefined }
  const key = await store.secrets.assistantAlertKey(connection)
  return key === undefined
    ? { failed: { kind: 'failed', result: 'The key is no longer stored. Enter it again.' } }
    : { key }
}

async function runTest(work: Work, test: string, id: string): Promise<'done' | undefined> {
  const { ctx, store, services, parts } = work
  const connection = asAssistantConnectionId(test)
  const { settings } = await store.assistantAlerts.get(connection)
  if (!settings) return 'done'
  const { url, keyed } = settings
  const resolved = await services.assistantConnections.resolvePrincipal(connection)
  let outcome: SendOutcome
  if (!resolved.ok) {
    if (resolved.reason === 'revoked') return 'done'
    outcome = { kind: 'failed', result: `Not sent. ${resolved.message}` }
  } else {
    const key = await keyFor(store, connection, keyed)
    const page = await parts.workspaceAppUrl(store.workspaceId)
    const receipt = asMutationId(`assistant-alert:${id}`)
    const first = await services.mutations.apply(receipt, ASSISTANT_ALERT.kind, () => null)
    if (first.outcome === 'replayed') return 'done'
    const body = testBody(id, new Date().toISOString(), page)
    outcome =
      'failed' in key
        ? key.failed
        : await sendAlert({ url, key: key.key, id, body, signal: ctx.signal }, parts)
  }
  // A test never switches anything off: the person is looking.
  return await ctx.commit(async () => {
    const now = await store.assistantAlerts.get(connection)
    if (now.settings?.url !== url) return
    const ok = outcome.kind === 'delivered'
    const last = { at: new Date().toISOString(), ok, result: outcome.result }
    await store.assistantAlerts.save(connection, {
      on: now.on,
      settings: { ...now.settings, last, ...(ok ? { failures: 0 } : {}) },
    })
  }, 'done')
}

async function runAlert(
  work: Work,
  sessionId: SessionId,
  tries: number,
): Promise<'done' | undefined> {
  const { ctx, store, services, parts } = work
  const wanted = await store.assistantAlerts.wantedFor(sessionId)
  const row = await store.sessions.getSession(sessionId)
  if (!wanted || !row || row.deletedAt || row.issueId !== wanted.issueId) return 'done'
  const state = stateOfSession(row, (await sessionNowOf(store, sessionId))?.state)
  const alert = alertOf({ ...row, agentState: state })
  if (alert === undefined || (await byThePerson(store, row, state?.turnStartedAt))) return 'done'
  const { connectionId } = wanted
  const { settings } = await store.assistantAlerts.get(connectionId)
  if (!settings) return 'done'
  const resolved = await services.assistantConnections.resolvePrincipal(connectionId)
  if (!resolved.ok) return 'done'
  const id = alertEventId(connectionId, sessionId, alert)
  const told = await bodyOf(await toolContext(work, resolved), row, state, alert, id).catch(
    (error: unknown) => {
      // Out of reach by now: a project taken off the list, a task deleted.
      if (error instanceof TRPCError && error.code !== 'INTERNAL_SERVER_ERROR') return undefined
      if (clientRefusalCode(error) !== undefined) return undefined
      throw error
    },
  )
  if (!told) return 'done'
  const { url, keyed } = settings
  const key = await keyFor(store, connectionId, keyed)
  const receipt = asMutationId(`assistant-alert:${id}:${tries}`)
  const first = await services.mutations.apply(receipt, ASSISTANT_ALERT.kind, () => null)
  if (first.outcome === 'replayed') return 'done'
  const outcome =
    'failed' in key
      ? key.failed
      : await sendAlert({ url, key: key.key, id, body: told.body, signal: ctx.signal }, parts)
  const wait = RETRY_MS[tries]
  const again = outcome.kind === 'not-arrived' && wait !== undefined
  return await ctx.commit(async () => {
    await note(store, connectionId, url, outcome, { task: told.task, again })
    if (outcome.kind === 'not-arrived' && wait !== undefined)
      await scheduleAlertRetry(store, sessionId, tries + 1, Math.max(wait, outcome.afterMs ?? 0))
  }, 'done')
}

export function defineAssistantAlertJob(registry: JobKinds = jobKinds) {
  return registry.define({
    ...ASSISTANT_ALERT,
    maxItems: 1,
    atLimit: 'drop',
    // A POST cannot be called back: a stopping process lets no other repeat it.
    keepHoldAtStop: true,
    run: async (ctx) => {
      const { store } = ctx
      const services = await ctx.services?.()
      if (store === undefined || services === undefined)
        throw new Error(`${ctx.kind} runs where a workspace's api services are`)
      const parts = assistantAlertParts(ctx.database)
      if (!parts) return 'done'
      const work = { ctx, store, services, parts }
      return 'test' in ctx.payload
        ? await runTest(work, ctx.payload.test, ctx.payload.id)
        : await runAlert(work, asSessionId(ctx.key), ctx.payload.tries)
    },
  })
}

export const ASSISTANT_ALERT_JOB = defineAssistantAlertJob()
