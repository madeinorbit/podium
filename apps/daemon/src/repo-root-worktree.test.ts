// Is a folder a working tree of the session folder's repository (POD-9028)?
// The daemon's answer to Claude's EnterWorktree ask, against real git.

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { isWorktreeOfSessionRepository } from './repo-root-check'

describe('EnterWorktree into the session repository', () => {
  const root = mkdtempSync(join(tmpdir(), 'tool-asks-'))
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' })
  const repo = join(root, 'repo')
  const other = join(root, 'other')
  mkdirSync(repo)
  mkdirSync(other)
  for (const dir of [repo, other]) {
    git(dir, 'init', '-q')
    git(
      dir,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    )
  }
  git(repo, 'worktree', 'add', '-q', join(repo, '.worktrees', 'wt1'), '-b', 'wt1')
  git(other, 'worktree', 'add', '-q', join(other, '.worktrees', 'wt2'), '-b', 'wt2')
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it('allows a linked worktree of the same repository, also by relative path', async () => {
    expect(await isWorktreeOfSessionRepository(repo, join(repo, '.worktrees', 'wt1'))).toBe(true)
    expect(await isWorktreeOfSessionRepository(repo, '.worktrees/wt1')).toBe(true)
    // From inside a worktree, back to the main checkout.
    expect(await isWorktreeOfSessionRepository(join(repo, '.worktrees', 'wt1'), repo)).toBe(true)
  })

  it('asks for another repository, a subfolder or a missing path', async () => {
    expect(await isWorktreeOfSessionRepository(repo, join(other, '.worktrees', 'wt2'))).toBe(false)
    expect(await isWorktreeOfSessionRepository(repo, join(repo, '.worktrees'))).toBe(false)
    expect(await isWorktreeOfSessionRepository(repo, join(repo, 'nope'))).toBe(false)
  })
})
