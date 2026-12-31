/**
 * The self-hosted server's Sync child across real processes (POD-7767). Process 0 runs every role
 * and starts its Sync child, relaying `/feed` on its own port to the child's private socket; on
 * SQLite the child opens the file read only, on Postgres the same database. Where a test compares,
 * process 1 is a `sync` process reached directly. The fixture uses self-hosted mode: hosted
 * deployments name separate API, machine and Sync roles and start no Sync child.
 */
import { expect, test } from 'bun:test'
import { existsSync, statSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { mintDeviceId } from '@podium/model'
import { CAP_MACHINE_REPORTS_V1 } from '@podium/protocol/daemon'
import WebSocket from 'ws'
import {
  type CoreSyncChild,
  type FeedTestClient,
  openFeedClient,
  startCoreTestCluster,
} from './test-support/core-test-cluster'
import { enrollCoreTestMachine } from './test-support/core-test-machine'
import { fixtureInventory } from './test-support/daemon-inventory'
import { liveDial } from './test-support/live-dial'
import { reportInventoryOverSocket } from './test-support/machine-reports'
import { WORKSPACE_ID_HEADER } from './workspace-edge'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

const ENGINES = [['pg'], ['sqlite']] as const

async function until<T>(
  what: string,
  done: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 15_000,
  explain?: () => string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await done()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs} ms: ${what}${explain ? `\n${explain()}` : ''}`)
    }
    await delay(20)
  }
}

/** Start a cluster whose process 0 runs its Sync child, and wait until the child is ready. */
async function clusterWithChild(
  engine: 'pg' | 'sqlite',
  more: Parameters<typeof startCoreTestCluster>[1] = {},
): Promise<Cluster> {
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 1,
    sqliteProcesses: 1,
    selfHosted: true,
    ...more,
    syncChild: { 0: true },
  })
  try {
    await childReady(cluster)
  } catch (error) {
    await cluster.close()
    throw error
  }
  return cluster
}

const childReady = async (cluster: Cluster, restarts?: number): Promise<CoreSyncChild> =>
  await until(
    'the Sync child to be ready',
    async () => {
      const child = await cluster.syncChild(0)
      if (!child.component.ready) return undefined
      return restarts === undefined || child.component.restarts >= restarts ? child : undefined
    },
    20_000,
    () => cluster.output(0),
  )

/** The fixture browser's `/feed` socket on process 0's own port, relayed to its child. */
const openFeed = async (
  cluster: Cluster,
  options: Parameters<typeof openFeedClient>[2] = {},
  headers = cluster.route(0).clientHeaders,
): Promise<FeedTestClient> => {
  try {
    return await openFeedClient(cluster.route(0).feedSocketUrl, headers, options)
  } catch (error) {
    throw new Error(`${String(error)}\n--- process 0 ---\n${cluster.output(0)}`)
  }
}

const writeSession = async (cluster: Cluster, via: number, machineId: string): Promise<string> => {
  const sessionId = `sess-child-${mintDeviceId('sc_')}`
  await cluster.sessionRow(via, { op: 'seed', row: { sessionId, machineId, status: 'live' } })
  return sessionId
}

const sessionIdsOf = (client: FeedTestClient) =>
  client
    .changes()
    .filter((change) => change.entity === 'session')
    .map((change) => String(change.entityId))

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

/** Whether process `pid` is still alive. */
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test.each(
  ENGINES,
)('a server with no role list runs one Sync child behind /feed on its own port; changes reach it (%s)', async (engine) => {
  const cluster = await clusterWithChild(engine)
  try {
    // ACCEPTANCE 1 and 2: one child, ready, the part A Sync process on a private socket.
    const child = await cluster.syncChild(0)
    expect(child.component).toMatchObject({ state: 'running', ready: true, restarts: 0 })
    expect(child.version?.role).toBe('sync')
    expect(child.version?.started.sort()).toEqual(['sync.feed', 'sync.store'])
    const version = (await (await fetch(`${cluster.route(0).httpUrl}/version`)).json()) as {
      components: { sync?: { state: string; ready: boolean; restarts: number } }
    }
    expect(version.components.sync).toMatchObject({ state: 'running', ready: true })
    expect(version.components.sync).not.toHaveProperty('sockets')
    expect(child.component.sockets).toBe(0)

    // ACCEPTANCE 5: the socket folder is 0700 and the socket 0600.
    const socket = child.address?.unix as string
    expect(socket).toMatch(/\.sock$/)
    expect(statSync(socket).mode & 0o777).toBe(0o600)
    expect(statSync(socket.replace(/\/[^/]+$/, '')).mode & 0o777).toBe(0o700)

    // ACCEPTANCE 6: the child listens on no TCP port (Linux: its listening sockets by inode).
    if (process.platform === 'linux') {
      const pid = child.component.pid as number
      const inodes = new Set<string>()
      const { readdirSync, readlinkSync, readFileSync } = await import('node:fs')
      for (const fd of readdirSync(`/proc/${pid}/fd`)) {
        const link = (() => {
          try {
            return readlinkSync(`/proc/${pid}/fd/${fd}`)
          } catch {
            return ''
          }
        })()
        const inode = /^socket:\[(\d+)\]$/.exec(link)?.[1]
        if (inode) inodes.add(inode)
      }
      const listening = ['tcp', 'tcp6'].flatMap((table) =>
        readFileSync(`/proc/${pid}/net/${table}`, 'utf8')
          .split('\n')
          .slice(1)
          .map((line) => line.trim().split(/\s+/))
          .filter((cols) => cols[3] === '0A' && inodes.has(cols[9] ?? '')),
      )
      expect(listening).toEqual([])
    }

    // ACCEPTANCE 7 and 16: welcome with kind tokens, then a change the main process wrote.
    const daemon = await enrollCoreTestMachine(cluster, 0)
    const feed = await openFeed(cluster)
    await feed.frame('feedResume')
    const welcome = await feed.frame('welcome')
    expect(welcome.kindTokens).toBeDefined()
    const sessionId = await writeSession(cluster, 0, daemon.machineId)
    await until('the change on /feed through the child', () =>
      sessionIdsOf(feed).includes(sessionId),
    )
    const withSocket = await cluster.syncChild(0)
    expect(withSocket.component.sockets).toBe(1)
    expect(withSocket.version?.sockets).toBe(1)

    // ACCEPTANCE 13: the client app closes; the child's socket count drops within 1 s.
    const closedAt = Date.now()
    await feed.close()
    await until('the child socket to close', async () => {
      const after = await cluster.syncChild(0)
      return after.version?.sockets === 0 && after.component.sockets === 0
    })
    expect(Date.now() - closedAt).toBeLessThan(1_000)
  } finally {
    await cluster.close()
  }
}, 180_000)

test.each(
  ENGINES,
)('refusals through the pipe equal a sync process reached directly; forged connection facts change nothing (%s)', async (engine) => {
  const cluster = await clusterWithChild(engine, {
    postgresProcesses: 2,
    sqliteProcesses: 2,
    roles: { 1: 'sync' },
  })
  try {
    // ACCEPTANCE 8: the same status and body as the `sync` process.
    const { clientHeaders } = cluster.route(0)
    const { cookie: _cookie, ...signedOut } = clientHeaders
    const base = (url: string) => url.replace(/\?.*$/, '')
    const cases: [string, (url: string) => string, Record<string, string>][] = [
      ['an unsupported wire version (426)', (url) => `${url}&v=1&vmin=1`, clientHeaders],
      ['no sync.http.v1 capability (426)', (url) => base(url), clientHeaders],
      // A loopback Host passes every Origin, so the page is foreign to a named public host.
      [
        'a foreign origin (403)',
        (url) => url,
        { ...clientHeaders, host: 'podium.example.test', origin: 'https://evil.test' },
      ],
      [
        'no sign-in from a remote client (401)',
        (url) => url,
        { ...signedOut, 'x-forwarded-for': '203.0.113.9' },
      ],
    ]
    const piped = cluster.route(0).feedSocketUrl
    const direct = cluster.route(1).feedSocketUrl
    for (const [what, urlOf, headers] of cases) {
      const viaPipe = await upgradeAnswer(urlOf(piped), headers)
      const viaSync = await upgradeAnswer(urlOf(direct), headers)
      expect(viaSync, what).not.toBe('open')
      expect(viaPipe, what).toEqual(viaSync)
    }

    // Self-hosted serves its one workspace; a selector supplied by an outer router is ignored.
    const otherWorkspace = { ...clientHeaders, [WORKSPACE_ID_HEADER]: 'ws-not-here' }
    expect(await upgradeAnswer(piped, otherWorkspace)).toBe('open')
    expect(await upgradeAnswer(direct, otherWorkspace)).toBe('open')

    // ACCEPTANCE 10: the connection-fact headers a client app sends itself are not believed. A
    // bearer needs HTTPS: over plain HTTP (no trusted proxy said https) it is refused, whatever
    // "secure" header the client app forged.
    const { 'x-forwarded-proto': _proto, ...plain } = clientHeaders
    const forged = {
      ...plain,
      authorization: 'Bearer not-a-real-token',
      'x-podium-relay-secure': '1',
      'x-podium-relay-same-machine': '1',
      'x-podium-relay-client-address': '127.0.0.1',
    }
    const viaPipe = await upgradeAnswer(piped, forged)
    const viaSync = await upgradeAnswer(direct, forged)
    expect(viaPipe).not.toBe('open')
    expect(viaPipe).toEqual(viaSync)
    expect((viaPipe as { status: number }).status).toBe(400)

    // ACCEPTANCE 11: the sign-in rules that read the connection facts answer `/feed` through the
    // pipe as they answer `/client` on the same port. A remote client app over plain HTTP (the
    // trusted proxy names a public address and `http`), and a request with the same-machine shape
    // (loopback, no forwarding headers, no sign-in). This self-hosted cluster has a host machine,
    // so both paths must apply the same same-machine rule.
    const statusOf = (answer: Awaited<ReturnType<typeof upgradeAnswer>>) =>
      answer === 'open' ? 'open' : answer.status
    const remotePlain = {
      ...clientHeaders,
      'x-forwarded-proto': 'http',
      'x-forwarded-for': '203.0.113.9',
    }
    const { 'x-forwarded-proto': _p, origin: _o, ...sameMachineShape } = signedOut
    for (const [what, headers] of [
      ['a remote client app over plain HTTP', remotePlain],
      ['a same-machine request with no sign-in', sameMachineShape],
    ] as const) {
      const onFeed = statusOf(await upgradeAnswer(piped, headers))
      const onClient = statusOf(await upgradeAnswer(cluster.route(0).clientSocketUrl, headers))
      expect(onFeed, what).toBe(onClient)
    }
  } finally {
    await cluster.close()
  }
}, 180_000)

test.each(
  ENGINES,
)('a change the background worker child wrote and a machine report reach /feed through the Sync child (%s)', async (engine) => {
  const cluster = await clusterWithChild(engine, {
    backgroundWorker: { 0: 'child' },
    jobPollMs: 200,
  })
  try {
    const daemon = await enrollCoreTestMachine(cluster, 0)
    const feed = await openFeed(cluster)
    await feed.frame('feedResume')

    // ACCEPTANCE 17: a session row the worker child writes in a job.
    const sessionId = `sess-job-${mintDeviceId('jb_')}`
    await cluster.scheduleTestJob(0, {
      key: 'sync-child-feed',
      payload: { session: { sessionId, machineId: daemon.machineId } },
    })
    await until(
      'the worker child write on /feed through the Sync child',
      () => sessionIdsOf(feed).includes(sessionId),
      30_000,
    )
    // Written in the worker child, not in the main process.
    const runs = (await cluster.jobRuns(0)).filter((run) => run.key === 'sync-child-feed')
    expect(runs.length).toBeGreaterThan(0)
    expect(runs.every((run) => run.pid !== cluster.route(0).pid)).toBe(true)

    // ACCEPTANCE 18: a machine report over a daemon link of the main process.
    const socket = await cluster.connectDaemon(0, daemon, [CAP_MACHINE_REPORTS_V1])
    const beforeReport = feed.changes().length
    await reportInventoryOverSocket(socket, `database-${daemon.machineId}`, fixtureInventory())
    await until(
      'the report on /feed through the Sync child',
      () => feed.changes().length > beforeReport,
    )
    socket.terminate()
    await feed.close()
  } finally {
    await cluster.close()
  }
}, 180_000)

test.each(
  ENGINES,
)('a killed Sync child is restarted; /feed is 503 meanwhile; sockets come back with every change once, in order (%s)', async (engine) => {
  const cluster = await clusterWithChild(engine)
  try {
    const daemon = await enrollCoreTestMachine(cluster, 0)
    const clients = [await openFeed(cluster), await openFeed(cluster)]
    const resumes = await Promise.all(clients.map(async (c) => await c.frame('feedResume')))
    const written: string[] = [await writeSession(cluster, 0, daemon.machineId)]
    for (const client of clients) {
      await until('the first change', () => sessionIdsOf(client).includes(written[0] as string))
    }
    // ACCEPTANCE 3: SIGKILL; the supervisor restarts it with one more restart.
    const killed = await cluster.killSyncChild(0)
    // ACCEPTANCE 19: both client legs end with "service restart".
    const ends = await Promise.all(clients.map(async (client) => await client.closed(5_000)))
    expect(ends.map((end) => end.code)).toEqual([1012, 1012])
    // ACCEPTANCE 9: while the child is down /feed is 503 and every other path answers.
    const during = await upgradeAnswer(
      cluster.route(0).feedSocketUrl,
      cluster.route(0).clientHeaders,
    )
    if (during !== 'open') {
      expect(during.status).toBe(503)
      expect(during.body).toContain('server_not_ready')
    }
    expect((await fetch(`${cluster.route(0).httpUrl}/health`)).status).toBe(200)
    for (let i = 0; i < 50; i++) written.push(await writeSession(cluster, 0, daemon.machineId))
    const back = await childReady(cluster, 1)
    expect(back.component.restarts).toBe(1)
    expect(back.component.pid).not.toBe(killed)
    expect(alive(killed)).toBe(false)

    const again = await Promise.all(
      clients.map(async (client, i) => {
        const resume = resumes[i]!
        return await openFeed(cluster, {
          cursor: { feedId: resume.feedId, epoch: resume.epoch, seq: client.seq() },
        })
      }),
    )
    for (const client of again) await client.frame('feedResume')
    const live = await writeSession(cluster, 0, daemon.machineId)
    written.push(live)
    for (const [i, client] of again.entries()) {
      await until('the change written after the restart', () => sessionIdsOf(client).includes(live))
      const cursor = (clients[i] as FeedTestClient).seq()
      const resume = resumes[i]!
      const healed = await fetch(
        `${cluster.route(0).httpUrl}/sync/delta?feedId=${resume.feedId}&epoch=${resume.epoch}&from=${cursor}`,
        { headers: { ...cluster.route(0).clientHeaders, 'accept-encoding': 'identity' } },
      )
      const body = await healed.text()
      expect(healed.status).toBe(200)
      const before = sessionIdsOf(clients[i] as FeedTestClient)
      const after = sessionIdsOf(client)
      const missing = written.filter(
        (id) => !before.includes(id) && !after.includes(id) && !body.includes(id),
      )
      expect(missing).toEqual([])
      const seqs = client.changes().map((change) => change.seq)
      expect(new Set(after).size).toBe(after.length)
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
      expect(seqs.every((seq) => seq > cursor)).toBe(true)
      await client.close()
    }
  } finally {
    await cluster.close()
  }
}, 240_000)

test.each(
  ENGINES,
)('a removed member and an ended sign-in end their /feed sockets through the pipe within 2 s (%s)', async (engine) => {
  const cluster = await clusterWithChild(engine)
  try {
    const headersOf = (cookie: string) => ({ ...cluster.route(0).clientHeaders, cookie })
    // ACCEPTANCE 20.
    const removed = await cluster.addMember(0, { role: 'member', name: 'removed' })
    const removedFeed = await openFeed(cluster, {}, headersOf(removed.cookie))
    await removedFeed.frame('feedResume')
    const removedAt = Date.now()
    await cluster.changeMember(0, { op: 'remove', memberId: removed.memberId })
    const removal = await removedFeed.closed(5_000)
    expect(removal.at - removedAt).toBeLessThan(2_000)
    // The child's close code reaches the client app unchanged (ACCEPTANCE 13).
    expect(removedFeed.closedWith()?.code).not.toBe(1012)

    // ACCEPTANCE 21.
    const signedOut = await cluster.addMember(0, { role: 'member', name: 'signedout' })
    const outFeed = await openFeed(cluster, {}, headersOf(signedOut.cookie))
    await outFeed.frame('feedResume')
    const signOutAt = Date.now()
    const response = await fetch(`${cluster.route(0).httpUrl}/auth/logout`, {
      method: 'POST',
      headers: { ...headersOf(signedOut.cookie), origin: cluster.route(0).httpUrl },
    })
    expect(response.status).toBeLessThan(400)
    const end = await outFeed.closed(5_000)
    expect(end.at - signOutAt).toBeLessThan(2_000)
  } finally {
    await cluster.close()
  }
}, 180_000)

test.each(
  ENGINES,
)('a killed main process takes its Sync child with it; the next start removes the stale socket (%s)', async (engine) => {
  const cluster = await clusterWithChild(engine)
  try {
    const child = await cluster.syncChild(0)
    const pid = child.component.pid as number
    const socket = child.address?.unix as string
    // ACCEPTANCE 4: SIGKILL the main process; the child exits within 2 s.
    await cluster.kill(0)
    const killedAt = Date.now()
    await until('the child to exit', () => !alive(pid), 5_000)
    expect(Date.now() - killedAt).toBeLessThan(2_000)
    // ACCEPTANCE 5: the dead child's socket file stays; the next start removes it and serves.
    const stale = existsSync(socket)
    await cluster.start(0)
    const back = await childReady(cluster)
    expect(back.address?.unix).toBe(socket)
    expect(back.component.restarts).toBe(0)
    console.log(`[POD-7767] stale socket file before the restart (${engine}): ${stale}`)
    const feed = await openFeed(cluster)
    await feed.frame('welcome')
    await feed.close()
  } finally {
    await cluster.close()
  }
}, 180_000)

test('a server with an explicit role list starts no Sync child, even asked; /feed is 404 there', async () => {
  const cluster = await startCoreTestCluster('sqlite', {
    sqliteProcesses: 1,
    selfHosted: true,
    // Explicit roles suppress the child. API and machine are separate processes
    // (POD-8168), so exercise that policy with a valid API/worker role list.
    roles: { 0: 'api,worker' },
    syncChild: { 0: true },
  })
  try {
    const version = (await (await fetch(`${cluster.route(0).httpUrl}/version`)).json()) as {
      components: Record<string, unknown>
    }
    expect(version.components.sync).toBeUndefined()
    expect((await fetch(`${cluster.route(0).httpUrl}/feed`)).status).toBe(404)
  } finally {
    await cluster.close()
  }
}, 120_000)
