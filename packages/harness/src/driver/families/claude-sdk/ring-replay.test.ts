import { describe, expect, it } from 'vitest'
import type { EngineAttachment } from '../engine-supervision.js'
import { replayRing, turnInPast, worksBeyondTurn } from './ring-replay.js'

const A = '0190f2a4-7c1e-7d3a-9b5e-2f6c8d4a1e70'
const B = '0190f2a4-7c1e-7d3a-9b5e-2f6c8d4a1e71'
const life = (uuid: string, state: string) =>
  JSON.stringify({ type: 'command_lifecycle', command_uuid: uuid.toUpperCase(), state })
const result = (text = 'done') =>
  JSON.stringify({ type: 'result', subtype: 'success', result: text })

describe('where a turn stood when no daemon was attached (POD-9262)', () => {
  it('runs until a result with nothing held', () => {
    const start = [life(A, 'queued'), life(A, 'started')]
    expect(turnInPast(start, A)).toEqual({ queued: [], unanswered: [] })
    expect(turnInPast([...start, result()], A)).toEqual({
      result: result(),
      queued: [],
      unanswered: [],
    })
  })

  it('ends with a result even when the CLI never said its line had started', () => {
    const queued = [result('old'), life(A, 'queued')]
    expect(turnInPast(queued, A)).toEqual({ queued: [], unanswered: [] })
    expect(turnInPast([...queued, result()], A)).toEqual({
      result: result(),
      queued: [],
      unanswered: [],
    })
  })

  it('goes on past a result the CLI follows with a held line', () => {
    const held = [life(A, 'queued'), life(A, 'started'), life(B, 'queued'), result('one')]
    expect(turnInPast(held, A)).toEqual({ queued: [B], unanswered: [] })
    expect(turnInPast([...held, life(B, 'started')], A)).toEqual({ queued: [], unanswered: [] })
    expect(turnInPast([...held, life(B, 'started'), result('two')], A)).toEqual({
      result: result('two'),
      queued: [],
      unanswered: [],
    })
  })

  it('is not ended by the turn before it, nor by words in a transcript', () => {
    const quoted = JSON.stringify({ type: 'user', message: { content: result() } })
    expect(turnInPast([result('old'), life(A, 'queued'), life(A, 'started'), quoted], A)).toEqual({
      queued: [],
      unanswered: [],
    })
  })

  it('names the requests nobody has answered', () => {
    const ask = (id: string, tool = id) =>
      JSON.stringify({ type: 'control_request', request_id: id, request: { tool_use_id: tool } })
    const echo = JSON.stringify({ type: 'control_response', response: { request_id: 'echoed' } })
    const withdrawn = JSON.stringify({ type: 'control_cancel_request', request_id: 'withdrawn' })
    const returned = JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1' }] },
    })
    const past = [
      ask('echoed'),
      ask('withdrawn'),
      ask('returned', 'tool-1'),
      ask('open'),
      echo,
      withdrawn,
      returned,
    ]
    expect(turnInPast(past, A).unanswered).toEqual([ask('open')])
  })

  it('reads a ring that begins in the middle of a line', () => {
    expect(turnInPast(['ult","subtype":"result"}', result()], A)).toEqual({
      result: result(),
      queued: [],
      unanswered: [],
    })
  })
})

describe('reading a ring', () => {
  it('splits the past from what follows at the attach, whatever the chunks', async () => {
    let emit!: (seq: bigint, data: Buffer) => void
    const replay = replayRing({
      connection: {
        onData: (cb: typeof emit) => {
          emit = cb
          return () => {}
        },
      },
    } as unknown as EngineAttachment)
    const bytes = Buffer.from('öne\ntwo\nthrée\nfour\n')
    const attach = 11n // in the middle of the third line
    const past = replay.past(attach)
    for (let at = 0; at < bytes.length; at += 3) {
      emit(BigInt(at), bytes.subarray(at, at + 3))
    }
    expect(await past).toEqual(['öne', 'two'])
    const live: string[] = []
    replay.onLine((line) => live.push(line))
    expect(live).toEqual([])
    replay.start(['first'])
    expect(live).toEqual(['first', 'thrée', 'four'])
    emit(BigInt(bytes.length), Buffer.from('five\n'))
    expect(live.at(-1)).toBe('five')
  })

  it('an empty ring has no past', async () => {
    const replay = replayRing({
      connection: { onData: () => () => {} },
    } as unknown as EngineAttachment)
    expect(await replay.past(0n)).toEqual([])
  })
})

describe('work that goes on after a turn ended (POD-9322)', () => {
  const line = (value: object) => JSON.stringify(value)
  const init = line({ type: 'system', subtype: 'init' })
  const says = line({ type: 'assistant', message: {} })
  const tasks = (...ids: string[]) =>
    line({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: ids.map((task_id) => ({ task_id, task_type: 'local_bash' })),
    })
  const works = (...lines: string[]) => worksBeyondTurn(Buffer.from(`${lines.join('\n')}\n`))

  it('is none once the result ended a turn that left nothing running', () => {
    expect(works(init, says, result())).toBe(false)
    expect(works()).toBe(false)
  })

  it('is a background task its last list still names', () => {
    expect(works(init, tasks('a'), says, result())).toBe(true)
    expect(works(init, tasks('a', 'b'), says, result(), tasks('b'))).toBe(true)
  })

  it('is the run the CLI starts itself when a task ends, until its result', () => {
    const ended = [init, tasks('a'), says, result(), tasks()]
    expect(works(...ended, init)).toBe(true)
    expect(works(...ended, init, says)).toBe(true)
    expect(works(...ended, init, says, result())).toBe(false)
  })

  it('reads a ring that begins in the middle of a line, and lines the CLI did not write', () => {
    expect(works('nd":"tail"}', 'a "result" that is not JSON', says, result())).toBe(false)
  })

  it('does not take a subagent message for a run of its own', () => {
    const sub = line({ type: 'assistant', parent_tool_use_id: 'tool-1', message: {} })
    expect(works(init, tasks('a'), result(), sub, tasks())).toBe(false)
  })
})
