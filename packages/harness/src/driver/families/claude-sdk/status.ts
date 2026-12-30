import { isDeepStrictEqual } from 'node:util'
import { type AgentState, withTurnTimes } from '@podium/model'
import { isRecord, stringField } from '../../../adapters/shared/json-util.js'
import {
  classifyClaudeSdkFailure,
  formatClaudeSdkResultFailure,
  redactClaudeSdkFailureDetail,
} from './classify.js'

type Need = NonNullable<AgentState['need']>
type Run = 'running' | 'requires_action' | 'idle'
/** How a run ended. Neither field: a local command such as /compact, which is no turn. */
type End = Pick<AgentState, 'outcome' | 'error'>

/** What the reducer needs besides the last state to go on in the next daemon. */
export interface ClaudeSdkStatusMemory {
  /** Absent: not known since the connection to Claude was lost. */
  run?: Run
  tasks: { agents: number; commands: number }
  end?: End
}

export interface ClaudeSdkStatusReducer {
  /** One line of Claude's output. `undefined`: no change. */
  line(line: Record<string, unknown>, at: string): AgentState | undefined
  /** The request a person has to answer now; `undefined` once none is open. */
  request(need: Need | undefined, at: string): AgentState | undefined
  /**
   * Go on after a gap. `past` is all the host still has of Claude's output, `unseen` the part no
   * daemon has handled, or `undefined` when some of that is lost. Answers `undefined` when this
   * Claude never reported a state.
   */
  restore(
    past: readonly string[],
    unseen: readonly string[] | undefined,
    at: string,
  ): AgentState | undefined
  /** Claude ended, and its background work with it. `failure` is what a turn it cut off says. */
  ended(how: { failure?: string; interrupted?: boolean }, at: string): AgentState | undefined
  /** Claude may run on, but can no longer be heard. */
  lost(failure: string | undefined, at: string): AgentState | undefined
  readonly memory: ClaudeSdkStatusMemory
}

const RUNS: readonly unknown[] = ['running', 'requires_action', 'idle']
const AGENTS: readonly unknown[] = ['local_agent', 'remote_agent']

function count(list: unknown) {
  const tasks = { agents: 0, commands: 0 }
  for (const task of Array.isArray(list) ? list : []) {
    // Claude's own housekeeping, which never wakes it.
    if (!isRecord(task) || task.ambient === true) continue
    tasks[AGENTS.includes(task.task_type) ? 'agents' : 'commands']++
  }
  return tasks
}

function failed(detail: string): End {
  const { errorClass, retryable } = classifyClaudeSdkFailure(detail)
  return { error: { class: errorClass, retryable, detail: redactClaudeSdkFailureDetail(detail) } }
}

function endOf(line: Record<string, unknown>): End {
  if (stringField(line, 'terminal_reason')?.startsWith('aborted')) return { outcome: 'interrupted' }
  // An API error can come as a "success" that is an error, with the message as its result.
  if (line.subtype !== 'success') return failed(formatClaudeSdkResultFailure(line))
  if (line.is_error === true) {
    const end = failed(stringField(line, 'result') ?? 'claude turn failed')
    // The provider's own fault passes by itself.
    if (end.error && Number(line.api_error_status) >= 500) end.error.retryable = true
    return end
  }
  return line.num_turns === 0 ? {} : { outcome: 'done' }
}

/**
 * THE STATE OF A CLAUDE BEHIND THE SDK, FROM CLAUDE'S OWN MESSAGES (POD-9459).
 *
 * `session_state_changed` says whether Claude runs, `background_tasks_changed` lists what it left
 * running, and `result` tells how a run ended, before or after its `idle`. This knows nothing of
 * the driver's turns: a run that Claude starts itself when a command ends is one like any other.
 *
 * When a command ends, Claude reports the empty list a moment before it runs again. The bare idle
 * between the two is passed on here. The daemon's send gate holds it back.
 */
export function createClaudeSdkStatusReducer(
  seed?: AgentState,
  memory?: ClaudeSdkStatusMemory,
): ClaudeSdkStatusReducer {
  let previous = seed
  let need = seed?.need
  let run = memory?.run
  let tasks = memory?.tasks ?? count([])
  let end = memory?.end
  let reported = false

  function read(): Omit<AgentState, 'since'> | undefined {
    switch (run) {
      case 'running':
        return { state: 'working' }
      case 'requires_action':
        return { state: 'blocked', need: need ?? { kind: 'permission' } }
      case 'idle': {
        const left = tasks.agents || tasks.commands ? { waitingOn: { ...tasks, timers: 0 } } : {}
        if (end?.error) return { state: 'error', error: end.error, ...left }
        return { state: 'idle', ...(end?.outcome && { outcome: end.outcome }), ...left }
      }
    }
  }

  function set(reading: Omit<AgentState, 'since'>, at: string) {
    const since = previous?.state === reading.state ? previous.since : at
    const next = withTurnTimes(previous, { ...reading, since })
    if (reported && isDeepStrictEqual(previous, next)) return
    reported = true
    previous = next
    return next
  }

  function change(at: string) {
    const reading = read()
    return reading && set(reading, at)
  }

  /** Take in one line. Returns the time of the change it can make, if it can make one. */
  function absorb(line: Record<string, unknown>, now: string): string | undefined {
    if (line.parent_tool_use_id) return // a subagent's
    const at = stringField(line, 'written_at') ?? now
    if (line.type === 'result') {
      if (run !== 'idle') {
        end = endOf(line)
        return
      }
      if (end) return // seen already
      end = endOf(line)
      // `idle` came first and could not say how the run ended. It ended then, not now.
      if (previous?.state !== 'idle') return at
      const { outcome: _, waitingOn: __, ...rest } = previous
      previous = { ...rest, state: 'working' }
      return previous.since
    }
    if (line.type !== 'system') return
    if (line.subtype === 'background_tasks_changed') {
      tasks = count(line.tasks)
      return at
    }
    if (line.subtype === 'session_state_changed' && RUNS.includes(line.state)) {
      run = line.state as Run
      if (run === 'running') end = undefined
      if (run !== 'requires_action') need = undefined
      return at
    }
  }

  const unknown = (at: string) => {
    run = undefined
    return set({ state: 'unknown' }, at)
  }

  return {
    line(line, now) {
      const at = absorb(line, now)
      return at ? change(at) : undefined
    },
    request(next, at) {
      // An answered request stays until Claude says that it goes on.
      if (next || run !== 'requires_action') need = next
      return next && run === 'requires_action' ? change(at) : undefined
    },
    restore(past, unseen, now) {
      const exact = unseen !== undefined && run !== undefined
      const heard = memory !== undefined || reported
      let listed = exact
      if (!exact) {
        run = undefined
        end = undefined
      }
      reported = false
      const known = previous?.since ?? ''
      let last = now
      for (const text of exact ? unseen : past) {
        if (!/"(session_state_changed|background_tasks_changed|result)"/.test(text)) continue
        let line: unknown
        try {
          line = JSON.parse(text)
        } catch {
          continue // The buffer begins in the middle of this line.
        }
        if (!isRecord(line)) continue
        if (line.subtype === 'background_tasks_changed') listed = true
        const at = absorb(line, last)
        if (!at) continue
        last = at
        // The state from before the gap has the earlier ones in it.
        if (at > known || line.type === 'result') change(at)
      }
      reported = false
      if (!run) return heard ? unknown(now) : undefined
      return run === 'idle' && !listed ? unknown(now) : change(last)
    },
    ended({ failure, interrupted }, at) {
      if (run === 'running' || run === 'requires_action') {
        end = interrupted ? { outcome: 'interrupted' } : failure ? failed(failure) : {}
      } else if (!run) end = {}
      run = 'idle'
      need = undefined
      tasks = count([])
      return change(at)
    },
    lost(failure, at) {
      if (!failure || (run !== 'running' && run !== 'requires_action')) return unknown(at)
      run = 'idle'
      need = undefined
      end = failed(failure)
      return change(at)
    },
    get memory() {
      return { ...(run && { run }), tasks, ...(end && { end }) }
    },
  }
}
