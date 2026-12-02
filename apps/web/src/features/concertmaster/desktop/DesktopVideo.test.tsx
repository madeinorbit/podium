import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { Window as HappyWindow } from 'happy-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DesktopVideo } from './DesktopVideo'

const settings = (window as unknown as HappyWindow).happyDOM.settings
let loadFrames = settings.disableIframePageLoading
let disabledSuccess = settings.handleDisabledFileLoadingAsSuccess
beforeEach(() => {
  loadFrames = settings.disableIframePageLoading
  settings.disableIframePageLoading = true
  disabledSuccess = settings.handleDisabledFileLoadingAsSuccess
  settings.handleDisabledFileLoadingAsSuccess = true
})
afterEach(() => {
  cleanup()
  settings.disableIframePageLoading = loadFrames
  settings.handleDisabledFileLoadingAsSuccess = disabledSuccess
  vi.useRealTimers()
})

const url = 'https://podium.test/desktop-stream/workspace/work/session/session/'

describe('desktop video connection', () => {
  it('accepts status only from its own frame and origin', () => {
    const changed = vi.fn()
    render(<DesktopVideo url={url} onConnectionChange={changed} />)
    const frame = screen.getByTitle('Live Concertmaster desktop') as HTMLIFrameElement
    const message = (source: Window | null, origin: string, live: boolean) =>
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source,
            origin,
            data: { type: 'podium-desktop-stream', live },
          }),
        )
      })
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
    message(window, 'null', true)
    message(frame.contentWindow, 'https://other.test', true)
    expect(changed).not.toHaveBeenCalledWith(true)
    message(frame.contentWindow, 'null', true)
    expect(changed).toHaveBeenLastCalledWith(true)
    expect(screen.queryByRole('status')).toBeNull()
    message(frame.contentWindow, 'null', false)
    expect(changed).toHaveBeenLastCalledWith(false)
    expect(screen.getByRole('status').textContent).toMatch(/Reconnecting/)
  })

  it('bounds retries and lets the person restart a failed connection', async () => {
    vi.useFakeTimers()
    render(<DesktopVideo url={url} onConnectionChange={() => {}} />)
    for (let attempt = 0; attempt < 5; attempt++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000)
      })
    }
    expect(screen.getByRole('status').textContent).toMatch(/Connection interrupted/)
    expect(screen.queryByTitle('Live Concertmaster desktop')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(screen.getByTitle('Live Concertmaster desktop')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toMatch(/Connecting/)
  })
})
