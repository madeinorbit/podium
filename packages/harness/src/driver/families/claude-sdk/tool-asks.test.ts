// The two tool asks the Claude stream engine answers itself (POD-9028):
// AskUserQuestion as a question card whose picks become `updatedInput.answers`,
// and EnterWorktree into the session repository's own worktree.

import { describe, expect, it } from 'vitest'
import { askUserQuestionPrompts, askUserQuestionReply, enterWorktreePath } from './tool-asks.js'

const input = {
  questions: [
    {
      question: 'Pick a color',
      header: 'Color',
      multiSelect: false,
      options: [
        { label: 'Red', description: 'Warm' },
        { label: 'Blue', description: 'Cool' },
      ],
    },
    {
      question: 'Which sizes?',
      multiSelect: true,
      options: [{ label: 'S' }, { label: 'M' }, { label: 'L' }],
    },
  ],
}

describe('AskUserQuestion as a question card', () => {
  it('maps the tool input onto the prompts the chat card matches', () => {
    expect(askUserQuestionPrompts(input)).toEqual([
      {
        question: 'Pick a color',
        header: 'Color',
        multiSelect: false,
        otherIndex: 3,
        previewLayout: false,
        options: [
          { label: 'Red', description: 'Warm' },
          { label: 'Blue', description: 'Cool' },
        ],
      },
      {
        question: 'Which sizes?',
        multiSelect: true,
        otherIndex: 4,
        previewLayout: false,
        options: [{ label: 'S' }, { label: 'M' }, { label: 'L' }],
      },
    ])
  })

  it('has no Other row under the preview layout', () => {
    const [prompt] =
      askUserQuestionPrompts({
        questions: [{ question: 'Layout?', options: [{ label: 'A', preview: 'x' }] }],
      }) ?? []
    expect(prompt?.previewLayout).toBe(true)
    expect(prompt?.otherIndex).toBeUndefined()
  })

  it('refuses an input with no questions', () => {
    expect(askUserQuestionPrompts({})).toBeNull()
    expect(askUserQuestionPrompts({ questions: [] })).toBeNull()
  })

  it('answers in the allow reply, labels joined, free text kept', () => {
    const prompts = askUserQuestionPrompts(input) ?? []
    const reply = askUserQuestionReply(input, prompts, {
      kind: 'question',
      selections: [{ optionIndices: [2] }, { optionIndices: [1, 3, 4], text: 'XL' }],
    })
    expect(reply).toEqual({
      decision: 'allow-once',
      updatedInput: {
        ...input,
        answers: { 'Pick a color': 'Blue', 'Which sizes?': 'S, L, XL' },
      },
    })
  })

  it('takes the 0-based shorthand', () => {
    const prompts = askUserQuestionPrompts({ questions: input.questions.slice(0, 1) }) ?? []
    expect(askUserQuestionReply(input, prompts, { index: 0 })).toMatchObject({
      updatedInput: { answers: { 'Pick a color': 'Red' } },
    })
  })

  it('denies on skip and refuses half an answer', () => {
    const prompts = askUserQuestionPrompts(input) ?? []
    expect(
      askUserQuestionReply(input, prompts, { kind: 'question', skip: true, selections: [] }),
    ).toMatchObject({ decision: 'deny' })
    expect(() =>
      askUserQuestionReply(input, prompts, {
        kind: 'question',
        selections: [{ optionIndices: [1] }],
      }),
    ).toThrow(/Which sizes/)
  })
})

describe('the path an EnterWorktree call names', () => {
  it('is read only when the call names one', () => {
    expect(enterWorktreePath({ path: '/x' })).toBe('/x')
    expect(enterWorktreePath({ name: 'feature' })).toBeUndefined()
  })
})
