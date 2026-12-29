import { afterEach, describe, expect, it } from 'bun:test'
import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MachineReportBody } from '@podium/protocol/daemon'
import { createAgentStateOwner } from './agent-state/owner'
import { isWorthReporting, openAgentStateStore, SESSION_AGENT_STATE } from './db'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from './fixtures/report-store'

/**
 * AN AGENT STATE AND ITS REPORT ACROSS SIGKILL (POD-7682, POD-8033). A state and its
 * `sessionAgentState` report are two transactions with the send gate between them (POD-9448), and
 * the daemon's next start reports what is missing: a child folds state changes and re-observations of the same phase into the daemon's agent state owner without pause
 * and is killed at a random moment, again and again on the same database. After every kill the
 * one waiting report is the reported state, the stored state differs from it at most in a newer
 * observation (POD-8052), and the working time total is at least every total the
 * owner had stored and never goes back.
 */
const roots: string[] = []
const children = new Set<ChildProcess>()
const KILLS = 40

afterEach(async () => {
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue
    const closed = once(child, 'close')
    child.kill('SIGKILL')
    await closed
  }
  children.clear()
  releaseTestReportStores()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function killAfter(dir: string, run: number, delayMs: number): Promise<void> {
  const child = spawn(
    'bun',
    [
      '--conditions=@podium/source',
      join(import.meta.dirname, 'fixtures/agent-state-kill-child.ts'),
      dir,
      String(run),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  children.add(child)
  let stdout = ''
  let stderr = ''
  child.stderr!.on('data', (chunk: Buffer) => {
    stderr += chunk.toString()
  })
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error(`kill child did not start folding: ${stderr}`)),
      20_000,
    )
    child.once('error', (error) => {
      clearTimeout(timeout)
      reject(error)
    })
    child.once('exit', () => {
      clearTimeout(timeout)
      reject(new Error(`kill child exited before it was killed: ${stderr}`))
    })
    child.stdout!.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
      if (stdout.includes('folding')) {
        clearTimeout(timeout)
        resolve()
      }
    })
  })
  if (delayMs > 0) await Bun.sleep(delayMs)
  const closed = once(child, 'close')
  child.kill('SIGKILL')
  expect(await closed).toEqual([null, 'SIGKILL'])
  children.delete(child)
}

/** The totals the owner stored in `run`, in order. */
function storedTotals(dir: string, run: number): number[] {
  const path = join(dir, `progress-${run}.log`)
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map(Number)
}

describe('an agent state and its report survive a kill together', () => {
  it(`agree after ${KILLS} SIGKILLs at random moments, and the working time never goes back`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-agent-state-kill-'))
    roots.push(dir)
    let floor = 0
    for (let run = 0; run < KILLS; run += 1) {
      await killAfter(dir, run, Math.floor(Math.random() * 40))
      const promised = storedTotals(dir, run)

      const reports = testReportStore(dir)
      const store = openAgentStateStore(reports.db, reports)
      // The next start reports what the gate still held (POD-9448).
      createAgentStateOwner({ store })
      const state = store.read('kill-session')
      const waiting = reports
        .listOf([SESSION_AGENT_STATE])
        .map((report) => JSON.parse(report.body) as MachineReportBody<'sessionAgentState'>)
        .map((body) => ({ state: body.runtime!, agent: body.state }))
      if (state === undefined) {
        // Killed before its first change committed: neither is there.
        expect(waiting).toEqual([])
      } else {
        // One value waits, and it is the reported state, without the observation (POD-8052). The
        // stored state is that state or the same state observed again: nothing of a write is half
        // there.
        expect(waiting).toHaveLength(1)
        expect(waiting[0]!.state).toEqual(store.reported('kill-session')!.runtime!)
        expect(waiting[0]!.agent).toEqual(store.readAgent('kill-session')!)
        expect(isWorthReporting(waiting[0]!.state, state)).toBe(false)
        const { stateObservedAt: _o, stateSource: _s, stateConfidence: _c, ...rest } = state
        expect(waiting[0]!.state).toMatchObject(rest)
        expect(waiting[0]!.state).not.toHaveProperty('stateObservedAt')
        expect(waiting[0]!.state).not.toHaveProperty('stateConfidence')
        const total = state.workingMsTotal ?? 0
        // Every total the owner stored is kept. A line is written after its commit returned;
        // one cut short by the kill reads as a smaller number, which the check still covers.
        expect(total).toBeGreaterThanOrEqual(promised.at(-1) ?? floor)
        expect(total).toBeGreaterThanOrEqual(floor)
        floor = total
      }
      closeTestReportStore(reports)
    }
    expect(floor).toBeGreaterThan(0)
  }, 180_000)
})
