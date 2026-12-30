import { pendingInteractionCard as coreCard } from '@podium/client-core/values'
import { asSessionId } from '@podium/model'
import type { PendingInteractionWire, QuestionPrompt } from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import { answerSentNote, pendingInteractionCard as graphCard, isAnswerSent } from './notice-card'

const question: QuestionPrompt = {
  question: 'Which database?',
  multiSelect: false,
  previewLayout: false,
  options: [{ label: 'Postgres' }, { label: 'SQLite' }],
}

const origins = [
  {
    name: 'transcript',
    source: 'hook',
    answerable: 'keystroke-emulated',
    surface: 'transcript',
    destination: 'conversation',
  },
  {
    name: 'screen classifier',
    source: 'screen-classifier',
    answerable: 'keystroke-emulated',
    surface: 'aggregate',
    destination: 'terminal',
  },
  {
    name: 'structured protocol',
    source: 'protocol',
    answerable: 'structured',
    surface: 'aggregate',
    destination: 'requesting tool',
  },
] as const

const forms: { name: string; questions: QuestionPrompt[]; pressable: boolean }[] = [
  { name: 'single question', questions: [question], pressable: true },
  {
    name: 'two questions',
    questions: [question, { ...question, question: 'Which region?' }],
    pressable: false,
  },
  {
    name: 'preview',
    questions: [
      { ...question, previewLayout: true, options: [{ label: 'A', preview: 'Layout A' }] },
    ],
    pressable: false,
  },
  { name: 'multiselect', questions: [{ ...question, multiSelect: true }], pressable: false },
]

describe.each([
  { name: 'pool projection', project: graphCard },
  { name: 'client-core projection', project: coreCard },
])('$name question cards', ({ project }) => {
  for (const origin of origins) {
    const row = (questions: QuestionPrompt[]): PendingInteractionWire => ({
      id: 'question-1',
      sessionId: asSessionId('session-1'),
      kind: 'question',
      status: 'asked',
      source: origin.source,
      answerable: origin.answerable,
      askedAt: '2026-10-25T12:00:00Z',
      fingerprint: 'question-1',
      payload: { v: 1, questions },
    })

    it.each(forms)(`${origin.name}: readable $name keeps its owner and generic answer limits`, ({
      questions,
      pressable,
    }) => {
      const card = project(row(questions))
      expect(card.surface).toBe(origin.surface)
      expect(card.detail).toBe(questions.map((q) => q.question).join(' / '))
      expect(card.note ?? '').not.toContain('could not read')
      if (pressable) {
        expect(card.note).toBeUndefined()
        expect(card.actions.map((action) => action.label)).toEqual(['Postgres', 'SQLite'])
        expect(card.actions[0]?.answer).toEqual({
          kind: 'question',
          selections: [{ optionIndices: [1] }],
        })
      } else {
        expect(card.actions).toEqual([])
        expect(card.note).toContain(origin.destination)
        if (origin.answerable === 'structured') expect(card.note).not.toContain('terminal')
      }
    })

    it.each([
      { name: 'no questions', questions: [] },
      { name: 'no options', questions: [{ ...question, options: [] }] },
      {
        name: 'a later question missing options',
        questions: [question, { ...question, options: [] }],
      },
    ])(`${origin.name}: $name keeps the unreadable fallback`, ({ questions }) => {
      const card = project(row(questions))
      expect(card.surface).toBe('aggregate')
      expect(card.actions).toEqual([])
      expect(card.note).toContain('could not read')
    })
  }
})

describe.each([
  { name: 'pool', project: graphCard },
  { name: 'client-core', project: coreCard },
])('$name MCP confirmations', ({ project }) => {
  const request = (requestedSchema: Record<string, unknown>): PendingInteractionWire => ({
    id: 'codex-test:0',
    sessionId: asSessionId('session-1'),
    kind: 'elicitation',
    status: 'asked',
    source: 'protocol',
    answerable: 'structured',
    askedAt: '2026-10-25T12:00:00Z',
    fingerprint: 'runtime:codex-test:0',
    payload: {
      v: 1,
      message: 'Allow Computer Use to use "Finder"?',
      serverName: 'cua_repl',
      requestedSchema,
    },
  })

  it('lets the user confirm an explicit empty form without assuming a grant duration', () => {
    const card = project(request({ type: 'object', properties: {} }))
    expect(card.surface).toBe('aggregate')
    expect(card.title).toContain('cua_repl')
    expect(card.detail).toBe('Allow Computer Use to use "Finder"?')
    expect(card.note).toBeUndefined()
    expect(card.actions.map(({ label, answer }) => ({ label, answer }))).toEqual([
      { label: 'Allow', answer: { kind: 'elicitation', action: 'accept', content: {} } },
      { label: 'Decline', answer: { kind: 'elicitation', action: 'decline' } },
    ])
  })

  it.each([
    {},
    { type: 'object' },
    { type: 'object', properties: null },
    { type: 'object', properties: [] },
    { type: 'object', properties: { reason: { type: 'string' } } },
    { type: 'object', properties: {}, required: ['name'] },
    { type: 'object', properties: {}, minProperties: 1 },
    { type: 'object', properties: {}, oneOf: [{ required: ['name'] }] },
  ])('never approves a missing, malformed or nonempty form %j', (schema) => {
    const card = project(request(schema))
    expect(card.actions.map((action) => action.id)).toEqual(['decline'])
    expect(card.note).toContain('form')
  })

  it('requires a visible prompt before granting access', () => {
    const row = request({ type: 'object', properties: {} })
    if (row.kind !== 'elicitation') throw new Error('Expected an elicitation')
    const card = project({ ...row, payload: { ...row.payload, message: '  ' } })
    expect(card.actions.some((action) => action.id === 'accept')).toBe(false)
  })

  it('requires a structured answer channel', () => {
    const card = project({
      ...request({ type: 'object', properties: {} }),
      answerable: 'keystroke-emulated',
    })
    expect(card.actions.some((action) => action.id === 'accept')).toBe(false)
  })
})

describe('an answer on its way (POD-8064)', () => {
  const asked: PendingInteractionWire = {
    id: 'per_1',
    sessionId: asSessionId('ses-answer'),
    kind: 'permission',
    payload: { v: 1, toolName: 'bash', inputSummary: 'ls', canAlwaysAllow: false },
    askedAt: '2026-12-11T12:00:00.000Z',
    source: 'protocol',
    answerable: 'structured',
    status: 'asked',
  } as PendingInteractionWire

  it('shows the ask with nothing to press while its command is out', () => {
    const card = graphCard({
      ...asked,
      status: 'answered',
      deliveredVia: 'ordered',
    } as PendingInteractionWire)
    expect(card).toMatchObject({ detail: 'bash: ls', actions: [], note: 'Answer sent.' })
  })

  it('names the machine it waits for only while that machine is offline', () => {
    expect(answerSentNote(undefined)).toBe('Answer sent.')
    expect(answerSentNote('build-box')).toBe('Answer sent, waiting for build-box.')
    expect(isAnswerSent({ status: 'answered', deliveredVia: 'structured' })).toBe(false)
    expect(isAnswerSent({ status: 'asked' })).toBe(false)
    // The session is past the ask: nothing is on its way any more.
    const past = { status: 'answered', deliveredVia: 'ordered' } as const
    expect(isAnswerSent(past)).toBe(true)
    expect(isAnswerSent({ ...past, expiredAt: '2026-12-11T12:01:00.000Z' })).toBe(false)
  })
})
