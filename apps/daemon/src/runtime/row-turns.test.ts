import type { DeliveryJournal } from '@podium/harness/driver/host'
import type { AgentState, SessionId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { createRowTurns } from './row-turns'

const SESSION = 'session-row-turns' as SessionId
const T0 = '2026-12-31T08:55:47.239Z'
const T1 = '2026-12-31T08:55:52.516Z'
const T2 = '2026-12-31T08:56:30.000Z'

const working = (turnStartedAt: string): AgentState => ({
  state: 'working',
  since: turnStartedAt,
  turnStartedAt,
})
const idle = (turnStartedAt: string): AgentState => ({ state: 'idle', since: T2, turnStartedAt })

function fixture(initial: AgentState) {
  let state = initial
  const listeners = new Set<(sessionId: SessionId) => void>()
  const turns = createRowTurns({
    state: () => state,
    onStateChange: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  })
  const stored: DeliveryJournal = {
    read: () => undefined,
    store: vi.fn(),
    start: vi.fn(),
    clear: vi.fn(),
    record: vi.fn(),
  }
  return {
    stored,
    journal: turns.listening(SESSION, stored),
    of: (rowId: string) => turns.of(SESSION, rowId),
    set(next: AgentState) {
      state = next
      for (const listener of listeners) listener(SESSION)
    },
  }
}
const delivered = (rowId: string) => ({ t: 'delivery', rowId, outcome: 'delivered' }) as const

describe('which turn a typed message opened', () => {
  it('the next turn that opens, and never a later one', () => {
    const f = fixture(idle(T0))
    f.journal.start('m')
    expect(f.stored.start).toHaveBeenCalledWith('m')
    expect(f.of('m')).toEqual({})
    f.set(working(T1))
    expect(f.of('m')).toEqual({ turn: T1 })
    f.set(idle(T1))
    f.set(working(T2))
    expect(f.of('m')).toEqual({ turn: T1 })
  })

  it('a message steered into a running turn is of that turn once it is recorded there', () => {
    const f = fixture(working(T0))
    f.journal.start('m')
    expect(f.of('m')).toEqual({ turn: T0, provisional: true })
    f.journal.record(delivered('m'))
    f.set(idle(T0))
    f.set(working(T1))
    expect(f.of('m')).toEqual({ turn: T0, taken: true, recorded: true })
  })

  it('and of the next turn when the running one ended without recording it', () => {
    const f = fixture(working(T0))
    f.journal.start('m')
    f.set(idle(T0))
    f.set(working(T1))
    expect(f.of('m')).toEqual({ turn: T1 })
  })

  it('a refused attempt is forgotten, and a message that was not delivered never ran', () => {
    const f = fixture(idle(T0))
    f.journal.start('m')
    f.journal.clear('m')
    expect(f.of('m')).toBeUndefined()
    f.journal.start('m')
    f.journal.record({ t: 'delivery', rowId: 'm', outcome: 'failed' })
    f.set(working(T1))
    expect(f.of('m')).toEqual({ taken: true, neverRan: true })
  })
})
