import type { AgentState, SessionId, UserId } from '@podium/model'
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

const state = (state: AgentState['state'], outcome?: AgentState['outcome']): AgentState => ({
  state,
  since: new Date(NOW).toISOString(),
  ...(outcome ? { outcome } : {}),
})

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
  next: AgentState = state('idle', 'done'),
  prev: AgentState | undefined = state('working'),
) => attention.stateChanged({ sessionId: SESSION, ownerUserId: OWNER, prev, next })

describe('ConcertmasterAttention', () => {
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

  it('leaves a request the agent-state path already notified, and an interrupt, alone', async () => {
    const r = rig({ latest: say('e1', 'Result') })
    await turnEnd(r.attention, state('blocked'))
    await turnEnd(r.attention, state('idle', 'interrupted'))
    expect(r.raised).toEqual([])
    // Still unclaimed: the next real turn end notifies it.
    await turnEnd(r.attention)
    expect(r.raised).toHaveLength(1)
  })

  it('speaks of a turn that ended with a question in plain text, an ordinary end: nothing else does', async () => {
    const r = rig({ latest: say('e1', 'Which one?') })
    await turnEnd(r.attention, state('idle', 'done'))
    expect(r.raised).toMatchObject([{ body: 'Which one?' }])
  })

  it('needs an owner to notify', async () => {
    const r = rig({ latest: say('e1', 'Result') })
    await r.attention.stateChanged({
      sessionId: SESSION,
      prev: state('working'),
      next: state('idle', 'done'),
    })
    expect(r.raised).toEqual([])
  })
})

describe('endsTurn', () => {
  it('is a move into idle from anything else, never the first report', () => {
    expect(endsTurn(state('working'), state('idle', 'done'))).toBe(true)
    expect(endsTurn(state('blocked'), state('idle', 'done'))).toBe(true)
    expect(endsTurn(undefined, state('idle', 'done'))).toBe(false)
    expect(endsTurn(state('idle'), state('idle', 'done'))).toBe(false)
    expect(endsTurn(state('idle'), state('working'))).toBe(false)
    // A session's first report finds an unknown state: idle at its prompt, or a turn it names.
    const idle = state('idle', 'done')
    expect(endsTurn(state('unknown'), idle)).toBe(false)
    expect(endsTurn(state('unknown'), { ...idle, turnFinishedAt: idle.since })).toBe(true)
    expect(endsTurn(state('working'), state('idle', 'interrupted'))).toBe(false)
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
