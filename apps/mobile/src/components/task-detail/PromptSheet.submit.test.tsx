import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('expo-haptics', () => ({ ImpactFeedbackStyle: { Light: 'light' }, impactAsync: vi.fn() }))
vi.mock('../BottomSheet', () => ({
  BottomSheet: ({
    visible,
    head,
    children,
  }: {
    visible: boolean
    head: ReactNode
    children: ReactNode
  }) =>
    visible ? (
      <div>
        {head}
        {children}
      </div>
    ) : null,
}))

const { PromptSheet } = await import('./PromptSheet')
afterEach(cleanup)

it('keeps the text and says why when sending fails, and closes once it is through', async () => {
  const submit = vi
    .fn<(value: string) => Promise<unknown>>()
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce(undefined)
  const onClose = vi.fn()
  render(
    <PromptSheet
      visible
      required
      title="Comment"
      placeholder="Comment…"
      confirmLabel="Post"
      onConfirm={() => {}}
      submit={submit}
      onClose={onClose}
    />,
  )
  const post = () => screen.getByRole('button', { name: 'Post' }) as HTMLButtonElement
  expect(post().disabled).toBe(true)
  const field = screen.getByRole('textbox', { name: 'Comment' }) as HTMLTextAreaElement
  fireEvent.change(field, { target: { value: 'Looks right to me' } })
  await act(async () => fireEvent.click(post()))
  expect(screen.getByRole('alert').textContent).toContain('The server did not answer')
  expect(field.value).toBe('Looks right to me')
  expect(onClose).not.toHaveBeenCalled()
  await act(async () => fireEvent.click(post()))
  expect(submit).toHaveBeenCalledTimes(2)
  expect(onClose).toHaveBeenCalledOnce()
})
