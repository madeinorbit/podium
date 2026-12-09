import { asIssueId, asMachineId, asSessionId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import type { PodiumClientApi } from '../api'
import { MachineQueryError } from '../machine-queries'
import type { CommandDeps } from './context'
import { createFilesCommands } from './files'

function fixture() {
  const read = vi.fn(async () => ({ content: 'read' }))
  const write = vi.fn(async () => ({ hash: 'written' }))
  const ask = vi.fn(async (input: { kind: string }) => ({
    ok: true,
    answer:
      input.kind === 'file.read'
        ? { ok: true, path: '/repo/a', content: 'read' }
        : { ok: true, path: '/repo', entries: [] },
  }))
  const status = vi.fn(async () => 'status')
  const log = vi.fn(async () => 'log')
  const diff = vi.fn(async () => 'diff')
  const commitFiles = vi.fn(async () => 'commit files')
  const commitDiffFile = vi.fn(async () => 'commit diff')
  const api = {
    files: { read: { query: read }, write: { mutate: write } },
    machineQueries: { ask: { query: ask } },
    git: {
      status: { query: status },
      log: { query: log },
      diffFile: { query: diff },
      commitFiles: { query: commitFiles },
      commitDiffFile: { query: commitDiffFile },
    },
  } as unknown as PodiumClientApi
  return {
    commands: createFilesCommands(
      {
        api,
        fileMachine: () => asMachineId('m-file'),
        machineName: () => 'laptop',
      } as unknown as CommandDeps<PodiumClientApi>,
      () => {},
    ),
    read,
    write,
    ask,
    status,
    log,
    diff,
    commitFiles,
    commitDiffFile,
  }
}

describe('file commands ask the scoped machine', () => {
  it('reads session, checkout and immutable artifact scopes without changing the payload', async () => {
    const f = fixture()
    const sessionId = asSessionId('s-file')
    const machineId = asMachineId('m-file')
    const issueId = asIssueId('i-file')
    await f.commands.read({ kind: 'session', sessionId }, 'a.txt')
    await f.commands.read({ kind: 'worktree', machineId, root: '/repo' }, 'b.txt')
    await f.commands.read({ kind: 'artifact', issueId, artifactId: 'artifact' as never }, 'c.txt')
    expect(f.ask.mock.calls).toEqual([
      [{ machineId, kind: 'file.read', request: { sessionId, path: 'a.txt' } }, undefined],
      [{ machineId, kind: 'file.read', request: { root: '/repo', path: 'b.txt' } }, undefined],
    ])
    expect(f.read).toHaveBeenCalledExactlyOnceWith({
      issueId,
      artifactId: 'artifact',
      path: 'c.txt',
    })
  })

  it('keeps the write base hash and rejects an artifact write before making a request', async () => {
    const f = fixture()
    const sessionId = asSessionId('s-file')
    await f.commands.write({
      scope: { kind: 'session', sessionId },
      path: 'a.txt',
      content: 'new',
      baseHash: 'old',
    })
    expect(f.write).toHaveBeenCalledExactlyOnceWith({
      sessionId,
      path: 'a.txt',
      content: 'new',
      baseHash: 'old',
    })
    await expect(
      f.commands.write({
        scope: { kind: 'artifact', issueId: asIssueId('i-file'), artifactId: 'a' as never },
        path: 'a.txt',
        content: 'new',
      }),
    ).rejects.toThrow('artifact snapshots are read-only')
    expect(f.write).toHaveBeenCalledTimes(1)
  })

  it('keeps directory, status, log, working diff and existing commit inspection as queries', async () => {
    const f = fixture()
    const scope = { machineId: asMachineId('m-file'), root: '/repo' }
    await f.commands.list({ ...scope, path: 'src' })
    await f.commands.status(scope)
    await f.commands.log(scope)
    await f.commands.diff({ ...scope, path: 'a.txt' })
    await f.commands.commitFiles({ ...scope, sha: 'abc' })
    await f.commands.commitDiffFile({ ...scope, sha: 'abc', path: 'a.txt' })
    expect(f.ask).toHaveBeenCalledExactlyOnceWith(
      { machineId: scope.machineId, kind: 'file.list', request: { root: scope.root, path: 'src' } },
      undefined,
    )
    expect(f.status).toHaveBeenCalledExactlyOnceWith(scope)
    expect(f.log).toHaveBeenCalledExactlyOnceWith(scope)
    expect(f.diff).toHaveBeenCalledExactlyOnceWith({ ...scope, path: 'a.txt' })
    expect(f.commitFiles).toHaveBeenCalledExactlyOnceWith({ ...scope, sha: 'abc' })
    expect(f.commitDiffFile).toHaveBeenCalledExactlyOnceWith({
      ...scope,
      sha: 'abc',
      path: 'a.txt',
    })
  })

  it('shows machine-offline at once and permits an explicit retry', async () => {
    const f = fixture()
    f.ask.mockResolvedValueOnce({
      ok: false,
      reason: 'machine-offline',
      message: 'offline',
    } as never)
    const scope = { kind: 'worktree', root: '/repo', machineId: asMachineId('m-file') } as const
    const started = performance.now()
    await expect(f.commands.read(scope, 'a.txt')).rejects.toMatchObject({
      reason: 'machine-offline',
      message: 'laptop is offline. Start Podium on it and try again.',
    })
    expect(performance.now() - started).toBeLessThan(200)
    expect(f.ask).toHaveBeenCalledTimes(1)
    await expect(f.commands.read(scope, 'a.txt')).resolves.toMatchObject({ content: 'read' })
    expect(f.ask).toHaveBeenCalledTimes(2)
  })

  it('shows the file limit for result-too-large and reconnects after a broken request', async () => {
    const f = fixture()
    const scope = { kind: 'session', sessionId: asSessionId('s-file') } as const
    f.ask.mockResolvedValueOnce({
      ok: false,
      reason: 'result-too-large',
      message: 'large',
    } as never)
    await expect(f.commands.read(scope, 'a.txt')).rejects.toMatchObject({
      reason: 'result-too-large',
      message: 'File is too large to show (max 2 MiB).',
    })
    f.ask.mockRejectedValueOnce(new TypeError('fetch failed'))
    await expect(f.commands.read(scope, 'a.txt')).rejects.toBeInstanceOf(MachineQueryError)
    f.ask.mockResolvedValueOnce({ ok: false, reason: 'link-lost', message: 'lost' } as never)
    await expect(f.commands.read(scope, 'a.txt')).rejects.toMatchObject({
      reason: 'link-lost',
      message: 'The connection to laptop dropped. Try again.',
    })
    await expect(f.commands.read(scope, 'a.txt')).resolves.toMatchObject({ content: 'read' })
  })

  it('sends the known checkout machine for saves from either client', async () => {
    const f = fixture()
    const machineId = asMachineId('checkout-machine')
    await f.commands.write({
      scope: { kind: 'worktree', machineId, root: '/repo' },
      path: 'notes.md',
      content: 'saved',
      baseHash: 'before',
    })
    expect(f.write).toHaveBeenCalledExactlyOnceWith({
      machineId,
      root: '/repo',
      path: 'notes.md',
      content: 'saved',
      baseHash: 'before',
    })
  })
})
