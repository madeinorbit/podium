/**
 * THE SHIPPING EXECUTOR RUNS BESIDE THE DAEMON, NEVER IN FRONT OF IT (POD-8119).
 *
 * Every git step and the validation run as asynchronous child processes, each the leader of its
 * own process group, so a validation of up to an hour never stops the daemon from handing over
 * machine commands, sending reports or answering queries and file frames.
 *
 * - ONE RUN PER JOB. `executing` holds the jobs this process runs now. A start for a job in it
 *   answers the journal's `running` result at once and starts nothing. A start for a job that is
 *   `running` in the journal and NOT in it (the daemon died meanwhile) runs it again, as before.
 *   POD-8077 declares `onRestart: 'repeat'` on it.
 * - ONE JOB PER SHIPPING WORKSPACE AT A TIME: the jobs (and repair patches) of one repository path
 *   wait in arrival order; jobs of different workspaces run side by side.
 * - CANCEL. Only the validation child is killed (its whole process group, its exit awaited). The
 *   job's continuation then writes nothing and starts no further step; `cancelled` is written
 *   once, and the journal never lets a later result overwrite a settled job. During every other
 *   operation a cancel waits for the step's own end and answers the stored result: killing a
 *   `git push` or a ref update would leave a state the server reads as "nothing landed". A job
 *   still waiting for its workspace is cancelled at once.
 * - LIMITS. A child past its limit (the validation profile's, 30 s for git) has its process group
 *   killed; a child that prints more than 256 KiB on one stream is ended and its step fails.
 * - The repository lock of POD-8176 (`withRepoLock`, `../git/repo-lock.ts`) is not taken here:
 *   this brief takes it once POD-8068 has landed, and a job result has no `repo-busy` outcome
 *   yet. POD-8077, which makes these steps machine commands, wires it with that reason.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { type MachineId, shipRepairRef } from '@podium/model'
import type {
  ShippingJobClassification,
  ShippingJobRequestMessage,
  ShippingJobResult,
} from '@podium/protocol/daemon'
import {
  SHIPPING_TRAIN_CAPABILITY,
  shippingEvidenceFingerprint,
  shippingJobRequestFingerprint,
  shippingJobRequestMatchesTrain,
  shippingTrainProofsMatch,
  shippingTrainSubsetFingerprint,
} from '@podium/protocol/daemon'
import { fsyncPath } from '@podium/runtime/fsync'
import { ShippingJobJournal, type ShippingJournalCrashPoint } from './journal'

type Request = ShippingJobRequestMessage
type Result = ShippingJobResult

const GIT_TIMEOUT_MS = 30_000
const ZERO_SHA = '0000000000000000000000000000000000000000'
/** The most one stream of a child may print; past it the child is ended and its step fails. */
export const MAX_OUTPUT_BYTES = 256 * 1024
/** How long a killed child's pipes may stay open after its exit (a grandchild that left the group). */
const KILLED_PIPE_GRACE_MS = 2_000

interface CommandResult {
  ok: boolean
  stdout: string
  stderr: string
  status: number | null
  /** Why the executor ended the child itself, when it did. */
  ended?: 'timed-out' | 'output-limit' | 'cancelled'
}

/** A running child the job's cancel can end: kills its process group, resolves at its exit. */
interface RunningChild {
  kill(): Promise<void>
}

interface Worktree {
  path: string
  head: string
  branch?: string
}

export type ShippingExecutionCrashPoint =
  | 'after-shipping-root-parent-fsync'
  | ShippingJournalCrashPoint

export interface ShippingProviderContext {
  request: Request
  repoPath: string
  testedIntegrationSha: string
  landedRefSha: string
  trainProofs?: NonNullable<Result['trainProofs']>
}

export interface ShippingProviderProof {
  landedRefSha: string
  destinationSha?: string
  logs?: string[]
}

/** Provider publication is an injected capability. Built-ins cover a local ref
 * and an ordinary non-force git remote; hosted merge queues plug in here and
 * may truthfully report a provider-rewritten landed ref. */
export interface ShippingProviderAdapter {
  readonly id: string
  matches(request: Request): boolean
  publish(context: ShippingProviderContext): Promise<ShippingProviderProof>
  verify(context: ShippingProviderContext): Promise<ShippingProviderProof>
}

/** End a child and every process of its group. On Windows there are no groups: the tree. */
function killGroup(child: ChildProcess): void {
  const pid = child.pid
  if (pid === undefined) return
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } catch {}
    child.kill('SIGKILL')
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    child.kill('SIGKILL')
  }
}

/**
 * One child process, never blocking the daemon. The child leads its own process group, so a
 * limit or a cancel ends it with everything it started. `onChild` is called synchronously with
 * the running child, before this returns.
 */
function run(
  file: string,
  argv: string[],
  options: {
    cwd?: string
    timeoutMs?: number
    input?: string
    onChild?: (child: RunningChild) => void
  } = {},
): Promise<CommandResult> {
  return new Promise((resolveRun) => {
    const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS
    let child: ChildProcess
    try {
      child = spawn(file, argv, {
        cwd: options.cwd,
        stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      })
    } catch (error) {
      resolveRun({
        ok: false,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        status: null,
      })
      return
    }
    const out: Buffer[] = []
    const err: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    let ended: CommandResult['ended']
    let spawnError: Error | undefined
    let status: number | null = null
    let settled = false
    let exitedResolve!: () => void
    const exited = new Promise<void>((resolveExit) => {
      exitedResolve = resolveExit
    })
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(graceTimer)
      exitedResolve()
      const stdout = Buffer.concat(out).toString('utf8').trim()
      const note =
        ended === 'timed-out'
          ? `timed out after ${timeoutMs} ms`
          : ended === 'output-limit'
            ? `output exceeded ${MAX_OUTPUT_BYTES} bytes`
            : ended === 'cancelled'
              ? 'cancelled'
              : spawnError?.message
      const stderr = `${Buffer.concat(err).toString('utf8')}${note ? `\n${note}` : ''}`.trim()
      resolveRun({
        ok: status === 0 && !ended && !spawnError,
        stdout,
        stderr,
        status,
        ...(ended ? { ended } : {}),
      })
    }
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    const end = (why: NonNullable<CommandResult['ended']>): void => {
      if (settled) return
      ended ??= why
      killGroup(child)
    }
    const timer = setTimeout(() => end('timed-out'), timeoutMs)
    const collect = (chunks: Buffer[], which: 'out' | 'err') => (chunk: Buffer) => {
      if (ended) return
      const size = (which === 'out' ? outBytes : errBytes) + chunk.length
      if (which === 'out') outBytes = size
      else errBytes = size
      if (size > MAX_OUTPUT_BYTES) {
        chunks.push(chunk.subarray(0, Math.max(0, chunk.length - (size - MAX_OUTPUT_BYTES))))
        end('output-limit')
        return
      }
      chunks.push(chunk)
    }
    child.stdout?.on('data', collect(out, 'out'))
    child.stderr?.on('data', collect(err, 'err'))
    child.on('error', (error) => {
      spawnError ??= error
      // A child that never started emits no `close`.
      if (child.pid === undefined) finish()
    })
    child.on('exit', (code) => {
      status = code
      // After a kill, a grandchild that left the group may hold the pipes: do not wait for it.
      if (ended) {
        graceTimer = setTimeout(() => {
          child.stdout?.destroy()
          child.stderr?.destroy()
          finish()
        }, KILLED_PIPE_GRACE_MS)
      }
    })
    child.on('close', (code) => {
      status ??= code
      finish()
    })
    if (options.input !== undefined && child.stdin) {
      child.stdin.on('error', () => {})
      child.stdin.end(options.input)
    }
    options.onChild?.({
      kill: async () => {
        end('cancelled')
        await exited
      },
    })
  })
}

async function gitResult(
  repoPath: string,
  argv: string[],
  timeoutMs = GIT_TIMEOUT_MS,
): Promise<CommandResult> {
  return await run('git', ['-C', repoPath, ...argv], { timeoutMs })
}

async function git(repoPath: string, argv: string[]): Promise<string> {
  const result = await gitResult(repoPath, argv)
  if (!result.ok) throw new Error(result.stderr || result.stdout || `git ${argv[0]} failed`)
  return result.stdout
}

async function refTip(repoPath: string, ref: string): Promise<string | null> {
  const result = await gitResult(repoPath, ['rev-parse', '--verify', ref])
  return result.ok && result.stdout ? result.stdout.split(/\s+/)[0]! : null
}

async function isAncestor(
  repoPath: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  return (await gitResult(repoPath, ['merge-base', '--is-ancestor', ancestor, descendant])).ok
}

/** Whether `descendant` contains every one of `ancestors`; stops at the first that it does not. */
async function containsAll(
  repoPath: string,
  ancestors: readonly string[],
  descendant: string,
): Promise<boolean> {
  for (const ancestor of ancestors) {
    if (!(await isAncestor(repoPath, ancestor, descendant))) return false
  }
  return true
}

async function worktrees(repoPath: string): Promise<Worktree[]> {
  const output = await git(repoPath, ['worktree', 'list', '--porcelain'])
  return output
    .split(/\n\n+/)
    .map((block) => {
      const fields = new Map<string, string>()
      for (const line of block.split('\n').filter(Boolean)) {
        const split = line.indexOf(' ')
        fields.set(split < 0 ? line : line.slice(0, split), split < 0 ? '' : line.slice(split + 1))
      }
      return {
        path: fields.get('worktree') ?? '',
        head: fields.get('HEAD') ?? '',
        branch: fields.get('branch'),
      }
    })
    .filter((entry) => entry.path && entry.head)
}

async function clean(path: string): Promise<boolean> {
  return (await git(path, ['status', '--porcelain=v1', '--untracked-files=all'])) === ''
}

function safePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'ref'
}

function destinationBranch(destination: string): { remote: string; branch: string } | null {
  const match = /^(?:remote|git):([A-Za-z0-9][A-Za-z0-9._-]*)\/(.+)$/.exec(destination)
  if (!match || match[2]!.startsWith('-')) return null
  return { remote: match[1]!, branch: match[2]! }
}

async function validRemoteDestination(
  repoPath: string,
  destination: { remote: string; branch: string },
): Promise<boolean> {
  if (!(await gitResult(repoPath, ['check-ref-format', '--branch', destination.branch])).ok) {
    return false
  }
  const remotes = await gitResult(repoPath, ['remote'])
  return remotes.ok && remotes.stdout.split('\n').includes(destination.remote)
}

function localDestinationMatches(request: Request): boolean {
  return (
    request.destination === request.targetBranch ||
    request.destination === `local:${request.targetBranch}` ||
    request.destination === `refs/heads/${request.targetBranch}`
  )
}

class LocalRefProvider implements ShippingProviderAdapter {
  readonly id = 'local-ref'
  matches(request: Request): boolean {
    return localDestinationMatches(request)
  }
  async publish(context: ShippingProviderContext): Promise<ShippingProviderProof> {
    const tip = await refTip(context.repoPath, `refs/heads/${context.request.targetBranch}`)
    if (tip !== context.landedRefSha) throw new Error('local target no longer names the landed ref')
    return {
      landedRefSha: context.landedRefSha,
      destinationSha: tip,
      logs: ['local target needs no outward publication'],
    }
  }
  async verify(context: ShippingProviderContext): Promise<ShippingProviderProof> {
    return await this.publish(context)
  }
}

class GitRemoteProvider implements ShippingProviderAdapter {
  readonly id = 'git-remote'
  matches(request: Request): boolean {
    return destinationBranch(request.destination) !== null
  }
  async publish(context: ShippingProviderContext): Promise<ShippingProviderProof> {
    const destination = destinationBranch(context.request.destination)
    if (!destination || !(await validRemoteDestination(context.repoPath, destination))) {
      throw new Error('invalid or unconfigured git remote destination')
    }
    const pushed = await gitResult(context.repoPath, [
      'push',
      '--porcelain',
      '--',
      destination.remote,
      `${context.landedRefSha}:refs/heads/${destination.branch}`,
    ])
    if (!pushed.ok) throw new Error(pushed.stderr || pushed.stdout || 'non-force push rejected')
    return {
      landedRefSha: context.landedRefSha,
      logs: [pushed.stdout || 'remote accepted exact landed ref'],
    }
  }
  async verify(context: ShippingProviderContext): Promise<ShippingProviderProof> {
    const destination = destinationBranch(context.request.destination)
    if (!destination || !(await validRemoteDestination(context.repoPath, destination))) {
      throw new Error('invalid or unconfigured git remote destination')
    }
    const observed = await gitResult(context.repoPath, [
      'ls-remote',
      '--refs',
      '--',
      destination.remote,
      `refs/heads/${destination.branch}`,
    ])
    if (!observed.ok) throw new Error(observed.stderr || 'could not read configured destination')
    const destinationSha = observed.stdout.split(/\s+/)[0]
    if (!destinationSha || destinationSha !== context.landedRefSha) {
      throw new Error(
        `configured destination is ${destinationSha || 'absent'}, expected ${context.landedRefSha}`,
      )
    }
    return {
      landedRefSha: context.landedRefSha,
      destinationSha,
      logs: [`verified ${destination.remote}/${destination.branch}`],
    }
  }
}

interface RepairPatchInput {
  authority: Request
  contextDigest: string
  repairBaseSha: string
  repairRef: string
  patch: string
  touchedPaths: string[]
}

interface RepairPatchResult {
  ok: boolean
  summary: string
  candidateHeadSha?: string
  artifactRefs: string[]
}

/** The answer of a validation the job's cancel ended: nothing more is written for it. */
const CANCELLED = Symbol('cancelled')

/** One job this process runs now (`ShippingExecutionPlane.executing`). */
interface Execution {
  /** Set by a cancel: the job starts no further step and writes nothing of its own. */
  cancelled: boolean
  /** Whether the job left its workspace's queue and runs its steps. */
  started: boolean
  /** The validation child while it runs. */
  child?: RunningChild
  /** Settles once the job's result is in the journal, with that stored result. */
  done: Promise<Result>
}

/** The queue key of a shipping workspace: its repository path, resolved when it exists. */
function workspaceKey(repoPath: string): string {
  try {
    return realpathSync(repoPath)
  } catch {
    return resolve(repoPath)
  }
}

/** Exact, restart-safe single-order landing executor. Every irreversible
 * boundary is preceded by immutable journal input and followed by observation;
 * replay therefore finishes a partial effect or returns the same proof. */
export class ShippingExecutionPlane {
  readonly journal: ShippingJobJournal
  private readonly checkoutsDir: string
  private readonly integrationDir: string
  private readonly logsDir: string
  private readonly providers: readonly ShippingProviderAdapter[]
  /** The jobs this process runs now, by job id: one run per job. */
  private readonly executing = new Map<string, Execution>()
  /** The last piece of work queued on each shipping workspace. */
  private readonly workspaces = new Map<string, Promise<unknown>>()

  constructor(
    private readonly dir: string,
    private readonly machineId: MachineId,
    private readonly now: () => string = () => new Date().toISOString(),
    providers: readonly ShippingProviderAdapter[] = [
      new LocalRefProvider(),
      new GitRemoteProvider(),
    ],
    crashPoint?: (point: ShippingExecutionCrashPoint) => void,
  ) {
    const existed = existsSync(dir)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!existed) {
      fsyncPath(dirname(dir))
      crashPoint?.('after-shipping-root-parent-fsync')
    }
    this.journal = new ShippingJobJournal(join(dir, 'jobs'), (point) => crashPoint?.(point))
    this.checkoutsDir = join(dir, 'landing-checkouts')
    this.integrationDir = join(dir, 'integration-checkouts')
    this.logsDir = join(dir, 'logs')
    for (const path of [this.checkoutsDir, this.integrationDir, this.logsDir]) {
      mkdirSync(path, { recursive: true, mode: 0o700 })
    }
    this.providers = providers
  }

  /**
   * Answer one shipping frame. A start settles when its job does (up to the validation limit):
   * the caller must not wait for it before it reads its next frame.
   */
  async handle(request: Request): Promise<Result> {
    if (this.requestDigest(request) !== request.requestDigest) {
      return this.base(request, 'held', 'invalid-request', 'shipping request digest mismatch')
    }
    const trainError = this.trainRequestError(request)
    if (trainError) return this.base(request, 'held', 'invalid-request', trainError)
    let latestGeneration: number | null
    try {
      latestGeneration = this.journal.latestGeneration(request.orderId)
    } catch (error) {
      return this.base(
        request,
        'held',
        'invalid-request',
        `shipping journal is corrupt: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (latestGeneration !== null && latestGeneration > request.generation) {
      return this.base(request, 'held', 'stale-generation', 'stale shipping generation refused')
    }
    if (request.action === 'status') return this.status(request)
    if (request.action === 'cancel') return await this.cancel(request)
    if (request.action === 'acknowledge') return this.acknowledge(request)

    const existing = this.journal.get(request.jobId)
    if (existing && existing.request.generation > request.generation) {
      return this.base(request, 'held', 'stale-generation', 'stale shipping generation refused')
    }
    let started: ReturnType<ShippingJobJournal['begin']>
    try {
      started = this.journal.begin(
        request,
        this.base(request, 'running', 'observed', 'shipping effect started'),
      )
    } catch (error) {
      return this.base(
        request,
        'held',
        'invalid-request',
        error instanceof Error ? error.message : String(error),
      )
    }
    if (started.result.state !== 'running') return started.result
    // ONE RUN PER JOB: the same start again while it runs here starts nothing.
    if (this.executing.has(request.jobId)) return started.result
    return await this.startExecution(request)
  }

  /** Run `work` once every earlier piece of work of the same workspace has settled. */
  private inWorkspace<T>(repoPath: string, work: () => Promise<T>): Promise<T> {
    const key = workspaceKey(repoPath)
    const before = this.workspaces.get(key) ?? Promise.resolve()
    const mine = before.then(work, work)
    const tail = mine.then(
      () => undefined,
      () => undefined,
    )
    this.workspaces.set(key, tail)
    void tail.then(() => {
      if (this.workspaces.get(key) === tail) this.workspaces.delete(key)
    })
    return mine
  }

  private startExecution(request: Request): Promise<Result> {
    const execution: Execution = {
      cancelled: false,
      started: false,
      done: undefined as unknown as Promise<Result>,
    }
    this.executing.set(request.jobId, execution)
    execution.done = this.inWorkspace(request.repoPath, async () => {
      // Cancelled while it waited: the cancel wrote `cancelled` already.
      if (execution.cancelled) return this.settleCancelled(request)
      execution.started = true
      let terminal: Result | typeof CANCELLED
      try {
        terminal = await this.execute(request, execution)
      } catch (error) {
        terminal = this.base(
          request,
          'held',
          'invalid-request',
          error instanceof Error ? error.message : String(error),
        )
      }
      if (terminal === CANCELLED) return this.settleCancelled(request)
      return this.journal.settle(request.jobId, request.generation, terminal).result
    }).finally(() => {
      if (this.executing.get(request.jobId) === execution) this.executing.delete(request.jobId)
    })
    return execution.done
  }

  /** Write `cancelled` on a running job, once; a job that already ended keeps its result. */
  private settleCancelled(request: Request): Result {
    return this.journal.settle(
      request.jobId,
      request.generation,
      this.base(request, 'cancelled', 'cancelled', 'shipping job cancelled'),
    ).result
  }

  private async execute(
    request: Request,
    execution?: Execution,
  ): Promise<Result | typeof CANCELLED> {
    if (request.validationProfile.id !== request.validationProfile.id.trim()) {
      return this.base(request, 'held', 'invalid-request', 'validation profile id is not canonical')
    }
    if (request.sourceBranch.startsWith('-') || request.targetBranch.startsWith('-')) {
      return this.base(
        request,
        'held',
        'invalid-request',
        'source and target branches may not be option-like',
      )
    }
    await git(request.repoPath, ['check-ref-format', '--branch', request.sourceBranch])
    await git(request.repoPath, ['check-ref-format', '--branch', request.targetBranch])
    for (const member of this.trainMembers(request)) {
      if (member.sourceBranch.startsWith('-')) {
        return this.base(request, 'held', 'invalid-request', 'train source branch is option-like')
      }
      await git(request.repoPath, ['check-ref-format', '--branch', member.sourceBranch])
    }
    if (request.operation === 'preflight') return await this.preflight(request)
    if (request.operation === 'apply-repair') return await this.applyRepair(request)
    if (request.operation === 'prepare-merge-group') return await this.prepare(request)
    if (request.operation === 'validate') return await this.validate(request, execution)
    if (request.operation === 'commit-merge-group') return await this.commit(request)
    if (request.operation === 'publish') return await this.publish(request)
    return await this.verify(request)
  }

  private async applyRepair(request: Request): Promise<Result> {
    const fenced = await this.fence(request)
    if (fenced) return fenced
    const repair = request.repair
    if (!repair) {
      return await this.observed(
        request,
        'held',
        'invalid-request',
        'repair application has no immutable candidate',
      )
    }
    if (
      repair.repairRef !==
      shipRepairRef(request.orderId, request.attemptId, request.generation, repair.contextDigest)
    ) {
      return await this.observed(
        request,
        'held',
        'invalid-request',
        'repair ref does not match exact order, attempt, generation, and context custody',
      )
    }
    const validRef = await gitResult(request.repoPath, ['check-ref-format', repair.repairRef])
    if (!validRef.ok)
      return await this.observed(request, 'held', 'invalid-request', 'repair ref is invalid')
    const observed = await refTip(request.repoPath, repair.repairRef)
    if (observed !== repair.candidateHeadSha) {
      return await this.observed(request, 'held', 'source-moved', 'repair candidate ref moved')
    }
    const requiredHeads = this.trainMembers(request).map((member) => member.approvedHeadSha)
    if (requiredHeads.length === 0) requiredHeads.push(request.approvedHeadSha)
    if (
      !(await isAncestor(request.repoPath, request.expectedTargetSha, repair.candidateHeadSha)) ||
      !(await containsAll(request.repoPath, requiredHeads, repair.candidateHeadSha))
    ) {
      return await this.observed(
        request,
        'held',
        'invalid-request',
        'repair candidate does not contain the frozen target and approved member heads',
      )
    }
    const immutableRef = `${this.executionRefBase(request)}/repair-input`
    const frozen = await gitResult(request.repoPath, [
      'update-ref',
      immutableRef,
      repair.candidateHeadSha,
      ZERO_SHA,
    ])
    if (!frozen.ok && (await refTip(request.repoPath, immutableRef)) !== repair.candidateHeadSha) {
      return await this.observed(
        request,
        'held',
        'source-moved',
        frozen.stderr || 'repair candidate freeze raced',
      )
    }
    const members = this.trainMembers(request)
    const trainProofs =
      members.length > 0 ? await this.freezeRepairMemberProofs(request, members) : null
    if (trainProofs && !Array.isArray(trainProofs)) return trainProofs
    return {
      ...(await this.observed(
        request,
        'succeeded',
        'proved',
        `repair round ${repair.round} candidate frozen`,
      )),
      testedIntegrationSha: repair.candidateHeadSha,
      ...(trainProofs ? { trainProofs } : {}),
      logs: [`repair ${repair.repairRef} ${repair.candidateHeadSha}`],
    }
  }

  private async freezeRepairMemberProofs(
    request: Request,
    members: ReturnType<ShippingExecutionPlane['trainMembers']>,
  ): Promise<NonNullable<Result['trainProofs']> | Result> {
    if (!request.repair || !request.train || !('manifest' in request.train)) {
      return await this.observed(
        request,
        'held',
        'invalid-request',
        'repair member proof lacks v2 custody',
      )
    }
    const approvedTrain = {
      ...request.train,
      repairRound: 0,
      candidate: { kind: 'approved' as const },
    }
    approvedTrain.subsetId = `subset:${createHash('sha256')
      .update(shippingTrainSubsetFingerprint(approvedTrain))
      .digest('hex')}` as typeof approvedTrain.subsetId
    const approvedRequest: Request = {
      ...request,
      jobId: `${request.attemptId}:prepare-merge-group:${approvedTrain.subsetId}`,
      operation: 'prepare-merge-group',
      repair: undefined,
      train: approvedTrain,
      requestDigest: request.requestDigest,
    }
    const repairHead = request.repair.candidateHeadSha
    const proofs: NonNullable<Result['trainProofs']> = []
    let repaired = false
    for (const [ordinal, member] of members.entries()) {
      const approvedResult = await refTip(
        request.repoPath,
        this.memberResultRef(approvedRequest, ordinal),
      )
      const mustUseRepair = !approvedResult || ordinal === members.length - 1
      const resultCommitSha = mustUseRepair ? repairHead : approvedResult
      if (
        !resultCommitSha ||
        !(await isAncestor(request.repoPath, member.approvedHeadSha, resultCommitSha)) ||
        (ordinal > 0 &&
          !(await isAncestor(
            request.repoPath,
            proofs[ordinal - 1]!.resultCommitSha!,
            resultCommitSha,
          )))
      ) {
        return await this.observed(
          request,
          'held',
          'invalid-request',
          `repair candidate cannot prove member ${member.orderId} in canonical order`,
        )
      }
      if (mustUseRepair) repaired = true
      const memberRef = this.memberResultRef(request, ordinal)
      const frozen = await gitResult(request.repoPath, [
        'update-ref',
        memberRef,
        resultCommitSha,
        ZERO_SHA,
      ])
      if (!frozen.ok && (await refTip(request.repoPath, memberRef)) !== resultCommitSha) {
        return await this.observed(
          request,
          'held',
          'source-moved',
          frozen.stderr || `repair member ${member.orderId} proof raced`,
        )
      }
      proofs.push({
        issueId: member.issueId,
        orderId: member.orderId,
        attemptId: member.attemptId,
        generation: member.generation,
        sourceApprovedSha: member.approvedHeadSha,
        resultCommitSha,
      })
    }
    if (!repaired || proofs.at(-1)?.resultCommitSha !== repairHead) {
      return await this.observed(
        request,
        'held',
        'invalid-request',
        'repair candidate is not the exact terminal member result',
      )
    }
    return proofs
  }

  private trainManifest(request: Request) {
    return request.train
      ? 'manifest' in request.train
        ? request.train.manifest
        : request.train
      : null
  }

  private trainMembers(request: Request) {
    const manifest = this.trainManifest(request)
    if (!manifest) return []
    if (!request.train || !('manifest' in request.train)) return manifest.members
    const byId = new Map(manifest.members.map((member) => [member.orderId, member] as const))
    return request.train.memberOrderIds.map((orderId) => byId.get(orderId)!)
  }

  private trainRequestError(request: Request): string | null {
    if (!request.train) return null
    if (!shippingJobRequestMatchesTrain(request)) return 'outer request contradicts train authority'
    const manifest = this.trainManifest(request)!
    if (!('manifest' in request.train)) {
      return manifest.members.length === 1 ? null : 'multi-member trains require shipping.train.v2'
    }
    if (request.train.capability !== SHIPPING_TRAIN_CAPABILITY) {
      return `unsupported shipping train capability ${request.train.capability}`
    }
    const subsetId = `subset:${createHash('sha256')
      .update(shippingTrainSubsetFingerprint(request.train))
      .digest('hex')}`
    if (request.train.subsetId !== subsetId) return 'shipping train subset identity mismatch'
    if (manifest.members.length > 1 && request.shippingProtocolVersion !== 2) {
      return 'multi-member trains require protocol v2'
    }
    return null
  }

  private requestDigest(request: Request): string {
    const {
      type: _type,
      requestId: _requestId,
      action: _action,
      requestDigest: _digest,
      ...facts
    } = request
    return createHash('sha256').update(shippingJobRequestFingerprint(facts)).digest('hex')
  }

  private evidenceRef(request: Request, ordinal: number): `artifact://shipping/${string}` {
    return `artifact://shipping/${createHash('sha256')
      .update(shippingEvidenceFingerprint(request, this.machineId, ordinal))
      .digest('hex')}`
  }

  /** Resolve only the exact effect authority which minted the opaque ref. A
   * stale generation, another order/subset, or an invented ref cannot become a
   * native-path oracle. The caller must also authorize the order before serving
   * the returned file. */
  resolveEvidence(request: Request, artifactRef: string): string | null {
    if (request.requestDigest !== this.requestDigest(request)) return null
    if (artifactRef !== this.evidenceRef(request, 0)) return null
    let entry: ReturnType<ShippingJobJournal['get']>
    try {
      entry = this.journal.get(request.jobId)
    } catch {
      return null
    }
    if (!entry || !this.matchesJournalRequest(request, entry.request)) return null
    if (!entry.result.artifactRefs.includes(artifactRef)) return null
    const logPath = join(
      this.logsDir,
      `${createHash('sha256').update(request.jobId).digest('hex')}.log`,
    )
    return existsSync(logPath) ? logPath : null
  }

  readEvidence(request: Request, artifactRef: string, maxBytes: number): string | null {
    if (!Number.isInteger(maxBytes) || maxBytes < 1) return null
    const path = this.resolveEvidence(request, artifactRef)
    if (!path) return null
    const bytes = readFileSync(path)
    return bytes.subarray(0, Math.min(maxBytes, MAX_OUTPUT_BYTES)).toString('utf8')
  }

  private repairBaseRef(request: Request): string {
    return `${this.executionRefBase(request)}/failed-${request.operation}-base`
  }

  private async freezeRepairBase(request: Request, base: string): Promise<string | null> {
    const ref = this.repairBaseRef(request)
    const frozen = await gitResult(request.repoPath, ['update-ref', ref, base, ZERO_SHA])
    return frozen.ok || (await refTip(request.repoPath, ref)) === base
      ? null
      : frozen.stderr || 'failed repair base raced'
  }

  private async deterministicRepairBase(request: Request): Promise<string | null> {
    if (request.operation === 'validate')
      return await refTip(request.repoPath, this.shadowRef(request))
    const members = this.trainMembers(request)
    if (members.length === 0) return request.expectedTargetSha
    let candidate = request.expectedTargetSha
    for (const [ordinal, member] of members.entries()) {
      const recorded = await refTip(request.repoPath, this.memberResultRef(request, ordinal))
      if (!recorded) break
      if (
        !(await isAncestor(request.repoPath, candidate, recorded)) ||
        !(await isAncestor(request.repoPath, member.approvedHeadSha, recorded))
      ) {
        return null
      }
      candidate = recorded
    }
    return candidate
  }

  private async validFrozenRepair(input: {
    authority: Request
    base: string
    candidate: string
    contextDigest: string
    patch: string
    touchedPaths: string[]
    requireComposition?: boolean
  }): Promise<boolean> {
    if (!(await isAncestor(input.authority.repoPath, input.base, input.candidate))) return false
    const commits = await gitResult(input.authority.repoPath, [
      'rev-list',
      '--first-parent',
      '--reverse',
      `${input.base}..${input.candidate}`,
    ])
    const patchCommit = commits.stdout.split('\n').filter(Boolean)[0]
    if (!commits.ok || !patchCommit) return false
    const message = await gitResult(input.authority.repoPath, [
      'log',
      '-1',
      '--format=%B',
      patchCommit,
    ])
    if (!message.ok || message.stdout !== `Podium repair ${input.contextDigest}`) return false
    const parent = await gitResult(input.authority.repoPath, ['rev-parse', `${patchCommit}^1`])
    if (!parent.ok || parent.stdout !== input.base) return false
    const touched = await gitResult(input.authority.repoPath, [
      'diff',
      '--name-only',
      input.base,
      patchCommit,
    ])
    if (
      !touched.ok ||
      JSON.stringify(touched.stdout.split('\n').filter(Boolean).sort()) !==
        JSON.stringify([...new Set(input.touchedPaths)].sort())
    ) {
      return false
    }
    const suppliedPatchId = await run('git', ['patch-id', '--stable'], { input: input.patch })
    const frozenPatch = await gitResult(input.authority.repoPath, [
      'show',
      '--format=',
      '--binary',
      patchCommit,
    ])
    const frozenPatchId = frozenPatch.ok
      ? await run('git', ['patch-id', '--stable'], { input: frozenPatch.stdout })
      : null
    if (
      !suppliedPatchId.ok ||
      !frozenPatchId?.ok ||
      suppliedPatchId.stdout.split(/\s+/)[0] !== frozenPatchId.stdout.split(/\s+/)[0]
    ) {
      return false
    }
    if (
      !(await isAncestor(input.authority.repoPath, input.authority.expectedTargetSha, patchCommit))
    ) {
      return false
    }
    const requiredHeads = this.trainMembers(input.authority).map((member) => member.approvedHeadSha)
    if (requiredHeads.length === 0) requiredHeads.push(input.authority.approvedHeadSha)
    const composition = await gitResult(input.authority.repoPath, [
      'rev-list',
      '--first-parent',
      '--reverse',
      `${patchCommit}..${input.candidate}`,
    ])
    if (!composition.ok) return false
    const actual = composition.stdout.split('\n').filter(Boolean)
    let candidate = patchCommit
    for (const approvedHead of requiredHeads) {
      if (await isAncestor(input.authority.repoPath, approvedHead, candidate)) continue
      const mergeCommit = actual.shift()
      if (!mergeCommit) return input.requireComposition === false && candidate === input.candidate
      const parents = await gitResult(input.authority.repoPath, [
        'show',
        '-s',
        '--format=%P',
        mergeCommit,
      ])
      if (!parents.ok || parents.stdout !== `${candidate} ${approvedHead}`) return false
      const expectedTree = await gitResult(input.authority.repoPath, [
        'merge-tree',
        '--write-tree',
        candidate,
        approvedHead,
      ])
      const actualTree = await gitResult(input.authority.repoPath, [
        'show',
        '-s',
        '--format=%T',
        mergeCommit,
      ])
      if (
        !expectedTree.ok ||
        !actualTree.ok ||
        expectedTree.stdout.split('\n')[0] !== actualTree.stdout
      ) {
        return false
      }
      candidate = mergeCommit
    }
    return actual.length === 0 && candidate === input.candidate
  }

  private async completeRepairComposition(
    authority: Request,
    repairPath: string,
    start: string,
  ): Promise<string | null> {
    let candidate = start
    const requiredHeads = this.trainMembers(authority).map((member) => member.approvedHeadSha)
    if (requiredHeads.length === 0) requiredHeads.push(authority.approvedHeadSha)
    for (const approvedHead of requiredHeads) {
      if (await isAncestor(authority.repoPath, approvedHead, candidate)) continue
      const merged = await gitResult(repairPath, [
        '-c',
        'user.name=Podium Shipwright',
        '-c',
        'user.email=shipwright@podium.local',
        'merge',
        '--no-edit',
        '--',
        approvedHead,
      ])
      if (!merged.ok) {
        await gitResult(repairPath, ['merge', '--abort'])
        return null
      }
      candidate = (await refTip(repairPath, 'HEAD')) ?? ''
    }
    return candidate
  }

  /** Apply a repair patch, after the jobs queued on its workspace (it changes the same refs). */
  applyPatch(input: RepairPatchInput): Promise<RepairPatchResult> {
    return this.inWorkspace(input.authority.repoPath, () => this.applyPatchNow(input))
  }

  private async applyPatchNow(input: RepairPatchInput): Promise<RepairPatchResult> {
    const { authority } = input
    if (
      authority.requestDigest !== this.requestDigest(authority) ||
      (authority.operation !== 'prepare-merge-group' && authority.operation !== 'validate') ||
      input.repairRef !==
        shipRepairRef(
          authority.orderId,
          authority.attemptId,
          authority.generation,
          input.contextDigest,
        )
    ) {
      return { ok: false, summary: 'repair patch authority fence failed', artifactRefs: [] }
    }
    if (
      input.touchedPaths.length === 0 ||
      input.touchedPaths.some(
        (path) => path.startsWith('/') || path.split('/').includes('..') || path.startsWith('-'),
      )
    ) {
      return { ok: false, summary: 'repair patch path authority failed', artifactRefs: [] }
    }
    const base = await refTip(authority.repoPath, this.repairBaseRef(authority))
    const expectedBase = await this.deterministicRepairBase(authority)
    if (!base || !expectedBase || base !== expectedBase || base !== input.repairBaseSha) {
      return {
        ok: false,
        summary: 'failed shipping effect has no exact immutable repair base',
        artifactRefs: [],
      }
    }
    const existingRepair = await refTip(authority.repoPath, input.repairRef)
    if (existingRepair) {
      if (
        !(await this.validFrozenRepair({
          authority,
          base,
          candidate: existingRepair,
          contextDigest: input.contextDigest,
          patch: input.patch,
          touchedPaths: input.touchedPaths,
        }))
      ) {
        return {
          ok: false,
          summary: 'existing repair ref is not the deterministic patch result',
          artifactRefs: [],
        }
      }
      return {
        ok: true,
        summary: `repair candidate ${existingRepair} already frozen`,
        candidateHeadSha: existingRepair,
        artifactRefs: [],
      }
    }
    const repairPath = join(
      this.integrationDir,
      `repair-${createHash('sha256').update(input.repairRef).digest('hex')}`,
    )
    const registered = (await worktrees(authority.repoPath)).find(
      (candidate) => candidate.path === repairPath,
    )
    if (!registered) {
      if (existsSync(repairPath)) {
        return { ok: false, summary: 'repair path exists outside git custody', artifactRefs: [] }
      }
      const added = await gitResult(authority.repoPath, [
        'worktree',
        'add',
        '--detach',
        '--',
        repairPath,
        base,
      ])
      if (!added.ok) return { ok: false, summary: added.stderr, artifactRefs: [] }
    } else if (registered.branch || !(await clean(repairPath))) {
      return { ok: false, summary: 'repair checkout custody changed', artifactRefs: [] }
    } else if ((await refTip(repairPath, 'HEAD')) !== base) {
      const resumedHead = await refTip(repairPath, 'HEAD')
      if (
        !resumedHead ||
        !(await this.validFrozenRepair({
          authority,
          base,
          candidate: resumedHead,
          contextDigest: input.contextDigest,
          patch: input.patch,
          touchedPaths: input.touchedPaths,
          requireComposition: false,
        }))
      ) {
        return { ok: false, summary: 'repair checkout custody changed', artifactRefs: [] }
      }
      const composed = await this.completeRepairComposition(authority, repairPath, resumedHead)
      if (
        !composed ||
        !(await this.validFrozenRepair({
          authority,
          base,
          candidate: composed,
          contextDigest: input.contextDigest,
          patch: input.patch,
          touchedPaths: input.touchedPaths,
        }))
      ) {
        return {
          ok: false,
          summary: 'recovered repair did not complete approved composition',
          artifactRefs: [],
        }
      }
      const resumed = await gitResult(authority.repoPath, [
        'update-ref',
        input.repairRef,
        composed,
        ZERO_SHA,
      ])
      if (!resumed.ok && (await refTip(authority.repoPath, input.repairRef)) !== composed) {
        return {
          ok: false,
          summary: resumed.stderr || 'repair ref recovery raced',
          artifactRefs: [],
        }
      }
      return {
        ok: true,
        summary: `repair candidate ${composed} recovered`,
        candidateHeadSha: composed,
        artifactRefs: [],
      }
    }
    const checked = await run('git', ['apply', '--check', '--index', '-'], {
      cwd: repairPath,
      input: input.patch,
    })
    if (!checked.ok) return { ok: false, summary: checked.stderr, artifactRefs: [] }
    const applied = await run('git', ['apply', '--index', '-'], {
      cwd: repairPath,
      input: input.patch,
    })
    if (!applied.ok) return { ok: false, summary: applied.stderr, artifactRefs: [] }
    const touched = await gitResult(repairPath, ['diff', '--cached', '--name-only'])
    const actualPaths = touched.stdout.split('\n').filter(Boolean).sort()
    const declaredPaths = [...new Set(input.touchedPaths)].sort()
    if (JSON.stringify(actualPaths) !== JSON.stringify(declaredPaths)) {
      await gitResult(repairPath, ['reset', '--hard', base])
      return { ok: false, summary: 'repair patch touched undeclared paths', artifactRefs: [] }
    }
    const committed = await gitResult(repairPath, [
      '-c',
      'user.name=Podium Shipwright',
      '-c',
      'user.email=shipwright@podium.local',
      'commit',
      '-m',
      `Podium repair ${input.contextDigest}`,
    ])
    if (!committed.ok) return { ok: false, summary: committed.stderr, artifactRefs: [] }
    const candidateHeadSha = await refTip(repairPath, 'HEAD')
    if (!candidateHeadSha) {
      return { ok: false, summary: 'repair commit has no head', artifactRefs: [] }
    }
    const composedHead = await this.completeRepairComposition(
      authority,
      repairPath,
      candidateHeadSha,
    )
    if (
      !composedHead ||
      !(await this.validFrozenRepair({
        authority,
        base,
        candidate: composedHead,
        contextDigest: input.contextDigest,
        patch: input.patch,
        touchedPaths: input.touchedPaths,
      }))
    ) {
      return {
        ok: false,
        summary: 'repair candidate does not contain approved composition',
        artifactRefs: [],
      }
    }
    const frozen = await gitResult(authority.repoPath, [
      'update-ref',
      input.repairRef,
      composedHead,
      ZERO_SHA,
    ])
    if (!frozen.ok && (await refTip(authority.repoPath, input.repairRef)) !== composedHead) {
      return { ok: false, summary: frozen.stderr || 'repair ref raced', artifactRefs: [] }
    }
    return {
      ok: true,
      summary: `repair candidate ${composedHead} frozen`,
      candidateHeadSha: composedHead,
      artifactRefs: [],
    }
  }

  private async sourceAndTarget(request: Request): Promise<{
    sourceSha: string | null
    targetSha: string | null
  }> {
    return {
      sourceSha: await refTip(request.repoPath, `refs/heads/${request.sourceBranch}`),
      targetSha: await refTip(request.repoPath, `refs/heads/${request.targetBranch}`),
    }
  }

  private async fence(request: Request): Promise<Result | null> {
    const { sourceSha, targetSha } = await this.sourceAndTarget(request)
    const manifest = this.trainManifest(request)
    const trainMembers = this.trainMembers(request)
    if (manifest) {
      const leader = manifest.members.at(-1)
      if (
        manifest.leaderOrderId !== request.orderId ||
        leader?.orderId !== request.orderId ||
        leader.attemptId !== request.attemptId ||
        leader.generation !== request.generation
      ) {
        return await this.observed(
          request,
          'held',
          'invalid-request',
          'train leader does not match executor custody',
          sourceSha,
          targetSha,
        )
      }
      for (const member of trainMembers) {
        const observed = await refTip(request.repoPath, `refs/heads/${member.sourceBranch}`)
        if (
          observed !== member.approvedHeadSha ||
          !(await isAncestor(request.repoPath, member.approvedBaseSha, observed ?? ''))
        ) {
          return await this.observed(
            request,
            'held',
            'source-moved',
            `train member ${member.orderId} source fence changed`,
            sourceSha,
            targetSha,
          )
        }
      }
    }
    if (
      sourceSha !== request.approvedHeadSha ||
      !(await isAncestor(request.repoPath, request.approvedBaseSha, sourceSha ?? ''))
    ) {
      return await this.observed(
        request,
        'held',
        'source-moved',
        'approved source fence changed',
        sourceSha,
        targetSha,
      )
    }
    if (targetSha !== request.expectedTargetSha) {
      return await this.observed(
        request,
        'held',
        'target-moved',
        'target fence changed',
        sourceSha,
        targetSha,
      )
    }
    return null
  }

  private async preflight(request: Request): Promise<Result> {
    const fenced = await this.fence(request)
    if (fenced) return fenced
    const sourceOwner = (await worktrees(request.repoPath)).find(
      (entry) => entry.branch === `refs/heads/${request.sourceBranch}`,
    )
    if (sourceOwner && !(await clean(sourceOwner.path))) {
      return await this.observed(
        request,
        'held',
        'dirty-worktree',
        `source worktree is dirty: ${sourceOwner.path}`,
      )
    }
    const remote = destinationBranch(request.destination)
    if (remote && !(await validRemoteDestination(request.repoPath, remote))) {
      return await this.observed(
        request,
        'held',
        'unsupported-destination-effect',
        'git destination must name a configured remote and canonical branch',
      )
    }
    const landing = await this.ensureLandingCheckout(request)
    if ('classification' in landing) return landing
    if (!this.provider(request)) {
      return await this.observed(
        request,
        'held',
        'unsupported-destination-effect',
        `no provider adapter accepts ${request.destination}`,
      )
    }
    return await this.observed(
      request,
      'succeeded',
      'observed',
      `landing checkout ready at ${landing.path}`,
    )
  }

  private async prepare(request: Request): Promise<Result> {
    const fenced = await this.fence(request)
    if (fenced) return fenced
    const members = this.trainMembers(request)
    if (members.length > 0) return await this.prepareTrain(request, members)
    const candidate = request.repair?.candidateHeadSha ?? request.approvedHeadSha
    if (!(await isAncestor(request.repoPath, request.expectedTargetSha, candidate))) {
      const freezeError = await this.freezeRepairBase(request, request.expectedTargetSha)
      if (freezeError) {
        return await this.observed(request, 'held', 'invalid-request', freezeError)
      }
      return {
        ...(await this.observed(
          request,
          'held',
          'merge-conflict',
          'candidate is not a fast-forward of the frozen target',
        )),
        repairBaseSha: request.expectedTargetSha,
      }
    }
    if (request.repair) {
      const applied = this.proof(request, 'apply-repair')
      if (applied?.state !== 'succeeded' || applied.testedIntegrationSha !== candidate) {
        return await this.observed(
          request,
          'held',
          'invalid-request',
          'repair candidate has no exact apply proof',
        )
      }
    }
    const shadow = this.shadowRef(request)
    const existing = await refTip(request.repoPath, shadow)
    if (existing && existing !== candidate) {
      return await this.observed(
        request,
        'held',
        'invalid-request',
        `immutable shadow ref ${shadow} already names ${existing}`,
      )
    }
    if (!existing) {
      const created = await gitResult(request.repoPath, ['update-ref', shadow, candidate, ZERO_SHA])
      if (!created.ok)
        return await this.observed(
          request,
          'held',
          'target-moved',
          created.stderr || 'shadow ref creation raced',
        )
    }
    const integration = await this.ensureIntegrationCheckout(request, candidate)
    if ('classification' in integration) return integration
    return {
      ...(await this.observed(
        request,
        'succeeded',
        'observed',
        `immutable merge group prepared at ${candidate}`,
      )),
      testedIntegrationSha: candidate,
      logs: [`shadow ${shadow} ${candidate}`, `integration checkout ${integration.path}`],
    }
  }

  private async prepareTrain(
    request: Request,
    members: ReturnType<ShippingExecutionPlane['trainMembers']>,
  ): Promise<Result> {
    const shadow = this.shadowRef(request)
    if (request.repair) {
      const applied = this.proof(request, 'apply-repair')
      const repairedProofs = applied?.trainProofs
      if (
        applied?.state !== 'succeeded' ||
        applied.testedIntegrationSha !== request.repair.candidateHeadSha ||
        !repairedProofs
      ) {
        return await this.observed(
          request,
          'held',
          'invalid-request',
          'repair candidate lacks apply proof or exact approved member results',
        )
      }
      const created = await gitResult(request.repoPath, [
        'update-ref',
        shadow,
        request.repair.candidateHeadSha,
        ZERO_SHA,
      ])
      if (
        !created.ok &&
        (await refTip(request.repoPath, shadow)) !== request.repair.candidateHeadSha
      ) {
        return await this.observed(
          request,
          'held',
          'source-moved',
          created.stderr || 'repair shadow raced',
        )
      }
      const integration = await this.ensureIntegrationCheckout(
        request,
        request.repair.candidateHeadSha,
      )
      if ('classification' in integration) return integration
      return {
        ...(await this.observed(
          request,
          'succeeded',
          'proved',
          `repair train prepared at ${request.repair.candidateHeadSha}`,
        )),
        testedIntegrationSha: request.repair.candidateHeadSha,
        trainProofs: repairedProofs,
        logs: [
          `shadow ${shadow} ${request.repair.candidateHeadSha}`,
          `integration checkout ${integration.path}`,
        ],
      }
    }
    const existingCandidate = await refTip(request.repoPath, shadow)
    if (existingCandidate) {
      const integration = await this.ensureIntegrationCheckout(request, existingCandidate)
      if ('classification' in integration) return integration
      const proofs: NonNullable<Result['trainProofs']> = []
      for (const [ordinal, member] of members.entries()) {
        const resultCommitSha = await refTip(
          request.repoPath,
          this.memberResultRef(request, ordinal),
        )
        if (!resultCommitSha) {
          return await this.observed(
            request,
            'held',
            'invalid-request',
            `train member proof ${ordinal} is absent; final candidate cannot substitute for it`,
          )
        }
        proofs.push({
          issueId: member.issueId,
          orderId: member.orderId,
          attemptId: member.attemptId,
          generation: member.generation,
          sourceApprovedSha: member.approvedHeadSha,
          resultCommitSha,
        })
      }
      return {
        ...(await this.observed(
          request,
          'succeeded',
          'proved',
          `immutable train prepared at ${existingCandidate}`,
        )),
        testedIntegrationSha: existingCandidate,
        trainProofs: proofs,
        logs: [`shadow ${shadow} ${existingCandidate}`, `integration checkout ${integration.path}`],
      }
    }

    const path = join(this.integrationDir, this.executionKey(request))
    const registered = (await worktrees(request.repoPath)).find((entry) => entry.path === path)
    if (!registered) {
      if (existsSync(path)) {
        return await this.observed(
          request,
          'held',
          'dirty-worktree',
          `integration path exists outside git custody: ${path}`,
        )
      }
      const added = await gitResult(request.repoPath, [
        'worktree',
        'add',
        '--detach',
        '--',
        path,
        request.expectedTargetSha,
      ])
      if (!added.ok) {
        return await this.observed(
          request,
          'held',
          'invalid-request',
          added.stderr || added.stdout || 'could not create train checkout',
        )
      }
    } else if (registered.branch || !(await clean(path))) {
      return await this.observed(
        request,
        'held',
        'dirty-worktree',
        `integration checkout is not clean and detached: ${path}`,
      )
    }

    const proofs: NonNullable<Result['trainProofs']> = []
    let candidate = (await refTip(path, 'HEAD')) ?? request.expectedTargetSha
    for (const [ordinal, member] of members.entries()) {
      const memberRef = this.memberResultRef(request, ordinal)
      const recorded = await refTip(request.repoPath, memberRef)
      if (recorded) {
        if (!(await isAncestor(request.repoPath, member.approvedHeadSha, recorded))) {
          return await this.observed(
            request,
            'held',
            'invalid-request',
            `train member proof ${ordinal} contradicts its approved head`,
          )
        }
        if (candidate !== recorded) {
          const checkout = await gitResult(path, ['checkout', '--detach', recorded])
          if (!checkout.ok)
            return await this.observed(
              request,
              'held',
              'invalid-request',
              checkout.stderr || 'could not resume train composition',
            )
          candidate = recorded
        }
      } else {
        if (!(await isAncestor(request.repoPath, member.approvedHeadSha, candidate))) {
          const merged = await gitResult(path, [
            '-c',
            'user.name=Podium Shipping',
            '-c',
            'user.email=shipping@podium.local',
            'merge',
            '--no-edit',
            '--',
            member.approvedHeadSha,
          ])
          if (!merged.ok) {
            await gitResult(path, ['merge', '--abort'])
            const freezeError = await this.freezeRepairBase(request, candidate)
            if (freezeError) {
              return await this.observed(request, 'held', 'invalid-request', freezeError)
            }
            return {
              ...(await this.observed(
                request,
                'held',
                'merge-conflict',
                merged.stderr || merged.stdout || `train member ${member.orderId} conflicts`,
              )),
              repairBaseSha: candidate,
            }
          }
          candidate = (await refTip(path, 'HEAD')) ?? ''
        }
        const recordedMember = await gitResult(request.repoPath, [
          'update-ref',
          memberRef,
          candidate,
          ZERO_SHA,
        ])
        if (!recordedMember.ok && (await refTip(request.repoPath, memberRef)) !== candidate) {
          return await this.observed(
            request,
            'held',
            'invalid-request',
            recordedMember.stderr || 'train member proof raced',
          )
        }
      }
      proofs.push({
        issueId: member.issueId,
        orderId: member.orderId,
        attemptId: member.attemptId,
        generation: member.generation,
        sourceApprovedSha: member.approvedHeadSha,
        resultCommitSha: candidate,
      })
    }
    const created = await gitResult(request.repoPath, ['update-ref', shadow, candidate, ZERO_SHA])
    if (!created.ok && (await refTip(request.repoPath, shadow)) !== candidate) {
      return await this.observed(
        request,
        'held',
        'target-moved',
        created.stderr || 'train shadow ref raced',
      )
    }
    return {
      ...(await this.observed(
        request,
        'succeeded',
        'proved',
        `immutable train prepared at ${candidate}`,
      )),
      testedIntegrationSha: candidate,
      trainProofs: proofs,
      logs: [`shadow ${shadow} ${candidate}`, `integration checkout ${path}`],
    }
  }

  /**
   * The one step a cancel kills. The cancel flag is read before the child starts and right
   * after it exits: once set, nothing more is written (no log, no repair base, no result).
   */
  private async validate(
    request: Request,
    execution?: Execution,
  ): Promise<Result | typeof CANCELLED> {
    const fenced = await this.fence(request)
    if (fenced) return fenced
    const candidate = await refTip(request.repoPath, this.shadowRef(request))
    if (!candidate)
      return await this.observed(
        request,
        'held',
        'invalid-request',
        'merge-group shadow ref is absent',
      )
    const integration = await this.ensureIntegrationCheckout(request, candidate)
    if ('classification' in integration) return integration
    if (execution?.cancelled) return CANCELLED
    const [file, ...argv] = request.validationProfile.argv
    const validation = await run(file!, argv, {
      cwd: integration.path,
      timeoutMs: request.validationProfile.timeoutMs,
      onChild: (child) => {
        if (execution) execution.child = child
      },
    })
    if (execution) execution.child = undefined
    if (execution?.cancelled || validation.ended === 'cancelled') return CANCELLED
    const logPath = join(
      this.logsDir,
      `${createHash('sha256').update(request.jobId).digest('hex')}.log`,
    )
    writeFileSync(
      logPath,
      [`$ ${request.validationProfile.argv.join(' ')}`, validation.stdout, validation.stderr]
        .filter(Boolean)
        .join('\n') + '\n',
      { mode: 0o600 },
    )
    const passed = validation.ok
    const prepared = this.proof(request, 'prepare-merge-group')
    const trainProofs = prepared?.trainProofs?.map((proof) => ({
      ...proof,
      testedIntegrationSha: candidate,
    }))
    if (
      request.train &&
      (!prepared || prepared.testedIntegrationSha !== candidate || !trainProofs)
    ) {
      return await this.observed(
        request,
        'held',
        'invalid-request',
        'train candidate has no exact preparation proof',
      )
    }
    if (!passed) {
      const freezeError = await this.freezeRepairBase(request, candidate)
      if (freezeError) {
        return await this.observed(request, 'held', 'invalid-request', freezeError)
      }
    }
    return {
      ...(await this.observed(
        request,
        passed ? 'succeeded' : 'held',
        passed ? 'proved' : 'validation-failed',
        passed
          ? `validation profile ${request.validationProfile.id} passed for ${candidate}`
          : validation.ended === 'timed-out'
            ? `validation profile ${request.validationProfile.id} timed out after ${request.validationProfile.timeoutMs} ms for ${candidate}`
            : `validation profile ${request.validationProfile.id} failed for ${candidate}`,
      )),
      testedIntegrationSha: candidate,
      ...(passed ? {} : { repairBaseSha: candidate }),
      validationProfileId: request.validationProfile.id,
      validationResult: passed ? 'passed' : 'failed',
      ...(trainProofs ? { trainProofs } : {}),
      artifactRefs: [this.evidenceRef(request, 0)],
      logs: [
        `profile ${request.validationProfile.id}`,
        `candidate ${candidate}`,
        ...(validation.stdout ? [validation.stdout] : []),
        ...(validation.stderr ? [validation.stderr] : []),
      ],
    }
  }

  private async commit(request: Request): Promise<Result> {
    const candidate = await refTip(request.repoPath, this.shadowRef(request))
    if (!candidate)
      return await this.observed(
        request,
        'held',
        'invalid-request',
        'merge-group shadow ref is absent',
      )
    const validation = this.proof(request, 'validate')
    if (
      validation?.state !== 'succeeded' ||
      validation.testedIntegrationSha !== candidate ||
      validation.validationProfileId !== request.validationProfile.id ||
      validation.validationResult !== 'passed'
    ) {
      return await this.observed(
        request,
        'held',
        'validation-failed',
        'candidate has no matching green validation proof',
      )
    }
    const { sourceSha, targetSha } = await this.sourceAndTarget(request)
    if (sourceSha !== request.approvedHeadSha && sourceSha !== candidate) {
      return await this.observed(
        request,
        'held',
        'source-moved',
        'source compare-and-swap fence changed',
        sourceSha,
        targetSha,
      )
    }
    if (targetSha !== request.expectedTargetSha && targetSha !== candidate) {
      return await this.observed(
        request,
        'held',
        'target-moved',
        'target compare-and-swap fence changed',
        sourceSha,
        targetSha,
      )
    }
    const landing = await this.ensureLandingCheckout(request)
    if ('classification' in landing) return landing

    // A composed candidate may rewrite the source prefix. Single-order fast-forward
    // candidates normally equal approvedHeadSha; this CAS makes the recovery rule
    // explicit without ever moving the source before validation.
    if (
      !request.train &&
      sourceSha === request.approvedHeadSha &&
      candidate !== request.approvedHeadSha
    ) {
      const moved = await gitResult(request.repoPath, [
        'update-ref',
        `refs/heads/${request.sourceBranch}`,
        candidate,
        request.approvedHeadSha,
      ])
      if (!moved.ok)
        return await this.observed(
          request,
          'held',
          'source-moved',
          moved.stderr || 'source CAS failed',
        )
    }
    if (targetSha === request.expectedTargetSha) {
      if (
        (await refTip(landing.path, 'HEAD')) !== request.expectedTargetSha ||
        !(await clean(landing.path))
      ) {
        return await this.observed(
          request,
          'held',
          'wrong-target-checkout',
          'landing checkout is not at the expected target',
        )
      }
      const detached = await gitResult(landing.path, [
        'checkout',
        '--detach',
        request.expectedTargetSha,
      ])
      if (!detached.ok) {
        return await this.observed(
          request,
          'held',
          'wrong-target-checkout',
          detached.stderr || 'could not detach landing checkout',
        )
      }
      const moved = await gitResult(request.repoPath, [
        'update-ref',
        `refs/heads/${request.targetBranch}`,
        candidate,
        request.expectedTargetSha,
      ])
      if (!moved.ok) {
        await gitResult(landing.path, ['checkout', request.targetBranch])
        return await this.observed(
          request,
          'held',
          'target-moved',
          moved.stderr || 'target compare-and-swap failed',
        )
      }
    }
    const landingEntry = (await worktrees(request.repoPath)).find(
      (entry) => entry.path === landing.path,
    )
    if (
      (await refTip(landing.path, 'HEAD')) !== candidate ||
      landingEntry?.branch !== `refs/heads/${request.targetBranch}`
    ) {
      const attached = await gitResult(landing.path, ['checkout', request.targetBranch])
      if (!attached.ok) {
        return await this.observed(
          request,
          'held',
          'wrong-target-checkout',
          attached.stderr || 'could not attach landing checkout',
        )
      }
    }
    const landed = await refTip(request.repoPath, `refs/heads/${request.targetBranch}`)
    if (
      landed !== candidate ||
      (await refTip(landing.path, 'HEAD')) !== candidate ||
      !(await clean(landing.path))
    ) {
      return await this.observed(
        request,
        'held',
        'wrong-target-checkout',
        'landing checkout did not converge on the exact tested candidate',
      )
    }
    const trainProofs = validation.trainProofs?.map((proof) => ({
      ...proof,
      landedRefSha: candidate,
    }))
    return {
      ...(await this.observed(
        request,
        'succeeded',
        'proved',
        `target now names exact tested candidate ${candidate}`,
      )),
      testedIntegrationSha: candidate,
      landedRefSha: candidate,
      validationProfileId: request.validationProfile.id,
      validationResult: 'passed',
      ...(trainProofs ? { trainProofs } : {}),
    }
  }

  private async publish(request: Request): Promise<Result> {
    const context = await this.providerContext(request, false)
    if ('classification' in context) return context
    const adapter = this.provider(request)
    if (!adapter)
      return await this.observed(
        request,
        'held',
        'unsupported-destination-effect',
        `no provider adapter accepts ${request.destination}`,
      )
    try {
      const proof = await adapter.publish(context)
      const trainProofs = context.trainProofs?.map((member) => ({
        ...member,
        providerLandedRefSha: proof.landedRefSha,
      }))
      return {
        ...(await this.observed(request, 'succeeded', 'proved', `published through ${adapter.id}`)),
        testedIntegrationSha: context.testedIntegrationSha,
        landedRefSha: proof.landedRefSha,
        ...(proof.destinationSha ? { observedDestinationSha: proof.destinationSha } : {}),
        validationProfileId: request.validationProfile.id,
        validationResult: 'passed',
        ...(trainProofs ? { trainProofs } : {}),
        logs: proof.logs ?? [`provider ${adapter.id} accepted publication`],
      }
    } catch (error) {
      return await this.observed(
        request,
        'held',
        'publish-rejected',
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  private async verify(request: Request): Promise<Result> {
    const context = await this.providerContext(request, true)
    if ('classification' in context) return context
    const adapter = this.provider(request)
    if (!adapter)
      return await this.observed(
        request,
        'held',
        'unsupported-destination-effect',
        `no provider adapter accepts ${request.destination}`,
      )
    try {
      const proof = await adapter.verify(context)
      if (!proof.destinationSha)
        throw new Error('provider returned no configured-destination proof')
      const trainProofs = context.trainProofs?.map((member) => ({
        ...member,
        destinationSha: proof.destinationSha,
      }))
      return {
        ...(await this.observed(
          request,
          'succeeded',
          'proved',
          `configured destination proved by ${adapter.id}`,
        )),
        testedIntegrationSha: context.testedIntegrationSha,
        landedRefSha: proof.landedRefSha,
        observedDestinationSha: proof.destinationSha,
        validationProfileId: request.validationProfile.id,
        validationResult: 'passed',
        ...(trainProofs ? { trainProofs } : {}),
        logs: proof.logs ?? [`provider ${adapter.id} proved destination ${proof.destinationSha}`],
      }
    } catch (error) {
      return await this.observed(
        request,
        'held',
        'destination-mismatch',
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  private async providerContext(
    request: Request,
    requirePublished: boolean,
  ): Promise<ShippingProviderContext | Result> {
    const validation = this.proof(request, 'validate')
    const committed = this.proof(request, 'commit-merge-group')
    const published = requirePublished ? this.proof(request, 'publish') : null
    if (
      validation?.state !== 'succeeded' ||
      validation.validationResult !== 'passed' ||
      !validation.testedIntegrationSha ||
      committed?.state !== 'succeeded' ||
      committed.testedIntegrationSha !== validation.testedIntegrationSha ||
      !committed.landedRefSha ||
      (requirePublished &&
        (published?.state !== 'succeeded' || published.landedRefSha !== committed.landedRefSha))
    ) {
      return await this.observed(
        request,
        'held',
        'invalid-request',
        'publication proof chain is incomplete',
      )
    }
    return {
      request,
      repoPath: request.repoPath,
      testedIntegrationSha: validation.testedIntegrationSha,
      landedRefSha: committed.landedRefSha,
      ...((published?.trainProofs ?? committed.trainProofs)
        ? { trainProofs: published?.trainProofs ?? committed.trainProofs }
        : {}),
    }
  }

  private provider(request: Request): ShippingProviderAdapter | undefined {
    return this.providers.find((adapter) => adapter.matches(request))
  }

  private proof(request: Request, operation: Request['operation']): Result | null {
    const {
      type: _type,
      requestId: _requestId,
      action: _action,
      requestDigest: _digest,
      ...facts
    } = request
    const expectedJobId = this.operationJobId(request, operation)
    const expectedDigest = createHash('sha256')
      .update(
        shippingJobRequestFingerprint({
          ...facts,
          jobId: expectedJobId,
          operation,
        }),
      )
      .digest('hex')
    const entry = this.journal
      .list()
      .filter(
        (candidate) =>
          candidate.request.jobId === expectedJobId &&
          candidate.request.orderId === request.orderId &&
          candidate.request.attemptId === request.attemptId &&
          candidate.request.generation === request.generation &&
          candidate.request.operation === operation &&
          candidate.request.requestDigest === expectedDigest,
      )
      .at(-1)
    if (!entry) return null
    const { requestDigest, ...entryFacts } = entry.request
    const digest = createHash('sha256')
      .update(shippingJobRequestFingerprint(entryFacts))
      .digest('hex')
    return digest === requestDigest &&
      entry.result.jobId === entry.request.jobId &&
      entry.result.requestDigest === requestDigest &&
      entry.result.orderId === entry.request.orderId &&
      entry.result.attemptId === entry.request.attemptId &&
      entry.result.generation === entry.request.generation &&
      entry.result.operation === entry.request.operation &&
      shippingTrainProofsMatch(entry.request, entry.result)
      ? entry.result
      : null
  }

  private async ensureLandingCheckout(request: Request): Promise<{ path: string } | Result> {
    const repoKey = createHash('sha256')
      .update(realpathSync(request.repoPath))
      .digest('hex')
      .slice(0, 16)
    const desired = join(this.checkoutsDir, repoKey, safePart(request.targetBranch))
    const owner = (await worktrees(request.repoPath)).find(
      (entry) => entry.branch === `refs/heads/${request.targetBranch}`,
    )
    if (owner) {
      if (!(await clean(owner.path))) {
        return await this.observed(
          request,
          'held',
          'dirty-worktree',
          `target checkout is dirty: ${owner.path}`,
        )
      }
      // Safely adopt an already dedicated checkout, or use the repository's
      // existing clean target checkout as guarded compatibility mode.
      if (owner.path !== desired && realpathSync(owner.path) !== realpathSync(request.repoPath)) {
        return await this.observed(
          request,
          'held',
          'wrong-target-checkout',
          `target is owned by another checkout: ${owner.path}`,
        )
      }
      return { path: owner.path }
    }
    const registeredDesired = (await worktrees(request.repoPath)).find(
      (entry) => entry.path === desired,
    )
    if (registeredDesired) {
      if (!(await clean(desired))) {
        return await this.observed(
          request,
          'held',
          'dirty-worktree',
          `landing checkout is dirty: ${desired}`,
        )
      }
      return { path: desired }
    }
    const current = this.journal.get(request.jobId)
    const repositoryRoot = (await worktrees(request.repoPath)).find(
      (entry) => realpathSync(entry.path) === realpathSync(request.repoPath),
    )
    if (
      request.operation === 'commit-merge-group' &&
      current?.result.state === 'running' &&
      repositoryRoot &&
      !repositoryRoot.branch &&
      repositoryRoot.head === request.expectedTargetSha &&
      (await clean(repositoryRoot.path))
    ) {
      // The executor may have died after detaching a clean compatibility
      // checkout but before/after the target CAS. The durable running record is
      // the authority to finish that exact transition and reattach it.
      return { path: repositoryRoot.path }
    }
    if (existsSync(desired)) {
      return await this.observed(
        request,
        'held',
        'wrong-target-checkout',
        `landing path exists but is not an adopted git worktree: ${desired}`,
      )
    }
    mkdirSync(dirname(desired), { recursive: true, mode: 0o700 })
    const added = await gitResult(request.repoPath, [
      'worktree',
      'add',
      '--',
      desired,
      request.targetBranch,
    ])
    if (!added.ok) {
      return await this.observed(
        request,
        'held',
        'wrong-target-checkout',
        added.stderr || added.stdout || 'could not create landing checkout',
      )
    }
    return { path: desired }
  }

  private async ensureIntegrationCheckout(
    request: Request,
    candidate: string,
  ): Promise<{ path: string } | Result> {
    const path = join(this.integrationDir, this.executionKey(request))
    const existing = (await worktrees(request.repoPath)).find((entry) => entry.path === path)
    if (existing) {
      if (existing.head !== candidate || existing.branch || !(await clean(path))) {
        return await this.observed(
          request,
          'held',
          'dirty-worktree',
          `integration checkout is not the immutable candidate: ${path}`,
        )
      }
      return { path }
    }
    if (existsSync(path)) {
      return await this.observed(
        request,
        'held',
        'dirty-worktree',
        `integration path exists outside git custody: ${path}`,
      )
    }
    const added = await gitResult(request.repoPath, [
      'worktree',
      'add',
      '--detach',
      '--',
      path,
      candidate,
    ])
    if (!added.ok)
      return await this.observed(
        request,
        'held',
        'invalid-request',
        added.stderr || added.stdout || 'could not create integration checkout',
      )
    return { path }
  }

  private shadowRef(request: Request): string {
    return `${this.executionRefBase(request)}/candidate`
  }

  private memberResultRef(request: Request, ordinal: number): string {
    return `${this.executionRefBase(request)}/members/${ordinal}`
  }

  private executionRefBase(request: Request): string {
    return `refs/podium/ship/${this.executionKey(request)}`
  }

  private executionKey(request: Request): string {
    const subset = request.train && 'manifest' in request.train ? request.train.subsetId : 'single'
    const repair = request.repair
      ? `-repair-${request.repair.round}-${request.repair.contextDigest}-${createHash('sha256')
          .update(`${request.repair.repairRef}\0${request.repair.candidateHeadSha}`)
          .digest('hex')}`
      : ''
    return `${safePart(request.orderId)}-${safePart(request.attemptId)}-${request.generation}-${safePart(subset)}${repair}`
  }

  private operationJobId(request: Request, operation: Request['operation']): string {
    if (request.train && 'manifest' in request.train) {
      return `${request.attemptId}:${operation}:${request.train.subsetId}`
    }
    if (request.repair) {
      return `${request.attemptId}:${operation}:repair-${request.repair.round}-${request.repair.contextDigest}-${createHash(
        'sha256',
      )
        .update(`${request.repair.repairRef}\0${request.repair.candidateHeadSha}`)
        .digest('hex')}`
    }
    return `${request.attemptId}:${operation}`
  }

  private status(request: Request): Result {
    let entry: ReturnType<ShippingJobJournal['get']>
    try {
      entry = this.journal.get(request.jobId)
    } catch (error) {
      return this.base(
        request,
        'held',
        'invalid-request',
        error instanceof Error ? error.message : String(error),
      )
    }
    if (!entry) return this.base(request, 'held', 'invalid-request', 'unknown shipping job')
    if (!this.matchesJournalRequest(request, entry.request)) {
      return this.base(request, 'held', 'invalid-request', 'shipping status input collision')
    }
    if (entry.request.generation !== request.generation) {
      return this.base(request, 'held', 'stale-generation', 'shipping status generation mismatch')
    }
    return entry.result
  }

  /**
   * A job running here: one waiting for its workspace is cancelled at once; a validation has its
   * child's process group killed, and `cancelled` is written after the child's exit; any other
   * operation runs to its own end and the cancel answers what it stored. A job not running here
   * is answered from the journal, and a `running` entry left by a dead daemon becomes `cancelled`.
   */
  private async cancel(request: Request): Promise<Result> {
    let entry: ReturnType<ShippingJobJournal['get']>
    try {
      entry = this.journal.get(request.jobId)
    } catch (error) {
      return this.base(
        request,
        'held',
        'invalid-request',
        error instanceof Error ? error.message : String(error),
      )
    }
    if (!entry) return this.base(request, 'cancelled', 'cancelled', 'shipping job absent')
    if (!this.matchesJournalRequest(request, entry.request)) {
      return this.base(request, 'held', 'invalid-request', 'shipping cancellation input collision')
    }
    if (entry.request.generation !== request.generation) {
      return this.base(request, 'held', 'stale-generation', 'shipping cancel generation mismatch')
    }
    if (entry.result.state !== 'running') return entry.result
    const execution = this.executing.get(request.jobId)
    if (!execution) return this.settleCancelled(request)
    if (!execution.started) {
      execution.cancelled = true
      return this.settleCancelled(request)
    }
    if (request.operation === 'validate') {
      execution.cancelled = true
      await execution.child?.kill()
    }
    return await execution.done
  }

  private acknowledge(request: Request): Result {
    let entry: ReturnType<ShippingJobJournal['get']>
    try {
      entry = this.journal.get(request.jobId)
    } catch (error) {
      return this.base(
        request,
        'held',
        'invalid-request',
        error instanceof Error ? error.message : String(error),
      )
    }
    if (!entry) return this.base(request, 'held', 'invalid-request', 'unknown shipping job')
    if (!this.matchesJournalRequest(request, entry.request)) {
      return this.base(
        request,
        'held',
        'invalid-request',
        'shipping acknowledgement input collision',
      )
    }
    if (entry.request.generation !== request.generation) {
      return this.base(
        request,
        'held',
        'stale-generation',
        'shipping acknowledgement generation mismatch',
      )
    }
    try {
      return this.journal.acknowledge(request.jobId, request.generation, this.now()).result
    } catch (error) {
      return this.base(
        request,
        'held',
        'invalid-request',
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  private matchesJournalRequest(
    request: Request,
    durable: Omit<Request, 'type' | 'requestId' | 'action'>,
  ): boolean {
    const {
      type: _type,
      requestId: _requestId,
      action: _action,
      requestDigest: incomingDigest,
      ...incomingFacts
    } = request
    const { requestDigest: durableDigest, ...durableFacts } = durable
    const digest = (facts: Parameters<typeof shippingJobRequestFingerprint>[0]): string =>
      createHash('sha256').update(shippingJobRequestFingerprint(facts)).digest('hex')
    return (
      incomingDigest === digest(incomingFacts) &&
      durableDigest === digest(durableFacts) &&
      incomingDigest === durableDigest &&
      request.jobId === durable.jobId &&
      request.orderId === durable.orderId &&
      request.attemptId === durable.attemptId &&
      request.generation === durable.generation &&
      request.operation === durable.operation
    )
  }

  private base(
    request: Request,
    state: Result['state'],
    classification: Result['classification'],
    summary: string,
  ): Result {
    const at = this.now()
    return {
      jobId: request.jobId,
      requestDigest: request.requestDigest,
      orderId: request.orderId,
      attemptId: request.attemptId,
      machineId: this.machineId,
      generation: request.generation,
      operation: request.operation,
      state,
      classification,
      summary,
      logs: [summary],
      artifactRefs: [],
      heartbeatedAt: at,
      ...(state === 'running' ? {} : { finishedAt: at }),
    }
  }

  private async observed(
    request: Request,
    state: Extract<Result['state'], 'succeeded' | 'held'>,
    classification: ShippingJobClassification,
    summary: string,
    observedSource?: string | null,
    observedTarget?: string | null,
  ): Promise<Result> {
    // Read now, in this order, unless the caller already observed them.
    const sourceSha =
      observedSource === undefined
        ? await refTip(request.repoPath, `refs/heads/${request.sourceBranch}`)
        : observedSource
    const targetSha =
      observedTarget === undefined
        ? await refTip(request.repoPath, `refs/heads/${request.targetBranch}`)
        : observedTarget
    return {
      ...this.base(request, state, classification, summary),
      ...(sourceSha ? { observedSourceSha: sourceSha } : {}),
      ...(targetSha ? { observedTargetSha: targetSha } : {}),
    }
  }
}
