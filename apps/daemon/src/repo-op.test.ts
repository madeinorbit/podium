import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { PathIndex, rankPaths } from './path-search'
import { assertSafeRef, repoOpCommand } from './repo-op'
import { localRepoOp } from './repo-op-exec'

describe('logIssueCommits bounds [POD-1085]', () => {
  it('stays unbounded when no bound is given (shared-checkout attribution)', () => {
    expect(repoOpCommand('logIssueCommits', { grep: 'Podium-Issue: POD-98' })).toEqual({
      bin: 'git',
      argv: [
        'log',
        '--reverse',
        '--format=%H',
        '-E',
        '--grep',
        'Podium-Issue: POD-98',
        '-n',
        '50',
        '--',
      ],
    })
  })

  it('bounds by --since and ref when the merge fallback asks', () => {
    // The MISS is the expensive case — `--grep` walks until it finds `-n`
    // matches or exhausts history — and the merge fallback's whole job is
    // asking about issues that may carry no landing at all.
    const cmd = repoOpCommand('logIssueCommits', {
      grep: 'Podium-Issue: POD-900',
      since: '2026-08-13T00:00:00.000Z',
      ref: 'main',
    }) as { argv: string[] }
    expect(cmd.argv).toContain('--since')
    expect(cmd.argv[cmd.argv.indexOf('--since') + 1]).toBe('2026-08-13T00:00:00.000Z')
    // Ref before the `--` terminator, so it reads as a revision and never a path.
    expect(cmd.argv.at(-2)).toBe('main')
    expect(cmd.argv.at(-1)).toBe('--')
  })

  it('refuses a leading-dash ref rather than letting it parse as an option', () => {
    const bad = repoOpCommand('logIssueCommits', {
      grep: 'Podium-Issue: POD-1',
      ref: '--output=/tmp/x',
    }) as { error?: string }
    expect(bad.error).toMatch(/unsafe ref/)
  })
})

describe('repoOpCommand', () => {
  it('builds read ops', () => {
    expect(repoOpCommand('status')).toEqual({
      bin: 'git',
      argv: ['status', '--porcelain=v1', '-b'],
    })
    expect(repoOpCommand('log')).toEqual({ bin: 'git', argv: ['log', '--oneline', '-20'] })
  })
  it('git dock panel ops are lock-free reads [POD-114]', () => {
    expect(repoOpCommand('logPanel')).toEqual({
      bin: 'git',
      argv: ['--no-optional-locks', 'log', '-50', '--format=%h%x09%H%x09%cI%x09%an%x09%s'],
    })
    expect(repoOpCommand('diffFile', { path: 'src/a.ts' })).toEqual({
      bin: 'git',
      argv: ['--no-optional-locks', 'diff', 'HEAD', '--', 'src/a.ts'],
    })
    // A dash path is inert after `--` (pathspec, never an option).
    expect(repoOpCommand('diffFile', { path: '-D' })).toEqual({
      bin: 'git',
      argv: ['--no-optional-locks', 'diff', 'HEAD', '--', '-D'],
    })
    expect(repoOpCommand('diffFile', {})).toEqual({ error: 'missing args' })
  })
  it('unfolds a commit against its first parent, so a merge answers too [POD-1289]', () => {
    // `git show` on a merge prints an EMPTY diff by default: without `-m
    // --first-parent` an unfolded merge row would list no files at all.
    expect(repoOpCommand('commitFiles', { sha: 'abc1234' })).toEqual({
      bin: 'git',
      argv: [
        '--no-optional-locks',
        'show',
        '--format=',
        '--name-status',
        '-M',
        '-m',
        '--first-parent',
        'abc1234',
        '--',
      ],
    })
    expect(repoOpCommand('commitDiffFile', { sha: 'abc1234', path: 'src/a.ts' })).toEqual({
      bin: 'git',
      argv: [
        '--no-optional-locks',
        'show',
        '--format=',
        '-M',
        '-m',
        '--first-parent',
        'abc1234',
        '--',
        'src/a.ts',
      ],
    })
    // `show` has no `--` protecting its REV slot, so the sha is guarded; the
    // path rides after `--` and is inert whatever it starts with.
    expect(repoOpCommand('commitFiles', { sha: '--output=/tmp/x' })).toEqual({
      error: expect.stringMatching(/unsafe sha/) as unknown as string,
    })
    expect(repoOpCommand('commitDiffFile', { sha: 'abc1234', path: '-D' })).toMatchObject({
      argv: expect.arrayContaining(['--', '-D']) as unknown as string[],
    })
    expect(repoOpCommand('commitFiles', {})).toEqual({ error: 'missing args' })
    expect(repoOpCommand('commitDiffFile', { sha: 'abc1234' })).toEqual({ error: 'missing args' })
  })
  it('lists tracked and untracked non-ignored paths NUL-separated for file search', () => {
    // The daemon's `file.search` parses this output by splitting on NUL and
    // runs the identical argv in its own seam test — the two must not drift.
    expect(repoOpCommand('lsFiles')).toEqual({
      bin: 'git',
      argv: ['--no-optional-locks', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    })
  })
  it('reads authoritative worktree metadata and detached reachability without writes', () => {
    expect(repoOpCommand('worktreeList')).toEqual({
      bin: 'git',
      argv: ['worktree', 'list', '--porcelain', '-z'],
    })
    expect(repoOpCommand('revListUnreachableCount', { head: 'abc123' })).toEqual({
      bin: 'git',
      argv: ['rev-list', '--count', 'abc123', '--not', '--glob=refs/*'],
    })
    expect(repoOpCommand('revListUnreachableCount', { head: '--all' })).toEqual({
      error: "unsafe head: must not start with '-' (got '--all')",
    })
  })

  it('excludes the current detached HEAD when counting commits unprotected by refs', () => {
    const repo = mkdtempSync(join(tmpdir(), 'podium-detached-reachability-'))
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo })
      execFileSync('git', ['config', 'user.name', 'Podium Test'], { cwd: repo })
      execFileSync('git', ['config', 'user.email', 'test@podium.invalid'], { cwd: repo })
      execFileSync('git', ['commit', '--allow-empty', '-qm', 'base'], { cwd: repo })
      execFileSync('git', ['checkout', '--detach', '-q'], { cwd: repo })
      execFileSync('git', ['commit', '--allow-empty', '-qm', 'detached'], { cwd: repo })

      const head = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repo,
        encoding: 'utf8',
      }).trim()
      const command = repoOpCommand('revListUnreachableCount', { head })
      if ('error' in command) throw new Error(command.error)
      const count = (): number =>
        Number.parseInt(
          execFileSync(command.bin, command.argv, { cwd: repo, encoding: 'utf8' }).trim(),
          10,
        )

      expect(count()).toBe(1)
      execFileSync('git', ['branch', 'protect-detached', head], { cwd: repo })
      expect(count()).toBe(0)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('cleanup ops: worktreeRemove / branchDelete / isMergedInto (never --force / -D by default)', () => {
    expect(repoOpCommand('worktreeRemove', { path: '/r/.worktrees/issue-1-x' })).toEqual({
      bin: 'git',
      argv: ['worktree', 'remove', '--', '/r/.worktrees/issue-1-x'],
    })
    expect(
      repoOpCommand('worktreeRemove', { path: '/r/.worktrees/issue-1-x', force: '1' }),
    ).toEqual({
      bin: 'git',
      argv: ['worktree', 'remove', '--force', '--', '/r/.worktrees/issue-1-x'],
    })
    expect(repoOpCommand('branchDelete', { branch: 'issue/1-x' })).toEqual({
      bin: 'git',
      argv: ['branch', '-d', '--', 'issue/1-x'],
    })
    expect(repoOpCommand('isMergedInto', { branch: 'issue/1-x', parentBranch: 'main' })).toEqual({
      bin: 'git',
      argv: ['merge-base', '--is-ancestor', '--', 'issue/1-x', 'main'],
    })
  })
  it('reports missing args', () => {
    expect(repoOpCommand('worktreeRemove', {})).toEqual({ error: 'missing args' })
    expect(repoOpCommand('branchDelete', {})).toEqual({ error: 'missing args' })
    expect(repoOpCommand('isMergedInto', { branch: 'issue/1-x' })).toEqual({
      error: 'missing args',
    })
  })

  describe('leading-dash hardening (issue #81)', () => {
    it('assertSafeRef rejects leading-dash values with a readable label', () => {
      expect(assertSafeRef('issue/1-x', 'branch')).toBeNull()
      expect(assertSafeRef('-D', 'branch')).toBe(
        "unsafe branch: must not start with '-' (got '-D')",
      )
      expect(assertSafeRef('--force', 'startPoint')).toBe(
        "unsafe startPoint: must not start with '-' (got '--force')",
      )
    })
    it('--separated ops keep dash values in ref/path slots (spawn-side literal)', () => {
      expect(repoOpCommand('branchDelete', { branch: '-D' })).toEqual({
        bin: 'git',
        argv: ['branch', '-d', '--', '-D'],
      })
      expect(repoOpCommand('isMergedInto', { branch: '-D', parentBranch: 'main' })).toEqual({
        bin: 'git',
        argv: ['merge-base', '--is-ancestor', '--', '-D', 'main'],
      })
      expect(repoOpCommand('worktreeRemove', { path: '--force' })).toEqual({
        bin: 'git',
        argv: ['worktree', 'remove', '--', '--force'],
      })
    })
  })
})

describe('localRepoOp file search against a real checkout [POD-8213]', () => {
  it.each([
    'tracked',
    'untracked',
  ])('preserves the first %s filename through the path index', async (kind) => {
    const repo = mkdtempSync(join(tmpdir(), 'podium-file-search-'))
    const path = '  leading space.ts'
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo })
      writeFileSync(join(repo, path), '')
      if (kind === 'tracked') execFileSync('git', ['add', '--', path], { cwd: repo })

      // Git emits trace diagnostics on stderr; those must not become paths either.
      vi.stubEnv('GIT_TRACE', '1')
      const result = await localRepoOp('lsFiles', repo)
      expect(result.ok).toBe(true)
      const paths = await new PathIndex().paths({ root: repo }, async () => result)
      expect(rankPaths(paths, 'leading space', 50).map((hit) => hit.path)).toEqual([path])
      expect(result.output).toBe(`${path}\0`)
    } finally {
      vi.unstubAllEnvs()
      rmSync(repo, { recursive: true, force: true })
    }
  })
})

describe('repoOpCommand against a real git scratch repo (issue #81)', () => {
  let repo: string
  const git = (argv: string[], cwd = repo): { code: number; out: string } => {
    try {
      const out = execFileSync('git', argv, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      return { code: 0, out }
    } catch (e) {
      const err = e as { status?: number; stderr?: string; stdout?: string }
      return { code: err.status ?? -1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` }
    }
  }
  const run = (cmd: ReturnType<typeof repoOpCommand>): { code: number; out: string } => {
    if ('error' in cmd) throw new Error(`builder refused: ${cmd.error}`)
    return git(cmd.argv)
  }

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'podium-repo-op-'))
    git(['init', '-q', '-b', 'main'])
    git([
      '-c',
      'user.email=t@t',
      '-c',
      'user.name=t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    ])
    git(['branch', 'victim']) // a branch a forced '-D' would try to delete
  })
  afterAll(() => {
    rmSync(repo, { recursive: true, force: true })
  })

  it('branchDelete with branch "-D" does not become a force-delete flag', () => {
    const r = run(repoOpCommand('branchDelete', { branch: '-D' }))
    expect(r.code).not.toBe(0)
    expect(r.out).toMatch(/branch '-D' not found/)
    // the real branch that a parsed -D could have nuked is still there
    expect(git(['show-ref', '--verify', 'refs/heads/victim']).code).toBe(0)
  })
  it('isMergedInto with a dash ref is an object-name error, not an option', () => {
    const r = run(repoOpCommand('isMergedInto', { branch: '--force', parentBranch: 'main' }))
    expect(r.code).not.toBe(0)
    expect(r.out).toMatch(/Not a valid object name/)
  })
  it('happy paths still work through the -- forms', () => {
    expect(
      run(repoOpCommand('isMergedInto', { branch: 'victim', parentBranch: 'main' })).code,
    ).toBe(0)
    expect(run(repoOpCommand('branchDelete', { branch: 'victim' })).code).toBe(0)
    const wt = join(repo, '.worktrees', 'issue-1-x')
    expect(git(['worktree', 'add', '-b', 'issue/1-x', '--', wt, 'main']).code).toBe(0)
    expect(run(repoOpCommand('worktreeRemove', { path: wt })).code).toBe(0)
  })
})
