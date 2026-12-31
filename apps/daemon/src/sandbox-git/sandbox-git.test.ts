/**
 * A SANDBOX'S GIT SET-UP ON DISK, WITH REAL GIT (POD-9341): git itself reads the config the daemon
 * writes and runs the helper it names. The helper here is a script that speaks for `podium
 * git-credential`; `tests/e2e/sandbox-git.e2e.test.ts` runs the real one through a daemon and a server.
 */
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { GitCredentialMessage, GitIdentityMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type CloneSpawn, repoCloneCommand, spawnCloneChild } from '../machine-commands/clone'
import { type CommandRunContext, NO_COMMAND_LINK } from '../machine-commands/kinds'
import { SandboxGitCalls } from './calls'
import { type DonorStep, exportGitCredential, readGitIdentity } from './donor'
import { SandboxGit } from './sandbox-git'

/** Obviously fake. */
const PLANTED = 'ghp_FAKE-planted-daemon-secret-0001'

const open: SandboxGit[] = []
afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  for (const git of open.splice(0)) await git.close()
})

type Identity = Pick<GitIdentityMessage, 'ok' | 'name' | 'email' | 'source'>

async function sandbox(identity: Identity = { ok: false }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sg-')))
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  mkdirSync(home)
  mkdirSync(bin)
  vi.stubEnv('HOME', home)
  // A runner login otherwise takes precedence over the fake helper.
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GH_HOST'])
    vi.stubEnv(key, undefined)
  vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'))
  const script = (name: string, text: string) => {
    const path = join(bin, name)
    writeFileSync(path, `#!/bin/sh\n${text}\n`)
    chmodSync(path, 0o755)
    return path
  }
  // `podium git-credential --socket <s> get` and `… gh-token -- <gh's words>`.
  const podium = script(
    'podium',
    `case "$4" in
get) cat >"${root}/asked"; printf 'username=x-access-token\\npassword=${PLANTED}\\n' ;;
gh-token) echo "$GH_ANSWER" ;;
esac`,
  )
  script('gh', 'echo "host=$GH_HOST token=$GH_TOKEN enterprise=$GH_ENTERPRISE_TOKEN args=$*"')
  let credential: Omit<GitCredentialMessage, 'type' | 'requestId'> = { ok: false, reason: 'None.' }
  const held = { identity }
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` }
  const make = () => {
    const git = new SandboxGit({
      calls: {
        credential: async () => ({
          answer: { type: 'gitCredential', requestId: 'r', ...credential },
        }),
        identity: async () => ({
          answer: { type: 'gitIdentity', requestId: 'r', ...held.identity },
        }),
      },
      folder: join(root, 'state'),
      socketPath: join(root, 'git.sock'),
      podium: [podium],
      env,
    })
    open.push(git)
    return git
  }
  const run = (file: string, args: string[], extra: Record<string, string> = {}, input = '') =>
    execFileSync(file, args, {
      cwd: root,
      env: { ...env, HOME: home, GIT_TERMINAL_PROMPT: '0', ...extra },
      encoding: 'utf8',
      input,
    })
  const post = (body: unknown) =>
    new Promise<{ ok?: boolean; password?: string; reason?: string }>((resolve, reject) => {
      const call = request(
        { socketPath: join(root, 'git.sock'), path: '/credential', method: 'POST' },
        (response) => {
          let text = ''
          response.on('data', (chunk) => {
            text += chunk
          })
          response.on('end', () => resolve(JSON.parse(text)))
        },
      )
      call.on('error', reject)
      call.end(JSON.stringify(body))
    })
  return {
    root,
    home,
    env,
    make,
    run,
    post,
    held,
    answer: (next: typeof credential) => {
      credential = next
    },
  }
}

describe('what git reads', () => {
  it('asks the helper with the whole address, drops a helper that stores, rewrites ssh', async () => {
    const s = await sandbox()
    writeFileSync(join(s.home, '.gitconfig'), '[credential]\n\thelper = store\n')
    await s.make().ensure()
    const filled = s.run(
      'git',
      ['credential', 'fill'],
      {},
      'url=https://github.com/acme/project.git\n\n',
    )
    expect(filled).toContain(`password=${PLANTED}`)
    expect(readFileSync(join(s.root, 'asked'), 'utf8')).toContain('path=acme/project.git')
    s.run('git', ['credential', 'approve'], {}, filled)
    expect(() => readFileSync(join(s.home, '.git-credentials'))).toThrow()

    s.run('git', ['init', '-q', 'repo'])
    s.run('git', ['-C', 'repo', 'remote', 'add', 'origin', 'git@github.com:acme/project.git'])
    expect(s.run('git', ['-C', 'repo', 'remote', 'get-url', 'origin']).trim()).toBe(
      'https://github.com/acme/project.git',
    )
  })

  it('is written once into the user’s config, and holds no login', async () => {
    const s = await sandbox()
    const git = s.make()
    await git.ensure()
    await git.close()
    await s.make().ensure()
    const own = readFileSync(join(s.home, '.gitconfig'), 'utf8')
    expect(own.match(/path = /g)).toHaveLength(1)
    expect(own + readFileSync(git.configPath, 'utf8')).not.toContain(PLANTED)
  })

  it('makes commits the member’s; an account’s name never replaces their git identity', async () => {
    const s = await sandbox({
      ok: true,
      name: 'Alice "A" Example',
      email: 'alice@example.com',
      source: 'machine',
    })
    const git = s.make()
    await git.ensure()
    await git.learnIdentity()
    const who = () => s.run('git', ['config', '--get', 'user.name']).trim()
    expect(who()).toBe('Alice "A" Example')
    s.held.identity = { ok: true, name: 'Account', email: 'account@example.com', source: 'account' }
    await git.learnIdentity()
    expect(who()).toBe('Alice "A" Example')
  })
})

describe('gh', () => {
  it('gets the token for its host alone, in its own environment, and a person’s own wins', async () => {
    const s = await sandbox()
    await s.make().ensure()
    const gh = (extra: Record<string, string>) => s.run('gh', ['pr', 'list'], extra).trim()
    expect(gh({ GH_ANSWER: `github.com ${PLANTED}` })).toBe(
      `host=github.com token=${PLANTED} enterprise= args=pr list`,
    )
    expect(gh({ GH_ANSWER: `ghe.example.com ${PLANTED}` })).toBe(
      `host=ghe.example.com token= enterprise=${PLANTED} args=pr list`,
    )
    expect(gh({ GH_ANSWER: '' })).toBe('host= token= enterprise= args=pr list')
    expect(gh({ GH_ANSWER: `github.com ${PLANTED}`, GH_TOKEN: 'own' })).toBe(
      'host= token=own enterprise= args=pr list',
    )
  })
})

describe('the socket', () => {
  it('answers a login or a sentence, and refuses what is no https address', async () => {
    const s = await sandbox()
    await s.make().ensure()
    const ask = { protocol: 'https', host: 'github.com', path: 'acme/project.git' }
    expect(await s.post(ask)).toEqual({ ok: false, reason: 'None.' })
    s.answer({ ok: true, username: 'x', password: PLANTED })
    expect(await s.post(ask)).toEqual({ ok: true, username: 'x', password: PLANTED })
    for (const bad of [
      { ...ask, protocol: 'http' },
      { ...ask, host: 'github.com\nhost=evil.example.com' },
      { ...ask, path: 'a/b\npassword=x' },
    ])
      expect((await s.post(bad)).ok, JSON.stringify(bad)).toBe(false)
  })
})

describe('the calls', () => {
  it('waits for a link, ends by itself, and takes one answer of its own kind', async () => {
    const sent: { type: string; requestId?: string }[] = []
    let linked = false
    const calls = new SandboxGitCalls({
      send: (message) => sent.push(message as never),
      accepted: () => linked,
      limitMs: 60,
    })
    const waiting = calls.credential({ protocol: 'https', host: 'github.com' })
    expect(sent).toEqual([])
    linked = true
    calls.linkUp()
    const requestId = sent[0]?.requestId as string
    calls.answer({ type: 'gitIdentity', requestId, ok: true })
    calls.answer({ type: 'gitCredential', requestId, ok: true, username: 'x', password: PLANTED })
    expect(await waiting).toMatchObject({ answer: { password: PLANTED } })
    expect(await calls.identity()).toMatchObject({ refused: expect.stringContaining('in time') })
  })
})

describe('repo.clone in a sandbox', () => {
  const context = (): CommandRunContext => ({
    commandId: 'effect:eff_sandbox_clone',
    partition: 'p',
    signal: new AbortController().signal,
    repeated: false,
    ...NO_COMMAND_LINK,
  })

  it.each([
    true,
    false,
  ])('checks out the parent when upload-pack allows blob:none = %s', async (allow) => {
    const s = await sandbox()
    const git = (...args: string[]) => s.run('git', args).trim()
    // file:// uses upload-pack, unlike a local path (which just copies the objects).
    git('init', '-q', '-b', 'main', 'source')
    const source = (...args: string[]) => git('-C', 'source', ...args)
    source('config', 'user.name', 'Test')
    source('config', 'user.email', 'person@example.com')
    source('config', 'uploadpack.allowFilter', 'true')
    source('config', 'uploadpackfilter.blob:none.allow', String(allow))
    for (const version of ['old', 'current']) {
      writeFileSync(join(s.root, 'source', 'file'), version)
      source('add', 'file')
      source('commit', '-qm', version)
      if (version === 'old') source('checkout', '-qb', 'parent')
    }
    source('checkout', '-q', 'main')
    const originUrl = pathToFileURL(join(s.root, 'source')).href
    const box = s.make()
    const progress = vi.fn()
    const filters: boolean[] = []
    const kind = repoCloneCommand({
      stateDir: () => join(s.root, 'daemon'),
      sandboxGit: () => box,
      spawnClone: async (file, args, options) => {
        filters.push(args.includes('--filter=blob:none'))
        if (allow) {
          options.onStderr?.('Receiving obj')
          options.onStderr?.('ects:  37% (4/11)\r')
          vi.advanceTimersByTime(4999)
          expect(progress).not.toHaveBeenCalled()
          vi.advanceTimersByTime(1)
          expect(progress).toHaveBeenCalledWith('receiving', 37)
        }
        return spawnCloneChild(file, args, options)
      },
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const outcome = await kind.run(
      {
        machineId: 'm',
        repository: { originUrl },
        destination: { parentPath: s.root, name: 'project' },
        sandbox: true,
        checkoutBranch: 'parent',
      },
      { ...context(), progress },
    )
    expect(filters).toEqual(allow ? [true] : [true, false])
    vi.advanceTimersByTime(10_000)
    expect(progress).toHaveBeenCalledTimes(allow ? 1 : 0)
    vi.useRealTimers()
    expect(outcome).toMatchObject({
      state: 'succeeded',
      result: { head: source('rev-parse', 'parent') },
    })
    const clone = (...args: string[]) => git('-C', 'project', ...args)
    expect(readFileSync(join(s.root, 'project', 'file'), 'utf8')).toBe('current')
    const missing = () =>
      clone('rev-list', '--objects', '--all', '--missing=print')
        .split('\n')
        .filter((line) => line.startsWith('?'))
    expect(missing()).toEqual(allow ? [`?${source('rev-parse', 'main:file')}`] : [])
    expect(clone('log', '-p', '-1')).toContain('-old')
    expect(missing()).toEqual([])
    clone('worktree', 'add', '-q', '-b', 'task', '../task', 'origin/main')
    expect(readFileSync(join(s.root, 'task', 'file'), 'utf8')).toBe('old')
  })

  it('clones over https without gh, and names the missing connection when nobody has a login', async () => {
    const s = await sandbox()
    const git = s.make()
    const argv: (readonly string[])[] = []
    s.answer({ ok: false, reason: 'Podium has no git login for github.com/acme/project.' })
    const spawnClone: CloneSpawn = async (_file, args) => {
      argv.push(args)
      await s.post({ protocol: 'https', host: 'github.com', path: 'acme/project.git' })
      return { code: 128, output: 'fatal: credential helper told us to quit' }
    }
    const kind = repoCloneCommand({
      stateDir: () => join(s.root, 'daemon'),
      sandboxGit: () => git,
      githubStatus: async () => ({ state: 'missing' }),
      spawnClone,
    })
    for (const repository of [
      { originUrl: 'git@github.com:acme/project.git' },
      { github: 'acme/project' },
    ]) {
      const outcome = await kind.run(
        {
          machineId: 'm',
          repository,
          destination: { parentPath: join(s.root, 'src'), name: 'project' },
          sandbox: true,
        },
        context(),
      )
      expect(outcome).toMatchObject({
        state: 'failed',
        reason: 'no-git-access',
        result: { error: 'Podium has no git login for github.com/acme/project.' },
      })
    }
    expect(argv.map((args) => args.slice(2, -1))).toEqual([
      ['clone', '--progress', '--filter=blob:none', '--', 'https://github.com/acme/project.git'],
      ['clone', '--progress', '--filter=blob:none', '--', 'https://github.com/acme/project.git'],
    ])
  })
})

describe('a member’s own machine', () => {
  const ask = { protocol: 'https', host: 'github.com', path: 'acme/project.git' } as const

  it('answers with git’s own login, else gh’s, else nothing', async () => {
    const asked: string[] = []
    const step =
      (git: string | undefined, gh: string | undefined): DonorStep =>
      async (file, _argv, input) => {
        asked.push(input)
        return file === 'git' ? git : gh
      }
    expect(
      await exportGitCredential(
        ask,
        undefined,
        step(`host=github.com\nusername=a\npassword=${PLANTED}\n`, undefined),
      ),
    ).toEqual({ found: true, username: 'a', password: PLANTED })
    expect(asked[0]).toBe('protocol=https\nhost=github.com\npath=acme/project.git\n\n')
    expect(await exportGitCredential(ask, undefined, step(undefined, `${PLANTED}\n`))).toEqual({
      found: true,
      username: 'x-access-token',
      password: PLANTED,
    })
    // A helper that answers for another host gives this one nothing.
    expect(
      await exportGitCredential(
        ask,
        undefined,
        step(`host=other.example.com\nusername=a\npassword=${PLANTED}\n`, undefined),
      ),
    ).toEqual({ found: false })
  })

  it('answers with its global git identity', async () => {
    const s = await sandbox()
    writeFileSync(join(s.home, '.gitconfig'), '[user]\n\tname = Alice\n')
    expect(await readGitIdentity()).toEqual({ name: 'Alice' })
  })
})
