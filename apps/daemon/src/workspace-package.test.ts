import { execFileSync } from 'node:child_process'
import { access, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asAgentIdentityId,
  asIssueId,
  asMachineId,
  asRepoId,
  asSessionId,
  asUserId,
} from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import { BindingStore } from './binding-store'
import {
  cleanWorkspacePeeks,
  exportWorkspaceSnapshot,
  importWorkspaceSnapshot,
  listPeekBases,
} from './workspace-package'

const roots: string[] = []
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
async function repo(name: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), `podium-${name}-`))
  roots.push(path)
  git(path, 'init', '-b', 'main')
  git(path, 'config', 'user.email', 'test@podium.local')
  git(path, 'config', 'user.name', 'Podium Test')
  await writeFile(join(path, 'tracked.txt'), 'base\n')
  git(path, 'add', '.')
  git(path, 'commit', '-m', 'base')
  return path
}
async function home(name: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), `podium-home-${name}-`))
  roots.push(path)
  return path
}
/** Export `source` against what `fetcher` has for main, then import it there for `caller`. */
async function fetchInto(
  source: string,
  fetcher: string,
  scratch: string,
  caller = 'caller-session-one',
) {
  const packagePath = join(scratch, `${caller}.tgz`)
  const exported = await exportWorkspaceSnapshot({
    exportId: `peek:${caller}:source:1:export`,
    cwd: source,
    basis: await listPeekBases(fetcher, ['main', 'origin/main']),
    repoId: asRepoId('repo'),
    packagePath,
  })
  const imported = await importWorkspaceSnapshot({
    archivePath: packagePath,
    repoPath: fetcher,
    bases: exported.manifest.bundleBase,
    snapshot: exported.manifest.snapshotSha ?? exported.manifest.headSha,
    worktreeName: exported.manifest.worktreeName,
    callerSessionId: caller,
  })
  return { exported, imported }
}
afterEach(() => {
  for (const root of roots.splice(0)) execFileSync('rm', ['-rf', root])
})

describe('workspace package', () => {
  it('fetch is non-binding COPY semantics: source stays live and target gets no session row', async () => {
    const source = await repo('ws-non-binding-source')
    const fetcher = await mkdtemp(join(tmpdir(), 'podium-ws-non-binding-fetcher-'))
    roots.push(fetcher)
    execFileSync('git', ['clone', source, fetcher])
    const state = await home('ws-non-binding-state')
    const sourceBindings = await BindingStore.open({ dir: join(state, 'source-bindings') })
    const targetBindings = await BindingStore.open({ dir: join(state, 'target-bindings') })
    const sessionId = asSessionId('workspace-fetch-source-session')
    const spawned = await sourceBindings.transition({
      event: 'spawn',
      transitionId: 'workspace-fetch:spawn',
      sessionId,
      agentKind: 'codex',
      claimantMachineId: asMachineId('source-machine'),
      machineAccess: 'allowed',
      principal: { kind: 'user', userId: asUserId('user:alice') },
      issueId: asIssueId('issue-workspace-fetch'),
      attemptId: 'source-attempt',
      delegation: {
        actor: asAgentIdentityId('source-agent'),
        onBehalfOf: asUserId('user:alice'),
        grantedScope: { kind: 'owned', userId: asUserId('user:alice') },
        parentBindingId: null,
        revision: 1,
      },
    })
    if (spawned.status !== 'applied') throw new Error('source binding setup failed')
    const sourceBefore = JSON.stringify(spawned.binding)

    await fetchInto(source, fetcher, await home('ws-non-binding-scratch'))

    expect(JSON.stringify(await sourceBindings.read(sessionId))).toBe(sourceBefore)
    expect(await targetBindings.read(sessionId)).toBeNull()
  })

  it('fetch materializes unpushed commits + dirty + untracked state, source untouched', async () => {
    const source = await repo('ws-source')
    const fetcher = await mkdtemp(join(tmpdir(), 'podium-ws-fetcher-'))
    roots.push(fetcher)
    execFileSync('git', ['clone', source, fetcher])
    git(source, 'checkout', '-b', 'issue/ws')
    await writeFile(join(source, 'branch.txt'), 'unpushed commit\n')
    git(source, 'add', '.')
    git(source, 'commit', '-m', 'unpushed')
    await writeFile(join(source, 'tracked.txt'), 'dirty\n')
    await writeFile(join(source, 'untracked.txt'), 'untracked\n')
    const sourceStatus = git(source, 'status', '--porcelain')
    const sourceHead = git(source, 'rev-parse', 'HEAD')

    const scratch = await home('ws-scratch')
    const { exported, imported } = await fetchInto(source, fetcher, scratch)
    expect(exported.manifest.branch).toBe('issue/ws')
    expect(exported.manifest.snapshotSha).toBeTruthy()
    // Source is untouched: same HEAD, same dirty status, no leftover refs.
    expect(git(source, 'rev-parse', 'HEAD')).toBe(sourceHead)
    expect(git(source, 'status', '--porcelain')).toBe(sourceStatus)
    expect(git(source, 'for-each-ref', 'refs/podium/')).toBe('')

    expect(imported.path).toContain('.worktrees/.peek/')
    // The folder's name: the source's folder, the caller's short id, the snapshot's first 12.
    expect(imported.path.endsWith(`-callerse-${exported.manifest.snapshotSha?.slice(0, 12)}`)).toBe(
      true,
    )
    expect(await readFile(join(imported.path, 'branch.txt'), 'utf8')).toBe('unpushed commit\n')
    expect(await readFile(join(imported.path, 'tracked.txt'), 'utf8')).toBe('dirty\n')
    expect(await readFile(join(imported.path, 'untracked.txt'), 'utf8')).toBe('untracked\n')
    // Detached peek: no branch created or moved on the fetcher, no leftover refs.
    expect(git(imported.path, 'branch', '--show-current')).toBe('')
    expect(git(fetcher, 'for-each-ref', 'refs/heads/issue/ws')).toBe('')
    expect(git(fetcher, 'for-each-ref', 'refs/podium/')).toBe('')

    const removed = await cleanWorkspacePeeks(fetcher, 'caller-session-one')
    expect(removed).toEqual({ removed: [imported.path] })
    await expect(access(imported.path)).rejects.toThrow()
  })

  it('ships a clean tree with unpushed commits (no snapshot) via the ref bundle', async () => {
    const source = await repo('ws-clean')
    const fetcher = await mkdtemp(join(tmpdir(), 'podium-ws-clean-fetcher-'))
    roots.push(fetcher)
    execFileSync('git', ['clone', source, fetcher])
    git(source, 'checkout', '-b', 'issue/clean')
    await writeFile(join(source, 'commit.txt'), 'committed only\n')
    git(source, 'add', '.')
    git(source, 'commit', '-m', 'clean tip')

    const { exported, imported } = await fetchInto(source, fetcher, await home('ws-clean'))
    expect(exported.manifest.snapshotSha).toBeNull()
    expect(git(source, 'for-each-ref', 'refs/podium/')).toBe('')
    expect(await readFile(join(imported.path, 'commit.txt'), 'utf8')).toBe('committed only\n')
    expect(git(imported.path, 'rev-parse', 'HEAD')).toBe(exported.manifest.headSha)
  })

  it('imports a dirty-only snapshot whose branch tip sits on a shared base', async () => {
    const source = await repo('ws-dirty-only')
    const fetcher = await mkdtemp(join(tmpdir(), 'podium-ws-dirty-fetcher-'))
    roots.push(fetcher)
    execFileSync('git', ['clone', source, fetcher])
    await writeFile(join(source, 'untracked.txt'), 'dirty only\n')

    const { exported, imported } = await fetchInto(source, fetcher, await home('ws-dirty'))
    expect(exported.manifest.snapshotSha).toBeTruthy()
    expect(await readFile(join(imported.path, 'untracked.txt'), 'utf8')).toBe('dirty only\n')
  })

  it('refuses export when no base is shared', async () => {
    const source = await repo('ws-nobase')
    const packagePath = join(await home('ws-nobase'), 'package.tgz')
    await expect(
      exportWorkspaceSnapshot({
        exportId: 'ws-nobase',
        cwd: source,
        basis: ['1234567890abcdef1234567890abcdef12345678'],
        repoId: asRepoId('repo'),
        packagePath,
      }),
    ).rejects.toMatchObject({ reason: 'no-common-base' })
    expect(git(source, 'for-each-ref', 'refs/podium/')).toBe('')
    await expect(access(packagePath)).rejects.toThrow()
  })
})
