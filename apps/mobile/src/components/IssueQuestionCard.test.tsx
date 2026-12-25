import type { IssueViewModel } from '@podium/client-core/replica'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  impactAsync: vi.fn(async () => {}),
}))

const { IssueQuestionCard } = await import('./IssueQuestionCard')

const issue = {
  id: 'issue-1',
  asked: { question: 'Which navigation should ship?', options: ['Work first', 'Tasks first'] },
} as unknown as IssueViewModel

afterEach(cleanup)

describe('IssueQuestionCard', () => {
  it('answers or resolves a question from its task context', async () => {
    const onAnswer = vi.fn(async () => {})
    const onOpenSession = vi.fn()
    const onResolve = vi.fn(async () => {})
    render(
      <IssueQuestionCard
        issue={issue}
        onAnswer={onAnswer}
        onOpenSession={onOpenSession}
        onResolve={onResolve}
      />,
    )

    fireEvent.click(screen.getByLabelText('Work first'))
    await waitFor(() => expect(onAnswer).toHaveBeenCalledWith('Work first'))
    await waitFor(() =>
      expect(screen.getByLabelText('Answer in session').hasAttribute('disabled')).toBe(false),
    )

    fireEvent.click(screen.getByLabelText('Answer in session'))
    expect(onOpenSession).toHaveBeenCalledOnce()

    fireEvent.click(screen.getByLabelText('Mark question resolved'))
    await waitFor(() => expect(onResolve).toHaveBeenCalledOnce())
  })

  it('says what was answered, and asks again only when the question changes', async () => {
    const onAnswer = vi.fn(async () => {})
    const card = (asking: IssueViewModel) => (
      <IssueQuestionCard issue={asking} onAnswer={onAnswer} onResolve={async () => {}} />
    )
    const view = render(card(issue))
    fireEvent.click(view.getByLabelText('Work first'))
    await waitFor(() => expect(view.getByText('You answered: Work first')).toBeTruthy())
    expect(view.queryByLabelText('Tasks first')).toBeNull()
    view.rerender(
      card({ ...issue, asked: { question: 'And the second?', options: ['Pulse'] } } as never),
    )
    expect(view.getByLabelText('Pulse')).toBeTruthy()
  })
})
