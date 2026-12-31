import type { SessionCallbacks } from '@podium/client-core/socket-transport'
import { asSessionId } from '@podium/model'
import { act, cleanup, render } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type TerminalDom from './TerminalDom'
import { initialBridgeState, type TerminalDomBatch } from './terminal-dom-bridge'

const SESSION = asSessionId('native-output-fixture')
const native = vi.hoisted(() => ({
  props: undefined as ComponentProps<typeof TerminalDom> | undefined,
  callbacks: undefined as SessionCallbacks | undefined,
  output: vi.fn(),
  available: true,
  takeControl: vi.fn(),
  release: vi.fn(),
  hub: { attach: vi.fn(), detach: vi.fn(), registerRenderedSession: vi.fn() },
  connection: { state: vi.fn(), sendInput: vi.fn(), sendViewportRequest: vi.fn() },
}))
vi.mock('../client/hooks', () => ({ useHub: () => native.hub, useConnected: () => true }))
vi.mock('../client/use-session-context', () => ({
  useSessionContextNoTerminal: () => false,
  useSessionContextOfflineMachine: () => undefined,
  useSessionContextGeometry: () => undefined,
  useSessionContextSpawnPending: () => false,
}))
vi.mock('../hooks/useKeyboardHeight', () => ({ useKeyboardLift: () => 0 }))
vi.mock('../hooks/useReduceMotion', () => ({ useReduceMotion: () => true }))
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
vi.mock('./TerminalDom', async () => {
  const { useImperativeHandle } = await import('react')
  return {
    default: (props: ComponentProps<typeof TerminalDom>) => {
      native.props = props
      useImperativeHandle(props.ref, () => ({
        get output() {
          return native.available ? native.output : (undefined as unknown as typeof native.output)
        },
        takeControl: native.takeControl,
      }))
      return <div />
    },
  }
})
const { TerminalPane } = await import('./TerminalPane.native')
beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  native.available = true
  native.connection.state.mockReturnValue(initialBridgeState(SESSION))
  native.hub.attach.mockImplementation((_id, callbacks) => {
    native.callbacks = callbacks
    return native.connection
  })
  native.hub.registerRenderedSession.mockReturnValue(native.release)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('native pane output wiring', () => {
  it('retains the first state and replay until Expo registers the output method', async () => {
    native.available = false
    render(<TerminalPane sessionId={SESSION} active />)
    await native.props?.onAttachTerminal()
    vi.runOnlyPendingTimers()
    native.callbacks?.onAttached?.()
    native.callbacks?.onFrame?.(new Uint8Array([65]))
    vi.runOnlyPendingTimers()
    expect(native.output).not.toHaveBeenCalled()

    native.available = true
    const view = { role: 'spectator' as const, ready: false, cols: undefined, rows: undefined }
    await native.props?.onControlState(view)
    vi.runOnlyPendingTimers()
    expect(native.output).toHaveBeenCalledOnce()
    const first = native.output.mock.calls[0]?.[0] as TerminalDomBatch
    expect(first.events.map((event) => event.type)).toEqual(['state', 'attached', 'frame'])
    native.callbacks?.onReset?.()
    await native.props?.onControlState(view)
    vi.runOnlyPendingTimers()
    expect(native.output).toHaveBeenCalledOnce()
    await native.props?.onOutputConsumed(first.id)
    vi.runOnlyPendingTimers()
    expect(native.output).toHaveBeenCalledTimes(2)
  })

  it('queues hub output, routes input/control/viewport directly, and cancels output on native unmount', async () => {
    const onControlState = vi.fn()
    const mounted = render(
      <TerminalPane sessionId={SESSION} active onControlState={onControlState} />,
    )
    await act(async () => {
      await native.props?.onAttachTerminal()
    })
    expect(native.hub.registerRenderedSession).toHaveBeenCalledWith(SESSION, {
      mode: 'native',
      focused: true,
    })
    native.callbacks?.onFrame?.(new Uint8Array(64 * 1024))
    expect(native.output).not.toHaveBeenCalled()
    await native.props?.onSendInput('x\r')
    const viewport = {
      geometry: { cols: 62, rows: 36 },
      visible: true,
      mode: 'native' as const,
      claimControl: true,
    }
    await native.props?.onViewportRequest(viewport)
    await native.props?.onControlState({
      role: 'spectator',
      ready: true,
      cols: undefined,
      rows: undefined,
    })
    onControlState.mock.calls[0]?.[0].takeControl()
    expect(native.takeControl).toHaveBeenCalledOnce()
    expect(native.connection.sendInput).toHaveBeenCalledWith('x\r')
    expect(native.connection.sendViewportRequest).toHaveBeenCalledWith(viewport)
    vi.runOnlyPendingTimers()
    expect(native.output).toHaveBeenCalledOnce()
    vi.runOnlyPendingTimers()
    expect(native.output).toHaveBeenCalledOnce()
    const batch = native.output.mock.calls[0]?.[0] as TerminalDomBatch
    await native.props?.onOutputConsumed(batch.id)
    mounted.unmount()
    vi.runAllTimers()
    native.callbacks?.onFrame?.(new Uint8Array([1]))
    vi.runAllTimers()
    expect(native.output).toHaveBeenCalledOnce()
    expect(native.release).toHaveBeenCalledOnce()
    expect(native.hub.detach).toHaveBeenCalledWith(SESSION)
  })

  it('rejects a previous attach acknowledgement and continues output while inactive without a renderer lease', async () => {
    render(<TerminalPane sessionId={SESSION} active={false} />)
    await native.props?.onAttachTerminal()
    native.callbacks?.onFrame?.(new Uint8Array(64 * 1024))
    vi.runOnlyPendingTimers()
    const old = native.output.mock.calls[0]?.[0] as TerminalDomBatch
    await native.props?.onDetachTerminal()
    await native.props?.onAttachTerminal()
    native.callbacks?.onFrame?.(new Uint8Array(64 * 1024))
    vi.runOnlyPendingTimers()
    await native.props?.onOutputConsumed(old.id)
    vi.runOnlyPendingTimers()
    expect(native.output).toHaveBeenCalledTimes(2)
    const current = native.output.mock.calls[1]?.[0] as TerminalDomBatch
    await native.props?.onOutputConsumed(current.id)
    vi.runOnlyPendingTimers()
    expect(native.output).toHaveBeenCalledTimes(3)
    expect(native.hub.registerRenderedSession).not.toHaveBeenCalled()
  })
})
