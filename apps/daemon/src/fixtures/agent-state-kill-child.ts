/**
 * Child for agent-state-kill.integration.bun.test.ts (POD-7682); the parent SIGKILLs it.
 *
 * `<dir> <run>`: folds state changes of one session into the daemon's agent state owner on the
 * database in `<dir>`, without pause, turn after turn. Inside each turn the same working phase is
 * observed again and again, a minute apart (POD-8033): those states are stored and never reported
 * (POD-8052). After each stored change it appends the stored working time total to
 * `<dir>/progress-<run>.log`, so every line is a total the owner stored and promised to keep.
 */
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { asSessionId } from '@podium/model'
import type { RuntimeEvent } from '@podium/protocol/daemon'
import { createAgentStateOwner } from '../agent-state/owner'
import { openAgentStateStore, openHeldSessionStore } from '../db'
import { testReportStore } from './report-store'

const [dir, run] = process.argv.slice(2)
if (!dir || !run) throw new Error('agent state kill child requires: <dir> <run>')

const reports = testReportStore(dir)
const owner = createAgentStateOwner({ store: openAgentStateStore(reports.db, reports) })
const sessionId = asSessionId('kill-session')
const progress = join(dir, `progress-${run}.log`)
// Each run is a new observer generation, as after a restart; time moves on from the stored state.
const generation = Number(run) + 1
const start = Date.parse(owner.current(sessionId)?.since ?? '2026-12-01T00:00:00.000Z') + 1000
owner.onReattach(sessionId, undefined)
// A session the daemon holds: only those are caught up at the next start.
openHeldSessionStore(reports.db, reports).hold({
  sessionId,
  durableLabel: 'podium-kill-session',
  agentKind: 'claude-code',
  cwd: '/work',
  state: 'starting',
})

let seq = 0
const change = (kind: string, ms: number): RuntimeEvent =>
  ({
    t: 'state',
    change: { kind },
    at: new Date(start + ms).toISOString(),
    provenance: 'live',
    observerGeneration: generation,
    turnEpoch: 0,
    cursor: { segmentId: `run-${run}`, components: { seq: ++seq } },
  }) as unknown as RuntimeEvent

/** The stored state observed again at `ms`: only the observation changes. */
const observedAgain = (ms: number, poll: boolean): RuntimeEvent => {
  const state = owner.current(sessionId)
  return {
    ...change('state_snapshot', ms),
    change: {
      kind: 'state_snapshot',
      state: {
        ...state,
        stateSource: poll ? 'poll' : 'hook',
        stateConfidence: poll ? 0.7 : 1,
        stateObservedAt: new Date(start + ms).toISOString(),
      },
    },
  } as unknown as RuntimeEvent
}

const TURN_MS = 10 * 60_000
const fold = (event: RuntimeEvent): void => {
  const stored = owner.observe(sessionId, event)
  if (stored) appendFileSync(progress, `${stored.workingMsTotal ?? 0}\n`)
}

let said = false
for (let turn = 0; ; turn += 1) {
  const begin = turn * TURN_MS
  fold(change('prompt_submitted', begin))
  // Seven minutes of the same phase, observed once a minute: stored, none reported.
  for (let minute = 1; minute <= 7; minute += 1)
    fold(observedAgain(begin + minute * 60_000, minute % 2 === 0))
  fold(change('turn_completed', begin + 8 * 60_000))
  if (!said) {
    said = true
    process.stdout.write('folding\n')
  }
}
