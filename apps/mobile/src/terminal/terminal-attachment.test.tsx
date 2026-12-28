import { asSessionId } from '@podium/model'
import type { MountSessionOptions } from '@podium/terminal-client/session-mount'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import TerminalDom from './TerminalDom'
import { initialBridgeState, type TerminalDomHandle } from './terminal-dom-bridge'

vi.mock('expo/dom', async () => ({
  useDOMImperativeHandle: (await import('react')).useImperativeHandle,
}))
vi.mock('@podium/terminal-client/session-mount', () => ({
  mountSession: (_el: HTMLDivElement, options: MountSessionOptions) => {
    const connection = options.hub.attach(options.sessionId, {
      onState: (state) => options.onState?.(state),
    })
    options.onReady?.()
    return {
      connection,
      view: {
        focus: () => {},
        write: (_text: string, done: () => void) => done(),
        onScroll: () => () => {},
      },
      setActive: () => {},
      setAppearance: () => {},
      dispose: () => options.hub.detach(options.sessionId),
    }
  },
}))

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

it('waits for the server grid, offers a new attachment for missing output and clears on first bytes', async () => {
  vi.useFakeTimers()
  const ref = createRef<TerminalDomHandle>()
  const sessionId = asSessionId('waiting-shell')
  const attach = vi.fn(async () => {})
  const detach = vi.fn(async () => {})
  const input = vi.fn(async () => {})
  const control = vi.fn(async () => {})
  render(
    <TerminalDom
      ref={ref}
      sessionId={sessionId}
      connected
      active
      spawnPending={false}
      cols={80}
      rows={24}
      onAttachTerminal={attach}
      onDetachTerminal={detach}
      onOutputConsumed={async () => {}}
      onSendInput={input}
      onViewportRequest={async () => {}}
      onControlState={control}
    />,
  )
  await act(async () => vi.advanceTimersByTimeAsync(5100))
  expect(attach).toHaveBeenCalledOnce()
  expect(screen.getByText('Attaching terminal…')).toBeTruthy()
  expect(control).toHaveBeenLastCalledWith(expect.objectContaining({ ready: false }))
  const grid = { ...initialBridgeState(sessionId), connected: true, cols: 61, rows: 44 }
  const receiveGrid = () =>
    ref.current?.output({ id: 1, events: [{ type: 'state', state: grid }, { type: 'attached' }] })
  act(receiveGrid)
  expect(screen.getByText('Waiting for terminal output…')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
  await act(async () => vi.advanceTimersByTimeAsync(100))
  expect(detach).toHaveBeenCalledOnce()
  expect(attach).toHaveBeenCalledTimes(2)
  expect(screen.queryByText('Reconnect')).toBeNull()
  act(receiveGrid)
  await act(async () => vi.advanceTimersByTimeAsync(5100))
  expect(screen.getByText('Reconnect')).toBeTruthy()
  act(() => ref.current?.output({ id: 2, events: [{ type: 'frame', data: 'QQ==' }] }))
  expect(screen.queryByRole('status')).toBeNull()
  expect(input).not.toHaveBeenCalled()
})
