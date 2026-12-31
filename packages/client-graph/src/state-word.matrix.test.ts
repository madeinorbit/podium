import { attentionGroup } from '@podium/client-core/focus'
import type { SessionView } from '@podium/client-core/session-values'
import {
  agentBadge,
  chatActivity,
  confirmedWorkingAgentCount,
  isSessionWorking,
  motionPhase,
  phoneChatActivity,
  sessionCardModel,
  sessionDotTone,
} from '@podium/client-core/values'
import {
  countsAsWorking,
  type MachineOnline,
  type SessionStanding,
  type SessionWord,
  type SessionWordFacts,
  sessionStanding,
  sessionTurnFinished,
  sessionWord,
  standingGroup,
  standingMotion,
  standingText,
  standingTone,
  worksNow,
} from '@podium/model/browser'
import { describe, expect, it } from 'vitest'

/**
 * THE ONE RULE OVER EVERY INPUT (POD-9385): each combination of process status,
 * machine link, agent state and waiting message, against a table written by hand.
 */
const left = (agents: number, commands: number, timers: number) =>
  ({ state: 'idle', outcome: 'done', waitingOn: { agents, commands, timers } }) as const
const STATES = {
  none: undefined,
  unknown: { state: 'unknown' },
  working: { state: 'working' },
  blocked: { state: 'blocked' },
  error: { state: 'error', error: { class: 'rate_limit' } },
  idle: { state: 'idle' },
  done: { state: 'idle', outcome: 'done' },
  interrupted: { state: 'idle', outcome: 'interrupted' },
  // The turn is over and these still run.
  nothingLeft: left(0, 0, 0),
  command: left(0, 1, 0),
  timer: left(0, 0, 1),
  helper: left(1, 0, 0),
  helperAndCommand: left(1, 1, 0),
} as const satisfies Record<string, SessionWordFacts['agentState']>
type StateName = keyof typeof STATES
const NAMES = Object.keys(STATES) as StateName[]
const reports = (state: StateName) => state !== 'none' && state !== 'unknown'

/** A word for every state, except the ones named. */
const all = (
  word: SessionWord,
  except: Partial<Record<StateName, SessionWord>> = {},
): Record<StateName, SessionWord> =>
  Object.fromEntries(NAMES.map((name) => [name, except[name] ?? word])) as Record<
    StateName,
    SessionWord
  >

const WORDS = {
  live: all('idle', {
    none: 'unknown',
    unknown: 'unknown',
    working: 'working',
    blocked: 'needs-you',
    error: 'error',
    command: 'waiting',
    timer: 'waiting',
    helper: 'working',
    helperAndCommand: 'working',
  }),
  hibernated: all('idle', { blocked: 'needs-you', error: 'error' }),
  exited: all('done', { error: 'error' }),
  offlineStart: all('waiting', { blocked: 'needs-you', error: 'error' }),
  starting: all('idle', { blocked: 'needs-you', error: 'error' }),
  startingForMessage: all('working', { blocked: 'needs-you', error: 'error' }),
}

/** Group, dot tone and motion phase: the table of the plan. */
const LOOK: Record<string, readonly [group: string, tone: string, motion: string]> = {
  error: ['needsYou', 'error', 'waiting'],
  'needs-you': ['needsYou', 'attention', 'waiting'],
  working: ['working', 'working', 'working'],
  'working, stale': ['idle', 'neutral', 'queued'],
  waiting: ['idle', 'ready', 'queued'],
  'waiting, stale': ['idle', 'neutral', 'queued'],
  idle: ['idle', 'ready', 'queued'],
  'idle, finished': ['idle', 'ready', 'done'],
  unknown: ['idle', 'neutral', 'queued'],
  done: ['idle', 'neutral', 'done'],
}
const looks = (standing: SessionStanding, finished: boolean) => [
  standingGroup(standing),
  standingTone(standing),
  standingMotion(standing, finished),
]
const lookKey = (word: SessionWord, stale: boolean, finished: boolean): string =>
  stale ? `${word}, stale` : word === 'idle' && finished ? 'idle, finished' : word

const rows = (['live', 'hibernated', 'exited', 'starting'] as const).flatMap((status) =>
  ([true, false, undefined] as MachineOnline[]).flatMap((machineOnline) =>
    NAMES.flatMap((state) =>
      [false, true].map((messageWaiting) => {
        const column =
          status !== 'starting'
            ? status
            : machineOnline === false
              ? 'offlineStart'
              : messageWaiting
                ? 'startingForMessage'
                : 'starting'
        // Its start goes on until the agent reports, while its machine can hand it the message.
        const startsForIt =
          status === 'live' && messageWaiting && machineOnline === true && !reports(state)
        const word = startsForIt ? 'working' : WORDS[column][state]
        return {
          name: `${status}, link ${machineOnline}, ${state}, message ${messageWaiting}`,
          facts: { status, machineOnline, messageWaiting, agentState: STATES[state] },
          word,
          stale:
            column !== 'offlineStart' &&
            (word === 'working' || word === 'waiting') &&
            machineOnline !== true,
          finished:
            status !== 'starting' &&
            (state === 'done' ||
              state === 'nothingLeft' ||
              // A parked process runs nothing any more, whatever its turn left behind.
              (status !== 'live' && STATES[state] !== undefined && 'waitingOn' in STATES[state])),
        }
      }),
    ),
  ),
)

function expectScreens(facts: SessionWordFacts, standing: SessionStanding, finished: boolean) {
  const session = {
    ...facts,
    agentKind: 'codex',
    sessionId: 'one',
    title: 'Review',
  } as unknown as SessionView
  const { word, stale } = standing
  const [group, dotTone, motion] = LOOK[lookKey(word, stale, finished)]!
  const label = standingText(standing)
  const tone = dotTone === 'ready' ? 'idle' : dotTone === 'neutral' ? 'muted' : dotTone
  expect([attentionGroup(session), sessionDotTone(session), motionPhase(session)]).toEqual([
    group,
    dotTone,
    motion,
  ])
  expect(isSessionWorking(session)).toBe(group === 'working')
  const starting =
    facts.status === 'starting' && facts.messageWaiting && facts.machineOnline === true
  const computing = group === 'working' || starting === true
  expect(worksNow(session)).toBe(computing)
  expect(confirmedWorkingAgentCount([session])).toBe(Number(computing))
  expect(agentBadge(session)).toMatchObject({ label, tone })
  const line = word === 'idle' || word === 'done' ? null : { label, tone }
  expect(chatActivity(session, false)).toEqual(line)
  expect(phoneChatActivity(session, false)).toEqual(line)
  expect(sessionCardModel(session, undefined)).toMatchObject({ stateLabel: label, group, dotTone })
}

describe('the state word, every input', () => {
  it('covers 4 statuses, 3 links, 13 agent states and 2 message states', () => {
    expect(rows).toHaveLength(4 * 3 * 13 * 2)
  })

  it.each(rows)('$name reads $word (stale: $stale)', ({ facts, word, stale, finished }) => {
    const standing = sessionStanding(facts)
    expect(standing).toEqual({ word, stale })
    expectScreens(facts, standing, finished)
    expect(sessionWord(facts)).toBe(word)
    expect(countsAsWorking(standing)).toBe(word === 'working' && !stale)
    expect(looks(standing, sessionTurnFinished(facts))).toEqual(
      LOOK[lookKey(word, stale, finished)],
    )
  })

  it('counts execution through an offer while the word still asks for attention', () => {
    const session = {
      status: 'live',
      machineOnline: true,
      agentState: STATES.working,
      offer: { message: 'Choose', actions: [] },
    } as unknown as SessionView
    expect(attentionGroup(session)).toBe('needsYou')
    expect(motionPhase(session)).toBe('waiting')
    expect(isSessionWorking(session)).toBe(false)
    expect(confirmedWorkingAgentCount([session])).toBe(1)
    expect(worksNow({ ...session, machineOnline: false })).toBe(false)
    expect(worksNow({ ...session, agentStateLive: false })).toBe(false)
    expect(worksNow({ ...session, archived: true })).toBe(false)
  })

  it('marks what was only heard as old, though the link is up', () => {
    for (const [state, word] of [
      ['working', 'working'],
      ['command', 'waiting'],
    ] as const) {
      const facts = {
        status: 'live',
        machineOnline: true,
        agentStateLive: false,
        agentState: STATES[state],
      }
      const standing = sessionStanding(facts)
      expect(standing).toEqual({ word, stale: true })
      expectScreens(facts, standing, false)
    }
  })

  it('keeps Sending and Waking until the run starts', () => {
    for (const activity of [chatActivity, phoneChatActivity]) {
      expect(activity({ status: 'live' } as SessionView, true)?.label).toBe('Sending')
      expect(
        activity({ status: 'hibernated', queuedMessageCount: 1 } as SessionView, false)?.label,
      ).toBe('Waking the agent…')
    }
  })

  it('reads a shell from busy', () => {
    const shell = { agentKind: 'shell', status: 'live', machineOnline: true }
    expect(sessionStanding({ ...shell, busy: true })).toEqual({ word: 'working', stale: false })
    expect(sessionStanding({ ...shell, busy: false })).toEqual({ word: 'idle', stale: false })
    expect(sessionStanding({ ...shell, busy: true, machineOnline: false }).stale).toBe(true)
  })

  it('holds each assertion of the plan', () => {
    const { idle, working, interrupted } = STATES
    expect(sessionStanding({ status: 'live', machineOnline: false, agentState: idle })).toEqual({
      word: 'idle',
      stale: false,
    })
    expect(sessionStanding({ status: 'live', machineOnline: false, agentState: working })).toEqual({
      word: 'working',
      stale: true,
    })
    expect(
      sessionStanding({ status: 'live', machineOnline: undefined, agentState: working }).stale,
    ).toBe(true)
    expect(
      sessionStanding({ status: 'live', machineOnline: true, agentState: undefined }).word,
    ).toBe('unknown')
    expect(sessionStanding({ status: 'starting', messageWaiting: false }).word).toBe('idle')
    expect(sessionStanding({ status: 'starting', messageWaiting: true }).word).toBe('working')
    expect(
      sessionStanding({ status: 'live', machineOnline: true, agentState: interrupted }).word,
    ).toBe('idle')
    expect(sessionStanding({ status: 'hibernated', agentState: working }).word).toBe('idle')
  })
})
