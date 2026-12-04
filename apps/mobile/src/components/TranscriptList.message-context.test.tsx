import { MESSAGE_CONTEXT_CLOSE, MESSAGE_CONTEXT_OPEN } from '@podium/model'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  impactAsync: async () => {},
}))
vi.mock('expo-clipboard', () => ({ setStringAsync: async () => true }))
vi.mock('../hooks/useReduceMotion', () => ({ useReduceMotion: () => false }))
vi.mock('./SharedFiles', () => ({ SharedFiles: () => null }))
vi.mock('./PendingFiles', () => ({ PendingFiles: () => null }))
vi.mock('./RichMarkdown', async () => {
  const { Text } = await import('react-native')
  return {
    RichMarkdown: ({ text, textStyle }: { text: string; textStyle: object }) => (
      <Text style={textStyle}>{text}</Text>
    ),
    RichMarkdownInline: ({ text }: { text: string }) => <>{text}</>,
  }
})
vi.mock('./ActionSheet', () => ({ ActionSheet: () => null }))
vi.mock('./SelectTextSheet', () => ({ SelectTextSheet: () => null }))
vi.mock('./TranscriptViewport', async () => {
  const { forwardRef, useImperativeHandle } = await import('react')
  const Viewport = forwardRef<
    import('./TranscriptViewport.types').TranscriptViewportHandle,
    import('./TranscriptViewport.types').TranscriptViewportProps<unknown>
  >((props, ref) => {
    useImperativeHandle(ref, () => ({ pinToNewest() {}, scrollToIndex() {} }))
    return (
      <div>
        <button type="button" onClick={() => props.onFollowChange?.(false)}>
          Read older
        </button>
        {props.data.map((item, index) => (
          <div key={props.keyExtractor(item, index)}>
            {
              props.renderItem({
                item,
                index,
                separators: { highlight() {}, unhighlight() {}, updateProps() {} },
              }) as ReactNode
            }
          </div>
        ))}
        {props.ListFooterComponent}
      </div>
    )
  })
  return { TranscriptViewport: Viewport }
})
const { TranscriptList } = await import('./TranscriptList')
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

// MESSAGE CONTEXT FOLDS IN EVERY CONVERSATION ON THE PHONE TOO (POD-7777): an
// ordinary session's user item with a context block in front shows the words
// as the person's message and the block as one folded row.

const props = { live: true, transcriptQuestion: null, onAnswer: async () => {} }

it('shows the body as the message and the block as one folded row, in an ordinary session', () => {
  const view = render(
    <TranscriptList
      {...props}
      items={[
        {
          id: 'u1',
          role: 'user',
          text: `${MESSAGE_CONTEXT_OPEN}\nthe user is looking at POD-12\n${MESSAGE_CONTEXT_CLOSE}\n\nship the fix`,
        },
      ]}
    />,
  )
  const messages = screen.getAllByTestId('operator-message').map((node) => node.textContent)
  expect(messages).toHaveLength(1)
  expect(messages[0]).toContain('ship the fix')
  const fold = screen.getAllByLabelText('message context')
  expect(fold).toHaveLength(1)
  expect(view.container.textContent).not.toContain('the user is looking at POD-12')
  expect(view.container.textContent).not.toContain(MESSAGE_CONTEXT_OPEN)
  fireEvent.click(fold[0]!)
  expect(view.container.textContent).toContain('the user is looking at POD-12')
})

it('still folds an old [BTW CONTEXT] block whole', () => {
  render(
    <TranscriptList
      {...props}
      items={[{ id: 'u1', role: 'user', text: '[BTW CONTEXT] seed of an older superagent turn' }]}
    />,
  )
  expect(screen.queryAllByTestId('operator-message')).toHaveLength(0)
  expect(screen.getAllByLabelText('session context')).toHaveLength(1)
})
