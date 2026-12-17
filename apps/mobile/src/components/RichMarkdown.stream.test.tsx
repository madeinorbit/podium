import { cleanup, render } from '@testing-library/react'
import { Children, type ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { RichMarkdown } from './RichMarkdown'

/** Every drawn text run, by its plain text. */
const drawn: string[] = []
const plain = (children: ReactNode): string =>
  Children.toArray(children)
    .map((child) =>
      typeof child === 'string' || typeof child === 'number'
        ? String(child)
        : typeof child === 'object' && child && 'props' in child
          ? plain((child.props as { children?: ReactNode }).children)
          : '',
    )
    .join('')

vi.mock('react-native', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-native')>()
  const { createElement, forwardRef } = await import('react')
  const Text = forwardRef<unknown, { children?: ReactNode }>(function CountedText(props, ref) {
    drawn.push(plain(props.children))
    return createElement(actual.Text, { ...props, ref } as never)
  })
  return { ...actual, Text }
})
vi.mock('./RefChip', () => ({ RefChip: () => null }))
vi.mock('../lib/podium-link', () => ({ followPodiumLink: vi.fn() }))
vi.mock('expo-linear-gradient', () => ({ LinearGradient: () => null }))

afterEach(() => {
  cleanup()
  drawn.length = 0
})

const draws = (text: string) => drawn.filter((entry) => entry === text).length

it('draws only the blocks whose source changed when the text grows (POD-9050)', () => {
  const first = 'The first paragraph stays as it was.'
  const second = 'The second paragraph is being'
  const view = render(<RichMarkdown text={`${first}\n\n${second}`} />)
  expect(draws(first)).toBe(1)

  view.rerender(<RichMarkdown text={`${first}\n\n${second} written now.`} />)
  view.rerender(<RichMarkdown text={`${first}\n\n${second} written now.\n\n- one item`} />)

  expect(draws(first)).toBe(1)
  expect(draws(`${second} written now.`)).toBe(1)
  expect(view.container.textContent).toContain('one item')
})

it('draws a block again when a reference definition it uses changes', () => {
  const view = render(<RichMarkdown text={'See [the notes][n].\n\n[n]: https://one.example'} />)
  expect(draws('the notes')).toBe(1)
  view.rerender(<RichMarkdown text={'See [the notes][n].\n\n[n]: https://one.example'} />)
  expect(draws('the notes')).toBe(1)
  view.rerender(<RichMarkdown text={'See [the notes][n].\n\n[n]: https://two.example'} />)
  expect(draws('the notes')).toBe(2)
})
