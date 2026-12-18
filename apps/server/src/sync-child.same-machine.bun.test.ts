/**
 * The same-machine sign-in rule through the Sync child (POD-7767, acceptance 10 and 11). The core
 * test cluster runs hosted, where the rule is off; this file boots a SELF-HOSTED server with a host
 * machine, as an installation runs, and its production Sync child, so the rule is live on both
 * sides of the pipe: the main process works out the connection facts, the child reads them on its
 * private socket and resolves the sign-in by them.
 *
 * Each request is asked of `/feed` (through the pipe and the Sync child) and of `/client` (through
 * the pipe and the machine child, POD-8168), and both answers must agree: a same-machine request with no sign-in is admitted
 * by the rule, a remote one over plain HTTP is refused, and a remote one that forges the
 * same-machine header is refused as well.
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
import { liveDial } from './test-support/live-dial'
import { bunPgTestDatabase } from './test-support/pg-test-host'

async function until(what: string, check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 30_000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`)
    await Bun.sleep(20)
  }
}

/** What an upgrade request is answered with: the refusal's status and body, or `open`. */
async function upgradeAnswer(
  url: string,
  headers: Readonly<Record<string, string>>,
): Promise<{ status: number; body: string } | 'open'> {
  const socket = new WebSocket(liveDial(url), { headers: { ...headers } })
  return await new Promise((resolve) => {
    socket.on('unexpected-response', (_request, response) => {
      let body = ''
      response.on('data', (chunk: Buffer) => {
        body += chunk.toString()
      })
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body }))
    })
    socket.on('open', () => {
      socket.close()
      resolve('open')
    })
    socket.on('error', () => {})
  })
}

for (const engine of ['sqlite', 'pg'] as const) {
  describe(`the same-machine rule through the Sync child (${engine})`, () => {
    let root: string
    let server: ServerHandle
    let pg: Awaited<ReturnType<typeof bunPgTestDatabase>> | undefined
    const previous = new Map<string, string | undefined>()
    const url = (path: '/feed' | '/client') =>
      `ws://127.0.0.1:${server.port}${path}?cap=${CAP_SYNC_HTTP_V1}`
    const origin = () => ({ origin: `http://127.0.0.1:${server.port}` })
    // A client app on another machine behind no trusted proxy: the forwarding header alone makes
    // the request not host-local.
    const remote = () => ({ ...origin(), 'x-forwarded-for': '203.0.113.9' })

    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), 'sync-child-same-machine-'))
      for (const key of [
        'PODIUM_STATE_DIR',
        DATABASE_URL_ENV,
        'PODIUM_MODE',
        'PODIUM_UPDATE_FEED_POLLING',
        'PODIUM_DEV_SOURCE_ROOT',
      ])
        previous.set(key, process.env[key])
      process.env.PODIUM_STATE_DIR = root
      process.env.PODIUM_MODE = 'all-in-one'
      process.env.PODIUM_UPDATE_FEED_POLLING = 'off'
      process.env.PODIUM_DEV_SOURCE_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
      if (engine === 'pg') {
        pg = await bunPgTestDatabase()
        process.env[DATABASE_URL_ENV] = pg.url
      } else delete process.env[DATABASE_URL_ENV]
      server = await startServer({
        port: 0,
        // The production commands: `scripts/cli.ts` answers PODIUM_SYNC_CHILD and
        // PODIUM_MACHINE_CHILD, self-hosted; `/client` is the machine child's (POD-8168).
        syncChild: 'child',
        machineChild: 'child',
        skipSyncWorkerForTests: true,
      })
      await until('the Sync child to be ready', () => server.syncChild?.status().ready === true)
    }, 120_000)

    afterAll(async () => {
      await server?.close()
      await pg?.drop()
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      if (root) rmSync(root, { recursive: true, force: true })
    }, 60_000)

    it('admits a same-machine request with no sign-in on /feed as on /client, and serves it', async () => {
      // The fresh server has one member and no password: the rule admits the sole member.
      const onClient = await upgradeAnswer(url('/client'), origin())
      const onFeed = await upgradeAnswer(url('/feed'), origin())
      expect(onClient).toBe('open')
      expect(onFeed).toBe('open')
      const feed = await openFeedClient(url('/feed'), origin())
      try {
        const welcome = await feed.frame('welcome')
        expect(welcome.kindTokens).toBeDefined()
        await feed.frame('feedResume')
      } finally {
        await feed.close()
      }
    }, 60_000)

    it('refuses a remote request over plain HTTP on /feed as on /client', async () => {
      const onClient = await upgradeAnswer(url('/client'), remote())
      const onFeed = await upgradeAnswer(url('/feed'), remote())
      expect(onClient).not.toBe('open')
      expect(onFeed).not.toBe('open')
      expect((onFeed as { status: number }).status).toBe((onClient as { status: number }).status)
    }, 60_000)

    it('refuses a remote request that forges the same-machine fact', async () => {
      const forged = {
        ...remote(),
        [RELAY_SAME_MACHINE_HEADER]: '1',
        [RELAY_CLIENT_ADDRESS_HEADER]: '127.0.0.1',
      }
      const onClient = await upgradeAnswer(url('/client'), forged)
      const onFeed = await upgradeAnswer(url('/feed'), forged)
      expect(onFeed).not.toBe('open')
      expect(onFeed).toEqual(await upgradeAnswer(url('/feed'), remote()))
      expect((onFeed as { status: number }).status).toBe((onClient as { status: number }).status)
    }, 60_000)
  })
}
