/**
 * A THROWN send is `unverified`, with or without a durable row (POD-4884).
 *
 * The server releases a durable row's reservation when the daemon answers
 * `refused / not_running`, reading it as proof nothing was typed — true for
 * "no handle", the readiness window. A throw out of `handle.send` proves no
 * such thing: it may follow the row's admission. So the durable arm says
 * `unverified` and the server keeps custody (confirm-or-fail). Direct sends
 * can also throw after a write; only a pre-write refusal proves a "no".
 */

import type { AgentSessionHandle } from '@podium/harness/driver/host'
import { asSessionId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { DeliveryUnprovenError } from '../../../../packages/harness/src/driver/errors'
import { memoryMarkers, SessionAccessStore } from '../control/access'
import type { DaemonContext } from '../control/context'
import { sendRuntimeTurn } from './handlers'

const SESSION = asSessionId('s-send-throw')

function daemonWithThrowingSend(error = new Error('engine socket closed after admission')) {
  const handle = {
    binding: { sessionId: SESSION, driver: 'stub', harness: 'codex' },
    send: vi.fn(async () => {
      throw error
    }),
  } as unknown as AgentSessionHandle
  const ctx = {
    access: new SessionAccessStore({ markers: memoryMarkers() }),
    agentRuntime: { handleFor: () => handle },
  } as unknown as DaemonContext
  return { handle, ctx }
}

describe('a send that throws is answered with what is true', () => {
  it('a DURABLE row is unverified: the throw may follow its admission', async () => {
    const d = daemonWithThrowingSend()
    const receipt = await sendRuntimeTurn(d.ctx, {
      turnId: 'row-1',
      rowId: 'row-1',
      deliveryRecovery: false,
      sessionId: SESSION,
      text: 'the queued prompt',
      origin: 'controller',
      delivery: 'when-ready',
    })

    expect(d.handle.send).toHaveBeenCalledTimes(1)
    expect(receipt).toMatchObject({ outcome: 'unverified', deliveredAs: 'when-ready' })
  })

  it.each([
    new DeliveryUnprovenError('codex turn/start', new Error('pipe dropped after the write')),
    new Error('unexpected failure after the write'),
  ])('a direct send that throws %s is unverified, never refused', async (error) => {
    const d = daemonWithThrowingSend(error)
    const receipt = await sendRuntimeTurn(d.ctx, {
      turnId: 'plain-1',
      sessionId: SESSION,
      text: 'a plain send',
      origin: 'controller',
      delivery: 'when-ready',
    })

    expect(d.handle.send).toHaveBeenCalledTimes(1)
    expect(receipt).toMatchObject({
      outcome: 'unverified',
      deliveredAs: 'when-ready',
      verificationWindowMs: 0,
    })
  })

  it('a missing session is refused before the driver can write anything', async () => {
    const d = daemonWithThrowingSend()
    d.ctx.agentRuntime = { handleFor: () => undefined } as never
    const receipt = await sendRuntimeTurn(d.ctx, {
      turnId: 'missing-1',
      sessionId: SESSION,
      text: 'cannot be typed',
      origin: 'controller',
      delivery: 'when-ready',
    })

    expect(d.handle.send).not.toHaveBeenCalled()
    expect(receipt).toEqual({
      outcome: 'refused',
      refusal: { reason: 'not_running', detail: 'session is not behind the runtime contract' },
    })
  })
})
