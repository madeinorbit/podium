/**
 * A CONCERTMASTER'S OPEN ASK MAKES ITS SESSION WAIT FOR ITS PERSON (POD-7536),
 * on the shared session model every surface reads (sidebar row, tab dot, deck
 * word, motion timer), and only while the `concertmaster` feature is on.
 */

import { attentionGroup } from '@podium/client-core/focus'
import { agentBadge, motionPhase, sessionDotTone } from '@podium/client-core/values'
import type { SeatSessionFacts } from '@podium/model/browser'
import { describe, expect, it } from 'vitest'
import { seedInstancePreferences } from './instance-preferences-fixture'
import { reportAgents } from './live-fixture'
import { MobxPool } from './pool'
import type { SliceSession } from './shared/slice-types'
import { sidebarSessionFacts } from './worklist/sidebar-row'

const stamp = '2026-12-02T11:00:00.000Z'
const asked = '2026-12-02T10:00:00.000Z'
const row = (patch: object = {}) =>
  ({
    sessionId: 'cm',
    cwd: '/lane',
    agentKind: 'claude-code',
    status: 'live',
    archived: false,
    createdAt: stamp,
    lastActiveAt: stamp,
    concertmaster: true,
    agentState: { state: 'idle', since: stamp, outcome: 'done' },
    ...patch,
  }) as SliceSession

function poolWith(value: SliceSession, feature: boolean) {
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: Date.parse(stamp) })
  reportAgents(pool)
  pool.apply({
    type: 'replace',
    rows: [{ kind: 'session', id: value.sessionId, value: value as never }],
  })
  // After the replace, which clears the pool. An edge feature: listed on the
  // edge channel, then on as its person set it.
  seedInstancePreferences(pool, {
    deployment: { updateChannel: 'edge' },
    experimental: { concertmaster: feature },
  })
  return pool.sessionObject(value.sessionId)
}

describe("a Concertmaster's open ask", () => {
  it('reads as waiting for its person on the session model, anchored at the ask', () => {
    const model = poolWith(row({ concertmasterAskedAt: asked }), true)
    expect(model.concertmasterAskedAt).toBe(asked)
    expect(model.attentionGroup).toBe('needsYou')
    expect(model.motion).toBe('waiting')
    expect(model.waitingTimer.sinceMs).toBe(Date.parse(asked))
    expect(sessionDotTone(model as never)).toBe('attention')
  })

  it('raises nothing while the feature is off', () => {
    const model = poolWith(row({ concertmasterAskedAt: asked }), false)
    expect(model.concertmasterAskedAt).toBeUndefined()
    expect(model.attentionGroup).toBe('idle')
    expect(model.motion).toBe('done')
  })

  it('is gone when no ask is open', () => {
    const model = poolWith(row(), true)
    expect(model.concertmasterAskedAt).toBeUndefined()
    expect(model.motion).toBe('done')
  })

  it('the sidebar rules read it as a non-offer ask, even while the agent works', () => {
    const working = row({
      concertmasterAskedAt: asked,
      agentState: { state: 'working', since: stamp },
    })
    const facts = working as SeatSessionFacts
    expect(attentionGroup(facts)).toBe('needsYou')
    expect(motionPhase(facts, false)).toBe('waiting')
    // A closed task is Done, including a seat that used to have an open ask.
    expect(motionPhase(facts, true)).toBe('done')
    expect(sidebarSessionFacts(working).waitingOpen?.sinceMs).toBe(Date.parse(asked))
    expect(agentBadge(working as never)).toMatchObject({ tone: 'attention', label: 'Needs you' })
  })
})
