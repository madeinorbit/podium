import { asSessionId } from '@podium/model'
import type { DurableAttachment } from '@podium/process/screen'
import { describe, expect, it, vi } from 'vitest'
import { createFrameGuard } from '../frame-guards'
import { attachTestTerminal, testSessions } from '../session/testing.js'
import { memoryMarkers, SessionAccessStore } from './access'
import type { DaemonContext } from './context'
import { dispatchInputBytes } from './legacy-terminal-input'

const sessionId = asSessionId('legacy-input')
const bytes = Buffer.from('prompt\r')

function world(contracted: boolean, bridged: boolean) {
  const writeBytes = vi.fn()
  const attachment = {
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
  const activityInput = vi.fn()
  const hibernationInput = vi.fn()
  const recordInputOrigin = vi.fn()
  const sessions = testSessions()
  sessions.ensure(sessionId).nativeRequested = true
  const ctx = {
    agentRuntime: { has: () => contracted },
    sessions,
    clientTerminals: { input },
    observers: { recordInputOrigin },
    hibernation: { input: hibernationInput },
    activity: { input: activityInput },
    bindingStore: { isQuarantined: () => false },
    access: new SessionAccessStore({ markers: memoryMarkers() }),
  } as unknown as DaemonContext
  if (bridged) attachTestTerminal(ctx, sessionId, attachment)
  return { ctx, writeBytes, input, recordInputOrigin, hibernationInput, activityInput }
}

describe('contracted automation refusal', () => {
  // POD-4279 deleted server agent typing, interrupts, answers and sends: a
  // contracted session's automation arrives as runtime verbs, never as input
  // frames. Accepting a frame here would type over the driver's own injection.
  // Flip the sessionIsBehindContract check off and contracted automation is
  // typed into the agent's PTY behind the driver's back. The check asks every
  // registry (not one family), so this holds for terminal and server families
  // alike.
  it('refuses automation for a contracted session even with a bridge', () => {
    const w = world(true, true)
    dispatchInputBytes(w.ctx, { sessionId, inputOrigin: 'controller' }, bytes)
    expect(w.writeBytes).not.toHaveBeenCalled()
    expect(w.input).not.toHaveBeenCalled()
    expect(w.recordInputOrigin).not.toHaveBeenCalled()
    expect(w.hibernationInput).not.toHaveBeenCalled()
  })

  // Driverless hosts (POD-4278: shells, logins, profile-less and older unbound
  // peers) have no runtime verbs; the bridge is their only transport. Flip the
  // bridge write off and shell input stops working.
  it.each([
    'base64',
    'binary',
  ] as const)('keeps driverless %s controller input untyped', (transport) => {
    const w = world(false, true)
    const guard = createFrameGuard(w.ctx)
    if (transport === 'binary') {
      guard.receiveBinaryInput(
        { v: 1, type: 'ptyInput', sessionId, inputOrigin: 'controller' },
        bytes,
      )
    } else {
      guard.receive(
        Buffer.from(
          JSON.stringify({
            type: 'input',
            sessionId,
            inputOrigin: 'controller',
            data: bytes.toString('base64'),
          }),
        ),
      )
    }
    expect(w.writeBytes).toHaveBeenCalledExactlyOnceWith(bytes)
    expect(w.recordInputOrigin).toHaveBeenCalledExactlyOnceWith(sessionId, 'controller')
    expect(w.activityInput).toHaveBeenCalledExactlyOnceWith(sessionId, 'controller', bytes)
    expect(w.hibernationInput).not.toHaveBeenCalled()
  })

  it('writes nowhere without a bridge, contracted or not', () => {
    for (const contracted of [true, false]) {
      const w = world(contracted, false)
      dispatchInputBytes(w.ctx, { sessionId, inputOrigin: 'controller' }, bytes)
      expect(w.writeBytes).not.toHaveBeenCalled()
      expect(w.input).not.toHaveBeenCalled()
      expect(w.hibernationInput).not.toHaveBeenCalled()
    }
  })

  it('does not mark empty automation input typed', () => {
    const w = world(false, true)
    dispatchInputBytes(w.ctx, { sessionId, inputOrigin: 'controller' }, Buffer.alloc(0))
    expect(w.writeBytes).not.toHaveBeenCalled()
    expect(w.hibernationInput).not.toHaveBeenCalled()
  })
})
