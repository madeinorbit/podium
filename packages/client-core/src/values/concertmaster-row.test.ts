/**
 * The Concertmaster's murmur at row scale (POD-7705): from the session's state
 * alone, in the chat murmur's fixed phrases.
 */
import { describe, expect, it } from 'vitest'
import {
  type ConcertmasterRowSession,
  concertmasterAskWords,
  concertmasterRowMurmur,
} from './concertmaster-row'

const since = '2026-12-02T11:00:00.000Z'
const session = (patch: Partial<ConcertmasterRowSession> = {}): ConcertmasterRowSession =>
  ({ status: 'live', ...patch }) as ConcertmasterRowSession

describe('concertmasterRowMurmur', () => {
  it('says it is working, without naming a call it cannot see', () => {
    expect(
      concertmasterRowMurmur(
        session({ agentState: { phase: 'working', since, nativeSubagentCount: 0 } as never }),
      ),
    ).toMatchObject({ phrase: 'Working on it', tone: 'live', gesture: 'think' })
  })

  it('waits on its helpers when its turn ended with them still running', () => {
    expect(
      concertmasterRowMurmur(
        session({
          agentState: {
            phase: 'idle',
            since,
            idle: { kind: 'done' },
            awaitingSubagents: true,
            nativeSubagentCount: 1,
          } as never,
        }),
      ),
    ).toMatchObject({ phrase: 'Waiting on my helpers', tone: 'live' })
  })

  it('rests while hibernated, and says nothing while idle', () => {
    expect(concertmasterRowMurmur(session({ status: 'hibernated' }))).toMatchObject({
      phrase: 'Resting until you write',
      tone: 'resting',
      gesture: 'rest',
    })
    expect(
      concertmasterRowMurmur(
        session({
          agentState: {
            phase: 'idle',
            since,
            idle: { kind: 'done' },
            nativeSubagentCount: 0,
          } as never,
        }),
      ),
    ).toBeNull()
  })

  it('waits for its person on a question', () => {
    expect(
      concertmasterRowMurmur(
        session({ agentState: { phase: 'needs_user', since, nativeSubagentCount: 0 } as never }),
      ),
    ).toMatchObject({ tone: 'waiting', gesture: 'wait' })
  })
})

it('counts asks in plain words', () => {
  expect(concertmasterAskWords(1)).toBe('1 thing needs you')
  expect(concertmasterAskWords(3)).toBe('3 things need you')
})
