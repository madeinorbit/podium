import { describe, expect, it } from 'vitest'
import type { AgentState } from '../entities/agent-state'
import { coordinatedSeat, messageWaiting, type SeatSessionFacts } from './seat-attention'
import {
  coordinatedWord,
  countedWord,
  counterChildren,
  countsAsWorking,
  leafTasks,
  rollUpTaskStandings,
  type SeatStandings,
  type SessionWord,
  type SessionWordFacts,
  seatStandings,
  sessionStanding,
  sessionWord,
  standingText,
  TASK_WORD_FILTERS,
  type TaskStanding,
  type TaskWord,
  type TaskWordFacts,
  tallyTaskWords,
  taskHidden,
  taskStanding,
  type WordTree,
} from './state-word'

const live = (
  state: AgentState['state'],
  over: Partial<SessionWordFacts> = {},
): SessionWordFacts => ({
  status: 'live',
  machineOnline: true,
  agentState: { state },
  ...over,
})

describe('sessionWord (D5)', () => {
  it('Working: working, or starting for a message that waits', () => {
    expect(sessionWord(live('working'))).toBe('working')
    expect(sessionWord({ status: 'starting', messageWaiting: true })).toBe('working')
    expect(sessionWord({ status: 'starting' })).toBe('idle')
  })

  it('a message waits in the queue, or travels with the start', () => {
    expect(messageWaiting({ queuedMessageCount: 1 })).toBe(true)
    expect(messageWaiting({ startsWithPrompt: true, status: 'starting' })).toBe(true)
    // The mark stays on the record; after the start it says nothing.
    expect(messageWaiting({ startsWithPrompt: true, status: 'live' })).toBe(false)
    expect(messageWaiting({ queuedMessageCount: 0, startsWithPrompt: false })).toBe(false)
    expect(messageWaiting({})).toBe(false)
    // It says nothing of an agent that reported.
    expect(
      sessionWord({
        status: 'live',
        messageWaiting: true,
        agentState: { state: 'idle', outcome: 'done' },
      }),
    ).toBe('idle')
  })

  it('a state that is only the last thing heard is stale, whatever the link says', () => {
    const heard = (state: AgentState['state'], over: Partial<SessionWordFacts> = {}) =>
      sessionStanding(live(state, { agentStateLive: false, ...over }))
    expect(heard('working')).toEqual({ word: 'working', stale: true })
    expect(heard('idle')).toEqual({ word: 'idle', stale: false })
    expect(heard('blocked')).toEqual({ word: 'needs-you', stale: false })
    // Neither a start nor a shell says it through the agent's state.
    expect(heard('unknown', { status: 'starting', messageWaiting: true }).stale).toBe(false)
    expect(heard('unknown', { agentKind: 'shell', busy: true }).stale).toBe(false)
  })

  it('a lost link makes no work: Idle stays Idle, Working goes stale', () => {
    for (const machineOnline of [false, undefined]) {
      expect(sessionStanding(live('idle', { machineOnline }))).toEqual({
        word: 'idle',
        stale: false,
      })
      const working = sessionStanding(live('working', { machineOnline }))
      expect(working).toEqual({ word: 'working', stale: true })
      expect(countsAsWorking(working)).toBe(false)
    }
    expect(countsAsWorking(sessionStanding(live('working', { machineOnline: true })))).toBe(true)
  })

  it('Waiting: no turn runs, but a command or a timer does; a background agent is Working', () => {
    const left = (waitingOn: object, machineOnline = true) =>
      sessionStanding({
        status: 'live',
        machineOnline,
        agentState: { state: 'idle', waitingOn, outcome: 'done' },
      })
    expect(left({ agents: 0, commands: 1, timers: 0 })).toEqual({ word: 'waiting', stale: false })
    expect(left({ agents: 0, commands: 0, timers: 1 }).word).toBe('waiting')
    expect(left({ agents: 1, commands: 1, timers: 0 }).word).toBe('working')
    expect(left({ agents: 0, commands: 0, timers: 0 }).word).toBe('idle')
    expect(left({ agents: 0, commands: 1, timers: 0 }, false)).toEqual({
      word: 'waiting',
      stale: true,
    })
    expect(
      sessionWord({
        status: 'hibernated',
        agentState: { state: 'idle', waitingOn: { commands: 1 }, outcome: 'done' },
      }),
    ).toBe('idle')
  })

  it('a parked or exited process is never Working, whatever its last state', () => {
    expect(sessionWord({ status: 'hibernated', agentState: { state: 'working' } })).toBe('idle')
    expect(
      sessionWord({ status: 'exited', stopReason: 'self', agentState: { state: 'working' } }),
    ).toBe('done')
  })

  it('Idle: the turn finished and the process is alive or hibernated', () => {
    expect(sessionWord(live('idle', { agentState: { state: 'idle', outcome: 'done' } }))).toBe(
      'idle',
    )
    expect(sessionWord(live('idle', { agentState: { state: 'idle', outcome: 'done' } }))).toBe(
      'idle',
    )
    expect(
      sessionWord({ status: 'hibernated', agentState: { state: 'idle', outcome: 'done' } }),
    ).toBe('idle')
  })

  it('a shell has no agent state: Working while it is busy, else Idle', () => {
    const shell = { agentKind: 'shell', status: 'live' }
    expect(sessionWord({ ...shell, busy: true })).toBe('working')
    expect(sessionWord({ ...shell, busy: false })).toBe('idle')
    expect(sessionWord(shell)).toBe('idle')
  })

  it('Unknown: it runs and its agent has reported nothing', () => {
    expect(sessionWord({ status: 'live' })).toBe('unknown')
    expect(sessionWord({ status: 'live', agentKind: 'codex', busy: true })).toBe('unknown')
    expect(sessionWord(live('unknown'))).toBe('unknown')
    expect(sessionWord({ status: 'hibernated' })).toBe('idle')
  })

  it('a live agent that has reported nothing yet still starts for the message that waits', () => {
    const woken = { status: 'live', machineOnline: true, queuedMessageCount: 1 }
    for (const agentState of [undefined, { state: 'unknown' }] as const)
      for (const agentStateLive of [undefined, false])
        expect(sessionStanding({ ...woken, agentState, agentStateLive })).toEqual({
          word: 'working',
          stale: false,
        })
    // One that never reports is not Working for ever because a prompt started it.
    expect(sessionWord({ status: 'live', machineOnline: true, startsWithPrompt: true })).toBe(
      'unknown',
    )
    // Nor is it work that nobody saw, once its machine is gone.
    expect(sessionWord({ ...woken, machineOnline: false })).toBe('unknown')
    expect(sessionWord(live('idle', { queuedMessageCount: 1 }))).toBe('idle')
  })

  it('Needs you: a question dialog, a permission request, or a pending offer', () => {
    expect(sessionWord(live('blocked'))).toBe('needs-you')
    // How a turn ended is no request (POD-9385).
    for (const outcome of ['done', 'interrupted'] as const)
      expect(sessionWord(live('idle', { agentState: { state: 'idle', outcome } }))).toBe('idle')
    expect(sessionWord(live('working', { offer: { message: 'merge?' } }))).toBe('needs-you')
    expect(sessionWord(live('idle'), { pendingInteractions: 1 })).toBe('needs-you')
    expect(sessionWord({ status: 'hibernated', agentState: { state: 'blocked' } })).toBe(
      'needs-you',
    )
  })

  it('an offer outlives the process; a question read from the state does not', () => {
    expect(sessionWord({ status: 'exited', stopReason: 'self', offer: { message: 'x' } })).toBe(
      'needs-you',
    )
    expect(
      sessionWord({ status: 'exited', stopReason: 'self', agentState: { state: 'blocked' } }),
    ).toBe('done')
  })

  it('Error: an agent error, a crash, out-of-memory, or a failed start', () => {
    expect(sessionWord(live('error'))).toBe('error')
    expect(sessionWord({ status: 'exited', stopReason: 'exited', exitCode: 137 })).toBe('error')
    expect(sessionWord({ status: 'exited', stopReason: 'oom', exitCode: 0 })).toBe('error')
    expect(sessionWord({ status: 'exited', exitCode: -1 })).toBe('error')
    expect(sessionWord({ status: 'exited', spawnFailure: 'ENOENT' })).toBe('error')
  })

  it('Error outranks an offer: the session cannot act on it', () => {
    expect(sessionWord(live('error', { offer: { message: 'x' } }))).toBe('error')
  })

  it('Done: stopped by itself, its parent or the user, whatever the exit code', () => {
    expect(sessionWord({ status: 'exited', stopReason: 'self', exitCode: 0 })).toBe('done')
    expect(sessionWord({ status: 'exited', stopReason: 'parent', exitCode: 143 })).toBe('done')
    expect(sessionWord({ status: 'exited', stopReason: 'forced', exitCode: 143 })).toBe('done')
    expect(sessionWord({ status: 'exited', stopReason: 'exited', exitCode: 0 })).toBe('done')
    expect(sessionWord({ ...live('working'), archived: true })).toBe('done')
  })

  it('closing the issue clears Error and Needs you', () => {
    expect(sessionWord(live('error'), { issueClosed: true })).toBe('done')
    expect(sessionWord(live('blocked', { offer: {} }), { issueClosed: true })).toBe('done')
  })
})

const open: TaskWordFacts = { type: 'task', stage: 'backlog' }

describe("a Concertmaster's open ask (POD-7536)", () => {
  const ASKED = '2026-12-02T10:00:00.000Z'
  it('is Needs you while the agent works, idles or is parked, and asks as a delegate too', () => {
    expect(sessionWord(live('working', { concertmasterAskedAt: ASKED }))).toBe('needs-you')
    expect(
      sessionWord(
        live('idle', {
          agentState: { state: 'idle', outcome: 'done' },
          concertmasterAskedAt: ASKED,
        }),
      ),
    ).toBe('needs-you')
    expect(sessionWord({ status: 'exited', stopReason: 'self', concertmasterAskedAt: ASKED })).toBe(
      'needs-you',
    )
    expect(
      seatStandings(live('idle', { concertmasterAskedAt: ASKED }), {}, false).delegate.word,
    ).toBe('needs-you')
    // Closing still outranks it, as it does every ask.
    expect(sessionWord(live('idle', { concertmasterAskedAt: ASKED }), { issueClosed: true })).toBe(
      'done',
    )
    // No open ask: the word it had before.
    expect(sessionWord(live('working'))).toBe('working')
  })

  it('waits from when the oldest open ask was opened', () => {
    const seat = coordinatedSeat(
      {
        status: 'live',
        agentState: { state: 'idle', since: '2026-12-02T11:00:00.000Z', outcome: 'done' },
        concertmasterAskedAt: ASKED,
      } satisfies SeatSessionFacts,
      'delegate',
    )
    expect(seat.asks).toBe(true)
    expect(seat.asksSince).toBe(Date.parse(ASKED))
  })
})

const fresh = <T extends TaskWord>(word: T) => ({ word, stale: false })

describe('taskStanding (D6)', () => {
  it('ranks Error > Needs you > Working > Idle', () => {
    const all = [fresh('idle'), fresh('working'), fresh('needs-you'), fresh('error')]
    expect(taskStanding(open, { sessions: all }).word).toBe('error')
    expect(taskStanding(open, { sessions: all.slice(0, 3) }).word).toBe('needs-you')
    expect(taskStanding(open, { sessions: all.slice(0, 2) }).word).toBe('working')
    expect(taskStanding(open, { sessions: [fresh('idle'), fresh('done')] }).word).toBe('idle')
  })

  it('Error ranks above Working (overturns POD-1601)', () => {
    expect(taskStanding(open, { sessions: [fresh('working'), fresh('error')] }).word).toBe('error')
  })

  it('rolls up sub-issues: a parent shows its most urgent descendant', () => {
    expect(
      taskStanding(open, { children: [fresh('done'), fresh('needs-you'), fresh('working')] }).word,
    ).toBe('needs-you')
    expect(
      taskStanding(open, { sessions: [fresh('working')], children: [fresh('error')] }).word,
    ).toBe('error')
    expect(taskStanding(open, { children: [fresh('blocked'), fresh('not-started')] }).word).toBe(
      'blocked',
    )
  })

  it('Done only when the issue is closed, never because the children are', () => {
    expect(taskStanding({ ...open, stage: 'done' }, { sessions: [fresh('error')] }).word).toBe(
      'done',
    )
    expect(taskStanding({ ...open, closedReason: 'cancelled' }).word).toBe('done')
    expect(taskStanding(open, { children: [fresh('done'), fresh('done')] }).word).toBe('idle')
  })

  it('a phase is Done once all its sub-issues are, closed or not (POD-2178)', () => {
    const phase = { ...open, type: 'phase' }
    expect(taskStanding(phase, { children: [fresh('done'), fresh('done')] }).word).toBe('done')
    expect(taskStanding(phase, { sessions: [fresh('idle')], children: [fresh('done')] }).word).toBe(
      'done',
    )
    // An empty phase is a placeholder, not finished work.
    expect(taskStanding(phase).word).toBe('not-started')
    expect(taskStanding(phase, { children: [fresh('done'), fresh('not-started')] }).word).toBe(
      'idle',
    )
    // A lead still working or asking keeps the phase open.
    expect(
      taskStanding(phase, { sessions: [fresh('needs-you')], children: [fresh('done')] }).word,
    ).toBe('needs-you')
    expect(
      taskStanding(phase, { sessions: [fresh('working')], children: [fresh('done')] }).word,
    ).toBe('working')
    // The phase's own request to a human still asks.
    expect(taskStanding({ ...phase, needsHuman: true }, { children: [fresh('done')] }).word).toBe(
      'needs-you',
    )
  })

  it('cancelled, duplicate and superseded count as done and are hidden', () => {
    for (const closedReason of ['cancelled', 'duplicate', 'superseded']) {
      expect(taskHidden({ ...open, stage: 'done', closedReason })).toBe(true)
    }
    expect(taskHidden({ ...open, stage: 'done', closedReason: 'done' })).toBe(false)
    expect(taskHidden({ ...open, closedReason: null })).toBe(false)
  })

  it('a started task with nothing running reads Idle, never stalled or retired', () => {
    expect(taskStanding(open, { sessions: [fresh('done')] }).word).toBe('idle')
    expect(taskStanding({ ...open, stage: 'review' }).word).toBe('idle')
    expect(taskStanding({ ...open, stage: 'in_progress' }).word).toBe('idle')
  })

  it('Blocked: an unmet dependency and nothing running', () => {
    expect(taskStanding({ ...open, blocked: true }).word).toBe('blocked')
    expect(taskStanding({ ...open, blocked: true }, { sessions: [fresh('done')] }).word).toBe(
      'blocked',
    )
    expect(taskStanding({ ...open, stage: 'review', blocked: true }).word).toBe('blocked')
    expect(taskStanding({ ...open, blocked: true }, { sessions: [fresh('idle')] }).word).toBe(
      'idle',
    )
    expect(taskStanding({ ...open, blocked: true }, { sessions: [fresh('working')] }).word).toBe(
      'working',
    )
  })

  it('an open decision and an explicit needs-human flag read Needs you', () => {
    expect(taskStanding({ ...open, type: 'decision' }).word).toBe('needs-you')
    expect(taskStanding({ ...open, type: 'decision', blocked: true }).word).toBe('needs-you')
    expect(taskStanding({ ...open, type: 'decision', closedReason: 'done' }).word).toBe('done')
    expect(taskStanding({ ...open, needsHuman: true }).word).toBe('needs-you')
  })

  it('review alone is not Needs you: the offer posted with it is', () => {
    expect(taskStanding({ ...open, stage: 'review' }, { sessions: [fresh('done')] }).word).toBe(
      'idle',
    )
    expect(
      taskStanding({ ...open, stage: 'review' }, { sessions: [fresh('needs-you')] }).word,
    ).toBe('needs-you')
  })

  it('Not started: nothing taken up, nothing below', () => {
    expect(taskStanding(open).word).toBe('not-started')
    expect(taskStanding({ ...open, stage: 'proposed' }).word).toBe('not-started')
    expect(taskStanding(open, { children: [fresh('not-started')] }).word).toBe('not-started')
  })
})

// mission
// ├── A (phase "Build")
// │   ├── A1  closed
// │   ├── A2  working session
// │   │   └── A2a  blocked
// │   └── A3  cancelled
// ├── B  needs-you session
// └── C  (phase, empty)
type Node = TaskWordFacts & { children?: string[]; sessions?: SessionWord[] }
const NODES: Record<string, Node> = {
  mission: { type: 'task', stage: 'in_progress', children: ['A', 'B', 'C'] },
  A: { type: 'phase', stage: 'backlog', children: ['A1', 'A2', 'A3'] },
  A1: { type: 'task', stage: 'done', closedReason: 'done', sessions: ['done'] },
  A2: { type: 'task', stage: 'in_progress', children: ['A2a'], sessions: ['working'] },
  A2a: { type: 'task', stage: 'backlog', blocked: true },
  A3: { type: 'task', stage: 'done', closedReason: 'cancelled' },
  B: { type: 'task', stage: 'in_progress', sessions: ['needs-you'] },
  C: { type: 'phase', stage: 'backlog' },
}
const TREE: WordTree<string> = {
  task: (id) => NODES[id],
  children: (id) => NODES[id]?.children ?? [],
  sessions: (id) =>
    (NODES[id]?.sessions ?? []).map((word) => ({
      own: fresh(word),
      coordinator: fresh(word),
      delegate: fresh(word),
    })),
}

describe('trees', () => {
  it('rolls up every word under the root', () => {
    const words = rollUpTaskStandings('mission', TREE)
    expect(Object.fromEntries([...words].map(([id, standing]) => [id, standing.word]))).toEqual({
      A1: 'done',
      A2a: 'blocked',
      A2: 'working',
      A3: 'done',
      A: 'working',
      B: 'needs-you',
      C: 'not-started',
      mission: 'needs-you',
    })
  })

  it('survives a parent cycle', () => {
    const cyclic: WordTree<string> = {
      task: () => ({ type: 'task', stage: 'backlog' }),
      children: (id) => (id === 'x' ? ['y'] : ['x']),
      sessions: () => [],
    }
    expect(rollUpTaskStandings('x', cyclic).get('x')?.word).toBe('not-started')
  })

  it('counts leaves for the gauge, never phases or parents (D1)', () => {
    expect(leafTasks('mission', TREE).sort()).toEqual(['A1', 'A2a', 'A3', 'B'])
    expect(leafTasks('A2a', TREE)).toEqual(['A2a'])
    expect(leafTasks('C', TREE)).toEqual([])
  })

  it('counts direct children for a row counter, looking through phases (D1)', () => {
    expect(counterChildren('mission', TREE).sort()).toEqual(['A1', 'A2', 'A3', 'B'])
    expect(counterChildren('A', TREE)).toEqual(['A1', 'A2', 'A3'])
    expect(counterChildren('A2', TREE)).toEqual(['A2a'])
  })

  it('tallies words; abandoned closes count as done (D6)', () => {
    const words = rollUpTaskStandings('mission', TREE)
    const tally = tallyTaskWords(leafTasks('mission', TREE), (id) => countedWord(words.get(id)!))
    expect(tally).toMatchObject({ total: 4, done: 2, blocked: 1, 'needs-you': 1 })
    const row = tallyTaskWords(counterChildren('A', TREE), (id) => countedWord(words.get(id)!))
    expect(`${row.done}/${row.total}`).toBe('2/3')
  })

  it('filters match the v6 mockup', () => {
    const f = TASK_WORD_FILTERS
    expect((['error', 'needs-you', 'working'] as TaskWord[]).filter(f['needs-you'])).toEqual([
      'error',
      'needs-you',
    ])
    expect((['idle', 'blocked', 'done'] as TaskWord[]).filter(f.active)).toEqual(['idle'])
    expect((['blocked', 'not-started', 'idle'] as TaskWord[]).filter(f['up-next'])).toEqual([
      'blocked',
      'not-started',
    ])
  })
})

describe('coordinated tasks (POD-2171)', () => {
  const idleDone = live('idle', { agentState: { state: 'idle', outcome: 'done' } })
  const question = live('idle', { agentState: { state: 'idle', outcome: 'done' } })
  const offered = { ...idleDone, offer: { message: 'Ready' } }
  /** Anything a coordinator can answer: an offer. A plain question asks nobody. */
  const asking = offered
  const permission = live('blocked')
  const errored = live('error')
  const working = live('working')

  it('a delegate asks only when held at a prompt only a human can answer', () => {
    const asDelegate = (s: SessionWordFacts, pendingInteractions = 0) =>
      seatStandings(s, {}, false, pendingInteractions).delegate.word
    expect(asDelegate(permission)).toBe('needs-you')
    expect(asDelegate(idleDone, 1)).toBe('needs-you')
    expect(asDelegate(errored)).toBe('error')
    expect(asDelegate(question)).toBe('idle')
    expect(asDelegate(offered)).toBe('idle')
    expect(asDelegate({ ...working, offer: { message: 'x' } })).toBe('working')
    expect(sessionWord(asking)).toBe('needs-you')
    expect(sessionWord(question)).toBe('idle')
  })

  // An epic run by `coord`; `reviewed` is a decision-free child whose agent
  // made an offer, `building` is a child whose delegate works.
  const tree = (
    seats: Record<string, SeatStandings[]>,
    coordinated: (id: string) => boolean,
    extra: Record<string, TaskWordFacts & { children?: string[] }> = {},
  ): WordTree<string> => {
    const nodes: Record<string, TaskWordFacts & { children?: string[] }> = {
      epic: { type: 'task', stage: 'in_progress', children: ['reviewed', 'building'] },
      reviewed: { type: 'task', stage: 'review' },
      building: { type: 'task', stage: 'in_progress' },
      ...extra,
    }
    return {
      task: (id) => nodes[id],
      children: (id) => nodes[id]?.children ?? [],
      sessions: (id) => seats[id] ?? [],
      coordinated,
    }
  }
  const seats = (
    over: Partial<Record<string, SeatStandings[]>> = {},
  ): Record<string, SeatStandings[]> =>
    ({
      epic: [seatStandings(idleDone, {}, true)],
      reviewed: [seatStandings(asking)],
      building: [seatStandings(working)],
      ...over,
    }) as Record<string, SeatStandings[]>
  const epicWord = (t: WordTree<string>) => rollUpTaskStandings('epic', t).get('epic')?.word

  it('reads Working while a delegate works and a child agent asks the coordinator', () => {
    const t = tree(seats(), (id) => id === 'epic')
    expect(epicWord(t)).toBe('working')
    // The child's own row still shows its own session's offer.
    expect(rollUpTaskStandings('epic', t).get('reviewed')?.word).toBe('needs-you')
    // A plain question asks on no row, its own included.
    const plain = tree(seats({ reviewed: [seatStandings(question)] }), (id) => id === 'epic')
    expect(rollUpTaskStandings('epic', plain).get('reviewed')?.word).toBe('idle')
  })

  it('without a live coordinator the child offer rolls up as before', () => {
    expect(epicWord(tree(seats(), () => false))).toBe('needs-you')
    expect(epicWord(tree(seats({ reviewed: [seatStandings(question)] }), () => false))).toBe(
      'working',
    )
  })

  it('escalates a delegate error and a permission prompt from anywhere below', () => {
    expect(
      epicWord(tree(seats({ building: [seatStandings(errored)] }), (id) => id === 'epic')),
    ).toBe('error')
    expect(
      epicWord(tree(seats({ building: [seatStandings(permission)] }), (id) => id === 'epic')),
    ).toBe('needs-you')
  })

  it('asks for the coordinator itself, never for a delegate\u2019s question', () => {
    expect(
      epicWord(tree(seats({ epic: [seatStandings(offered, {}, true)] }), (id) => id === 'epic')),
    ).toBe('needs-you')
    expect(
      epicWord(
        tree(
          seats({ epic: [seatStandings(offered, {}, true), seatStandings(asking)] }),
          (id) => id === 'epic',
        ),
      ),
    ).toBe('needs-you')
    expect(
      epicWord(
        tree(
          seats({ epic: [seatStandings(idleDone, {}, true), seatStandings(asking)] }),
          (id) => id === 'epic',
        ),
      ),
    ).toBe('working')
  })

  it('keeps a descendant\u2019s own requests on its own row', () => {
    const quiet = seats({ building: [seatStandings(idleDone)], reviewed: [] })
    for (const building of [
      { type: 'task', stage: 'in_progress', needsHuman: true },
      { type: 'decision', stage: 'review' },
    ] as const) {
      const words = rollUpTaskStandings(
        'epic',
        tree(quiet, (id) => id === 'epic', { building }),
      )
      expect(words.get('building')?.word).toBe('needs-you')
      expect(words.get('epic')?.word).toBe('idle')
      expect(epicWord(tree(quiet, () => false, { building }))).toBe('needs-you')
    }
  })

  it('reads a delegate\u2019s work apart from its suppressed offer, and counts open interactions', () => {
    const offeredWorking = { ...working, offer: { message: 'Ready' } }
    expect(seatStandings(offeredWorking)).toEqual({
      own: fresh('needs-you'),
      coordinator: fresh('needs-you'),
      delegate: fresh('working'),
      lead: false,
    })
    // The role words count open interactions even where the plain word is not given them.
    expect(seatStandings(idleDone, {}, true, 1)).toMatchObject({
      own: fresh('idle'),
      coordinator: fresh('needs-you'),
    })
    expect(seatStandings(idleDone, { pendingInteractions: 1 }).delegate.word).toBe('needs-you')
    const pending = seats({ building: [seatStandings(idleDone, { pendingInteractions: 1 })] })
    expect(epicWord(tree(pending, (id) => id === 'epic'))).toBe('needs-you')
  })

  it('a nested coordinator asks on its own row and only escalates exceptions further up', () => {
    const nested = (sub: SessionWordFacts) =>
      tree(
        seats({ building: [seatStandings(sub, {}, true), seatStandings(working)] }),
        (id) => id === 'epic' || id === 'building',
      )
    expect(rollUpTaskStandings('epic', nested(offered)).get('building')?.word).toBe('needs-you')
    expect(epicWord(nested(offered))).toBe('working')
    expect(epicWord(nested(permission))).toBe('needs-you')
  })
})

describe('coordinatedSeat: one seat\u2019s whole verdict on a coordinated task (POD-2171)', () => {
  const at = (iso: string) => Date.parse(iso)
  const s = (over: Record<string, unknown>) =>
    ({ status: 'live', archived: false, ...over }) as SeatSessionFacts
  it('reads work apart from an offer, and asks only as the coordinator', () => {
    const offered = s({
      agentState: { state: 'working', since: '2026-10-26T11:00:00Z' },
      offer: { createdAt: '2026-10-26T10:00:00Z' },
    })
    expect(coordinatedSeat(offered, 'delegate')).toMatchObject({
      asks: false,
      working: true,
      asksSince: null,
    })
    expect(coordinatedSeat(offered, 'coordinator')).toMatchObject({
      asks: true,
      working: true,
      asksSince: at('2026-10-26T10:00:00Z'),
    })
  })
  it('times a pending interaction from when it was asked, a prompt from its state, a crash from its stop', () => {
    const idle = s({
      agentState: { state: 'idle', since: '2026-10-26T09:00:00Z', outcome: 'done' },
    })
    expect(
      coordinatedSeat(idle, 'delegate', { count: 1, since: at('2026-10-26T12:00:00Z') }),
    ).toMatchObject({ asks: true, asksSince: at('2026-10-26T12:00:00Z') })
    const prompt = s({
      agentState: { state: 'blocked', since: '2026-10-26T12:00:00Z' },
      offer: { createdAt: '2026-10-26T09:00:00Z' },
    })
    expect(coordinatedSeat(prompt, 'delegate').asksSince).toBe(at('2026-10-26T12:00:00Z'))
    const crash = s({
      status: 'exited',
      stopReason: 'oom',
      exitCode: 137,
      stoppedAt: '2026-10-26T11:30:00Z',
      agentState: { state: 'working', since: '2026-10-26T08:00:00Z' },
    })
    expect(coordinatedSeat(crash, 'delegate')).toMatchObject({
      asks: true,
      asksSince: at('2026-10-26T11:30:00Z'),
      errorClass: 'oom',
      working: false,
    })
  })
  it('asks nothing on a closed task or from an archived seat', () => {
    const crash = s({ status: 'exited', stopReason: 'oom', exitCode: 137 })
    expect(coordinatedSeat(crash, 'delegate', undefined, false)).toMatchObject({
      asks: false,
      errorClass: null,
    })
    expect(coordinatedSeat({ ...crash, archived: true }, 'delegate')).toMatchObject({ asks: false })
  })
  it('a coordinator\u2019s offer asks, a delegate\u2019s does not, a plain question never', () => {
    const question = s({
      agentState: { state: 'idle', since: '2026-10-26T09:00:00Z', outcome: 'done' },
    })
    const offered = { ...question, offer: { createdAt: '2026-10-26T10:00:00Z' } }
    expect(coordinatedSeat(offered, 'coordinator').asks).toBe(true)
    expect(coordinatedSeat(offered, 'delegate').asks).toBe(false)
    expect(coordinatedSeat(question, 'coordinator').asks).toBe(false)
  })
  it('a question dialog or an open pending interaction asks in every role', () => {
    const idle = s({ agentState: { state: 'idle', outcome: 'done' } })
    for (const role of ['coordinator', 'delegate'] as const) {
      expect(coordinatedSeat(s({ agentState: { state: 'blocked' } }), role).asks).toBe(true)
      expect(coordinatedSeat(idle, role, { count: 1 }).asks).toBe(true)
    }
  })
})

describe('the verdict is unambiguous (review round 3)', () => {
  const starting = [
    { status: 'starting', agentState: { state: 'idle', outcome: 'done' } },
    { status: 'starting', agentState: { state: 'idle' } },
  ] as const
  const lost = {
    status: 'live',
    machineOnline: false,
    agentState: { state: 'idle', outcome: 'done' },
  } as const
  it('a seat that starts for nothing, or whose link is lost, is Idle whatever its last run left', () => {
    for (const session of [...starting, lost]) {
      const seat = coordinatedSeat(session as SeatSessionFacts, 'delegate')
      expect(seat).toMatchObject({ working: false, done: session === lost })
      expect(coordinatedWord(seat)).toBe('idle')
      expect(seatStandings(session as SessionWordFacts).delegate.word).toBe('idle')
    }
  })
  it('a seat that starts for a waiting message is working, never also done', () => {
    for (const session of starting) {
      const seat = coordinatedSeat(
        { ...session, messageWaiting: true } as SeatSessionFacts,
        'delegate',
      )
      expect(seat).toMatchObject({ working: true, done: false })
      expect(coordinatedWord(seat)).toBe('working')
    }
  })
  it('role words translate the verdict with the session word\u2019s precedence', () => {
    const exited = { status: 'exited', stopReason: 'self', exitCode: 0 } as SessionWordFacts
    expect(seatStandings(exited, {}, false, 1)).toMatchObject({
      own: fresh('done'),
      delegate: fresh('needs-you'),
    })
    expect(seatStandings(exited, { issueClosed: true }, false, 1).delegate.word).toBe('done')
  })
})

describe('stale and new words on a task (POD-9385)', () => {
  const at = (word: TaskWord, stale = false): TaskStanding => ({ word, stale })
  const session = (word: SessionWord, stale = false) => ({ word, stale })
  const order = [
    at('error'),
    at('needs-you'),
    at('working'),
    at('waiting'),
    at('working', true),
    at('waiting', true),
    at('unknown'),
    at('idle'),
    at('blocked'),
    at('not-started'),
  ]
  it('shows the most urgent, live Waiting before stale Working', () => {
    for (const [i, first] of order.entries())
      expect(taskStanding(open, { children: order.slice(i).reverse() })).toEqual(first)
  })
  it('carries the stale mark up from a session, not past a live one', () => {
    const lost = session('working', true)
    expect(taskStanding(open, { sessions: [lost, session('idle')] })).toEqual(at('working', true))
    expect(taskStanding(open, { sessions: [lost, session('working')] })).toEqual(at('working'))
    const tree: WordTree<string, ReturnType<typeof seatStandings>> = {
      task: () => open,
      children: (id) => (id === 'root' ? ['task'] : []),
      sessions: (id) =>
        id === 'task' ? [seatStandings({ ...live('working'), machineOnline: false })] : [],
      coordinated: (id) => id === 'root',
    }
    expect(rollUpTaskStandings('root', tree)).toEqual(
      new Map([
        ['task', at('working', true)],
        ['root', at('working', true)],
      ]),
    )
  })
  it('keeps a phase open while something on it waits, stale or not', () => {
    const phase = { ...open, type: 'phase' }
    for (const stale of [false, true])
      expect(
        taskStanding(phase, { sessions: [session('waiting', stale)], children: [at('done')] }),
      ).toEqual(at('waiting', stale))
    expect(taskStanding(phase, { sessions: [session('unknown')], children: [at('done')] })).toEqual(
      at('done'),
    )
  })
  it('counts stale work as Idle, and Waiting and Unknown as started tasks', () => {
    expect(countedWord(at('working', true))).toBe('idle')
    expect(countedWord(at('working'))).toBe('working')
    expect((['waiting', 'unknown'] as TaskWord[]).filter(TASK_WORD_FILTERS.active)).toEqual([
      'waiting',
      'unknown',
    ])
  })
  it('says a stale word in words', () => {
    const now = Date.parse('2026-12-29T12:00:00Z')
    const lost = session('working', true)
    expect(standingText(session('waiting'))).toBe('Waiting')
    expect(standingText(lost)).toBe('was working')
    expect(standingText(lost, '2026-12-29T11:48:00Z', now)).toBe('was working, 12 min ago')
    expect(standingText(lost, '2026-12-29T11:59:50Z', now)).toBe('was working, just now')
    expect(standingText(lost, '2026-12-29T07:00:00Z', now)).toBe('was working, 5 h ago')
    expect(standingText(session('waiting', true), '2026-12-26T07:00:00Z', now)).toBe(
      'was waiting, 3 d ago',
    )
  })
})
