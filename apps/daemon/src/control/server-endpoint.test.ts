/**
 * A RESUME NEVER UNDOES A COMMIT (POD-8122). The old server asks a daemon to resume when it
 * lost the answer to that daemon's commit and still sees its link. A daemon that wrote the new
 * server's URL and has not yet closed that link answers "already committed" with the URL and
 * stays committed; one that did not commit resumes as before.
 */
import { DAEMON_WIRE_VERSION } from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import type { DaemonContext } from './context'
import { serverEndpointHandlers } from './server-endpoint'

const TRANSFER = '00000000-0000-4000-8000-000000000003'
const PUBLIC_URL = 'https://new.example.test'

function daemon(committed: string | undefined) {
  const events: string[] = []
  const sent: DaemonMessage[] = []
  const ctx = {
    send: (msg: DaemonMessage) => {
      events.push('send')
      sent.push(msg)
    },
    committedServerEndpoint: () => committed,
    resumeServerEndpoint: () => void events.push('resume'),
  } as unknown as DaemonContext
  return { ctx, events, sent }
}

const resume = {
  type: 'serverEndpointResumeRequest',
  requestId: 'sm-move-1',
  transferId: TRANSFER,
} as const

describe('serverEndpointResumeRequest', () => {
  it('a committed daemon answers "already committed" with its URL and does not resume', () => {
    const d = daemon(PUBLIC_URL)
    serverEndpointHandlers.serverEndpointResumeRequest(d.ctx, resume)
    expect(d.events).toEqual(['send'])
    expect(d.sent).toEqual([
      {
        type: 'serverEndpointResult',
        requestId: 'sm-move-1',
        transferId: TRANSFER,
        operation: 'resume',
        ok: false,
        publicUrl: PUBLIC_URL,
        error: `already committed to ${PUBLIC_URL}; not resumed`,
      },
    ])
  })

  it('a daemon that did not commit answers first, then releases its hold', () => {
    const d = daemon(undefined)
    serverEndpointHandlers.serverEndpointResumeRequest(d.ctx, resume)
    expect(d.events).toEqual(['send', 'resume'])
    expect(d.sent).toEqual([
      {
        type: 'serverEndpointResult',
        requestId: 'sm-move-1',
        transferId: TRANSFER,
        operation: 'resume',
        ok: true,
      },
    ])
  })
})

/**
 * A MOVE TO PODIUM CLOUD NAMES THE OLDEST DAEMON IT SERVES (POD-9041). A daemon below it refuses
 * the probe with a plain reason, before it holds anything; one at or above it probes as before,
 * and a hosted probe names no candidate machine.
 */
describe('serverEndpointProbeRequest with a daemon wire floor', () => {
  function prober() {
    const sent: DaemonMessage[] = []
    const probed: unknown[] = []
    const ctx = {
      send: (msg: DaemonMessage) => void sent.push(msg),
      probeServerTransferCandidate: async (input: unknown) => void probed.push(input),
      quiesceServerEndpoint: () => {},
    } as unknown as DaemonContext
    return { ctx, sent, probed }
  }
  const probe = (minDaemonWireVersion: number) =>
    ({
      type: 'serverEndpointProbeRequest',
      requestId: 'sm-probe-1',
      transferId: TRANSFER,
      publicUrl: PUBLIC_URL,
      reachabilityToken: 'r'.repeat(40),
      minDaemonWireVersion,
    }) as const

  it('refuses below the floor, naming both versions, and probes nothing', async () => {
    const d = prober()
    serverEndpointHandlers.serverEndpointProbeRequest(d.ctx, probe(DAEMON_WIRE_VERSION + 1))
    await vi.waitFor(() => expect(d.sent).toHaveLength(1))
    expect(d.probed).toEqual([])
    expect(d.sent).toEqual([
      expect.objectContaining({
        type: 'serverEndpointResult',
        operation: 'probe',
        ok: false,
        error: expect.stringContaining(
          `daemon wire version ${DAEMON_WIRE_VERSION}; the new server needs ${DAEMON_WIRE_VERSION + 1} or later. Update this machine first.`,
        ),
      }),
    ])
  })

  it('at the floor probes the hosted address with no candidate machine', async () => {
    const d = prober()
    serverEndpointHandlers.serverEndpointProbeRequest(d.ctx, probe(DAEMON_WIRE_VERSION))
    await vi.waitFor(() => expect(d.sent).toHaveLength(1))
    expect(d.probed).toEqual([
      { transferId: TRANSFER, publicUrl: PUBLIC_URL, reachabilityToken: 'r'.repeat(40) },
    ])
    expect(d.sent).toEqual([expect.objectContaining({ operation: 'probe', ok: true })])
  })
})
