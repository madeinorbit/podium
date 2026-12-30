/**
 * A SESSION THAT SITS IN A REPOSITORY'S PROJECT FOLDER MOVES (POD-9482): a draft has no worktree
 * and no branch. This file is the git of it; `handoff-package.ts` makes the package around it.
 *
 * WHOSE FILES. In a sandbox only this session uses (`alone`), everything in the folder is its work.
 * Anywhere else the folder is shared: other people's changes, or a secret, may lie there. Then only
 * the files that this conversation wrote with its tools are packed ({@link writtenFilesIn}), and
 * the rest stays and is named. Commits always come along: they are finished work, and the
 * conversation speaks of the code they made.
 *
 * WHAT COUNTS AS WORK: files not committed, and commits of HEAD that neither the origin has (as
 * this clone knows it) nor the target. In a sandbox used alone, also the other local branches with
 * such commits and the stash, because the sandbox goes when its last session left.
 *
 * WHERE IT LANDS. No work: the target's project folder, as it is there. Work: a new worktree under
 * `.worktrees/` on a branch of its own; a stash becomes a branch too, since the stash list is one
 * for the whole repository. On both machines the project folder keeps its branch, HEAD, index and
 * files; a name somebody else uses is left alone and the next free one taken.
 */
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { declaredValue, manifestFor } from '@podium/harness'
import { type HandoffManifestV2, parseGitWorktreeList } from '@podium/model'
import {
  HANDOFF_BRANCHES_MAX,
  HANDOFF_STAYED_NAMES_MAX,
  type HandoffBaseExport,
} from '@podium/protocol/daemon'
import { commitOf, gitStep, lines, mustGit } from './sandbox-work/git'

/** The refs an export makes for its bundle, gone when it returns; the import finds them in it. */
const refsOf = (sessionId: string): string => `refs/podium/handoff-base/${sessionId}`
const NAMES_TRIED = 50

type Brought = NonNullable<HandoffManifestV2['projectFolder']>['branches']

// ---- what the conversation wrote ----------------------------------------------------------------

const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
const PATCHED = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm

/** The files the tools of this conversation wrote, as it named them. */
export function writtenFilesIn(agentKind: string, transcript: string): string[] {
  const manifest = manifestFor(agentKind)
  const grammar = manifest ? declaredValue(manifest.transcript) : undefined
  const toItems = grammar ? declaredValue(grammar.recordToItems) : undefined
  if (!toItems) return []
  const files = new Set<string>()
  for (const line of lines(transcript)) {
    let record: unknown
    try {
      record = JSON.parse(line)
    } catch {
      continue // A line cut short by a crash.
    }
    for (const item of toItems(record)) {
      if (item.role !== 'tool') continue
      if (WRITE_TOOLS.has(item.toolName ?? ''))
        for (const path of item.toolPaths ?? []) files.add(path)
      // A patch can also be a step of a script or a shell command, or rename a file.
      const texts = [
        item.toolInputJson?.replaceAll('\\n', '\n'),
        ...(item.toolExecution?.inputs ?? []).map((input) => input.text),
      ]
      for (const text of texts)
        if (text?.includes('*** '))
          for (const match of text.matchAll(PATCHED)) if (match[1]) files.add(match[1].trim())
    }
  }
  return [...files]
}

/** `paths` as git names them in `root`; those outside it are dropped. */
async function insideOf(root: string, cwd: string, paths: readonly string[]): Promise<Set<string>> {
  const inside = new Set<string>()
  for (const path of paths) {
    const absolute = isAbsolute(path) ? path : resolve(cwd, path)
    // Git names the real folder; the agent may have used a link to it.
    const real = await realpath(dirname(absolute)).then(
      (folder) => join(folder, basename(absolute)),
      () => absolute,
    )
    const name = relative(root, real)
    if (name && name !== '..' && !name.startsWith(`..${sep}`) && !isAbsolute(name))
      inside.add(name.split(sep).join('/'))
  }
  return inside
}

// ---- the source ---------------------------------------------------------------------------------

/** What a project folder has for the target, read without changing anything in it. */
export interface BaseWork {
  readonly headSha: string
  /** The branch the work gets on the target; a folder on a branch of the agent's own keeps it. */
  readonly branch: string
  /** The files that are not committed, as one commit on HEAD. */
  readonly wip: string | null
  readonly branches: Brought
  readonly facts: HandoffBaseExport
}

interface StatusEntry {
  readonly work: string
  readonly path: string
}

async function statusOf(root: string, env: NodeJS.ProcessEnv = {}): Promise<StatusEntry[]> {
  const out = await mustGit(
    root,
    ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all'],
    { env },
  )
  return out
    .split('\0')
    .filter((entry) => entry.length > 3)
    .map((entry) => ({ work: entry[1] ?? ' ', path: entry.slice(3) }))
}

/** `paths` as they lie in `root`, one commit on `head`; the ones git cannot read are answered. */
async function snapshotOf(
  root: string,
  head: string,
  paths: readonly string[],
): Promise<{ readonly wip: string | null; readonly unread: string[] }> {
  if (paths.length === 0) return { wip: null, unread: [] }
  const scratch = await mkdtemp(join(tmpdir(), 'podium-handoff-base-'))
  try {
    const env = { GIT_INDEX_FILE: join(scratch, 'index') }
    const list = join(scratch, 'paths')
    await writeFile(list, `${paths.join('\0')}\0`)
    await mustGit(root, ['read-tree', head], { env })
    // A file git cannot read is skipped, and named below.
    await gitStep(
      root,
      [
        '--literal-pathspecs',
        ...['add', '--all', '--force', '--ignore-errors'],
        ...[`--pathspec-from-file=${list}`, '--pathspec-file-nul'],
      ],
      { env },
    )
    const wanted = new Set(paths)
    const unread = (await statusOf(root, env))
      .filter(({ work, path }) => work !== ' ' && wanted.has(path))
      .map(({ path }) => path)
    const tree = (await mustGit(root, ['write-tree'], { env })).trim()
    if (tree === (await mustGit(root, ['rev-parse', `${head}^{tree}`])).trim())
      return { wip: null, unread }
    const who = { NAME: 'Podium', EMAIL: 'podium@localhost' }
    const commit = ['commit-tree', tree, '-p', head, '-m', 'Podium handoff snapshot']
    const wip = await mustGit(root, ['-c', 'commit.gpgSign=false', ...commit], {
      env: Object.fromEntries(
        Object.entries(who).flatMap(([key, value]) => [
          [`GIT_AUTHOR_${key}`, value],
          [`GIT_COMMITTER_${key}`, value],
        ]),
      ),
    })
    return { wip: wip.trim(), unread }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

/** The origin's default branch, as this clone knows it. */
async function defaultBranch(root: string): Promise<string | undefined> {
  const head = await gitStep(root, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])
  if (head.ok) return head.stdout.trim().split('/').slice(3).join('/')
  for (const name of ['main', 'master'])
    if (await commitOf(root, `refs/remotes/origin/${name}`)) return name
  return undefined
}

/** The local branches but `current`, and the stash as branches, that the target could not get. */
async function otherBranches(
  root: string,
  current: string,
  stashName: string,
  isNew: (sha: string) => Promise<boolean>,
): Promise<Brought> {
  const found: Brought = []
  const heads = await mustGit(root, [
    'for-each-ref',
    '--format=%(objectname) %(refname:lstrip=2)',
    'refs/heads',
  ])
  for (const head of lines(heads)) {
    const cut = head.indexOf(' ')
    const [sha, name] = [head.slice(0, cut), head.slice(cut + 1)]
    if (name !== current && (await isNew(sha))) found.push({ name, sha })
  }
  const stash = lines((await gitStep(root, ['stash', 'list', '--format=%H'])).stdout)
  stash.forEach((sha, n) => {
    found.push({ name: `${stashName}-stash-${n + 1}`, sha })
  })
  if (found.length > HANDOFF_BRANCHES_MAX)
    throw new Error(`more than ${HANDOFF_BRANCHES_MAX} branches with unpushed commits`)
  return found
}

/** Look at the project folder `root` for a session in `cwd`; `basis`: commits the target has. */
export async function readBaseWork(input: {
  readonly root: string
  readonly cwd: string
  readonly want: { readonly branch: string; readonly alone: boolean }
  readonly basis: readonly string[]
  /** The files the conversation wrote; read only for a folder others may use. */
  readonly written: () => Promise<readonly string[]>
}): Promise<BaseWork> {
  const { root, want, basis } = input
  const headSha = (await mustGit(root, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim()
  const current = (
    await gitStep(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  ).stdout.trim()
  const main = await defaultBranch(root)
  const own = current !== '' && main !== undefined && current !== main ? current : undefined
  const isNew = async (sha: string): Promise<boolean> =>
    Number(
      await mustGit(root, ['rev-list', '--count', sha, '--not', '--remotes', ...basis]),
    ) > 0

  const trees = parseGitWorktreeList(
    await mustGit(root, ['worktree', 'list', '--porcelain', '-z']),
  ).map((tree) => resolve(tree.path))
  // With every untracked file listed, only a repository inside this one ends in a slash. Its own
  // worktrees are other tasks'; any other one cannot be packed.
  const changed = (await statusOf(root)).filter(
    ({ path }) => !(path.endsWith('/') && trees.includes(resolve(root, path))),
  )
  const mine = want.alone ? undefined : await insideOf(root, input.cwd, await input.written())
  const pack: string[] = []
  const stayed: string[] = []
  for (const { path } of changed)
    (path.endsWith('/') || mine?.has(path) === false ? stayed : pack).push(path)
  const { wip, unread } = await snapshotOf(root, headSha, pack)
  stayed.push(...unread)

  const work = wip !== null || (await isNew(headSha))
  const branch = want.alone && own ? own : want.branch
  const branches = want.alone ? await otherBranches(root, current, branch, isNew) : []
  return {
    headSha,
    branch,
    wip,
    branches,
    facts: {
      work,
      ...(own ? { branch: own.slice(0, 512) } : {}),
      files: stayed.length,
      names: stayed.slice(0, HANDOFF_STAYED_NAMES_MAX).map((name) => name.slice(0, 1024)),
      branches: branches.map(({ name }) => name),
    },
  }
}

/** Whether the target needs a git bundle, and so a commit in common. */
export const needsBundle = (work: BaseWork): boolean => work.facts.work || work.branches.length > 0

/** Write what the target lacks into `file`. The refs it takes are gone again when it returns. */
export async function bundleBaseWork(
  root: string,
  sessionId: string,
  work: BaseWork,
  basis: readonly string[],
  file: string,
): Promise<void> {
  const under = refsOf(sessionId)
  const refs = new Map<string, string>(
    work.branches.map(({ sha }, n) => [`${under}/branch-${n}`, sha]),
  )
  if (work.facts.work) refs.set(`${under}/head`, work.headSha)
  if (work.wip) refs.set(`${under}/files`, work.wip)
  try {
    for (const [ref, sha] of refs) await mustGit(root, ['update-ref', ref, sha])
    await mustGit(root, [
      ...['bundle', 'create', file],
      ...refs.keys(),
      ...basis.map((sha) => `^${sha}`),
    ])
  } finally {
    for (const ref of refs.keys()) await gitStep(root, ['update-ref', '-d', ref])
  }
}

// ---- the target ---------------------------------------------------------------------------------

/**
 * Put `tip` on the branch `name`, or on the next free name: one that exists and is not in `tip`'s
 * past, or is checked out somewhere, is somebody else's. `folder`: also make its worktree there.
 */
async function placeOnBranch(
  repoPath: string,
  want: { readonly name: string; readonly tip: string; readonly folder?: string },
): Promise<{ readonly branch: string; readonly path?: string }> {
  const { tip } = want
  const checkedOut = new Set(
    parseGitWorktreeList(await mustGit(repoPath, ['worktree', 'list', '--porcelain', '-z'])).map(
      (tree) => tree.branch,
    ),
  )
  for (let n = 1; n <= NAMES_TRIED; n++) {
    const suffix = n === 1 ? '' : `-${n}`
    const branch = `${want.name}${suffix}`
    if (checkedOut.has(branch)) continue
    const path = want.folder === undefined ? undefined : `${want.folder}${suffix}`
    if (path && (await stat(path).catch(() => undefined))) continue
    const ref = `refs/heads/${branch}`
    const now = await commitOf(repoPath, ref)
    if (now && !(await gitStep(repoPath, ['merge-base', '--is-ancestor', now, tip])).ok) continue
    // The old value is part of the write: whoever made or moved it meanwhile wins.
    const old = now ?? '0'.repeat(tip.length)
    const written = await gitStep(repoPath, ['update-ref', ref, tip, old])
    if (!written.ok) {
      if (/no space left|quota exceeded/i.test(written.output)) throw new Error(written.output)
      continue
    }
    if (path === undefined) return { branch }
    try {
      await mkdir(dirname(path), { recursive: true })
      await mustGit(repoPath, ['worktree', 'add', path, branch])
    } catch (error) {
      await removeWorktree(repoPath, path)
      if (now === undefined) await gitStep(repoPath, ['update-ref', '-d', ref, tip])
      throw error
    }
    return { branch, path }
  }
  throw new Error(`no free branch name for ${want.name}`)
}

async function removeWorktree(repoPath: string, path: string): Promise<void> {
  await gitStep(repoPath, ['worktree', 'remove', '--force', path])
  await rm(path, { recursive: true, force: true }).catch(() => undefined)
  await gitStep(repoPath, ['worktree', 'prune'])
}

/** A new worktree of `repoPath` on a branch of its own, with `files` put back not committed. */
export async function placeWork(
  repoPath: string,
  want: {
    readonly branch: string
    readonly tip: string
    readonly files?: string | null
    readonly folder?: string
  },
): Promise<{ readonly worktreeRoot: string; readonly branch: string }> {
  const folder = want.folder ?? join(repoPath, '.worktrees', want.branch.replaceAll('/', '-'))
  const placed = await placeOnBranch(repoPath, { name: want.branch, tip: want.tip, folder })
  const worktreeRoot = placed.path ?? folder
  if (want.files) {
    try {
      await mustGit(worktreeRoot, [
        ...['restore', `--source=${want.files}`, '--worktree', '--', '.'],
      ])
    } catch (error) {
      await removeWorktree(repoPath, worktreeRoot)
      throw error
    }
  }
  return { worktreeRoot, branch: placed.branch }
}

/** Bring what `bundle` holds into `repoPath`, whose project folder is not touched. */
export async function landBaseWork(input: {
  readonly repoPath: string
  readonly sessionId: string
  readonly bundle: string | undefined
  readonly manifest: Pick<HandoffManifestV2, 'branch' | 'headSha' | 'snapshotSha'>
  readonly folder: NonNullable<HandoffManifestV2['projectFolder']>
}): Promise<{ readonly worktreeRoot: string; readonly branch?: string }> {
  const { repoPath, bundle, manifest, folder } = input
  const under = refsOf(input.sessionId)
  if (!folder.work && folder.branches.length === 0) return { worktreeRoot: repoPath }
  if (bundle === undefined) throw new Error('package omitted required git bundle')
  try {
    await mustGit(repoPath, ['bundle', 'verify', bundle])
    await mustGit(repoPath, ['fetch', '--no-tags', bundle, `+${under}/*:${under}/*`])
    for (const sha of [
      ...(folder.work ? [manifest.headSha] : []),
      ...folder.branches.map((branch) => branch.sha),
    ])
      if (!(await commitOf(repoPath, sha))) throw new Error('package omitted required git bundle')
    const placed = folder.work
      ? await placeWork(repoPath, {
          branch: manifest.branch,
          tip: manifest.headSha,
          files: manifest.snapshotSha,
        })
      : { worktreeRoot: repoPath }
    try {
      for (const { name, sha } of folder.branches) await placeOnBranch(repoPath, { name, tip: sha })
    } catch (error) {
      if (folder.work) await removeWorktree(repoPath, placed.worktreeRoot)
      throw error
    }
    return placed
  } finally {
    const refs = await gitStep(repoPath, ['for-each-ref', '--format=%(refname)', under])
    for (const ref of lines(refs.stdout)) await gitStep(repoPath, ['update-ref', '-d', ref])
  }
}
