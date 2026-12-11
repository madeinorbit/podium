/**
 * A RESUME NEVER UNDOES A COMMIT (POD-8122). The old server asks a daemon to resume when it
 * lost the answer to that daemon's commit and still sees its link. A daemon that wrote the new
 * server's URL and has not yet closed that link answers "already committed" with the URL and
 * stays committed; one that did not commit resumes as before.
 */
import type { DaemonMessage } from '@podium/protocol/daemon'
import { describe, expect, it } from 'vitest'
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
