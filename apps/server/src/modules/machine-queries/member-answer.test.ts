/**
 * A MEMBER'S MACHINE ANSWER NAMES ONLY SESSIONS THE MEMBER MAY REACH (POD-8700).
 *
 * `use` of a machine is not reach to the sessions on it. The memory breakdown lists every
 * session's agent on the machine; a member's copy keeps the rows of their own sessions, and the
 * bytes of the rest join `otherBytes`, so the totals still add up and name nobody.
 */

import { asSessionId, asUserId, type SessionId } from '@podium/model'
import type { HostMemoryBreakdown } from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import type { SessionReach } from '../derived-family'
import { memberAnswer } from './queries'

const reachOnly = (...mine: string[]): SessionReach => ({
  owner: asUserId('user:bob'),
  reaches: async (id) => mine.includes(id),
  reachable: async (ids: readonly SessionId[]) => new Set(ids.filter((id) => mine.includes(id))),
})

const breakdown: HostMemoryBreakdown = {
  hostname: 'shared',
  sampledAt: '2026-12-13T00:00:00.000Z',
  supported: true,
  memory: { totalBytes: 1000, usedBytes: 600, availableBytes: 400 } as never,
  agents: [
    { sessionId: asSessionId('sess-alice'), bytes: 100, processCount: 2 },
    { sessionId: asSessionId('sess-bob'), bytes: 50, processCount: 1 },
  ],
  projects: [],
  otherBytes: 10,
}

describe('memberAnswer', () => {
  it("cuts the memory breakdown's agents to the asker's sessions and keeps the totals", async () => {
    const cut = (await memberAnswer(
      'host.memory-breakdown',
      breakdown,
      reachOnly('sess-bob'),
    )) as HostMemoryBreakdown
    expect(cut.agents.map((agent) => agent.sessionId)).toEqual(['sess-bob'])
    expect(cut.otherBytes).toBe(110)
    expect(JSON.stringify(cut)).not.toContain('sess-alice')
  })

  it('passes the answer of a kind that names no session through untouched', async () => {
    const answer = { status: 'ok' }
    expect(await memberAnswer('github.status', answer, reachOnly())).toBe(answer)
  })
})
