/**
 * The Sync process across real server processes (POD-7766; POD-6954 design 3). One database
 * (Postgres, or one SQLite file whose other writers are second writers and whose Sync process
 * opens it read only); process 0 serves `api` and signs the fixture's browser in, a separate
 * `machine` process holds daemon links, and a process with the role `sync` alone serves `/feed`.
 * A test client opens `/feed` there, and `/client` on the machine, which carries no saved data
 * (POD-7769).
 */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  asIssueId,
  asMutationId,
  asUserId,
  INSTANCE_PREFERENCES_ROW_ID,
  issueUserStateRowId,
  mintDeviceId,
  pinRowId,
  subscriptionRowId,
  tabOrderRowId,
  userPreferencesRowId,
} from '@podium/model'
import {
  CAP_TOPICS_V1,
  CLIENT_WIRE_VERSION,
  MIN_CLIENT_WIRE_VERSION,
  SYNC_ACCESS_MOVED_HEADER,
  SYNC_UNSTATED_WIRE_VERSION,
  SYNC_WIRE_VERSION_HEADER,
  topicKey,
} from '@podium/protocol'
import { CAP_MACHINE_REPORTS_V1 } from '@podium/protocol/daemon'
import WebSocket from 'ws'
import { CLIENT_WIRE_SUPPORT, wireWindowRefusalBody } from './gateway/client-upgrade'
import {
  type FeedTestClient,
  fetchCoreDiagnostics,
  openFeedClient,
  startCoreTestCluster,
} from './test-support/core-test-cluster'
import { enrollCoreTestMachine } from './test-support/core-test-machine'
import { ON_DEMAND_WORKSPACES_ENV } from './test-support/core-test-on-demand'
import { fixtureInventory } from './test-support/daemon-inventory'
import { liveDial } from './test-support/live-dial'
import { reportInventoryOverSocket } from './test-support/machine-reports'
import { WORKSPACE_ID_HEADER } from './workspace-edge'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

const ENGINES = [['pg'], ['sqlite']] as const

/** Record writes on API keep every live constructor, timer and registry refusal at zero. */
async function expectApiDataOnly(cluster: Cluster) {
  const response = await fetchCoreDiagnostics(cluster.route(0))
  expect(response.status).toBe(200)
  const { process } = (await response.json()) as {
    process: {
      registriesConstructed: number
      liveCensus: {
        constructed: Record<string, number>
        armedTimers: string[]
      }
    }
  }
  expect(process.registriesConstructed).toBe(0)
  for (const [kind, count] of Object.entries(process.liveCensus.constructed)) {
    expect(count, kind).toBe(0)
  }
  expect(process.liveCensus.armedTimers).toEqual([])
}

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

/** A statement that writes: what the Sync process must never execute. */
const WRITES = /^\s*(insert|update|delete|upsert|replace)\b/i

const writesOf = (statements: readonly string[]) => statements.filter((sql) => WRITES.test(sql))

/** The fixture browser's `/feed` socket on Sync process `index`. */
const openFeed = async (
  cluster: Cluster,
  index: number,
  options: Parameters<typeof openFeedClient>[2] = {},
  headers = cluster.route(index).clientHeaders,
): Promise<FeedTestClient> => {
  try {
    return await openFeedClient(cluster.route(index).feedSocketUrl, headers, options)
  } catch (error) {
    throw new Error(`${String(error)}\n--- process ${index} ---\n${cluster.output(index)}`)
  }
}

/** A session row the fixture's administrator owns, written through process `via`. */
const writeSession = async (cluster: Cluster, via: number, machineId: string): Promise<string> => {
  const sessionId = `sess-sync-${mintDeviceId('sp_')}`
  await cluster.sessionRow(via, { op: 'seed', row: { sessionId, machineId, status: 'live' } })
  return sessionId
}

/** The frames a client received, in short, for a failure message. */
const framesOf = (client: FeedTestClient): string =>
  client.frames
    .map((frame) => {
      const { type, seq, reason, key, cause, access } = frame as Record<string, unknown>
      const changes = Array.isArray(frame.changes) ? frame.changes.length : undefined
      return JSON.stringify({ type, seq, reason, key, cause, access, changes })
    })
    .concat(client.closedWith() ? [`closed ${JSON.stringify(client.closedWith())}`] : [])
    .join('\n')

const sessionIdsOf = (client: FeedTestClient) =>
  client
    .changes()
    .filter((change) => change.entity === 'session')
    .map((change) => String(change.entityId))

const percentile = (sorted: readonly number[], p: number): number =>
  sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? Number.NaN

test.each(
  ENGINES,
)('separate api and machine writers reach only their workspace on Sync (%s)', async (engine) => {
  const alphaId = 'ws-sync-split-alpha'
  const betaId = 'ws-sync-split-beta'
  const settings = { [ON_DEMAND_WORKSPACES_ENV]: `${alphaId},${betaId}` }
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 3,
    sqliteProcesses: 3,
    roles: { 0: 'api', 1: 'machine', 2: 'sync' },
    env: { 0: settings, 1: settings },
  })
  try {
    const alphaMember = (await cluster.workspace(0, {
      op: 'member',
      workspaceId: alphaId,
      name: 'sync-alpha',
      role: 'admin',
    })) as { cookie: string }
    const betaMember = (await cluster.workspace(0, {
      op: 'member',
      workspaceId: betaId,
      name: 'sync-beta',
      role: 'admin',
    })) as { cookie: string }
    const alpha = await openFeedClient(
      cluster.routeIn(2, alphaId, alphaMember.cookie).feedSocketUrl,
      cluster.routeIn(2, alphaId, alphaMember.cookie).clientHeaders,
    )
    const beta = await openFeedClient(
      cluster.routeIn(2, betaId, betaMember.cookie).feedSocketUrl,
      cluster.routeIn(2, betaId, betaMember.cookie).clientHeaders,
    )
    await alpha.frame('feedResume')
    await beta.frame('feedResume')
    const sharedId = `sess-split-${mintDeviceId('sw_')}`
    for (const [index, title] of [
      [0, 'API change in Alpha'],
      [1, 'Machine change in Alpha'],
    ] as const) {
      await cluster.workspace(index, {
        op: 'seedSession',
        workspaceId: alphaId,
        sessionId: sharedId,
        machineId: 'mac_sync_split',
        title,
      })
      await until(title, () => JSON.stringify(alpha.changes()).includes(title))
      expect(JSON.stringify(beta.changes())).not.toContain(title)
    }
    await cluster.workspace(0, {
      op: 'seedSession',
      workspaceId: betaId,
      sessionId: sharedId,
      machineId: 'mac_sync_split',
      title: 'Beta private version',
    })
    await until('the beta version of the same id', () =>
      JSON.stringify(beta.changes()).includes('Beta private version'),
    )
    // Both tails crossed their own last write; inspect every frame for foreign content.
    expect(JSON.stringify(alpha.changes())).not.toContain('Beta private version')
    expect(JSON.stringify(beta.changes())).not.toContain('change in Alpha')
    const api = (await cluster.workspace(0, { op: 'hosts' })) as {
      live: unknown
      registriesConstructed: number
    }
    expect(api.live).toBeNull()
    expect(api.registriesConstructed).toBe(0)
    await alpha.close()
    await beta.close()
  } finally {
    await cluster.close()
  }
}, 180_000)

test.each(
  ENGINES,
)('a sync process serves /feed, /health and /version only, builds nothing that writes, and cannot write (%s)', async (engine) => {
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 3,
    sqliteProcesses: 3,
    roles: { 0: 'api', 1: 'sync', 2: 'machine' },
  })
  try {
    const sync = cluster.route(1)
    const machine = cluster.route(2)
    expect((await fetch(`${sync.httpUrl}/health`)).status).toBe(200)
    for (const path of ['/client', '/daemon', '/machine', '/trpc/auth.status', '/sync/delta']) {
      expect((await fetch(`${sync.httpUrl}${path}`)).status, path).toBe(404)
    }
    // A machine process refuses the Sync process's path.
    expect((await fetch(`${machine.httpUrl}/feed`)).status).toBe(404)
    const status = await cluster.syncStatus(1)
    expect(status.role).toBe('sync')
    expect(status.started.sort()).toEqual(['sync.feed', 'sync.store'])
    expect(status.compositions).toBe(0)
    const refused = await cluster.syncWrite(1)
    expect(refused).toMatch(/read-?only|readonly/i)
  } finally {
    await cluster.close()
  }
}, 120_000)

test.each(
  ENGINES,
)('a change written by the api process reaches /feed on the sync process, and the sync process writes nothing (%s)', async (engine) => {
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 3,
    sqliteProcesses: 3,
    roles: { 0: 'api', 1: 'sync', 2: 'machine' },
  })
  try {
    const daemon = await enrollCoreTestMachine(cluster, 2)
    // The first socket of a workspace composes it; ACCEPTANCE 7 is the cost of a hello on a
    // composed workspace, the case `/client`'s count (3 to 4, POD-7288) measured.
    const feed = await openFeed(cluster, 1)
    await feed.frame('feedResume')
    await feed.frame('welcome')
    // ACCEPTANCE 6: composing the workspace and the first connect wrote nothing.
    expect(writesOf(await cluster.syncStatements(1, true))).toEqual([])
    const second = await openFeed(cluster, 1)
    await second.frame('feedResume')
    await second.frame('welcome')
    const helloStatements = await cluster.syncStatements(1, true)
    console.log(
      `[POD-7766] /feed upgrade + hello statements (${engine}): ${helloStatements.length}\n  ${helloStatements.join('\n  ')}`,
    )
    expect(writesOf(helloStatements)).toEqual([])
    await second.close()
    expect((await cluster.syncStatus(1)).compositions).toBe(1)

    // ACCEPTANCE 10 and 13: commit-to-frame. The machine process's `/client`, with and without a
    // feed position in its hello, is welcomed without shape tokens and carries no saved data
    // (POD-7769 criteria 8 and 10). The API writer serves only HTTP requests.
    const resume = (await feed.frame('feedResume')) as { feedId: string; epoch: string }
    const requestSockets = [
      await openFeedClient(cluster.route(2).clientSocketUrl, cluster.route(2).clientHeaders),
      await openFeedClient(cluster.route(2).clientSocketUrl, cluster.route(2).clientHeaders, {
        cursor: { feedId: resume.feedId, epoch: resume.epoch, seq: feed.seq() },
      }),
    ]
    for (const client of requestSockets) {
      const welcome = await client.frame('welcome')
      expect(welcome).not.toHaveProperty('kindTokens')
    }
    const changes = 200
    const viaFeed: number[] = []
    for (let i = 0; i < changes; i++) {
      const before = feed.changes().length
      const committed = performance.now()
      await writeSession(cluster, 0, daemon.machineId)
      const written = performance.now()
      await until('the change on /feed', () => feed.changes().length > before, 10_000)
      viaFeed.push(performance.now() - committed)
      if (i === 0) console.log(`[POD-7766] write round trip ${Math.round(written - committed)} ms`)
    }
    const sortedFeed = [...viaFeed].sort((a, b) => a - b)
    console.log(
      `[POD-7766] commit to frame over ${changes} changes (${engine}), write call included: ` +
        `/feed on the sync process p50 ${percentile(sortedFeed, 50).toFixed(1)} p95 ${percentile(sortedFeed, 95).toFixed(1)} p99 ${percentile(sortedFeed, 99).toFixed(1)} ms`,
    )
    expect(new Set(sessionIdsOf(feed)).size).toBe(changes)
    for (const client of requestSockets) {
      expect(client.frames.filter((frame) => frame.type.startsWith('feed'))).toEqual([])
    }
    // Design 10's measurement: how many of these ordinary commits were access moves.
    const deltas = feed.frames.filter((frame) => frame.type === 'feedDelta')
    console.log(
      `[POD-7766] access:true deltas (${engine}): ${deltas.filter((frame) => frame.access === true).length} of ${deltas.length}; rescopes ${feed.frames.filter((frame) => frame.type === 'feedRescope').length}`,
    )

    // ACCEPTANCE 12: a machine report on the machine process reaches /feed.
    const socket = await cluster.connectDaemon(2, daemon, [CAP_MACHINE_REPORTS_V1])
    const beforeReport = feed.changes().length
    await reportInventoryOverSocket(socket, `database-${daemon.machineId}`, fixtureInventory())
    await until('the report on /feed', () => feed.changes().length > beforeReport)
    socket.terminate()

    for (const client of requestSockets) {
      expect(client.frames.filter((frame) => frame.type.startsWith('feed'))).toEqual([])
      await client.close()
    }
    await feed.close()
    await until(
      'the composition is dropped',
      async () => (await cluster.syncStatus(1)).compositions === 0,
    )
    // ACCEPTANCE 6: over connects and deliveries, no statement that writes.
    expect(writesOf(await cluster.syncStatements(1))).toEqual([])
  } finally {
    await cluster.close()
  }
}, 300_000)

test.each(
  ENGINES,
)('a change written by a worker-only process reaches /feed on the sync process (%s)', async (engine) => {
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 4,
    sqliteProcesses: 4,
    roles: { 0: 'api', 1: 'worker', 2: 'sync', 3: 'machine' },
    jobPollMs: 200,
  })
  try {
    const daemon = await enrollCoreTestMachine(cluster, 3)
    const feed = await openFeed(cluster, 2)
    await feed.frame('feedResume')
    const sessionId = `sess-job-${mintDeviceId('jb_')}`
    await cluster.scheduleTestJob(0, {
      key: 'sync-feed',
      payload: { session: { sessionId, machineId: daemon.machineId } },
    })
    await until('the job write on /feed', () => sessionIdsOf(feed).includes(sessionId))
    await feed.close()
  } finally {
    await cluster.close()
  }
}, 180_000)

test.each(
  ENGINES,
)('a killed sync process comes back and both sockets resume with every change once, in order (%s)', async (engine) => {
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 3,
    sqliteProcesses: 3,
    roles: { 0: 'api', 1: 'sync', 2: 'machine' },
  })
  try {
    const daemon = await enrollCoreTestMachine(cluster, 2)
    const clients = [await openFeed(cluster, 1), await openFeed(cluster, 1)]
    const resumes = await Promise.all(
      clients.map(async (client) => await client.frame('feedResume')),
    )
    const written: string[] = [await writeSession(cluster, 0, daemon.machineId)]
    for (const client of clients) {
      await until('the first change', () => sessionIdsOf(client).includes(written[0] as string))
    }
    await cluster.kill(1)
    for (let i = 0; i < 50; i++) written.push(await writeSession(cluster, 0, daemon.machineId))
    await cluster.start(1)
    const again = await Promise.all(
      clients.map(async (client, i) => {
        const resume = resumes[i] as { feedId: string; epoch: string }
        return await openFeed(cluster, 1, {
          cursor: { feedId: resume.feedId, epoch: resume.epoch, seq: client.seq() },
        })
      }),
    )
    // A resumed socket is framed from the later of its cursor and the log tail's position: the
    // first socket on the restarted process starts the tail at its cursor and is handed the
    // outage on the socket; a socket admitted after the tail has passed is framed from the tail,
    // and heals the range below over `/sync/delta`, as a client app does after `feedResume`.
    for (const client of again) await client.frame('feedResume')
    const live = await writeSession(cluster, 0, daemon.machineId)
    written.push(live)
    for (const [i, client] of again.entries()) {
      await until(
        'the change written after the restart',
        () => sessionIdsOf(client).includes(live),
        15_000,
        () => `${framesOf(client)}\n--- process 1 ---\n${cluster.output(1)}`,
      )
      const cursor = (clients[i] as FeedTestClient).seq()
      const resume = resumes[i] as { feedId: string; epoch: string }
      const healed = await fetch(
        `${cluster.route(0).httpUrl}/sync/delta?feedId=${resume.feedId}&epoch=${resume.epoch}&from=${cursor}`,
        { headers: { ...cluster.route(0).clientHeaders, 'accept-encoding': 'identity' } },
      )
      const body = await healed.text()
      if (healed.status !== 200)
        throw new Error(`/sync/delta ${healed.status}: ${body.slice(0, 500)}`)
      const before = sessionIdsOf(clients[i] as FeedTestClient)
      const after = sessionIdsOf(client)
      // Every change exactly once: before the kill, or after it on the socket or over HTTP.
      const missing = written.filter(
        (id) => !before.includes(id) && !after.includes(id) && !body.includes(id),
      )
      expect(missing).toEqual([])
      // The socket frames each change once, in order, and nothing at or below its cursor.
      const seqs = client.changes().map((change) => change.seq)
      // Each session was written once: it reaches the socket at most once.
      expect(new Set(after).size).toBe(after.length)
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
      expect(seqs.every((seq) => seq > cursor)).toBe(true)
      console.log(
        `[POD-7766] restart (${engine}) socket ${i}: cursor ${cursor}, ${after.length} changes on the socket, the rest over /sync/delta`,
      )
      await client.close()
    }
    expect(writesOf(await cluster.syncStatements(1))).toEqual([])
  } finally {
    await cluster.close()
  }
}, 240_000)

test.each(
  ENGINES,
)('a removed member, an ended sign-in and sign-out everywhere end the sockets on the other processes within 2 s (%s)', async (engine) => {
  // 0 writes (api), 1 holds the request socket (machine), 2 is the Sync process.
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 3,
    sqliteProcesses: 3,
    roles: { 0: 'api', 1: 'machine', 2: 'sync' },
  })
  try {
    const headersOf = (index: number, cookie: string) => ({
      ...cluster.route(index).clientHeaders,
      cookie,
    })
    // ACCEPTANCE 16: removal.
    const removed = await cluster.addMember(0, { role: 'member', name: 'removed' })
    const removedFeed = await openFeed(cluster, 2, {}, headersOf(2, removed.cookie))
    await removedFeed.frame('feedResume')
    const removedAt = Date.now()
    await cluster.changeMember(0, { op: 'remove', memberId: removed.memberId })
    const removal = await removedFeed.closed(5_000)
    expect(removal.at - removedAt).toBeLessThan(2_000)

    // ACCEPTANCE 17: one sign-in ends in the api process.
    const signedOut = await cluster.addMember(0, { role: 'member', name: 'signedout' })
    const outFeed = await openFeed(cluster, 2, {}, headersOf(2, signedOut.cookie))
    const outClient = await openFeedClient(
      cluster.route(1).clientSocketUrl,
      headersOf(1, signedOut.cookie),
    )
    await outFeed.frame('feedResume')
    await outClient.frame('welcome')
    const signOutAt = Date.now()
    const response = await fetch(`${cluster.route(0).httpUrl}/auth/logout`, {
      method: 'POST',
      headers: { ...headersOf(0, signedOut.cookie), origin: cluster.route(0).httpUrl },
    })
    expect(response.status).toBeLessThan(400)
    const [feedEnd, clientEnd] = await Promise.all([outFeed.closed(5_000), outClient.closed(5_000)])
    expect(feedEnd.at - signOutAt).toBeLessThan(2_000)
    expect(clientEnd.at - signOutAt).toBeLessThan(2_000)

    // ACCEPTANCE 18: sign-out everywhere, asked in the api process, ends the member's sockets on
    // both other processes.
    const everywhere = await cluster.addMember(0, { role: 'member', name: 'everywhere' })
    const everyFeed = await openFeed(cluster, 2, {}, headersOf(2, everywhere.cookie))
    const everyClient = await openFeedClient(
      cluster.route(1).clientSocketUrl,
      headersOf(1, everywhere.cookie),
    )
    await everyFeed.frame('feedResume')
    await everyClient.frame('welcome')
    const everywhereAt = Date.now()
    const ended = await fetch(`${cluster.route(0).httpUrl}/auth/members/sign-out-everywhere`, {
      method: 'POST',
      headers: {
        ...headersOf(0, everywhere.cookie),
        origin: cluster.route(0).httpUrl,
        'content-type': 'application/json',
      },
      body: '{}',
    })
    expect(ended.status).toBe(200)
    const [everyFeedEnd, everyClientEnd] = await Promise.all([
      everyFeed.closed(5_000),
      everyClient.closed(5_000),
    ])
    expect(everyFeedEnd.at - everywhereAt).toBeLessThan(2_000)
    expect(everyClientEnd.at - everywhereAt).toBeLessThan(2_000)

    // ACCEPTANCE 6: through connects, a removal and the sign-in ends, the Sync process wrote nothing.
    expect(writesOf(await cluster.syncStatements(2))).toEqual([])
  } finally {
    await cluster.close()
  }
}, 180_000)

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

test.each(
  ENGINES,
)('/feed shares current-client upgrade refusals and ends the socket on any frame but hello and ping (%s)', async (engine) => {
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 3,
    sqliteProcesses: 3,
    roles: { 0: 'api', 1: 'sync', 2: 'machine' },
  })
  try {
    const { clientHeaders } = cluster.route(0)
    const { cookie: _cookie, ...signedOut } = clientHeaders
    const base = (url: string) => url.replace(/\?.*$/, '')
    const cases: [string, (url: string) => string, Record<string, string>][] = [
      [
        'a wire version above the window (426)',
        (url) => `${url}&v=${CLIENT_WIRE_VERSION + 1}&vmin=${CLIENT_WIRE_VERSION + 1}`,
        clientHeaders,
      ],
      [
        'an invalid wire window (426)',
        (url) => `${url}&v=${CLIENT_WIRE_VERSION}&vmin=${CLIENT_WIRE_VERSION + 1}`,
        clientHeaders,
      ],
      ['no sync.http.v1 capability (426)', (url) => base(url), clientHeaders],
      [
        'a workspace not served (404)',
        (url) => url,
        { ...clientHeaders, [WORKSPACE_ID_HEADER]: 'ws-not-here' },
      ],
      ['no sign-in (401)', (url) => url, signedOut],
    ]
    for (const [what, urlOf, headers] of cases) {
      const viaClient = await upgradeAnswer(urlOf(cluster.route(2).clientSocketUrl), headers)
      const viaFeed = await upgradeAnswer(urlOf(cluster.route(1).feedSocketUrl), headers)
      expect(viaClient, what).not.toBe('open')
      expect(viaFeed, what).toEqual(viaClient)
      // POD-7769 criterion 15: a version refusal names the window this server speaks.
      if (what.includes('wire')) {
        expect(viaClient, what).toEqual({
          status: 426,
          body: wireWindowRefusalBody(CLIENT_WIRE_SUPPORT),
        })
      }
    }
    // The HTTP download names the wire the request stated in its first record (POD-7979); an
    // app on another wire refuses it as `unsupported-version`
    // (`client-core/src/sync-stream/sync-stream.test.ts`). A request that states none is wire
    // 6, below the window, and is refused.
    const bootstrap = await fetch(`${cluster.route(0).httpUrl}/sync/bootstrap`, {
      headers: clientHeaders,
    })
    expect(bootstrap.status).toBe(200)
    const [first] = (await bootstrap.text()).trim().split('\n')
    expect(JSON.parse(first ?? '{}')).toMatchObject({
      type: 'syncMeta',
      wireVersion: CLIENT_WIRE_VERSION,
    })
    expect(SYNC_UNSTATED_WIRE_VERSION).toBeLessThan(MIN_CLIENT_WIRE_VERSION)
    const { [SYNC_WIRE_VERSION_HEADER]: _stated, ...unstatedHeaders } = clientHeaders
    const unstated = await fetch(`${cluster.route(0).httpUrl}/sync/bootstrap`, {
      headers: unstatedHeaders,
    })
    expect(unstated.status).toBe(426)
    await unstated.body?.cancel()
    // ACCEPTANCE 8: a frame of the request socket on /feed ends it as a protocol error.
    const feed = await openFeed(cluster, 1)
    await feed.frame('feedResume')
    feed.socket.send(JSON.stringify({ type: 'ping' }))
    await feed.frame('pong')
    feed.socket.send(JSON.stringify({ type: 'attach', sessionId: 'sess-not-a-feed-frame' }))
    expect((await feed.closed()).code).toBe(1002)
  } finally {
    await cluster.close()
  }
}, 120_000)

test.each(
  ENGINES,
)('resume on /feed: inside the kept log, older than it, and with an access move in the gap; the sync process writes nothing (%s)', async (engine) => {
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 3,
    sqliteProcesses: 3,
    roles: { 0: 'api', 1: 'sync', 2: 'machine' },
  })
  try {
    const daemon = await enrollCoreTestMachine(cluster, 2)
    await cluster.syncStatements(1, true)
    const first = await openFeed(cluster, 1)
    const resume = (await first.frame('feedResume')) as { feedId: string; epoch: string }
    await writeSession(cluster, 0, daemon.machineId)
    await until('a change', () => first.changes().length > 0)
    const held = first.seq()
    await first.close()

    // Inside the kept log: the missing changes, then live.
    const missed = [
      await writeSession(cluster, 0, daemon.machineId),
      await writeSession(cluster, 0, daemon.machineId),
    ]
    const inside = await openFeed(cluster, 1, { cursor: { ...resume, seq: held } })
    await inside.frame('feedResume')
    await until('the missed changes', () => missed.every((id) => sessionIdsOf(inside).includes(id)))
    expect(inside.frames.some((frame) => frame.type === 'feedResyncRequired')).toBe(false)
    const head = inside.seq()
    await inside.close()

    // Older than the kept log.
    await writeSession(cluster, 0, daemon.machineId)
    expect(await cluster.pruneLog(0, head)).toBeGreaterThan(0)
    const older = await openFeed(cluster, 1, { cursor: { ...resume, seq: held } })
    await older.frame('feedResyncRequired')
    expect(older.frames.some((frame) => frame.type === 'feedResume')).toBe(false)
    await older.close()

    // An access move in the gap, which the log no longer holds: while a member's socket is down,
    // a machine is shared with them (a grant: an access move), and the log is pruned past it.
    // Inside the kept log the move would reach the socket as a frame of its own.
    const member = await cluster.addMember(0, { role: 'member', name: 'moved' })
    const headers = { ...cluster.route(1).clientHeaders, cookie: member.cookie }
    const before = await openFeed(cluster, 1, {}, headers)
    const memberResume = (await before.frame('feedResume')) as { seq: number }
    const memberSeq = Math.max(before.seq(), Number(memberResume.seq))
    await before.close()
    const shared = await cluster.client(0).sync.submit.mutate({
      mutationId: asMutationId(mintDeviceId('mut_')),
      command: 'machines.share',
      version: 1,
      input: {
        id: daemon.machineId,
        grantee: member.memberId,
        verb: 'use',
        acknowledgeSharedMachine: true,
      },
    } as never)
    expect(shared).toMatchObject({ outcome: 'applied' })
    const tip = await openFeed(cluster, 1)
    await tip.frame('feedResume')
    await writeSession(cluster, 0, daemon.machineId)
    await until('the last change', () => tip.changes().length > 0)
    expect(await cluster.pruneLog(0, tip.seq() - 1)).toBeGreaterThan(0)
    await tip.close()
    const after = await openFeed(cluster, 1, { cursor: { ...resume, seq: memberSeq } }, headers)
    await until(
      'a rescope or a resync',
      () =>
        after.frames.some(
          (frame) => frame.type === 'feedRescope' || frame.type === 'feedResyncRequired',
        ),
      15_000,
      () => `${framesOf(after)}\n--- process 1 ---\n${cluster.output(1)}`,
    )
    const answer = after.frames.find(
      (frame) => frame.type === 'feedRescope' || frame.type === 'feedResyncRequired',
    )
    console.log(`[POD-7766] access move in the gap answered (${engine}): ${JSON.stringify(answer)}`)
    if (answer?.type === 'feedRescope') expect(answer.reason).toBe('access-moved-in-gap')
    await after.close()
    // The reload that follows says the access moved (the API process serves it).
    const reload = await fetch(
      `${cluster.route(0).httpUrl}/sync/bootstrap?sinceFeedId=${resume.feedId}&sinceEpoch=${resume.epoch}&since=${memberSeq}`,
      { headers: { ...cluster.route(0).clientHeaders, cookie: member.cookie } },
    )
    expect(reload.status).toBe(200)
    expect(reload.headers.get(SYNC_ACCESS_MOVED_HEADER)).toBeTruthy()
    await reload.text()

    expect(writesOf(await cluster.syncStatements(1))).toEqual([])
  } finally {
    await cluster.close()
  }
}, 180_000)

test.each(
  ENGINES,
)('an api-only process serves /sync/bootstrap and /sync/delta and creates, edits and removes profile records (%s)', async (engine) => {
  const cluster = await startCoreTestCluster(engine, { roles: { 0: 'api', 1: 'machine' } })
  try {
    const { httpUrl, clientHeaders } = cluster.route(0)
    const bootstrap = await fetch(`${httpUrl}/sync/bootstrap`, { headers: clientHeaders })
    expect(bootstrap.status).toBe(200)
    const records = (await bootstrap.text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    const stamped = records.find((record) => typeof record.feedId === 'string') as
      | { feedId: string; epoch: string }
      | undefined
    expect(stamped).toBeDefined()
    const client = cluster.client(0)
    const id = mintDeviceId('agp_')
    const name = `api-only-${Date.now()}`
    const created = await client.sync.submit.mutate({
      mutationId: asMutationId(mintDeviceId('mut_')),
      command: 'records.agentProfile.create',
      version: 1,
      input: {
        id,
        fields: {
          name,
          candidates: [{ harness: 'claude-code', model: 'auto', effort: 'high' }],
        },
      },
    })
    expect(created).toMatchObject({ outcome: 'applied' })
    expect(await client.agentProfiles.show.query({ ref: id })).toMatchObject({ id, name })
    const edited = await client.sync.submit.mutate({
      mutationId: asMutationId(mintDeviceId('mut_')),
      command: 'records.agentProfile.edit',
      version: 1,
      input: { id, patch: { name: `${name}-edited` } },
    })
    expect(edited).toMatchObject({ outcome: 'applied' })
    expect(await client.agentProfiles.show.query({ ref: id })).toMatchObject({
      id,
      name: `${name}-edited`,
    })
    const removed = await client.sync.submit.mutate({
      mutationId: asMutationId(mintDeviceId('mut_')),
      command: 'records.agentProfile.remove',
      version: 1,
      input: { id },
    })
    expect(removed).toMatchObject({ outcome: 'applied' })
    expect(await client.agentProfiles.list.query()).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id })]),
    )
    const delta = await fetch(
      `${httpUrl}/sync/delta?feedId=${stamped?.feedId}&epoch=${stamped?.epoch}&from=0&to=${Number.MAX_SAFE_INTEGER}`,
      { headers: clientHeaders },
    )
    expect([200, 409, 410]).toContain(delta.status)
    console.log(`[POD-7766] /sync/delta on an api-only process (${engine}): ${delta.status}`)
    await delta.text()
    await expectApiDataOnly(cluster)
  } finally {
    await cluster.close()
  }
}, 120_000)

test.each([
  ['pg', false],
  ['sqlite', false],
  ['pg', true],
  ['sqlite', true],
] as const)(
  'a share withdrawn on the api process revokes the topic on the machine process (%s, signal dropped: %p)',
  async (engine, dropped) => {
    // 0 writes (api), 1 holds the request socket (machine), 2 is the Sync process.
    const pollMs = 1_000
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: 3,
      sqliteProcesses: 3,
      roles: { 0: 'api', 1: 'machine', 2: 'sync' },
      wakeUpPollMs: pollMs,
    })
    try {
      const daemon = await enrollCoreTestMachine(cluster, 1)
      const bob = await cluster.addMember(0, { role: 'member', name: 'bob' })
      const submit = async (command: string, input: unknown) =>
        await cluster.client(0).sync.submit.mutate({
          mutationId: asMutationId(mintDeviceId('mut_')),
          command,
          version: 1,
          input,
        } as never)
      const share = { id: daemon.machineId, grantee: bob.memberId, verb: 'use' }
      const shareAcknowledged = { ...share, acknowledgeSharedMachine: true }
      expect(await submit('machines.share', shareAcknowledged)).toMatchObject({
        outcome: 'applied',
      })

      const bobOn = (index: number) => ({
        ...cluster.route(index).clientHeaders,
        cookie: bob.cookie,
      })
      const feed = await openFeed(cluster, 2, {}, bobOn(2))
      await feed.frame('feedResume')
      const client = await openFeedClient(cluster.route(1).clientSocketUrl, bobOn(1), {
        caps: [CAP_TOPICS_V1],
      })
      await client.frame('welcome')
      // A topic that needs USE of the machine, which the share grants (`TOPIC_KINDS`).
      const key = topicKey('machine.processes', daemon.machineId)
      client.socket.send(JSON.stringify({ type: 'topicSubscribe', key }))
      await delay(500)
      const closedFor = (reason: string) =>
        client.frames.some(
          (frame) => frame.type === 'topicClosed' && frame.key === key && frame.reason === reason,
        )
      expect(closedFor('refused')).toBe(false)

      const visibilityBefore = await cluster.visibilityRechecks(1)
      if (dropped) await cluster.setWakeUpsDropped(1, true)
      const withdrawnAt = Date.now()
      expect(await submit('machines.unshare', share)).toMatchObject({ outcome: 'applied' })
      await until(
        'the topic is revoked',
        () => closedFor('revoked'),
        10_000,
        () =>
          `${framesOf(client)}\n--- process 0 ---\n${cluster.output(0)}\n--- process 1 ---\n${cluster.output(1)}`,
      )
      const took = Date.now() - withdrawnAt
      console.log(
        `[POD-7766] share withdrawn to topic revoked (${engine}, dropped ${dropped}): ${took} ms`,
      )
      expect(took).toBeLessThan(dropped ? 2 * pollMs + 1_000 : 2_000)
      if (dropped) expect(await cluster.setWakeUpsDropped(1, false)).toBeGreaterThan(0)
      // The new signal (or, when it was dropped, the poll's heal) re-checked Bob's subscriptions:
      // the member signal is the only path, with no in-process re-check (POD-7769).
      await until(
        'a visibility re-check on the machine process',
        async () => (await cluster.visibilityRechecks(1)) > visibilityBefore,
        2 * pollMs + 1_000,
      )
      await client.close()
      await feed.close()
    } finally {
      await cluster.close()
    }
  },
  180_000,
)

test.each(
  ENGINES,
)('an api-only process writes the other row record kinds without a machine registry (%s)', async (engine) => {
  const cluster = await startCoreTestCluster(engine, { roles: { 0: 'api', 1: 'machine' } })
  try {
    const daemon = await enrollCoreTestMachine(cluster, 1)
    const sessionId = await writeSession(cluster, 1, daemon.machineId)
    const session = (await cluster.sessionRow(0, { op: 'read', sessionId })) as {
      ownerUserId: string
    }
    const userId = asUserId(session.ownerUserId)
    const client = cluster.client(0)
    const apply = async (command: string, input: unknown) => {
      const reply = await client.sync.submit.mutate({
        mutationId: asMutationId(mintDeviceId('mut_')),
        command,
        version: 1,
        input,
      } as never)
      expect(reply, command).toMatchObject({ outcome: 'applied' })
    }

    await cluster.session(1, { op: 'addRepo', machineId: daemon.machineId, path: '/core-test' })
    const issue = await client.issues.create.mutate({
      repoPath: '/core-test',
      title: 'API records',
      startNow: false,
    })
    await apply('records.issueUserState.edit', {
      id: issueUserStateRowId(userId, asIssueId(issue.id)),
      patch: { readAt: '2026-12-01T00:00:00.000Z' },
    })
    for (const [kind, entityId] of [
      ['issue', issue.id],
      ['panel', sessionId],
    ] as const) {
      const id = pinRowId(userId, kind, entityId)
      await apply('records.pin.create', { id, fields: { userId, kind, entityId } })
      await apply('records.pin.remove', { id })
    }
    const orderId = tabOrderRowId(userId, '/core-test')
    await apply('records.tabOrder.edit', { id: orderId, patch: { sessionIds: [sessionId] } })
    await apply('records.tabOrder.remove', { id: orderId })
    await apply('records.userPreferences.edit', {
      id: userPreferencesRowId(userId),
      patch: { 'sidebar.repoSort': 'custom' },
    })
    await apply('records.instancePreferences.edit', {
      id: INSTANCE_PREFERENCES_ROW_ID,
      patch: { 'gitWorkflow.defaultParentBranch': 'release' },
    })

    const subscription = await client.issues.subscriptionAdd.mutate({
      event: 'session.finished',
      source: { kind: 'relationship', ref: 'my-children' },
      subscriber: { kind: 'session', id: sessionId },
    })
    const subId = subscriptionRowId('session', sessionId, subscription.id)
    await apply('records.subscription.edit', { id: subId, patch: { enabled: false } })
    expect(await client.issues.subscriptionList.query()).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: subscription.id, enabled: false })]),
    )
    await apply('records.subscription.remove', { id: subId })
    expect(await client.issues.subscriptionList.query()).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: subscription.id })]),
    )

    const workflow = await client.workflows.create.mutate({
      name: 'API records',
      scope: 'global',
      instructions: 'x',
      steps: [],
    })
    await client.workflows.publish.mutate({ revisionId: workflow.revision.id })
    await apply('records.workflowBinding.edit', {
      id: 'global:',
      patch: { revisionId: workflow.revision.id },
    })

    // Replacing the live visibility check must still refuse another member's session.
    const other = await cluster.addMember(0, { role: 'member', name: 'other' })
    const privateId = `sess-private-${mintDeviceId('sp_')}`
    await cluster.sessionRow(1, {
      op: 'seed',
      row: {
        sessionId: privateId,
        machineId: daemon.machineId,
        status: 'exited',
        ownerUserId: other.memberId,
      },
    })
    const forbidden = async (command: string, input: unknown) => {
      expect(
        await client.sync.submit.mutate({
          mutationId: asMutationId(mintDeviceId('mut_')),
          command,
          version: 1,
          input,
        } as never),
      ).toMatchObject({ outcome: 'rejected' })
    }
    await forbidden('records.pin.create', {
      id: pinRowId(userId, 'panel', privateId),
      fields: { userId, kind: 'panel', entityId: privateId },
    })
    await forbidden('records.tabOrder.edit', {
      id: orderId,
      patch: { sessionIds: [privateId] },
    })
    await expectApiDataOnly(cluster)
  } finally {
    await cluster.close()
  }
}, 120_000)
