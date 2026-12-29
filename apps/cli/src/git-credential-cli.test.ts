import { describe, expect, it } from 'vitest'
import {
  type GitCredentialIo,
  type GitCredentialQuestion,
  type GitCredentialReply,
  ghQuestion,
  gitCredentialMain,
} from './git-credential-cli'

/** Obviously fake. */
const PLANTED = 'ghp_FAKE-planted-cli-secret-0001'

function io(input: string, reply: GitCredentialReply, origin?: string) {
  const out: string[] = []
  const err: string[] = []
  const asked: GitCredentialQuestion[] = []
  const it: GitCredentialIo = {
    stdin: (async function* () {
      yield Buffer.from(input)
    })(),
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    env: {},
    ask: async (_socket, question) => {
      asked.push(question)
      return reply
    },
    origin: async () => origin,
  }
  return { it, out: () => out.join(''), err: () => err.join(''), asked }
}

const LOGIN: GitCredentialReply = {
  ok: true,
  username: 'x-access-token',
  password: PLANTED,
  expiresAt: 1_800_000_000_999,
}
const SOCKET = ['--socket', '/run/git.sock']

describe('podium git-credential', () => {
  it('answers git on stdout and nowhere else', async () => {
    const run = io('protocol=https\nhost=github.com\npath=me/proj.git\n\n', LOGIN)
    expect(await gitCredentialMain([...SOCKET, 'get'], run.it)).toBe(0)
    expect(run.asked).toEqual([{ protocol: 'https', host: 'github.com', path: 'me/proj.git' }])
    expect(run.out()).toBe(
      `username=x-access-token\npassword=${PLANTED}\npassword_expiry_utc=1800000000\n`,
    )
    expect(run.err()).toBe('')
  })

  it('stores and erases nothing, and asks nobody', async () => {
    for (const operation of ['store', 'erase']) {
      const run = io(`protocol=https\nhost=github.com\npassword=${PLANTED}\n\n`, LOGIN)
      expect(await gitCredentialMain([...SOCKET, operation], run.it)).toBe(0)
      expect([run.out(), run.err(), run.asked]).toEqual(['', '', []])
    }
  })

  it('makes git stop on a refusal, with the sentence on stderr', async () => {
    const run = io('protocol=https\nhost=github.com\n\n', { ok: false, reason: 'No login.' })
    expect(await gitCredentialMain([...SOCKET, 'get'], run.it)).toBe(0)
    expect(run.out()).toBe('quit=1\n')
    expect(run.err()).toBe('podium: No login.\n')
  })
})

describe('what gh asks for', () => {
  const question = (args: string[], origin?: string, env = {}) =>
    ghQuestion(args, env, async () => origin)
  const at = (host: string, path?: string) => ({
    protocol: 'https',
    host,
    ...(path ? { path } : {}),
  })

  it('names the repository gh works on', async () => {
    const here = 'git@github.com:me/here.git'
    expect(await question(['pr', 'create'], here)).toEqual(at('github.com', 'me/here.git'))
    expect(await question(['pr', 'list', '-R', 'o/r'], here)).toEqual(at('github.com', 'o/r'))
    expect(await question(['pr', 'list', '--repo=ghe.example.com/o/r'], here)).toEqual(
      at('ghe.example.com', 'o/r'),
    )
    expect(await question(['repo', 'clone', 'o/r'], here)).toEqual(at('github.com', 'o/r'))
    expect(await question(['api', 'repos/o/r/pulls'], here)).toEqual(at('github.com', 'o/r'))
    expect(await question(['pr', 'list'], here, { GH_REPO: 'o/env' })).toEqual(
      at('github.com', 'o/env'),
    )
  })

  it('never takes the login of a host gh does not talk to', async () => {
    expect(await question(['pr', 'list'], 'git@gitlab.com:me/proj.git')).toEqual(at('github.com'))
    expect(
      await question(['api', 'user', '--hostname', 'github.com'], 'git@ghe.example.com:o/r.git'),
    ).toEqual(at('github.com'))
  })

  it('asks nothing for help and version, and gives the wrapper the host with the token', async () => {
    expect(await question(['--version'])).toBeUndefined()
    const run = io('', LOGIN, 'https://github.com/me/proj.git')
    await gitCredentialMain([...SOCKET, 'gh-token', '--', 'pr', 'create'], run.it)
    expect(run.out()).toBe(`github.com ${PLANTED}\n`)
  })
})
