/**
 * The `peek.*` machine commands on the machine (POD-8073), against two real repositories: the
 * source's work folder and the caller's clone. The command files travel through a map, as the
 * server would hold them between the export's write and the import's read.
 */
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type PeekBasesCommandBody,
  PeekBasesCommandResult,
  type PeekCleanCommandBody,
  PeekCleanCommandResult,
  type PeekExportCommandBody,
  PeekExportCommandResult,
  type PeekImportCommandBody,
  PeekImportCommandResult,
} from '@podium/protocol/daemon'
import { afterEach, describe, expect, it } from 'vitest'
import { PEEK_CALLER_FILE, PEEK_DIR } from '../workspace-package'
import type { CommandRunContext, CommandRunOutcome } from './kinds'
import { type PeekCommandDeps, peekCommandKinds } from './peek'

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'person@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'person@example.com',
}
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { env: GIT_ENV, encoding: 'utf8' }).trim()

const roots: string[] = []
const temp = (name: string) => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), `peek-${name}-`)))
  roots.push(path)
  return path
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const A = 'aaaaaaaa-1111-4111-8111-111111111111'
const B = 'bbbbbbbb-2222-4222-8222-222222222222'

/** The source repository with five commits on main, and the caller's clone of its first one. */
function machines(): { source: string; caller: string; home: string } {
  const source = join(temp('source'), 'issue-42')
  mkdirSync(source)
  git(source, 'init', '-q', '-b', 'main')
  // The export's snapshot is a commit made by the code under test, with the repository's own
  // identity (the env above reaches only this file's git calls).
  git(source, 'config', 'user.name', 'Test')
  git(source, 'config', 'user.email', 'person@example.com')
  writeFileSync(join(source, 'tracked.txt'), 'base\n')
  git(source, 'add', '.')
  git(source, 'commit', '-q', '-m', 'base')
  const caller = join(temp('caller'), 'repo')
  execFileSync('git', ['clone', '-q', source, caller], { env: GIT_ENV })
  git(caller, 'config', 'user.name', 'Test')
  git(caller, 'config', 'user.email', 'person@example.com')
  for (let n = 1; n <= 5; n++) {
    writeFileSync(join(source, `main-${n}.txt`), `${n}\n`)
    git(source, 'add', '.')
    git(source, 'commit', '-q', '-m', `main ${n}`)
  }
  return { source, caller, home: temp('home') }
}

/** The command files of one fetch, as the server keeps them. */
type Files = Map<string, Uint8Array>

function context(
  commandId: string,
  files: Files,
  extra: Partial<CommandRunContext> = {},
): CommandRunContext {
  return {
    commandId,
    partition: 'peek:test',
    signal: new AbortController().signal,
    repeated: false,
    progress: () => {},
    readFile: async (name) => {
      const bytes = files.get(name)
      if (!bytes) throw new Error('no-such-file')
      return bytes
    },
    readFileTo: async (name, path) => {
      const bytes = files.get(name)
      if (!bytes) throw new Error('no-such-file')
      await writeFile(path, bytes)
      return bytes.byteLength
    },
    writeFile: async (name, source) => {
      const bytes =
        'path' in source ? new Uint8Array(await readFile(source.path)) : (source as Uint8Array)
      files.set(name, bytes)
      return { generation: 1, digest: 'd', size: bytes.byteLength }
    },
    writtenFile: async () => undefined,
    ...extra,
  }
}

const ok = <T>(outcome: CommandRunOutcome, schema: { parse(v: unknown): T }): T => {
  expect(outcome.state).toBe('succeeded')
  return schema.parse((outcome as { result?: unknown }).result)
}

/** The whole fetch: bases on the caller's machine, export on the source, import for `caller`. */
async function fetch(
  m: { source: string; caller: string; home: string },
  callerSessionId: string,
  deps: PeekCommandDeps = {},
) {
  const kinds = peekCommandKinds({ homeDir: () => m.home, ...deps })
  const files: Files = new Map()
  const basesBody: PeekBasesCommandBody = {
    repoPath: m.caller,
    candidates: ['origin/main', 'issue-42'],
  }
  const { have } = ok(await kinds.bases.run(basesBody, context('b', files)), PeekBasesCommandResult)
  const exportBody: PeekExportCommandBody = {
    cwd: m.source,
    repoPath: m.source,
    repoId: 'repo_1',
    candidates: basesBody.candidates,
    basis: have,
  }
  const exported = await kinds.export.run(exportBody, context('peek:x:y:1:export', files))
  if (exported.state !== 'succeeded') return { exported, files, kinds }
  const made = PeekExportCommandResult.parse(exported.result)
  const importBody: PeekImportCommandBody = {
    repoPath: m.caller,
    bases: made.bases,
    snapshot: made.snapshot,
    worktreeName: made.worktreeName,
    callerSessionId,
  }
  const imported = await kinds.import.run(importBody, context('i', files))
  return { exported, made, files, kinds, importBody, imported }
}

const peeks = (caller: string) => readdirSync(join(caller, PEEK_DIR)).sort()
const worktrees = (caller: string) =>
  git(caller, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((line) => line.startsWith('worktree ') && line.includes('.peek'))

describe('peek commands on two real repositories', () => {
  it("1, 9: the caller's main is 5 commits behind; tracked and untracked files arrive, the source is untouched", async () => {
    const m = machines()
    git(m.source, 'checkout', '-q', '-b', 'issue-42')
    writeFileSync(join(m.source, 'work.txt'), 'committed on the branch\n')
    git(m.source, 'add', '.')
    git(m.source, 'commit', '-q', '-m', 'branch work')
    writeFileSync(join(m.source, 'tracked.txt'), 'dirty\n')
    writeFileSync(join(m.source, 'untracked.txt'), 'untracked\n')
    const status = git(m.source, 'status', '--porcelain')
    const head = git(m.source, 'rev-parse', 'HEAD')

    const run = await fetch(m, A)
    expect(run.made).toMatchObject({ branch: 'issue-42', headSha: head, dirty: true })
    const { path } = ok(run.imported as CommandRunOutcome, PeekImportCommandResult)
    expect(readFileSync(join(path, 'work.txt'), 'utf8')).toBe('committed on the branch\n')
    expect(readFileSync(join(path, 'tracked.txt'), 'utf8')).toBe('dirty\n')
    expect(readFileSync(join(path, 'untracked.txt'), 'utf8')).toBe('untracked\n')
    expect(readFileSync(join(path, 'main-5.txt'), 'utf8')).toBe('5\n')
    expect(path).toBe(
      join(m.caller, PEEK_DIR, `issue-42-aaaaaaaa-${run.made?.snapshot.slice(0, 12)}`),
    )
    expect(git(path, 'branch', '--show-current')).toBe('')
    // The source: same head, same changes, no ref left; the stage folder holds no package.
    expect(git(m.source, 'rev-parse', 'HEAD')).toBe(head)
    expect(git(m.source, 'status', '--porcelain')).toBe(status)
    expect(git(m.source, 'for-each-ref', 'refs/podium/')).toBe('')
    const stage = join(m.home, '.podium', 'handoff')
    expect(existsSync(stage) ? readdirSync(stage).filter((f) => f.endsWith('.tgz')) : []).toEqual(
      [],
    )
    // The caller's repository: no branch, no ref of the fetch.
    expect(git(m.caller, 'for-each-ref', 'refs/podium/')).toBe('')
    expect(git(m.caller, 'for-each-ref', 'refs/heads/issue-42')).toBe('')
  })

  it('5: an import delivered twice, and run again after a restart, makes one peek and succeeds', async () => {
    const m = machines()
    writeFileSync(join(m.source, 'untracked.txt'), 'x\n')
    const run = await fetch(m, A)
    const first = ok(run.imported as CommandRunOutcome, PeekImportCommandResult)
    const again = ok(
      await run.kinds.import.run(run.importBody!, context('i', run.files)),
      PeekImportCommandResult,
    )
    expect(again).toEqual({ path: first.path, existed: true })
    // A run that stopped after the worktree was made and before it was marked: the repeat
    // after a daemon restart finds it, marks it, and succeeds.
    const gitDir = git(first.path, 'rev-parse', '--absolute-git-dir')
    rmSync(join(gitDir, PEEK_CALLER_FILE))
    const repeated = ok(
      await run.kinds.import.run(run.importBody!, context('i', run.files, { repeated: true })),
      PeekImportCommandResult,
    )
    expect(repeated.path).toBe(first.path)
    expect(readFileSync(join(gitDir, PEEK_CALLER_FILE), 'utf8').trim()).toBe(A)
    // A restart before the worktree existed: the file is read again (not a local archive).
    git(m.caller, 'worktree', 'remove', '--force', first.path)
    const fresh = ok(
      await run.kinds.import.run(run.importBody!, context('i', run.files, { repeated: true })),
      PeekImportCommandResult,
    )
    expect(fresh).toEqual({ path: first.path, existed: false })
    expect(worktrees(m.caller)).toHaveLength(1)
  })

  it("6, 9a: two callers fetch one snapshot into two folders; A's clean leaves B's and removes an old-named peek", async () => {
    const m = machines()
    writeFileSync(join(m.source, 'untracked.txt'), 'x\n')
    const a = await fetch(m, A)
    const pathA = ok(a.imported as CommandRunOutcome, PeekImportCommandResult).path
    const pathB = ok(
      await a.kinds.import.run({ ...a.importBody!, callerSessionId: B }, context('ib', a.files)),
      PeekImportCommandResult,
    ).path
    expect(pathA).not.toBe(pathB)
    // A peek made before peeks had callers: `<worktreeName>-<snapshot 12>`, no caller file.
    const old = join(m.caller, PEEK_DIR, `issue-42-${a.made!.snapshot.slice(0, 12)}`)
    git(m.caller, 'worktree', 'add', '--detach', old, a.made!.snapshot)
    expect(peeks(m.caller)).toHaveLength(3)

    const body: PeekCleanCommandBody = { repoPath: m.caller, callerSessionId: A }
    const cleaned = ok(await a.kinds.clean.run(body, context('c', a.files)), PeekCleanCommandResult)
    expect([...cleaned.removed].sort()).toEqual([old, pathA].sort())
    expect(existsSync(pathB)).toBe(true)
    expect(worktrees(m.caller)).toEqual([`worktree ${pathB}`])
    // Again: nothing of A's is left; B's stays.
    expect(
      ok(await a.kinds.clean.run(body, context('c2', a.files)), PeekCleanCommandResult).removed,
    ).toEqual([])
    expect(existsSync(pathB)).toBe(true)
  })

  it('9: no commit in common: the export fails no-common-base and writes nothing; an import without its bases makes nothing', async () => {
    const m = machines()
    const stranger = join(temp('stranger'), 'repo')
    mkdirSync(stranger)
    git(stranger, 'init', '-q', '-b', 'main')
    writeFileSync(join(stranger, 'other.txt'), 'other\n')
    git(stranger, 'add', '.')
    git(stranger, 'commit', '-q', '-m', 'unrelated')
    const run = await fetch({ ...m, caller: stranger }, A)
    expect(run.exported).toMatchObject({ state: 'failed', reason: 'no-common-base' })
    expect(run.files.size).toBe(0)
    expect(git(m.source, 'for-each-ref', 'refs/podium/')).toBe('')

    // The import checks its bases itself.
    const good = await fetch(m, A)
    const imported = await good.kinds.import.run(
      { ...good.importBody!, repoPath: stranger, callerSessionId: B },
      context('i2', good.files),
    )
    expect(imported).toMatchObject({ state: 'failed', reason: 'no-common-base' })
    expect(existsSync(join(stranger, PEEK_DIR))).toBe(false)
  })

  it('a package over the largest size fails too-large and writes no file; the stage file is gone', async () => {
    const m = machines()
    writeFileSync(join(m.source, 'untracked.txt'), 'x\n')
    const run = await fetch(m, A, { maxBytes: 10 })
    expect(run.exported).toMatchObject({ state: 'failed', reason: 'too-large' })
    expect(run.files.size).toBe(0)
    expect(
      readdirSync(join(m.home, '.podium', 'handoff')).filter((f) => f.endsWith('.tgz')),
    ).toEqual([])
  })

  it('C: the export ends itself at its own limit (timed-out) when its file write hangs', async () => {
    const m = machines()
    writeFileSync(join(m.source, 'untracked.txt'), 'x\n')
    const limit = new AbortController()
    const kinds = peekCommandKinds({ homeDir: () => m.home, limit: () => limit.signal })
    const files: Files = new Map()
    const { have } = ok(
      await kinds.bases.run({ repoPath: m.caller, candidates: ['main'] }, context('b', files)),
      PeekBasesCommandResult,
    )
    const hang = context('e', files, {
      writeFile: async (_name, _source, opts) =>
        await new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
          setTimeout(() => limit.abort(), 10)
        }),
    })
    const outcome = await kinds.export.run(
      { cwd: m.source, repoPath: m.source, repoId: 'r', candidates: ['main'], basis: have },
      hang,
    )
    expect(outcome).toMatchObject({ state: 'failed', reason: 'timed-out' })
    expect(files.size).toBe(0)
  })

  it('bases answer the candidates and their ancestors, at most the cap, and skip a ref the repository lacks', async () => {
    const m = machines()
    const kinds = peekCommandKinds({ homeDir: () => m.home })
    const { have } = ok(
      await kinds.bases.run(
        { repoPath: m.source, candidates: ['main', 'no-such-branch'] },
        context('b', new Map()),
      ),
      PeekBasesCommandResult,
    )
    expect(have[0]).toBe(git(m.source, 'rev-parse', 'main'))
    expect(have).toHaveLength(6)
  })
})
