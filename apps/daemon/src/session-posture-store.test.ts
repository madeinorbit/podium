/**
 * THE SPAWN FRAME'S POSTURE, RESOLVED AND KEPT (POD-6858 Task 9).
 *
 * A spawn frame that states a posture starts the session on it; one from an
 * older server, which states none, starts it on the default. The daemon
 * records what it resolved, so a later launch with no frame in hand (a
 * headless reattach, a client terminal) runs on the same terms while the
 * server is unreachable.
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testHarnessContext } from '@podium/harness/driver/testing'
import { asSessionId } from '@podium/model'
import { DEFAULT_SESSION_POSTURE } from '@podium/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sessionSpecForSpawn } from './control/session'
import { openSessionRecordStore, type ReportStore } from './db'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from './fixtures/report-store'
import {
  forgetSessionPosture,
  recordSessionPosture,
  SESSION_POSTURE_NAMESPACE,
  spawnPosture,
  storedSessionPosture,
  useSessionPostureRecords,
} from './session-posture-store'

let stateRoot: string
let open: ReportStore | undefined
/** Open the daemon database (again) and hand its session records over, as a daemon start does. */
function startDaemon(): ReportStore {
  if (open) closeTestReportStore(open)
  open = testReportStore(join(stateRoot, 'runtime'))
  useSessionPostureRecords(openSessionRecordStore(open.db))
  return open
}
beforeEach(() => {
  stateRoot = mkdtempSync(join(tmpdir(), 'podium-posture-'))
  vi.stubEnv('PODIUM_STATE_DIR', stateRoot)
  startDaemon()
})
afterEach(() => {
  open = undefined
  releaseTestReportStores()
  vi.unstubAllEnvs()
  rmSync(stateRoot, { recursive: true, force: true })
})

function spawnFrame(sessionId: string, extra: Record<string, unknown> = {}) {
  return {
    type: 'spawn',
    sessionId: asSessionId(sessionId),
    agentKind: 'claude-code',
    cwd: '/work/podium-test',
    geometry: { cols: 80, rows: 24 },
    ...extra,
  } as never
}

describe('the spawn frame states the session posture', () => {
  it('starts the session on the posture the frame states', () => {
    const spec = sessionSpecForSpawn(
      spawnFrame('s-spawn-supervised', { posture: { mode: 'supervised' } }),
      { auth: 'unknown', role: 'interactive' },
      testHarnessContext({ kind: 'claude-code' }),
      stateRoot,
    )
    expect(spec.posture).toEqual({ mode: 'supervised' })
  })

  it('starts the session on the default when an older server states none', () => {
    const spec = sessionSpecForSpawn(
      spawnFrame('s-spawn-old'),
      { auth: 'unknown', role: 'interactive' },
      testHarnessContext({ kind: 'claude-code' }),
      stateRoot,
    )
    expect(spec.posture).toEqual(DEFAULT_SESSION_POSTURE)
  })
})

describe('the recorded session posture', () => {
  it('reads back the posture a session was recorded with', () => {
    const id = asSessionId('s-recorded')
    recordSessionPosture(id, { mode: { native: 'plan' } })
    expect(storedSessionPosture(id)).toEqual({ mode: { native: 'plan' } })
  })

  it('survives the daemon: the record is a row of the daemon database, no file', () => {
    const id = asSessionId('s-on-disk')
    recordSessionPosture(id, { mode: 'supervised' })
    startDaemon()
    expect(storedSessionPosture(id)).toEqual({ mode: 'supervised' })
    expect(existsSync(join(stateRoot, SESSION_POSTURE_NAMESPACE))).toBe(false)
  })

  it('a frameless launch after a daemon restart runs on the posture the spawn recorded', () => {
    // The spawn path (`control/session.ts`): the frame's posture, resolved, then recorded.
    const frame = spawnFrame('s-restarted', { posture: { mode: { native: 'plan' } } })
    const spec = sessionSpecForSpawn(
      frame,
      { auth: 'unknown', role: 'interactive' },
      testHarnessContext({ kind: 'claude-code' }),
      stateRoot,
    )
    expect(spec.posture).not.toEqual(DEFAULT_SESSION_POSTURE)
    recordSessionPosture(asSessionId('s-restarted'), spec.posture)
    // The daemon restarts: nothing in memory, the database opened again.
    startDaemon()
    // A headless reattach or a client terminal has no frame: it reads the record.
    expect(storedSessionPosture(asSessionId('s-restarted'))).toEqual(spawnPosture(frame))
    expect(storedSessionPosture(asSessionId('s-restarted'))).toEqual({ mode: { native: 'plan' } })
  })

  it('is the default for a session with no record', () => {
    expect(storedSessionPosture(asSessionId('s-never-recorded'))).toEqual(DEFAULT_SESSION_POSTURE)
  })

  it('is the default for a record that does not hold a posture', () => {
    const id = asSessionId('s-garbled')
    const store = startDaemon()
    openSessionRecordStore(store.db).write(
      SESSION_POSTURE_NAMESPACE,
      id,
      JSON.stringify({ sessionId: id, posture: { mode: 'yolo' } }),
    )
    expect(storedSessionPosture(id)).toEqual(DEFAULT_SESSION_POSTURE)
  })

  it('forgets a retired session', () => {
    const id = asSessionId('s-retired')
    recordSessionPosture(id, { mode: 'supervised' })
    forgetSessionPosture(id)
    expect(storedSessionPosture(id)).toEqual(DEFAULT_SESSION_POSTURE)
    startDaemon()
    expect(storedSessionPosture(id)).toEqual(DEFAULT_SESSION_POSTURE)
  })
})
