import { asSessionId } from '@podium/model'
import type { DurableAttachment } from '@podium/process/screen'
import { describe, expect, it, vi } from 'vitest'
import { createFrameGuard } from '../frame-guards'
import { attachTestTerminal, testSessions } from '../session/testing.js'
import { memoryMarkers, SessionAccessStore } from './access'
import type { DaemonContext } from './context'
import { dispatchNativeInputBytes } from './native-terminal-input'

const sessionId = asSessionId('native-input')
const bytes = Buffer.from('echo hello\r')
function world(contracted: boolean, bridged: boolean) {
  const writeBytes = vi.fn()
  const bridge = {
    pid: 1,
    onFrame: () => () => {},
    onTitle: () => () => {},
    onExit: () => () => {},
    write: () => {},
    writeBytes,
    resize: () => {},
    dispose: () => {},
  } as unknown as DurableAttachment
  const input = vi.fn(() => true)
  const hibernationInput = vi.fn()
  const recordInputOrigin = vi.fn()
  const sessions = testSessions()
  sessions.ensure(sessionId).nativeRequested = true
  const ctx = {
    send: vi.fn(),
    agentRuntime: { has: () => contracted },
    sessions,
    clientTerminals: { input },
    observers: { recordInputOrigin },
    hibernation: { input: hibernationInput },
    bindingStore: { isQuarantined: () => false },
    access: new SessionAccessStore({ markers: memoryMarkers() }),
  } as unknown as DaemonContext
  if (bridged) attachTestTerminal(ctx, sessionId, bridge)
  return { ctx, bridge: { writeBytes }, input, recordInputOrigin, hibernationInput }
}

describe.each(['base64', 'binary'] as const)('%s input frames', (transport) => {
  it.each([true, false])('mark keystrokes typed exactly once with bridge=%s', (bridged) => {
    const w = world(true, bridged)
    const guard = createFrameGuard(w.ctx)
    // Typing counts before Enter is pressed, through either PTY transport.
    const keystroke = Buffer.from('x')
    if (transport === 'binary') {
      guard.receiveBinaryInput(
        {
          v: 1,
          type: 'ptyInput',
          sessionId,
          inputOrigin: 'human',
          input: { stream: 'fixture', seq: 1, clientId: 'fixture-connection' },
        },
        keystroke,
      )
    } else {
      guard.receive(
        Buffer.from(
          JSON.stringify({
            type: 'input',
            sessionId,
            inputOrigin: 'human',
            input: { stream: 'fixture', seq: 1, clientId: 'fixture-connection' },
            data: keystroke.toString('base64'),
          }),
        ),
      )
    }
    if (bridged) {
      expect(w.bridge.writeBytes).toHaveBeenCalledExactlyOnceWith(keystroke)
      expect(w.input).not.toHaveBeenCalled()
    } else {
      expect(w.input).toHaveBeenCalledExactlyOnceWith(sessionId, keystroke)
      expect(w.bridge.writeBytes).not.toHaveBeenCalled()
    }
    expect(w.hibernationInput).toHaveBeenCalledExactlyOnceWith(sessionId)
    expect(w.recordInputOrigin).not.toHaveBeenCalled()
  })
})

describe('native host byte boundary', () => {
  it.each([
    true,
    false,
  ])('accepts human bytes with contract=%s and no native client', (contracted) => {
    const w = world(contracted, true)
    if (!contracted) delete w.ctx.agentRuntime
    dispatchNativeInputBytes(
      w.ctx,
      {
        sessionId,
        inputOrigin: 'human',
        input: { stream: 'fixture', seq: 1, clientId: 'fixture-connection' },
      },
      bytes,
    )
    expect(w.bridge.writeBytes).toHaveBeenCalledWith(bytes)
    expect(w.input).not.toHaveBeenCalled()
    expect(w.recordInputOrigin).toHaveBeenCalledWith(sessionId, 'human')
    expect(w.hibernationInput).toHaveBeenCalledExactlyOnceWith(sessionId)
  })

  it.each([
    'controller',
    'steward',
    'mail',
    'auto_continue',
    'system',
    'provider',
    'unknown',
    undefined,
  ] as const)('refuses programmatic or unspecified origin %s on both contract surfaces', (inputOrigin) => {
    for (const bridged of [true, false]) {
      const w = world(true, bridged)
      dispatchNativeInputBytes(
        w.ctx,
        {
          sessionId,
          inputOrigin,
          input: { stream: 'fixture', seq: 1, clientId: 'fixture-connection' },
        },
        bytes,
      )
      expect(w.bridge.writeBytes).not.toHaveBeenCalled()
      expect(w.input).not.toHaveBeenCalled()
      expect(w.recordInputOrigin).not.toHaveBeenCalled()
      expect(w.hibernationInput).not.toHaveBeenCalled()
    }
  })

  it('requires both a native request and an accepting generation', () => {
    const w = world(true, false)
    w.ctx.sessions.get(sessionId)!.nativeRequested = false
    dispatchNativeInputBytes(
      w.ctx,
      {
        sessionId,
        inputOrigin: 'human',
        input: { stream: 'fixture', seq: 1, clientId: 'fixture-connection' },
      },
      bytes,
    )
    expect(w.input).not.toHaveBeenCalled()
    expect(w.hibernationInput).not.toHaveBeenCalled()
    w.ctx.sessions.get(sessionId)!.nativeRequested = true
    w.input.mockReturnValue(false)
    dispatchNativeInputBytes(
      w.ctx,
      {
        sessionId,
        inputOrigin: 'human',
        input: { stream: 'fixture', seq: 1, clientId: 'fixture-connection' },
      },
      bytes,
    )
    expect(w.recordInputOrigin).not.toHaveBeenCalled()
    expect(w.hibernationInput).not.toHaveBeenCalled()
    w.input.mockReturnValue(true)
    dispatchNativeInputBytes(
      w.ctx,
      {
        sessionId,
        inputOrigin: 'human',
        input: { stream: 'fixture', seq: 1, clientId: 'fixture-connection' },
      },
      bytes,
    )
    expect(w.input).toHaveBeenLastCalledWith(sessionId, bytes)
    expect(w.hibernationInput).toHaveBeenCalledExactlyOnceWith(sessionId)
  })

  it.each([true, false])('does not mark empty input typed with bridge=%s', (bridged) => {
    const w = world(true, bridged)
    dispatchNativeInputBytes(
      w.ctx,
      {
        sessionId,
        inputOrigin: 'human',
        input: { stream: 'fixture', seq: 1, clientId: 'fixture-connection' },
      },
      Buffer.alloc(0),
    )
    expect(w.bridge.writeBytes).not.toHaveBeenCalled()
    expect(w.input).not.toHaveBeenCalled()
    expect(w.hibernationInput).not.toHaveBeenCalled()
  })
})

it('acknowledges after native acceptance, deduplicates replay on a replacement connection, and retries an unavailable terminal', () => {
  const w = world(true, false)
  w.ctx.send = vi.fn()
  const metadata = {
    sessionId,
    inputOrigin: 'human' as const,
    input: { stream: 'one-device', seq: 1, clientId: 'old-connection' },
  }
  w.input.mockReturnValue(false)
  dispatchNativeInputBytes(w.ctx, metadata, bytes)
  expect(w.ctx.send).toHaveBeenLastCalledWith({
    type: 'terminalInputResult',
    sessionId,
    clientId: 'old-connection',
    input: { stream: 'one-device', seq: 1 },
    outcome: 'retry',
  })
  w.input.mockReturnValue(true)
  dispatchNativeInputBytes(w.ctx, metadata, bytes)
  expect(w.ctx.send).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'accepted' }))
  dispatchNativeInputBytes(
    w.ctx,
    { ...metadata, input: { ...metadata.input, clientId: 'new-connection' } },
    bytes,
  )
  expect(w.input).toHaveBeenCalledTimes(2)
  expect(w.ctx.send).toHaveBeenLastCalledWith(
    expect.objectContaining({ clientId: 'new-connection', outcome: 'accepted' }),
  )
})

it('never types human input without a delivery receipt', () => {
  const w = world(true, true)
  dispatchNativeInputBytes(w.ctx, { sessionId, inputOrigin: 'human' }, bytes)
  expect(w.bridge.writeBytes).not.toHaveBeenCalled()
  expect(w.input).not.toHaveBeenCalled()
  expect(w.ctx.send).not.toHaveBeenCalled()
})
