/**
 * THE MACHINE CHILD (POD-8168). A self-hosted server runs its `machine` role in a child process of
 * its own: the parent (roles `api` and `worker`) owns the one public port and pipes `/client`,
 * `/daemon`, `/machine`, `/desktop-stream/` and the development feed to the child, as it pipes
 * `/feed` to the Sync child. This file boots that shape on SQLite and Postgres:
 *
 *  - the parent holds no session object, and its children are processes of their own;
 *  - `/client` is served through the pipe, and the same-machine rule is the child's, read from
 *    the facts the parent relays (a forged fact is refused);
 *  - a SIGKILL of the machine child leaves `/health` and tRPC answering at once; the child
 *    restarts and a client reconnects;
 *  - killing the parent ends every child (by pid), from a parent in a process of its own.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, randomBytes, sign } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { addSink, type LogRecord } from '@podium/logger'
import { asMachineId, asUserId } from '@podium/model'
import {
  CAP_SYNC_HTTP_V1,
  createHandshakeDialer,
  TRPC_REQUEST_HEADERS,
  UpdateTarget,
} from '@podium/protocol'
import { saveConfig } from '@podium/runtime/config'
import WebSocket from 'ws'
import { RELAY_CLIENT_ADDRESS_HEADER, RELAY_SAME_MACHINE_HEADER } from './gateway/relay-facts'
import { SessionRegistry } from './live/relay'
import { machineChildCommand } from './machine-child'
import { sha256 } from './modules/machines/enrollment'
import { TransferJournal } from './modules/server-transfer/journal'
import { SERVER_MOVE_RECOVERY_ACTION } from './modules/server-transfer/operation'
import type { TransferRecord } from './modules/server-transfer/types'
import {
  buildBundlesDir,
  mintBuildId,
  prepareBuildRecordDir,
  readBuildRecord,
  writeBuildRecord,
} from './modules/updates/build-record'
import {
  devBundleFileName,
  devBundleKeyFingerprint,
  developmentPlatformTarget,
} from './modules/updates/dev-bundle'
import { readOrCreateDevArtifactToken } from './modules/updates/signing-key'
import { type ServerHandle, startServer } from './server'
import { DATABASE_URL_ENV, storeLocation } from './store'
import { openFeedClient } from './test-support/core-test-cluster'
import { liveDial } from './test-support/live-dial'
import { bunPgTestDatabase } from './test-support/pg-test-host'

async function until(what: string, check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 60_000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`)
    await Bun.sleep(20)
  }
}

/** Whether a process with this pid is alive. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** What an upgrade request is answered with: the refusal's status, or `open`. */
async function upgradeAnswer(
  url: string,
  headers: Readonly<Record<string, string>>,
): Promise<{ status: number } | 'open'> {
  const socket = new WebSocket(liveDial(url), { headers: { ...headers } })
  return await new Promise((resolve) => {
    socket.on('unexpected-response', (_request, response) => {
      response.resume()
      resolve({ status: response.statusCode ?? 0 })
    })
    socket.on('open', () => {
      socket.close()
      resolve('open')
    })
    socket.on('error', () => {})
  })
}

const ENV_KEYS = [
  'PODIUM_STATE_DIR',
  DATABASE_URL_ENV,
  'PODIUM_MODE',
  'PODIUM_UPDATE_FEED_POLLING',
  'PODIUM_DEV_SOURCE_ROOT',
  'PODIUM_DEV_ARTIFACT_BASE_URL',
  'PODIUM_DEVELOPMENT',
  'PODIUM_PUBLIC_URL',
  'PODIUM_VAULT_KEY_FILE',
] as const

function setEnv(root: string, databaseUrl: string | undefined): Map<string, string | undefined> {
  const previous = new Map<string, string | undefined>()
  for (const key of ENV_KEYS) previous.set(key, process.env[key])
  process.env.PODIUM_STATE_DIR = root
  process.env.PODIUM_MODE = 'server'
  process.env.PODIUM_DEVELOPMENT = '1'
  process.env.PODIUM_UPDATE_FEED_POLLING = 'off'
  process.env.PODIUM_DEV_SOURCE_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
  // beforeAll boots the parent before the per-file Bun hook runs. Keep its
  // vault key stable when that hook advances to this file and a child restarts.
  process.env.PODIUM_VAULT_KEY_FILE = join(root, 'vault.key')
  if (!existsSync(process.env.PODIUM_VAULT_KEY_FILE)) {
    writeFileSync(process.env.PODIUM_VAULT_KEY_FILE, `${randomBytes(32).toString('base64')}\n`, {
      mode: 0o600,
    })
  }
  delete process.env.PODIUM_DEV_ARTIFACT_BASE_URL
  delete process.env.PODIUM_PUBLIC_URL
  if (databaseUrl) process.env[DATABASE_URL_ENV] = databaseUrl
  else delete process.env[DATABASE_URL_ENV]
  return previous
}

function restoreEnv(previous: Map<string, string | undefined>): void {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

for (const engine of ['sqlite', 'pg'] as const) {
  describe(`a self-hosted server with its machine child (${engine})`, () => {
    let root: string
    let server: ServerHandle
    let pg: Awaited<ReturnType<typeof bunPgTestDatabase>> | undefined
    let previous: Map<string, string | undefined>
    /** The counter is this test process's: the files the group ran before have built some. */
    let constructedBefore = 0
    const origin = () => `http://127.0.0.1:${server.port}`
    const clientUrl = () => `ws://127.0.0.1:${server.port}/client?cap=${CAP_SYNC_HTTP_V1}`
    const headers = () => ({ ...TRPC_REQUEST_HEADERS, origin: origin() })
    const machinePid = () => server.machineChild?.status().pid
    const boot = () =>
      startServer({
        port: 0,
        // The production commands: `scripts/cli.ts` answers PODIUM_SYNC_CHILD and
        // PODIUM_MACHINE_CHILD.
        syncChild: 'child',
        machineChild: 'child',
        backgroundWorker: 'off',
        skipSyncWorkerForTests: true,
      })
    const JOINER = { id: asMachineId('dev-feed-joiner'), token: 'dev-feed-joiner-token' }
    /** Dial as the joined machine's daemon; the socket once the server took its handshake. */
    const dialDaemon = async (): Promise<WebSocket> => {
      const dialer = createHandshakeDialer({
        peerRole: 'machine',
        credential: { kind: 'machineToken', token: JOINER.token, machineHint: JOINER.id },
        claims: { machineId: JOINER.id, hostname: 'joiner.example.test' },
      })
      const socket = new WebSocket(liveDial(`ws://127.0.0.1:${server.port}/daemon`))
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('daemon handshake timed out')), 15_000)
        const finish = (error?: Error) => {
          clearTimeout(timer)
          if (error) reject(error)
          else resolve()
        }
        socket.once('open', () => socket.send(JSON.stringify(dialer.hello())))
        socket.once('error', finish)
        socket.once('close', () => finish(new Error('daemon closed before handshake')))
        socket.on('message', (raw: Buffer) => {
          const step = dialer.receive(raw.toString())
          if (step.action === 'established') finish()
          else if (step.action !== 'deliver') finish(new Error(`daemon handshake ${step.action}`))
        })
      })
      return socket
    }

    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), 'machine-child-'))
      if (engine === 'pg') pg = await bunPgTestDatabase()
      previous = setEnv(root, pg?.url)
      saveConfig({ mode: 'server', publicUrl: 'http://127.0.0.1:18787', updateChannel: 'dev' })
      constructedBefore = SessionRegistry.constructed
      server = await boot()
    }, 180_000)

    afterAll(async () => {
      await server?.close()
      await pg?.drop()
      restoreEnv(previous)
      if (root) rmSync(root, { recursive: true, force: true })
    }, 60_000)

    it('the parent runs api and worker and holds no session object; the child is ready when the parent is', async () => {
      expect([...server.roles].sort()).toEqual(['api', 'worker'])
      // No live composition and no registry in the parent (the operator's rule, POD-8102).
      expect(server.hosts.live).toBeUndefined()
      expect(server.permanent?.live).toBeUndefined()
      expect(() => server.registry).toThrow()
      // The parent resolved only once its machine child said ready.
      const status = server.machineChild?.status()
      expect(status?.ready).toBe(true)
      expect(status?.state).toBe('running')
      expect(status?.pid).toBeGreaterThan(0)
      expect(status?.pid).not.toBe(process.pid)
      expect(alive(status?.pid as number)).toBe(true)
      expect(server.syncChild?.status().pid).not.toBe(status?.pid)
      const ready = await fetch(`${origin()}/ready`)
      expect(ready.status).toBe(200)
      // The parent's own counters on `/version` (acceptance 1): no live host, no registry built.
      const version = (await (await fetch(`${origin()}/version`)).json()) as {
        process: { liveHost: unknown; registriesConstructed: number }
        components?: { machine?: { ready?: boolean } }
      }
      expect(version.process.liveHost).toBeNull()
      expect(version.process.registriesConstructed - constructedBefore).toBe(0)
      expect(version.components?.machine?.ready).toBe(true)
    }, 60_000)

    it('serves /client through the pipe, the same-machine rule decided in the child', async () => {
      const client = await openFeedClient(clientUrl(), headers())
      try {
        expect((await client.frame('welcome')).type).toBe('welcome')
      } finally {
        await client.close()
      }
      // A client app on another machine over plain HTTP is refused, and a forged same-machine
      // fact changes nothing: the parent strips relay headers before it adds its own.
      const remote = { ...headers(), 'x-forwarded-for': '203.0.113.9' }
      const refused = await upgradeAnswer(clientUrl(), remote)
      expect(refused).not.toBe('open')
      const forged = await upgradeAnswer(clientUrl(), {
        ...remote,
        [RELAY_SAME_MACHINE_HEADER]: '1',
        [RELAY_CLIENT_ADDRESS_HEADER]: '127.0.0.1',
      })
      expect(forged).toEqual(refused)
      expect(server.machineChild?.status().sockets).toBe(0)
    }, 60_000)

    it('connects an authenticated daemon through the machine child with a loopback publicUrl and dev feed', async () => {
      const store = server.permanent?.data.store
      if (!store) throw new Error('the parent has no permanent workspace')
      const admin = await store.users.earliestAdmin()
      if (!admin) throw new Error('the parent has no administrator')
      await store.machines.upsertMachine({
        id: JOINER.id,
        name: 'Development joiner',
        hostname: 'joiner.example.test',
        tokenHash: sha256(JOINER.token),
        ownerUserId: asUserId(admin.id),
        assignment: { server: false, agentExecution: true },
      })
      const socket = await dialDaemon()
      expect(server.machineChild?.status().ready).toBe(true)
      expect(server.machineChild?.status().restarts).toBe(0)
      socket.terminate()
    }, 60_000)

    it("passes the update rollout's procedures to the machine child, the rest answered here", async () => {
      const get = async (procedure: string) =>
        await fetch(`${origin()}/trpc/${procedure}?input=%7B%7D`, { headers: headers() })
      // The fleet reads the rollout, which only the machine child holds: answered through it.
      const fleet = await get('updates.fleet')
      expect(fleet.status).toBe(200)
      const body = (await fleet.json()) as { result?: { data?: { machines?: unknown } } }
      expect(body.result?.data).toBeDefined()
      // A batch splits at the procedure: the rollout's call goes to the child, the other is the
      // parent's own.
      const batch = await fetch(
        `${origin()}/trpc/updates.fleet,setup.info?batch=1&input=${encodeURIComponent('{"0":{},"1":{}}')}`,
        { headers: headers() },
      )
      expect(batch.status).toBe(200)
      const answers = (await batch.json()) as { result?: unknown; error?: unknown }[]
      expect(answers.map((answer) => answer.error)).toEqual([undefined, undefined])
      // The child's private listener answers only those procedures.
      const own = await server.machineChild?.fetch('/trpc/setup.info?input=%7B%7D')
      expect(own?.status).toBe(404)
      const rollout = await server.machineChild?.fetch('/trpc/updates.fleet?input=%7B%7D')
      expect(rollout).toBeDefined()
      expect(rollout?.status).not.toBe(404)
    }, 60_000)

    it('answers /health and tRPC while the machine child is killed, restarts it, and a client reconnects', async () => {
      const client = await openFeedClient(clientUrl(), headers())
      await client.frame('welcome')
      const before = machinePid() as number
      const restartsBefore = server.machineChild?.status().restarts ?? 0
      const killedAt = Date.now()
      process.kill(before, 'SIGKILL')
      // The client's leg closes as a restart, which a client app reconnects after.
      await until('the client leg to close', () => client.closedWith() !== undefined)
      expect(client.closedWith()?.code).toBe(1012)
      // The parent answers at once, with no machine child.
      const health = await fetch(`${origin()}/health`)
      expect(health.status).toBe(200)
      const trpc = await fetch(`${origin()}/trpc/setup.info?input=%7B%7D`, {
        headers: { ...TRPC_REQUEST_HEADERS, origin: origin() },
      })
      expect(trpc.status).toBe(200)
      await until(
        'the machine child to restart',
        () =>
          server.machineChild?.status().ready === true &&
          machinePid() !== undefined &&
          machinePid() !== before,
      )
      expect(alive(before)).toBe(false)
      expect(server.machineChild?.status().restarts).toBe(restartsBefore + 1)
      const again = await openFeedClient(clientUrl(), headers())
      try {
        await again.frame('welcome')
      } finally {
        await again.close()
      }
      // For the report: from the kill to a client's welcome again.
      console.log(`machine child recovered (${engine}): ${Date.now() - killedAt} ms`)
    }, 120_000)

    // G5 (POD-9201): the machine child runs the move, so a crash after the commit was sent kills
    // it alone. No start of the parent settles the journal: the child's own start must.
    it.each([
      'machine',
      'hosted',
    ] as const)('a move to a %s target whose child died after the commit waits for recovery', async (kind) => {
      const store = server.permanent?.data.store
      if (!store) throw new Error('the parent has no permanent workspace')
      const publicUrl =
        kind === 'machine' ? 'https://podium.example.com' : 'https://cloud.example.com'
      const id = `op-moved-${kind}`
      const target =
        kind === 'machine'
          ? { targetMachineId: asMachineId('target-1') }
          : {
              hosted: {
                kind: 'hosted',
                origin: publicUrl,
                grantSha256: 'a'.repeat(64),
                moverMemberId: 'user:mover',
                appUrl: 'https://app.example.com',
              },
            }
      const record = {
        operationId: id,
        phase: 'preparing',
        bytesCopied: 0,
        totalBytes: 0,
        transferId: `transfer-${kind}`,
        ...target,
        publicUrl,
        bindHost: '127.0.0.1',
        port: 443,
        sourceMachineId: asMachineId('source-1'),
        sourceInstanceId: 'source-instance',
        packageDir: join(root, 'package'),
        manifest: null,
        idempotencyKey: `transfer-${kind}`,
        targetProof: false,
        sourceConnected: false,
      } as TransferRecord
      await store.operations.insert({
        id,
        kind: 'server-move',
        exclusionGroup: 'lifecycle',
        state: 'running',
        createdAt: 1,
        startedAt: 1,
        updatedAt: 1,
        steps: [
          { id: 'fence', title: 'Pausing this server', state: 'running' },
          { id: 'cutover', title: 'Switching servers', state: 'pending' },
        ],
        details: { transferId: record.transferId, _handoff: { stepId: 'fence', sealedAt: 1 } },
        awaiting: [],
        deferred: [],
        error: null,
      })
      rmSync(join(root, '.server-transfer'), { recursive: true, force: true })
      const journal = new TransferJournal(join(root, '.server-transfer'))
      journal.begin(record)
      for (const state of [
        'staged',
        'validated',
        'fence-pending',
        'source-fenced',
        'committing',
      ] as const)
        journal.transition(state)

      const before = machinePid() as number
      process.kill(before, 'SIGKILL')
      await until(
        'the machine child to restart',
        () =>
          server.machineChild?.status().ready === true &&
          machinePid() !== undefined &&
          machinePid() !== before,
      )
      expect(journal.read()?.state).toBe('commit-uncertain')
      const input = encodeURIComponent(JSON.stringify({ group: 'lifecycle' }))
      const active = await fetch(`${origin()}/trpc/operations.active?input=${input}`, {
        headers: headers(),
      })
      expect(active.status).toBe(200)
      const body = (await active.json()) as { result: { data: unknown } }
      expect(body.result.data).toMatchObject({
        id,
        state: 'waiting',
        awaiting: [{ id: SERVER_MOVE_RECOVERY_ACTION, required: true }],
      })

      // The whole server restarts now, into recovery. Its machines come back over `/daemon`, or
      // no recovery could tell them where the server went; and the question can be answered.
      await server.close()
      server = await boot()
      expect(server.recoveryOnly).toBe(true)
      const daemon = await dialDaemon()
      try {
        const answer = await fetch(`${origin()}/trpc/operations.settleAsk`, {
          method: 'POST',
          headers: { ...headers(), 'content-type': 'application/json' },
          body: JSON.stringify({ id, actionId: SERVER_MOVE_RECOVERY_ACTION }),
        })
        expect(answer.status).toBe(200)
        // Neither target can be asked here: nothing is decided and the question stays.
        expect(await answer.json()).toMatchObject({
          result: { data: { handled: true, result: { outcome: 'still-uncertain' } } },
        })
        expect(journal.read()?.state).toBe('commit-uncertain')
        expect(daemon.readyState).toBe(WebSocket.OPEN)
      } finally {
        daemon.terminate()
      }

      rmSync(join(root, '.server-transfer'), { recursive: true, force: true })
      await server.close()
      server = await boot()
      await server.permanent?.data.store.operations.markTerminal(id, 'failed', 2)
    }, 180_000)
  })
}

describe('the development feed across the machine process boundary', () => {
  it('publishes in the machine child, serves through the parent, and resolves updates.start afresh', async () => {
    const root = mkdtempSync(join(tmpdir(), 'machine-feed-'))
    const previous = setEnv(root, undefined)
    let server: ServerHandle | undefined
    let consumer: WebSocket | undefined
    try {
      // A tiny source checkout and an already signed build exercise the real approval,
      // snapshot, recovery and publication path without compiling another Podium binary.
      const source = join(root, 'source')
      const put = (path: string, body: string | Buffer) => {
        mkdirSync(join(source, path, '..'), { recursive: true })
        writeFileSync(join(source, path), body)
      }
      put('package.json', JSON.stringify({ name: 'feed-fixture', version: '9.0.0' }))
      execFileSync(process.execPath, ['install', '--ignore-scripts'], { cwd: source })
      put('.gitignore', 'dist-bun/\nnode_modules/\n')
      put(
        'packages/protocol/src/version.ts',
        readFileSync(new URL('../../../packages/protocol/src/version.ts', import.meta.url)),
      )
      for (const migration of readdirSync(new URL('./migrations/drizzle/', import.meta.url), {
        withFileTypes: true,
      })) {
        if (migration.isDirectory())
          put(`apps/server/src/migrations/drizzle/${migration.name}/migration.sql`, '')
      }
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: source, encoding: 'utf8' }).trim()
      git('init', '--quiet')
      git('add', '.')
      git(
        '-c',
        'user.name=Feed Fixture',
        '-c',
        'user.email=person@example.com',
        'commit',
        '--quiet',
        '-m',
        'Development feed fixture',
      )
      const baselineSha = git('rev-parse', '--short=7', 'HEAD')
      put('CHANGELOG.md', '# Fixture\n\n## [Unreleased]\n\nDevelopment feed update.\n')
      git('add', '.')
      git(
        '-c',
        'user.name=Feed Fixture',
        '-c',
        'user.email=person@example.com',
        'commit',
        '--quiet',
        '-m',
        'Next development release',
      )
      process.env.PODIUM_DEV_SOURCE_ROOT = source
      saveConfig({ mode: 'server', updateChannel: 'dev' })

      // Only the upstream shell document is stubbed. All requests to the local feed
      // use real HTTP, including the publisher's refresh and the update-start resolve.
      const preload = join(root, 'shell-feed.js')
      writeFileSync(
        preload,
        `
const originalFetch = globalThis.fetch
const shell = ${JSON.stringify({
          version: '9.0.0-dev.1',
          bridgeVersion: 1,
          platforms: {
            'linux-x86_64': {
              url: 'https://github.com/madeinorbit/podium/releases/download/dev/Podium.AppImage',
              signature: 'fixture-shell-signature',
            },
          },
        })}
globalThis.fetch = Object.assign(async (input, init) => {
  const url = input instanceof Request ? input.url : String(input)
  if (url.startsWith('https://') && url.endsWith('/dev/latest.json')) return Response.json(shell)
  return originalFetch(input, init)
}, originalFetch)
`,
      )
      const reservation = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
      const port = reservation.port as number
      await reservation.stop(true)
      server = await startServer({
        port,
        syncChild: 'off',
        backgroundWorker: 'off',
        skipSyncWorkerForTests: true,
        machineChild: {
          command: () => {
            const command = machineChildCommand({ location: storeLocation(), publicPort: port })
            return {
              ...command,
              args: ['--preload', preload, ...(command.args ?? [])],
              env: { ...command.env, PODIUM_SOURCE_SHA: baselineSha },
            }
          },
        },
      })
      const origin = `http://127.0.0.1:${server.port}`
      const manifestUrl = `${origin}/updates/feed/dev/podium-update.json`
      const token = readOrCreateDevArtifactToken(root)
      const credential = { authorization: `Bearer ${token}` }
      const get = async (procedure: string) => {
        const answer = await fetch(`${origin}/trpc/${procedure}`, {
          headers: { ...TRPC_REQUEST_HEADERS, origin },
        })
        expect(answer.status).toBe(200)
        return (await answer.json()).result.data
      }
      const post = (procedure: string, input: unknown) =>
        fetch(`${origin}/trpc/${procedure}`, {
          method: 'POST',
          headers: { origin, 'content-type': 'application/json' },
          body: JSON.stringify(input),
        })
      expect(server.hosts.live).toBeUndefined()
      expect(server.machineChild?.status().pid).toBeGreaterThan(0)
      expect(server.machineChild?.status().pid).not.toBe(process.pid)
      // Authentication must run even before anything has been published.
      expect((await fetch(manifestUrl)).status).toBe(401)
      expect((await fetch(manifestUrl, { headers: credential })).status).toBe(404)

      const proposal = await get('updates.proposal')
      expect(proposal).toMatchObject({
        state: 'pending',
        headSha: git('rev-parse', '--short=7', 'HEAD'),
      })
      const { privateKey } = await server.database.updateSigningKey({ allowCreate: false })
      const platform = developmentPlatformTarget()
      const bytes = Buffer.from('signed development bundle fixture')
      const signature = sign(
        null,
        bytes,
        createPrivateKey({
          key: Buffer.from(privateKey, 'base64'),
          format: 'der',
          type: 'pkcs8',
        }),
      ).toString('base64')
      const buildId = mintBuildId('20261214T000000Z', proposal.headSha)
      const file = devBundleFileName(proposal.version, '20261214T000000Z', platform)
      prepareBuildRecordDir(root, buildId)
      writeFileSync(join(buildBundlesDir(root, buildId), file), bytes)
      writeFileSync(join(buildBundlesDir(root, buildId), `${file}.sig`), signature)
      writeBuildRecord(root, {
        recordVersion: 1,
        buildId,
        approvedSha: proposal.headSha,
        version: proposal.version,
        platforms: [platform],
        client: null,
        artifacts: [
          {
            platform,
            file,
            size: bytes.length,
            digest: `sha256-${createHash('sha256').update(bytes).digest('base64')}`,
            signature,
          },
        ],
        signingKeyFingerprint: devBundleKeyFingerprint(privateKey),
        startedAt: '2026-12-14T00:00:00.000Z',
        outcome: 'signed',
        outcomeAt: '2026-12-14T00:00:00.000Z',
      })
      const approved = await post('updates.approveProposal', {
        headSha: proposal.headSha,
        version: proposal.version,
      })
      expect(approved.status).toBe(200)
      await until('the machine child to publish the signed build', async () => {
        const current = await get('updates.proposal')
        if (current?.state === 'failed') throw new Error(current.failure.logs)
        return readBuildRecord(root, buildId)?.outcome === 'published'
      })

      const manifest = await fetch(manifestUrl, { headers: credential })
      expect(manifest.status).toBe(200)
      expect(manifest.headers.get('cache-control')).toBe('no-store')
      const target = UpdateTarget.parse(await manifest.json())
      expect(target.version).toBe(proposal.version)
      expect((await fetch(`${manifestUrl}?token=${token}`)).status).toBe(200)
      const artifact = target.artifacts.headless?.platforms[platform]
      if (!artifact) throw new Error('the published feed has no host artifact')
      expect((await fetch(artifact.url.split('?')[0] as string)).status).toBe(401)
      expect((await fetch(`${artifact.url}-wrong`)).status).toBe(401)
      const head = await fetch(artifact.url, { method: 'HEAD' })
      expect(head.status).toBe(200)
      expect(head.headers.get('content-length')).toBe(String(bytes.length))
      expect(await head.text()).toBe('')
      const download = await fetch(artifact.url)
      expect(download.status).toBe(200)
      expect(Buffer.from(await download.arrayBuffer())).toEqual(bytes)
      const desktop = await fetch(`${origin}/updates/feed/dev/latest.json`)
      expect(desktop.status).toBe(200)
      expect(desktop.headers.get('x-podium-desktop-channel')).toBe('dev')
      expect((await get('updates.fleet')).targetVersion).toBe(proposal.version)

      // One installed consumer makes the new release actionable. It only speaks
      // the handshake; no fixture process installs or executes the signed bytes.
      const store = server.permanent?.data.store
      if (!store) throw new Error('the parent has no permanent workspace')
      const admin = await store.users.earliestAdmin()
      if (!admin) throw new Error('the parent has no administrator')
      const machineId = asMachineId('dev-feed-consumer')
      const machineToken = 'dev-feed-consumer-token'
      await store.machines.upsertMachine({
        id: machineId,
        name: 'Development consumer',
        hostname: 'consumer.example.test',
        tokenHash: sha256(machineToken),
        ownerUserId: asUserId(admin.id),
        assignment: { server: false, agentExecution: true },
      })
      await store.machines.setMachineInventory(
        machineId,
        JSON.stringify({
          os: process.platform,
          arch: process.arch,
          agents: [],
          tools: [],
        }),
      )
      const dialer = createHandshakeDialer({
        peerRole: 'machine',
        credential: { kind: 'machineToken', token: machineToken, machineHint: machineId },
        caps: ['update.delivery.feed'],
        build: { appVersion: '0.1.0', installKind: 'installed' },
      })
      const socket = new WebSocket(liveDial(`ws://127.0.0.1:${server.port}/daemon`))
      consumer = socket
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('consumer handshake timed out')), 15_000)
        const finish = (error?: Error) => {
          clearTimeout(timer)
          if (error) reject(error)
          else resolve()
        }
        socket.once('open', () => socket.send(JSON.stringify(dialer.hello())))
        socket.once('error', finish)
        socket.once('close', () => finish(new Error('consumer closed before handshake')))
        socket.on('message', (raw: Buffer) => {
          const step = dialer.receive(raw.toString())
          if (step.action === 'established') finish()
          else if (step.action !== 'deliver') finish(new Error(`consumer handshake ${step.action}`))
        })
      })
      await until('the child to observe the consumer', async () =>
        (await get('updates.fleet')).allMachines.some(
          (machine: { id: string; online: boolean }) => machine.id === machineId && machine.online,
        ),
      )

      // Start must re-read the feed even with a standing target already cached.
      // Then it must recover and plan against the newly published development release.
      const manifestPath = join(source, 'dist-bun/podium-update.json')
      const published = readFileSync(manifestPath)
      writeFileSync(manifestPath, '')
      try {
        const missing = await post('updates.start', {})
        expect(missing.status).toBe(412)
        expect((await missing.json()).error.message).toContain('release manifest returned HTTP 404')
      } finally {
        writeFileSync(manifestPath, published)
      }
      const started = await post('updates.start', {})
      const answer = await started.json()
      expect(started.status).toBe(200)
      expect(answer.result.data.operationId).toBeString()
      const operation = await server.permanent?.data.store.operations.get(
        answer.result.data.operationId,
      )
      expect(operation?.operation?.details).toMatchObject({
        target: { version: proposal.version, trust: 'instance' },
      })
      const canceled = await post('operations.cancel', { id: answer.result.data.operationId })
      expect(canceled.status).toBe(200)
      await until(
        'the fixture update to stop',
        async () =>
          (await store.operations.get(answer.result.data.operationId))?.operation?.state ===
          'canceled',
      )
    } finally {
      consumer?.terminate()
      await server?.close()
      restoreEnv(previous)
      rmSync(root, { recursive: true, force: true })
    }
  }, 180_000)
})

describe('development artifact origin warnings', () => {
  it.each([
    ['config.publicUrl', undefined, 'loopback or unspecified address'],
    ['PODIUM_DEV_ARTIFACT_BASE_URL', 'not a URL', 'valid HTTP(S) URL'],
  ] as const)(
    'keeps the machine role running and warns about unusable %s',
    async (setting, override, reason) => {
      const root = mkdtempSync(join(tmpdir(), 'machine-dev-origin-'))
      const previous = setEnv(root, undefined)
      const warnings: LogRecord[] = []
      const removeSink = addSink({
        name: 'development-origin-test',
        minLevel: 'warn',
        write: (record) => warnings.push(record),
      })
      let server: ServerHandle | undefined
      try {
        if (override !== undefined) process.env.PODIUM_DEV_ARTIFACT_BASE_URL = override
        saveConfig({ mode: 'server', publicUrl: 'http://127.0.0.1:18787', updateChannel: 'dev' })
        server = await startServer({
          port: 0,
          apiAndMachineInOneProcessForTests: true,
          backgroundWorker: 'off',
          skipSyncWorkerForTests: true,
        })
        expect(server.roles.has('machine')).toBe(true)
        expect((await fetch(`http://127.0.0.1:${server.port}/ready`)).status).toBe(200)
        const originWarnings = warnings.filter((record) =>
          record.msg.includes('publisher is local-only'),
        )
        expect(originWarnings).toHaveLength(1)
        expect(originWarnings[0]).toMatchObject({
          level: 'warn',
          msg: expect.stringContaining(setting),
          reason: expect.stringContaining(reason),
        })
      } finally {
        await server?.close()
        removeSink()
        restoreEnv(previous)
        rmSync(root, { recursive: true, force: true })
      }
    },
    120_000,
  )
})

describe('a self-hosted parent in a process of its own', () => {
  it.each([
    'systemd',
    'detached',
  ] as const)('logs each child warning through its %s sink when the parent dies', async (loggingMode) => {
    const root = mkdtempSync(join(tmpdir(), 'machine-child-parent-'))
    writeFileSync(
      join(root, 'config.json'),
      JSON.stringify({
        configVersion: 2,
        mode: 'server',
        publicUrl: 'http://127.0.0.1:18787',
        updateChannel: 'dev',
      }),
    )
    const env: Record<string, string | undefined> = {
      ...process.env,
      PODIUM_STATE_DIR: root,
      PODIUM_MODE: 'server',
      PODIUM_DEVELOPMENT: '1',
      PODIUM_LOGGING_MODE: loggingMode,
      PODIUM_LOG_LEVEL: 'warn',
      // The parent's declaration must win over the child's inferred mode.
      PODIUM_RUN_MODE: loggingMode === 'systemd' ? 'detached' : undefined,
      PODIUM_UPDATE_FEED_POLLING: 'off',
      PODIUM_DEV_SOURCE_ROOT: fileURLToPath(new URL('../../../', import.meta.url)),
    }
    delete env[DATABASE_URL_ENV]
    delete env.PODIUM_DEV_ARTIFACT_BASE_URL
    delete env.PODIUM_PUBLIC_URL
    delete env.NOTIFY_SOCKET
    const parent = Bun.spawn(
      [
        process.execPath,
        '--conditions=@podium/source',
        fileURLToPath(new URL('./test-support/machine-child-parent.ts', import.meta.url)),
      ],
      { env, stdout: 'pipe', stderr: 'pipe' },
    )
    let output = ''
    const stdout = (async () => {
      const reader = parent.stdout.getReader()
      const decoder = new TextDecoder()
      while (true) {
        const { value, done } = await reader.read()
        if (done) return output
        output += decoder.decode(value, { stream: true })
      }
    })()
    const stderr = new Response(parent.stderr).text()
    let children: number[] = []
    try {
      let port = 0
      await until('the parent to announce its port', () => {
        if (parent.exitCode !== null) throw new Error(`parent exited: ${output}`)
        const line = output.split('\n').find((line) => /^\{"port":\d+\}$/.test(line))
        if (!line) return false
        port = (JSON.parse(line) as { port: number }).port
        return true
      })
      expect((await fetch(`http://127.0.0.1:${port}/ready`)).status).toBe(200)
      children = (await new Response(Bun.spawn(['pgrep', '-P', String(parent.pid)]).stdout).text())
        .split('\n')
        .filter((line) => line !== '')
        .map(Number)
      // Sync, machine, background worker.
      expect(children.length).toBe(3)
      parent.kill('SIGKILL')
      await parent.exited
      await until('every child to exit', () => children.every((pid) => !alive(pid)))
      const text = await stdout
      const records = (source: string) =>
        source
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as LogRecord)
      for (const [role, ns, name] of [
        ['machine', 'server:machine-child', 'machine process'],
        ['sync', 'server:sync-child', 'Sync process'],
        ['worker', 'server:background-worker', 'background worker'],
      ] as const) {
        const path = join(root, 'logs', `${role}.ndjson`)
        const rows = records(loggingMode === 'systemd' ? text : readFileSync(path, 'utf8'))
        const message = `the server that started this ${name} is gone; exiting`
        const orphanWarnings = rows.filter((record) => record.ns === ns && record.msg === message)
        expect(orphanWarnings).toHaveLength(1)
        expect(orphanWarnings[0]).toMatchObject({
          role,
          level: 'warn',
          msg: message,
          v: expect.any(String),
        })
        if (loggingMode === 'systemd') expect(existsSync(path)).toBe(false)
      }
      const warnings = (
        loggingMode === 'systemd'
          ? text
          : readFileSync(join(root, 'logs', 'machine.ndjson'), 'utf8')
      )
        .split('\n')
        .filter((line) => line.includes('publisher is local-only'))
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('config.publicUrl')
      expect(warnings[0]).toContain('loopback or unspecified address')
      expect(await stderr).not.toContain('publisher is local-only')
      if (loggingMode === 'detached') expect(text).not.toContain('"ns":')
    } finally {
      if (parent.exitCode === null) parent.kill('SIGKILL')
      await parent.exited
      for (const pid of children) {
        if (alive(pid)) process.kill(pid, 'SIGKILL')
      }
      await stdout
      await stderr
      rmSync(root, { recursive: true, force: true })
    }
  }, 180_000)
})
