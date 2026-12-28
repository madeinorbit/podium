/**
 * WHAT A REPOSITORY HAS THAT ITS ORIGIN DOES NOT (POD-9333; docs/design/cloud-sandboxes.md 3.10).
 *
 * One repository is looked at whole: every worktree, every local branch, the stash. "The origin
 * has it" is what this clone knows from its last fetch or push (`refs/remotes`), so a branch with
 * no upstream, a detached HEAD and a repository with no origin need no rule of their own.
 *
 * FILES NOT COMMITTED become one marked commit on top of the worktree's HEAD, made with a copy of
 * the index: the agent's index, files and branches are not touched, and what is staged by force
 * stays in. Its author and dates are fixed, so the same files make the same commit and are not
 * sent twice. What git cannot read, and a repository inside the worktree, are left out BY NAME.
 *
 * THE PACK leans on the commits the origin's default branch has, never on the task's own branch
 * there: that one may be moved or deleted after its merge, and the save must still open in a fresh
 * clone.
 */
import { createHash } from 'node:crypto'
import { copyFile, lstat, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseGitWorktreeList, sameWorktreePath } from '@podium/model'
import type { SavedWork } from '@podium/protocol/daemon'
import { gitPiped } from '../machine-commands/branch-transfer'
import { commitOf, gitStep, lines, mustGit } from './git'

/** One branch, worktree or stash with something in it. */
export interface Captured
  extends Pick<
    SavedWork,
    | 'repoPath'
    | 'origin'
    | 'worktreePath'
    | 'branch'
    | 'tip'
    | 'wip'
    | 'stash'
    | 'commits'
    | 'files'
    | 'mark'
  > {
  readonly leftOut: readonly string[]
  /** Something here is on no origin: it needs a pack. */
  readonly needsPack: boolean
}

export interface RepositoryBases {
  /** The origin's default branch, by name and commit. */
  readonly main?: { readonly branch: string; readonly commit: string }
  readonly hasRemotes: boolean
}

/** The message of the commit that holds files nobody committed. */
export const WIP_MESSAGE =
  'Podium: work in progress\n\nFiles that were not committed when the sandbox stopped. Podium puts them back as they were.'

const exists = async (path: string): Promise<boolean> =>
  (await stat(path).catch(() => undefined)) !== undefined

async function basesOf(repo: string): Promise<RepositoryBases> {
  const refs = lines(await mustGit(repo, ['for-each-ref', '--format=%(refname)', 'refs/remotes']))
  const head = await gitStep(repo, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])
  for (const ref of [
    head.stdout.trim(),
    'refs/remotes/origin/main',
    'refs/remotes/origin/master',
  ]) {
    const commit = ref.startsWith('refs/remotes/') ? await commitOf(repo, ref) : undefined
    if (commit)
      return { hasRemotes: true, main: { branch: ref.split('/').slice(3).join('/'), commit } }
  }
  return { hasRemotes: refs.length > 0 }
}

/** Commits of `revs` that no remote branch has. */
async function countAhead(repo: string, revs: readonly string[]): Promise<number> {
  if (revs.length === 0) return 0
  return Number(await mustGit(repo, ['rev-list', '--count', ...revs, '--not', '--remotes']))
}

interface StatusEntry {
  readonly staged: string
  readonly work: string
  readonly path: string
}

async function statusOf(
  worktree: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ readonly entries: StatusEntry[]; readonly unreadable: string[] }> {
  const read = await gitStep(
    worktree,
    ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all'],
    env ? { env } : {},
  )
  if (!read.ok) throw new Error(`git status: ${read.output.slice(-1000)}`)
  return {
    entries: read.stdout
      .split('\0')
      .filter((entry) => entry.length > 3)
      .map((entry) => ({ staged: entry[0]!, work: entry[1]!, path: entry.slice(3) })),
    unreadable: [...read.stderr.matchAll(/could not open directory '(.+?)'/g)].map((m) => m[1]!),
  }
}

const sizeOf = async (path: string): Promise<number> =>
  (await lstat(path).catch(() => undefined))?.size ?? 0

export interface Snapshot {
  readonly wip?: string
  readonly files: number
  readonly leftOut: readonly string[]
}

/**
 * The files of `worktree` that are not committed, as one commit on `head`. `without`: paths to
 * leave out. `rawMax`: the largest go first until the rest is that small, before git reads them.
 * `worktrees`: the repository's own, each saved by itself.
 */
export async function snapshotFiles(
  worktree: string,
  head: string | null,
  opts: {
    readonly without?: readonly string[]
    readonly rawMax?: number
    readonly worktrees?: readonly string[]
  } = {},
): Promise<Snapshot> {
  const { entries, unreadable } = await statusOf(worktree)
  const leftOut = new Set(unreadable)
  const excluded = new Set(opts.without ?? [])
  for (const name of excluded) leftOut.add(name)
  const own: string[] = []
  for (const { path } of entries) {
    // With every untracked file listed, only a repository inside this one ends in a slash.
    if (!path.endsWith('/')) {
      if (!excluded.has(path)) own.push(path)
      continue
    }
    excluded.add(path.slice(0, -1))
    const nested = join(worktree, path)
    if (!opts.worktrees?.some((own) => sameWorktreePath(own, nested))) leftOut.add(path)
  }
  if (opts.rawMax !== undefined) {
    for (const path of await largestOver(worktree, own, opts.rawMax)) {
      excluded.add(path)
      leftOut.add(path)
      own.splice(own.indexOf(path), 1)
    }
  }
  if (own.length === 0) return { files: 0, leftOut: [...leftOut] }
  const scratch = await mkdtemp(join(tmpdir(), 'podium-save-'))
  try {
    const env = { GIT_INDEX_FILE: join(scratch, 'index') }
    const index = (
      await mustGit(worktree, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])
    ).trim()
    if (await exists(index)) await copyFile(index, env.GIT_INDEX_FILE)
    else await mustGit(worktree, ['read-tree', head ?? '--empty'], { env })
    const literal = [...excluded].map((path) => `:(top,literal)${path}`)
    if (literal.length > 0 && head) {
      // One that is staged leaves the copy, too.
      await gitStep(worktree, ['reset', '--quiet', head, '--', ...literal], { env })
    }
    // A file git cannot read is skipped, and named below.
    await gitStep(
      worktree,
      [
        '-c',
        'advice.addEmbeddedRepo=false',
        'add',
        '--all',
        '--ignore-errors',
        '--',
        ':/',
        ...[...excluded].map((path) => `:(top,exclude,literal)${path}`),
      ],
      { env },
    )
    for (const { work, path } of (await statusOf(worktree, env)).entries) {
      if (work !== ' ' && !(path.endsWith('/') && excluded.has(path.slice(0, -1))))
        leftOut.add(path)
    }
    const tree = (await mustGit(worktree, ['write-tree'], { env })).trim()
    const headTree = head
      ? (await mustGit(worktree, ['rev-parse', `${head}^{tree}`])).trim()
      : undefined
    if (tree === headTree) return { files: 0, leftOut: [...leftOut] }
    const date = head
      ? (await mustGit(worktree, ['show', '--no-patch', '--format=%ct', head])).trim()
      : '0'
    const who = { NAME: 'Podium', EMAIL: 'podium@localhost', DATE: `${date} +0000` }
    const wip = (
      await mustGit(
        worktree,
        [
          '-c',
          'commit.gpgSign=false',
          'commit-tree',
          tree,
          ...(head ? ['-p', head] : []),
          '-m',
          WIP_MESSAGE,
        ],
        {
          env: Object.fromEntries(
            Object.entries(who).flatMap(([key, value]) => [
              [`GIT_AUTHOR_${key}`, value],
              [`GIT_COMMITTER_${key}`, value],
            ]),
          ),
        },
      )
    ).trim()
    const files = own.filter((path) => !leftOut.has(path)).length
    return { wip, files, leftOut: [...leftOut] }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

/** The largest of `paths` that must go for the rest to have at most `max` bytes. */
export async function largestOver(
  worktree: string,
  paths: readonly string[],
  max: number,
): Promise<string[]> {
  const sized = await Promise.all(
    paths.map(async (path) => ({ path, size: await sizeOf(join(worktree, path)) })),
  )
  let total = sized.reduce((sum, { size }) => sum + size, 0)
  const out: string[] = []
  for (const { path, size } of sized.sort((a, b) => b.size - a.size)) {
    if (total <= max) break
    out.push(path)
    total -= size
  }
  return out
}

/** The mark of a save: the same content answers the same one. */
export const markOf = (...parts: readonly (string | null | undefined)[]): string =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 40)

export function marked(work: Omit<Captured, 'mark'>): Captured {
  const { tip, wip, stash, needsPack, leftOut } = work
  return {
    ...work,
    mark: markOf(tip, wip, stash?.join(), needsPack ? 'pack' : 'origin', leftOut.join('\0')),
  }
}

/** An address without the user and password somebody put into it; a path or `git@host:` stays. */
export function withoutLogin(url: string): string {
  return url
    .trim()
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, (whole, scheme: string) =>
      /^https?:/i.test(scheme) ? scheme : whole.replace(/:[^/:@]*@$/, '@'),
    )
}

/** Everything in the repository at `path` that a fresh clone would not have. */
export async function captureRepository(
  path: string,
  opts: { readonly rawMax?: number } = {},
): Promise<{ readonly bases: RepositoryBases; readonly work: Captured[] }> {
  const bases = await basesOf(path)
  const trees = parseGitWorktreeList(await mustGit(path, ['worktree', 'list', '--porcelain', '-z']))
  const repoPath = trees[0]?.path ?? path
  const origin = withoutLogin((await gitStep(repoPath, ['remote', 'get-url', 'origin'])).stdout)
  const from = { repoPath, ...(origin ? { origin } : {}) }
  const work: Captured[] = []
  const seen = new Set<string>()
  for (const tree of trees) {
    const inside = await gitStep(tree.path, ['rev-parse', '--is-inside-work-tree'])
    // A bare repository, or a worktree whose folder is gone: its branch is looked at below.
    if (inside.stdout.trim() !== 'true') continue
    const tip = (await commitOf(tree.path, 'HEAD')) ?? null
    const { wip, files, leftOut } = await snapshotFiles(tree.path, tip, {
      ...opts,
      worktrees: trees.map((other) => other.path),
    })
    const commits = await countAhead(repoPath, tip ? [tip] : [])
    if (tree.branch) seen.add(tree.branch)
    const isMain = sameWorktreePath(tree.path, repoPath) && tree.branch === bases.main?.branch
    const nothing = !wip && commits === 0 && leftOut.length === 0
    // A clone makes this one again by itself.
    if (nothing && (isMain || tip === null)) continue
    work.push(
      marked({
        ...from,
        worktreePath: tree.path,
        ...(tree.branch ? { branch: tree.branch } : {}),
        tip,
        ...(wip ? { wip } : {}),
        commits,
        files,
        leftOut,
        needsPack: Boolean(wip) || commits > 0,
      }),
    )
  }
  const heads = lines(
    await mustGit(repoPath, [
      'for-each-ref',
      '--format=%(objectname) %(refname:short)',
      'refs/heads',
    ]),
  )
  for (const head of heads) {
    const cut = head.indexOf(' ')
    const [tip, branch] = [head.slice(0, cut), head.slice(cut + 1)]
    if (seen.has(branch)) continue
    const commits = await countAhead(repoPath, [tip])
    if (commits === 0) continue
    work.push(marked({ ...from, branch, tip, commits, files: 0, leftOut: [], needsPack: true }))
  }
  const stash = lines((await gitStep(repoPath, ['stash', 'list', '--format=%H'])).stdout).slice(
    0,
    50,
  )
  if (stash.length > 0) {
    work.push(
      marked({
        ...from,
        tip: stash[0] as string,
        stash,
        commits: 0,
        files: 0,
        leftOut: [],
        needsPack: true,
      }),
    )
  }
  return { bases, work }
}

/** The commits a pack of `revs` leans on when it leaves out what `not` has. */
async function boundaryOf(
  repo: string,
  revs: readonly string[],
  not: readonly string[],
): Promise<string[]> {
  if (not.length === 0) return []
  const read = lines(await mustGit(repo, ['rev-list', '--boundary', ...revs, '--not', ...not]))
  return read.filter((line) => line.startsWith('-')).map((line) => line.slice(1))
}

const BASIS_MAX = 64

/** Pack `revs` and what they need into `file`, against `basis`; its size. */
async function pack(
  repo: string,
  revs: readonly string[],
  basis: readonly string[],
  file: string,
  signal?: AbortSignal,
): Promise<number> {
  const packed = await gitPiped(
    repo,
    ['pack-objects', '--revs', ...(basis.length > 0 ? ['--thin'] : []), '--stdout', '-q'],
    {
      stdin: [...revs, ...basis.map((sha) => `^${sha}`), ''].join('\n'),
      stdoutPath: file,
    },
    signal,
  )
  if (!packed.ok) throw new Error(`git pack-objects: ${packed.output.slice(-1000)}`)
  return (await stat(file)).size
}

/**
 * The pack of one entry in `file`, at most `maxBytes`: against the origin's default branch, else
 * against everything the origin has; then without the largest files that are not committed, which
 * are named. `undefined`: its commits alone are too large.
 */
export async function packWork(
  work: Captured,
  bases: RepositoryBases,
  file: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<
  { readonly work: Captured; readonly basis: string[]; readonly sizeBytes: number } | undefined
> {
  const repo = work.repoPath
  const attempt = async (revs: readonly string[]) => {
    const against = [
      ...(bases.main ? [[bases.main.commit]] : []),
      ...(bases.hasRemotes ? [['--remotes']] : []),
    ]
    for (const not of against.length > 0 ? against : [[]]) {
      const basis = await boundaryOf(repo, revs, not)
      if (basis.length > BASIS_MAX) continue
      const sizeBytes = await pack(repo, revs, basis, file, signal)
      if (sizeBytes <= maxBytes) return { basis, sizeBytes }
    }
    return undefined
  }
  const revs = (of: Captured): string[] =>
    of.stash ? [...of.stash] : [of.wip ?? of.tip].filter((sha) => sha !== null)
  const whole = await attempt(revs(work))
  if (whole) return { work, ...whole }
  if (!work.wip || !work.worktreePath) return undefined
  const commits = work.tip ? await attempt([work.tip]) : { sizeBytes: 0 }
  if (!commits) return undefined
  const changed = (
    await mustGit(repo, [
      'diff-tree',
      '-r',
      '-z',
      '--root',
      '--no-commit-id',
      '--name-only',
      '--diff-filter=d',
      ...(work.tip ? [work.tip, work.wip] : [work.wip]),
    ])
  )
    .split('\0')
    .filter(Boolean)
  const without = await largestOver(
    work.worktreePath,
    changed,
    Math.max(0, maxBytes - commits.sizeBytes),
  )
  const trees = parseGitWorktreeList(await mustGit(repo, ['worktree', 'list', '--porcelain', '-z']))
  const { wip, files, leftOut } = await snapshotFiles(work.worktreePath, work.tip, {
    without: [...new Set([...without, ...work.leftOut.filter((name) => !name.endsWith('/'))])],
    worktrees: trees.map((tree) => tree.path),
  })
  const { wip: _before, mark: _mark, ...rest } = work
  const smaller = marked({
    ...rest,
    ...(wip ? { wip } : {}),
    files,
    leftOut: [...new Set([...work.leftOut, ...leftOut])],
    needsPack: Boolean(wip) || work.commits > 0,
  })
  if (!smaller.needsPack) return { work: smaller, basis: [], sizeBytes: 0 }
  const packed = await attempt(revs(smaller))
  return packed ? { work: smaller, ...packed } : undefined
}
