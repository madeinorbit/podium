/**
 * MOVING A SESSION TO ANOTHER MACHINE, THIS MACHINE'S LEGS (POD-8072): the machine commands
 * `handoff.prepare`, `handoff.export`, `handoff.import`, `handoff.commit` and `handoff.abort`.
 * The server orders them (its move record, `machine_moves`), each created by the end of the one
 * before; each one makes every check here with this machine's own facts and reports one result.
 * Every binding step's transition id is derived from the move (`handoffTransitionId`), so a leg
 * run again repeats the same transition and the binding store answers `unchanged`.
 *
 * - `handoff.prepare` (the target, reads only): round 1, the commits the repository has for the
 *   candidate refs with their ancestors; round 2, which of the source's tips it has. A target with
 *   almost no disk left says `disk-full` here, before the session is stopped on the source.
 *   Restart: `repeat`.
 * - `handoff.export` (the source): FIRST the part of `basis` this repository has; none is
 *   `no-common-base` with this machine's own tips, and nothing was stopped or claimed (today's
 *   order: the base is agreed before the stop). Then the session's process is stopped and its end
 *   confirmed (`retirement-unconfirmed` otherwise, no claim made), the source claim is made, the
 *   package built against the basis it has and written as the command file `package`. Any
 *   failure after the claim aborts that claim before the answer. Restart: `{ check }`: the claim
 *   exists AND the server acknowledged the whole package (POD-8179's completeness mark) is
 *   `succeeded` with the saved answer; any other state aborts its own claim and is `failed`.
 * - `handoff.import` (the target): reads the package, makes or reclaims the worktree under the
 *   repository's lock, saves its answer, then makes the target claim. Restart: `{ check }`: the
 *   claim exists is `succeeded` with the saved answer; otherwise `failed`.
 * - `handoff.commit` (either side): the claim becomes final. Restart: `repeat`.
 * - `handoff.abort` (either side): the claim is undone, and the worktree the import made; no
 *   claim of this move on this side (never made, or already undone) is `succeeded`
 *   `nothingClaimed`; a side that already committed is `failed` `already-committed`.
 *   Restart: `repeat`.
 *
 * A SESSION IN THE PROJECT FOLDER (POD-9482) has no worktree: `../base-checkout-move.ts` says what
 * is packed. With nothing to pack it needs no commit in common, and the import makes no worktree.
 *
 * Each handler ends itself after its own limit (`timed-out`). A git lock file is never deleted.
 */
import { mkdir, readFile, rm, statfs, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type { SessionArchive, TerminalHostPorts } from '@podium/harness/driver/host'
import { asMachineId, asSessionId, type ResumeRef, type SessionId } from '@podium/model'
import type { HandoffBindingTransfer } from '@podium/protocol'
import {
  HANDOFF_FINISH_LIMIT_MS,
  HANDOFF_PACKAGE_FILE,
  HANDOFF_PACKAGE_LIMIT_MS,
  HANDOFF_PREPARE_LIMIT_MS,
  type HandoffAbortCommandResult,
  HandoffExportCommandBody,
  HandoffExportCommandResult,
  type HandoffExportFailure,
  HandoffFinishCommandBody,
  HandoffImportCommandBody,
  HandoffImportCommandResult,
  HandoffPrepareCommandBody,
  type HandoffPrepareCommandResult,
  handoffTransitionId,
  MACHINE_COMMAND_FILE_MAX_BYTES,
} from '@podium/protocol/daemon'
import { needsBundle, readBaseWork } from '../base-checkout-move'
import type {
  BindingAdoptObservation,
  ReturnAdoptionRefusal,
  SessionBindingRecord,
  SessionBindingTransition,
  SessionBindingTransitionOutcome,
} from '../binding-store'
import { isDiskFull } from '../db'
import { isGitLockFailure } from '../git/git-lock-retry'
import { RepoBusyError, type RepoLockOptions, withRepoLock } from '../git/repo-lock'
import { type GitRunner, runGit } from '../git/run-git'
import {
  bundleStagePath,
  exportHandoffPackage,
  importHandoffPackage,
  type ExportSource,
  resolveExportSource,
  stageDirFor,
} from '../handoff-package'
import { listBranchTips } from '../machine-commands/branch-transfer'
import type {
  CommandCheckOutcome,
  CommandKindDefinition,
  CommandRunContext,
  CommandRunOutcome,
} from '../machine-commands/kinds'
import { bounded } from '../machine-commands/peek'
import { knownCommits } from '../workspace-package'

const ERROR_MAX = 2000
/** Less free space than this and a move does not begin: the smallest one could not end well. */
export const HANDOFF_FREE_BYTES_MIN = 64 * 1024 * 1024

/** What the legs need of this daemon. */
export interface HandoffCommandDeps {
  readonly machineId: string
  /** This machine's home folder: the stage folder and the saved answers are under it. */
  readonly homeDir?: () => string
  /** Stop holding the session and end its process; true once its end is confirmed or none ran. */
  stopSession(sessionId: SessionId, durableLabel: string | undefined): Promise<boolean>
  transition(input: SessionBindingTransition): Promise<SessionBindingTransitionOutcome>
  readBinding(sessionId: SessionId): Promise<SessionBindingRecord | null>
  adoptTransfer(
    binding: SessionBindingRecord,
    input: {
      transferId: string
      fromMachineId: ReturnType<typeof asMachineId>
      toMachineId: ReturnType<typeof asMachineId>
      delegation?: import('@podium/model').SessionDelegation
    },
  ): HandoffBindingTransfer | null
  adoptObservations(input: {
    resume: ResumeRef
    nativeArtifactPath: string
    cwd: string
    worktreePin: string
  }): BindingAdoptObservation[]
  /** Why this machine would refuse the target claim now; undefined when it admits it. */
  targetClaimRefusal(input: SessionBindingTransition): Promise<ReturnAdoptionRefusal | undefined>
  /** The live conversation through the driver, when a handle still exists. */
  exportConversation?(
    sessionId: SessionId,
    expected: { agentKind: string; resume: ResumeRef },
  ): Promise<SessionArchive | undefined>
  /** The agent's real folder inside `root`, when this daemon tracked one. */
  exportCwd?(sessionId: SessionId, root: string): string
  archiveTranscript?: TerminalHostPorts['archiveTranscript']
  /** Whether this daemon can carry the harness's conversation. */
  supportsHarness(agentKind: string): boolean
  refreshCheckouts?(): Promise<unknown>
  /** A signal that aborts after `ms` (a test's clock). */
  readonly limit?: (ms: number) => AbortSignal
  readonly limits?: {
    readonly prepareMs?: number
    readonly packageMs?: number
    readonly finishMs?: number
  }
  readonly maxBytes?: number
  /** The free space of the disk `path` is on; undefined when the system does not say. */
  readonly freeBytes?: (path: string) => Promise<number | undefined>
  readonly lock?: RepoLockOptions
  readonly git?: GitRunner
}

const failed = (reason: string, result?: unknown): CommandRunOutcome => ({
  state: 'failed',
  reason,
  ...(result === undefined ? {} : { result }),
})

const errorText = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, ERROR_MAX)

/** A leg that failed on `error`: a full disk by its name, anything else as `reason`. */
const failure = (reason: string, error: unknown): CommandRunOutcome =>
  failed(isDiskFull(error) ? 'disk-full' : reason, { error: errorText(error) })

const freeBytesOf = async (path: string): Promise<number | undefined> =>
  await statfs(path).then(
    (disk) => disk.bavail * disk.bsize,
    () => undefined,
  )

const applied = (
  outcome: SessionBindingTransitionOutcome,
): outcome is Extract<SessionBindingTransitionOutcome, { status: 'applied' | 'unchanged' }> =>
  outcome.status === 'applied' || outcome.status === 'unchanged'

/** A refused binding step's detail: the store's reason, never a session fact. */
const refusalOf = (outcome: SessionBindingTransitionOutcome): { refusal: string } => ({
  refusal:
    'reason' in outcome && typeof outcome.reason === 'string' ? outcome.reason : outcome.status,
})

/** The answer a leg saves before its claim, read back by its restart check and the abort. */
interface SavedExport {
  readonly kind: 'export'
  readonly result: HandoffExportCommandResult
}
interface SavedImport {
  readonly kind: 'import'
  readonly cwd: string
  readonly worktreeRoot: string
  readonly repoPath: string
  readonly createdWorktree: boolean
  readonly branch?: string
}

/** The folder of saved answers: outside the stage folder, which a sweep empties. */
const movesDir = (home: string): string => join(home, '.podium', 'handoff-moves')
const savedPath = (home: string, moveId: string, leg: 'export' | 'import'): string =>
  join(movesDir(home), `${basename(moveId)}-${leg}.json`)

async function save(home: string, moveId: string, value: SavedExport | SavedImport) {
  await mkdir(movesDir(home), { recursive: true, mode: 0o700 })
  await writeFile(savedPath(home, moveId, value.kind), JSON.stringify(value), { mode: 0o600 })
}

async function readSaved<T extends SavedExport | SavedImport>(
  home: string,
  moveId: string,
  leg: T['kind'],
): Promise<T | undefined> {
  try {
    const value = JSON.parse(await readFile(savedPath(home, moveId, leg), 'utf8')) as T
    return value.kind === leg ? value : undefined
  } catch {
    return undefined
  }
}

const forget = async (home: string, moveId: string, leg: 'export' | 'import') =>
  await rm(savedPath(home, moveId, leg), { force: true })

/** This side's claim of the move, as the binding store holds it, or `undefined`. */
const claimOf = (
  binding: SessionBindingRecord | null,
  moveId: string,
  side: 'source' | 'target',
): SessionBindingRecord['transfer'] | undefined =>
  binding?.transfer?.transferId === moveId && binding.transfer.side === side
    ? binding.transfer
    : undefined

/** The five kinds, with their dependencies. */
export function handoffCommandKinds(deps: HandoffCommandDeps): {
  readonly prepare: CommandKindDefinition<HandoffPrepareCommandBody>
  readonly export: CommandKindDefinition<HandoffExportCommandBody>
  readonly import: CommandKindDefinition<HandoffImportCommandBody>
  readonly commit: CommandKindDefinition<HandoffFinishCommandBody>
  readonly abort: CommandKindDefinition<HandoffFinishCommandBody>
} {
  const home = deps.homeDir ?? (() => process.env.HOME || homedir())
  const limit = deps.limit ?? ((ms: number) => AbortSignal.timeout(ms))
  const git = deps.git ?? runGit
  const maxBytes = deps.maxBytes ?? MACHINE_COMMAND_FILE_MAX_BYTES
  const packageMs = deps.limits?.packageMs ?? HANDOFF_PACKAGE_LIMIT_MS
  const finishMs = deps.limits?.finishMs ?? HANDOFF_FINISH_LIMIT_MS
  const freeBytes = deps.freeBytes ?? freeBytesOf

  const isRepository = async (repoPath: string): Promise<boolean> =>
    (await git(['rev-parse', '--git-dir'], repoPath).catch(() => undefined))?.ok === true

  /** A project folder with nothing to pack: no commit in common is needed. */
  const isClean = async (source: ExportSource, body: HandoffExportCommandBody) => {
    const work = await readBaseWork({
      root: source.worktreeRoot,
      cwd: body.cwd,
      want: { branch: body.branch, alone: body.base?.alone ?? false },
      basis: [],
      // Whether it wrote them itself is read after the stop: files of its own need the base.
      written: async () => [],
    }).catch(() => undefined)
    return work !== undefined && !needsBundle(work)
  }

  /** The folder the agent works in below `source`; never another checkout inside it. */
  const agentFolder = async (source: ExportSource, body: HandoffExportCommandBody) => {
    const cwd = deps.exportCwd?.(asSessionId(body.sessionId), body.cwd) ?? body.cwd
    if (!source.base || cwd === body.cwd) return cwd
    const inside = await resolveExportSource(cwd).catch(() => undefined)
    return inside?.base ? cwd : body.cwd
  }

  /** Undo the source claim an export made, before it answers a failure. */
  const abortExportClaim = async (body: HandoffExportCommandBody): Promise<void> => {
    await deps
      .transition({
        event: 'adopt',
        transitionId: `${handoffTransitionId(body.moveId, 'source', 'claim')}:export-abort`,
        sessionId: body.sessionId,
        machineAccess: 'allowed',
        transferId: body.moveId,
        role: 'source',
        phase: 'abort',
        fromMachineId: asMachineId(deps.machineId),
        toMachineId: asMachineId(body.binding.targetMachineId),
        at: new Date().toISOString(),
      })
      .catch(() => undefined)
  }

  // ---- handoff.prepare -------------------------------------------------------------------------

  const prepare: CommandKindDefinition<HandoffPrepareCommandBody> = {
    schema: HandoffPrepareCommandBody,
    onRestart: 'repeat',
    run: async (body, context) =>
      await bounded(
        context,
        limit(deps.limits?.prepareMs ?? HANDOFF_PREPARE_LIMIT_MS),
        async () => {
          try {
            if (!(await isRepository(body.repoPath))) return failed('missing-repository')
            const free = await freeBytes(body.repoPath)
            if (free !== undefined && free < HANDOFF_FREE_BYTES_MIN) return failed('disk-full')
            const have =
              body.round === 1
                ? await listBranchTips(body.repoPath, body.candidates, git)
                : await knownCommits(body.repoPath, body.ask)
            return { state: 'succeeded', result: { have } satisfies HandoffPrepareCommandResult }
          } catch (error) {
            return failure('prepare-failed', error)
          }
        },
      ),
  }

  // ---- handoff.export --------------------------------------------------------------------------

  const runExport = async (
    body: HandoffExportCommandBody,
    context: CommandRunContext,
    signal: AbortSignal,
  ): Promise<CommandRunOutcome> => {
    const sessionId = asSessionId(body.sessionId)
    if (!deps.supportsHarness(body.agentKind)) return failed('unsupported-harness')
    if (asMachineId(body.binding.targetMachineId) === asMachineId(deps.machineId)) {
      return failed('refused', { refusal: 'same-machine' })
    }
    let source: ExportSource
    try {
      source = await resolveExportSource(body.cwd, body.fallbackCwd)
    } catch (error) {
      return failed('export-failed', { error: errorText(error) } satisfies HandoffExportFailure)
    }
    // THE BASE BEFORE THE STOP: with no commit of the basis here, nothing is stopped or claimed.
    const basis = await knownCommits(source.worktreeRoot, body.basis)
    if (basis.length === 0 && !(source.base && body.base && (await isClean(source, body)))) {
      const tips = await listBranchTips(source.worktreeRoot, body.candidates, git)
      return failed('no-common-base', { tips } satisfies HandoffExportFailure)
    }
    if (signal.aborted) throw new Error('stopped')
    // A claim already made by an earlier run of this leg (a repeat) is the same claim.
    const before = await deps.readBinding(sessionId)
    if (!claimOf(before, body.moveId, 'source')) {
      const ended = await deps.stopSession(sessionId, body.durableLabel).catch(() => false)
      if (!ended) return failed('retirement-unconfirmed')
    }
    const claim = await deps.transition({
      event: 'adopt',
      transitionId: body.binding.transitionId,
      sessionId,
      machineAccess: body.binding.machineAccess,
      transferId: body.moveId,
      role: 'source',
      phase: 'claim',
      fromMachineId: asMachineId(deps.machineId),
      toMachineId: asMachineId(body.binding.targetMachineId),
      at: new Date().toISOString(),
    })
    if (!applied(claim)) return failed('refused', refusalOf(claim))
    try {
      const binding = deps.adoptTransfer(claim.binding, {
        transferId: body.moveId,
        fromMachineId: asMachineId(deps.machineId),
        toMachineId: asMachineId(body.binding.targetMachineId),
        ...(body.binding.delegation ? { delegation: body.binding.delegation } : {}),
      })
      if (!binding || binding.agentKind !== body.agentKind) {
        await abortExportClaim(body)
        return failed('refused', { refusal: 'binding-mismatch' })
      }
      const conversation = await deps.exportConversation?.(sessionId, {
        agentKind: body.agentKind,
        resume: body.resume,
      })
      const made = await exportHandoffPackage({
        sessionId,
        cwd: await agentFolder(source, body),
        ...(body.fallbackCwd ? { fallbackCwd: body.fallbackCwd } : {}),
        agentKind: body.agentKind,
        resume: body.resume,
        branch: body.branch,
        baseShas: basis,
        repoId: body.repoId,
        ...(body.title ? { title: body.title } : {}),
        ...(body.issueId ? { issueId: body.issueId } : {}),
        ...(body.base ? { base: body.base } : {}),
        sourceMachineId: asMachineId(deps.machineId),
        exportedBy: body.binding.exportedBy,
        owner: body.binding.owner,
        visibility: body.binding.visibility,
        homeDir: home(),
        ...(deps.archiveTranscript ? { archiveTranscript: deps.archiveTranscript } : {}),
        ...(conversation ? { conversation } : {}),
      })
      try {
        if (made.sizeBytes > maxBytes) {
          await abortExportClaim(body)
          return failed('package-too-large', {
            sizeBytes: made.sizeBytes,
          } satisfies HandoffExportFailure)
        }
        const result: HandoffExportCommandResult = {
          worktreeName: made.manifest.worktreeName,
          sizeBytes: made.sizeBytes,
          ...(made.base ? { base: made.base } : {}),
          binding,
        }
        // Saved before the upload: a restart check answers it only with the server's mark.
        await save(home(), body.moveId, { kind: 'export', result })
        await context.writeFile(HANDOFF_PACKAGE_FILE, { path: made.stagePath }, { signal })
        return { state: 'succeeded', result }
      } finally {
        await rm(made.stagePath, { force: true })
      }
    } catch (error) {
      await abortExportClaim(body)
      if (signal.aborted) throw error
      return failure('export-failed', error)
    }
  }

  const exportKind: CommandKindDefinition<HandoffExportCommandBody> = {
    schema: HandoffExportCommandBody,
    onRestart: {
      check: async (body, context): Promise<CommandCheckOutcome> => {
        const binding = await deps.readBinding(asSessionId(body.sessionId))
        const claim = claimOf(binding, body.moveId, 'source')
        const saved = await readSaved<SavedExport>(home(), body.moveId, 'export')
        const written = await context.writtenFile(HANDOFF_PACKAGE_FILE)
        if (claim?.phase === 'claimed' && saved && written) {
          const parsed = HandoffExportCommandResult.safeParse(saved.result)
          if (parsed.success) return { state: 'succeeded', result: parsed.data }
        }
        if (claim?.phase === 'claimed') await abortExportClaim(body)
        return failed('export-interrupted')
      },
    },
    run: async (body, context) => {
      // A claim's abort must run even when the limit cut the export: `bounded` drops the work.
      const outcome = await bounded(context, limit(packageMs), async (signal) => {
        try {
          return await runExport(body, context, signal)
        } catch (error) {
          if (signal.aborted) throw error
          return failure('export-failed', error)
        }
      })
      if (outcome.state !== 'succeeded') {
        const binding = await deps.readBinding(asSessionId(body.sessionId)).catch(() => null)
        if (claimOf(binding, body.moveId, 'source')?.phase === 'claimed') {
          await abortExportClaim(body)
        }
      }
      return outcome
    },
    resultSaved: async (body) => await forget(home(), body.moveId, 'export'),
  }

  // ---- handoff.import --------------------------------------------------------------------------

  const removeMadeWorktree = async (saved: SavedImport): Promise<boolean> => {
    if (!saved.createdWorktree) return false
    await withRepoLock(
      saved.repoPath,
      async () => {
        await git(['worktree', 'remove', '--force', saved.worktreeRoot], saved.repoPath).catch(
          () => undefined,
        )
        await rm(saved.worktreeRoot, { recursive: true, force: true }).catch(() => undefined)
        await git(['worktree', 'prune'], saved.repoPath).catch(() => undefined)
      },
      deps.lock,
    )
    return true
  }

  const runImport = async (
    body: HandoffImportCommandBody,
    context: CommandRunContext,
    signal: AbortSignal,
  ): Promise<CommandRunOutcome> => {
    const sessionId = asSessionId(body.sessionId)
    const transfer = body.binding.transfer
    if (transfer.sessionId !== body.sessionId || transfer.transferId !== body.moveId) {
      return failed('refused', { refusal: 'transfer-mismatch' })
    }
    if (asMachineId(transfer.toMachineId) !== asMachineId(deps.machineId)) {
      return failed('refused', { refusal: 'not-the-target' })
    }
    if (body.binding.machineAccess !== 'allowed') {
      return failed('refused', { refusal: body.binding.machineAccess })
    }
    if (!deps.supportsHarness(transfer.agentKind)) return failed('unsupported-harness')
    // A claim already made by an earlier run of this leg answers with what that run saved.
    const binding = await deps.readBinding(sessionId)
    const existing = claimOf(binding, body.moveId, 'target')
    const already = await readSaved<SavedImport>(home(), body.moveId, 'import')
    if (binding && existing && existing.phase !== 'aborted' && already) {
      return {
        state: 'succeeded',
        result: {
          cwd: already.cwd,
          worktreeRoot: already.worktreeRoot,
          ...(already.branch ? { branch: already.branch } : {}),
          observationGeneration: binding.observationGeneration,
        } satisfies HandoffImportCommandResult,
      }
    }
    if (!(await isRepository(body.repoPath))) return failed('missing-repository')
    const claimInput = {
      event: 'adopt' as const,
      transitionId: body.binding.transitionId,
      sessionId,
      machineAccess: body.binding.machineAccess,
      transferId: body.moveId,
      role: 'target' as const,
      phase: 'claim' as const,
      fromMachineId: asMachineId(transfer.fromMachineId),
      toMachineId: asMachineId(transfer.toMachineId),
      at: new Date().toISOString(),
    }
    const adoption = {
      agentKind: transfer.agentKind,
      observationGeneration: transfer.observationGeneration,
      delegation: transfer.delegation,
      serverDelegation: transfer.serverDelegation,
    }
    // A fenced id (handoff history) is refused before any file lands (POD-7534).
    const because = await deps.targetClaimRefusal({
      ...claimInput,
      adoption: { ...adoption, observations: [] },
    })
    if (because) return failed('refused', { refusal: 'claim-not-admitted', because })
    try {
      // The target may never have exported a package: its download needs its own stage folder.
      await mkdir(stageDirFor(home()), { recursive: true, mode: 0o700 })
      await context.readFileTo(HANDOFF_PACKAGE_FILE, bundleStagePath(home(), sessionId), { signal })
    } catch (error) {
      if (signal.aborted) throw error
      return failure('import-failed', error)
    }
    if (signal.aborted) throw new Error('stopped')
    // Every git step of the import changes the repository: under its lock (POD-8176).
    let made: Awaited<ReturnType<typeof importHandoffPackage>>
    try {
      made = await withRepoLock(
        body.repoPath,
        async () =>
          await importHandoffPackage({
            homeDir: home(),
            sessionId,
            repoPath: body.repoPath,
            worktreeName: body.worktreeName,
            occupiedWorktreePaths: body.occupiedWorktreePaths,
          }),
        deps.lock,
      )
    } catch (error) {
      if (error instanceof RepoBusyError) return failed('repo-busy')
      const text = errorText(error)
      if (isGitLockFailure(text)) return failed('git-locked', { error: text })
      return failure('import-failed', error)
    }
    await deps.refreshCheckouts?.().catch(() => undefined)
    const saved: SavedImport = {
      kind: 'import',
      cwd: made.newCwd,
      worktreeRoot: made.worktreeRoot,
      repoPath: body.repoPath,
      createdWorktree: made.createdWorktree,
      ...(made.branch ? { branch: made.branch } : {}),
    }
    if (
      made.manifest.sessionId !== transfer.sessionId ||
      made.manifest.agentKind !== transfer.agentKind
    ) {
      await removeMadeWorktree(saved).catch(() => false)
      return failed('refused', { refusal: 'package-mismatch' })
    }
    // Saved before the claim: the restart check and the abort read it.
    await save(home(), body.moveId, saved)
    const claim = await deps.transition({
      ...claimInput,
      adoption: {
        ...adoption,
        observations: deps.adoptObservations({
          resume: made.manifest.resume,
          nativeArtifactPath: made.nativeArtifactPath,
          cwd: made.newCwd,
          worktreePin: made.worktreeRoot,
        }),
      },
    })
    if (!applied(claim)) {
      await removeMadeWorktree(saved).catch(() => false)
      await forget(home(), body.moveId, 'import')
      return failed('refused', refusalOf(claim))
    }
    return {
      state: 'succeeded',
      result: {
        cwd: made.newCwd,
        worktreeRoot: made.worktreeRoot,
        ...(made.branch ? { branch: made.branch } : {}),
        observationGeneration: claim.binding.observationGeneration,
      } satisfies HandoffImportCommandResult,
    }
  }

  const importKind: CommandKindDefinition<HandoffImportCommandBody> = {
    schema: HandoffImportCommandBody,
    onRestart: {
      check: async (body): Promise<CommandCheckOutcome> => {
        const binding = await deps.readBinding(asSessionId(body.sessionId))
        const claim = claimOf(binding, body.moveId, 'target')
        const saved = await readSaved<SavedImport>(home(), body.moveId, 'import')
        if (binding && claim && claim.phase !== 'aborted' && saved) {
          const result = HandoffImportCommandResult.safeParse({
            cwd: saved.cwd,
            worktreeRoot: saved.worktreeRoot,
            ...(saved.branch ? { branch: saved.branch } : {}),
            observationGeneration: binding.observationGeneration,
          })
          if (result.success) return { state: 'succeeded', result: result.data }
        }
        return failed('import-failed', { error: 'the daemon restarted before the claim' })
      },
    },
    run: async (body, context) =>
      await bounded(context, limit(packageMs), async (signal) => {
        try {
          return await runImport(body, context, signal)
        } catch (error) {
          if (signal.aborted) throw error
          return failure('import-failed', error)
        }
      }),
  }

  // ---- handoff.commit and handoff.abort --------------------------------------------------------

  const finishInput = (body: HandoffFinishCommandBody, phase: 'commit' | 'abort') => ({
    event: 'adopt' as const,
    transitionId: handoffTransitionId(body.moveId, body.role, phase),
    sessionId: asSessionId(body.sessionId),
    machineAccess: 'allowed' as const,
    transferId: body.moveId,
    role: body.role,
    phase,
    fromMachineId: asMachineId(body.fromMachineId),
    toMachineId: asMachineId(body.toMachineId),
    at: new Date().toISOString(),
  })

  const commit: CommandKindDefinition<HandoffFinishCommandBody> = {
    schema: HandoffFinishCommandBody,
    onRestart: 'repeat',
    run: async (body, context) =>
      await bounded(context, limit(finishMs), async () => {
        const outcome = await deps.transition(finishInput(body, 'commit'))
        if (!applied(outcome)) return failed('commit-failed', refusalOf(outcome))
        // A final claim is never undone: its saved answer is not needed any more.
        await forget(home(), body.moveId, body.role === 'target' ? 'import' : 'export')
        return { state: 'succeeded' }
      }),
  }

  const abort: CommandKindDefinition<HandoffFinishCommandBody> = {
    schema: HandoffFinishCommandBody,
    onRestart: 'repeat',
    run: async (body, context) =>
      await bounded(context, limit(finishMs), async () => {
        const sessionId = asSessionId(body.sessionId)
        const claim = claimOf(await deps.readBinding(sessionId), body.moveId, body.role)
        const saved =
          body.role === 'target'
            ? await readSaved<SavedImport>(home(), body.moveId, 'import')
            : undefined
        if (claim?.phase === 'committed') return failed('already-committed')
        let nothingClaimed = true
        if (claim?.phase === 'claimed') {
          const outcome = await deps.transition(finishInput(body, 'abort'))
          if (!applied(outcome)) return failed('abort-failed', refusalOf(outcome))
          nothingClaimed = false
        }
        let worktreeRemoved = false
        if (saved) {
          try {
            worktreeRemoved = await removeMadeWorktree(saved)
          } catch (error) {
            if (error instanceof RepoBusyError) return failed('repo-busy')
            return failed('abort-failed', { error: errorText(error) })
          }
          await forget(home(), body.moveId, 'import')
          // The removed worktree leaves this machine's checkouts at once (POD-8014's report).
          if (worktreeRemoved) await deps.refreshCheckouts?.().catch(() => undefined)
        }
        if (body.role === 'source') await forget(home(), body.moveId, 'export')
        return {
          state: 'succeeded',
          result: {
            nothingClaimed,
            ...(saved ? { worktreeRemoved } : {}),
          } satisfies HandoffAbortCommandResult,
        }
      }),
  }

  return { prepare, export: exportKind, import: importKind, commit, abort }
}
