import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SelectTextSheet } from './SelectTextSheet.web'

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, right: 0, bottom: 34, left: 0 }),
}))

afterEach(() => {
  cleanup()
  document.getSelection()?.removeAllRanges()
})

const text = 'The **migration** runs in two passes.'

it('shows plain words, and copies or quotes all of them when nothing is selected', () => {
  const onCopy = vi.fn()
  const onQuote = vi.fn()
  render(<SelectTextSheet text={text} onClose={() => {}} onCopy={onCopy} onQuote={onQuote} />)
  expect(document.querySelector('textarea')).toBeNull()
  fireEvent.click(screen.getByLabelText('Copy message'))
  expect(onCopy).toHaveBeenCalledWith('The migration runs in two passes.')
  fireEvent.click(screen.getByLabelText('Quote message'))
  expect(onQuote).toHaveBeenCalledWith('The migration runs in two passes.')
})

it('copies only the selected words', () => {
  const onCopy = vi.fn()
  render(<SelectTextSheet text={text} onClose={() => {}} onCopy={onCopy} />)
  const words = screen.getByText('The migration runs in two passes.').firstChild as Node
  const range = document.createRange()
  range.setStart(words, 4)
  range.setEnd(words, 13)
  act(() => {
    document.getSelection()?.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
  })
  fireEvent.click(screen.getByLabelText('Copy selection'))
  expect(onCopy).toHaveBeenCalledWith('migration')
  expect(screen.queryByLabelText('Quote message')).toBeNull()
})
