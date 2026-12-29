/**
 * The `branch.*` machine commands on the machine (POD-8071), against real repositories: the
 * source's checkout and a target that has nothing, the parent branch, a history ahead of the
 * source, or the commit already. The command file travels through a map, as the server would hold
 * it between the export's write and the import's read. Every chain runs the server's order: tips
 * round 1, export round 1, and on `no-common-base` tips round 2 and export round 2.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BRANCH_TIPS_ANCESTORS,
  type BranchExportCommandBody,
  BranchExportCommandResult,
  BranchExportFailure,
  BranchImportCommandResult,
  BranchTipsCommandResult,
  type BranchTransferFacts,
} from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type BranchTransferDeps, branchTransferKinds } from './branch-transfer'
import type { CommandRunContext, CommandRunOutcome } from './kinds'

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
  const path = realpathSync(mkdtempSync(join(tmpdir(), `branch-${name}-`)))
  roots.push(path)
  return path
}
afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const commit = (repo: string, name: string) => {
  writeFileSync(join(repo, `${name}.txt`), `${name}\n`)
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', name)
  return git(repo, 'rev-parse', 'HEAD')
}

/** Many empty commits at once (fast): `count` on top of HEAD. */
const commits = (repo: string, prefix: string, count: number) => {
  for (let n = 0; n < count; n++) git(repo, 'commit', '-q', '--allow-empty', '-m', `${prefix}${n}`)
  return git(repo, 'rev-parse', 'HEAD')
}

/** The source: `main` with a base history, and the issue's branch two commits on top of it. */
function source(baseCommits = 3): { repo: string; base: string; tip: string } {
  const repo = join(temp('source'), 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  for (let n = 0; n < baseCommits; n++) commit(repo, `main-${n}`)
  const base = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'checkout', '-q', '-b', 'issue/7-x')
  commit(repo, 'issue-1')
  const tip = commit(repo, 'issue-2')
  git(repo, 'checkout', '-q', 'main')
  return { repo, base, tip }
}

/** A target with `main` only: `--no-local`, since a local clone copies every object. */
const cloneOf = (repo: string, name = 'target') => {
  const path = join(temp(name), 'repo')
  execFileSync('git', ['clone', '-q', '--no-local', '--single-branch', '-b', 'main', repo, path], {
    env: GIT_ENV,
  })
  return path
}

const refsOf = (repo: string) => git(repo, 'for-each-ref', '--format=%(refname) %(objectname)')

type Files = Map<string, Uint8Array>

function context(files: Files, extra: Partial<CommandRunContext> = {}): CommandRunContext {
  return {
    commandId: 'branch:s:1:x',
    partition: 'branchxfer:test',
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
    writeFile: async (name, from) => {
      const bytes = 'path' in from ? new Uint8Array(await readFile(from.path)) : from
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

const facts = (s: { repo: string }, target: string, commitRev: string): BranchTransferFacts => ({
  id: 'sess:1',
  for: 'start',
  sessionId: 'sess',
  issueId: 'iss_1',
  sourceMachineId: 'm-source',
  sourceRepoPath: s.repo,
  targetMachineId: 'm-target',
  targetRepoPath: target,
  commit: commitRev,
  candidates: ['refs/heads/main', 'refs/heads/issue/7-x'],
})

/** The number of objects a pack's header names (thin bases are not in it). */
const packObjects = (bytes: Uint8Array) =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(8)

/** The server's order of legs, round 2 included; what each leg answered. */
async function transfer(
  s: { repo: string },
  target: string,
  commitRev: string,
  deps: BranchTransferDeps = {},
) {
  const kinds = branchTransferKinds({ homeDir: () => temp('home'), ...deps })
  const files: Files = new Map()
  const t = facts(s, target, commitRev)
  // The server asks about the commit itself too when it is an id (`tipsCandidates`).
  const candidates = /^[0-9a-f]{40}$/.test(commitRev) ? [commitRev, ...t.candidates] : t.candidates
  const tips1 = ok(
    await kinds.tips.run({ round: 1, repoPath: target, candidates, transfer: t }, context(files)),
    BranchTipsCommandResult,
  )
  const exportBody = (round: 1 | 2, basis: string[]): BranchExportCommandBody => ({
    round,
    repoPath: s.repo,
    commit: commitRev,
    basis,
    candidates: t.candidates,
    transfer: t,
  })
  let rounds = 1
  let exported = await kinds.export.run(exportBody(1, tips1.have), context(files))
  if (exported.state === 'failed' && exported.reason === 'no-common-base') {
    rounds = 2
    const { tips } = BranchExportFailure.parse(exported.result)
    const tips2 = ok(
      await kinds.tips.run(
        { round: 2, repoPath: target, ask: tips ?? [], transfer: t },
        context(files),
      ),
      BranchTipsCommandResult,
    )
    exported = await kinds.export.run(exportBody(2, tips2.have), context(files))
  }
  const made = ok(exported, BranchExportCommandResult)
  const pack = files.get('bundle')
  const before = refsOf(target)
  const imported = made.empty
    ? undefined
    : ok(
        await kinds.import.run({ repoPath: target, tip: made.tip, transfer: t }, context(files)),
        BranchImportCommandResult,
      )
  return { kinds, files, made, pack, imported, rounds, before, after: refsOf(target), t }
}

describe('branch transfer kinds', () => {
  it('a target with the parent branch gets only the issue commits; no ref moves', async () => {
    const s = source()
    const target = cloneOf(s.repo)
    const r = await transfer(s, target, 'refs/heads/issue/7-x')
    expect(r.rounds).toBe(1)
    expect(r.made).toMatchObject({ tip: s.tip, empty: false })
    expect(r.pack && packObjects(r.pack)).toBeLessThanOrEqual(8)
    expect(r.imported).toEqual({ tip: s.tip })
    expect(git(target, 'cat-file', '-t', s.tip)).toBe('commit')
    // Objects only: every ref of the target is as it was (acceptance 1).
    expect(r.after).toBe(r.before)
    expect(git(target, 'branch', '--list', 'issue/*')).toBe('')
  })

  it('a target that has nothing: round 1 finds no common commit, round 2 sends the whole history', async () => {
    const s = source()
    const target = join(temp('empty'), 'repo')
    mkdirSync(target)
    git(target, 'init', '-q', '-b', 'main')
    commit(target, 'unrelated')
    const r = await transfer(s, target, s.tip)
    expect(r.rounds).toBe(2)
    expect(r.made.empty).toBe(false)
    expect(r.imported?.tip).toBe(s.tip)
    expect(git(target, 'rev-list', '--count', s.tip)).toBe('5')
    expect(r.after).toBe(r.before)
  })

  it('a target ahead of the source by 300 commits: round 2 finds the base, the pack holds only the missing commits (acceptance 5a)', async () => {
    const s = source(40)
    const target = cloneOf(s.repo)
    commits(target, 'ahead-', 300)
    const r = await transfer(s, target, 'refs/heads/issue/7-x')
    // Round 1: the target's tips and 200 ancestors do not reach the base.
    expect(BRANCH_TIPS_ANCESTORS).toBe(200)
    expect(r.rounds).toBe(2)
    expect(r.made.empty).toBe(false)
    // Two commits with a tree and a file each; the base's 40 commits stay home.
    expect(r.pack && packObjects(r.pack)).toBeLessThanOrEqual(8)
    expect(r.imported?.tip).toBe(s.tip)
    expect(r.after).toBe(r.before)
  })

  it('a target that already has the commit: the export is empty and writes no file (acceptance 4)', async () => {
    const s = source()
    const target = cloneOf(s.repo)
    git(target, 'fetch', '-q', s.repo, 'issue/7-x')
    const r = await transfer(s, target, s.tip)
    expect(r.made).toEqual({ tip: s.tip, empty: true })
    expect(r.files.size).toBe(0)
  })

  it('a basis commit the source lacks is dropped; only unknown ones in round 1 are no-common-base', async () => {
    const s = source()
    const target = cloneOf(s.repo)
    const foreign = commit(target, 'only-on-target')
    const kinds = branchTransferKinds({ homeDir: () => temp('home') })
    const files: Files = new Map()
    const t = facts(s, target, s.tip)
    const body = (basis: string[]): BranchExportCommandBody => ({
      round: 1,
      repoPath: s.repo,
      commit: s.tip,
      basis,
      candidates: t.candidates,
      transfer: t,
    })
    const mixed = ok(
      await kinds.export.run(body([foreign, s.base]), context(files)),
      BranchExportCommandResult,
    )
    expect(mixed).toMatchObject({ tip: s.tip, empty: false })
    const none = await kinds.export.run(body([foreign]), context(new Map()))
    expect(none).toMatchObject({ state: 'failed', reason: 'no-common-base' })
    const { tips } = BranchExportFailure.parse((none as { result: unknown }).result)
    expect(tips).toContain(s.tip)
    expect(tips).toContain(s.base)
  })

  it('an import run twice (a daemon restart, a second delivery) ends the same, reading nothing the second time', async () => {
    const s = source()
    const target = cloneOf(s.repo)
    const r = await transfer(s, target, s.tip)
    const again = await r.kinds.import.run(
      { repoPath: target, tip: s.tip, transfer: r.t },
      context(new Map()),
    )
    expect(ok(again, BranchImportCommandResult)).toEqual({ tip: s.tip, existed: true })
  })

  it('an export run again writes the file again; the import reads the second one whole (acceptance 11)', async () => {
    const s = source()
    const target = cloneOf(s.repo)
    const kinds = branchTransferKinds({ homeDir: () => temp('home') })
    const t = facts(s, target, s.tip)
    const body: BranchExportCommandBody = {
      round: 1,
      repoPath: s.repo,
      commit: s.tip,
      basis: [s.base],
      candidates: t.candidates,
      transfer: t,
    }
    const files: Files = new Map()
    // The first run is killed after writing half its bytes.
    files.set('bundle', new Uint8Array([1, 2, 3]))
    ok(await kinds.export.run(body, context(files, { repeated: true })), BranchExportCommandResult)
    ok(
      await kinds.import.run({ repoPath: target, tip: s.tip, transfer: t }, context(files)),
      BranchImportCommandResult,
    )
    expect(git(target, 'cat-file', '-t', s.tip)).toBe('commit')
  })

  it('replays a thin pack when its promisor fails twice and then serves the base blob', async () => {
    const { repo } = source()
    git(repo, 'config', 'uploadpack.allowFilter', 'true')
    git(repo, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
    const content = Array.from({ length: 2048 }, (_, n) => `line ${n}\n`).join('')
    writeFileSync(join(repo, 'large'), content)
    git(repo, 'add', 'large')
    git(repo, 'commit', '-qm', 'base')
    const base = git(repo, 'rev-parse', 'HEAD')
    const root = temp('partial')
    const target = join(root, 'target')
    git(
      root,
      'clone',
      '-q',
      '--no-local',
      '--no-checkout',
      '--single-branch',
      '--filter=blob:none',
      repo,
      target,
    )
    writeFileSync(join(repo, 'large'), `${content}change\n`)
    git(repo, 'commit', '-qam', 'change')
    const tip = git(repo, 'rev-parse', 'HEAD')
    // Count only requests to the promisor, after the clone. The third is a real fetch.
    const serve = join(root, 'serve')
    writeFileSync(
      serve,
      `#!/bin/sh
echo attempt >> "$0.calls"
[ "$(wc -l < "$0.calls")" -ge 3 ] || exit 1
exec git-upload-pack "$@"
`,
      { mode: 0o755 },
    )
    git(target, 'config', 'remote.origin.uploadpack', serve)
    const transfer = facts({ repo }, target, tip)
    const kinds = branchTransferKinds({ homeDir: () => root, retryDelayMs: 1 })
    const files: Files = new Map()
    ok(
      await kinds.export.run(
        {
          repoPath: repo,
          round: 1,
          commit: tip,
          basis: [base],
          candidates: transfer.candidates,
          transfer,
        },
        context(files),
      ),
      BranchExportCommandResult,
    )
    const result = await kinds.import.run({ repoPath: target, tip, transfer }, context(files))
    expect(result).toMatchObject({ state: 'succeeded', result: { tip } })
    expect(await readFile(`${serve}.calls`, 'utf8')).toBe('attempt\nattempt\nattempt\n')
    expect(git(target, 'show', `${tip}:large`)).toBe(`${content}change`)
  })

  it('reports a corrupt pack on the first index-pack attempt', async () => {
    const s = source()
    const target = cloneOf(s.repo)
    const trace = join(temp('trace'), 'git.log')
    vi.stubEnv('GIT_TRACE', trace)
    const result = await branchTransferKinds({ retryDelayMs: 1 }).import.run(
      { repoPath: target, tip: s.tip, transfer: facts(s, target, s.tip) },
      context(new Map([['bundle', Buffer.from('not a pack file')]])),
    )
    expect(result).toMatchObject({ state: 'failed', reason: 'import-failed' })
    expect((await readFile(trace, 'utf8')).match(/built-in: git index-pack/g)).toHaveLength(1)
  })

  it('names its failures: a commit the source lacks, a pack over the limit, a missing repository, a pack without the tip', async () => {
    const s = source()
    const target = cloneOf(s.repo)
    const t = facts(s, target, s.tip)
    const kinds = branchTransferKinds({ homeDir: () => temp('home'), maxBytes: 10 })
    const exportBody = (commitRev: string): BranchExportCommandBody => ({
      round: 1,
      repoPath: s.repo,
      commit: commitRev,
      basis: [s.base],
      candidates: t.candidates,
      transfer: t,
    })
    expect(await kinds.export.run(exportBody('refs/heads/nope'), context(new Map()))).toMatchObject(
      { state: 'failed', reason: 'missing-commit' },
    )
    const files: Files = new Map()
    expect(await kinds.export.run(exportBody(s.tip), context(files))).toMatchObject({
      state: 'failed',
      reason: 'too-large',
    })
    expect(files.size).toBe(0)
    expect(
      await kinds.tips.run(
        { round: 1, repoPath: join(temp('none'), 'missing'), candidates: ['main'], transfer: t },
        context(new Map()),
      ),
    ).toMatchObject({ state: 'failed', reason: 'missing-repository' })
    // A pack of other objects than the tip: the import ends `missing-commit`, no ref moved.
    const other = cloneOf(s.repo, 'other')
    const otherTip = commit(other, 'other')
    const big = branchTransferKinds({ homeDir: () => temp('home') })
    const otherFiles: Files = new Map()
    ok(
      await big.export.run(
        { ...exportBody(otherTip), repoPath: other, basis: [s.base] },
        context(otherFiles),
      ),
      BranchExportCommandResult,
    )
    const before = refsOf(target)
    expect(
      await big.import.run({ repoPath: target, tip: s.tip, transfer: t }, context(otherFiles)),
    ).toMatchObject({ state: 'failed', reason: 'missing-commit' })
    expect(refsOf(target)).toBe(before)
  })

  it('C: each handler ends itself at its own limit (timed-out) after the hand-over', async () => {
    const s = source()
    const target = cloneOf(s.repo)
    const t = facts(s, target, s.tip)
    const limit = new AbortController()
    const kinds = branchTransferKinds({ homeDir: () => temp('home'), limit: () => limit.signal })
    const hang = context(new Map(), {
      writeFile: async (_name, _from, opts) =>
        await new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
          limit.abort()
        }),
    })
    const outcome = await kinds.export.run(
      {
        round: 1,
        repoPath: s.repo,
        commit: s.tip,
        basis: [s.base],
        candidates: t.candidates,
        transfer: t,
      },
      hang,
    )
    expect(outcome).toMatchObject({ state: 'failed', reason: 'timed-out' })
    const read = context(new Map(), {
      readFileTo: async (_name, _path, opts) =>
        await new Promise((_resolve, reject) => {
          if (opts?.signal?.aborted) reject(new Error('aborted'))
          opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        }),
    })
    const late = new AbortController()
    const importing = branchTransferKinds({ homeDir: () => temp('home'), limit: () => late.signal })
    const running = importing.import.run({ repoPath: target, tip: s.tip, transfer: t }, read)
    late.abort()
    expect(await running).toMatchObject({ state: 'failed', reason: 'timed-out' })
  })
})

describe("an agent's own branch (POD-9345)", () => {
  const session = 'sess'
  const branch = 'issue/7-x'
  const exported = async (s: { repo: string; base: string }, extra: object = {}, whole = false) => {
    const files: Files = new Map()
    const kinds = branchTransferKinds({ homeDir: () => temp('home') })
    const outcome = await kinds.export.run(
      {
        round: 2,
        repoPath: s.repo,
        commit: `refs/heads/${branch}`,
        basis: whole ? [] : [s.base],
        candidates: [`refs/heads/${branch}`],
        agentBranch: { sessionId: session, base: s.base, worktreePath: s.repo, ...extra },
      },
      context(files),
    )
    return { files, result: ok(outcome, BranchExportCommandResult) }
  }
  const imported = async (
    target: string,
    tip: string,
    files: Files,
    want: { basis?: string[]; expected?: string } = {},
  ) =>
    await branchTransferKinds().import.run(
      {
        repoPath: target,
        tip,
        agentBranch: { sessionId: session },
        ...(want.basis ? { basis: want.basis } : {}),
        branch: { name: branch, ...(want.expected ? { expected: want.expected } : {}) },
      },
      context(files),
    )

  it('counts its commits and loose files, and sends nothing for a tip the server has', async () => {
    const s = source()
    writeFileSync(join(s.repo, 'loose.txt'), 'x')
    const { result, files } = await exported(s)
    expect(result).toMatchObject({ tip: s.tip, empty: false, commits: 2, uncommitted: 1 })
    expect(files.has('bundle')).toBe(true)
    const again = await exported(s, { knownTip: s.tip })
    expect(again.result).toMatchObject({ tip: s.tip, empty: true, commits: 2 })
    expect(again.files.size).toBe(0)
  })

  it('puts the tip on the branch, moves it on, and names a repository without the base', async () => {
    const s = source()
    const target = cloneOf(s.repo)
    const { files } = await exported(s)
    const head = git(target, 'rev-parse', 'HEAD')
    expect(
      ok(await imported(target, s.tip, files, { basis: [s.base] }), BranchImportCommandResult),
    ).toMatchObject({ tip: s.tip, branch })
    expect(git(target, 'rev-parse', branch)).toBe(s.tip)
    expect(git(target, 'rev-parse', 'HEAD')).toBe(head)

    git(s.repo, 'checkout', '-q', branch)
    const next = commit(s.repo, 'issue-3')
    const more = await exported(s)
    await imported(target, next, more.files, { basis: [s.base] })
    expect(git(target, 'rev-parse', branch)).toBe(next)

    const other = join(temp('other'), 'repo')
    mkdirSync(other)
    git(other, 'init', '-q', '-b', 'main')
    commit(other, 'unrelated')
    expect(await imported(other, next, more.files, { basis: [s.base] })).toEqual({
      state: 'failed',
      reason: 'missing-base',
    })
    const whole = await exported(s, { whole: true }, true)
    await imported(other, next, whole.files)
    expect(git(other, 'rev-parse', branch)).toBe(next)
  })

  it('leaves a branch alone that is checked out or that somebody else moved', async () => {
    const s = source()
    const target = cloneOf(s.repo)
    git(target, 'checkout', '-q', '-b', branch)
    const { files } = await exported(s)
    const first = await imported(target, s.tip, files, { basis: [s.base] })
    expect(ok(first, BranchImportCommandResult).branch).toBe(`${branch}-2`)
    expect(git(target, 'rev-parse', branch)).toBe(s.base)

    // An agent that rewrote its own commits: what Podium put there last may go.
    git(target, 'checkout', '-q', 'main')
    git(target, 'branch', '-f', branch, s.tip)
    git(s.repo, 'checkout', '-q', branch)
    git(s.repo, 'reset', '-q', '--hard', s.base)
    const rewritten = commit(s.repo, 'issue-again')
    const again = await exported(s)
    await imported(target, rewritten, again.files, { basis: [s.base], expected: s.tip })
    expect(git(target, 'rev-parse', branch)).toBe(rewritten)
  })
})
