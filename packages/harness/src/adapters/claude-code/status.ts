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

/** Only the argument identifying the action. Never serialize a whole tool input. */
export function claudeToolSubject(input: unknown): string | undefined {
  if (!isRecord(input)) return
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
    if (field) return field.replace(/\s+/g, ' ').trim()
  }
}

// Keep the same card fields and limits as the Claude hook translator. The
// asynchronous translator can read a transcript, so it cannot run here.
function request(payload: Payload): Need | undefined {
  const toolName = stringField(payload, 'tool_name')
  const input = payload.tool_input
  if (toolName === 'ExitPlanMode') {
    const plan = isRecord(input) && stringField(input, 'plan')
    return { kind: 'plan', ...(plan && { ask: { toolName, detail: clip(plan, 4000) } }) }
  }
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
  const subject = claudeToolSubject(input)
  if (subject) ask.detail = clip(subject, 300)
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

function active(record?: StatusRecord) {
  return record?.state === 'working' || record?.state === 'blocked'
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

  function observe(record: StatusRecord) {
    const { id } = record
    if (!active(record)) {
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

  /** Drop what has no record of its own. A timer never has one. */
  function keep(named: (id: string) => boolean) {
    for (const id of tasks.keys()) if (!named(id)) tasks.delete(id)
    forgetUnnamed()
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

  return { replace, observe, keep, forgetUnnamed, agent, counts }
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
  // Claude says `working`, then `done` for a local command (/rename, /compact), too. Only a hook of
  // the parent's turn since the last end makes a `done` the end of a turn.
  let proof = seed?.state === 'working' || seed?.state === 'blocked'
  let stopped = false // that proof includes the turn's Stop
  let stopOwed = false // the last turn ended, and its Stop can still come
  let skipped = false // `working` came again before a hook could prove that `done`
  let unproven: { before: AgentState | undefined; at: string } | undefined // the last `done`

  function need(record: StatusRecord): Need {
    const kind = record.kind ?? 'permission'
    const content = requests.get(record.id)
    if (content?.kind === 'plan' && kind === 'permission') {
      return { ...content, summary: record.msg ?? content.summary ?? 'plan awaiting approval' }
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
        const ended = turn === 'stopped' ? 'done' : turn === 'interrupted' ? turn : outcome
        return { state: 'idle', waitingOn, ...(ended && { outcome: ended }) }
      }
      case 'idle':
      case 'done': {
        // Claude ends a turn with `done` even when an earlier command still runs.
        const waitingOn = tasks.counts()
        return { state: 'idle', ...(outcome && { outcome }), ...(waitingOn && { waitingOn }) }
      }
      case 'error': {
        const detail = root.msg?.trim().slice(0, 1000)
        return { state: 'error', error: { ...(error ?? failure({})), ...(detail && { detail }) } }
      }
    }
  }

  /** A turn ended that never showed as working, because its opening hook was lost. */
  function missedTurn(at: string) {
    if (previous?.state !== 'idle') return
    const { waitingOn, outcome: _, ...rest } = previous
    previous = withTurnTimes(previous, { ...rest, state: 'working', since: at })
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

  function forgetProof() {
    proof = false
    stopped = false
    stopOwed = false
    skipped = false
    unproven = undefined
  }

  const named = (id: string) => active(records.get(id))

  /** A hook of the parent's turn. Returns the time of the `done` that it turns into an end. */
  function prove(event: unknown): string | undefined {
    const running = active(records.get(''))
    const stop = event === 'Stop'
    if (stop && stopOwed) {
      // The last turn's own Stop, late. A prompt hook just before it was late as well.
      stopOwed = false
      if (!running) proof = false
      return
    }
    if (event === 'UserPromptSubmit') stopOwed = false // Hooks come in order.
    const late = unproven
    unproven = undefined
    if (late) {
      previous = late.before
      outcome = 'done'
      stopOwed = !stop
      if (stop) return late.at
    }
    // The hooks of the next turn can also come before its `working`.
    proof = true
    stopped = stop
    return late?.at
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
    } else if (state === 'clear') {
      turn = undefined
      outcome = undefined
      forgetProof()
      tasks.replace()
      // Nothing it left running is known any more.
      if (previous?.waitingOn) {
        const { waitingOn: _, ...rest } = previous
        previous = rest
        return rest
      }
    } else if (active(record)) {
      skipped ||= unproven !== undefined
      unproven = undefined
    } else if (!last && seed?.state === 'idle' && state !== 'error' && !proof) {
      // The end that the seed already tells of, seen again.
      turn = 'ended'
    } else if (state !== last?.state) {
      requests.delete('')
      if (state === 'done') {
        if (proof && !last) missedTurn(at)
        outcome = proof ? 'done' : undefined
        const owed = proof && !stopped
        const end = proof ? undefined : { before: previous, at }
        forgetProof()
        stopOwed = owed
        unproven = end
      } else {
        const interrupted = last?.state === 'working' || turn === 'interrupted'
        outcome = state === 'idle' && interrupted ? 'interrupted' : undefined
        forgetProof()
      }
      turn = 'ended'
      // The first record can come before those of its children. `caughtUp` does it then.
      if (last && state !== 'error') tasks.keep(named)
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
      // Some permission hooks omit the plan already supplied by PreToolUse.
      const keepPlan =
        event === 'PermissionRequest' &&
        content?.kind === 'plan' &&
        !content.ask &&
        requests.get(id)?.kind === 'plan'
      if (content) {
        if (!keepPlan) requests.set(id, content)
      } else if (records.get(id)?.state !== 'blocked') requests.delete(id)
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
      case 'PostToolUseFailure': {
        startup = false
        turn = 'open'
        error = undefined
        return change(prove(event) ?? at)
      }
      case 'Stop': {
        const owed = stopOwed
        const end = prove(event) ?? at
        if (!owed && (active(records.get('')) || end !== at)) missedTurn(end)
        turn = 'stopped'
        tasks.replace(payload)
        if (!active(records.get(''))) tasks.keep(named)
        return change(end)
      }
      case 'StopFailure':
        turn = 'failed'
        error = failure(payload)
        break
      case 'Interrupt':
        turn = 'interrupted'
        if (records.get('')?.state === 'idle') outcome = 'interrupted'
        break
      case 'PreCompact':
        // A manual /compact runs between turns: the hooks so far belong to an earlier one. That
        // one's `done` can still be on its way.
        if (payload.trigger === 'manual' && (!stopped || skipped)) forgetProof()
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
      if (active(records.get(''))) tasks.forgetUnnamed()
      else tasks.keep(named)
      return change(at)
    },
    get reported() {
      return reported
    },
  }
}
