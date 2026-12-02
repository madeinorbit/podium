import type { AgentRuntimeState, SessionId, UserId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import type { ConcertmasterEntryRow } from '../../store/concertmaster'
import {
  CONCERTMASTER_RESULT_TTL_MS,
  ConcertmasterAttention,
  type ConcertmasterAttentionNotice,
  concertmasterResultFact,
  endsTurn,
  noticeLine,
} from './attention'

const SESSION = 'ses_cm' as SessionId
const OWNER = 'usr_owner' as UserId
const NOW = Date.parse('2026-12-02T12:00:00.000Z')

const state = (phase: AgentRuntimeState['phase'], idle?: AgentRuntimeState['idle']) =>
  ({
    phase,
    since: new Date(NOW).toISOString(),
    nativeSubagentCount: 0,
    ...(idle ? { idle } : {}),
  }) as AgentRuntimeState

const say = (id: string, body: string, ageMs = 1000): ConcertmasterEntryRow => ({
  id,
  sessionId: SESSION,
  kind: 'say',
  body,
  createdAt: new Date(NOW - ageMs).toISOString(),
  artifacts: null,
  senderUserId: null,
  attachments: null,
  number: null,
  askKind: null,
  detail: null,
  options: null,
  status: null,
  answer: null,
  settledAt: null,
  settledBy: null,
})

function rig(options: { concertmaster?: boolean; latest?: ConcertmasterEntryRow } = {}) {
  const raised: ConcertmasterAttentionNotice[] = []
  const claims = new Map<string, number>()
  const rig = {
    raised,
    claims,
    latest: options.latest,
    attention: undefined as unknown as ConcertmasterAttention,
  }
  rig.attention = new ConcertmasterAttention({
    isConcertmaster: async () => options.concertmaster ?? true,
    session: async () => ({ ownerUserId: OWNER, name: 'Maestro' }),
    latestSay: async () => rig.latest,
    claim: async (factKey, target, ttlMs) => {
      const key = `${factKey}|${target}`
      if (claims.has(key)) return false
      claims.set(key, ttlMs)
      return true
    },
    raise: (notice) => raised.push(notice),
    now: () => NOW,
  })
  return rig
}

const turnEnd = (
  attention: ConcertmasterAttention,
  next: AgentRuntimeState = state('idle', { kind: 'done' }),
  prev: AgentRuntimeState | undefined = state('working'),
) => attention.stateChanged({ sessionId: SESSION, ownerUserId: OWNER, prev, next })

describe('ConcertmasterAttention', () => {
  it('raises "needs you" with the ask as its body when an ask opens', async () => {
    const r = rig()
    await r.attention.asked(SESSION, { number: 3, title: 'Ship today?' })
    expect(r.raised).toEqual([
      { sessionId: SESSION, ownerUserId: OWNER, title: 'Maestro needs you', body: 'Ship today?' },
    ])
  })

  it("notifies a turn's last say once, claiming it for a week", async () => {
    const r = rig({ latest: say('e1', 'The fix is merged.\nmore detail') })
    await turnEnd(r.attention)
    expect(r.raised).toEqual([
      { sessionId: SESSION, ownerUserId: OWNER, title: 'Maestro', body: 'The fix is merged.' },
    ])
    expect(r.claims.get(`${concertmasterResultFact('e1')}|${SESSION}`)).toBe(
      CONCERTMASTER_RESULT_TTL_MS,
    )
    // The same say at the next turn end, or a repeated report: nothing more.
    await turnEnd(r.attention)
    expect(r.raised).toHaveLength(1)
    // A new say in a later turn notifies again.
    r.latest = say('e2', 'Tests are green.')
    await turnEnd(r.attention)
    expect(r.raised.map((n) => n.body)).toEqual(['The fix is merged.', 'Tests are green.'])
  })

  it('notifies nothing for a session with no say (an ack is never one)', async () => {
    const r = rig()
    await turnEnd(r.attention)
    expect(r.raised).toEqual([])
  })

  it('notifies nothing while the session is no Concertmaster or the feature is off', async () => {
    const r = rig({ concertmaster: false, latest: say('e1', 'Result') })
    await turnEnd(r.attention)
    expect(r.raised).toEqual([])
    expect(r.claims.size).toBe(0)
  })

  it('never notifies a say older than its claim can be remembered', async () => {
    const r = rig({ latest: say('e1', 'Old result', CONCERTMASTER_RESULT_TTL_MS + 1) })
    await turnEnd(r.attention)
    expect(r.raised).toEqual([])
  })

  it('leaves a turn end the agent-state path already notified, and an interrupt, alone', async () => {
    const r = rig({ latest: say('e1', 'Result') })
    await turnEnd(r.attention, state('idle', { kind: 'question' }))
    await turnEnd(r.attention, state('idle', { kind: 'approval' }))
    await turnEnd(r.attention, state('idle', { kind: 'interrupted' }))
    expect(r.raised).toEqual([])
    // Still unclaimed: the next real turn end notifies it.
    await turnEnd(r.attention)
    expect(r.raised).toHaveLength(1)
  })

  it('needs an owner to notify', async () => {
    const r = rig({ latest: say('e1', 'Result') })
    await r.attention.stateChanged({
      sessionId: SESSION,
      prev: state('working'),
      next: state('idle', { kind: 'done' }),
    })
    expect(r.raised).toEqual([])
  })
})

describe('endsTurn', () => {
  it('is a move into idle from anything else, never the first report', () => {
    expect(endsTurn(state('working'), state('idle', { kind: 'done' }))).toBe(true)
    expect(endsTurn(state('needs_user'), state('idle', { kind: 'open_todos' }))).toBe(true)
    expect(endsTurn(undefined, state('idle', { kind: 'done' }))).toBe(false)
    expect(endsTurn(state('idle'), state('idle', { kind: 'done' }))).toBe(false)
    expect(endsTurn(state('idle'), state('working'))).toBe(false)
    expect(endsTurn(state('working'), state('idle', { kind: 'interrupted' }))).toBe(false)
  })
})

describe('noticeLine', () => {
  it('is the first non-empty line, capped', () => {
    expect(noticeLine('\n  First line  \nsecond')).toBe('First line')
    const long = noticeLine('x'.repeat(500))
    expect(long).toHaveLength(200)
    expect(long.endsWith('…')).toBe(true)
  })
})
