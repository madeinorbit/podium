/** Process readiness on real Postgres and SQLite stores; no public release feed is needed. */
import { expect, spyOn, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { asWorkspaceId } from '@podium/model'
import type { UpdateTarget } from '@podium/protocol'
import { openDatabase } from '@podium/runtime/sqlite'
import { UPDATE_SIGNING_KEY_SECRETS } from '@podium/runtime/update-signing-key'
import { TransferJournal } from './modules/server-transfer/journal'
import { ChannelTargets } from './modules/updates/channel-targets'
import { type ServerHandle, startServer } from './server'
import { startSyncProcess } from './sync-process'
import { startDatabase } from './test-support/many-workspaces/cluster'
import { FakeDaemon } from './test-support/many-workspaces/driver'
import { provisionWorkspaces } from './test-support/many-workspaces/provision'
import { connectPgTest } from './test-support/pg-test-database'

const KEYS = [
  'NODE_ENV',
  'PODIUM_STATE_DIR',
  'PODIUM_DATABASE_URL',
  'PODIUM_DATABASE_DIRECT_URL',
  'PODIUM_DATABASE_MIGRATE_AT_BOOT',
  'PODIUM_VAULT_KEY_FILE',
  'PODIUM_MODE',
  'PODIUM_CONNECT',
  'PODIUM_UPDATE_FEED_POLLING',
  'PODIUM_DEV_SOURCE_ROOT',
  'PODIUM_DEVELOPMENT',
  'PODIUM_SERVER_ROLES',
  'PODIUM_METRICS',
  'PODIUM_METRICS_PORT',
  'PODIUM_WAKE_UP_POLL_MS',
]

function fixture() {
  const saved = new Map(KEYS.map((key) => [key, process.env[key]]))
  const root = mkdtempSync(join(tmpdir(), 'process-ready-'))
  for (const key of KEYS) delete process.env[key]
  Object.assign(process.env, {
    NODE_ENV: 'test',
    PODIUM_STATE_DIR: root,
    PODIUM_MODE: 'server',
    PODIUM_CONNECT: 'off',
    PODIUM_UPDATE_FEED_POLLING: 'on',
    PODIUM_DEVELOPMENT: '1',
  })
  return {
    root,
    close() {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(root, { recursive: true, force: true })
    },
  }
}

function deferred() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 15_000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('readiness probe timed out')
    await delay(10)
  }
}

const options = {
  port: 0,
  hostMachine: false as const,
  backgroundWorker: 'off' as const,
  syncChild: 'off' as const,
  skipSyncWorkerForTests: true,
}

test('hosted Postgres: no instance key or transfer reads, release-only daemon hello, health independent of feeds and ready stops first', async () => {
  const f = fixture()
  const feeds = deferred()
  const refresh = spyOn(ChannelTargets.prototype, 'refreshTargetForPolling').mockImplementation(
    async () => {
      await feeds.promise
      return false
    },
  )
  const journal = spyOn(TransferJournal.prototype, 'read')
  const serve = Bun.serve
  let port: number | undefined
  const listening = spyOn(Bun, 'serve').mockImplementation(((
    opts: Parameters<typeof Bun.serve>[0],
  ) => {
    const native = serve(opts)
    if (native.port) port = native.port
    return native
  }) as typeof Bun.serve)
  let starting: Promise<ServerHandle> | undefined
  let server: ServerHandle | undefined
  let daemon: FakeDaemon | undefined
  let database: Awaited<ReturnType<typeof startDatabase>> | undefined
  try {
    // The many-workspace harness migrates an empty database as a deployment would.
    database = await startDatabase()
    process.env.PODIUM_DATABASE_URL = database.url
    process.env.PODIUM_VAULT_KEY_FILE = join(f.root, 'vault.key')
    writeFileSync(process.env.PODIUM_VAULT_KEY_FILE, `${randomBytes(32).toString('base64')}\n`, {
      mode: 0o600,
    })
    const [workspace] = await provisionWorkspaces(database.url, ['ws_ready_test'])
    if (!workspace) throw new Error('workspace missing')
    // Reading this journal would fail the boot, even before a writable store opens.
    mkdirSync(join(f.root, '.server-transfer'))
    const journalPath = join(f.root, '.server-transfer/journal.json')
    writeFileSync(journalPath, 'must never be parsed on hosted')
    starting = startServer({
      ...options,
      mode: 'hosted',
      identityWithoutSeamForTests: true,
      apiAndMachineInOneProcessForTests: true,
      holdForTests: [asWorkspaceId(workspace.id)],
    })
    let failed: unknown
    void starting.catch((error) => {
      failed = error
    })
    await until(() => {
      if (failed) throw failed
      return port !== undefined
    })
    const origin = `http://127.0.0.1:${port}`
    expect(journal).not.toHaveBeenCalled()
    expect(readFileSync(journalPath, 'utf8')).toBe('must never be parsed on hosted')
    const sql = connectPgTest(database.url)
    try {
      const rows = await sql.unsafe<{ n: string | number }>(
        'SELECT count(*) AS n FROM server_secrets WHERE key IN ($1, $2)',
        [UPDATE_SIGNING_KEY_SECRETS.key, UPDATE_SIGNING_KEY_SECRETS.anchor],
      )
      expect(Number(rows[0]?.n)).toBe(0)
    } finally {
      await sql.close({ timeout: 5 })
    }
    expect(refresh).toHaveBeenCalled()
    expect((await fetch(`${origin}/health`)).status).toBe(200)
    const ready = await fetch(`${origin}/ready`)
    expect(ready.status).toBe(200)
    expect(await ready.json()).toEqual({ ready: true })
    feeds.release()
    server = await starting
    starting = undefined
    listening.mockRestore()
    expect(server.recoveryOnly).toBe(false)
    const targets = server.registry.live.updates.targets
    daemon = new FakeDaemon(workspace, () => origin, {
      foreignRecords: 0,
      foreignBytes: 0,
      foreignDaemonFrames: 0,
    })
    await daemon.connect({
      build: { appVersion: '0.4.1', installKind: 'installed' },
      caps: ['update.delivery.feed'],
    })
    expect(daemon.hellos.length).toBe(1)
    expect(JSON.stringify(daemon.hellos)).not.toContain('updatePubkey')
    expect(JSON.stringify(daemon.hellos)).not.toContain('updateKeyRotations')
    const release: UpdateTarget = {
      version: '999.0.0',
      critical: false,
      trust: 'release',
      artifacts: {
        headless: {
          delivery: 'feed',
          platforms: {
            'linux-x86_64': {
              url: 'https://releases.example.com/daemon.tar.gz',
              digest: 'sha256-fixture',
              signature: 'sig',
            },
          },
        },
      },
    }
    await targets.setTarget('stable', release)
    expect((await server.registry.live.updates.targetFor(workspace.machineId))?.trust).toBe(
      'release',
    )
    const approval = await server.registry.live.updates.authorizeMachine(workspace.machineId, {
      initiator: { kind: 'operator-apply' },
      eligibility: 'the workspace administrator approved this daemon update',
    })
    if (approval.result !== 'granted')
      throw new Error(
        JSON.stringify({
          approval,
          linkedHere: server.registry.live.machines.linkedHere(workspace.machineId),
          fleet: await server.registry.live.updates.observedFleet(),
        }),
      )
    await until(() => daemon?.received().some((frame) => frame.type === 'updateGrant') ?? false)
    const offers = daemon.received().filter((frame) => frame.type === 'updateGrant')
    for (const offer of offers) {
      expect(offer.target.trust).toBe('release')
      expect(offer).not.toHaveProperty('updatePubkey')
    }
    await expect(targets.setTarget('stable', { ...release, trust: 'instance' })).rejects.toThrow(
      'release-trust',
    )
    await daemon.disconnect()
    daemon = undefined
    // Hold the normal drain while the real HTTP listener remains reachable.
    const gate = deferred()
    const live = server.hosts.live
    if (!live) throw new Error('the machine workspace host is missing')
    const close = live.close.bind(live)
    const drain = spyOn(live, 'close').mockImplementation(async () => {
      await gate.promise
      await close()
    })
    const closing = server.close()
    try {
      const stopping = await fetch(`${origin}/ready`)
      expect(stopping.status).toBe(503)
      expect(await stopping.json()).toEqual({ ready: false, reason: 'stopping' })
    } finally {
      gate.release()
      await closing
      drain.mockRestore()
    }
    server = undefined
    // Every pool has the same unbound readiness endpoint, including non-API listeners.
    process.env.PODIUM_METRICS = '1'
    process.env.PODIUM_METRICS_PORT = '0'
    for (const role of ['api', 'machine', 'worker'] as const) {
      const ports: number[] = []
      const bound = spyOn(Bun, 'serve').mockImplementation(((
        opts: Parameters<typeof Bun.serve>[0],
      ) => {
        const listener = serve(opts)
        if (listener.port) ports.push(listener.port)
        return listener
      }) as typeof Bun.serve)
      try {
        server = await startServer({
          ...options,
          mode: 'hosted',
          identityWithoutSeamForTests: true,
          roles: [role],
        })
      } finally {
        bound.mockRestore()
      }
      const poolOrigin = `http://127.0.0.1:${server.port}`
      const poolReady = await fetch(`${poolOrigin}/ready`)
      expect(poolReady.status).toBe(200)
      expect(await poolReady.json()).toEqual({ ready: true })
      expect((await fetch(`${poolOrigin}/health`)).status).toBe(200)
      expect((await fetch(`${poolOrigin}/metrics`)).status).toBe(404)
      await checkScrape(ports, server.port, poolOrigin)
      await server.close()
      server = undefined
    }
    // Hosted never creates an update key (POD-8454): after every pool has booted and served,
    // no `updates.*` row exists. (The sign-in signing secret is checked with a hosted identity
    // seam in workspace-composition.pg.bun.test.ts: this fixture has no seam, so its workspace
    // runs the self-hosted identity core, which makes one.)
    const after = connectPgTest(database.url)
    try {
      const rows = await after.unsafe<{ key: string }>(
        "SELECT key FROM server_secrets WHERE substr(key, 1, 8) = 'updates.'",
      )
      expect(rows.map((row) => row.key)).toEqual([])
    } finally {
      await after.close({ timeout: 5 })
    }
  } finally {
    feeds.release()
    refresh.mockRestore()
    journal.mockRestore()
    listening.mockRestore()
    await daemon?.disconnect()
    await (server ?? (await starting?.catch(() => undefined)))?.close()
    await database?.drop()
    f.close()
  }
}, 120_000)

test('self-hosted SQLite: ready after migration while health still waits on update targets and the instance key is minted', async () => {
  const f = fixture()
  const feeds = deferred()
  const refresh = spyOn(ChannelTargets.prototype, 'refreshTargetForPolling').mockImplementation(
    async () => {
      await feeds.promise
      return false
    },
  )
  const serve = Bun.serve
  let port: number | undefined
  const listening = spyOn(Bun, 'serve').mockImplementation(((
    opts: Parameters<typeof Bun.serve>[0],
  ) => {
    const server = serve(opts)
    port = server.port
    return server
  }) as typeof Bun.serve)
  let server: ServerHandle | undefined
  let starting: Promise<ServerHandle> | undefined
  try {
    starting = startServer({ ...options, apiAndMachineInOneProcessForTests: true })
    // Report boot failures immediately, without an unhandled rejection while probing.
    let failed: unknown
    void starting.catch((error) => {
      failed = error
    })
    await until(() => {
      if (failed) throw failed
      return port !== undefined
    })
    const origin = `http://127.0.0.1:${port}`
    const ready = await fetch(`${origin}/ready`)
    expect(ready.status).toBe(200)
    expect(await ready.json()).toEqual({ ready: true })
    const health = await fetch(`${origin}/health`)
    expect(health.status).toBe(503)
    expect(await health.text()).toBe('resolving update targets')
    const db = openDatabase(join(f.root, 'podium.db'), { readOnly: true })
    try {
      const rows = db
        .prepare('SELECT count(*) AS n FROM server_secrets WHERE key = ?')
        .get(UPDATE_SIGNING_KEY_SECRETS.key) as { n: number } | undefined
      expect(rows?.n).toBe(1)
    } finally {
      db.close()
    }
    expect(existsSync(join(f.root, 'update-signing-key.json'))).toBe(false)
    feeds.release()
    server = await starting
    expect((await fetch(`${origin}/health`)).status).toBe(200)
  } finally {
    feeds.release()
    listening.mockRestore()
    refresh.mockRestore()
    await (server ?? (await starting?.catch(() => undefined)))?.close()
    f.close()
  }
}, 120_000)

test('Sync SQLite: ready after its store opens and stopping from the first moment of stop', async () => {
  const f = fixture()
  const serve = Bun.serve
  const ports: number[] = []
  let native: { stop(closeActiveConnections?: boolean): void | Promise<void> } | undefined
  const listening = spyOn(Bun, 'serve').mockImplementation(((
    opts: Parameters<typeof Bun.serve>[0],
  ) => {
    const server = serve(opts)
    if (server.port) ports.push(server.port)
    if (ports.length === 2) native = server
    return server
  }) as typeof Bun.serve)
  let sync: Awaited<ReturnType<typeof startSyncProcess>> | undefined
  let parent: ServerHandle | undefined
  try {
    process.env.PODIUM_UPDATE_FEED_POLLING = 'off'
    parent = await startServer({ ...options, apiAndMachineInOneProcessForTests: true })
    process.env.PODIUM_METRICS = '1'
    process.env.PODIUM_METRICS_PORT = '0'
    sync = await startSyncProcess({ location: join(f.root, 'podium.db'), port: 0 })
    listening.mockRestore()
    const origin = `http://127.0.0.1:${sync.port}`
    const version = await (await fetch(`${origin}/version`)).json()
    expect(version).toHaveProperty('wireVersion')
    for (const field of ['process', 'runtime', 'sockets', 'compositions']) {
      expect(version).not.toHaveProperty(field)
    }
    expect((await fetch(`${origin}/ready`)).status).toBe(200)
    expect(await (await fetch(`${origin}/ready`)).json()).toEqual({ ready: true })
    expect((await fetch(`${origin}/metrics`)).status).toBe(404)
    await checkScrape(ports.slice(-2), sync.port, origin)
    if (!native) throw new Error('Sync listener missing')
    const stop = native.stop.bind(native)
    const gate = deferred()
    const stopping = spyOn(native, 'stop').mockImplementation(async (force) => {
      await gate.promise
      await stop(force)
    })
    const closing = sync.close()
    try {
      const response = await fetch(`${origin}/ready`)
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ ready: false, reason: 'stopping' })
    } finally {
      gate.release()
      await closing
      stopping.mockRestore()
    }
    sync = undefined
  } finally {
    listening.mockRestore()
    await sync?.close()
    await parent?.close()
    f.close()
  }
}, 120_000)

async function checkScrape(ports: number[], port: number, publicOrigin: string) {
  const internal = ports.find((p) => p !== port)
  expect(internal).toBeDefined()
  const endpoint = `http://127.0.0.1:${internal}/metrics`
  expect((await fetch(endpoint, { method: 'POST' })).status).toBe(404)
  const before = await fetch(endpoint)
  expect(before.headers.get('content-type')).toContain('text/plain')
  const count = (text: string) =>
    Number(
      text.match(/podium_http_requests_total\{route="\/ready",status_class="2xx"\} (\d+)/)?.[1],
    )
  const initial = count(await before.text())
  await fetch(`${publicOrigin}/ready`)
  await fetch(`${publicOrigin}/unknown/ws_private_path`)
  const text = await (await fetch(endpoint)).text()
  expect(count(text)).toBe(initial + 1)
  expect(text).toContain('podium_ready 1')
  expect(text).toContain('podium_db_reachable 1')
  expect(text).not.toContain('ws_private_path')
  for (const match of text.matchAll(/[{,](\w+)="/g)) {
    // Lifecycle gauges add bounded suspension levels and provisioning statuses.
    expect([
      'le',
      'kind',
      'status_class',
      'layer',
      'outcome',
      'route',
      'level',
      'status',
    ]).toContain(match[1] as string)
  }
}
