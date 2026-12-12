/**
 * THE MACHINE CHILD (POD-8168). A self-hosted server runs its `machine` role in a child process of
 * its own: the parent (roles `api` and `worker`) owns the one public port and pipes `/client`,
 * `/daemon`, `/machine` and `/desktop-stream/` to the child, as it pipes `/feed` to the Sync
 * child. This file boots that shape with the production child commands, on SQLite and Postgres:
 *
 *  - the parent holds no session object, and its children are processes of their own;
 *  - `/client` is served through the pipe, and the same-machine rule is the child's, read from
 *    the facts the parent relays (a forged fact is refused);
 *  - a SIGKILL of the machine child leaves `/health` and tRPC answering at once; the child
 *    restarts and a client reconnects;
 *  - killing the parent ends every child (by pid), from a parent in a process of its own.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CAP_SYNC_HTTP_V1 } from '@podium/protocol'
import WebSocket from 'ws'
import { RELAY_CLIENT_ADDRESS_HEADER, RELAY_SAME_MACHINE_HEADER } from './gateway/relay-facts'
import { type ServerHandle, startServer } from './server'
import { DATABASE_URL_ENV } from './store'
import { openFeedClient } from './test-support/core-test-cluster'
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
  const socket = new WebSocket(url, { headers: { ...headers } })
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
] as const

function setEnv(root: string, databaseUrl: string | undefined): Map<string, string | undefined> {
  const previous = new Map<string, string | undefined>()
  for (const key of ENV_KEYS) previous.set(key, process.env[key])
  process.env.PODIUM_STATE_DIR = root
  process.env.PODIUM_MODE = 'all-in-one'
  process.env.PODIUM_UPDATE_FEED_POLLING = 'off'
  process.env.PODIUM_DEV_SOURCE_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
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
    const origin = () => `http://127.0.0.1:${server.port}`
    const clientUrl = () => `ws://127.0.0.1:${server.port}/client?cap=${CAP_SYNC_HTTP_V1}`
    const headers = () => ({ origin: origin() })
    const machinePid = () => server.machineChild?.status().pid

    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), 'machine-child-'))
      if (engine === 'pg') pg = await bunPgTestDatabase()
      previous = setEnv(root, pg?.url)
      server = await startServer({
        port: 0,
        // The production commands: `scripts/cli.ts` answers PODIUM_SYNC_CHILD and
        // PODIUM_MACHINE_CHILD.
        syncChild: 'child',
        machineChild: 'child',
        backgroundWorker: 'off',
        skipSyncWorkerForTests: true,
      })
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
      expect(version.process.registriesConstructed).toBe(0)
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
        headers: { origin: origin() },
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
  })
}

describe('a self-hosted parent in a process of its own', () => {
  it('takes its Sync, machine and background worker children with it when it is killed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'machine-child-parent-'))
    const env: Record<string, string | undefined> = {
      ...process.env,
      PODIUM_STATE_DIR: root,
      PODIUM_MODE: 'all-in-one',
      PODIUM_UPDATE_FEED_POLLING: 'off',
      PODIUM_DEV_SOURCE_ROOT: fileURLToPath(new URL('../../../', import.meta.url)),
    }
    delete env[DATABASE_URL_ENV]
    const parent = Bun.spawn(
      [
        process.execPath,
        '--conditions=@podium/source',
        fileURLToPath(new URL('./test-support/machine-child-parent.ts', import.meta.url)),
      ],
      { env, stdout: 'pipe', stderr: 'inherit' },
    )
    try {
      const reader = parent.stdout.getReader()
      let text = ''
      while (!text.includes('\n')) {
        const { value, done } = await reader.read()
        if (done) throw new Error('the parent exited before it was ready')
        text += new TextDecoder().decode(value)
      }
      const { port } = JSON.parse(text.split('\n')[0] as string) as { port: number }
      expect((await fetch(`http://127.0.0.1:${port}/ready`)).status).toBe(200)
      const children = (
        await new Response(Bun.spawn(['pgrep', '-P', String(parent.pid)]).stdout).text()
      )
        .split('\n')
        .filter((line) => line !== '')
        .map(Number)
      // Sync, machine, background worker.
      expect(children.length).toBe(3)
      parent.kill('SIGKILL')
      await parent.exited
      await until('every child to exit', () => children.every((pid) => !alive(pid)))
    } finally {
      if (parent.exitCode === null) parent.kill('SIGKILL')
      rmSync(root, { recursive: true, force: true })
    }
  }, 180_000)
})
