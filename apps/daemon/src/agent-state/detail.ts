import { isDeepStrictEqual } from 'node:util'
import { claudeToolSubject } from '@podium/harness'
import { hookEventName, hookString } from '@podium/harness/adapters/shared/hook-fields'
import {
  AGENT_DETAIL_LENGTH,
  AGENT_DETAIL_TASKS,
  type SessionAgentDetail,
  type SessionId,
} from '@podium/model'
import type { StatusRecord } from '@podium/process/screen'
import { TOPIC_KINDS, type TopicPublishMessage, topicKey } from '@podium/protocol'
import type { TopicWatchRegistry } from '../topics/watch-registry'

const kind = 'session.agentDetail'
const interval = TOPIC_KINDS[kind].minIntervalMs
const empty: SessionAgentDetail = { line: null, tasks: [] }
type Task = SessionAgentDetail['tasks'][number]

function text(value: string) {
  const line = value.replace(/[\s\p{Cc}]+/gu, ' ').trim()
  return line.length > AGENT_DETAIL_LENGTH ? line.slice(0, AGENT_DETAIL_LENGTH - 1) + '…' : line
}

/** Session content, never a state report or checkpoint. An observer owns its current reading,
 * even with no audience. Only a watch holds a send callback, a previous send and a timer. */
export class AgentDetails {
  private readonly current = new Map<string, SessionAgentDetail>()
  private readonly watchers = new Map<string, () => void>()

  register(watches: TopicWatchRegistry, send: (frame: TopicPublishMessage) => void) {
    watches.register(kind, (id) => {
      const key = topicKey(kind, id)
      let last: SessionAgentDetail | undefined
      let next = 0
      let timer: ReturnType<typeof setTimeout> | undefined
      const publish = () => {
        if (timer !== undefined) return
        const payload = this.current.get(id) ?? empty
        if (isDeepStrictEqual(last, payload)) return
        const now = performance.now()
        if (now < next) {
          timer = setTimeout(
            () => {
              timer = undefined
              publish()
            },
            Math.ceil(next - now),
          )
          timer.unref?.()
          return
        }
        next = now + interval
        last = payload
        send({ type: 'topicPublish', key, payload })
      }
      publish()
      this.watchers.set(id, publish)
      return () => {
        if (timer !== undefined) clearTimeout(timer)
        this.watchers.delete(id)
      }
    })
  }

  open(sessionId: SessionId) {
    // Only the bounded subject of each in-flight call. A parallel call may finish first.
    const calls = new Map<string, string>()
    const agents = new Set<string>()
    // OSC can clear a child before the Stop hook's earlier task snapshot arrives.
    const cleared = new Set<string>()
    let statusLine: string | null = null
    let tasks: Task[] = []
    const update = () => {
      const line = [...calls.values()].at(-1) ?? statusLine
      if (line || tasks.length) this.current.set(sessionId, { line, tasks })
      else this.current.delete(sessionId)
      this.watchers.get(sessionId)?.()
    }
    function tool(id: string, name: string, input: unknown) {
      const subject = claudeToolSubject(input)
      calls.delete(id)
      const oldest = calls.keys().next()
      if (calls.size >= AGENT_DETAIL_TASKS && !oldest.done) calls.delete(oldest.value)
      calls.set(id, text(subject ? name + ' ' + subject : name))
      update()
    }
    function finished(id?: string) {
      if (id) calls.delete(id)
      else calls.clear()
      update()
    }
    function clear() {
      agents.clear()
      cleared.clear()
      statusLine = null
      tasks = []
      finished()
    }
    function replace(list: Task[]) {
      tasks = list.slice(0, AGENT_DETAIL_TASKS).map(({ id, title, kind }) => ({
        id: id.slice(0, AGENT_DETAIL_LENGTH),
        title: text(title),
        kind,
      }))
      update()
    }
    function status(record: StatusRecord) {
      const { id, state } = record
      const active = state === 'working' || state === 'blocked'
      const title = text(record.title || record.msg || '')
      if (!id) {
        if (state === 'clear') return clear()
        if (!active) calls.clear()
        statusLine = active && title ? title : null
      } else if (active) {
        cleared.delete(id)
        const task = tasks.find((t) => t.id === id)
        if (task && title) tasks = tasks.map((t) => (t === task ? { ...t, title } : t))
        else if (
          !task &&
          title &&
          tasks.length < AGENT_DETAIL_TASKS &&
          id.length <= AGENT_DETAIL_LENGTH
        )
          tasks = [...tasks, { id, title, kind: agents.has(id) ? 'agent' : 'command' }]
      } else {
        if (cleared.size < AGENT_DETAIL_TASKS) cleared.add(id)
        agents.delete(id)
        tasks = tasks.filter((t) => t.id !== id && !t.id.startsWith(id + '/'))
      }
      update()
    }
    function hook(payload: Record<string, unknown>) {
      const event = hookEventName(payload)
      const child = hookString(payload, 'agent_id', 'agentId')
      if (child) {
        if (event === 'SubagentStart') {
          if (agents.size < AGENT_DETAIL_TASKS) agents.add(child)
          tasks = tasks.map((t) => (t.id === child ? { ...t, kind: 'agent' } : t))
          update()
        }
        return
      }
      const id = hookString(payload, 'tool_use_id', 'toolUseId')
      switch (event) {
        case 'PreToolUse': {
          const name = hookString(payload, 'tool_name', 'toolName')
          if (name) tool(id ?? '', name, payload.tool_input ?? payload.toolInput)
          break
        }
        case 'PostToolUse':
        case 'PostToolUseFailure':
          finished(id)
          break
        case 'Stop': {
          const list: Task[] = []
          for (const task of Array.isArray(payload.background_tasks)
            ? payload.background_tasks
            : []) {
            const id = hookString(task, 'id', 'id')
            const title =
              hookString(task, 'description', 'command') ?? tasks.find((t) => t.id === id)?.title
            if (id && title && !cleared.has(id))
              list.push({ id, title, kind: task.type === 'subagent' ? 'agent' : 'command' })
          }
          for (const timer of Array.isArray(payload.session_crons) ? payload.session_crons : []) {
            const id = hookString(timer, 'id', 'id')
            const title = hookString(timer, 'description', 'prompt')
            if (id && title) list.push({ id, title, kind: 'timer' })
          }
          calls.clear()
          cleared.clear()
          statusLine = null
          replace(list)
          break
        }
        case 'StopFailure':
        case 'Interrupt':
        case 'UserPromptSubmit':
          statusLine = null
          finished()
          break
      }
    }
    return { status, hook, tool, finished, replace, clear }
  }
}
