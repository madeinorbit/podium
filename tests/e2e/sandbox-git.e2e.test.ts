/**
 * GIT IN A CLOUD SANDBOX, END TO END (POD-9341; docs/design/cloud-sandboxes.md 3.8): real git in the
 * sandbox → the real `podium git-credential` → the sandbox's real daemon → a real server → the real
 * daemon of the member's own machine → that machine's own git, whose helper holds the one login.
 *
 * The repository is on a git host of the test's own, over https with a password, so a clone proves
 * the login arrived and a push proves it can write. At the end no database, state folder or daemon
 * output holds the login.
 */
import { type ChildProcess, execFile, execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { asMachineId, firstAdminMemberId, type MachineId, type UserId } from '@podium/model'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createRepoCloneCommand } from '../../apps/server/src/modules/repos/clone-command'
import { startServer } from '../../apps/server/src/test-support/enrolled-server'
import { applyHarnessEnv, reapHarnessSessions } from './harness-env'

const ISOLATION_PORT = 9341
reapHarnessSessions(ISOLATION_PORT)
applyHarnessEnv(ISOLATION_PORT)

/** Obviously fake. */
const PLANTED = 'FAKE-planted-end-to-end-git-login-0001'
const ENTRY = fileURLToPath(new URL('./daemon-process.ts', import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'sge-'))

/** A git host over https: `/acme/private.git` needs the login, `/acme/public.git` does not. */
async function gitHost(): Promise<{ host: string; server: Server }> {
  const repos = join(root, 'host', 'acme')
  mkdirSync(repos, { recursive: true })
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repos, env, stdio: 'pipe' })
  git('init', '-q', '-b', 'main', 'seed')
  git(
    '-C',
    'seed',
    '-c',
    'user.name=Seed',
    '-c',
    'user.email=seed@example.com',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'first',
  )
  for (const name of ['private', 'public']) {
    git('clone', '-q', '--bare', 'seed', `${name}.git`)
    git('-C', `${name}.git`, 'config', 'http.receivepack', 'true')
  }
  const key = join(root, 'key.pem')
  const cert = join(root, 'cert.pem')
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '2',
      '-subj',
      '/CN=127.0.0.1',
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'pipe' },
  )
  const backend = join(
    execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(),
    'git-http-backend',
  )
  const server = createServer(
    { key: readFileSync(key), cert: readFileSync(cert) },
    (request, response) => {
      const url = new URL(request.url ?? '/', 'https://git')
      const login = Buffer.from(
        request.headers.authorization?.replace(/^Basic /, '') ?? '',
        'base64',
      ).toString()
      if (url.pathname.startsWith('/acme/private.git') && login !== `alice:${PLANTED}`) {
        response.writeHead(401, { 'www-authenticate': 'Basic realm="git"' })
        response.end()
        return
      }
      const cgi = spawn(backend, [], {
        env: {
          ...env,
          GIT_PROJECT_ROOT: join(root, 'host'),
          GIT_HTTP_EXPORT_ALL: '1',
          REQUEST_METHOD: request.method ?? 'GET',
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          CONTENT_TYPE: request.headers['content-type'] ?? '',
          HTTP_CONTENT_ENCODING: String(request.headers['content-encoding'] ?? ''),
          GIT_PROTOCOL: String(request.headers['git-protocol'] ?? ''),
          REMOTE_USER: 'alice',
        },
      })
      request.pipe(cgi.stdin)
      const chunks: Buffer[] = []
      cgi.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
      cgi.on('close', () => {
        const all = Buffer.concat(chunks)
        const cut = all.indexOf('\r\n\r\n')
        const headers = Object.fromEntries(
          all
            .subarray(0, cut)
            .toString()
            .split('\r\n')
            .map((line) => line.split(': ') as [string, string]),
        )
        const { Status: status, ...rest } = headers
        response.writeHead(Number.parseInt(status ?? '200', 10), rest)
        response.end(all.subarray(cut + 4))
      })
    },
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { host: `127.0.0.1:${(server.address() as AddressInfo).port}`, server }
}

interface Machine {
  readonly id: MachineId
  readonly home: string
  readonly state: string
  readonly env: NodeJS.ProcessEnv
  child: ChildProcess
  output: string
}

let srv: Awaited<ReturnType<typeof startServer>>
let host: { host: string; server: Server }
let owner: UserId
let laptop: Machine
let sandbox: Machine
const machines: Machine[] = []

/** A machine of the member's with a daemon of its own: its own process, home and state folder. */
async function startMachine(name: string, gitconfig: string): Promise<Machine> {
  const home = join(root, name)
  const state = join(home, '.podium')
  mkdirSync(state, { recursive: true, mode: 0o700 })
  writeFileSync(join(home, '.gitconfig'), gitconfig)
  const token = `${name}-daemon-token`
  const id = asMachineId(`${name}-machine`)
  await srv.registry.sessionStore.machines.upsertMachine({
    id,
    name,
    hostname: name,
    tokenHash: createHash('sha256').update(token).digest('hex'),
    ownerUserId: owner,
    assignment: { server: false, agentExecution: true },
  })
  const config = join(home, 'daemon.json')
  writeFileSync(
    config,
    JSON.stringify({
      readyFile: join(home, 'ready'),
      options: {
        serverUrl: `ws://127.0.0.1:${srv.port}`,
        machineToken: token,
        machineId: id,
        identityDir: state,
        backend: 'none',
        discovery: { background: false, cachePath: join(home, 'discovery.db'), homeDir: home },
        metrics: { background: false },
        hooks: { port: 0, settingsDir: join(home, 'hooks') },
        agentRelay: { port: 0 },
      },
    }),
  )
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    PODIUM_STATE_DIR: state,
    PODIUM_DEVELOPMENT: '1',
    PODIUM_LOG: 'debug',
    GIT_SSL_NO_VERIFY: '1',
  }
  const machine: Machine = {
    id,
    home,
    state,
    env,
    output: '',
    child: spawn(process.execPath, ['--conditions=@podium/source', ENTRY, config], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  }
  const keep = (chunk: Buffer) => {
    machine.output += chunk.toString()
  }
  machine.child.stdout?.on('data', keep)
  machine.child.stderr?.on('data', keep)
  machines.push(machine)
  return machine
}

/** A command as an agent in that machine runs it: exit code and output, never a throw. */
const run = (machine: Machine, file: string, ...args: string[]) =>
  new Promise<{ code: number; output: string }>((resolve) => {
    execFile(
      file,
      args,
      { cwd: machine.home, env: { ...machine.env, GIT_TERMINAL_PROMPT: '0' }, timeout: 60_000 },
      (error, stdout, stderr) =>
        resolve({ code: error ? 1 : 0, output: `${String(stdout)}${String(stderr)}` }),
    )
  })

async function until(what: string, holds: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + 40_000
  while (!(await holds())) {
    if (Date.now() > end) {
      throw new Error(
        `timed out: ${what}\n${machines.map((m) => m.output.slice(-3000)).join('\n---\n')}`,
      )
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

const gitConfig = (machine: Machine): string => {
  try {
    return readFileSync(join(machine.state, 'sandbox-git', 'gitconfig'), 'utf8')
  } catch {
    return ''
  }
}

beforeAll(async () => {
  host = await gitHost()
  srv = await startServer()
  owner = await firstAdminMemberId(srv.registry.sessionStore)
  laptop = await startMachine(
    'laptop',
    `[user]\n\tname = Alice at work\n\temail = alice@work.example.com\n[credential "https://${host.host}"]\n\thelper = "!f() { test \\"$1\\" = get && echo username=alice && echo password=${PLANTED}; }; f"\n`,
  )
  const { sessionStore, live } = srv.registry
  await until('the laptop is linked', () => live.machines.linkedHere(laptop.id))
  await sessionStore.repos.addRepo(
    '/src/private',
    laptop.id,
    `https://${host.host}/acme/private.git`,
  )
  sandbox = await startMachine('sandbox', '')
  await until('the sandbox is linked', () => live.machines.linkedHere(sandbox.id))
}, 120_000)

afterAll(async () => {
  for (const { child } of machines) child.kill('SIGTERM')
  await srv?.close()
  host?.server.close()
  reapHarnessSessions(ISOLATION_PORT)
})

const allow = async (on: boolean) =>
  await srv.registry.sessionStore.settings.applyPreferencePatch(
    owner,
    { 'sandboxes.useMachineGitLogins': on },
    new Date().toISOString(),
  )

describe('git in a cloud sandbox', () => {
  it('a machine becomes a sandbox: its git is set up and commits are the member’s', async () => {
    expect(gitConfig(sandbox)).toBe('')
    await srv.registry.sessionStore.cloudMachines.insert({
      machineId: sandbox.id,
      madeForIssueId: null,
      purpose: 'sandbox',
      provider: null,
      size: 'medium',
      createdByUserId: owner,
      createdAt: new Date().toISOString(),
    })
    await srv.registry.live.machineSettings.changed('machine', sandbox.id, 'sandbox-git')
    await until('the identity is written', () =>
      gitConfig(sandbox).includes('alice@work.example.com'),
    )
    expect(gitConfig(laptop)).toBe('')
  }, 60_000)

  it('a public repository just clones; a private one says what to connect', async () => {
    const open = await run(sandbox, 'git', 'clone', `https://${host.host}/acme/public.git`)
    expect(open.output).not.toContain('podium:')
    expect(open.code).toBe(0)
    const refused = await run(sandbox, 'git', 'clone', `https://${host.host}/acme/private.git`)
    expect(refused.code).toBe(1)
    expect(refused.output).toContain('Use the git logins of my machines in my sandboxes')
  }, 90_000)

  it('the start’s clone, a commit and a push work with the login of the member’s own machine', async () => {
    await allow(true)
    const { sessionStore } = srv.registry
    const created = await sessionStore.transact(
      async () =>
        await createRepoCloneCommand(sessionStore, {
          machineId: sandbox.id,
          repository: { originUrl: `https://${host.host}/acme/private.git` },
          destination: { parentPath: join(sandbox.home, 'src'), name: 'private' },
          onBehalfOf: owner,
        }),
    )
    expect(created.command.body).toMatchObject({ sandbox: true })
    await until('the clone is done', async () => {
      const row = await sessionStore.machineCommands.get(created.command.id)
      if (row?.state === 'failed') throw new Error(JSON.stringify(row.result))
      return row?.state === 'succeeded'
    })
    const checkout = join(sandbox.home, 'src', 'private')
    const commit = await run(
      sandbox,
      'git',
      '-C',
      checkout,
      'commit',
      '--allow-empty',
      '-m',
      'from the sandbox',
    )
    expect(commit.code, commit.output).toBe(0)
    const push = await run(sandbox, 'git', '-C', checkout, 'push', 'origin', 'HEAD:main')
    expect(push.code, push.output).toBe(0)
    const author = execFileSync(
      'git',
      ['-C', join(root, 'host', 'acme', 'private.git'), 'log', '-1', '--format=%an <%ae>', 'main'],
      { encoding: 'utf8' },
    )
    expect(author.trim()).toBe('Alice at work <alice@work.example.com>')
  }, 120_000)

  it('nothing holds the login afterwards, and a deleted sandbox gets none', async () => {
    const { sessionStore } = srv.registry
    const trail = (await sessionStore.settingsAudit.list()).filter(
      (row) => row.command === 'credentials.deliver',
    )
    expect(trail.length).toBeGreaterThan(0)
    // Every file of the server's and the sandbox's state, databases and their logs included.
    const holds: string[] = []
    let read = 0
    const walk = (folder: string): void => {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const path = join(folder, entry.name)
        if (entry.isDirectory()) walk(path)
        else if (entry.isFile() && statSync(path).size < 200_000_000) {
          read += 1
          if (readFileSync(path).includes(PLANTED)) holds.push(path)
        }
      }
    }
    walk(process.env.PODIUM_STATE_DIR as string)
    walk(sandbox.home)
    walk(laptop.state)
    expect(read).toBeGreaterThan(10)
    expect(holds).toEqual([])
    for (const machine of machines) expect(machine.output).not.toContain(PLANTED)

    const row = await sessionStore.cloudMachines.get(sandbox.id)
    await sessionStore.cloudMachines.setDesired(sandbox.id, 'deleted', row?.generation ?? 1)
    const refused = await run(sandbox, 'git', 'ls-remote', `https://${host.host}/acme/private.git`)
    expect(refused.code).toBe(1)
    expect(refused.output).toContain('Podium gives git logins only to cloud sandboxes')
  }, 60_000)
})
