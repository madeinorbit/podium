/**
 * THE QUESTION THAT IS NOT IN THE TRANSCRIPT YET, ON THE PHONE (POD-1273).
 *
 * Claude Code writes an AskUserQuestion into its transcript only once the call
 * RESOLVES, so for the whole time the agent is waiting the feed's own rows carry
 * nothing to answer. The caller hands the ask down from agent state instead and
 * the SAME card draws it at the tail — these cases are about that card being a
 * real answering surface, not a read-only echo of the state.
 */
import type { TranscriptItem } from '@podium/model'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { act, type ComponentType, Suspense, startTransition, useState } from 'react'
import type { TextInputProps } from 'react-native'
import { afterEach, describe, expect, it, vi } from 'vitest'

const findInput = vi.hoisted(() => ({
  platform: 'web' as 'web' | 'ios' | 'android',
  props: undefined as TextInputProps | undefined,
}))
vi.mock('react-native', async (original) => {
  const rn = await original<typeof import('react-native')>()
  const { forwardRef } = await import('react')
  return {
    ...rn,
    Platform: {
      ...rn.Platform,
      get OS() {
        return findInput.platform
      },
    },
    TextInput: forwardRef<import('react-native').TextInput, TextInputProps>((props, ref) => {
      if (props.accessibilityLabel === 'Find in transcript') findInput.props = props
      const { podiumLiteralPunctuation: _literal, ...webProps } = props
      return <rn.TextInput {...webProps} ref={ref} />
    }),
  }
})

const markdownRenders = vi.hoisted(() => new Map<string, number>())
const transcriptBuilds = vi.hoisted(() => vi.fn())
const viewportData = vi.hoisted(() => [] as unknown[])
const tailWork = vi.hoisted(() => ({ enabled: false, rowIterations: 0 }))
const searchWork = vi.hoisted(() => ({
  enabled: false,
  rowReads: 0,
  blockReads: 0,
  matches: vi.fn(),
  positions: vi.fn(),
}))

afterEach(() => {
  cleanup()
  findInput.platform = 'web'
  findInput.props = undefined
  markdownRenders.clear()
  transcriptBuilds.mockClear()
  viewportData.length = 0
  tailWork.enabled = false
  tailWork.rowIterations = 0
  searchWork.enabled = false
  searchWork.rowReads = 0
  searchWork.blockReads = 0
  searchWork.matches.mockClear()
  searchWork.positions.mockClear()
})

vi.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  NotificationFeedbackType: { Success: 'success', Error: 'error' },
  impactAsync: vi.fn(async () => {}),
  notificationAsync: vi.fn(async () => {}),
}))
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn(async () => {}) }))
vi.mock('./TranscriptViewport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./TranscriptViewport')>()
  const { createElement, forwardRef } = await import('react')
  const CapturingViewport = forwardRef<
    import('./TranscriptViewport.types').TranscriptViewportHandle,
    Record<string, unknown>
  >((props, ref) => {
    viewportData.push(props.data)
    return createElement(
      actual.TranscriptViewport as unknown as ComponentType<Record<string, unknown>>,
      { ...props, ref },
    )
  })
  return { ...actual, TranscriptViewport: CapturingViewport }
})
vi.mock('./RichMarkdown', () => ({
  RichMarkdownInline: ({ text }: { text: string }) => <>{text}</>,
  RichMarkdown: ({ text }: { text: string }) => {
    markdownRenders.set(text, (markdownRenders.get(text) ?? 0) + 1)
    return <span>{text}</span>
  },
}))
vi.mock('../lib/transcript-feed', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/transcript-feed')>()
  return {
    ...actual,
    buildMobileTranscript: (...args: Parameters<typeof actual.buildMobileTranscript>) => {
      transcriptBuilds(args[0])
      const built = actual.buildMobileTranscript(...args)
      const model = tailWork.enabled
        ? {
            ...built,
            rows: new Proxy(built.rows, {
              get(target, key, receiver) {
                if (key === Symbol.iterator)
                  return function* () {
                    for (let index = 0; index < target.length; index++) {
                      tailWork.rowIterations++
                      yield target[index]!
                    }
                  }
                return Reflect.get(target, key, receiver)
              },
            }),
          }
        : built
      if (!searchWork.enabled) return model
      return {
        ...model,
        blocks: model.blocks.map((block) => ({
          ...block,
          item: {
            ...block.item,
            get text() {
              searchWork.blockReads++
              return block.item.text
            },
          },
        })),
        rows: model.rows.map((row) => ({
          ...row,
          get blockIndices() {
            searchWork.rowReads++
            return row.blockIndices
          },
        })),
      }
    },
    matchMobileTranscript: (...args: Parameters<typeof actual.matchMobileTranscript>) => {
      searchWork.matches(args[1])
      return actual.matchMobileTranscript(...args)
    },
    positionMobileTranscriptSearch: (
      ...args: Parameters<typeof actual.positionMobileTranscriptSearch>
    ) => {
      searchWork.positions(args[1])
      return actual.positionMobileTranscriptSearch(...args)
    },
  }
})
vi.mock('@podium/client-core/react', async (original) => ({
  ...(await original<object>()),
  useMailBody: () => ({ status: 'ready', body: 'Fetched pointer body' }),
}))
vi.mock('../hooks/useReduceMotion', () => ({ useReduceMotion: () => true }))
vi.mock('../client/hooks', () => ({
  useUiState: () => ({ get: () => null, set: () => {}, subscribe: () => () => {} }),
}))
// The long-press sheet reaches react-native-gesture-handler, whose native
// module has no host in this lane. Nothing here opens a sheet.
vi.mock('./ActionSheet', () => ({ ActionSheet: () => null }))
// Shared-file rows reach the authenticated-asset client (secure storage, the
// profile gate); no row here transfers a file.
vi.mock('./SharedFiles', () => ({ SharedFiles: () => null }))
vi.mock('expo-linear-gradient', () => ({
  LinearGradient: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}))
// The tail's working mark draws with react-native-svg, whose native entry is
// Flow-typed source no transform in this lane parses (see WorkingMark.test).
vi.mock('react-native-svg', async () => {
  const { View } = await import('react-native')
  const Svg = ({ children }: { children?: React.ReactNode }) => <View>{children}</View>
  return { default: Svg, Svg, Circle: () => null }
})

const { TranscriptList } = await import('./TranscriptList')
const { PENDING_ASK_ITEM_ID, pendingAskFromState } = await import('@podium/client-core/values')

/** What the caller passes down: exactly what agent state produces, not a hand
 *  written item — a shape that drifted from `pendingAskFromState` would render
 *  here and nowhere else. */
const fromState = (): TranscriptItem => {
  const ask = pendingAskFromState(
    {
      kind: 'question',
      interview: {
        questions: [
          { question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] },
        ],
      },
    },
    'live',
    'needs_user',
    false,
  )
  if (!ask) throw new Error('fixture: agent state should carry a pending ask')
  return ask.item
}

describe('TranscriptList pendingAsk', () => {
  it.each([
    'ios',
    'android',
    'web',
  ] as const)('opts only iOS transcript Find into literal native punctuation (%s)', (platform) => {
    findInput.platform = platform
    render(
      <TranscriptList
        items={[]}
        live={false}
        transcriptQuestion={null}
        onAnswer={async () => {}}
      />,
    ).rerender(
      <TranscriptList
        items={[]}
        live={false}
        transcriptQuestion={null}
        onAnswer={async () => {}}
        findRequest={1}
      />,
    )
    expect(findInput.props?.podiumLiteralPunctuation).toBe(platform === 'ios' ? true : undefined)
    expect(findInput.props?.smartInsertDelete).toBe(platform === 'ios' ? false : undefined)
    expect(findInput.props?.keyboardType).toBeUndefined()
  })

  const punctuationQueries = [
    '"did the login"',
    "'did the login'",
    'work--all',
    'work---all',
    '„did the login“',
    '‘did the login’',
    'work–all',
    'work—all',
    'Grüße 東京 e\u0301',
  ]
  it.each(
    punctuationQueries,
  )('keeps entered punctuation and Unicode distinct while navigating matches: %s', (query) => {
    const props = {
      items: punctuationQueries.flatMap((text, index) => [
        { id: `punctuation:${index}:user`, role: 'user' as const, text },
        { id: `punctuation:${index}:assistant`, role: 'assistant' as const, text },
      ]),
      live: false,
      transcriptQuestion: null,
      onAnswer: async () => {},
    }
    const view = render(<TranscriptList {...props} />)
    view.rerender(<TranscriptList {...props} findRequest={1} />)
    const input = screen.getByLabelText('Find in transcript') as HTMLInputElement
    fireEvent.change(input, { target: { value: query } })
    expect(input.value).toBe(query)
    expect(screen.getByText('1/2')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('Next match'))
    expect(screen.getByText('2/2')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('Previous match'))
    expect(screen.getByText('1/2')).toBeTruthy()
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 })
    expect(screen.getByText('2/2')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('Next match'))
    expect(screen.getByText('1/2')).toBeTruthy()
    expect(input.value).toBe(query)
  })

  it('renders and answers the source-owned raw question', async () => {
    const question = fromState()
    const onAnswer = vi.fn(async () => {})
    render(
      <TranscriptList
        items={[question]}
        transcriptQuestion={question}
        live
        onAnswer={onAnswer}
        answerInteractionId="ask:menu"
      />,
    )
    fireEvent.click(screen.getByLabelText('Postgres'))
    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith(
        expect.objectContaining({ interactionId: 'ask:menu', choices: [{ optionIndices: [1] }] }),
      ),
    )
  })

  // An answer without the reported menu's id cannot land (POD-9065): the live
  // card waits for the report instead of sending one.
  it('waits for the reported menu before it answers', () => {
    const question = fromState()
    const onAnswer = vi.fn(async () => {})
    render(
      <TranscriptList items={[question]} transcriptQuestion={question} live onAnswer={onAnswer} />,
    )
    expect(screen.getByTestId('ask-awaiting-menu')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('Postgres'))
    expect(onAnswer).not.toHaveBeenCalled()
  })
  it('reads the published assistant key without copying retained rows at 1x/4x', () => {
    const samples = []
    const onAnswer = async () => {}
    for (const scale of [1, 4] as const) {
      tailWork.enabled = true
      tailWork.rowIterations = 0
      const items: TranscriptItem[] = [
        { id: 'old', role: 'assistant', text: 'Earlier prose' },
        ...Array.from(
          { length: 128 * scale },
          (_, index): TranscriptItem => ({
            id: `user:${index}`,
            role: 'user',
            text: `Operator ${index}`,
          }),
        ),
        { id: 'latest', role: 'assistant', text: 'Latest answer', answer: true },
        { id: 'tail', role: 'user', text: 'After the answer' },
      ]
      const { rerender, unmount } = render(
        <TranscriptList
          transcriptQuestion={null}
          items={items}
          live
          streaming
          onAnswer={onAnswer}
        />,
      )
      expect(screen.getByText('▋').closest('[data-row-key]')?.textContent).toContain(
        'Latest answer',
      )
      expect(tailWork.rowIterations).toBe(0)
      rerender(
        <TranscriptList
          transcriptQuestion={null}
          items={[...items, { id: 'new', role: 'assistant', text: 'Newest prose' }]}
          live
          streaming
          onAnswer={onAnswer}
        />,
      )
      expect(screen.getAllByText('▋')).toHaveLength(1)
      expect(tailWork.rowIterations).toBe(0)
      samples.push({ scale, retainedRowIterations: tailWork.rowIterations })
      unmount()
    }
    expect(samples[1]).toEqual({ ...samples[0], scale: 4 })
    console.log('[actual phone assistant tail work1x4x]', JSON.stringify(samples))
  })

  it.each([
    'did the login',
    'login',
    'git status --short',
    'POD-7635',
    '"did the login"',
    'größer 東京 e\u0301',
  ])('keeps the Find query %j literal and navigates its matches', (query) => {
    const items: TranscriptItem[] = [
      { id: 'first', role: 'user', text: `First: ${query}` },
      { id: 'second', role: 'assistant', text: `Second: ${query}` },
    ]
    const props = { transcriptQuestion: null, items, live: false, onAnswer: async () => {} }
    const view = render(<TranscriptList {...props} />)
    view.rerender(<TranscriptList {...props} findRequest={1} />)
    const input = screen.getByLabelText('Find in transcript') as HTMLInputElement
    expect(input.getAttribute('autocapitalize')).toBe('none')
    expect(input.getAttribute('autocorrect')).toBe('off')
    const previous = screen.getByLabelText('Previous match')
    const next = screen.getByLabelText('Next match')
    expect(previous.getAttribute('aria-disabled')).toBe('true')
    expect(next.getAttribute('aria-disabled')).toBe('true')

    for (let length = 1; length <= query.length; length++) {
      fireEvent.change(input, { target: { value: query.slice(0, length) } })
    }
    expect(input.value).toBe(query)
    expect(screen.getByText('1/2')).toBeTruthy()
    expect(previous.getAttribute('aria-disabled')).not.toBe('true')
    expect(next.getAttribute('aria-disabled')).not.toBe('true')
    fireEvent.click(next)
    expect(screen.getByText('2/2')).toBeTruthy()
    fireEvent.click(previous)
    expect(screen.getByText('1/2')).toBeTruthy()
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 })
    expect(screen.getByText('2/2')).toBeTruthy()
    expect(input.value).toBe(query)
  })

  it('does no closed Find work and moves between matches without rereading history at 1x/4x', () => {
    const samples = []
    const onAnswer = async () => {}
    for (const scale of [1, 4] as const) {
      searchWork.enabled = true
      const items = Array.from(
        { length: 128 * scale },
        (_, index): TranscriptItem => ({
          id: `find:${index}`,
          role: 'assistant',
          text: [2, 5, 10].includes(index) ? `needle ${index}` : `Settled ${index}`,
        }),
      )
      const reset = () => {
        searchWork.rowReads = 0
        searchWork.blockReads = 0
        searchWork.matches.mockClear()
        searchWork.positions.mockClear()
      }
      reset()
      const { rerender, unmount } = render(
        <TranscriptList transcriptQuestion={null} items={items} live={false} onAnswer={onAnswer} />,
      )
      expect(searchWork.rowReads).toBe(0)
      expect(searchWork.blockReads).toBe(0)
      reset()
      rerender(
        <TranscriptList
          transcriptQuestion={null}
          items={[...items]}
          live={false}
          onAnswer={onAnswer}
        />,
      )
      expect(searchWork.rowReads).toBe(0)
      expect(searchWork.blockReads).toBe(0)
      rerender(
        <TranscriptList
          transcriptQuestion={null}
          items={items}
          live={false}
          findRequest={1}
          onAnswer={onAnswer}
        />,
      )
      expect(searchWork.rowReads).toBe(0)
      fireEvent.change(screen.getByLabelText('Find in transcript'), { target: { value: 'needle' } })
      expect(screen.getByText('1/3')).toBeTruthy()
      expect(searchWork.rowReads).toBe(0)
      expect(searchWork.blockReads).toBe(128 * scale)
      reset()
      for (let index = 0; index < 6; index++) fireEvent.click(screen.getByLabelText('Next match'))
      fireEvent.click(screen.getByLabelText('Previous match'))
      expect(screen.getByText('3/3')).toBeTruthy()
      expect(searchWork.matches).not.toHaveBeenCalled()
      expect(searchWork.positions).toHaveBeenCalledTimes(7)
      expect(searchWork.rowReads).toBe(0)
      expect(searchWork.blockReads).toBe(0)
      samples.push({
        scale,
        rowReads: searchWork.rowReads,
        blockReads: searchWork.blockReads,
        matchQueries: searchWork.matches.mock.calls.length,
        cursorQueries: searchWork.positions.mock.calls.length,
      })
      fireEvent.click(screen.getByLabelText('Close transcript search'))
      reset()
      rerender(
        <TranscriptList
          transcriptQuestion={null}
          items={[...items, { id: 'new', role: 'assistant', text: 'new needle' }]}
          live={false}
          findRequest={1}
          onAnswer={onAnswer}
        />,
      )
      expect(searchWork.rowReads).toBe(0)
      expect(searchWork.blockReads).toBe(0)
      rerender(
        <TranscriptList
          transcriptQuestion={null}
          items={[...items, { id: 'new', role: 'assistant', text: 'new needle' }]}
          live={false}
          findRequest={2}
          onAnswer={onAnswer}
        />,
      )
      fireEvent.change(screen.getByLabelText('Find in transcript'), { target: { value: 'needle' } })
      expect(screen.getByText('1/4')).toBeTruthy()
      unmount()
      reset()
    }
    expect(samples[1]).toEqual({ ...samples[0], scale: 4 })
    console.log('[actual phone Find cursor work1x4x]', JSON.stringify(samples))
  })

  it('draws the state-carried question and answers it', async () => {
    const onAnswer = vi.fn(async () => {})
    render(
      <TranscriptList
        transcriptQuestion={null}
        items={[]}
        live
        pendingAsk={fromState()}
        onAnswer={onAnswer}
        answerInteractionId="ask:menu"
      />,
    )

    expect(screen.getByText('Which database?')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('SQLite'))
    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith(
        expect.objectContaining({ interactionId: 'ask:menu', choices: [{ optionIndices: [2] }] }),
      ),
    )
  })

  // The id is stable across restatements of the same wait so the card keeps its
  // React identity — a row keyed by anything that changed per tick would throw
  // away a half-made selection every time the state ticked.
  it('keys the row by the synthetic item id', () => {
    render(
      <TranscriptList
        transcriptQuestion={null}
        items={[]}
        live
        pendingAsk={fromState()}
        onAnswer={async () => {}}
      />,
    )

    expect(fromState().id).toBe(PENDING_ASK_ITEM_ID)
    expect(screen.getByLabelText('Postgres')).toBeTruthy()
  })

  // `live` tracks the PTY, and a session still `starting` has a real dialog open
  // in front of a real operator. The card the state drew answers either way.
  it('answers on a session that is not live yet', async () => {
    const onAnswer = vi.fn(async () => {})
    render(
      <TranscriptList
        transcriptQuestion={null}
        items={[]}
        live={false}
        pendingAsk={fromState()}
        onAnswer={onAnswer}
        answerInteractionId="ask:menu"
      />,
    )

    fireEvent.click(screen.getByLabelText('Postgres'))
    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith(
        expect.objectContaining({ interactionId: 'ask:menu', choices: [{ optionIndices: [1] }] }),
      ),
    )
  })

  it('shows nothing when the caller has no live question to pass', () => {
    render(
      <TranscriptList
        transcriptQuestion={null}
        items={[]}
        live
        pendingAsk={null}
        onAnswer={async () => {}}
      />,
    )

    expect(screen.queryByText('Which database?')).toBeNull()
  })

  it('shapes settled history once while live text changes', () => {
    const settled = Array.from({ length: 64 }, (_, index) => ({
      id: `settled:${index}`,
      role: 'assistant' as const,
      text: `Settled answer ${index}`,
    }))
    const onAnswer = async () => {}
    const { rerender } = render(
      <TranscriptList
        transcriptQuestion={null}
        items={settled}
        liveItem={{ id: 'headless:live', role: 'assistant', text: 'Live one' }}
        live
        streaming
        onAnswer={onAnswer}
      />,
    )
    const initialViewportData = viewportData.at(-1)

    rerender(
      <TranscriptList
        transcriptQuestion={null}
        items={settled}
        liveItem={{ id: 'headless:live', role: 'assistant', text: 'Live two' }}
        live
        streaming
        onAnswer={onAnswer}
      />,
    )

    expect(transcriptBuilds).toHaveBeenCalledTimes(1)
    expect(transcriptBuilds).toHaveBeenCalledWith(settled)
    expect(initialViewportData).toBeDefined()
    expect(viewportData.at(-1)).toBe(initialViewportData)
    expect(markdownRenders.get('Settled answer 0')).toBe(1)
    expect(markdownRenders.get('Live one')).toBe(1)
    expect(markdownRenders.get('Live two')).toBe(1)
  })

  it('routes a memoized question row to the latest committed answer handler', async () => {
    const ask = fromState()
    const first = vi.fn(async () => {})
    const latest = vi.fn(async () => {})
    const { rerender } = render(
      <TranscriptList
        transcriptQuestion={null}
        items={[]}
        live
        pendingAsk={ask}
        onAnswer={first}
        answerInteractionId="ask:menu"
      />,
    )

    rerender(
      <TranscriptList
        transcriptQuestion={null}
        items={[]}
        live
        pendingAsk={ask}
        onAnswer={latest}
        answerInteractionId="ask:menu"
      />,
    )
    fireEvent.click(screen.getByLabelText('SQLite'))

    await waitFor(() => expect(latest).toHaveBeenCalledTimes(1))
    expect(first).not.toHaveBeenCalled()
  })

  it('does not leak a handler from a suspended concurrent render', async () => {
    const ask = fromState()
    const committed = vi.fn(async () => {})
    const abandoned = vi.fn(async () => {})
    const suspended = new Promise<never>(() => {})
    let attempted = false
    let beginAbandonedRender: (() => void) | undefined

    function SuspendAfterTranscript({ blocked }: { blocked: boolean }) {
      if (blocked) {
        attempted = true
        throw suspended
      }
      return null
    }

    function ConcurrentHarness() {
      const [answer, setAnswer] = useState(() => committed)
      const [blocked, setBlocked] = useState(false)
      beginAbandonedRender = () => {
        startTransition(() => {
          setAnswer(() => abandoned)
          setBlocked(true)
        })
      }
      return (
        <Suspense fallback={null}>
          <TranscriptList
            transcriptQuestion={null}
            items={[]}
            live
            pendingAsk={ask}
            onAnswer={answer}
            answerInteractionId="ask:menu"
          />
          <SuspendAfterTranscript blocked={blocked} />
        </Suspense>
      )
    }

    render(<ConcurrentHarness />)
    act(() => beginAbandonedRender?.())
    expect(attempted).toBe(true)

    fireEvent.click(screen.getByLabelText('Postgres'))

    await waitFor(() => expect(committed).toHaveBeenCalledTimes(1))
    expect(abandoned).not.toHaveBeenCalled()
  })
})

// Upstream also pinned its unified command-execution disclosure here
// (954b4c6b2a, "Expand <command>" / "Copy retained input"). The phone keeps
// dev/tf's Murmur transcript rows, which draw tool runs their own way.

// POD-2143: an oversized mail reaches the agent as a one-line inbox pointer
// with no body. The phone shows it as an envelope that says where the body
// went — never an empty card, never the person's own bubble.
it('renders an inbox pointer as a note whose opened well loads the body', () => {
  render(
    <TranscriptList
      transcriptQuestion={null}
      live={false}
      onAnswer={async () => {}}
      items={[
        {
          id: 'pointer',
          role: 'user',
          text:
            "[podium] 1 message(s) from issue:POD-2128 (msg_big) — run 'podium issue mail inbox' to read them, " +
            'then close your turn without repeating your last answer: no message if they needed ' +
            'nothing or only a reply, one sentence if you acted on them, more only if they change ' +
            'what you told the human; leave your standing offer as it is',
        },
      ]}
    />,
  )
  // The preview stays quiet; disclosure mounts the shared body reader.
  fireEvent.click(screen.getByLabelText(/^Open note from POD-2128/))
  expect(screen.getByText('Fetched pointer body')).toBeTruthy()
  expect(screen.queryByText(/podium issue mail inbox/)).toBeNull()
})

/**
 * WHAT A SENT BUBBLE SAYS (POD-4764). A message the server handed on toward the
 * agent used to read "sending…" until its text matched a transcript entry —
 * forever, when the harness rewrote it. The caption now says where the synced
 * record says it is, and a message the server says did not arrive offers
 * "Send again" (a new message), never "Try again".
 */
describe('TranscriptList pending delivery captions', () => {
  const turn = (over: Record<string, unknown>) =>
    ({ id: 'msg_1', text: 'ship it', ...over }) as never

  it('says "sent" for a message on its way, not "sending…"', () => {
    render(
      <TranscriptList
        transcriptQuestion={null}
        items={[]}
        live
        onAnswer={async () => {}}
        pendingTurns={[turn({ delivery: 'sent' })]}
      />,
    )
    expect(screen.getByText('sent')).toBeTruthy()
    expect(screen.queryByText('sending…')).toBeNull()
  })

  it('offers an inline failure mark and restores a server failure to the composer', () => {
    const onSendAgainPending = vi.fn()
    const onRetryPending = vi.fn()
    render(
      <TranscriptList
        transcriptQuestion={null}
        items={[]}
        live
        onAnswer={async () => {}}
        onRetryPending={onRetryPending}
        onSendAgainPending={onSendAgainPending}
        onDiscardPending={() => {}}
        pendingTurns={[turn({ failed: 'not delivered · session torn down', notice: 'failed' })]}
      />,
    )
    expect(screen.getByLabelText('Message not delivered')).toBeTruthy()
    expect(screen.queryByText('Try again')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Not Delivered — Tap to retry' }))
    expect(onSendAgainPending).toHaveBeenCalledTimes(1)
    expect(onRetryPending).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Dismiss')).toBeTruthy()
  })

  it('retries a local failure through the existing retry handler and keeps refused sends disabled', () => {
    const retry = vi.fn(),
      sendAgain = vi.fn()
    const view = render(
      <TranscriptList
        transcriptQuestion={null}
        items={[]}
        live
        onAnswer={async () => {}}
        onRetryPending={retry}
        onSendAgainPending={sendAgain}
        pendingTurns={[turn({ failed: 'Offline' })]}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Not Delivered — Tap to retry' }))
    expect(retry).toHaveBeenCalledWith(expect.objectContaining({ id: 'msg_1' }))
    expect(sendAgain).not.toHaveBeenCalled()
    view.rerender(
      <TranscriptList
        transcriptQuestion={null}
        items={[]}
        live
        onAnswer={async () => {}}
        onRetryPending={retry}
        onSendAgainPending={sendAgain}
        pendingTurns={[turn({ failed: 'Refused', retryable: false })]}
      />,
    )
    expect(screen.queryByRole('button', { name: /Tap to retry/ })).toBeNull()
    expect(screen.getByText('Not Delivered')).toBeTruthy()
  })

  it('says an unknown message may already have arrived before offering it again', () => {
    render(
      <TranscriptList
        transcriptQuestion={null}
        items={[]}
        live
        onAnswer={async () => {}}
        onSendAgainPending={() => {}}
        pendingTurns={[turn({ delivery: 'unknown', notice: 'unknown' })]}
      />,
    )
    expect(
      screen.getByText('It may already have arrived. Tap to review before sending again.'),
    ).toBeTruthy()
    expect(
      screen.getByRole('button', { name: 'Not Confirmed — Tap to review before sending again' }),
    ).toBeTruthy()
    expect(screen.queryByText('Not Delivered — Tap to retry')).toBeNull()
  })
})

it('a streamed replacement renders exactly the last message row', async () => {
  const { TranscriptLog } = await import('@podium/client-core/conversation')
  const { asSessionId } = await import('@podium/model')
  const transcript = new TranscriptLog({
    sessionId: asSessionId('streamed-row'),
    source: { read: async () => ({ items: [], hasMore: false }), subscribe: () => () => {} },
  })
  transcript.merge([
    { id: 'first', role: 'assistant', text: 'Settled first message' },
    { id: 'last', role: 'assistant', text: 'Streaming partial' },
  ])
  const view = render(
    <TranscriptList
      transcript={transcript}
      transcriptQuestion={null}
      live
      onAnswer={async () => {}}
    />,
  )
  expect(screen.getByText('Streaming partial')).toBeTruthy()
  const before = markdownRenders.get('Settled first message')
  const listPaints = viewportData.length
  markdownRenders.delete('Streaming final')
  act(() => transcript.merge([{ id: 'last', role: 'assistant', text: 'Streaming final' }]))
  await waitFor(() => expect(screen.getByText('Streaming final')).toBeTruthy())
  expect(markdownRenders.get('Streaming final')).toBe(1)
  expect(markdownRenders.get('Settled first message')).toBe(before)
  expect(viewportData.length).toBe(listPaints)
  view.unmount()
  transcript.dispose()
})

it('reveals the first streamed text through the existing row observer', async () => {
  const { TranscriptLog } = await import('@podium/client-core/conversation')
  const { asSessionId } = await import('@podium/model')
  const transcript = new TranscriptLog({
    sessionId: asSessionId('empty-streamed-row'),
    source: { read: async () => ({ items: [], hasMore: false }), subscribe: () => () => {} },
  })
  transcript.merge([{ id: 'last', role: 'assistant', text: '' }])
  const view = render(
    <TranscriptList
      transcript={transcript}
      transcriptQuestion={null}
      live
      onAnswer={async () => {}}
    />,
  )
  const listPaints = viewportData.length
  act(() => transcript.merge([{ id: 'last', role: 'assistant', text: 'First streamed text' }]))
  await waitFor(() => expect(screen.getByText('First streamed text')).toBeTruthy())
  expect(markdownRenders.get('First streamed text')).toBe(1)
  expect(viewportData.length).toBe(listPaints)
  view.unmount()
  transcript.dispose()
})

it('renders retained phone rows through stream, Find, envelope reshaping and paging without rebuilding history', async () => {
  const { MobileConversation } = await import('../lib/mobile-conversation')
  const { DraftStore } = await import('@podium/client-core/conversation')
  const { asSessionId } = await import('@podium/model')
  const drafts = new DraftStore({
    storage: { get: () => null, set: () => {} },
    hub: {
      on: () => () => {},
      sendDraftEdit: () => true,
    },
  })
  const seed: TranscriptItem = {
    id: 'answer',
    role: 'assistant',
    text: 'Settled answer',
    cursor: 'seed-cursor',
  }
  let page = { items: [seed], head: 'seed-cursor', hasMore: true }
  const conversation = new MobileConversation({
    sessionId: asSessionId('retained-phone'),
    drafts,
    transcript: {
      source: { read: async () => page, subscribe: () => () => {} },
      retainHistory: () => true,
    },
    sends: {
      createDeliveryId: () => 'delivery',
      deliver: async () => ({ state: 'sent' as const }),
    },
  })
  try {
    await conversation.start()
    const props = {
      transcript: conversation.transcript,
      presentation: conversation.presentation,
      transcriptQuestion: null,
      live: false,
      onAnswer: async () => {},
    }
    const view = render(<TranscriptList {...props} />)
    const data = viewportData.at(-1)
    expect(transcriptBuilds).not.toHaveBeenCalled()
    act(() => conversation.transcript.merge([{ ...seed, text: 'Streamed needle' }]))
    expect(screen.getByText('Streamed needle')).toBeTruthy()
    expect(viewportData.at(-1)).toBe(data)
    view.rerender(<TranscriptList {...props} findRequest={1} />)
    fireEvent.change(screen.getByLabelText('Find in transcript'), { target: { value: 'needle' } })
    expect(screen.getByText('1/1')).toBeTruthy()
    act(() =>
      conversation.transcript.merge([
        {
          id: 'message',
          role: 'user',
          text: '[podium message msg_one · from system:auto-continue · to your session]\nEnvelope needle\n[end podium message msg_one]',
        },
      ]),
    )
    expect(screen.getByText('Envelope needle')).toBeTruthy()
    page = {
      items: [{ id: 'older', role: 'user', text: 'Older page', cursor: 'older-cursor' }],
      head: 'older-cursor',
      hasMore: false,
    }
    await act(async () => conversation.transcript.loadOlder())
    expect(conversation.presentation.positionOfKey('answer')).toBe(1)
    expect(transcriptBuilds).not.toHaveBeenCalled()
  } finally {
    conversation.dispose()
    drafts.dispose()
  }
})

it('discloses note members of a mixed stretch on the phone', () => {
  const items: TranscriptItem[] = [
    {
      id: 'cmd',
      role: 'tool',
      text: '',
      toolName: 'Bash',
      toolInput: 'git status',
      toolResult: 'clean',
      toolExecution: {
        kind: 'commands',
        inputs: [{ kind: 'command', toolName: 'Bash', text: 'git status', capture: 'complete' }],
        status: 'completed',
        exitCode: 0,
        output: { capture: 'complete' },
      },
    },
    {
      id: 'note',
      role: 'user',
      text: '[podium message msg_mix · from system:steward · to issue:POD-2287]\nStatus\nneedle in the note\n[end podium message msg_mix]',
    },
  ]
  render(
    <TranscriptList
      items={items}
      live={false}
      transcriptQuestion={null}
      onAnswer={async () => {}}
    />,
  )
  expect(screen.queryByText(/needle in the note/)).toBeNull()
  fireEvent.click(screen.getByLabelText(/^Expand work run:/))
  expect(screen.queryByText(/needle in the note/)).toBeNull()
  fireEvent.click(screen.getByLabelText(/^Open note from system:steward|^Open note from steward/))
  expect(screen.getByText(/needle in the note/)).toBeTruthy()
  expect(
    screen.getByLabelText(/^Close note from system:steward|^Close note from steward/),
  ).toBeTruthy()
})
