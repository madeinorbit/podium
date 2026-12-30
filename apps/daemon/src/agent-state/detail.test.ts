import { asSessionId, SessionAgentDetail } from '@podium/model'
import { topicKey } from '@podium/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { TopicWatchRegistry } from '../topics/watch-registry'
import { AgentDetails } from './detail'

const id = asSessionId('session-one')
const key = topicKey('session.agentDetail', id)

function fixture() {
  const details = new AgentDetails()
  const watches = new TopicWatchRegistry()
  const seen: SessionAgentDetail[] = []
  details.register(watches, (frame) => {
    expect(frame.key).toBe(key)
    seen.push(SessionAgentDetail.parse(frame.payload))
  })
  const source = details.open(id)
  const call = (n: number) =>
    source.hook({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_use_id: String(n),
      tool_input: { command: `echo  \n ${n}`, content: 'other fields stay out' },
    })
  const read = () => {
    watches.apply(key, true)
    watches.apply(key, false)
    return seen.at(-1)
  }
  return { source, watches, seen, call, read }
}

afterEach(() => {
  vi.useRealTimers()
})

it('50 unwatched calls send nothing, first watch sends now, coalesces to one per second, last unwatch cancels', () => {
  vi.useFakeTimers()
  const { call, seen, watches } = fixture()
  for (let n = 1; n <= 50; n++) call(n)
  expect(seen).toEqual([])
  expect(vi.getTimerCount()).toBe(0)
  watches.apply(key, true)
  watches.apply(key, true)
  expect(seen).toEqual([{ line: 'Bash echo 50', tasks: [] }])
  call(51)
  vi.advanceTimersByTime(999)
  call(52)
  expect(seen).toHaveLength(1)
  vi.advanceTimersByTime(1)
  expect(seen.at(-1)?.line).toBe('Bash echo 52')
  expect(seen).toHaveLength(2)
  call(53)
  vi.advanceTimersByTime(1000)
  expect(seen.at(-1)?.line).toBe('Bash echo 53')
  call(54)
  watches.apply(key, false)
  call(55)
  vi.advanceTimersByTime(5000)
  expect(seen).toHaveLength(3)
  watches.apply(key, true)
  expect(seen.at(-1)?.line).toBe('Bash echo 55')
  call(56)
  watches.reset()
  vi.advanceTimersByTime(5000)
  expect(seen).toHaveLength(4)
})

it('cuts each line to 200 characters and lists at most 20 tasks at the source and wire boundary', () => {
  const { source, read } = fixture()
  const long = 'a'.repeat(500)
  source.tool('1', 'Read', { file_path: long, content: 'never shown' })
  source.replace(
    Array.from({ length: 25 }, (_, i) => ({ id: String(i), title: long, kind: 'command' })),
  )
  const value = read()!
  expect(value.line).toBe('Read ' + 'a'.repeat(194) + '…')
  expect(value.tasks).toHaveLength(20)
  expect(value.tasks[19]?.title).toHaveLength(200)
  expect(SessionAgentDetail.safeParse({ ...value, line: long }).success).toBe(false)
  expect(
    SessionAgentDetail.safeParse({ ...value, tasks: [...value.tasks, value.tasks[0]] }).success,
  ).toBe(false)
})

it('keeps OSC titles and messages apart from parent calls and clears the finished work', () => {
  const { source, call, read } = fixture()
  source.status({ id: '', state: 'working', msg: 'Preparing' })
  expect(read()?.line).toBe('Preparing')
  source.status({ id: '', state: 'working', title: 'Review', msg: 'Preparing' })
  call(1)
  call(2)
  source.hook({ hook_event_name: 'PreToolUse', agent_id: 'a', tool_name: 'Read' })
  expect(read()?.line).toBe('Bash echo 2')
  source.hook({ hook_event_name: 'PostToolUseFailure', tool_use_id: '2' })
  expect(read()?.line).toBe('Bash echo 1')
  source.hook({ hook_event_name: 'PostToolUse', tool_use_id: '1' })
  expect(read()?.line).toBe('Review')
  source.status({ id: 'shell', state: 'working', title: 'Run checks' })
  source.hook({ hook_event_name: 'SubagentStart', agent_id: 'a' })
  source.status({ id: 'a', state: 'working', title: 'Read docs' })
  expect(read()?.tasks).toEqual([
    { id: 'shell', kind: 'command', title: 'Run checks' },
    { id: 'a', kind: 'agent', title: 'Read docs' },
  ])
  source.status({ id: 'a', state: 'clear' })
  source.hook({
    hook_event_name: 'Stop',
    background_tasks: [
      { id: 'shell', type: 'shell', description: 'Run checks' },
      { id: 'a', type: 'subagent', description: 'Read docs' },
    ],
    session_crons: [{ id: 'cron', prompt: 'Check later' }],
  })
  source.status({ id: '', state: 'done' })
  expect(read()).toEqual({
    line: null,
    tasks: [
      { id: 'shell', kind: 'command', title: 'Run checks' },
      { id: 'cron', kind: 'timer', title: 'Check later' },
    ],
  })
  source.status({ id: 'shell', state: 'clear' })
  expect(read()?.tasks.map((t) => t.title)).toEqual(['Check later'])
  source.clear()
  expect(read()).toEqual({ line: null, tasks: [] })
})
