import { execFile as execFileCallback } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { devNull, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { asSessionId } from '@podium/model'
import { normalizeSettings } from '@podium/runtime'
import { Ledger } from '@podium/sync'
import { testLedgerWriter } from '@podium/sync/testing'
import { expect, it, vi } from 'vitest'
import { repoOpCommand } from '../../../../daemon/src/repo-op'
import type { SessionStore } from '../../store'
import { applyAfterCommit, spanOpen } from '../../store/executor/executor'
import { withOperation } from '../../store/executor/operation-scope'
import { TEST_MACHINE_ID } from '../../test-support/machine-id'
import { openTestStore } from '../../test-support/open-test-store'
import { logStoreRecords } from '../../test-support/record-writer'
import { sessionReadPorts } from '../../test-support/session-facts'
import { countStatements } from '../../test-support/statement-count'
import { type IssueDeps, IssueService } from './service'
import { issueTestPlumbing } from './service/test-plumbing'

const execFile = promisify(execFileCallback)

it('polls a real worktree without journaling checks, then journals each git change once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'podium-git-state-'))
  let store: SessionStore | undefined
  try {
    const repo = join(root, 'repo')
    const worktree = join(root, 'worktree')
    await mkdir(repo)
    let commitAt = '2026-07-20T10:00:00+00:00'
    const env = () => ({
      ...process.env,
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Podium Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Podium Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
      GIT_AUTHOR_DATE: commitAt,
      GIT_COMMITTER_DATE: commitAt,
    })
    const git = async (cwd: string, ...args: string[]) =>
      await execFile('git', args, { cwd, env: env() })
    await git(repo, 'init', '-b', 'main')
    await writeFile(join(repo, 'file.txt'), 'initial\n')
    await git(repo, 'add', 'file.txt')
    await git(repo, 'commit', '-m', 'Initial commit')
    await git(repo, 'worktree', 'add', '-b', 'issue/git-state', worktree, 'main')

    const db = await openTestStore(':memory:', TEST_MACHINE_ID)
    store = db
    await db.repos.addRepo(repo, TEST_MACHINE_ID)
    let now = '2026-07-20T12:00:00.000Z'
    const ledger = new Ledger({
      repo: db.sync,
      records: await logStoreRecords(db),
      now: () => Date.parse(now),
      transact: async (fn) => await db.transact(fn),
      applyCommit: { spanOpen, onCommit: applyAfterCommit },
    })
    const published = vi.fn()
    ledger.onAppended(published)
    const repoOp = vi.fn<
      (
        op: import('@podium/protocol').RepoOp,
        cwd: string,
        args?: Record<string, string>,
      ) => Promise<{ ok: boolean; output: string }>
    >(async (op, cwd, args) => {
      const command = repoOpCommand(op, args)
      if ('error' in command) throw new Error(command.error)
      try {
        const { stdout } = await execFile(command.bin, command.argv, { cwd, env: env() })
        return { ok: true, output: stdout }
      } catch {
        return { ok: false, output: '' }
      }
    })
    const svc = await IssueService.create({
      resolveMachine: async () => TEST_MACHINE_ID,
      store: db,
      ...sessionReadPorts(() => []),
      getSettings: async () => normalizeSettings({}),
      spawnSession: async () => ({
        sessionId: asSessionId('unused'),
        machine: 'machine-under-test',
      }),
      ...issueTestPlumbing(undefined, { store: db }),
      ledger: testLedgerWriter(ledger),
      readRepo: repoOp,
      now: () => now,
    })
    const { id } = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: repo,
      title: 'Worktree git facts',
      parentBranch: 'main',
      startNow: false,
    })
    const row = await db.issues.getIssue(id)
    if (!row) throw new Error('missing fixture issue')
    await svc.crud.update(svc.reports.store.serverWriter, id, {
      branch: 'issue/git-state',
      worktreePath: worktree,
    })
    await svc.gitWorkflow.refreshGitState(id)
    const initial = (await svc.reports.get(id))?.gitState
    expect(initial).toMatchObject({
      updatedAt: now,
      shared: false,
      branch: 'issue/git-state',
      dirtyFiles: 0,
      ahead: 0,
    })
    // Git versions can spell the same UTC instant with Z or +00:00.
    expect(Date.parse(initial?.lastCommitAt ?? '')).toBe(Date.parse(commitAt))
    let cursor = await ledger.cursor()
    repoOp.mockClear()
    published.mockClear()

    for (const checkedAt of ['2026-07-20T12:05:00.000Z', '2026-07-20T12:10:00.000Z']) {
      now = checkedAt
      // Real ingress supplies the operation lifetime used by exact row loaders.
      // Keep that boundary when measuring this direct service call.
      const counts = await countStatements(db, () =>
        withOperation(() => svc.gitWorkflow.refreshGitState(id)),
      )
      // The database owns the facts now: placement is read around the probe,
      // then the writer revalidates the row and conditionally upserts the facts.
      // Its capture drain finds no change. No in-memory comparison is assumed.
      expect(counts.statements, JSON.stringify([...counts.byQuery])).toBe(5)
      expect(
        [...counts.byQuery].filter(([sql]) => sql.startsWith('insert into "issue_git_states"')),
      ).toEqual([[expect.any(String), 1]])
      expect((await svc.reports.get(id))?.gitState).toEqual(initial)
    }
    expect(repoOp.mock.calls.filter(([op]) => op === 'statusProbe')).toHaveLength(2)
    expect(await ledger.changesSince(cursor)).toEqual([])
    expect(published).not.toHaveBeenCalled()

    await writeFile(join(worktree, 'file.txt'), 'changed\n')
    now = '2026-07-20T12:15:00.000Z'
    await svc.gitWorkflow.refreshGitState(id)
    expect(await ledger.changesSince(cursor)).toEqual([
      expect.objectContaining({
        entity: 'issueGitState',
        id,
        op: 'upsert',
        value: expect.objectContaining({ updatedAt: now, dirtyFiles: 1, ahead: 0 }),
      }),
    ])
    expect(published).toHaveBeenCalledTimes(1)
    cursor = await ledger.cursor()

    commitAt = '2026-07-20T12:16:00+00:00'
    await git(worktree, 'add', 'file.txt')
    await git(worktree, 'commit', '-m', 'Change the git facts')
    now = '2026-07-20T12:20:00.000Z'
    await svc.gitWorkflow.refreshGitState(id)
    expect(await ledger.changesSince(cursor)).toEqual([
      expect.objectContaining({
        entity: 'issueGitState',
        id,
        op: 'upsert',
        value: expect.objectContaining({
          updatedAt: now,
          dirtyFiles: 0,
          ahead: 1,
        }),
      }),
    ])
    expect(Date.parse((await svc.reports.get(id))?.gitState?.lastCommitAt ?? '')).toBe(
      Date.parse(commitAt),
    )
    expect(published).toHaveBeenCalledTimes(2)
    cursor = await ledger.cursor()

    now = '2026-07-20T12:25:00.000Z'
    await svc.gitWorkflow.refreshGitState(id)
    expect(await ledger.changesSince(cursor)).toEqual([])
    expect((await svc.reports.get(id))?.gitState?.updatedAt).toBe('2026-07-20T12:20:00.000Z')
  } finally {
    await store?.close()
    await rm(root, { recursive: true, force: true })
  }
})
