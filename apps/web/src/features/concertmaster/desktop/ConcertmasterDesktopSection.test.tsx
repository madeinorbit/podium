// @vitest-environment happy-dom
/**
 * TAKE OVER OPENS THE LARGE VIEW, HAND BACK CLOSES IT (POD-7724).
 *
 * The section drawn for a live desktop: the person's Take over opens the
 * enlarged overlay once the machine confirms, and Hand back, from the overlay
 * or from the section, closes it.
 */
import type { TopicState } from '@podium/client-core/socket-transport'
import type { DesktopAction, DesktopActionResult, DesktopTopicPayload } from '@podium/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { ConcertmasterDesktopBody } from './ConcertmasterDesktopSection'
import { DesktopView } from './desktop-view'

const LIVE = { state: 'live' as const, width: 1280, height: 800 }

function liveDesktop() {
  let onState: ((state: TopicState<DesktopTopicPayload>) => void) | undefined
  const hub = {
    subscribeTopic: (_kind: string, _id: string, listener: { onState?: typeof onState }) => {
      onState = listener.onState
      return () => {}
    },
  }
  let revision = 1
  const answers: ((result: DesktopActionResult) => void)[] = []
  const actions: DesktopAction[] = []
  const view = new DesktopView(
    hub as never,
    (action) =>
      new Promise<DesktopActionResult>((resolve) => {
        actions.push(action)
        answers.push(resolve)
      }),
    's1',
  )
  view.open()
  onState?.({ status: 'value', value: { ...LIVE, revision }, position: { epoch: 'e', seq: 1 } })
  /** The machine answers the newest action. */
  const answer = async (desktop: Partial<DesktopTopicPayload>, ok = true) => {
    revision += 1
    await act(async () => {
      answers.shift()?.({ ok, desktop: { ...LIVE, revision, ...desktop } })
    })
  }
  return { view, actions, answer }
}

const overlay = () => screen.queryByTestId('concertmaster-desktop-overlay')

describe('ConcertmasterDesktopBody (POD-7724)', () => {
  afterEach(() => cleanup())

  it('Take over opens the large view; Hand back in it closes it', async () => {
    const { view, actions, answer } = liveDesktop()
    render(<ConcertmasterDesktopBody view={view} />)
    expect(overlay()).toBeNull()

    fireEvent.click(screen.getByTestId('concertmaster-desktop-takeover'))
    expect(actions.at(-1)).toEqual({ kind: 'takeover', on: true })
    await answer({ takenOver: true })
    const open = overlay()
    expect(open).not.toBeNull()
    expect(open?.textContent).toContain('You have control')
    // The keys go to the enlarged screen.
    expect(document.activeElement).toBe(
      open?.querySelector('[data-testid="concertmaster-desktop-screen"]'),
    )

    const handBack = open?.querySelector<HTMLElement>(
      '[data-testid="concertmaster-desktop-handback"]',
    )
    expect(handBack).toBeTruthy()
    fireEvent.click(handBack as HTMLElement)
    expect(actions.at(-1)).toEqual({ kind: 'takeover', on: false })
    // Closed at once, before the machine answers.
    expect(overlay()).toBeNull()
    await answer({ takenOver: false })
    expect(overlay()).toBeNull()
    expect(screen.getByTestId('concertmaster-desktop-takeover')).toBeTruthy()
  })

  it('Hand back from the section closes it too, and Take over opens it every time', async () => {
    const { view, answer } = liveDesktop()
    render(<ConcertmasterDesktopBody view={view} />)
    fireEvent.click(screen.getByTestId('concertmaster-desktop-takeover'))
    await answer({ takenOver: true })
    fireEvent.click(screen.getByText('Bring it back here'))
    expect(overlay()).toBeNull()
    fireEvent.click(screen.getByTestId('concertmaster-desktop-handback'))
    await answer({ takenOver: false })
    expect(overlay()).toBeNull()
    fireEvent.click(screen.getByTestId('concertmaster-desktop-takeover'))
    await answer({ takenOver: true })
    expect(overlay()).not.toBeNull()
  })

  it('a refused take over leaves the section as it was', async () => {
    const { view, answer } = liveDesktop()
    render(<ConcertmasterDesktopBody view={view} />)
    fireEvent.click(screen.getByTestId('concertmaster-desktop-takeover'))
    await answer({}, false)
    expect(overlay()).toBeNull()
    expect(screen.getByTestId('concertmaster-desktop-takeover')).toBeTruthy()
  })
})
