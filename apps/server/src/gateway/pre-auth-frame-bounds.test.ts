/**
 * A STRANGER'S FIRST FRAME COSTS NEXT TO NOTHING (POD-8679).
 *
 * `/daemon` and `/machine` parse a peer's first frame before any credential is
 * checked, and a machine process serves many workspaces. Before this, one 1 MiB
 * `peerHello` with ~524k wrong-typed `bindingSessionIds` made zod 3 build an
 * issue per element: 0.6 s of blocked event loop and +260 MB per frame. The frame
 * is now counted by hand and refused before any schema walks it.
 */

import { asMachineId, MACHINE_SESSIONS_MAX } from '@podium/model'
import { DAEMON_WIRE_VERSION } from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import {
  createDaemonAcceptor,
  createMachineSupervisorAcceptor,
  prepareDaemonFrame,
} from './peer-handshake'
import { CLIENT_MESSAGE_BYTES } from './socket-limits'

/** A first frame of `count` copies of `element` in `bindingSessionIds`, at most 1 MiB. */
function hostileHello(element: string, count: number): string {
  const head = `{"type":"peerHello","v":${DAEMON_WIRE_VERSION},"peerRole":"machine","caps":[],"credential":{"kind":"machineKey","machineHint":"${asMachineId('m')}"},"bindingSessionIds":[`
  const raw = `${head}${Array(count).fill(element).join(',')}]}`
  expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(CLIENT_MESSAGE_BYTES)
  return raw
}

const machines = () => ({ installationId: 'installation-a', authenticateDaemon: vi.fn() })

describe('a pre-authentication frame too large for a hello', () => {
  it.each([
    ['wrong-typed elements', '0', 500_000],
    ['valid elements', '"a"', 250_000],
  ])('is refused in under 50 ms with %s, before any credential is looked at', async (_, element, count) => {
    const raw = hostileHello(element, count)
    for (const create of [createDaemonAcceptor, createMachineSupervisorAcceptor]) {
      const deps = machines()
      const acceptor = create({ machines: deps, connectionId: 'connection-a' })
      await prepareDaemonFrame(acceptor, hostileHello('0', 10)) // warm the code paths
      const started = performance.now()
      const { outcome } = await prepareDaemonFrame(
        create({ machines: deps, connectionId: 'connection-b' }),
        raw,
      )
      const elapsed = performance.now() - started
      expect(outcome).toEqual({
        kind: 'rejected',
        reply: { type: 'peerHelloRejected', reason: 'malformed-hello' },
      })
      expect(elapsed).toBeLessThan(50)
      expect(deps.authenticateDaemon).not.toHaveBeenCalled()
    }
  })

  it('still reaches the challenge for a hello holding a full session inventory', async () => {
    const ids = Array.from({ length: MACHINE_SESSIONS_MAX }, (_, i) => `"${i}"`)
    const raw = hostileHello(ids.join(','), 1)
    const { outcome } = await prepareDaemonFrame(
      createDaemonAcceptor({ machines: machines(), connectionId: 'connection-a' }),
      raw,
    )
    expect(outcome.kind).toBe('challenge')
  })

  it('refuses a hello with one session more than a machine can hold', async () => {
    const ids = Array.from({ length: MACHINE_SESSIONS_MAX + 1 }, (_, i) => `"${i}"`)
    const { outcome } = await prepareDaemonFrame(
      createDaemonAcceptor({ machines: machines(), connectionId: 'connection-a' }),
      hostileHello(ids.join(','), 1),
    )
    expect(outcome.kind).toBe('rejected')
  })
})
