/**
 * MOVING A SESSION, END TO END (POD-8326): the cases of POD-8072's acceptance list that its
 * tables covered and its move test did not, driven against one real store on the leg's engine
 * (both engines: `test-store-engines.json` lists this file). The roles and the harness:
 * `test-support/session-move.ts`; acceptance 2's other OS processes:
 * `test-support/session-move-process.ts`.
 *
 * Every case ends with: nothing parked in `machine_reports_parked`, the record settled with a
 * named reason, and no row of the package left.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LocalBlobStorage } from '@podium/blob-store/local'
import type { MachineId } from '@podium/model'
import type { SessionRunCommandBody } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it } from 'vitest'
import { asSystemWrite } from '../../../plain-command-scope'
import { testStoreLocation } from '../../../test-support/open-test-store'
import {
  ISSUE,
  MoveHarness,
  PACKAGE,
  SESSION,
  SHA,
  SOURCE_CWD,
  SRC,
  TARGET_CWD,
  TARGET_REPO,
  TGT,
} from '../../../test-support/session-move'
import type { MoveProcessPlan, MoveProcessStep } from '../../../test-support/session-move-process'
import { commandEndedContext, createMachineCommand } from '../../machine-commands'
import { ensureDeliverCommands, SESSION_DELIVER_KIND } from '../deliver-command'
import { runCommandId, sessionPartition } from '../run-command'
import { cancelMove, HANDOFF_COMMIT_KIND, MOVE_START_BY_MS, moveLegId } from './move'

let h: MoveHarness
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function harness(opts?: Parameters<typeof MoveHarness.open>[0]): Promise<MoveHarness> {
  h = await MoveHarness.open(opts)
  cleanups.push(async () => await h.close())
  return h
}

// ---- the legs and the machines' answers ---------------------------------------------------------

const legs = (id: string) => ({
  prepare: moveLegId(id, { leg: 'prepare', round: 1 }),
  prepare2: moveLegId(id, { leg: 'prepare', round: 2 }),
  export: moveLegId(id, { leg: 'export', round: 1 }),
  export2: moveLegId(id, { leg: 'export', round: 2 }),
  import: moveLegId(id, { leg: 'import' }),
  commitSource: moveLegId(id, { leg: 'commit-source' }),
  commitTarget: moveLegId(id, { leg: 'commit-target' }),
  abortSource: moveLegId(id, { leg: 'abort-source' }),
  abortTarget: moveLegId(id, { leg: 'abort-target' }),
})

const binding = (moveId: string) => ({
  transferId: moveId,
  sessionId: SESSION,
  agentKind: 'claude-code' as const,
  fromMachineId: SRC,
  toMachineId: TGT,
  observationGeneration: 1,
  delegation: {
    actor: SESSION,
    onBehalfOf: h.admin,
    grantedScope: { kind: 'all' as const },
    parentBindingId: null,
  },
})
const EXPORTED = (moveId: string) => ({
  state: 'succeeded' as const,
  result: { worktreeName: 'issue-42', sizeBytes: PACKAGE.length, binding: binding(moveId) },
})
const IMPORTED = {
  state: 'succeeded' as const,
  result: { cwd: TARGET_CWD, worktreeRoot: TARGET_CWD, observationGeneration: 2 },
}
const PREPARED = (...have: number[]) => ({
  state: 'succeeded' as const,
  result: { have: have.map(SHA) },
})
const OK = { state: 'succeeded' as const }

/** Open the move with `connected` linked; answers its id (the move is `preparing`). */
async function opened(connected: MachineId[] = [SRC, TGT]): Promise<string> {
  for (const machineId of connected) await h.connect(machineId)
  const answer = await h.open()
  expect(answer.kind).toBe('opened')
  await h.flush()
  return answer.move.id
}

async function prepared(id: string): Promise<void> {
  await h.report(TGT, legs(id).prepare, PREPARED(1))
}
async function exported(id: string, leg = legs(id).export): Promise<void> {
  await h.writePackage(leg)
  await h.report(SRC, leg, EXPORTED(id))
}
async function imported(id: string): Promise<void> {
  await h.report(TGT, legs(id).import, IMPORTED)
}
async function committedSource(id: string): Promise<void> {
  await h.report(SRC, legs(id).commitSource, OK)
}

const STEPS = [
  'preparing',
  'exporting',
  'importing',
  'committing-source',
  'committing-target',
] as const
type OpenStep = (typeof STEPS)[number]

/**
 * Bring a new move to `step`, every leg before it answered. `handed: false`: the machine of the
 * step's open leg is away when that leg is created, so it waits on the server.
 */
async function moveTo(step: OpenStep, handed = true): Promise<string> {
  const away = handed ? undefined : openLeg('', step).machine
  const id = await opened(away !== undefined && step === 'preparing' ? [SRC] : [SRC, TGT])
  const path = [prepared, exported, imported, committedSource].slice(0, STEPS.indexOf(step))
  for (const [at, go] of path.entries()) {
    if (away !== undefined && at === path.length - 1) await h.disconnect(away)
    await go(id)
  }
  expect(await h.moveOf()).toMatchObject({ id, step })
  // The machine states its mark again: what waits is handed over now, not at the nudge's
  // pace (a Postgres wake-up arrives later than a SQLite one).
  if (handed) await h.connect(openLeg(id, step).machine)
  expect(await h.command(openLeg(id, step).leg)).toMatchObject({ handedOver: handed })
  return id
}

/** The leg a move waits on in `step`, and the machine it runs on. */
const openLeg = (id: string, step: OpenStep): { leg: string; machine: MachineId } =>
  ({
    preparing: { leg: legs(id).prepare, machine: TGT },
    exporting: { leg: legs(id).export, machine: SRC },
    importing: { leg: legs(id).import, machine: TGT },
    'committing-source': { leg: legs(id).commitSource, machine: SRC },
    'committing-target': { leg: legs(id).commitTarget, machine: TGT },
  })[step]

/** A person's cancel of the open move, in a system write as the record's runner makes it. */
async function cancel() {
  const move = await h.moveOf()
  if (!move) throw new Error('no open move to cancel')
  const ctx = commandEndedContext(h.store)
  const answer = await asSystemWrite(
    async () =>
      await ctx.ledger.writes
        .system('sessions.lifecycle')
        .commit({ write: async (scope) => await cancelMove(ctx, scope, move) }),
  )
  await h.flush()
  return answer.result
}

const ended = async (id: string) => await h.store.machineMoves.get(id)
const runsOn = async (machineId: MachineId) =>
  (await h.store.machineCommands.openOfKind(machineId, 'session.run')).map((run) => run.id)
const rollbackRunOf = (id: string) =>
  runCommandId.forTransition(SESSION, `adopt:${id}:source-rollback-launch`)
const launchRunOf = (id: string) => runCommandId.forTransition(SESSION, `adopt:${id}:target-launch`)

/** Every END: nothing parked, no row of the package, its objects gone, the mark cleared. */
async function endsClean(id: string): Promise<void> {
  expect(await h.parked()).toEqual([])
  expect(await h.fileRows(id)).toBe(0)
  await expect.poll(() => h.objectNames(), { timeout: 5000, interval: 20 }).toEqual([])
  expect((await h.row()).handoffTargetMachineId ?? null).toBeNull()
  expect(await h.moveOf()).toBeNull()
}

/** The record ended failed with this code, and a sentence. */
async function recordFailed(code: string, sentence?: RegExp): Promise<void> {
  const record = await h.record()
  expect(record?.status).toBe('failed')
  expect(record?.error?.code).toBe(code)
  if (sentence) expect(record?.error?.message).toMatch(sentence)
}

/** The session was never stopped or was restarted on the source: on the source, no run moved. */
async function stillOnSource(opts: { rollback?: string } = {}): Promise<void> {
  expect(await h.row()).toMatchObject({ machineId: SRC, cwd: SOURCE_CWD })
  expect(await runsOn(TGT)).toEqual([])
  expect(await runsOn(SRC)).toEqual(opts.rollback ? [opts.rollback] : [])
}

// ---- 1, 14: done --------------------------------------------------------------------------------

describe('1. a move that ends done', () => {
  it("the session runs on the target with its conversation; the issue's home followed; the source worktree's removal is created", async () => {
    await harness()
    const id = await moveTo('committing-target')
    await h.report(TGT, legs(id).commitTarget, OK)
    expect(await ended(id)).toMatchObject({ outcome: 'done', targetCwd: TARGET_CWD })
    const moved = await h.row()
    expect(moved).toMatchObject({ machineId: TGT, cwd: TARGET_CWD })
    // Its history was not handled yet: the target is asked for it (POD-9195).
    expect(moved?.historyState).toBeUndefined()
    // Its conversation: the launch on the target adopts the binding the import claimed.
    const launch = await h.command(launchRunOf(id))
    expect(launch).toMatchObject({ machineId: TGT })
    expect((launch?.body as SessionRunCommandBody).wish.adoptedBinding).toMatchObject({
      transferId: id,
      role: 'target',
    })
    expect(await runsOn(SRC)).toEqual([])
    // The issue's home followed the session.
    expect(await h.store.issues.getIssue(ISSUE)).toMatchObject({
      machineId: TGT,
      repoPath: TARGET_REPO,
      worktreePath: TARGET_CWD,
    })
    // The source worktree's removal (its free) waits for the source.
    const frees = await h.store.machineCommands.openOfKind(SRC, 'worktree.free')
    expect(frees).toHaveLength(1)
    expect(JSON.parse(frees[0]?.bodyJson ?? 'null')).toMatchObject({
      issueId: ISSUE,
      worktreePath: SOURCE_CWD,
      job: 'handoff',
    })
    expect(await h.record()).toMatchObject({
      status: 'succeeded',
      result: { ok: true, outcome: 'done', newCwd: TARGET_CWD },
    })
    await endsClean(id)
  })
})

// ---- 2: other OS processes ----------------------------------------------------------------------

/** Every file under `dir`, relative. */
const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))

/** One machine process: another OS process opens the database, plays `steps`, and exits. */
async function machineProcess(plan: MoveProcessPlan): Promise<void> {
  const script = fileURLToPath(
    new URL('../../../test-support/session-move-process.ts', import.meta.url),
  )
  const bun = process.versions.bun === undefined ? 'bun' : process.execPath
  const child = spawn(bun, ['--conditions=@podium/source', script], {
    env: { ...process.env, PODIUM_DEVELOPMENT: '1', SESSION_MOVE_PLAN: JSON.stringify(plan) },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', (data) => {
    output = `${output}${data}`.slice(-8000)
  })
  child.stderr.on('data', (data) => {
    output = `${output}${data}`.slice(-8000)
  })
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', resolve)
  })
  if (code !== 0) throw new Error(`the machine process exited ${code}:\n${output}`)
}

describe('2. every leg is applied by another OS process than the one that opened the move', () => {
  it('ends done the same', { timeout: 240_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-move-processes-'))
    const stateDir = join(dir, 'state')
    const path = join(dir, 'podium.db')
    const storage = new LocalBlobStorage({ stateDir })
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    // THE API PROCESS: this one opens the move and never links a machine.
    await harness({
      location: path,
      files: {
        storage,
        names: () => {
          try {
            return filesUnder(stateDir)
          } catch {
            return []
          }
        },
      },
    })
    const location = await testStoreLocation(path)
    const id = (await h.open()).move.id
    const l = legs(id)
    const steps: Array<[MoveProcessStep[], string | null]> = [
      [[{ op: 'report', machineId: TGT, id: l.prepare, end: PREPARED(1) }], 'exporting'],
      [
        [
          { op: 'package', exportId: l.export },
          { op: 'report', machineId: SRC, id: l.export, end: EXPORTED(id) },
        ],
        'importing',
      ],
      [[{ op: 'report', machineId: TGT, id: l.import, end: IMPORTED }], 'committing-source'],
      [[{ op: 'report', machineId: SRC, id: l.commitSource, end: OK }], 'committing-target'],
      [[{ op: 'report', machineId: TGT, id: l.commitTarget, end: OK }], null],
    ]
    for (const [plan, next] of steps) {
      // A server restart in every step: each leg's report reaches a process of its own.
      await machineProcess({ location, stateDir, steps: plan })
      expect((await ended(id))?.step).toBe(next ?? 'committing-target')
      if (next !== null) expect((await ended(id))?.outcome).toBeNull()
    }
    expect(await ended(id)).toMatchObject({ outcome: 'done', targetCwd: TARGET_CWD })
    expect(await h.row()).toMatchObject({ machineId: TGT, cwd: TARGET_CWD })
    expect(await h.command(launchRunOf(id))).toMatchObject({ machineId: TGT })
    expect(await h.store.issues.getIssue(ISSUE)).toMatchObject({ machineId: TGT })
    expect(await h.store.machineCommands.openOfKind(SRC, 'worktree.free')).toHaveLength(1)
    expect(await h.record()).toMatchObject({ status: 'succeeded' })
    await endsClean(id)
  })
})

// ---- 3: offline before the hand-over: the worker's expiry job -------------------------------------

describe("3. a machine offline before the hand-over: the background worker's expiry job ends the leg", () => {
  it('preparing, the target offline: not before two minutes; then failed, the session never stopped', async () => {
    await harness()
    const id = await opened([SRC])
    expect(await h.command(legs(id).prepare)).toMatchObject({ handedOver: false })
    // (C) inside the limit nothing ends.
    await h.workerExpiry(Date.now() + MOVE_START_BY_MS - 10_000)
    expect(await h.moveOf()).toMatchObject({ id, step: 'preparing' })
    await h.workerExpiry(Date.now() + MOVE_START_BY_MS + 10_000)
    expect(await ended(id)).toMatchObject({ outcome: 'failed', reason: 'prepare-expired' })
    await recordFailed('prepare-expired', /tgt-box did not connect in time/)
    await stillOnSource()
    await endsClean(id)
  })

  it('exporting, the source offline: failed, the session never stopped', async () => {
    await harness()
    const id = await opened([TGT])
    await prepared(id)
    expect(await h.command(legs(id).export)).toMatchObject({ handedOver: false })
    await h.workerExpiry(Date.now() + MOVE_START_BY_MS - 10_000)
    expect(await h.moveOf()).toMatchObject({ id, step: 'exporting' })
    await h.workerExpiry(Date.now() + MOVE_START_BY_MS + 10_000)
    expect(await ended(id)).toMatchObject({ outcome: 'failed', reason: 'export-expired' })
    await recordFailed('export-expired', /src-box did not connect in time/)
    await stillOnSource()
    await endsClean(id)
  })

  it("importing, the target offline: the source's abort, then the session runs on the source again", async () => {
    await harness()
    const id = await opened()
    await prepared(id)
    await h.disconnect(TGT)
    await exported(id)
    expect(await h.command(legs(id).import)).toMatchObject({ handedOver: false })
    await h.workerExpiry(Date.now() + MOVE_START_BY_MS - 10_000)
    expect(await h.moveOf()).toMatchObject({ id, step: 'importing' })
    await h.workerExpiry(Date.now() + MOVE_START_BY_MS + 10_000)
    expect(await h.moveOf()).toMatchObject({
      step: 'aborting',
      reason: 'import-expired',
      sourceAbort: 'open',
      targetAbort: null,
    })
    expect(await h.command(legs(id).abortTarget)).toBeUndefined()
    await h.report(SRC, legs(id).abortSource, OK)
    expect(await ended(id)).toMatchObject({ outcome: 'rolled-back', reason: 'import-expired' })
    await recordFailed('import-expired', /tgt-box did not connect in time/)
    await stillOnSource({ rollback: rollbackRunOf(id) })
    await endsClean(id)
  })
})

// ---- 4, 5: lost after the hand-over -------------------------------------------------------------

describe('4. a machine lost after the hand-over: nothing ends by itself; the cancel table', () => {
  const WAITS: Record<OpenStep, RegExp> = {
    preparing: /tgt-box/,
    exporting: /src-box/,
    importing: /tgt-box/,
    'committing-source': /src-box/,
    'committing-target': /tgt-box/,
  }

  for (const step of STEPS) {
    it(`${step}: the leg stays open past every limit, and the record names the machine`, async () => {
      await harness()
      const id = await moveTo(step)
      const { leg, machine } = openLeg(id, step)
      expect(await h.command(leg)).toMatchObject({ handedOver: true, endedAt: null })
      await h.disconnect(machine)
      await h.workerExpiry(Date.now() + 60 * 60_000)
      expect(await h.moveOf()).toMatchObject({ id, step, outcome: null })
      expect(await h.command(leg)).toMatchObject({ endedAt: null })
      expect((await h.record())?.stage).toMatch(WAITS[step])
      expect((await h.row()).handoffTargetMachineId).toBe(TGT)
      expect(await h.parked()).toEqual([])
    })
  }

  it('preparing: a cancel ends the move cancelled; the session never stopped', async () => {
    await harness()
    const id = await moveTo('preparing')
    await h.disconnect(TGT)
    expect(await cancel()).toMatchObject({ ok: true })
    expect(await ended(id)).toMatchObject({ outcome: 'cancelled', reason: 'cancelled' })
    // It reached its machine: the cancel is asked of the target when it is back.
    expect(await h.command(legs(id).prepare)).toMatchObject({
      endedAt: null,
      cancelRequested: true,
    })
    await recordFailed('cancelled', /Handoff cancelled/)
    await stillOnSource()
    await endsClean(id)
  })

  it("exporting: a cancel queues the source's abort behind the export; the source resumes when it is back", async () => {
    await harness()
    const id = await moveTo('exporting')
    await h.disconnect(SRC)
    expect(await cancel()).toMatchObject({ ok: true })
    expect(await h.moveOf()).toMatchObject({ step: 'aborting', reason: 'cancelled' })
    expect(await h.command(legs(id).abortSource)).toMatchObject({ handedOver: false })
    // The source comes back: its export ended late (its package goes), then its abort.
    await exported(id)
    expect(await h.moveOf()).toMatchObject({ step: 'aborting' })
    await h.report(SRC, legs(id).abortSource, OK)
    expect(await ended(id)).toMatchObject({ outcome: 'rolled-back', reason: 'cancelled' })
    await recordFailed('cancelled', /back on src-box/)
    await stillOnSource({ rollback: rollbackRunOf(id) })
    await endsClean(id)
  })

  it('importing: a cancel aborts both sides; the source resumes without the target', async () => {
    await harness()
    const id = await moveTo('importing')
    await h.disconnect(TGT)
    expect(await cancel()).toMatchObject({ ok: true })
    expect(await h.moveOf()).toMatchObject({
      step: 'aborting',
      sourceAbort: 'open',
      targetAbort: 'open',
    })
    await h.report(SRC, legs(id).abortSource, OK)
    expect(await ended(id)).toMatchObject({
      outcome: 'rolled-back',
      reason: 'cancelled',
      targetAbort: 'open',
    })
    await stillOnSource({ rollback: rollbackRunOf(id) })
    // The target comes back later: its import ends late, its abort is recorded.
    await imported(id)
    await h.report(TGT, legs(id).abortTarget, OK)
    expect(await ended(id)).toMatchObject({ outcome: 'rolled-back', targetAbort: 'ended' })
    await stillOnSource({ rollback: rollbackRunOf(id) })
    await endsClean(id)
  })

  it("5. committing-source: a cancel starts the session on the target with the adopted binding; the source's commit runs when it reconnects", async () => {
    await harness()
    const id = await opened()
    await prepared(id)
    await exported(id)
    // The source is lost before its commit is handed over.
    await h.disconnect(SRC)
    await imported(id)
    expect(await h.moveOf()).toMatchObject({ step: 'committing-source' })
    expect(await h.command(legs(id).commitSource)).toMatchObject({ handedOver: false })
    expect(await cancel()).toMatchObject({ ok: true })
    expect(await h.moveOf()).toMatchObject({
      step: 'committing-target',
      reason: 'cancelled-after-claim',
    })
    await h.report(TGT, legs(id).commitTarget, OK)
    expect(await ended(id)).toMatchObject({ outcome: 'done' })
    const launch = await h.command(launchRunOf(id))
    expect((launch?.body as SessionRunCommandBody).wish.adoptedBinding).toMatchObject({
      transferId: id,
      role: 'target',
    })
    expect(await h.row()).toMatchObject({ machineId: TGT })
    // The source reconnects: its commit is handed over now, and its end changes nothing.
    expect(await h.command(legs(id).commitSource)).toMatchObject({ endedAt: null })
    await h.connect(SRC)
    expect(h.handed(SRC)).toContain(legs(id).commitSource)
    await committedSource(id)
    expect(await h.command(legs(id).commitSource)).toMatchObject({ state: 'succeeded' })
    expect(await ended(id)).toMatchObject({ outcome: 'done' })
    expect(await h.row()).toMatchObject({ machineId: TGT })
    await endsClean(id)
  })

  it('committing-target: a cancel is refused, nothing changes', async () => {
    await harness()
    const id = await moveTo('committing-target')
    await h.disconnect(TGT)
    expect(await cancel()).toMatchObject({ ok: false, refusal: 'nothing-to-cancel' })
    expect(await h.moveOf()).toMatchObject({ id, step: 'committing-target' })
  })

  it('aborting: a cancel is refused, nothing changes', async () => {
    await harness()
    const id = await moveTo('importing')
    await h.report(TGT, legs(id).import, { state: 'failed', reason: 'import-failed' })
    expect(await h.moveOf()).toMatchObject({ step: 'aborting' })
    expect(await cancel()).toMatchObject({ ok: false, refusal: 'nothing-to-cancel' })
    expect(await h.moveOf()).toMatchObject({ id, step: 'aborting' })
  })
})

// ---- 7: unknown, and a machine deleted ----------------------------------------------------------

describe('7. a leg ending unknown, in each step', () => {
  it('preparing: failed, the session never stopped', async () => {
    await harness()
    const id = await moveTo('preparing')
    await h.report(TGT, legs(id).prepare, { state: 'unknown' })
    expect(await ended(id)).toMatchObject({ outcome: 'failed', reason: 'prepare-unknown' })
    await recordFailed('prepare-unknown')
    await stillOnSource()
    await endsClean(id)
  })

  it("exporting: the source's abort, then the rollback run", async () => {
    await harness()
    const id = await moveTo('exporting')
    await h.report(SRC, legs(id).export, { state: 'unknown' })
    expect(await h.moveOf()).toMatchObject({ step: 'aborting', reason: 'export-unknown' })
    await h.report(SRC, legs(id).abortSource, OK)
    expect(await ended(id)).toMatchObject({ outcome: 'rolled-back', reason: 'export-unknown' })
    await stillOnSource({ rollback: rollbackRunOf(id) })
    await endsClean(id)
  })

  it('importing: both aborts; the source resumes on its own', async () => {
    await harness()
    const id = await moveTo('importing')
    await h.report(TGT, legs(id).import, { state: 'unknown' })
    expect(await h.moveOf()).toMatchObject({
      step: 'aborting',
      reason: 'import-unknown',
      sourceAbort: 'open',
      targetAbort: 'open',
    })
    await h.report(SRC, legs(id).abortSource, OK)
    expect(await ended(id)).toMatchObject({ outcome: 'rolled-back' })
    await h.report(TGT, legs(id).abortTarget, OK)
    expect(await ended(id)).toMatchObject({ targetAbort: 'ended' })
    await stillOnSource({ rollback: rollbackRunOf(id) })
    await endsClean(id)
  })

  it('committing-source: the target commits all the same; done', async () => {
    await harness()
    const id = await moveTo('committing-source')
    await h.report(SRC, legs(id).commitSource, { state: 'unknown' })
    expect(await h.moveOf()).toMatchObject({
      step: 'committing-target',
      reason: 'source-commit-unknown',
    })
    await h.report(TGT, legs(id).commitTarget, OK)
    expect(await ended(id)).toMatchObject({ outcome: 'done' })
    expect(await h.row()).toMatchObject({ machineId: TGT })
    await endsClean(id)
  })

  it('committing-target: target-kept, no run, adopt_move_id set', async () => {
    await harness()
    const id = await moveTo('committing-target')
    await h.report(TGT, legs(id).commitTarget, { state: 'unknown' })
    expect(await ended(id)).toMatchObject({
      outcome: 'target-kept',
      reason: 'target-commit-unknown',
    })
    expect(await h.row()).toMatchObject({ machineId: TGT, adoptMoveId: id })
    expect(await runsOn(TGT)).toEqual([])
    expect(await runsOn(SRC)).toEqual([])
    expect(await h.record()).toMatchObject({ status: 'succeeded' })
    await endsClean(id)
  })

  it('keeps the conversation failure on the effect after the source rolls back', async () => {
    await harness()
    const id = await moveTo('exporting')
    await h.report(SRC, legs(id).export, {
      state: 'failed',
      reason: 'export-failed',
      result: { error: 'Claude transcript not found' },
    })
    await h.report(SRC, legs(id).abortSource, { state: 'succeeded' })
    await recordFailed(
      'export-missing-transcript',
      /couldn't find the saved conversation.*session stayed there/,
    )
    await stillOnSource({ rollback: rollbackRunOf(id) })
    await endsClean(id)
  })

  it("aborting: the source's abort unknown ends rolled-back with no run", async () => {
    await harness()
    const id = await moveTo('exporting')
    await h.report(SRC, legs(id).export, { state: 'failed', reason: 'export-failed' })
    await h.report(SRC, legs(id).abortSource, { state: 'unknown' })
    expect(await ended(id)).toMatchObject({
      outcome: 'rolled-back',
      reason: 'source-abort-unknown',
      sourceAbort: 'failed',
    })
    await recordFailed('source-abort-unknown', /did not confirm/)
    await stillOnSource()
    await endsClean(id)
  })
})

describe('7. deleting a machine with an open move succeeds, and the move ends as the table says', () => {
  it('preparing, the target deleted: failed', async () => {
    await harness()
    const id = await moveTo('preparing')
    await h.deleteMachine(TGT)
    expect(await ended(id)).toMatchObject({ outcome: 'failed', reason: 'prepare-machine-deleted' })
    await stillOnSource()
    await endsClean(id)
  })

  it('exporting, the source deleted: its abort is refused; rolled-back, no run', async () => {
    await harness()
    const id = await moveTo('exporting')
    await h.deleteMachine(SRC)
    expect(await ended(id)).toMatchObject({
      outcome: 'rolled-back',
      reason: 'source-abort-refused',
      sourceAbort: 'failed',
    })
    expect(await h.command(legs(id).abortSource)).toBeUndefined()
    expect(await runsOn(SRC)).toEqual([])
    await endsClean(id)
  })

  it('exporting, the target deleted: the import is refused (B: a revoked machine); the source resumes', async () => {
    await harness()
    const id = await moveTo('exporting')
    await h.deleteMachine(TGT)
    expect(await h.moveOf()).toMatchObject({ step: 'exporting' })
    await exported(id)
    expect(await h.command(legs(id).import)).toBeUndefined()
    expect(await h.moveOf()).toMatchObject({ step: 'aborting', reason: 'import-refused' })
    await h.report(SRC, legs(id).abortSource, OK)
    expect(await ended(id)).toMatchObject({ outcome: 'rolled-back', reason: 'import-refused' })
    await stillOnSource({ rollback: rollbackRunOf(id) })
    await endsClean(id)
  })

  it("importing, the target deleted: its abort is refused, the source's runs; rolled-back", async () => {
    await harness()
    const id = await moveTo('importing')
    await h.deleteMachine(TGT)
    expect(await h.moveOf()).toMatchObject({
      step: 'aborting',
      reason: 'import-machine-deleted',
      sourceAbort: 'open',
      targetAbort: 'failed',
    })
    await h.report(SRC, legs(id).abortSource, OK)
    expect(await ended(id)).toMatchObject({ outcome: 'rolled-back' })
    expect(await h.row()).toMatchObject({ machineId: SRC })
    expect(await runsOn(SRC)).toEqual([rollbackRunOf(id)])
    await endsClean(id)
  })

  it('committing-source, the source deleted: the target commits; done', async () => {
    await harness()
    const id = await moveTo('committing-source')
    await h.deleteMachine(SRC)
    expect(await h.moveOf()).toMatchObject({
      step: 'committing-target',
      reason: 'source-commit-machine-deleted',
    })
    await h.report(TGT, legs(id).commitTarget, OK)
    expect(await ended(id)).toMatchObject({ outcome: 'done' })
    expect(await h.row()).toMatchObject({ machineId: TGT })
    await endsClean(id)
  })

  it('committing-target, the target deleted: failed target-gone, the session stays on the source', async () => {
    await harness()
    const id = await moveTo('committing-target')
    await h.deleteMachine(TGT)
    expect(await ended(id)).toMatchObject({ outcome: 'failed', reason: 'target-gone' })
    await recordFailed('target-gone', /tgt-box was removed during the handoff/)
    expect(await h.row()).toMatchObject({ machineId: SRC })
    await endsClean(id)
  })

  it('aborting, the source deleted: its abort ends unknown; rolled-back, no run', async () => {
    await harness()
    const id = await moveTo('exporting')
    await h.report(SRC, legs(id).export, { state: 'failed', reason: 'export-failed' })
    await h.connect(SRC)
    await h.deleteMachine(SRC)
    expect(await ended(id)).toMatchObject({
      outcome: 'rolled-back',
      reason: 'source-abort-machine-deleted',
    })
    expect(await runsOn(SRC)).toEqual([])
    await endsClean(id)
  })
})

// ---- 8: the session or its issue deleted --------------------------------------------------------

describe('8. the session deleted, and separately its issue deleted, in each step', () => {
  for (const by of ['session', 'issue'] as const) {
    for (const step of STEPS) {
      for (const handed of [true, false]) {
        it(`${by} deleted in ${step}, its open leg ${handed ? 'handed over' : 'not handed over'}`, async () => {
          await harness()
          await deletedAndChecked(await moveTo(step, handed), step, by)
        })
      }
    }
  }

  async function deletedAndChecked(
    id: string,
    step: OpenStep,
    by: 'session' | 'issue',
  ): Promise<void> {
    await h.deleteSession(by)
    const move = await ended(id)
    expect(move).toMatchObject({ outcome: 'session-deleted' })
    // An abort for every side whose claim leg reached its machine.
    const sourceClaimed = (await h.command(legs(id).export))?.handedOver === true
    const targetClaimed = (await h.command(legs(id).import))?.handedOver === true
    expect(move?.sourceAbort ?? null).toBe(sourceClaimed ? 'open' : null)
    expect(move?.targetAbort ?? null).toBe(targetClaimed ? 'open' : null)
    expect((await h.command(legs(id).abortSource)) !== undefined).toBe(sourceClaimed)
    expect((await h.command(legs(id).abortTarget)) !== undefined).toBe(targetClaimed)
    await recordFailed('session-deleted', /deleted during the handoff/)
    // From committing-source on, neither machine keeps the session.
    if (step === 'committing-source' || step === 'committing-target') {
      for (const machineId of [SRC, TGT]) {
        expect(await h.store.machineCommands.openOfKind(machineId, 'session.remove')).toHaveLength(
          1,
        )
      }
    }
    expect(await h.parked()).toEqual([])
    expect(await h.fileRows(id)).toBe(0)
    await expect.poll(() => h.objectNames(), { timeout: 5000, interval: 20 }).toEqual([])
    expect(await h.moveOf()).toBeNull()
  }

  it('a delete during a running export: after the export ends no file row and no object remains', async () => {
    await harness()
    const id = await moveTo('exporting')
    // The source has written the package and not reported yet.
    await h.writePackage(legs(id).export)
    expect(await h.store.machineCommandFiles.get(legs(id).export, 'package')).toBeDefined()
    await h.deleteSession('session')
    expect(await ended(id)).toMatchObject({ outcome: 'session-deleted', sourceAbort: 'open' })
    // The export ends late: its package goes with it.
    await h.report(SRC, legs(id).export, EXPORTED(id))
    await h.report(SRC, legs(id).abortSource, OK)
    expect(await ended(id)).toMatchObject({ outcome: 'session-deleted', sourceAbort: 'ended' })
    expect(await h.fileRows(id)).toBe(0)
    await expect.poll(() => h.objectNames(), { timeout: 5000, interval: 20 }).toEqual([])
    expect(await h.parked()).toEqual([])
  })
})

// ---- 9: a message typed during the move ---------------------------------------------------------

describe('9. a message sent during a move arrives once, on the machine that has the session at the end', () => {
  /** A person types into the session: the row is queued and its delivery asked for. */
  async function typed(): Promise<void> {
    await h.store.transact(async () => {
      await h.store.sync.enqueueMessage({
        id: 'msg-8326',
        sessionId: SESSION,
        text: 'typed during the move',
        queuedAt: Date.now(),
        inputOrigin: 'human',
        principalKind: 'user',
        principalRef: h.admin,
        actorKind: 'user',
        actorId: h.admin,
      })
      expect(await ensureDeliverCommands(h.store, SESSION)).toBeUndefined()
    })
    await h.flush()
  }

  const deliveries = async (machineId: MachineId) =>
    await h.store.machineCommands.openOfKind(machineId, SESSION_DELIVER_KIND)

  async function arrivesOnceOn(machineId: MachineId): Promise<void> {
    const other = machineId === SRC ? TGT : SRC
    const here = await deliveries(machineId)
    expect(here).toHaveLength(1)
    expect(JSON.parse(here[0]?.bodyJson ?? 'null')).toMatchObject({ rowId: 'msg-8326' })
    expect(here[0]?.partition).toBe(sessionPartition(SESSION))
    expect(await deliveries(other)).toEqual([])
  }

  it('done: on the target', async () => {
    await harness()
    const id = await opened()
    await typed()
    await prepared(id)
    await exported(id)
    await imported(id)
    await committedSource(id)
    expect(await deliveries(SRC)).toEqual([])
    await h.report(TGT, legs(id).commitTarget, OK)
    expect(await ended(id)).toMatchObject({ outcome: 'done' })
    await arrivesOnceOn(TGT)
  })

  it('rolled-back: on the source', async () => {
    await harness()
    const id = await moveTo('importing')
    await typed()
    await h.report(TGT, legs(id).import, { state: 'failed', reason: 'import-failed' })
    await h.report(SRC, legs(id).abortSource, OK)
    expect(await ended(id)).toMatchObject({ outcome: 'rolled-back' })
    await arrivesOnceOn(SRC)
  })

  it('cancelled in preparing: on the source', async () => {
    await harness()
    const id = await opened()
    await typed()
    await cancel()
    expect(await ended(id)).toMatchObject({ outcome: 'cancelled' })
    await arrivesOnceOn(SRC)
  })

  it('an expired export: on the source', async () => {
    await harness()
    const id = await opened([TGT])
    await typed()
    await prepared(id)
    await h.workerExpiry(Date.now() + MOVE_START_BY_MS + 10_000)
    expect(await ended(id)).toMatchObject({ outcome: 'failed', reason: 'export-expired' })
    await arrivesOnceOn(SRC)
  })

  it('a delivery waiting before the move is cancelled at the opening and given again at the end', async () => {
    await harness()
    // The source is away: the delivery waits for it.
    await h.store.transact(async () => {
      await h.store.sync.enqueueMessage({
        id: 'msg-8326',
        sessionId: SESSION,
        text: 'typed before the move',
        queuedAt: Date.now(),
        inputOrigin: 'human',
        principalKind: 'user',
        principalRef: h.admin,
        actorKind: 'user',
        actorId: h.admin,
      })
      expect(await ensureDeliverCommands(h.store, SESSION)).toBeDefined()
    })
    const [before] = await deliveries(SRC)
    if (!before) throw new Error('no delivery waits before the move')
    const id = await opened([TGT])
    expect(await h.command(before.id)).toMatchObject({ state: 'cancelled' })
    await h.connect(SRC)
    await cancel()
    expect(await ended(id)).toMatchObject({ outcome: 'cancelled' })
    await arrivesOnceOn(SRC)
  })
})

// ---- 11: the base agreement ---------------------------------------------------------------------

describe('11. the base agreement', () => {
  it('a target ahead of the source on every candidate ref still gets its handoff (round 2 once)', async () => {
    await harness()
    const id = await opened()
    // The target's tips are unknown to the source.
    await h.report(TGT, legs(id).prepare, PREPARED(9))
    await h.report(SRC, legs(id).export, {
      state: 'failed',
      reason: 'no-common-base',
      result: { tips: [SHA(1)] },
    })
    // The target has the source's tip in its history.
    await h.report(TGT, legs(id).prepare2, PREPARED(1))
    expect(await h.command(legs(id).export2)).toMatchObject({ body: { basis: [SHA(1)] } })
    await exported(id, legs(id).export2)
    expect(await h.command(legs(id).import)).toBeDefined()
    await imported(id)
    await committedSource(id)
    await h.report(TGT, legs(id).commitTarget, OK)
    expect(await ended(id)).toMatchObject({ outcome: 'done', round: 2 })
    expect(await h.row()).toMatchObject({ machineId: TGT })
    await endsClean(id)
  })

  it('no shared history at all: refused, nothing was touched', async () => {
    await harness()
    const id = await opened()
    await h.report(TGT, legs(id).prepare, PREPARED(9))
    await h.report(SRC, legs(id).export, {
      state: 'failed',
      reason: 'no-common-base',
      result: { tips: [SHA(1)] },
    })
    await h.report(TGT, legs(id).prepare2, PREPARED())
    expect(await ended(id)).toMatchObject({ outcome: 'failed', reason: 'no-common-base' })
    await recordFailed('no-common-base', /no commit in common/)
    expect(await h.command(legs(id).export2)).toBeUndefined()
    expect(await h.command(legs(id).abortSource)).toBeUndefined()
    await stillOnSource()
    await endsClean(id)
  })
})

// ---- 17 B: the end handlers ---------------------------------------------------------------------

describe('17 B. every end handler: the row missing, the same end twice, a refused next command', () => {
  it('the same end twice changes nothing the second time, in every leg', async () => {
    await harness()
    const id = await opened()
    const twice = async (
      machine: MachineId,
      leg: string,
      end: Parameters<MoveHarness['report']>[2],
    ) => {
      await h.report(machine, leg, end)
      const after = await ended(id)
      await h.report(machine, leg, end)
      expect(await ended(id)).toEqual(after)
      expect(await h.parked()).toEqual([])
    }
    await twice(TGT, legs(id).prepare, PREPARED(1))
    await h.writePackage(legs(id).export)
    await twice(SRC, legs(id).export, EXPORTED(id))
    await twice(TGT, legs(id).import, IMPORTED)
    await twice(SRC, legs(id).commitSource, OK)
    await twice(TGT, legs(id).commitTarget, OK)
    expect(await ended(id)).toMatchObject({ outcome: 'done' })
    await endsClean(id)
  })

  it("the move row missing: a source's commit reported after the move was purged changes nothing", async () => {
    await harness()
    const id = await moveTo('committing-source')
    await h.disconnect(SRC)
    await cancel()
    await h.report(TGT, legs(id).commitTarget, OK)
    expect(await ended(id)).toMatchObject({ outcome: 'done' })
    // The ended move is purged with its retention, then the source is back and reports.
    await h.store.transact(async () => await h.store.machineMoves.purgeEnded(Date.now() + 1, 100))
    expect(await ended(id)).toBeUndefined()
    await committedSource(id)
    expect(await h.command(legs(id).commitSource)).toMatchObject({ state: 'succeeded' })
    expect(await h.row()).toMatchObject({ machineId: TGT, cwd: TARGET_CWD })
    expect(await h.parked()).toEqual([])
    expect(await h.fileRows(id)).toBe(0)
  })

  /** `n` commands waiting in the session's partition on `machineId` (its machine away). */
  async function fillPartition(machineId: MachineId, n = 16): Promise<void> {
    for (let i = 0; i < n; i++) {
      await createMachineCommand(h.store, {
        id: `filler:${machineId}:${i}`,
        machineId,
        kind: HANDOFF_COMMIT_KIND,
        partition: sessionPartition(SESSION),
        body: {
          moveId: `mov_${randomUUID()}`,
          sessionId: SESSION,
          role: 'target',
          fromMachineId: SRC,
          toMachineId: TGT,
        },
      })
    }
  }

  it('a full partition refuses the prepare: failed with a named reason', async () => {
    await harness()
    await fillPartition(TGT)
    const id = await opened([SRC])
    expect(await ended(id)).toMatchObject({ outcome: 'failed', reason: 'prepare-refused' })
    await recordFailed('prepare-refused')
    await stillOnSource()
    await endsClean(id)
  })

  it('a full partition refuses the export: failed, the session never stopped', async () => {
    await harness()
    const id = await opened([TGT])
    await fillPartition(SRC)
    await prepared(id)
    expect(await ended(id)).toMatchObject({ outcome: 'failed', reason: 'export-refused' })
    await recordFailed('export-refused')
    await stillOnSource()
    await endsClean(id)
  })

  it("a full partition refuses the import: the source's abort, then the rollback run", async () => {
    await harness()
    const id = await opened([SRC, TGT])
    await prepared(id)
    await h.disconnect(TGT)
    await fillPartition(TGT)
    await exported(id)
    expect(await h.moveOf()).toMatchObject({ step: 'aborting', reason: 'import-refused' })
    await h.report(SRC, legs(id).abortSource, OK)
    expect(await ended(id)).toMatchObject({ outcome: 'rolled-back', reason: 'import-refused' })
    await stillOnSource({ rollback: rollbackRunOf(id) })
    await endsClean(id)
  })
})
