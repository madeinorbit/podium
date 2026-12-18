/**
 * POD-9037: the podium command on a machine whose server is elsewhere.
 *
 * Pins the server resolver's cases, the per-origin sign-in store, the refusal copy
 * (text and exit code, with and without --json) and the verbs that only work beside a
 * local server. Every server here is a loopback HTTP stand-in; the guard's answers are
 * the bodies `apps/server/src/identity/member-of-request.ts` sends.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localServerUrl, type PodiumConfig, saveConfig } from '@podium/runtime/config'
import {
  readRemoteSignIn,
  remoteSignInsPath,
  removeRemoteSignIn,
  saveRemoteSignIn,
} from '@podium/runtime/session-token'
import { applyServerMoveToWorkspace } from '@podium/runtime/setup'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { authCliMain } from './auth-cli'
import { pairedServerStatus } from './cli-lifecycle'
import { issueCliMain } from './issue-cli'
import {
  localOnlyRefusal,
  makeOperatorIssueClient,
  NOT_CONNECTED_MESSAGE,
  notAMemberMessage,
  notSignedInMessage,
  operatorIssueClient,
  operatorRequestHeaders,
  resolveServerEndpoint,
} from './operator-client'

let dir: string
const FAR = '2999-01-01T00:00:00.000Z'
const PAST = '2000-01-01T00:00:00.000Z'

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'podium-paired-'))
  process.env.PODIUM_STATE_DIR = dir
  delete process.env.PODIUM_MODE
  delete process.env.PODIUM_PORT
  delete process.env.PODIUM_SESSION_TOKEN
  delete process.env.PODIUM_AGENT_RELAY
  delete process.env.PODIUM_SESSION_RELAY
  process.exitCode = undefined
})
afterEach(() => {
  delete process.env.PODIUM_SESSION_TOKEN
  delete process.env.PODIUM_PORT
  process.exitCode = undefined
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

interface Seen {
  path: string
  cookie: string | undefined
  authorization: string | undefined
  workspace: string | undefined
  contentType: string | undefined
}

/** A stand-in server: answers each request with `answer`, records what it saw. */
async function standIn(answer: (req: IncomingMessage) => { status: number; body: unknown }) {
  const seen: Seen[] = []
  let open = true
  const srv = createServer((req, res) => {
    seen.push({
      path: req.url ?? '',
      cookie: req.headers.cookie,
      authorization: req.headers.authorization,
      workspace: req.headers['podium-workspace-id'] as string | undefined,
      contentType: req.headers['content-type'],
    })
    const { status, body } = answer(req)
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port
  const close = () => {
    if (open) srv.close()
    open = false
  }
  return { origin: `http://127.0.0.1:${port}`, port, seen, close }
}

const envelope = (data: unknown) => ({ status: 200, body: [{ result: { data } }] })
const unauthorized = { status: 401, body: { error: 'unauthorized' } }
const notFound = { status: 404, body: { error: 'workspace_not_found' } }

function pairTo(origin: string, extra: Partial<PodiumConfig> = {}): void {
  saveConfig(
    { mode: 'daemon', serverUrl: origin.replace(/^http/, 'ws'), ...extra },
    join(dir, 'config.json'),
  )
}

const READY = ['ready', '--repoPath', '/r']

/** Run `podium issue <argv>` and capture what it printed and its exit code. */
async function runIssue(argv: string[]) {
  const out: string[] = []
  const err: string[] = []
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => void out.push(String(line)))
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => void err.push(String(line)))
  await issueCliMain(argv)
  vi.restoreAllMocks()
  const exitCode = process.exitCode ?? 0
  process.exitCode = undefined
  return { out: out.join('\n'), err: err.join('\n'), exitCode }
}

// ── The resolver ─────────────────────────────────────────────────────────────

it('a server host dials its own server, exactly as before', () => {
  for (const mode of ['all-in-one', 'server'] as const)
    expect(resolveServerEndpoint({ mode, port: 18999 }, {})).toEqual({
      kind: 'local',
      origin: localServerUrl(18999, {}),
      configured: true,
    })
})

it('a paired daemon dials the HTTP origin of the server its daemon dials', () => {
  expect(
    resolveServerEndpoint({ mode: 'daemon', serverUrl: 'wss://podium.example/daemon?x=1' }, {}),
  ).toEqual({ kind: 'paired', origin: 'https://podium.example' })
  expect(resolveServerEndpoint({ mode: 'client', serverUrl: 'ws://host:18787' }, {})).toEqual({
    kind: 'paired',
    origin: 'http://host:18787',
  })
})

it('a paired mode with no server is "not connected", and every call says so', async () => {
  expect(() => resolveServerEndpoint({ mode: 'daemon' }, {})).toThrow(NOT_CONNECTED_MESSAGE)
  const client = operatorIssueClient({ mode: 'daemon' }, {}) as never as {
    issues: { stats: { query(i: unknown): Promise<unknown> } }
  }
  await expect(client.issues.stats.query({})).rejects.toThrow(NOT_CONNECTED_MESSAGE)
})

it('PODIUM_STATE_DIR selects an isolated instance: its config decides, PODIUM_PORT its port', async () => {
  saveConfig({ mode: 'all-in-one', port: 19123 }, join(dir, 'config.json'))
  expect(resolveServerEndpoint(undefined, { PODIUM_STATE_DIR: dir })).toMatchObject({
    kind: 'local',
    origin: localServerUrl(19123, {}),
  })
  expect(
    resolveServerEndpoint(undefined, { PODIUM_STATE_DIR: dir, PODIUM_PORT: '19555' }),
  ).toMatchObject({ kind: 'local', origin: localServerUrl(19555, {}) })
  // An unconfigured instance (a source run, a test server) stays local too.
  expect(resolveServerEndpoint({}, { PODIUM_PORT: '19556' })).toEqual({
    kind: 'local',
    origin: localServerUrl(19556, {}),
    configured: false,
  })
})

it('no verb dials the local server URL itself or builds its own operator client', () => {
  const offenders: string[] = []
  for (const file of readdirSync(__dirname)) {
    if (!file.endsWith('.ts') || file.endsWith('.test.ts') || file === 'operator-client.ts')
      continue
    const text = readFileSync(join(__dirname, file), 'utf8')
    if (/localServerUrl\(\s*resolvePort\(\s*\)\s*\)/.test(text))
      offenders.push(`${file}: localServerUrl(resolvePort())`)
    if (/\bmakeOperatorIssueClient\s*\(/.test(text))
      offenders.push(`${file}: makeOperatorIssueClient(…) — use operatorIssueClient()`)
  }
  expect(offenders).toEqual([])
})

// ── The per-origin store ─────────────────────────────────────────────────────

it('keeps each server’s sign-in under its own origin, owner-only', () => {
  saveRemoteSignIn('https://a.example', { token: 'tok-a', expiresAt: FAR }, dir)
  saveRemoteSignIn('https://b.example', { token: 'tok-b', expiresAt: FAR, id: 'dsi_b' }, dir)
  expect(statSync(remoteSignInsPath(dir)).mode & 0o777).toBe(0o600)
  expect(readRemoteSignIn('https://a.example', dir)?.token).toBe('tok-a')
  expect(readRemoteSignIn('https://b.example', dir)?.id).toBe('dsi_b')
  expect(readRemoteSignIn('https://c.example', dir)).toBeUndefined()
  expect(removeRemoteSignIn('https://a.example', dir)?.token).toBe('tok-a')
  expect(readRemoteSignIn('https://a.example', dir)).toBeUndefined()
  expect(readRemoteSignIn('https://b.example', dir)?.token).toBe('tok-b')
})

it('follows the daemon to Cloud, asks for login once, then uses only the new sign-in', async () => {
  const old = await standIn(() => unauthorized)
  const hosted = await standIn((req) => (req.headers.cookie ? envelope([]) : unauthorized))
  try {
    pairTo(old.origin)
    saveRemoteSignIn(old.origin, { token: 'old', expiresAt: FAR }, dir)
    applyServerMoveToWorkspace(hosted.origin, 'ws_moved')
    expect((await runIssue(READY)).err.match(/podium auth login/g)).toHaveLength(1)
    expect(hosted.seen[0]).toMatchObject({ workspace: 'ws_moved', cookie: undefined })
    saveRemoteSignIn(hosted.origin, { token: 'fresh', expiresAt: FAR }, dir)
    expect((await runIssue(READY)).err).not.toContain('podium auth login')
    expect(hosted.seen.at(-1)?.cookie).toContain('=fresh')
    expect(old.seen).toHaveLength(0)
  } finally {
    old.close()
    hosted.close()
  }
})

it('after a re-pair to another server, nothing of the old server’s sign-in is sent', async () => {
  const old = await standIn(() => envelope({ open: 0 }))
  const next = await standIn(() => envelope({ open: 0 }))
  try {
    saveRemoteSignIn(old.origin, { token: 'old-server-token', expiresAt: FAR }, dir)
    const stats = (origin: string) =>
      (
        makeOperatorIssueClient({ kind: 'paired', origin }, { at: dir, env: {} }) as never as {
          issues: { stats: { query(i: unknown): Promise<unknown> } }
        }
      ).issues.stats.query({})
    await stats(old.origin)
    expect(old.seen[0]?.cookie).toContain('podium.session_token=old-server-token')
    // Plain HTTP: no bearer, which the server would refuse there.
    expect(old.seen[0]?.authorization).toBeUndefined()
    await stats(next.origin)
    expect(next.seen[0]?.cookie).toBeUndefined()
    expect(JSON.stringify(next.seen)).not.toContain('old-server-token')
  } finally {
    old.close()
    next.close()
  }
})

it('to an HTTPS server, a paired sign-in rides as the secure cookie and as a bearer', async () => {
  saveRemoteSignIn('https://podium.example', { token: 'paired-token', expiresAt: FAR }, dir)
  const headers = await operatorRequestHeaders(
    { kind: 'paired', origin: 'https://podium.example' },
    { at: dir, env: {}, config: { workspaceId: 'ws_1' } },
  )
  expect(headers.get('cookie')).toBe('__Secure-podium.session_token=paired-token')
  expect(headers.get('authorization')).toBe('Bearer paired-token')
  expect(headers.get('Podium-Workspace-Id')).toBe('ws_1')
  // Over plain HTTP the server would refuse a bearer: the cookie stands alone.
  saveRemoteSignIn('http://127.0.0.1:9', { token: 'plain-token', expiresAt: FAR }, dir)
  const plain = await operatorRequestHeaders(
    { kind: 'paired', origin: 'http://127.0.0.1:9' },
    { at: dir, env: {}, config: {} },
  )
  expect(plain.get('cookie')).toBe('podium.session_token=plain-token')
  expect(plain.get('authorization')).toBeNull()
})

it('sends the workspace id and the JSON content type the guards require', async () => {
  const srv = await standIn(() => envelope({ open: 0 }))
  try {
    pairTo(srv.origin, { workspaceId: 'ws_123' })
    saveRemoteSignIn(srv.origin, { token: 'tok', expiresAt: FAR }, dir)
    await (
      operatorIssueClient() as never as {
        issues: { stats: { query(i: unknown): Promise<unknown> } }
      }
    ).issues.stats.query({})
    expect(srv.seen[0]).toMatchObject({ workspace: 'ws_123', contentType: 'application/json' })
  } finally {
    srv.close()
  }
})

// ── The messages (A4), each with and without --json ─────────────────────────

const cases: {
  name: string
  answer: { status: number; body: unknown } | 'down'
  stored?: string
  expected: (origin: string) => string
}[] = [
  {
    name: 'not signed in',
    answer: unauthorized,
    expected: (o) => notSignedInMessage(o),
  },
  {
    name: 'sign-in expired here',
    answer: unauthorized,
    stored: PAST,
    expected: (o) => notSignedInMessage(o, 'expired'),
  },
  {
    name: 'sign-in expired or revoked at the server',
    answer: unauthorized,
    stored: FAR,
    expected: (o) => notSignedInMessage(o, 'rejected'),
  },
  {
    name: 'not a member of this machine’s workspace',
    answer: notFound,
    stored: FAR,
    expected: (o) => notAMemberMessage(o, 'ws_9'),
  },
  {
    name: 'server unreachable',
    answer: 'down',
    expected: (o) => `Cannot reach the Podium server at ${o}: connection refused.`,
  },
]

for (const c of cases) {
  it(`${c.name}: plain line and exit 1, and {ok:false,error} with --json`, async () => {
    const srv = await standIn(() => (c.answer === 'down' ? unauthorized : c.answer))
    if (c.answer === 'down') srv.close()
    try {
      pairTo(srv.origin, { workspaceId: 'ws_9' })
      if (c.stored) saveRemoteSignIn(srv.origin, { token: 'tok', expiresAt: c.stored }, dir)
      const expected = c.expected(srv.origin)

      const plain = await runIssue(READY)
      expect(plain.err).toBe(`podium issue: ${expected}`)
      expect(plain.err).not.toMatch(/ECONNREFUSED|Unable to transform response|tok\b/)
      expect(plain.exitCode).toBe(1)

      const json = await runIssue([...READY, '--json'])
      expect(JSON.parse(json.out)).toMatchObject({ ok: false, error: expected })
      expect(json.exitCode).toBe(1)
    } finally {
      srv.close()
    }
  })
}

it('workspace suspension and deletion keep exit codes 51 and 41 on a paired machine', async () => {
  for (const [status, reason, code] of [
    [403, 'workspace_suspended', 51],
    [410, 'workspace_deleted', 41],
  ] as const) {
    const srv = await standIn(() => ({
      status,
      body: { error: reason, reason: 'billing', message: 'Check the invoice.' },
    }))
    try {
      pairTo(srv.origin)
      expect((await runIssue(['list'])).exitCode).toBe(code)
      const json = await runIssue(['list', '--json'])
      expect(JSON.parse(json.out)).toMatchObject({ ok: false })
      expect(json.exitCode).toBe(code)
    } finally {
      srv.close()
    }
  }
})

it('a paired machine with no server URL answers "not connected", also with --json', async () => {
  // saveConfig refuses daemon mode without a server, so PODIUM_MODE supplies the mode.
  process.env.PODIUM_MODE = 'daemon'
  try {
    const plain = await runIssue(READY)
    expect(plain.err).toBe(`podium issue: ${NOT_CONNECTED_MESSAGE}`)
    expect(plain.exitCode).toBe(1)
    const json = await runIssue([...READY, '--json'])
    expect(JSON.parse(json.out)).toMatchObject({ ok: false, error: NOT_CONNECTED_MESSAGE })
  } finally {
    delete process.env.PODIUM_MODE
  }
})

// ── Local-only verbs (A6) and status (A5) ────────────────────────────────────

it('the host-socket auth commands refuse in one line on a paired machine', async () => {
  const paired = () => ({ kind: 'paired' as const, origin: 'https://podium.example' })
  const never = async () => {
    throw new Error('must not dial the local socket')
  }
  for (const sub of ['mint-session', 'sessions', 'revoke-sessions', 'recovery-link']) {
    const args = sub === 'recovery-link' ? [sub, 'a@example.com'] : [sub]
    await expect(
      authCliMain(args, { print: () => {}, printErr: () => {} }, never, never, paired),
    ).rejects.toThrow(
      `\`podium auth ${sub}\` works only on the machine that runs the Podium server; this machine's server is https://podium.example.`,
    )
  }
  expect(localOnlyRefusal('vault', paired)).toContain('works only on the machine')
  expect(localOnlyRefusal('vault', () => ({ kind: 'local', origin: 'http://x' }))).toBeUndefined()
})

it('podium status names the paired server and the CLI sign-in, never the token', async () => {
  const srv = await standIn((req) =>
    req.headers.cookie?.includes('good')
      ? { status: 200, body: { authed: true } }
      : { status: 200, body: { authed: false } },
  )
  try {
    const endpoint = () => ({ kind: 'paired' as const, origin: srv.origin })
    const options = { at: dir, env: {}, config: {} }
    expect(await pairedServerStatus({ endpoint, options })).toEqual({
      origin: srv.origin,
      signIn: 'not signed in — run `podium auth login`',
    })
    saveRemoteSignIn(srv.origin, { token: 'good-token', expiresAt: FAR }, dir)
    expect(await pairedServerStatus({ endpoint, options })).toEqual({
      origin: srv.origin,
      signIn: 'signed in',
    })
    saveRemoteSignIn(srv.origin, { token: 'stale-token', expiresAt: FAR }, dir)
    const rejected = await pairedServerStatus({ endpoint, options })
    expect(rejected?.signIn).toMatch(/^rejected by the server/)
    expect(JSON.stringify(rejected)).not.toContain('stale-token')
    expect(
      await pairedServerStatus({ endpoint: () => ({ kind: 'local', origin: srv.origin }) }),
    ).toBeUndefined()
  } finally {
    srv.close()
  }
})
