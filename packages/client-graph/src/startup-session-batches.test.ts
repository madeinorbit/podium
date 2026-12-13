import { expect, it, vi } from 'vitest'
import { createWorklistPool } from './create'
import * as answers from './query-result'
import { fixedLocals } from './shared/locals-source'
import { createSessionQuestions } from './shared/session-questions'
import type { RowRecord, RowSource } from './shared/source'

const stamp = '2026-10-03T12:00:00Z'
const session = (at: number): RowRecord => ({
  kind: 'session',
  id: `startup-session-${at}`,
  value: {
    sessionId: `startup-session-${at}`,
    agentKind: 'codex',
    status: 'live',
    cwd: '/synthetic/deep/path/worktree/child',
    createdAt: stamp,
    lastActiveAt: new Date(Date.parse(stamp) + at * 1000).toISOString(),
  },
})

it.each([
  false,
  true,
])('keeps scalar session questions correct during bounded bootstrap without persistent activity writes (retire: %s)', async (retire) => {
  const rows: RowRecord[] = [
    {
      kind: 'issue',
      id: 'root',
      value: { id: 'root', title: 'Root', seq: 1, stage: 'in_progress' } as never,
    },
    ...Array.from({ length: 256 }, (_, at) => session(at)),
  ]
  const source: RowSource = {
    snapshot: (kind) => rows.filter((row) => row.kind === kind),
    row: (kind, id) => rows.find((row) => row.kind === kind && row.id === id)?.value,
    bootstrapRows: () => rows,
    subscribe: () => () => {},
  }
  let writes = 0
  const original = answers.createKeyedAnswer
  const spy = vi.spyOn(answers, 'createKeyedAnswer').mockImplementation(((
    ...args: Parameters<typeof original>
  ) => {
    const answer = original(...args)
    const set = answer.set.bind(answer)
    answer.set = (id, order, value) => {
      if (
        id.startsWith('startup-session-') &&
        value &&
        typeof value === 'object' &&
        'at' in value &&
        typeof value.at === 'number' &&
        Object.keys(value).length === 2
      )
        writes++
      set(id, order, value)
    }
    return answer
  }) as typeof original)
  const handle = createWorklistPool(
    source,
    fixedLocals({ selectedIssueId: null, coarseNow: Date.parse(stamp) }).source,
    { worklist: 'demand' },
    'worklist',
    {
      issueIds: ['root'],
      async yieldToHost() {
        const held = handle.pool.tables.session.size
        if (retire && held === 256) {
          handle.dispose()
          return
        }
        if (held)
          expect(
            handle.pool.queries.activity({
              kind: 'commandRootActivity',
              roots: ['/synthetic'],
            }),
          ).toBe(Date.parse(stamp) + (held - 1) * 1000)
      },
    },
  )
  try {
    expect(await handle.startup?.finish()).toBe(!retire)
    expect(handle.pool.tables.session.size).toBe(retire ? 0 : 256)
    expect(writes).toBe(0)
  } finally {
    handle.dispose()
    spy.mockRestore()
  }
})

it('seals pending session builders before a fork, removal or replacement', () => {
  const query = { kind: 'commandRootActivity' as const, roots: ['/synthetic'] }
  const questions = createSessionQuestions(() => false)
  expect(questions.beginBootstrap()).toBe(true)
  for (let at = 0; at < 32; at++) {
    questions.set(`startup-session-${at}`, session(at).value as Readonly<Record<string, unknown>>)
  }
  const held = questions.fork(
    () => false,
    (id) => id,
  )
  const first = held.activity(query)
  questions.set('startup-session-31', undefined)
  for (const finish of questions.finishBootstrap()) finish()
  expect(questions.activity(query)).toBe(first - 1000)
  expect(held.activity(query)).toBe(first)
  questions.replace([])
  expect(questions.activity(query)).toBe(0)
  expect(held.activity(query)).toBe(first)
})
