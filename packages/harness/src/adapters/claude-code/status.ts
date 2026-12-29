import { isDeepStrictEqual } from 'node:util'
import { AgentInterview, type AgentState, withTurnTimes } from '@podium/model'
import { isRecord, stringField } from '../shared/json-util.js'

/** The decoded OSC 7501 fields. The harness has no dependency on the PTY scanner. */
export interface StatusRecord {
  id: string // empty for the session
  state: 'idle' | 'working' | 'done' | 'blocked' | 'error' | 'clear'
  kind?: 'permission' | 'question' | 'auth'
  app?: string
  msg?: string
  title?: string
}

export interface StatusReducer {
  status(record: StatusRecord, at: string): AgentState | undefined
  hook(payload: Record<string, unknown>, at: string): AgentState | undefined
  /** The first records are all in: background work the seed counted and none of them names is over. */
  caughtUp(at: string): AgentState | undefined
  readonly reported: boolean
}

type Payload = Record<string, unknown>
type Need = NonNullable<AgentState['need']>
type Waiting = NonNullable<AgentState['waitingOn']>

function clip(text: string, limit: number) {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

// Keep the same card fields and limits as the Claude hook translator. The
// asynchronous translator can read a transcript, so it cannot run here.
function request(payload: Payload): Need | undefined {
  const toolName = stringField(payload, 'tool_name')
  const input = payload.tool_input
  if (toolName === 'ExitPlanMode') return { kind: 'plan' }
  if (toolName === 'AskUserQuestion') {
    const parsed = AgentInterview.safeParse(input)
    if (!parsed.success || !parsed.data.questions.length) return
    const questions = parsed.data.questions.slice(0, 8).map((q) => ({
      ...q,
      question: clip(q.question, 400),
      ...(q.header && { header: clip(q.header, 400) }),
      options: q.options.slice(0, 12).map((o) => ({
        label: clip(o.label, 400),
        ...(o.description && { description: clip(o.description, 400) }),
        ...(o.preview && { preview: clip(o.preview, 4000) }),
      })),
    }))
    return { kind: 'question', summary: questions[0]?.question, interview: { questions } }
  }
  if (payload.hook_event_name !== 'PermissionRequest' || !toolName) return
  const ask: NonNullable<Need['ask']> = { toolName }
  if (isRecord(input)) {
    for (const key of [
      'command',
      'file_path',
      'path',
      'url',
      'pattern',
      'query',
      'notebook_path',
      'prompt',
    ]) {
      const field = stringField(input, key)
      if (!field) continue
      ask.detail = clip(field.replace(/\s+/g, ' ').trim(), 300)
      break
    }
  }
  if (Array.isArray(payload.permission_suggestions) && payload.permission_suggestions.length) {
    ask.canAlwaysAllow = true
  }
  return { kind: 'permission', summary: toolName, ask }
}

function failure(payload: Payload) {
  const name =
    stringField(payload, 'error') ??
    stringField(payload, 'error_type') ??
    stringField(payload, 'errorType') ??
    stringField(payload, 'matcher') ??
    'unknown'
  const detail = stringField(payload, 'last_assistant_message')?.trim().slice(0, 1000)
  return {
    class: name,
    retryable: [
      'rate_limit',
      'overloaded',
      'server_error',
      'max_output_tokens',
      'unknown',
    ].includes(name),
    ...(detail && { detail }),
  }
}

function within(id: string, parent: string) {
  return !parent || id === parent || id.startsWith(`${parent}/`)
}

// Stop supplies the snapshot. OSC adds and removes tasks by the same ID.
// Until the host has replayed the child records the seed has only counts.
function background(seed?: Waiting) {
  const tasks = new Map<string, 'agents' | 'commands'>()
  const subagents = new Set<string>()
  const cleared = new Set<string>()
  let remaining = { agents: 0, commands: 0, timers: 0, ...seed }

  function replace(payload?: Payload) {
    tasks.clear()
    remaining = {
      agents: 0,
      commands: 0,
      timers: Array.isArray(payload?.session_crons) ? payload.session_crons.length : 0,
    }
    if (Array.isArray(payload?.background_tasks)) {
      for (const task of payload.background_tasks) {
        if (!isRecord(task)) continue
        const id = stringField(task, 'id')
        if (id && !cleared.has(id)) tasks.set(id, task.type === 'subagent' ? 'agents' : 'commands')
      }
    }
    cleared.clear()
    if (!payload) subagents.clear()
  }

  function observe({ id, state }: StatusRecord) {
    if (state !== 'working' && state !== 'blocked') {
      cleared.add(id)
      for (const key of tasks.keys()) {
        if (!within(key, id)) continue
        cleared.add(key)
        tasks.delete(key)
      }
      subagents.delete(id)
      return
    }
    cleared.delete(id)
    if (tasks.has(id)) return
    const kind =
      subagents.has(id) || (!remaining.commands && remaining.agents) ? 'agents' : 'commands'
    if (remaining[kind]) remaining[kind]--
    tasks.set(id, kind)
  }

  // Only a seed counts agents or commands without naming them.
  function forgetUnnamed() {
    remaining.agents = 0
    remaining.commands = 0
  }

  function agent(id: string) {
    subagents.add(id)
    if (tasks.has(id)) tasks.set(id, 'agents')
  }

  function counts(): Waiting | undefined {
    const total = { ...remaining }
    for (const kind of tasks.values()) total[kind]++
    return total.agents || total.commands || total.timers ? total : undefined
  }

  return { replace, observe, forgetUnnamed, agent, counts }
}

/** OSC owns the state. Hooks distinguish work left after a turn and fill in
 * its requests. Any delay before publishing an incomplete request belongs to
 * the daemon's send gate, never to the reducer. */
export function createClaudeStatusReducer(seed?: AgentState): StatusReducer {
  const records = new Map<string, StatusRecord>()
  const requests = new Map<string, Need>()
  const tasks = background(seed?.waitingOn)
  let reported = false
  let startup = seed?.state !== 'working'
  let previous = seed
  let turn: 'open' | 'stopped' | 'interrupted' | 'failed' | 'ended' | undefined = seed?.waitingOn
    ? 'stopped'
    : seed?.state === 'working'
      ? 'open'
      : undefined
  let outcome = seed?.outcome
  let error = seed?.error
  let manual = false
  // A manual /compact can begin while the preceding Stop and done are
  // still crossing channels. That earlier done belongs to the real turn.
  let unmatched: 'Stop' | 'done' | undefined

  function need(record: StatusRecord): Need {
    const kind = record.kind ?? 'permission'
    const content = requests.get(record.id)
    if (content?.kind === 'plan' && kind === 'permission') {
      return { kind: 'plan', summary: record.msg ?? content.summary ?? 'plan awaiting approval' }
    }
    if (content && (!record.kind || content.kind === kind)) return content
    // Only startup dialogs and sign-in have no tool content to wait for.
    // Once OSC reports work, even the first tool hook can still be in flight.
    if (record.msg && (kind === 'auth' || (!record.id && startup))) {
      return { kind, summary: record.msg }
    }
    return { kind }
  }

  function read(): Omit<AgentState, 'since'> | undefined {
    const root = records.get('')
    if (root?.state === 'blocked') return { state: 'blocked', need: need(root) }
    for (const record of records.values()) {
      if (record.state === 'blocked') return { state: 'blocked', need: need(record) }
    }
    if (!root) return
    switch (root.state) {
      case 'working': {
        const waitingOn = turn && turn !== 'open' ? tasks.counts() : undefined
        if (!waitingOn) return { state: 'working' }
        return {
          state: 'idle',
          waitingOn,
          ...(turn === 'stopped' && { outcome: 'done' }),
          ...(turn === 'interrupted' && { outcome: 'interrupted' }),
        }
      }
      case 'idle':
      case 'done':
        return { state: 'idle', ...(outcome && { outcome }) }
      case 'error': {
        const detail = root.msg?.trim().slice(0, 1000)
        return { state: 'error', error: { ...(error ?? failure({})), ...(detail && { detail }) } }
      }
    }
  }

  function change(at: string) {
    const reading = read()
    if (!reading) return
    const next = withTurnTimes(previous, {
      ...reading,
      since: previous?.state === reading.state ? previous.since : at,
    })
    if (isDeepStrictEqual(previous, next)) return
    previous = next
    return next
  }

  function status(record: StatusRecord, at: string) {
    const { id, state } = record
    if (!id && state === 'working') startup = false
    if (!reported && !id && state === 'blocked' && seed?.need && !requests.has(id)) {
      requests.set(id, seed.need)
    }
    reported = true
    const last = records.get(id)
    if (isDeepStrictEqual(last, record)) return
    if (state === 'clear') {
      for (const key of records.keys()) if (within(key, id)) records.delete(key)
      for (const key of requests.keys()) if (within(key, id)) requests.delete(key)
    } else {
      if (last?.state === 'blocked' && (state !== 'blocked' || last.kind !== record.kind)) {
        requests.delete(id)
      }
      records.set(id, record)
    }
    if (id) {
      tasks.observe(record)
    } else if (state !== 'working' && state !== 'blocked' && state !== last?.state) {
      if (state === 'done') {
        const compact = manual && unmatched !== 'Stop'
        outcome = compact ? undefined : 'done'
        unmatched = compact || unmatched === 'Stop' ? undefined : 'done'
        if (compact) manual = false
      } else {
        outcome =
          state === 'idle' && (last?.state === 'working' || turn === 'interrupted')
            ? 'interrupted'
            : undefined
        unmatched = undefined
        manual = false
      }
      turn = state === 'clear' ? undefined : 'ended'
      tasks.replace()
      requests.delete('')
    }
    if (!id && last?.state === 'error' && state !== 'error') error = undefined
    return change(at)
  }

  function hook(payload: Payload, at: string) {
    const event = payload.hook_event_name
    const id = stringField(payload, 'agent_id') ?? ''
    if ('agent_id' in payload && !id) return
    if (event === 'SubagentStart' && id) tasks.agent(id)
    if (event === 'PreToolUse' || event === 'PermissionRequest') {
      const content = request(payload)
      if (content) requests.set(id, content)
      else if (records.get(id)?.state !== 'blocked') requests.delete(id)
    } else if (
      (event === 'PostToolUse' || event === 'PostToolUseFailure' || event === 'UserPromptSubmit') &&
      records.get(id)?.state !== 'blocked'
    ) {
      requests.delete(id)
    }

    // SubagentStop still lists the task that is ending. Only a parent's
    // Stop can replace the snapshot, and only parent hooks delimit turns.
    if (id) return change(at)
    switch (event) {
      case 'UserPromptSubmit':
      case 'PermissionRequest':
      case 'PreToolUse':
      case 'PostToolUse':
      case 'PostToolUseFailure':
        startup = false
        turn = 'open'
        manual = false
        error = undefined
        break
      case 'Stop':
        turn = 'stopped'
        tasks.replace(payload)
        unmatched = unmatched === 'done' || tasks.counts() ? undefined : 'Stop'
        break
      case 'StopFailure':
        turn = 'failed'
        error = failure(payload)
        break
      case 'Interrupt':
        turn = 'interrupted'
        if (records.get('')?.state === 'idle') outcome = 'interrupted'
        break
      case 'PreCompact':
      case 'PostCompact':
        if (
          payload.trigger === 'manual' &&
          (event === 'PreCompact' || records.get('')?.state === 'working')
        ) {
          manual = true
        }
        return
      default:
        return
    }
    return change(at)
  }

  return {
    status,
    hook,
    caughtUp(at) {
      tasks.forgetUnnamed()
      return change(at)
    },
    get reported() {
      return reported
    },
  }
}
