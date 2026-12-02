/**
 * Child for agent-state-kill.integration.bun.test.ts (POD-7682); the parent SIGKILLs it.
 *
 * `<dir> <run>`: folds state changes of one session into the daemon's agent state owner on the
 * database in `<dir>`, without pause, turn after turn. After each stored change it appends the
 * stored working time total to `<dir>/progress-<run>.log`, so every line is a total the owner
 * stored and promised to keep.
 */
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { asSessionId } from '@podium/model'
import type { RuntimeEvent } from '@podium/protocol/daemon'
import { createAgentStateOwner } from '../agent-state/owner'
import { openAgentStateStore } from '../db'
import { testReportStore } from './report-store'

const [dir, run] = process.argv.slice(2)
if (!dir || !run) throw new Error('agent state kill child requires: <dir> <run>')

const reports = testReportStore(dir)
const owner = createAgentStateOwner({
  store: openAgentStateStore(reports.db, reports),
  report: () => {},
})
const sessionId = asSessionId('kill-session')
const progress = join(dir, `progress-${run}.log`)
// Each run is a new observer generation, as after a restart; time moves on from the stored state.
const generation = Number(run) + 1
const start = Date.parse(owner.current(sessionId)?.since ?? '2026-12-01T00:00:00.000Z') + 1000
owner.onReattach(sessionId, undefined)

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

let said = false
for (let turn = 0; ; turn += 1) {
  for (const kind of ['prompt_submitted', 'turn_completed']) {
    const stored = owner.observe(
      sessionId,
      change(kind, turn * 10 + (kind === 'prompt_submitted' ? 0 : 7)),
    )
    if (stored) appendFileSync(progress, `${stored.workingMsTotal ?? 0}\n`)
    if (!said) {
      said = true
      process.stdout.write('folding\n')
    }
  }
}
