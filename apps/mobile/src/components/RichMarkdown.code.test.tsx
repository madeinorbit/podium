import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { processColor } from 'react-native'
import { afterEach, expect, it, vi } from 'vitest'
import { prosePalette } from '../theme/syntax'
import { color } from '../theme/theme'
import { RichMarkdown, RichMarkdownInline } from './RichMarkdown'

// A distinct resolved label catches substitutions with fixed palette inks.
vi.mock('../theme/platform-colors', async (original) => ({
  ...(await original<object>()),
  semanticColor: (name: string, fallback: string) => (name === 'label' ? '#314159' : fallback),
}))

vi.mock('./RefChip', () => ({ RefChip: () => null }))
vi.mock('../lib/podium-link', () => ({ followPodiumLink: vi.fn() }))
vi.mock('expo-linear-gradient', () => ({ LinearGradient: () => null }))
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it.each([
  'typescript',
  'patch',
])('keeps long %s lines in a horizontal scroller with every byte intact', (language) => {
  const source = `${language === 'patch' ? '+' : ''}${'long_identifier'.repeat(30)} // final bytes`
  const view = render(<RichMarkdown text={`\`\`\`${language}\n${source}\n\`\`\``} />)
  const scroller = view.getByTestId('code-scroller')
  expect(scroller.textContent).toBe(source)
  expect(getComputedStyle(scroller).overflowX).toBe('auto')
  expect(getComputedStyle(scroller).width).toBe('100%')
})

it('colours fenced source and preserves patch lines, headings and whitespace', () => {
  vi.stubGlobal('requestIdleCallback', undefined)
  vi.useFakeTimers()
  const source = 'const value = "<hello>";\n  // second line'
  const patch = '--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new'
  const { container } = render(
    <RichMarkdown text={`\`\`\`typescript\n${source}\n\`\`\`\n\n\`\`\`patch\n${patch}\n\`\`\``} />,
  )
  act(() => vi.runAllTimers())
  expect(container.textContent).toBe(`typescript${source}patch${patch}`)
  const leaves = Array.from(container.querySelectorAll('span'))
  const leaf = (text: string) => {
    const element = leaves.find((el) => el.textContent === text && el.children.length === 0)
    if (!element) throw new Error(`Missing source leaf: ${text}`)
    return element
  }
  expect(leaf('const')?.style.color).toBe('rgba(187, 154, 247, 1.00)')
  // The web draws a diff in the theme's own colours, as the tool calls do.
  const ink = (text: string) => processColor(getComputedStyle(leaf(text)).color)
  expect(ink('+new')).toBe(processColor(color.workingText))
  expect(ink('-old\n')).toBe(processColor(color.dangerText))
  expect(ink('@@ -1 +1 @@\n')).toBe(processColor(color.textDim))
  expect(leaf('+++ b/file\n')?.style.color ?? '').toBe('')
})

it('distinguishes inline symbols from bold prose without a chip', () => {
  const { container } = render(
    <RichMarkdown text="Open `settings.ts` and **check the name**, then run `status`." />,
  )
  const leaves = Array.from(container.querySelectorAll('span'))
  const code = leaves.find((element) => element.textContent === 'settings.ts')
  const strong = leaves.find((element) => element.textContent === 'check the name')
  if (!code || !strong) throw new Error('Missing inline code or bold span')
  expect(processColor(getComputedStyle(code).color)).toBe(
    processColor(prosePalette.dark['code-inline']),
  )
  expect(processColor(getComputedStyle(strong).color)).toBe(processColor(color.text))
  if (!code.parentElement) throw new Error('Missing prose parent')
  expect(processColor(getComputedStyle(code.parentElement).color)).toBe(processColor(color.body))
  expect(getComputedStyle(strong).fontFamily).toContain('Geist_600SemiBold')
  expect(processColor(getComputedStyle(code).backgroundColor)).toBe(processColor('transparent'))
  expect(['', '0px']).toContain(getComputedStyle(code).borderWidth)
  expect(['', '0px']).toContain(getComputedStyle(code).borderRadius)
})

it('gives a code block a Copy button instead of window dots', async () => {
  const clipboard = await import('expo-clipboard')
  const copy = vi.spyOn(clipboard, 'setStringAsync').mockResolvedValue(true)
  const { getByLabelText, findByLabelText } = render(
    <RichMarkdown text={'```sh\nbun run test\n```'} />,
  )
  act(() => {
    getByLabelText('Copy code').click()
  })
  expect(copy).toHaveBeenCalledWith('bun run test')
  expect(await findByLabelText('Copied')).toBeTruthy()
})

it('never claims a copy the browser refused', async () => {
  const clipboard = await import('expo-clipboard')
  vi.spyOn(clipboard, 'setStringAsync').mockResolvedValue(false)
  const { getByLabelText, findByLabelText, queryByLabelText } = render(
    <RichMarkdown text={'```sh\nbun run test\n```'} />,
  )
  act(() => {
    getByLabelText('Copy code').click()
  })
  expect(await findByLabelText('Not copied')).toBeTruthy()
  expect(queryByLabelText('Copied')).toBeNull()
})

it('requires a tap without an active server and keeps inline images as text links', () => {
  const { container, getByLabelText } = render(
    <RichMarkdown
      text={
        '![login screen](https://example.com/shot.png)\n\nSee ![chart](https://example.com/c.png) here.'
      }
    />,
  )
  expect(container.querySelector('img')).toBeNull()
  fireEvent.click(getByLabelText('Load image from example.com: login screen'))
  expect(getByLabelText('Open login screen')).toBeTruthy()
  expect(container.textContent).not.toContain('[image: login screen]')
  expect(container.textContent).toContain('[image: chart]')
})

it('renders note preview emphasis, code and links as inline markdown leaves', () => {
  const { container } = render(
    <span>
      <RichMarkdownInline text="Ready **for review** in `chat.ts` with [evidence](https://example.com)." />
    </span>,
  )
  expect(container.textContent).toBe('Ready for review in chat.ts with evidence.')
  expect(container.querySelector('[role="link"]')?.textContent).toBe('evidence')
  expect(container.textContent).not.toContain('**')
})

it('renders quoted and ordered-list note subjects without raw markdown', () => {
  const { container } = render(
    <span>
      <RichMarkdownInline text="> **Ready** in `chat.ts`" />
    </span>,
  )
  expect(container.textContent).toBe('Ready in chat.ts')
  const second = render(
    <span>
      <RichMarkdownInline text="1. **Review** the patch" />
    </span>,
  )
  expect(second.container.textContent).toBe('Review the patch')
})
