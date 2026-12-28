import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MachineQueryAnswerMessage } from '@podium/protocol'
import { GIT_READ_ANSWER_BYTES, MACHINE_QUERY_KINDS as K } from '@podium/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { machineQueryKinds } from '../machine-queries/kinds'
import { MachineQueryRunner } from '../machine-queries/runner'
import './git-queries'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
function git(root: string, ...args: string[]) {
  execFileSync('git', ['-C', root, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
}
async function repo() {
  const root = await mkdtemp(join(tmpdir(), 'git-queries-'))
  roots.push(root)
  git(root, 'init', '-q')
  await writeFile(join(root, 'sample.txt'), 'original\n')
  await writeFile(join(root, '.gitignore'), 'ignored\n')
  git(root, 'add', '.')
  git(root, 'commit', '-qm', 'sample')
  return root
}
async function ask(kind: string, request: unknown) {
  const replies: MachineQueryAnswerMessage[] = []
  const runner = new MachineQueryRunner({
    kinds: machineQueryKinds,
    context: () => ({ homeDir: undefined, sessions: {} as never, workerClient: {} as never }),
    send: (frame) => {
      if (frame.type === 'machineQueryAnswer') replies.push(frame)
    },
  })
  try {
    runner.onQuery({ type: 'machineQuery', id: randomUUID(), kind, request, timeoutMs: 35_000 })
    await expect.poll(() => replies.length, { timeout: 15_000 }).toBe(1)
    return replies[0]!
  } finally {
    runner.linkDown()
  }
}

describe('git reads on the daemon', () => {
  it('answers status, history, branches and a working diff through the new kind', async () => {
    const cwd = await repo()
    await writeFile(join(cwd, 'sample.txt'), 'changed\n')
    for (const [op, args, expected] of [
      ['statusProbe', undefined, 'sample.txt'],
      ['logPanel', undefined, 'sample'],
      ['branches', undefined, '*'],
      ['diffFile', { path: 'sample.txt' }, '+changed'],
    ] as const) {
      expect(
        await ask(K.gitRead.kind, { op, cwd, repoRoot: cwd, ...(args ? { args } : {}) }),
      ).toMatchObject({ ok: true, answer: { ok: true, output: expect.stringContaining(expected) } })
    }
  })

  it('answers what a branch changed since it left its parent, and one renamed file', async () => {
    const cwd = await repo()
    git(cwd, 'branch', '-M', 'main')
    await writeFile(join(cwd, 'old.txt'), 'one\ntwo\nthree\nfour\nfive\n')
    git(cwd, 'add', '.')
    git(cwd, 'commit', '-qm', 'old')
    git(cwd, 'checkout', '-qb', 'task')
    git(cwd, 'mv', 'old.txt', 'new.txt')
    await writeFile(join(cwd, 'new.txt'), 'one\ntwo\nthree\nfour\nFIVE\n')
    git(cwd, 'commit', '-qam', 'task')
    // The parent moves on; the task did not remove what it got.
    git(cwd, 'checkout', '-q', 'main')
    await writeFile(join(cwd, 'later.txt'), 'later\n')
    git(cwd, 'add', '.')
    git(cwd, 'commit', '-qm', 'later')
    git(cwd, 'checkout', '-q', 'task')
    // Uncommitted work counts in the checkout, and not in the branch.
    await writeFile(join(cwd, 'sample.txt'), 'original\nmore\n')
    const read = async (op: string, args: Record<string, string>) => {
      const reply = await ask(K.gitRead.kind, { op, cwd, repoRoot: cwd, args })
      return reply as { ok: true; answer: { ok: boolean; output: string } }
    }
    const checkout = (await read('changedFiles', { base: 'main' })).answer.output
    expect(checkout).toContain('1\t1\t\0old.txt\0new.txt\0')
    expect(checkout).toContain('1\t0\tsample.txt\0')
    expect(checkout).not.toContain('later.txt')
    const branch = (await read('changedFiles', { base: 'main', to: 'task' })).answer.output
    expect(branch).toContain('new.txt')
    expect(branch).not.toContain('sample.txt')
    const patch = (
      await read('changesDiff', { base: 'main', path: 'new.txt', oldPath: 'old.txt' })
    ).answer.output
    expect(patch).toContain('rename from old.txt')
    expect(patch).toContain('+FIVE\n')
    expect(patch).not.toContain('sample.txt')
    expect((await read('changesDiff', { base: '--output=x' })).answer.ok).toBe(false)
  })

  it('ranks paths on the machine, caps hits and never returns ignored paths', async () => {
    const cwd = await repo()
    await writeFile(join(cwd, 'ignored'), 'private')
    await writeFile(join(cwd, 'sample-new.txt'), 'new')
    expect(
      await ask(K.fileSearch.kind, { cwd, repoRoot: cwd, query: 'sample', limit: 1 }),
    ).toMatchObject({ ok: true, answer: { paths: ['sample.txt'] } })
    expect(
      await ask(K.fileSearch.kind, { cwd, repoRoot: cwd, query: 'ignored', limit: 10 }),
    ).toMatchObject({ ok: true, answer: { paths: [] } })
  })

  it('refuses a real diff above the answer limit with result-too-large and a sentence', async () => {
    const cwd = await repo()
    await writeFile(join(cwd, 'sample.txt'), `${'x'.repeat(GIT_READ_ANSWER_BYTES)}\n`)
    const answer = await ask(K.gitRead.kind, {
      op: 'diffFile',
      cwd,
      repoRoot: cwd,
      args: { path: 'sample.txt' },
    })
    expect(answer).toMatchObject({
      ok: false,
      reason: 'result-too-large',
      message: expect.stringMatching(/too large/i),
    })
  })
})
