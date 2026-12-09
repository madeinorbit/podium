/**
 * The shipping executor beside the daemon (POD-8119): a validation that runs for a minute does
 * not stop the daemon's other frames; a cancel kills only the validation's process group; a
 * git step runs to its own end; limits kill the group; one run per job; one job per workspace.
 * The validation is a fake shell command that sleeps; every repository is a real git repository.
 */
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId, asShipAttemptId, asShipOrderId } from '@podium/model'
import { type MachineQueryAnswerMessage, TEST_ECHO_QUERY } from '@podium/protocol'
import {
  type DaemonMessage,
  type ShippingJobRequestMessage,
  type ShippingJobResult,
  shippingJobRequestFingerprint,
} from '@podium/protocol/daemon'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import type { DaemonContext } from '../control/context'
import { dispatchControlMessage } from '../control/registry'
import { daemonDatabaseIdentity, machineReportsOf, openMachineCommandStore } from '../db'
import {
  fakeReportServerState,
  loopbackReportServer,
  type ReceivedFrame,
} from '../fixtures/report-server'
import { releaseTestReportStores, testReportStore } from '../fixtures/report-store'
import { createCommandKinds } from '../machine-commands/kinds'
import { MachineCommandRunner } from '../machine-commands/runner'
import { createQueryKinds } from '../machine-queries/kinds'
import { MachineQueryRunner } from '../machine-queries/runner'
import { MachineReportSender } from '../machine-reports'
import { MAX_OUTPUT_BYTES, ShippingExecutionPlane } from './executor'

const root = mkdtempSync(join(tmpdir(), 'podium-shipping-async-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
afterEach(() => releaseTestReportStores())

type Operation = ShippingJobRequestMessage['operation']
type Profile = ShippingJobRequestMessage['validationProfile']

const signed = (
  input: Omit<ShippingJobRequestMessage, 'requestDigest'>,
): ShippingJobRequestMessage => {
  const { type: _type, requestId: _requestId, action: _action, ...facts } = input
  return {
    ...input,
    requestDigest: createHash('sha256').update(shippingJobRequestFingerprint(facts)).digest('hex'),
  }
}

/** A validation profile running `script` in `sh`. */
const shell = (script: string, timeoutMs = 120_000): Profile => ({
  id: 'fake-validation',
  argv: ['sh', '-c', script],
  cwd: 'integration-root',
  timeoutMs,
  resourceLocks: [],
})

interface Workspace {
  readonly dir: string
  readonly repo: string
  readonly plane: ShippingExecutionPlane
  readonly base: string
  readonly head: string
  readonly git: (...argv: string[]) => string
}

/** A repository with `main` and an approved `issue/1` one commit ahead, optionally a remote. */
function workspace(name: string, options: { remote?: boolean } = {}): Workspace {
  const dir = join(root, name)
  const repo = join(dir, 'repo')
  execFileSync('git', ['init', '--initial-branch=main', repo])
  const git = (...argv: string[]): string =>
    execFileSync('git', ['-C', repo, ...argv], { encoding: 'utf8' }).trim()
  git('config', 'user.email', 'shipping@test.invalid')
  git('config', 'user.name', 'Shipping Test')
  writeFileSync(join(repo, 'base.txt'), 'base\n')
  git('add', 'base.txt')
  git('commit', '-m', 'base')
  const base = git('rev-parse', 'HEAD')
  if (options.remote) {
    const bare = join(dir, 'destination.git')
    execFileSync('git', ['init', '--bare', bare])
    git('remote', 'add', 'origin', bare)
    git('push', 'origin', 'main')
  }
  git('switch', '-c', 'issue/1')
  writeFileSync(join(repo, 'change.txt'), 'change\n')
  git('add', 'change.txt')
  git('commit', '-m', 'change')
  const head = git('rev-parse', 'HEAD')
  git('switch', 'main')
  const plane = new ShippingExecutionPlane(join(dir, 'runtime'), asMachineId('machine-1'))
  return { dir, repo, plane, base, head, git }
}

interface Order {
  readonly request: (
    operation: Operation,
    action?: ShippingJobRequestMessage['action'],
  ) => ShippingJobRequestMessage
  readonly jobId: (operation: Operation) => string
}

/** One order on `ws`: its requests, all with the same frozen facts and validation profile. */
function order(ws: Workspace, name: string, profile: Profile, destination = 'local:main'): Order {
  const attemptId = asShipAttemptId(`attempt-${name}`)
  const jobId = (operation: Operation) => `${attemptId}:${operation}`
  return {
    jobId,
    request: (operation, action = 'start') =>
      signed({
        type: 'shippingJobRequest',
        requestId: randomUUID(),
        action,
        jobId: jobId(operation),
        orderId: asShipOrderId(`order-${name}`),
        attemptId,
        generation: 1,
        operation,
        shippingProtocolVersion: 2,
        repoPath: ws.repo,
        repoId: 'repo-shipping' as ShippingJobRequestMessage['repoId'],
        sourceBranch: 'issue/1',
        targetBranch: 'main',
        approvedBaseSha: ws.base,
        approvedHeadSha: ws.head,
        expectedTargetSha: ws.base,
        destination,
        policyId: 'proof-policy',
        validationProfile: profile,
      }),
  }
}

async function succeed(ws: Workspace, o: Order, operations: readonly Operation[]): Promise<void> {
  for (const operation of operations) {
    const result = await ws.plane.handle(o.request(operation))
    expect(result, `${operation}: ${result.summary}`).toMatchObject({ state: 'succeeded' })
  }
}

const lines = (path: string): string[] =>
  existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : []

/** Whether any process of the group `pgid` is alive (EPERM: alive, not ours). */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/** A validation that records its own pid and a grandchild's, then waits on the grandchild. */
const sleeper = (pids: string, seconds = 60) =>
  `echo $$ >> '${pids}'; sleep ${seconds} & echo $! >> '${pids}'; wait`

const logPathOf = (ws: Workspace, jobId: string) =>
  join(ws.dir, 'runtime', 'logs', `${createHash('sha256').update(jobId).digest('hex')}.log`)

/** A git hook that records its start, sleeps, and records its end. */
function hook(ws: Workspace, name: string, marker: string, seconds = 2): void {
  const path = join(ws.repo, ws.git('rev-parse', '--git-path', `hooks/${name}`))
  writeFileSync(
    path,
    `#!/bin/sh\necho start >> '${marker}'\nsleep ${seconds}\necho done >> '${marker}'\n`,
    {
      mode: 0o755,
    },
  )
}

const elapsed = async <T>(work: Promise<T>): Promise<{ value: T; ms: number }> => {
  const at = Date.now()
  const value = await work
  return { value, ms: Date.now() - at }
}

describe('the shipping executor runs beside the daemon', () => {
  it('serves a machine command, a report, a query and a file frame within 2 s while a 60 s validation runs', async () => {
    const ws = workspace('beside')
    const pids = join(ws.dir, 'pids')
    const o = order(ws, 'beside', shell(sleeper(pids)))
    await succeed(ws, o, ['preflight', 'prepare-merge-group'])

    // The daemon's parts, each the real runner, over a real daemon database.
    const reports = testReportStore(join(ws.dir, 'daemon'))
    const sent: ReceivedFrame[] = []
    const kinds = createCommandKinds()
    kinds.register('test.probe', {
      schema: {
        safeParse: (value: unknown) => ({ success: true as const, data: value as { n: number } }),
      },
      run: async (body) => ({ state: 'succeeded', result: { echo: body.n } }),
      onRestart: 'repeat',
    })
    const store = openMachineCommandStore(reports.db, reports)
    const commands = new MachineCommandRunner({
      store,
      kinds,
      databaseId: daemonDatabaseIdentity(reports.db).databaseId,
      send: (message) => sent.push(message),
      linked: () => true,
    })
    const toServer = loopbackReportServer(fakeReportServerState(), sent, () => reportSender)
    const reportSender = new MachineReportSender({
      store: machineReportsOf(reports).store,
      databaseId: daemonDatabaseIdentity(reports.db).databaseId,
      send: (message) => toServer(message),
      linked: () => true,
    })
    const queryKinds = createQueryKinds()
    queryKinds.register(TEST_ECHO_QUERY, async (request) => ({ text: request.text }))
    const answers: MachineQueryAnswerMessage[] = []
    const queries = new MachineQueryRunner({
      kinds: queryKinds,
      send: (message) => {
        if (message.type === 'machineQueryAnswer') answers.push(message)
      },
      context: () => ({
        homeDir: undefined,
        sessions: {} as never,
        workerClient: {} as never,
      }),
    })
    const frames: DaemonMessage[] = []
    const ctx = {
      send: (message: DaemonMessage) => frames.push(message),
      shipping: ws.plane,
      machineCommands: commands,
      machineQueries: queries,
      machineReports: reportSender,
    } as unknown as DaemonContext
    commands.linkUp()
    reportSender.linkUp()

    const start = o.request('validate')
    dispatchControlMessage(ctx, start)
    await vi.waitFor(() => expect(lines(pids)).toHaveLength(2), { timeout: 10_000 })

    // A machine command is handed over, runs and ends; its result travels as a machine report.
    let at = Date.now()
    dispatchControlMessage(ctx, {
      type: 'machineCommand',
      epoch: store.position().epoch,
      seq: 1,
      after: 0,
      id: 'c1',
      kind: 'test.probe',
      partition: 'p',
      body: { n: 7 },
    })
    await vi.waitFor(
      () =>
        expect(
          sent.some((frame) => frame.type === 'machineCommandResult' && frame.id === 'c1'),
        ).toBe(true),
      { timeout: 2_000 },
    )
    expect(Date.now() - at).toBeLessThan(2_000)

    // A machine query is answered.
    at = Date.now()
    dispatchControlMessage(ctx, {
      type: 'machineQuery',
      id: 'q1',
      kind: TEST_ECHO_QUERY.kind,
      request: { text: 'hello' },
      timeoutMs: 5_000,
    })
    await vi.waitFor(() => expect(answers.some((a) => a.id === 'q1' && a.ok)).toBe(true), {
      timeout: 2_000,
    })
    expect(Date.now() - at).toBeLessThan(2_000)

    // A shipping file frame of the same family is answered too.
    at = Date.now()
    dispatchControlMessage(ctx, {
      type: 'shippingEvidenceRequest',
      requestId: 'evidence-1',
      authority: start,
      artifactRef: `artifact://shipping/${'0'.repeat(64)}`,
      maxBytes: 1024,
    })
    expect(frames.find((frame) => frame.type === 'shippingEvidenceResult')).toMatchObject({
      requestId: 'evidence-1',
      ok: false,
    })
    expect(Date.now() - at).toBeLessThan(2_000)

    // The validation is still running; the cancel answers on the link.
    expect(frames.some((frame) => frame.type === 'shippingJobResult')).toBe(false)
    dispatchControlMessage(ctx, o.request('validate', 'cancel'))
    await vi.waitFor(
      () =>
        expect(
          frames.filter((frame) => frame.type === 'shippingJobResult').map((f) => f.state),
        ).toEqual(['cancelled', 'cancelled']),
      { timeout: 5_000 },
    )
  }, 30_000)
})

describe('a cancel', () => {
  it('kills the validation process group within 5 s; cancelled stays and nothing is written after it', async () => {
    const ws = workspace('cancel')
    const pids = join(ws.dir, 'pids')
    const o = order(ws, 'cancel', shell(sleeper(pids)))
    await succeed(ws, o, ['preflight', 'prepare-merge-group'])
    const refsBefore = ws.git('for-each-ref', '--format=%(refname)', 'refs/podium/ship')

    const run = ws.plane.handle(o.request('validate'))
    await vi.waitFor(() => expect(lines(pids)).toHaveLength(2), { timeout: 10_000 })
    const [leader, grandchild] = lines(pids).map(Number) as [number, number]
    expect(groupAlive(leader)).toBe(true)

    const { value: cancelled, ms } = await elapsed(ws.plane.handle(o.request('validate', 'cancel')))
    expect(ms).toBeLessThan(5_000)
    expect(cancelled).toMatchObject({ state: 'cancelled', classification: 'cancelled' })
    await vi.waitFor(() => expect(groupAlive(leader)).toBe(false), { timeout: 3_000 })
    expect(alive(grandchild)).toBe(false)

    // The killed step's own promise settles to the stored cancel, and overwrites nothing.
    expect(await run).toMatchObject({ state: 'cancelled' })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(ws.plane.journal.get(o.jobId('validate'))?.result).toMatchObject({
      state: 'cancelled',
      classification: 'cancelled',
    })
    expect(existsSync(logPathOf(ws, o.jobId('validate')))).toBe(false)
    expect(ws.git('for-each-ref', '--format=%(refname)', 'refs/podium/ship')).toBe(refsBefore)
    // A start after the cancel reads the stored result and starts nothing.
    expect(await ws.plane.handle(o.request('validate'))).toMatchObject({ state: 'cancelled' })
    expect(lines(pids)).toHaveLength(2)
  }, 30_000)

  it('does not kill git in commit-merge-group: it answers the step’s real result', async () => {
    const ws = workspace('cancel-commit')
    const marker = join(ws.dir, 'hook')
    const o = order(ws, 'commit', shell('true'))
    await succeed(ws, o, ['preflight', 'prepare-merge-group', 'validate'])
    hook(ws, 'post-checkout', marker)

    const run = ws.plane.handle(o.request('commit-merge-group'))
    await vi.waitFor(() => expect(lines(marker)).toContain('start'), { timeout: 10_000 })
    const cancelled = await ws.plane.handle(o.request('commit-merge-group', 'cancel'))
    expect(lines(marker)).toContain('done')
    expect(cancelled).toMatchObject({ state: 'succeeded', landedRefSha: ws.head })
    expect(await run).toEqual(cancelled)
    expect(ws.plane.journal.get(o.jobId('commit-merge-group'))?.result.state).toBe('succeeded')
    expect(ws.git('rev-parse', 'main')).toBe(ws.head)
  }, 60_000)

  it('does not kill git push in publish: it answers the step’s real result', async () => {
    const ws = workspace('cancel-publish', { remote: true })
    const marker = join(ws.dir, 'hook')
    const o = order(ws, 'publish', shell('true'), 'git:origin/main')
    await succeed(ws, o, ['preflight', 'prepare-merge-group', 'validate', 'commit-merge-group'])
    hook(ws, 'pre-push', marker)

    const run = ws.plane.handle(o.request('publish'))
    await vi.waitFor(() => expect(lines(marker)).toContain('start'), { timeout: 10_000 })
    const cancelled = await ws.plane.handle(o.request('publish', 'cancel'))
    expect(lines(marker)).toContain('done')
    expect(cancelled).toMatchObject({ state: 'succeeded', landedRefSha: ws.head })
    expect(await run).toEqual(cancelled)
    expect(
      execFileSync('git', ['--git-dir', join(ws.dir, 'destination.git'), 'rev-parse', 'main'], {
        encoding: 'utf8',
      }).trim(),
    ).toBe(ws.head)
  }, 60_000)
})

describe('one run per job', () => {
  it('answers the same start sent again during the run with running, and starts one child', async () => {
    const ws = workspace('repeat')
    const pids = join(ws.dir, 'pids')
    const o = order(ws, 'repeat', shell(sleeper(pids)))
    await succeed(ws, o, ['preflight', 'prepare-merge-group'])

    const run = ws.plane.handle(o.request('validate'))
    await vi.waitFor(() => expect(lines(pids)).toHaveLength(2), { timeout: 10_000 })
    for (let again = 0; again < 2; again += 1) {
      const { value, ms } = await elapsed(ws.plane.handle(o.request('validate')))
      expect(ms).toBeLessThan(1_000)
      expect(value).toMatchObject({ state: 'running' })
    }
    // One child process (and its grandchild): the repeats started nothing.
    expect(lines(pids)).toHaveLength(2)
    await ws.plane.handle(o.request('validate', 'cancel'))
    await run
  }, 30_000)

  it('runs a job again that the journal says is running and no run here holds (the daemon died)', async () => {
    const ws = workspace('restart')
    const pids = join(ws.dir, 'pids')
    const o = order(ws, 'restart', shell(`echo $$ >> '${pids}'`))
    await succeed(ws, o, ['preflight', 'prepare-merge-group'])
    const request = o.request('validate')
    const result: ShippingJobResult = {
      jobId: request.jobId,
      requestDigest: request.requestDigest,
      orderId: request.orderId,
      attemptId: request.attemptId,
      machineId: asMachineId('machine-1'),
      generation: request.generation,
      operation: request.operation,
      state: 'running',
      classification: 'observed',
      summary: 'started before the daemon died',
      logs: [],
      artifactRefs: [],
      heartbeatedAt: '2026-12-09T10:00:00.000Z',
    }
    ws.plane.journal.begin(request, result)
    const restarted = new ShippingExecutionPlane(join(ws.dir, 'runtime'), asMachineId('machine-1'))
    expect(await restarted.handle(request)).toMatchObject({
      state: 'succeeded',
      validationResult: 'passed',
    })
    expect(lines(pids)).toHaveLength(1)
  }, 30_000)
})

describe('limits', () => {
  it('kills the process group at the validation limit and stores the failed validation', async () => {
    const ws = workspace('limit')
    const pids = join(ws.dir, 'pids')
    const o = order(ws, 'limit', shell(sleeper(pids), 1_500))
    await succeed(ws, o, ['preflight', 'prepare-merge-group'])

    const { value, ms } = await elapsed(ws.plane.handle(o.request('validate')))
    expect(ms).toBeLessThan(10_000)
    expect(value).toMatchObject({
      state: 'held',
      classification: 'validation-failed',
      validationResult: 'failed',
    })
    expect(value.summary).toContain('timed out after 1500 ms')
    const [leader, grandchild] = lines(pids).map(Number) as [number, number]
    await vi.waitFor(() => expect(groupAlive(leader)).toBe(false), { timeout: 3_000 })
    expect(alive(grandchild)).toBe(false)
  }, 30_000)

  it('ends a child that prints more than 256 KiB and fails the step, as before', async () => {
    const ws = workspace('output')
    const bytes = MAX_OUTPUT_BYTES + 64 * 1024
    const o = order(ws, 'output', shell(`head -c ${bytes} /dev/zero | tr '\\0' x; sleep 60`))
    await succeed(ws, o, ['preflight', 'prepare-merge-group'])

    const { value, ms } = await elapsed(ws.plane.handle(o.request('validate')))
    expect(ms).toBeLessThan(10_000)
    expect(value).toMatchObject({
      state: 'held',
      classification: 'validation-failed',
      validationResult: 'failed',
    })
    expect(value.logs.join('\n')).toContain(`output exceeded ${MAX_OUTPUT_BYTES} bytes`)
  }, 30_000)
})

describe('workspaces', () => {
  it('runs jobs of two workspaces side by side', async () => {
    const shared = join(root, 'side-by-side-lines')
    const one = workspace('side-one')
    const two = workspace('side-two')
    const script = (name: string) =>
      `echo start-${name} >> '${shared}'; sleep 2; echo end-${name} >> '${shared}'`
    const a = order(one, 'side-a', shell(script('a')))
    const b = order(two, 'side-b', shell(script('b')))
    await succeed(one, a, ['preflight', 'prepare-merge-group'])
    await succeed(two, b, ['preflight', 'prepare-merge-group'])

    const results = await Promise.all([
      one.plane.handle(a.request('validate')),
      two.plane.handle(b.request('validate')),
    ])
    expect(results.map((result) => result.state)).toEqual(['succeeded', 'succeeded'])
    // Both started before either ended.
    expect(lines(shared).slice(0, 2).sort()).toEqual(['start-a', 'start-b'])
  }, 30_000)

  it('runs the jobs of one workspace one at a time, in arrival order', async () => {
    const shared = join(root, 'in-order-lines')
    const ws = workspace('in-order')
    const script = (name: string) =>
      `echo start-${name} >> '${shared}'; sleep 1; echo end-${name} >> '${shared}'`
    const a = order(ws, 'order-a', shell(script('a')))
    const b = order(ws, 'order-b', shell(script('b')))
    await succeed(ws, a, ['preflight', 'prepare-merge-group'])
    await succeed(ws, b, ['preflight', 'prepare-merge-group'])

    const results = await Promise.all([
      ws.plane.handle(a.request('validate')),
      ws.plane.handle(b.request('validate')),
    ])
    expect(results.map((result) => result.state)).toEqual(['succeeded', 'succeeded'])
    expect(lines(shared)).toEqual(['start-a', 'end-a', 'start-b', 'end-b'])
  }, 30_000)

  it('cancels a job still waiting for its workspace at once, and never starts it', async () => {
    const ws = workspace('queued')
    const pids = join(ws.dir, 'pids')
    const queuedPids = join(ws.dir, 'queued-pids')
    const a = order(ws, 'queued-a', shell(sleeper(pids)))
    const b = order(ws, 'queued-b', shell(`echo $$ >> '${queuedPids}'`))
    await succeed(ws, a, ['preflight', 'prepare-merge-group'])
    await succeed(ws, b, ['preflight', 'prepare-merge-group'])

    const first = ws.plane.handle(a.request('validate'))
    await vi.waitFor(() => expect(lines(pids)).toHaveLength(2), { timeout: 10_000 })
    const waiting = ws.plane.handle(b.request('validate'))
    const { value, ms } = await elapsed(ws.plane.handle(b.request('validate', 'cancel')))
    expect(ms).toBeLessThan(1_000)
    expect(value).toMatchObject({ state: 'cancelled' })
    await ws.plane.handle(a.request('validate', 'cancel'))
    expect(await first).toMatchObject({ state: 'cancelled' })
    expect(await waiting).toMatchObject({ state: 'cancelled' })
    expect(lines(queuedPids)).toEqual([])
  }, 30_000)
})
