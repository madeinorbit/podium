/**
 * A READ-ONLY COPY OF ANOTHER SESSION'S WORK FOLDER (POD-658; machine commands POD-8073).
 *
 * The git work of the four `peek.*` machine commands (`./machine-commands/peek.ts`):
 * - {@link listPeekBases}: the commits the CALLER'S repository has for a few ref names, and their
 *   ancestors, so the source can cut a thin bundle the caller can read;
 * - {@link exportWorkspaceSnapshot}: on the SOURCE, a snapshot commit of the work folder (dirty
 *   and untracked files, `.gitignore` respected, through a temporary index), bundled against
 *   the bases the source has, packed with its manifest into one file;
 * - {@link importWorkspaceSnapshot}: on the caller's machine, that file made into a detached
 *   worktree under `.worktrees/.peek/`, named for the caller and the snapshot;
 * - {@link cleanWorkspacePeeks}: removes one caller's peeks.
 *
 * COPY semantics: the source's worktree and any live session in it are untouched (temporary
 * index, no checkout); the only ref made there is deleted before the export returns. On the
 * caller's machine no branch is made or moved; the detached worktree's HEAD keeps the commits.
 *
 * WHOSE PEEK: the folder's name carries the caller's short session id
 * (`<worktreeName>-<caller>-<snapshot 12>`), and the caller's whole id is written in the
 * worktree's own git directory (`podium-peek-caller`), which a clean reads. A peek with no such
 * file was made before peeks had callers; any caller's clean removes it.
 *
 * The callers hold the repository lock (`./git/repo-lock.ts`) around every step that writes.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { RepoId } from '@podium/model'
import {
  WORKSPACE_PEEK_DIR,
  WorkspaceManifest,
  type WorkspaceManifest as WorkspaceManifestType,
} from '@podium/protocol'
import { PEEK_BASES_ANCESTORS, PEEK_BASES_MAX } from '@podium/protocol/daemon'
import { gitWithLockRetry, isGitLocked } from './git/git-lock-retry'
import { type GitRunner, runGit } from './git/run-git'
import { buildSnapshotCommit } from './handoff-package'

/** Peek worktrees land under a dedicated directory so a clean can enumerate exactly what an
 *  import made, nothing else, and so git discovery leaves them out of repository scans (a peek
 *  is not a workspace). */
export const PEEK_DIR = WORKSPACE_PEEK_DIR

/** The file in a peek worktree's own git directory that names its caller. */
export const PEEK_CALLER_FILE = 'podium-peek-caller'

/** A step failed for a reason the command reports by name. */
export class PeekStepError extends Error {
  constructor(
    readonly reason: 'no-common-base' | 'git-locked' | 'export-failed' | 'import-failed',
    message: string,
    readonly lockFile?: string,
  ) {
    super(message)
    this.name = 'PeekStepError'
  }
}

async function must(git: GitRunner, cwd: string, argv: readonly string[]): Promise<string> {
  const res = await git(argv, cwd)
  if (!res.ok) throw new Error(`git ${argv[0]} failed: ${res.output}`)
  return res.stdout.trim()
}

/** A writing git step, tried again on a lock file; a lock that stays is `git-locked`. */
async function write(
  cwd: string,
  argv: readonly string[],
  reason: 'export-failed' | 'import-failed',
  git: GitRunner = runGit,
): Promise<string> {
  const res = await gitWithLockRetry(argv, { cwd, git })
  if (isGitLocked(res)) {
    throw new PeekStepError('git-locked', `a git lock file stayed: ${res.output}`, res.lockFile)
  }
  if (!res.ok) throw new PeekStepError(reason, `git ${argv[0]} failed: ${res.output}`)
  return res.stdout.trim()
}

/** The short form of a caller's session id in a peek folder's name: 8 letters or digits. */
export function callerShortId(callerSessionId: string): string {
  const plain = callerSessionId.replace(/[^A-Za-z0-9]/g, '').toLowerCase()
  return plain.length >= 8
    ? plain.slice(0, 8)
    : createHash('sha256').update(callerSessionId).digest('hex').slice(0, 8)
}

/** Where the peek of `callerSessionId` at `snapshot` lives in `repoPath`. */
export function peekPathFor(input: {
  readonly repoPath: string
  readonly worktreeName: string
  readonly callerSessionId: string
  readonly snapshot: string
}): string {
  const name = `${basename(input.worktreeName)}-${callerShortId(input.callerSessionId)}-${input.snapshot.slice(0, 12)}`
  return join(input.repoPath, PEEK_DIR, name)
}

/** A presence check must never ask the origin for the other machine's unpushed commits.
 * The empty transport list also works on Git versions predating GIT_NO_LAZY_FETCH. */
export const LOCAL_OBJECTS_ONLY = { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' }

/** Of `shas`, the ones that name a commit in the repository at `cwd`, in their order. */
export async function knownCommits(cwd: string, shas: readonly string[]): Promise<string[]> {
  if (shas.length === 0) return []
  const out = await new Promise<string>((resolve, reject) => {
    const child = spawn(
      'git',
      ['-C', cwd, 'cat-file', '--batch-check=%(objectname) %(objecttype)'],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...LOCAL_OBJECTS_ONLY, LC_ALL: 'C', LANG: 'C' },
      },
    )
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve(stdout)
      else reject(new Error(`git cat-file failed: ${stderr.trim()}`))
    })
    child.stdin.end(`${shas.join('\n')}\n`)
  })
  const commits = new Set(
    out
      .split('\n')
      .map((line) => line.trim().split(' '))
      .filter((parts) => parts[1] === 'commit')
      .map((parts) => parts[0] as string),
  )
  return shas.filter((sha) => commits.has(sha))
}

/**
 * The commits the repository at `repoPath` has for `candidates` (ref names; one it does not have
 * is skipped), each with up to {@link PEEK_BASES_ANCESTORS} ancestors, at most
 * {@link PEEK_BASES_MAX} ids: the candidates' own commits first. Reads only.
 */
export async function listPeekBases(
  repoPath: string,
  candidates: readonly string[],
  git: GitRunner = runGit,
): Promise<string[]> {
  const tips: string[] = []
  for (const ref of candidates) {
    const res = await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], repoPath)
    const sha = res.stdout.trim()
    if (res.ok && sha && !tips.includes(sha)) tips.push(sha)
  }
  const have = [...tips]
  for (const tip of tips) {
    if (have.length >= PEEK_BASES_MAX) break
    const res = await git(['rev-list', `--max-count=${PEEK_BASES_ANCESTORS + 1}`, tip], repoPath)
    if (!res.ok) continue
    for (const sha of res.stdout.split('\n').map((line) => line.trim())) {
      if (have.length >= PEEK_BASES_MAX) break
      if (sha && !have.includes(sha)) have.push(sha)
    }
  }
  return have
}

/** A git ref name for an export, whatever its command id holds (a `:` is no ref character). */
const snapshotTag = (exportId: string): string =>
  `peek-${createHash('sha256').update(exportId).digest('hex').slice(0, 24)}`

/**
 * Snapshot the CURRENT working tree at `cwd` (dirty and untracked, `.gitignore` respected) and
 * write a package to `packagePath`: the manifest and, when the caller lacks commits, a thin
 * bundle against the part of `basis` this repository has. The snapshot ref is made and deleted
 * here; nothing else changes in the source's repository but new objects. An empty common part is
 * {@link PeekStepError} `no-common-base`, with nothing written.
 */
export async function exportWorkspaceSnapshot(input: {
  /** The export command's id: the manifest's `fetchId`. */
  readonly exportId: string
  readonly cwd: string
  readonly basis: readonly string[]
  readonly repoId: RepoId
  /** Where the package goes (replaced). */
  readonly packagePath: string
  readonly git?: GitRunner
}): Promise<{ manifest: WorkspaceManifestType; sizeBytes: number }> {
  const git = input.git ?? runGit
  const bases = await knownCommits(input.cwd, input.basis)
  if (bases.length === 0) {
    throw new PeekStepError(
      'no-common-base',
      'no commit is shared between the source and the fetching repositories',
    )
  }
  const snapshot = await buildSnapshotCommit(input.cwd, snapshotTag(input.exportId))
  const packageDir = await mkdtemp(join(tmpdir(), 'podium-peek-export-')).catch(
    async (error: unknown) => {
      await git(['update-ref', '-d', snapshot.handoffRef], input.cwd)
      throw error
    },
  )
  try {
    const branch = (await git(['branch', '--show-current'], input.cwd)).stdout.trim()
    const manifest = WorkspaceManifest.parse({
      format: 1,
      fetchId: input.exportId,
      repoId: input.repoId,
      branch,
      headSha: snapshot.headSha,
      snapshotSha: snapshot.snapshotSha,
      worktreeName: basename(input.cwd),
      bundleBase: bases,
      exportedAt: new Date().toISOString(),
    })
    await writeFile(join(packageDir, 'manifest.json'), JSON.stringify(manifest, null, 2))
    // Bundles record REFS, not raw shas: for a clean tree with unpushed commits the (otherwise
    // unused) snapshot ref points at HEAD so the tip still ships. It is deleted below either way.
    if (!snapshot.snapshotSha) {
      await write(
        input.cwd,
        ['update-ref', snapshot.handoffRef, snapshot.headSha],
        'export-failed',
        git,
      )
    }
    const missing = await must(git, input.cwd, [
      'rev-list',
      '--count',
      snapshot.handoffRef,
      '--not',
      ...bases,
    ])
    if (Number(missing) > 0) {
      const revs = [snapshot.handoffRef, ...bases.map((sha) => `^${sha}`)]
      await must(git, input.cwd, ['bundle', 'create', join(packageDir, 'repo.bundle'), ...revs])
    }
    await rm(input.packagePath, { force: true })
    await runTar(['-czf', input.packagePath, '-C', packageDir, '.'])
    return { manifest, sizeBytes: (await stat(input.packagePath)).size }
  } finally {
    await git(['update-ref', '-d', snapshot.handoffRef], input.cwd)
    await rm(packageDir, { recursive: true, force: true })
  }
}

async function runTar(argv: readonly string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn('tar', [...argv], { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`tar failed: ${stderr.trim()}`)),
    )
  })
}

/** Whether `path` is a worktree of the repository at `repoPath`. */
async function isWorktreeOf(repoPath: string, path: string, git: GitRunner): Promise<boolean> {
  const list = await git(['worktree', 'list', '--porcelain'], repoPath)
  if (!list.ok) return false
  return list.stdout.split('\n\n').some((block) => block.split('\n').includes(`worktree ${path}`))
}

/** The caller a peek worktree's own git directory names; `undefined` for an older peek. */
export async function peekCaller(
  path: string,
  git: GitRunner = runGit,
): Promise<string | undefined> {
  const dir = await git(['rev-parse', '--absolute-git-dir'], path)
  if (!dir.ok) return undefined
  const text = await readFile(join(dir.stdout.trim(), PEEK_CALLER_FILE), 'utf8').catch(
    () => undefined,
  )
  return text?.trim() || undefined
}

async function markCaller(path: string, callerSessionId: string, git: GitRunner): Promise<void> {
  const dir = await must(git, path, ['rev-parse', '--absolute-git-dir'])
  await writeFile(join(dir, PEEK_CALLER_FILE), `${callerSessionId}\n`)
}

/**
 * The caller's peek at `snapshot`, when it is already there: a worktree of the repository at the
 * path the name gives, checked out at the snapshot, marked for this caller.
 */
export async function existingPeek(input: {
  readonly repoPath: string
  readonly worktreeName: string
  readonly callerSessionId: string
  readonly snapshot: string
  readonly git?: GitRunner
}): Promise<string | undefined> {
  const git = input.git ?? runGit
  const path = peekPathFor(input)
  if (!(await isWorktreeOf(input.repoPath, path, git))) return undefined
  const head = await git(['rev-parse', 'HEAD'], path)
  if (!head.ok || head.stdout.trim() !== input.snapshot) return undefined
  if ((await peekCaller(path, git)) !== input.callerSessionId) {
    // Made by this command's earlier run, stopped before it was marked.
    await markCaller(path, input.callerSessionId, git)
  }
  return path
}

/**
 * Make the caller's read-only peek from the package at `archivePath`: a detached worktree under
 * `.worktrees/.peek/` at the snapshot commit, which carries the source's dirty and untracked
 * state as tracked content. `bases` must be here first (else `no-common-base`, nothing made);
 * the bundle's objects are fetched into a temporary ref that is deleted again. A peek of this
 * caller at this snapshot already there is the answer. The archive is not deleted here.
 */
export async function importWorkspaceSnapshot(input: {
  readonly archivePath: string
  readonly repoPath: string
  readonly bases: readonly string[]
  readonly snapshot: string
  readonly worktreeName: string
  readonly callerSessionId: string
  readonly git?: GitRunner
}): Promise<{ path: string; existed: boolean }> {
  const git = input.git ?? runGit
  const found = await existingPeek(input)
  if (found !== undefined) return { path: found, existed: true }
  const known = await knownCommits(input.repoPath, input.bases)
  if (known.length !== new Set(input.bases).size) {
    throw new PeekStepError(
      'no-common-base',
      'this repository does not have the commits the snapshot was cut against',
    )
  }
  const unpacked = await mkdtemp(join(tmpdir(), 'podium-peek-import-'))
  const incomingRef = `refs/podium/workspace-incoming/${snapshotTag(`${input.callerSessionId}:${input.snapshot}`)}`
  try {
    await runTar(['-xzf', input.archivePath, '-C', unpacked])
    const manifest = WorkspaceManifest.parse(
      JSON.parse(await readFile(join(unpacked, 'manifest.json'), 'utf8')),
    )
    const tip = manifest.snapshotSha ?? manifest.headSha
    if (tip !== input.snapshot) {
      throw new PeekStepError('import-failed', 'the package holds another snapshot')
    }
    const bundle = join(unpacked, 'repo.bundle')
    const hasBundle = await stat(bundle).then(
      () => true,
      () => false,
    )
    if (hasBundle) {
      await must(git, input.repoPath, ['bundle', 'verify', bundle]).catch((error: unknown) => {
        throw new PeekStepError('import-failed', String(error))
      })
      const heads = await must(git, input.repoPath, ['bundle', 'list-heads', bundle])
      const shipped = heads
        .split('\n')
        .map((line) => line.split(' ')[1])
        .filter(Boolean)
      if (shipped.length > 0) {
        await write(
          input.repoPath,
          ['fetch', '--no-tags', bundle, ...shipped.map((ref) => `+${ref}:${incomingRef}`)],
          'import-failed',
          git,
        )
      }
    }
    const tipKnown = await knownCommits(input.repoPath, [tip])
    if (tipKnown.length === 0) {
      throw new PeekStepError('import-failed', 'the package did not carry the snapshot commit')
    }
    const path = peekPathFor(input)
    if (!(await isWorktreeOf(input.repoPath, path, git))) {
      // A folder an interrupted run left without its worktree goes first.
      await rm(path, { recursive: true, force: true })
      await mkdir(join(input.repoPath, PEEK_DIR), { recursive: true })
      await write(input.repoPath, ['worktree', 'add', '--detach', path, tip], 'import-failed', git)
    }
    await markCaller(path, input.callerSessionId, git)
    return { path, existed: false }
  } finally {
    await git(['update-ref', '-d', incomingRef], input.repoPath)
    await rm(unpacked, { recursive: true, force: true })
  }
}

/** What a clean removed, and the lock file that stopped a removal, if one did. */
export interface PeekCleanOutcome {
  readonly removed: string[]
  /** A removal met a git lock file that stayed; the other peeks were still tried. */
  readonly locked?: { readonly lockFile?: string; readonly path: string }
}

/**
 * Remove the peeks of `callerSessionId` in `repoPath`, and every peek no caller is written in
 * (made before peeks had callers, or a folder an interrupted import left without its worktree).
 * Another caller's peek stays.
 */
export async function cleanWorkspacePeeks(
  repoPath: string,
  callerSessionId: string,
  git: GitRunner = runGit,
): Promise<PeekCleanOutcome> {
  const dir = join(repoPath, PEEK_DIR)
  const entries = (await readdir(dir).catch(() => [] as string[])).sort()
  const removed: string[] = []
  let locked: PeekCleanOutcome['locked']
  for (const entry of entries) {
    const path = join(dir, entry)
    const worktree = await isWorktreeOf(repoPath, path, git)
    const owner = worktree ? await peekCaller(path, git) : undefined
    if (owner !== undefined && owner !== callerSessionId) continue
    if (worktree) {
      const res = await gitWithLockRetry(['worktree', 'remove', '--force', path], {
        cwd: repoPath,
        git,
      })
      if (isGitLocked(res)) {
        locked = { path, ...(res.lockFile ? { lockFile: res.lockFile } : {}) }
        continue
      }
    }
    await rm(path, { recursive: true, force: true }).catch(() => undefined)
    removed.push(path)
  }
  await gitWithLockRetry(['worktree', 'prune'], { cwd: repoPath, git })
  if ((await readdir(dir).catch(() => [] as string[])).length === 0) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
  return { removed, ...(locked ? { locked } : {}) }
}
