/**
 * Machine commands on the daemon (POD-7688): the store and the runner over a real daemon
 * database. The server is played by the test: it hands commands in and reads what goes out.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DaemonMessage, MachineCommandMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  daemonDatabaseIdentity,
  type MachineCommandStore,
  machineReportsOf,
  openMachineCommandStore,
  type ReportStore,
} from '../db'
import {
  fakeReportServerState,
  loopbackReportServer,
  type ReceivedFrame,
} from '../fixtures/report-server'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from '../fixtures/report-store'
import { MachineReportSender } from '../machine-reports'
import {
  type CommandKindDefinition,
  type CommandRestartRule,
  type CommandRunContext,
  createCommandKinds,
} from './kinds'
import { MachineCommandRunner } from './runner'

interface Body {
  n: number
  block?: boolean
  fail?: boolean
  /** Steps it reports as it starts (POD-8017). */
  steps?: string[]
}

const bodySchema = {
  safeParse: (value: unknown) =>
    typeof value === 'object' && value !== null && typeof (value as Body).n === 'number'
      ? { success: true as const, data: value as Body }
      : { success: false as const },
}

interface Harness {
  readonly dir: string
  readonly reports: ReportStore
  readonly store: MachineCommandStore
  readonly runner: MachineCommandRunner
  /** The daemon's report sender (POD-7725), answered by a fake server in this process. */
  readonly reportSender: MachineReportSender
  /** The frames sent, and each report the fake server saved, flattened. */
  readonly sent: ReceivedFrame[]
  /** The link came up: the runner's mark and the report handshake. */
  readonly linkUp: () => void
  /** Whether the fake server answers report batches; turned on, it answers the held ones. */
  readonly answerReports: (on: boolean) => void
  readonly runs: string[]
  /** The run context of each command, as its last run got it. */
  readonly contexts: Map<string, CommandRunContext>
  readonly release: (id: string) => void
  linked: boolean
  liveTurn: string
}

function harness(
  opts: { dir?: string; onRestart?: CommandRestartRule<Body>; withKind?: boolean } = {},
): Harness {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), 'podium-machine-commands-'))
  const reports = testReportStore(dir)
  const store = openMachineCommandStore(reports.db, reports)
  const sent: ReceivedFrame[] = []
  const reportServer = fakeReportServerState()
  const runs: string[] = []
  const contexts = new Map<string, CommandRunContext>()
  const gates = new Map<string, () => void>()
  const kinds = createCommandKinds()
  const h: Harness = {
    dir,
    reports,
    store,
    sent,
    runs,
    contexts,
    linked: true,
    liveTurn: 'turn-1',
    release: (id) => gates.get(id)?.(),
    runner: undefined as unknown as MachineCommandRunner,
    reportSender: undefined as unknown as MachineReportSender,
    linkUp: () => {
      h.runner.linkUp()
      h.reportSender.linkUp()
    },
    answerReports: (on) => {
      reportServer.answer = on
      if (on) for (const batch of reportServer.held.splice(0)) toServer(batch)
    },
  }
  const definition: CommandKindDefinition<Body> = {
    schema: bodySchema,
    run: async (body, context) => {
      runs.push(context.commandId)
      contexts.set(context.commandId, context)
      for (const step of body.steps ?? []) context.progress(step)
      if (body.block) {
        const outcome = await new Promise<'released' | 'aborted'>((resolve) => {
          gates.set(context.commandId, () => resolve('released'))
          context.signal.addEventListener('abort', () => resolve('aborted'), { once: true })
        })
        if (outcome === 'aborted') return { state: 'cancelled', reason: 'stopped' }
      }
      if (body.fail) return { state: 'failed', reason: 'boom' }
      return { state: 'succeeded', result: { echo: body.n } }
    },
    onRestart: opts.onRestart ?? 'unknown',
    runIf: (condition) => (condition as { turn?: string }).turn === h.liveTurn,
  }
  if (opts.withKind !== false) kinds.register('test.probe', definition)
  const runner = new MachineCommandRunner({
    store,
    kinds,
    databaseId: daemonDatabaseIdentity(reports.db).databaseId,
    send: (message) => {
      if (h.linked) sent.push(message)
    },
    linked: () => h.linked,
  })
  ;(h as { runner: MachineCommandRunner }).runner = runner
  const toServer = loopbackReportServer(reportServer, sent, () => reportSender)
  const reportSender = new MachineReportSender({
    store: machineReportsOf(reports).store,
    databaseId: daemonDatabaseIdentity(reports.db).databaseId,
    send: (message) => {
      if (h.linked) toServer(message)
    },
    linked: () => h.linked,
  })
  ;(h as { reportSender: MachineReportSender }).reportSender = reportSender
  // A harness starts linked: the server answered the report handshake.
  if (h.linked) reportSender.linkUp()
  return h
}

const command = (
  h: Harness,
  seq: number,
  id: string,
  body: Body,
  extra: Partial<MachineCommandMessage> = {},
): MachineCommandMessage => ({
  type: 'machineCommand',
  epoch: h.store.position().epoch,
  seq,
  after: seq - 1,
  id,
  kind: 'test.probe',
  partition: 'session:s1',
  body,
  ...extra,
})

const ofType = <T extends ReceivedFrame['type']>(sent: ReceivedFrame[], type: T) =>
  sent.filter((m): m is Extract<ReceivedFrame, { type: T }> => m.type === type)

/**
 * How a command stands or ended. A saved result deletes the ended row (POD-7725), and the fake
 * server saves at once, so an ended command is read from its saved result report once the row
 * is gone.
 */
const endOf = (h: Harness, id: string) =>
  h.store.get(id) ??
  ofType(h.sent, 'machineCommandResult')
    .filter((report) => report.id === id)
    .at(-1)

const settle = async (h: Harness): Promise<void> => {
  await new Promise<void>((resolve) => setImmediate(resolve))
  await h.runner.idle()
  await h.reportSender.idle()
  await new Promise<void>((resolve) => setImmediate(resolve))
}

afterEach(() => {
  releaseTestReportStores()
})

describe('the daemon machine-command store', () => {
  it('stores a command and raises the mark together, ignores a repeat and refuses a gap', () => {
    const h = harness()
    expect(h.store.position()).toEqual({ epoch: 0, mark: 0 })
    const one = { seq: 1, after: 0, id: 'c1', kind: 'test.probe', partition: 'p', body: { n: 1 } }
    expect(h.store.receive(one)).toBe('stored')
    expect(h.store.position()).toEqual({ epoch: 0, mark: 1 })
    expect(h.store.receive(one)).toBe('repeat')
    expect(h.store.receive({ ...one, seq: 3, after: 2, id: 'c3' })).toBe('gap')
    expect(h.store.position().mark).toBe(1)
    expect(h.store.get('c3')).toBeUndefined()
    expect(h.store.open().map((c) => c.id)).toEqual(['c1'])
  })

  it('keeps the mark and the commands across a reopen of the database', () => {
    const h = harness()
    h.store.receive({ seq: 1, after: 0, id: 'c1', kind: 'test.probe', partition: 'p', body: {} })
    closeTestReportStore(h.reports)
    const again = testReportStore(h.dir)
    const store = openMachineCommandStore(again.db, again)
    expect(store.position()).toEqual({ epoch: 0, mark: 1 })
    expect(store.get('c1')?.state).toBe('received')
  })
})

describe('the machine-command runner', () => {
  it('runs a command once, reports it, and deletes the row once the result is saved', async () => {
    const h = harness()
    h.answerReports(false)
    h.linkUp()
    expect(ofType(h.sent, 'machineCommandsReceived')[0]).toMatchObject({ epoch: 0, mark: 0 })
    h.runner.onCommand(command(h, 1, 'c1', { n: 7 }))
    await settle(h)
    expect(h.runs).toEqual(['c1'])
    expect(ofType(h.sent, 'machineCommandsReceived').at(-1)).toMatchObject({ mark: 1 })
    expect(h.store.get('c1')?.state).toBe('succeeded')
    // The reports wait in the database until the server saved them (POD-7725).
    const kinds = ['machineCommandStarted', 'machineCommandResult']
    expect(h.reports.listOf(kinds).map((r) => r.type)).toEqual(kinds)
    h.answerReports(true)
    await settle(h)
    const [started] = ofType(h.sent, 'machineCommandStarted')
    const [result] = ofType(h.sent, 'machineCommandResult')
    expect(started).toMatchObject({ epoch: 0, id: 'c1' })
    expect(result).toMatchObject({ epoch: 0, id: 'c1', state: 'succeeded', result: { echo: 7 } })
    // The saved result deletes the ended command and both reports.
    expect(h.store.get('c1')).toBeUndefined()
    expect(h.reports.listOf(kinds)).toEqual([])
  })

  it('runs a command sent twice once, and stores nothing past a gap until it is repaired', async () => {
    const h = harness()
    h.runner.linkUp()
    h.runner.onCommand(command(h, 1, 'c1', { n: 1 }))
    h.runner.onCommand(command(h, 1, 'c1', { n: 1 }))
    await settle(h)
    expect(h.runs).toEqual(['c1'])
    h.sent.length = 0
    h.runner.onCommand(command(h, 3, 'c3', { n: 3 }))
    await settle(h)
    expect(h.store.get('c3')).toBeUndefined()
    expect(ofType(h.sent, 'machineCommandsReceived')).toEqual([
      expect.objectContaining({ mark: 1 }),
    ])
    h.runner.onCommand(command(h, 2, 'c2', { n: 2 }))
    h.runner.onCommand(command(h, 3, 'c3', { n: 3 }))
    await settle(h)
    expect(h.runs).toEqual(['c1', 'c2', 'c3'])
    expect(h.store.position().mark).toBe(3)
  })

  it('skips a command whose run_if is false at the start: the late interrupt', async () => {
    const h = harness()
    h.liveTurn = 'turn-2'
    h.runner.onCommand(command(h, 1, 'c1', { n: 1 }, { runIf: { turn: 'turn-1' } }))
    await settle(h)
    expect(h.runs).toEqual([])
    expect(endOf(h, 'c1')).toMatchObject({ state: 'skipped', reason: 'run-if-false' })
    h.runner.onCommand(command(h, 2, 'c2', { n: 2 }, { runIf: { turn: 'turn-2' } }))
    await settle(h)
    expect(h.runs).toEqual(['c2'])
  })

  it('ends a kind it does not know as failed with unknown-kind', async () => {
    const h = harness({ withKind: false })
    h.runner.onCommand(command(h, 1, 'c1', { n: 1 }))
    await settle(h)
    expect(endOf(h, 'c1')).toMatchObject({ state: 'failed', reason: 'unknown-kind' })
  })

  it('runs one partition in number order one at a time; another partition does not wait', async () => {
    const h = harness()
    h.runner.onCommand(command(h, 1, 'a1', { n: 1, block: true }, { partition: 'a' }))
    h.runner.onCommand(command(h, 2, 'a2', { n: 2 }, { partition: 'a' }))
    h.runner.onCommand(command(h, 3, 'b1', { n: 3 }, { partition: 'b' }))
    await new Promise<void>((resolve) => setImmediate(resolve))
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    expect(h.runs).toEqual(['a1', 'b1'])
    expect(h.store.get('a2')?.state).toBe('received')
    expect(endOf(h, 'b1')?.state).toBe('succeeded')
    h.release('a1')
    await settle(h)
    expect(h.runs).toEqual(['a1', 'b1', 'a2'])
  })

  it('says a command of a kind and partition is open while it waits or runs, and not once it ended', async () => {
    const h = harness()
    h.runner.onCommand(command(h, 1, 'a1', { n: 1, block: true }, { partition: 'session:s1' }))
    h.runner.onCommand(command(h, 2, 'a2', { n: 2 }, { partition: 'session:s1' }))
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    expect(h.runner.hasOpen('test.probe', 'session:s1')).toBe(true)
    expect(h.runner.hasOpen('test.probe', 'session:s2')).toBe(false)
    expect(h.runner.hasOpen('session.run', 'session:s1')).toBe(false)
    h.release('a1')
    await settle(h)
    expect(h.runner.hasOpen('test.probe', 'session:s1')).toBe(false)
  })

  it('cancels a command before its start and stops one that runs', async () => {
    const h = harness()
    h.runner.onCommand(command(h, 1, 'c1', { n: 1, block: true }))
    h.runner.onCommand(command(h, 2, 'c2', { n: 2 }))
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    h.runner.onCancel({ type: 'machineCommandCancel', id: 'c2' })
    h.runner.onCancel({ type: 'machineCommandCancel', id: 'c1' })
    await settle(h)
    expect(endOf(h, 'c1')).toMatchObject({ state: 'cancelled', reason: 'stopped' })
    expect(endOf(h, 'c2')?.state).toBe('cancelled')
    expect(h.runs).toEqual(['c1'])
    // A cancel of a command that has ended changes nothing.
    h.runner.onCancel({ type: 'machineCommandCancel', id: 'c1' })
    expect(endOf(h, 'c1')?.state).toBe('cancelled')
  })

  it('finishes a command while the link is down and reports it once the link is back', async () => {
    const h = harness()
    h.runner.onCommand(command(h, 1, 'c1', { n: 1 }))
    h.linked = false
    // Only what goes out while the link is down: not the report handshake of the harness's start.
    h.sent.length = 0
    await settle(h)
    expect(h.store.get('c1')?.state).toBe('succeeded')
    expect(h.sent).toEqual([])
    h.linked = true
    h.linkUp()
    await settle(h)
    expect(h.sent.map((m) => m.type)).toEqual([
      'machineCommandsReceived',
      'machineReportsState',
      'machineReports',
      'machineCommandStarted',
      'machineCommandResult',
    ])
  })

  describe('a daemon killed while a command runs', () => {
    const killWhileRunning = async (onRestart: CommandRestartRule<Body>) => {
      const first = harness({ onRestart })
      first.runner.onCommand(command(first, 1, 'c1', { n: 5, block: true }))
      await new Promise<void>((resolve) => setTimeout(resolve, 20))
      expect(first.store.get('c1')?.state).toBe('running')
      // The process dies: nothing of it runs on, and the database is all that is left.
      first.runner.close()
      closeTestReportStore(first.reports)
      const second = harness({ dir: first.dir, onRestart })
      second.runner.start()
      // Not `settle`: a `repeat` kind blocks again until the test releases it.
      await new Promise<void>((resolve) => setTimeout(resolve, 20))
      return second
    }

    it('runs a `repeat` kind again, and it succeeds', async () => {
      const h = await killWhileRunning('repeat')
      // Unblocked on the second run: the restarted kind sees the same body, so let it through.
      h.release('c1')
      await settle(h)
      expect(h.runs).toEqual(['c1'])
      expect(endOf(h, 'c1')?.state).toBe('succeeded')
    })

    it('finishes a `check` kind from the world, without running it again', async () => {
      const h = await killWhileRunning({
        check: async (body) => ({ state: 'succeeded', result: { found: body.n } }),
      })
      await settle(h)
      expect(h.runs).toEqual([])
      expect(endOf(h, 'c1')).toMatchObject({ state: 'succeeded', result: { found: 5 } })
      const [report] = ofType(h.sent, 'machineCommandResult')
      expect(report).toMatchObject({ id: 'c1', state: 'succeeded' })
    })

    it('reports an `unknown` kind as unknown and does not run it again', async () => {
      const h = await killWhileRunning('unknown')
      await settle(h)
      expect(h.runs).toEqual([])
      expect(endOf(h, 'c1')).toMatchObject({
        state: 'unknown',
        reason: 'interrupted-by-restart',
      })
    })
  })

  it('continues a received command after a restart', async () => {
    const first = harness()
    first.store.receive({
      seq: 1,
      after: 0,
      id: 'c1',
      kind: 'test.probe',
      partition: 'p',
      body: { n: 1 },
    })
    first.runner.close()
    closeTestReportStore(first.reports)
    const second = harness({ dir: first.dir })
    second.runner.start()
    await settle(second)
    expect(second.runs).toEqual(['c1'])
    expect(endOf(second, 'c1')?.state).toBe('succeeded')
  })

  it('takes a new epoch from the server and drops the commands it had not ended', async () => {
    const h = harness()
    h.runner.onCommand(command(h, 1, 'c1', { n: 1, block: true }))
    h.runner.onCommand(command(h, 2, 'c2', { n: 2 }))
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    h.sent.length = 0
    h.runner.onResume({ type: 'machineCommandsResume', epoch: 3, after: 10 })
    await settle(h)
    expect(h.store.position()).toEqual({ epoch: 3, mark: 10 })
    expect(h.store.get('c1')).toBeUndefined()
    expect(h.store.get('c2')).toBeUndefined()
    expect(ofType(h.sent, 'machineCommandsReceived').at(-1)).toMatchObject({ epoch: 3, mark: 10 })
    // A command of the old epoch is not stored; one of the new epoch is.
    h.runner.onCommand({ ...command(h, 11, 'c11', { n: 11 }), epoch: 0, after: 10 })
    await settle(h)
    expect(h.store.get('c11')).toBeUndefined()
    h.runner.onCommand(command(h, 11, 'c11', { n: 11 }, { after: 10 }))
    await settle(h)
    expect(endOf(h, 'c11')?.state).toBe('succeeded')
  })
})

describe('the steps of a running command (POD-8017)', () => {
  const PROGRESS = 'machineCommandProgress'
  const progressOf = (h: Harness) => ofType(h.sent, PROGRESS)
  const waitingSteps = (h: Harness) =>
    h.reports.listOf([PROGRESS]).map((row) => (JSON.parse(row.body) as { stage: string }).stage)
  const storedSteps = (h: Harness) => machineReportsOf(h.reports).kinds.machineCommandProgress
  /** Let one blocked command start and its start report be saved. */
  const running = async (h: Harness, id: string, body: Omit<Body, 'n'> = {}) => {
    h.runner.onCommand(command(h, 1, id, { n: 1, block: true, ...body }))
    for (let i = 0; i < 20 && h.contexts.get(id) === undefined; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
    return h.contexts.get(id)!
  }

  /** Let the report sender send what waits, while a command may still block. */
  const flush = async (h: Harness) => {
    await new Promise<void>((resolve) => setImmediate(resolve))
    await h.reportSender.idle()
    await new Promise<void>((resolve) => setImmediate(resolve))
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('fifty steps within one second wait as one report, the newest', async () => {
    const h = harness()
    const context = await running(h, 'c1')
    for (let i = 0; i < 50; i++) context.progress(`step-${i}`)
    // Stored in the same turn; the sender takes them in a microtask: one waits.
    expect(waitingSteps(h)).toEqual(['step-49'])
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(progressOf(h)).toEqual([
      expect.objectContaining({ epoch: 0, id: 'c1', stage: 'step-49' }),
    ])
    h.release('c1')
    await settle(h)
    expect(progressOf(h)).toHaveLength(1)
    expect(endOf(h, 'c1')?.state).toBe('succeeded')
  })

  it('sends at most one step per command per 2 seconds; a newer one replaces the one that waits', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const h = harness()
    const context = await running(h, 'c1')
    context.progress('downloading')
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(progressOf(h).map((r) => r.stage)).toEqual(['downloading'])
    // Within the gap: each waits, and replaces the one before it.
    vi.advanceTimersByTime(500)
    context.progress('unpacking')
    context.progress('installing')
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(progressOf(h).map((r) => r.stage)).toEqual(['downloading'])
    expect(waitingSteps(h)).toEqual(['installing'])
    // The same step again stores nothing.
    context.progress('installing')
    expect(waitingSteps(h)).toEqual(['installing'])
    vi.advanceTimersByTime(1499)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(progressOf(h)).toHaveLength(1)
    vi.advanceTimersByTime(1)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(progressOf(h).map((r) => r.stage)).toEqual(['downloading', 'installing'])
    h.release('c1')
    await settle(h)
    expect(endOf(h, 'c1')?.state).toBe('succeeded')
  })

  it('with the link down the steps collapse to the newest, which goes after the reconnect and before the result', async () => {
    const h = harness()
    const context = await running(h, 'c1')
    h.linked = false
    h.reportSender.linkDown()
    context.progress('downloading')
    context.progress('installing')
    context.progress('verifying')
    expect(waitingSteps(h)).toEqual(['verifying'])
    h.sent.length = 0
    h.linked = true
    h.linkUp()
    await flush(h)
    expect(progressOf(h).map((r) => r.stage)).toEqual(['verifying'])
    h.release('c1')
    await settle(h)
    const kinds = h.sent
      .filter((frame) => frame.type === PROGRESS || frame.type === 'machineCommandResult')
      .map((frame) => frame.type)
    expect(kinds).toEqual([PROGRESS, 'machineCommandResult'])
  })

  it('drops a step on the daemon once its command ended: one that waits, and one asked after', async () => {
    const h = harness()
    const context = await running(h, 'c1')
    h.linked = false
    h.reportSender.linkDown()
    context.progress('downloading')
    expect(waitingSteps(h)).toEqual(['downloading'])
    h.release('c1')
    await settle(h)
    expect(h.store.get('c1')?.state).toBe('succeeded')
    // The end forgot the step: nothing waits, and no value is left to report again.
    expect(waitingSteps(h)).toEqual([])
    expect(storedSteps(h).values()).toEqual([])
    context.progress('late')
    expect(waitingSteps(h)).toEqual([])
    h.sent.length = 0
    h.linked = true
    h.linkUp()
    await settle(h)
    expect(progressOf(h)).toEqual([])
    expect(endOf(h, 'c1')?.state).toBe('succeeded')
  })

  it('never throws for a step that is not a step name, and stores nothing for it', async () => {
    const h = harness()
    const context = await running(h, 'c1')
    expect(() => context.progress('')).not.toThrow()
    expect(() => context.progress('x'.repeat(65))).not.toThrow()
    expect(waitingSteps(h)).toEqual([])
    h.release('c1')
    await settle(h)
  })

  it('a kind that never reports a step costs no statement for steps', async () => {
    const h = harness()
    const removeWaiting = vi.spyOn(h.reports, 'removeWaitingUnder')
    h.runner.onCommand(command(h, 1, 'c1', { n: 1 }))
    await settle(h)
    expect(endOf(h, 'c1')?.state).toBe('succeeded')
    // The report handshake clears marks of its own; no call is about a step.
    const aboutSteps = removeWaiting.mock.calls.filter(([key]) => key.startsWith(`${PROGRESS}:`))
    expect(aboutSteps).toEqual([])
    expect(progressOf(h)).toEqual([])
    expect(storedSteps(h).values()).toEqual([])
  })

  it('a `repeat` command run again after a restart reports its steps again without error', async () => {
    const first = harness({ onRestart: 'repeat' })
    first.linked = false
    first.reportSender.linkDown()
    first.runner.onCommand(command(first, 1, 'c1', { n: 1, block: true, steps: ['downloading'] }))
    for (let i = 0; i < 20 && first.contexts.get('c1') === undefined; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    expect(first.store.get('c1')?.state).toBe('running')
    expect(waitingSteps(first)).toEqual(['downloading'])
    first.runner.close()
    closeTestReportStore(first.reports)
    const second = harness({ dir: first.dir, onRestart: 'repeat' })
    second.runner.start()
    for (let i = 0; i < 20 && second.contexts.get('c1') === undefined; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    const context = second.contexts.get('c1')!
    expect(context.repeated).toBe(true)
    // The run again reported the step it was at (stored already: nothing new); now the next.
    expect(() => context.progress('installing')).not.toThrow()
    await new Promise<void>((resolve) => setImmediate(resolve))
    // Sent, or waiting out the gap behind the step sent after the reconnect.
    expect([...progressOf(second).map((r) => r.stage), ...waitingSteps(second)]).toContain(
      'installing',
    )
    expect(storedSteps(second).values()).toEqual([
      expect.objectContaining({ id: 'c1', stage: 'installing' }),
    ])
    second.release('c1')
    await settle(second)
    expect(endOf(second, 'c1')?.state).toBe('succeeded')
    expect(waitingSteps(second)).toEqual([])
    expect(storedSteps(second).values()).toEqual([])
  })
})
