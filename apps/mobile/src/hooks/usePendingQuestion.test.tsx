/**
 * THE INBOX CARD'S PENDING QUESTION (POD-9056). A state change can reach the server before the
 * question's item is stored: the first page read then has no question. The server asks again
 * once the item is stored, which replaces the question row; the row's id is part of the
 * revision, so the card reads the page again and finds the question, without a phase change.
 */
import { asSessionId, type TranscriptItem } from '@podium/model'
import { renderHook, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

const pages = vi.hoisted(() => ({ items: [] as TranscriptItem[], reads: 0, trpc: {} }))
vi.mock('../client/hooks', () => ({
  // The client's tRPC handle is one object for the app's life.
  useTrpc: () => pages.trpc,
  readTranscriptPage: async () => {
    pages.reads += 1
    return { items: pages.items, hasMore: false }
  },
}))

import { usePendingQuestion } from './usePendingQuestion'

const question: TranscriptItem = {
  id: 'ask-1',
  role: 'tool',
  text: 'AskUserQuestion',
  toolName: 'AskUserQuestion',
  toolInputJson: JSON.stringify({
    questions: [{ question: 'Which colour?', options: [{ label: 'Red' }, { label: 'Blue' }] }],
  }),
}

it('reads the page again when the question row changes, and finds the stored question', async () => {
  const sessionId = asSessionId('phone-question')
  const since = '2026-12-18T10:00:00.000Z'
  const { result, rerender } = renderHook(
    ({ revision }) => usePendingQuestion(sessionId, true, revision),
    { initialProps: { revision: `${since}|row-without-options` } },
  )
  await waitFor(() => expect(pages.reads).toBe(1))
  expect(result.current).toBeNull()

  // The item is stored; the server's second ask replaces the row. Same phase, same `since`.
  pages.items = [{ id: 'u1', role: 'user', text: 'pick one' }, question]
  rerender({ revision: `${since}|row-with-options` })
  await waitFor(() => expect(result.current?.id).toBe('ask-1'))
  expect(pages.reads).toBe(2)
})
