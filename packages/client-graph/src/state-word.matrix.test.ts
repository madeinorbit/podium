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
} from '@podium/model/browser'
import { describe, expect, it } from 'vitest'

/**
 * THE ONE RULE OVER EVERY INPUT (POD-9385): each combination of process status,
 * machine link, agent state and waiting message, against a table written by hand.
 */
type AgentState = NonNullable<SessionWordFacts['agentState']> | undefined
const STATES = {
  none: undefined,
  unknown: { phase: 'unknown' },
  working: { phase: 'working' },
  compacting: { phase: 'compacting' },
  idle: { phase: 'idle' },
  done: { phase: 'idle', idle: { kind: 'done' } },
  openTodos: { phase: 'idle', idle: { kind: 'open_todos' } },
  question: { phase: 'idle', idle: { kind: 'question' } },
  approval: { phase: 'idle', idle: { kind: 'approval' } },
  interrupted: { phase: 'idle', idle: { kind: 'interrupted' } },
  needsUser: { phase: 'needs_user' },
  errored: { phase: 'errored' },
  ended: { phase: 'ended' },
} as const satisfies Record<string, AgentState>
type StateName = keyof typeof STATES
const NAMES = Object.keys(STATES) as StateName[]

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
    compacting: 'working',
    needsUser: 'needs-you',
    errored: 'error',
    ended: 'done',
  }),
  hibernated: all('idle', { needsUser: 'needs-you', errored: 'error', ended: 'done' }),
  exited: all('done', { errored: 'error' }),
  starting: all('idle', { needsUser: 'needs-you', errored: 'error' }),
  startingForMessage: all('working', { needsUser: 'needs-you', errored: 'error' }),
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
        const column = status === 'starting' && messageWaiting ? 'startingForMessage' : status
        const word = WORDS[column][state]
        return {
          name: `${status}, link ${machineOnline}, ${state}, message ${messageWaiting}`,
          facts: { status, machineOnline, messageWaiting, agentState: STATES[state] },
          word,
          stale: word === 'working' && machineOnline !== true,
          finished: status !== 'starting' && (state === 'done' || state === 'openTodos'),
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
  expect(confirmedWorkingAgentCount([session])).toBe(Number(group === 'working'))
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

  it('gives Waiting its look, which no agent state of today can say', () => {
    const facts = (machineOnline: boolean) => ({
      status: 'live',
      machineOnline,
      agentState: { phase: 'idle', idle: { kind: 'done' as const }, waitingOn: { commands: 1 } },
    })
    for (const online of [true, false]) {
      const standing = sessionStanding(facts(online))
      expect(standing).toEqual({ word: 'waiting', stale: !online })
      expectScreens(facts(online), standing, false)
      expect(looks(standing, sessionTurnFinished(facts(online)))).toEqual(
        LOOK[lookKey('waiting', !online, false)],
      )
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
    const { idle, working, interrupted, question: plainTextQuestion } = STATES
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
    expect(
      sessionStanding({ status: 'live', machineOnline: true, agentState: plainTextQuestion }).word,
    ).toBe('idle')
    expect(sessionStanding({ status: 'hibernated', agentState: working }).word).toBe('idle')
  })
})
