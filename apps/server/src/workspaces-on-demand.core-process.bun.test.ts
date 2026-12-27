/**
 * TWO WORKSPACES LOADED ON DEMAND, ACROSS PROCESSES (POD-8102; design POD-8084), on each store
 * engine. An api process P and a machine process M share one database in hosted mode and name no
 * workspace; the test provisions A and B. P serves both from stored data and builds no registry.
 * M loads a workspace live when it admits that workspace's daemon link or client socket, and keeps
 * the two apart.
 *
 * - acceptance 1: each workspace's daemon link and client socket on M, each client seeing only
 *   its own daemon's terminal output; `/sync` and the member check of both through P; P's
 *   `/version` shows it built no registry;
 * - acceptance 2: the isolation refusals on M;
 * - acceptance 2(f): a desktop stream dial with the other workspace's selector is refused, and a
 *   dial of a workspace not live loads nothing;
 * - acceptance 3: the split shape (P, M, and a worker-only W): a machine command written through
 *   P reaches A's daemon once through M's nudge hub, a pending effect of A is dispatched by M, and
 *   neither P nor W builds a registry;
 * - acceptance 4 (pairing): P mints A's code and drops A. M refuses the code in B, loads
 *   A live on redemption and refuses a second use;
 * - acceptance 5: a clean reload of A runs no recovery pass and leaves no `machine_links` row;
 * - acceptance 6: A's live load fails at the end of `hydrate` 20 times; every caller is refused
 *   with `workspace_unavailable`, B loads meanwhile, and no interval, wake-up listener or store
 *   of A is left; a process whose vault key cannot open A's data key refuses A the same way;
 * - acceptance 7: with `idleDropMs: 0`, a `/sync` page read slowly, a daemon's detach at its
 *   close, and a slow after-commit effect each finish on an open composition;
 * - acceptance 8: one device sign-in with a socket in A and in B, signed out: both close;
 * - acceptance 10: B's first connection completes while A holds its write lock in an open
 *   transaction (Postgres: without waiting for A);
 * - acceptance 12: a drain by SIGTERM closes A's composition before its sockets get 4503, and
 *   an effect run that outlives the drain's wait stays `running`;
 * - acceptance 13 (Postgres only): 20 workspaces with a daemon each on M; M stops and starts;
 *   every daemon redials and its workspace is live again; none sees another's machine;
 * - acceptance 11: a failed commit application in A drains A with reason `failed` in both hosts;
 *   B keeps working; A's next connection loads it fresh;
 * - acceptance 9: M's `/version` before, during and after A is live; the store is released.
 */
import { expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { asSessionId, type SessionId } from '@podium/model'
import {
  type BinaryEnvelopeHeader,
  CAP_MACHINE_QUERIES_V1,
  CAP_SYNC_HTTP_V1,
  CAP_TERMINAL_OUTPUT_BINARY_V1,
  CLIENT_WIRE_VERSION,
  decodeBinaryEnvelope,
  encodeBinaryEnvelope,
  PtyOutputBinaryMetadata,
  SIGN_IN_ENDED_CLOSE,
} from '@podium/protocol'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
  type DaemonMessage,
  type MachineCommandMessage,
} from '@podium/protocol/daemon'
import { decodeJoin } from '@podium/runtime/join'
import WebSocket from 'ws'
import { startCoreSession } from './test-support/core-session-start'
import {
  type CoreTestDaemon,
  fetchCoreDiagnostics,
  startCoreTestCluster,
} from './test-support/core-test-cluster'
import {
  CORE_SHARED_IDENTITY_ENV,
  type CoreWorkspaceHosts,
  ON_DEMAND_DRAIN_WAIT_MS_ENV,
  ON_DEMAND_FAILED_LOAD_BACKOFF_MS_ENV,
  ON_DEMAND_HYDRATE_FAILS_ENV,
  ON_DEMAND_IDLE_DROP_MS_ENV,
  ON_DEMAND_SEQUENCE_FILE_ENV,
  ON_DEMAND_WORKSPACES_ENV,
} from './test-support/core-test-on-demand'
import { fixtureInventory } from './test-support/daemon-inventory'
import { liveDial } from './test-support/live-dial'
import { daemonReportHistory, inventoryValueItems } from './test-support/machine-reports'
import type { TestStoreEngine } from './test-support/pg-test-database'
import { WORKSPACE_ID_HEADER } from './workspace-edge'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

const ENGINES: TestStoreEngine[] = ['sqlite', 'pg']
const A = 'ws_split_a'
const B = 'ws_split_b'
/** The api process and the machine process. */
const P = 0
const M = 1

const CAPS = [
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_QUERIES_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_TERMINAL_OUTPUT_BINARY_V1,
]

async function until(
  check: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`)
    await delay(20)
  }
}

/** P (api) and M (machine), hosted, with A and B provisioned and neither loaded. */
async function split(
  engine: TestStoreEngine,
  idleDropMs = 60_000,
  roles: Readonly<Record<number, string>> = { [P]: 'api', [M]: 'machine' },
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<Cluster> {
  const indices = Object.keys(roles).map(Number)
  const env = {
    [ON_DEMAND_WORKSPACES_ENV]: `${A},${B}`,
    [ON_DEMAND_IDLE_DROP_MS_ENV]: String(idleDropMs),
    ...extraEnv,
  }
  return await startCoreTestCluster(engine, {
    postgresProcesses: indices.length,
    sqliteProcesses: indices.length,
    roles,
    env: Object.fromEntries(indices.map((index) => [index, env])),
  })
}

interface Member {
  memberId: string
  accountId: string
  cookie: string
  signInId: string
}

const memberIn = async (
  cluster: Cluster,
  workspaceId: string,
  name: string,
  role: 'admin' | 'member' = 'admin',
): Promise<Member> =>
  (await cluster.workspace(P, { op: 'member', workspaceId, name, role })) as Member

const hostsOf = async (cluster: Cluster, index: number) =>
  (await cluster.workspace(index, { op: 'hosts' })) as CoreWorkspaceHosts

interface VersionTotals {
  process: {
    holderId: string
    dataHost: { loaded: number; loads: number }
    liveHost: { loaded: number } | null
    registriesConstructed: number
  }
}

async function versionOf(cluster: Cluster, index: number): Promise<VersionTotals> {
  const response = await fetchCoreDiagnostics(cluster.route(index))
  const text = await response.text()
  expect(text).not.toContain(A)
  expect(text).not.toContain(B)
  return JSON.parse(text) as VersionTotals
}

/** The test's daemon on a socket: what the server sent it, and a way to answer. */
function daemonOn(socket: WebSocket) {
  const frames: ControlMessage[] = []
  socket.on('message', (raw, isBinary) => {
    if (isBinary) return
    try {
      frames.push(JSON.parse(raw.toString()) as ControlMessage)
    } catch {
      // Not a control frame.
    }
  })
  return {
    frames,
    send: (message: DaemonMessage) => socket.send(JSON.stringify(message)),
    async waitFor<T extends ControlMessage>(
      matches: (frame: ControlMessage) => frame is T,
      timeoutMs = 15_000,
    ): Promise<T> {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const found = frames.find(matches)
        if (found) return found
        await delay(25)
      }
      throw new Error(`no matching frame within ${timeoutMs} ms: ${JSON.stringify(frames)}`)
    },
  }
}

interface Linked {
  readonly daemon: CoreTestDaemon
  readonly socket: WebSocket
  readonly link: ReturnType<typeof daemonOn>
  readonly reports: ReturnType<typeof daemonReportHistory>
}

const isHeldRequest = (
  frame: ControlMessage,
): frame is Extract<ControlMessage, { type: 'machineSessionsHeldRequest' }> =>
  frame.type === 'machineSessionsHeldRequest'

/** A daemon paired in `workspaceId` on M and linked there by its machine key, as a daemon does. */
async function linkIn(cluster: Cluster, workspaceId: string, reuse?: CoreTestDaemon) {
  const { code } = (await cluster.workspace(M, { op: 'pairingCode', workspaceId })) as {
    code: string
  }
  const daemon = await cluster.pairDaemon(M, code, workspaceId, reuse)
  const socket = await cluster.connectDaemon(M, daemon, CAPS, {
    [WORKSPACE_ID_HEADER]: workspaceId,
  })
  const link = daemonOn(socket)
  const reports = daemonReportHistory(`database-${daemon.machineId}-${workspaceId}`)
  await reports.attach(link)
  await reports.send(inventoryValueItems(fixtureInventory()))
  link.send({
    type: 'machineSessionsHeld',
    requestId: (await link.waitFor(isHeldRequest)).requestId,
    sessions: [],
    otherDurableLabels: [],
  })
  // The daemon's mark of the commands it received: delivery starts after it.
  link.send({
    type: 'machineCommandsReceived',
    databaseId: `database-${daemon.machineId}-${workspaceId}`,
    epoch: 0,
    mark: 0,
  })
  return { daemon, socket, link, reports } satisfies Linked
}

/** A shell session of `workspaceId` on the linked daemon, started and bound. */
async function liveSessionIn(
  cluster: Cluster,
  workspaceId: string,
  linked: Linked,
): Promise<SessionId> {
  let created: { sessionId: string } | undefined
  const by = Date.now() + 15_000
  while (!created) {
    try {
      created = (await cluster.workspace(M, {
        op: 'createSession',
        workspaceId,
        machineId: linked.daemon.machineId,
      })) as { sessionId: string }
    } catch (error) {
      if (Date.now() > by) throw error
      await delay(100)
    }
  }
  await startCoreSession(
    linked.link,
    linked.reports,
    `database-${linked.daemon.machineId}-${workspaceId}`,
    created.sessionId,
    { cmd: 'shell', cwd: '/proj', agentKind: 'shell', geometry: { cols: 80, rows: 24 } },
  )
  return asSessionId(created.sessionId)
}

/** The daemon prints to a session's terminal. */
const print = (linked: Linked, sessionId: SessionId, text: string) =>
  linked.socket.send(
    encodeBinaryEnvelope(
      { v: 1, type: 'ptyOutput', sessionId, sourceFrames: 1 } as BinaryEnvelopeHeader,
      Buffer.from(text, 'latin1'),
    ),
  )

interface ClientFrame {
  type: string
  [key: string]: unknown
}

/** A client app's request socket to workspace `workspaceId` on process `index`, said hello. */
async function clientIn(cluster: Cluster, index: number, workspaceId: string, cookie: string) {
  const route = cluster.routeIn(index, workspaceId, cookie)
  const socket = new WebSocket(liveDial(route.clientSocketUrl), { headers: route.clientHeaders })
  const frames: ClientFrame[] = []
  const output = new Map<string, string>()
  let closed: { code: number; reason: string } | undefined
  socket.on('message', (raw, isBinary) => {
    if (isBinary) {
      const decoded = decodeBinaryEnvelope(new Uint8Array(raw as Buffer), PtyOutputBinaryMetadata)
      const id = decoded.metadata.sessionId
      output.set(id, (output.get(id) ?? '') + Buffer.from(decoded.payload).toString('latin1'))
      return
    }
    frames.push(JSON.parse(raw.toString()) as ClientFrame)
  })
  const closing = new Promise<{ code: number; reason: string }>((resolve) =>
    socket.once('close', (code, reason) => {
      closed = { code, reason: reason.toString() }
      resolve(closed)
    }),
  )
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve())
    socket.once('error', reject)
    socket.once('unexpected-response', (_request, response) => {
      let body = ''
      response.on('data', (chunk: Buffer) => {
        body += chunk.toString()
      })
      response.on('end', () =>
        reject(new Error(`client upgrade answered ${response.statusCode} ${body}`)),
      )
    })
  })
  const send = (frame: unknown) => socket.send(JSON.stringify(frame))
  send({
    type: 'hello',
    clientId: '',
    viewport: { cols: 80, rows: 24, dpr: 1 },
    caps: [CAP_TERMINAL_OUTPUT_BINARY_V1, CAP_SYNC_HTTP_V1],
    wireVersion: CLIENT_WIRE_VERSION,
  })
  await until(() => frames.some((frame) => frame.type === 'welcome'), 'the client is welcomed')
  return {
    socket,
    frames,
    send,
    output: (sessionId: string) => output.get(sessionId) ?? '',
    closing,
    closed: () => closed,
    async attach(sessionId: SessionId) {
      send({ type: 'attach', sessionId })
      await until(
        () => frames.some((frame) => frame.type === 'attached' && frame.sessionId === sessionId),
        `attached to ${sessionId}: ${JSON.stringify(frames.map((frame) => frame.type))}`,
      )
    },
  }
}

/** A desktop stream upgrade of a session's view, routed to `workspaceId`: its answer status. */
async function desktopDial(
  cluster: Cluster,
  index: number,
  workspaceId: string,
  sessionId: string,
): Promise<number> {
  const route = cluster.routeIn(index, workspaceId)
  const view = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
  const url = `${route.httpUrl.replace(/^http/, 'ws')}/desktop-stream/view/${view}/session/${sessionId}/api/websockets`
  const socket = new WebSocket(liveDial(url), { headers: route.clientHeaders })
  return await new Promise<number>((resolve) => {
    socket.once('open', () => {
      socket.terminate()
      resolve(101)
    })
    socket.once('unexpected-response', (_request, response) => {
      resolve(response.statusCode ?? 0)
      socket.terminate()
    })
    socket.once('error', () => resolve(0))
  })
}

const isPriorityFor =
  (sessionId: SessionId) =>
  (frame: ControlMessage): frame is Extract<ControlMessage, { type: 'sessionPriority' }> =>
    frame.type === 'sessionPriority' && frame.sessionId === sessionId && frame.attached === true

test.each(
  ENGINES,
)('%s: P serves A and B from stored data; M holds both live, each client sees only its own daemon (acceptance 1, 9)', async (engine) => {
  const cluster = await split(engine)
  const sockets: WebSocket[] = []
  try {
    // ACCEPTANCE 9: nothing is live on M before a connection.
    const before = await versionOf(cluster, M)
    expect(before.process.liveHost?.loaded).toBe(0)
    const owners = {
      [A]: await memberIn(cluster, A, 'owner-a'),
      [B]: await memberIn(cluster, B, 'owner-b'),
    }
    const linked = { [A]: await linkIn(cluster, A), [B]: await linkIn(cluster, B) }
    sockets.push(linked[A].socket, linked[B].socket)
    const sessions = {
      [A]: await liveSessionIn(cluster, A, linked[A]),
      [B]: await liveSessionIn(cluster, B, linked[B]),
    }
    const clients = {
      [A]: await clientIn(cluster, M, A, owners[A].cookie),
      [B]: await clientIn(cluster, M, B, owners[B].cookie),
    }
    sockets.push(clients[A].socket, clients[B].socket)
    for (const workspace of [A, B] as const) {
      await clients[workspace].attach(sessions[workspace])
      await linked[workspace].link.waitFor(isPriorityFor(sessions[workspace]))
      print(linked[workspace], sessions[workspace], `printed in ${workspace}`)
    }
    await until(
      () =>
        clients[A].output(sessions[A]).includes(`printed in ${A}`) &&
        clients[B].output(sessions[B]).includes(`printed in ${B}`),
      'each client has its own daemon output',
    )
    expect(clients[A].output(sessions[B])).toBe('')
    expect(clients[B].output(sessions[A])).toBe('')
    expect((await versionOf(cluster, M)).process.liveHost?.loaded).toBe(2)
    expect([...((await hostsOf(cluster, M)).live?.ids ?? [])].sort()).toEqual([A, B])

    // Through P: `/sync` of each workspace for its member; the other workspace's member is no
    // member here.
    for (const workspace of [A, B] as const) {
      const other = workspace === A ? owners[B] : owners[A]
      const own = cluster.routeIn(P, workspace, owners[workspace].cookie)
      const bootstrap = await fetch(`${own.httpUrl}/sync/bootstrap`, { headers: own.clientHeaders })
      expect(bootstrap.status).toBe(200)
      expect(await bootstrap.text()).toContain(owners[workspace].memberId)
      const stranger = cluster.routeIn(P, workspace, other.cookie)
      const refused = await fetch(`${stranger.httpUrl}/sync/bootstrap`, {
        headers: stranger.clientHeaders,
      })
      console.log(`[POD-8102] /sync/bootstrap of ${workspace} for a non-member: ${refused.status}`)
      expect(refused.status).toBeGreaterThanOrEqual(400)
      await refused.text()
    }
    const totals = await versionOf(cluster, P)
    expect(totals.process.registriesConstructed).toBe(0)
    expect(totals.process.liveHost).toBeNull()
  } finally {
    for (const socket of sockets) socket.terminate()
    await cluster.close()
  }
}, 180_000)

test.each(
  ENGINES,
)('%s: M keeps A and B apart: selector, topic, input, one machine in both, one member in both (acceptance 2)', async (engine) => {
  const cluster = await split(engine)
  const sockets: WebSocket[] = []
  try {
    const owners = {
      [A]: await memberIn(cluster, A, 'apart-a'),
      [B]: await memberIn(cluster, B, 'apart-b'),
    }
    const linked = { [A]: await linkIn(cluster, A), [B]: await linkIn(cluster, B) }
    sockets.push(linked[A].socket, linked[B].socket)
    const sessionOfB = await liveSessionIn(cluster, B, linked[B])
    const clientA = await clientIn(cluster, M, A, owners[A].cookie)
    sockets.push(clientA.socket)

    // (a) A's daemon dials with B's selector: its key is not enrolled in B.
    const wrongSelector = await cluster
      .connectDaemon(M, linked[A].daemon, CAPS, { [WORKSPACE_ID_HEADER]: B })
      .then(
        (socket) => {
          socket.terminate()
          return 'admitted'
        },
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      )
    console.log(`[POD-8102] (a) A's daemon with B's selector: ${wrongSelector}`)
    expect(wrongSelector).not.toBe('admitted')
    expect(wrongSelector).toContain('auth-failed')

    // (b) A topic key of B is refused as an unknown key is.
    const unknownKey = `machine.metrics:${crypto.randomUUID()}`
    const keyOfB = `machine.metrics:${linked[B].daemon.machineId}`
    clientA.send({ type: 'topicSubscribe', key: unknownKey })
    clientA.send({ type: 'topicSubscribe', key: keyOfB })
    const answerTo = (key: string) => clientA.frames.find((frame) => frame.key === key)
    await until(
      () => answerTo(unknownKey) !== undefined && answerTo(keyOfB) !== undefined,
      `both subscriptions are answered: ${JSON.stringify(clientA.frames)}`,
    )
    console.log(`[POD-8102] (b) ${JSON.stringify([answerTo(unknownKey), answerTo(keyOfB)])}`)
    // The epoch's suffix counts the topics this process opened: it orders them, nothing more.
    const shape = (frame: ClientFrame | undefined) =>
      JSON.parse(
        JSON.stringify({ ...frame, key: '' }).replace(/("epoch":"[^"]+)\.\d+"/, '$1"'),
      ) as unknown
    expect(shape(answerTo(keyOfB))).toEqual(shape(answerTo(unknownKey)))
    expect(answerTo(keyOfB)?.type).toBe('topicSnapshot')

    // (c) Terminal input from A's client for a session of B reaches nothing of B.
    const framesBefore = clientA.frames.length
    clientA.send({
      type: 'input',
      input: { stream: 'fixture', seq: 1 },
      sessionId: sessionOfB,
      data: 'not yours\r',
    })
    await delay(500)
    console.log(
      `[POD-8102] (c) answers to the input: ${JSON.stringify(clientA.frames.slice(framesBefore))}`,
    )
    expect(
      linked[B].link.frames.filter(
        (frame) => 'sessionId' in frame && frame.sessionId === sessionOfB && frame.type === 'input',
      ),
    ).toEqual([])

    // (d) The same machine paired in A and in B: a session made in A reaches A's link only.
    const twin = await linkIn(cluster, B, linked[A].daemon)
    sockets.push(twin.socket)
    expect(twin.daemon.machineId).toBe(linked[A].daemon.machineId)
    const sessionOfA = (await cluster.workspace(M, {
      op: 'createSession',
      workspaceId: A,
      machineId: linked[A].daemon.machineId,
    })) as { sessionId: string }
    const isRun = (frame: ControlMessage) =>
      frame.type === 'machineCommand' && frame.kind === 'session.run'
    await until(() => linked[A].link.frames.some(isRun), "A's link gets A's session")
    await delay(300)
    expect(twin.link.frames.filter(isRun)).toEqual([])

    // (e) One account, a member of A and of B: disabling it in A closes its socket in A only.
    const both = await memberIn(cluster, A, 'both', 'member')
    const inB = (await cluster.workspace(P, {
      op: 'member',
      workspaceId: B,
      name: 'both',
      role: 'member',
      accountId: both.accountId,
    })) as { memberId: string }
    console.log(`[POD-8102] (e) member ids: A ${both.memberId}, B ${inB.memberId}`)
    const bothInA = await clientIn(cluster, M, A, both.cookie)
    const bothInB = await clientIn(cluster, M, B, both.cookie)
    sockets.push(bothInA.socket, bothInB.socket)
    await cluster.workspace(P, { op: 'disableMember', workspaceId: A, memberId: both.memberId })
    const endedInA = await bothInA.closing
    console.log(`[POD-8102] (e) A's socket closed: ${JSON.stringify(endedInA)}`)
    // P publishes the access change; M's follower closes the affected membership
    // with its typed refusal while the same account's B socket stays open.
    expect(endedInA).toEqual(SIGN_IN_ENDED_CLOSE.accessEnded)
    await delay(500)
    expect(bothInB.closed()).toBeUndefined()

    // (f) A desktop stream upgrade for a session of A, with B's selector: B's transport holds no
    // view of it. (A view grant is minted through tRPC, which an api process answers 503 until
    // POD-8105; the dial carries a view id B never issued, as one of A's would be to B.)
    expect(await desktopDial(cluster, M, B, sessionOfA.sessionId)).toBe(401)
  } finally {
    for (const socket of sockets) socket.terminate()
    await cluster.close()
  }
}, 180_000)

test.each(
  ENGINES,
)('%s: removing a shared membership preserves the account and B HTTP sign-in (POD-8266)', async (engine) => {
  const cluster = await split(
    engine,
    60_000,
    { [P]: 'api', [M]: 'machine' },
    {
      [CORE_SHARED_IDENTITY_ENV]: '1',
    },
  )
  const sockets: WebSocket[] = []
  try {
    await memberIn(cluster, A, 'shared-admin-a')
    await memberIn(cluster, B, 'shared-admin-b')
    const both = await memberIn(cluster, A, 'shared-member', 'member')
    const inB = (await cluster.workspace(P, {
      op: 'member',
      workspaceId: B,
      name: 'shared-member',
      role: 'member',
      accountId: both.accountId,
    })) as Member
    const socketA = await clientIn(cluster, M, A, both.cookie)
    const socketB = await clientIn(cluster, M, B, both.cookie)
    sockets.push(socketA.socket, socketB.socket)
    const bootstrap = async (workspace: string) => {
      const route = cluster.routeIn(P, workspace, both.cookie)
      return await fetch(`${route.httpUrl}/sync/bootstrap`, { headers: route.clientHeaders })
    }
    const signedInAsB = async () => {
      const route = cluster.routeIn(P, B, both.cookie)
      const response = await fetch(`${route.httpUrl}/auth/status`, { headers: route.clientHeaders })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ authed: true, memberId: inB.memberId })
    }
    const before = await bootstrap(B)
    expect(before.status).toBe(200)
    await before.text()
    await signedInAsB()
    await cluster.workspace(P, { op: 'removeMember', workspaceId: A, memberId: both.memberId })
    expect(await socketA.closing).toEqual(SIGN_IN_ENDED_CLOSE.accessEnded)
    const after = await bootstrap(B)
    expect(after.status).toBe(200)
    await after.text()
    await signedInAsB()
    expect(socketB.closed()).toBeUndefined()
    const refused = await bootstrap(A)
    expect([401, 403, 404]).toContain(refused.status)
    await refused.text()
  } finally {
    for (const socket of sockets) socket.terminate()
    await cluster.close()
  }
}, 180_000)

test.each(
  ENGINES,
)('%s: signing out a device sign-in closes its sockets in A and in B at once (acceptance 8)', async (engine) => {
  const cluster = await split(engine)
  const sockets: WebSocket[] = []
  try {
    const both = await memberIn(cluster, A, 'signed-in-twice', 'member')
    await cluster.workspace(P, {
      op: 'member',
      workspaceId: B,
      name: 'signed-in-twice',
      role: 'member',
      accountId: both.accountId,
    })
    const inA = await clientIn(cluster, M, A, both.cookie)
    const inB = await clientIn(cluster, M, B, both.cookie)
    sockets.push(inA.socket, inB.socket)
    const at = Date.now()
    await cluster.workspace(P, { op: 'signOut', workspaceId: A, signInId: both.signInId })
    const [endA, endB] = await Promise.all([inA.closing, inB.closing])
    console.log(`[POD-8102] sign-out: A ${JSON.stringify(endA)}, B ${JSON.stringify(endB)}`)
    // Account-wide sign-out reaches both memberships through the identity follower.
    expect([endA, endB]).toEqual([SIGN_IN_ENDED_CLOSE.signedOut, SIGN_IN_ENDED_CLOSE.signedOut])
    expect(Date.now() - at).toBeLessThan(2_000)
  } finally {
    for (const socket of sockets) socket.terminate()
    await cluster.close()
  }
}, 120_000)

test.each(
  ENGINES,
)('%s: A drops from M after its last socket and the idle time; its store is released (acceptance 9)', async (engine) => {
  const cluster = await split(engine, 500)
  try {
    const owner = await memberIn(cluster, A, 'idle-owner')
    const start = await hostsOf(cluster, M)
    const stores = start.data
    const client = await clientIn(cluster, M, A, owner.cookie)
    expect((await versionOf(cluster, M)).process.liveHost?.loaded).toBe(1)
    client.socket.close()
    await client.closing
    await until(
      async () => (await versionOf(cluster, M)).process.liveHost?.loaded === 0,
      'A is dropped after the idle time',
    )
    // The live composition's data hold lingers too: the data composition drops once more after
    // the idle time.
    await until(
      async () => (await hostsOf(cluster, M)).data.ids.length === 0,
      "A's data composition is dropped after the idle time",
    )
    const after = await hostsOf(cluster, M)
    expect(after.live?.ids).toEqual([])
    expect(after.data.ids).toEqual([])
    expect(after.data.drops).toBeGreaterThan(stores.drops)
    expect(after.recoveryPasses).toEqual({})
    // `StoreDatabase` holds no store of A, and nothing of A runs a timer or listens.
    expect(after.stores).toBe(start.stores)
    expect(after.intervals).toBe(start.intervals)
    expect(after.wakeUpSubscribers).toEqual(start.wakeUpSubscribers)
    // A desktop stream dial of A, not live: refused without a load (its grant would be in A's
    // live composition, which is gone).
    expect(await desktopDial(cluster, M, A, 'ses_gone')).toBe(401)
    const still = await hostsOf(cluster, M)
    // The binding reads that A exists through its data composition, which is gone at once.
    expect(still.live?.loads).toBe(after.live?.loads)
    expect(still.data.ids).toEqual([])
  } finally {
    await cluster.close()
  }
}, 120_000)

test.each(
  ENGINES,
)("%s: split shape: a command written through P reaches A's daemon once through M's nudge; M dispatches A's pending effect; W builds nothing (acceptance 3)", async (engine) => {
  const W = 2
  // The nudge hub's healing poll (the wake-up poll's period) is longer than the test: the
  // command can only arrive through the nudge the write raised.
  const cluster = await split(
    engine,
    60_000,
    { [P]: 'api', [M]: 'machine', [W]: 'worker' },
    { PODIUM_WAKE_UP_POLL_MS: '600000' },
  )
  const sockets: WebSocket[] = []
  try {
    await memberIn(cluster, A, 'split-owner')
    const linked = await linkIn(cluster, A)
    sockets.push(linked.socket)
    const machineId = linked.daemon.machineId
    const commandId = crypto.randomUUID()
    const writtenAt = Date.now()
    await cluster.workspace(P, {
      op: 'createMachineCommand',
      workspaceId: A,
      machineId,
      commandId,
      body: { n: 1 },
    })
    const isCommand = (frame: ControlMessage): frame is MachineCommandMessage =>
      frame.type === 'machineCommand' && frame.id === commandId
    const command = await linked.link.waitFor(isCommand, 10_000)
    console.log(
      `[POD-8102] the command reached A's daemon ${Date.now() - writtenAt} ms after P wrote it`,
    )
    const saved = await linked.reports.send([
      {
        kind: 'machineCommandResult',
        body: { epoch: command.epoch, id: commandId, state: 'succeeded', result: { n: 1 } },
      },
    ])
    expect(saved.refused).toEqual([])
    const stateOf = async () =>
      (
        (await cluster.workspace(P, { op: 'getMachineCommand', workspaceId: A, commandId })) as {
          state?: string
        } | null
      )?.state
    await until(async () => (await stateOf()) === 'succeeded', 'the end is saved')
    await delay(500)
    expect(linked.link.frames.filter(isCommand)).toHaveLength(1)

    // A pending effect of A, written through P: M's runner dispatches it (its scan asks A's
    // daemon, which does not answer, so it stays running).
    const effectId = `eff_split_${crypto.randomUUID()}`
    await cluster.workspace(P, { op: 'createScanEffect', workspaceId: A, machineId, effectId })
    const effectOf = async () =>
      (await cluster.workspace(P, { op: 'getEffect', workspaceId: A, effectId })) as {
        status: string
        attempts: number
        stage: string | null
      } | null
    await until(async () => (await effectOf())?.status !== 'pending', 'M dispatches the effect')
    const dispatched = await effectOf()
    console.log(`[POD-8102] the effect after dispatch: ${JSON.stringify(dispatched)}`)
    expect(dispatched?.status).toBe('running')

    // Neither P nor W built a registry or loaded anything live.
    for (const index of [P, W]) {
      const totals = await versionOf(cluster, index)
      expect(totals.process.registriesConstructed).toBe(0)
      expect(totals.process.liveHost).toBeNull()
    }
    // The worker may load data for due workspace jobs (usage measurement and
    // housekeeping). The live-host/registry checks above prove it owns no live
    // machine; the effect still dispatches exactly once through M's link.
    expect(dispatched?.attempts).toBe(1)
  } finally {
    for (const socket of sockets) socket.terminate()
    await cluster.close()
  }
}, 180_000)

test.each(
  ENGINES,
)('%s: A dropped cleanly loads again with no recovery pass and no machine_links row left (acceptance 5)', async (engine) => {
  const cluster = await split(engine, 500)
  try {
    await memberIn(cluster, A, 'reload-owner')
    const linked = await linkIn(cluster, A)
    const machineId = linked.daemon.machineId
    expect(await cluster.workspace(M, { op: 'linkRow', workspaceId: A, machineId })).not.toBeNull()
    linked.socket.close()
    await until(
      async () => !(await hostsOf(cluster, M)).live?.ids.includes(A),
      "A's last socket closed and the idle time passed",
    )
    expect(await cluster.workspace(P, { op: 'linkRow', workspaceId: A, machineId })).toBeNull()
    // A new connection loads A again: a load, not a recovery.
    const again = await cluster.connectDaemon(M, linked.daemon, CAPS, { [WORKSPACE_ID_HEADER]: A })
    try {
      const hosts = await hostsOf(cluster, M)
      expect(hosts.live?.ids).toEqual([A])
      expect(hosts.recoveryPasses).toEqual({ [A]: 0 })
    } finally {
      again.terminate()
    }
  } finally {
    await cluster.close()
  }
}, 120_000)

test.each(
  ENGINES,
)('%s: a failed commit application in A drains A in both hosts; B keeps working; A loads fresh (acceptance 11)', async (engine) => {
  const cluster = await split(engine)
  const sockets: WebSocket[] = []
  try {
    const owners = {
      [A]: await memberIn(cluster, A, 'failed-a'),
      [B]: await memberIn(cluster, B, 'failed-b'),
    }
    const inA = await clientIn(cluster, M, A, owners[A].cookie)
    const inB = await clientIn(cluster, M, B, owners[B].cookie)
    sockets.push(inA.socket, inB.socket)
    const loadsBefore = (await hostsOf(cluster, M)).live?.loads ?? 0
    expect(await cluster.workspace(M, { op: 'failCommit', workspaceId: A })).toBe(
      'StoreUnhealthyError',
    )
    const ended = await inA.closing
    console.log(`[POD-8102] A's socket after the failed commit: ${JSON.stringify(ended)}`)
    expect(ended.code).toBe(4503)
    await until(
      async () => (await hostsOf(cluster, M)).dropped.filter((drop) => drop.id === A).length === 2,
      'A is drained in both hosts',
    )
    const hosts = await hostsOf(cluster, M)
    expect(hosts.dropped.filter((drop) => drop.id === A)).toEqual([
      { host: 'live', id: A, reason: 'failed' },
      { host: 'data', id: A, reason: 'failed' },
    ])
    expect(hosts.live?.ids).toEqual([B])
    expect(hosts.data.ids).toEqual([B])
    // B keeps working: its socket is open and answers.
    expect(inB.closed()).toBeUndefined()
    const before = inB.frames.length
    inB.send({ type: 'topicSubscribe', key: `machine.metrics:${crypto.randomUUID()}` })
    await until(() => inB.frames.length > before, "B's socket answers")
    // A's next connection loads it fresh, and works.
    const again = await clientIn(cluster, M, A, owners[A].cookie)
    sockets.push(again.socket)
    const reloaded = await hostsOf(cluster, M)
    expect([...(reloaded.live?.ids ?? [])].sort()).toEqual([A, B])
    expect(reloaded.live?.loads).toBe(loadsBefore + 1)
    expect(reloaded.recoveryPasses[A]).toBe(0)
  } finally {
    for (const socket of sockets) socket.terminate()
    await cluster.close()
  }
}, 120_000)

test.each(
  ENGINES,
)('%s: a load of A failing at the end of hydrate 20 times leaves nothing of A; B loads meanwhile (acceptance 6)', async (engine) => {
  const cluster = await split(
    engine,
    500,
    { [P]: 'api', [M]: 'machine' },
    { [ON_DEMAND_HYDRATE_FAILS_ENV]: `${A}:20`, [ON_DEMAND_FAILED_LOAD_BACKOFF_MS_ENV]: '0' },
  )
  try {
    const owners = {
      [A]: await memberIn(cluster, A, 'half-a'),
      [B]: await memberIn(cluster, B, 'half-b'),
    }
    const start = await hostsOf(cluster, M)
    const refusals: string[] = []
    let clientB: Awaited<ReturnType<typeof clientIn>> | undefined
    for (let attempt = 0; attempt < 20; attempt++) {
      refusals.push(
        await clientIn(cluster, M, A, owners[A].cookie).then(
          (client) => {
            client.socket.terminate()
            return 'admitted'
          },
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        ),
      )
      if (attempt === 9) clientB = await clientIn(cluster, M, B, owners[B].cookie)
    }
    console.log(`[POD-8102] the first refusal of A: ${refusals[0]}`)
    expect(new Set(refusals).size).toBe(1)
    expect(refusals[0]).toContain('503')
    expect(refusals[0]).toContain('workspace_unavailable')
    const failed = await hostsOf(cluster, M)
    expect(failed.hydrateFaults).toBe(20)
    expect(failed.live?.ids).toEqual([B])
    expect(failed.data.ids).toEqual([B])
    expect(failed.wakeUpSubscribers[A]).toBe(start.wakeUpSubscribers[A])
    // B closes and drops: everything is back at the start values.
    clientB?.socket.close()
    await until(async () => {
      const hosts = await hostsOf(cluster, M)
      return hosts.live?.ids.length === 0 && hosts.data.ids.length === 0
    }, 'B is dropped after the idle time')
    const end = await hostsOf(cluster, M)
    console.log(
      `[POD-8102] start ${JSON.stringify({ intervals: start.intervals, stores: start.stores, subscribers: start.wakeUpSubscribers })}, end ${JSON.stringify({ intervals: end.intervals, stores: end.stores, subscribers: end.wakeUpSubscribers })}`,
    )
    expect(end.intervals).toBe(start.intervals)
    expect(end.stores).toBe(start.stores)
    expect(end.wakeUpSubscribers).toEqual(start.wakeUpSubscribers)
  } finally {
    await cluster.close()
  }
}, 180_000)

test.each(
  ENGINES,
)("%s: a process whose key cannot open A's vault does not serve A; B is served (acceptance 6)", async (engine) => {
  // A HALF-DONE OUTSIDE KEY ROTATION. P's key file already has the new key as `current` and the
  // old one as `previous`; M's still has the old key alone. A hosted writer whose key does not
  // open the install vault refuses its boot, so M must hold the old key to start at all: it opens
  // the install and B, whose data key the old key wraps, and not A, whose data key the new one does.
  const dir = await mkdtemp(join(tmpdir(), 'podium-vault-'))
  const [oldKey, newKey] = [randomBytes(32), randomBytes(32)].map((key) => key.toString('base64'))
  const keyFile = { [P]: join(dir, 'p.key'), [M]: join(dir, 'm.key') }
  for (const path of Object.values(keyFile))
    await writeFile(path, `${oldKey}\n`, { flag: 'wx', mode: 0o600 })
  const env = {
    [ON_DEMAND_WORKSPACES_ENV]: `${A},${B}`,
    [ON_DEMAND_IDLE_DROP_MS_ENV]: '60000',
    // Accounts are the platform's, as on hosted: neither process builds an identity of its own.
    [CORE_SHARED_IDENTITY_ENV]: '1',
  }
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 2,
    sqliteProcesses: 2,
    roles: { [P]: 'api', [M]: 'machine' },
    env: {
      [P]: { ...env, PODIUM_VAULT_KEY_FILE: keyFile[P] },
      [M]: { ...env, PODIUM_VAULT_KEY_FILE: keyFile[M] },
    },
  })
  const sockets: WebSocket[] = []
  try {
    const ownerB = await memberIn(cluster, B, 'vault-b')
    await cluster.workspace(P, { op: 'sealSecret', workspaceId: B })
    // A workspace's vault reads the key file when the workspace loads; P holds no A yet.
    expect((await hostsOf(cluster, P)).data.ids).not.toContain(A)
    await writeFile(keyFile[P], JSON.stringify({ current: newKey, previous: [oldKey] }))
    const ownerA = await memberIn(cluster, A, 'vault-a')
    await cluster.workspace(P, { op: 'sealSecret', workspaceId: A })
    const refusal = await clientIn(cluster, M, A, ownerA.cookie).then(
      (client) => {
        sockets.push(client.socket)
        return 'admitted'
      },
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )
    console.log(`[POD-8102] ${engine}: A on M with another vault key: ${refusal}`)
    expect(refusal).toContain('503')
    expect(refusal).toContain('workspace_unavailable')
    const hosts = await hostsOf(cluster, M)
    expect(hosts.data.ids).not.toContain(A)
    expect(hosts.live?.ids ?? []).not.toContain(A)
    expect(hosts.registriesConstructed).toBe(0)
    const clientB = await clientIn(cluster, M, B, ownerB.cookie)
    sockets.push(clientB.socket)
    expect((await hostsOf(cluster, M)).live?.ids).toEqual([B])
  } finally {
    for (const socket of sockets) socket.terminate()
    await cluster.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 120_000)

test.each(
  ENGINES,
)("%s: B's first connection completes while A holds its write lock (acceptance 10)", async (engine) => {
  const cluster = await split(engine)
  const sockets: WebSocket[] = []
  try {
    await memberIn(cluster, A, 'lock-a')
    const ownerB = await memberIn(cluster, B, 'lock-b')
    const HOLD_MS = 4_000
    expect(await cluster.workspace(M, { op: 'holdWrite', workspaceId: A, ms: HOLD_MS })).toBe(
      'holding',
    )
    const at = Date.now()
    const client = await clientIn(cluster, M, B, ownerB.cookie)
    sockets.push(client.socket)
    const elapsed = Date.now() - at
    console.log(
      `[POD-8102] ${engine}: B's first connection took ${elapsed} ms; A holds ${HOLD_MS} ms`,
    )
    expect((await hostsOf(cluster, M)).live?.ids).toContain(B)
    // Postgres: B's load does not wait for A's transaction. SQLite: one writer, so after it.
    if (engine === 'pg') expect(elapsed).toBeLessThan(HOLD_MS)
  } finally {
    for (const socket of sockets) socket.terminate()
    await cluster.close()
  }
}, 120_000)

test.each(
  ENGINES,
)('%s: SIGTERM drains A: its composition closes before its sockets get 4503; a running effect stays running (acceptance 12)', async (engine) => {
  const dir = await mkdtemp(join(tmpdir(), 'pod8102-drain-'))
  const sequenceFile = join(dir, 'sequence')
  const cluster = await split(
    engine,
    60_000,
    { [P]: 'api', [M]: 'machine' },
    { [ON_DEMAND_SEQUENCE_FILE_ENV]: sequenceFile, [ON_DEMAND_DRAIN_WAIT_MS_ENV]: '1000' },
  )
  try {
    const owner = await memberIn(cluster, A, 'drain-owner')
    const linked = await linkIn(cluster, A)
    const daemonEnded = new Promise<{ code: number; at: number }>((resolve) =>
      linked.socket.once('close', (code) => resolve({ code, at: Date.now() })),
    )
    const client = await clientIn(cluster, M, A, owner.cookie)
    const clientEnded = client.closing.then((end) => ({ ...end, at: Date.now() }))
    // An effect of A whose run outlives the drain's wait: its scan asks A's daemon, which
    // does not answer.
    const effectId = `eff_drain_${crypto.randomUUID()}`
    await cluster.workspace(P, {
      op: 'createScanEffect',
      workspaceId: A,
      machineId: linked.daemon.machineId,
      effectId,
    })
    const statusOf = async () =>
      (
        (await cluster.workspace(P, { op: 'getEffect', workspaceId: A, effectId })) as {
          status: string
        } | null
      )?.status
    await until(async () => (await statusOf()) === 'running', 'M runs the effect')
    // It outlives the drain's wait on its own.
    await delay(1_500)
    expect(await statusOf()).toBe('running')

    await cluster.stop(M)
    const [ended, daemonEnd] = await Promise.all([clientEnded, daemonEnded])
    const steps = (await readFile(sequenceFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => {
        const [at, step, id] = line.split(' ')
        return { at: Number(at), step, id }
      })
      // The load notes (POD-8180) are not this point's.
      .filter((step) => step.id === A && step.step !== 'load')
    console.log(
      `[POD-8102] drain: ${JSON.stringify(steps)}; client ${JSON.stringify(ended)}; daemon ${JSON.stringify(daemonEnd)}`,
    )
    expect(steps.map((step) => step.step)).toEqual(['close-start', 'close-end', 'end-sockets'])
    expect(ended.code).toBe(4503)
    expect(daemonEnd.code).toBe(4503)
    const closedAt = steps[1]?.at ?? Number.POSITIVE_INFINITY
    expect(ended.at).toBeGreaterThanOrEqual(closedAt)
    expect(daemonEnd.at).toBeGreaterThanOrEqual(closedAt)
    console.log(
      `[POD-8102] the effect after the drain: ${JSON.stringify(await cluster.workspace(P, { op: 'getEffect', workspaceId: A, effectId }))}`,
    )
    expect(await statusOf()).toBe('running')
  } finally {
    await cluster.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 120_000)

test("pg: 20 workspaces with a daemon each; M restarts; every daemon redials; none sees another's machine (acceptance 13)", async () => {
  const many = Array.from({ length: 20 }, (_, index) => `ws_many_${String(index).padStart(2, '0')}`)
  const cluster = await split(
    'pg',
    60_000,
    { [P]: 'api', [M]: 'machine' },
    {
      [ON_DEMAND_WORKSPACES_ENV]: many.join(','),
    },
  )
  const sockets: WebSocket[] = []
  try {
    const daemons = new Map<string, CoreTestDaemon>()
    for (const workspaceId of many) {
      await memberIn(cluster, workspaceId, `many-${workspaceId}`)
      const linked = await linkIn(cluster, workspaceId)
      sockets.push(linked.socket)
      daemons.set(workspaceId, linked.daemon)
    }
    expect([...((await hostsOf(cluster, M)).live?.ids ?? [])].sort()).toEqual(many)

    await cluster.stop(M)
    await cluster.start(M)
    expect((await hostsOf(cluster, M)).live?.ids).toEqual([])
    const startedAt = Date.now()
    for (const workspaceId of many) {
      const daemon = daemons.get(workspaceId) as CoreTestDaemon
      sockets.push(
        await cluster.connectDaemon(M, daemon, CAPS, { [WORKSPACE_ID_HEADER]: workspaceId }),
      )
    }
    console.log(`[POD-8102] 20 daemons redialled in ${Date.now() - startedAt} ms`)
    const after = await hostsOf(cluster, M)
    expect([...(after.live?.ids ?? [])].sort()).toEqual(many)
    expect(Object.values(after.recoveryPasses).every((passes) => passes === 0)).toBe(true)
    // Each workspace has its own machine's link row and none of the next one's.
    for (const [index, workspaceId] of many.entries()) {
      const own = daemons.get(workspaceId)?.machineId as string
      const next = daemons.get(many[(index + 1) % many.length] as string)?.machineId as string
      expect(
        await cluster.workspace(P, { op: 'linkRow', workspaceId, machineId: own }),
      ).not.toBeNull()
      expect(await cluster.workspace(P, { op: 'linkRow', workspaceId, machineId: next })).toBeNull()
    }
  } finally {
    for (const socket of sockets) socket.terminate()
    await cluster.close()
  }
}, 300_000)

test.each(
  ENGINES,
)('%s: idleDropMs 0: a /sync page read slowly ends on an open composition (acceptance 7)', async (engine) => {
  const cluster = await split(engine, 0)
  try {
    const owner = await memberIn(cluster, A, 'slow-page')
    const own = cluster.routeIn(P, A, owner.cookie)
    const response = await fetch(`${own.httpUrl}/sync/bootstrap`, { headers: own.clientHeaders })
    expect(response.status).toBe(200)
    // The reader waits before it reads the body: the request hold lasts until the body ends.
    await delay(1_000)
    const body = await response.text()
    // The whole page arrived, on a composition that stayed open for it.
    expect(body.trimEnd().split('\n').at(-1)).toContain('"type":"syncComplete"')
    await until(async () => (await hostsOf(cluster, P)).data.ids.length === 0, 'A drops on P')
  } finally {
    await cluster.close()
  }
}, 120_000)

test.each(
  ENGINES,
)("%s: idleDropMs 0: a daemon's detach at its close finishes before A drops (acceptance 7)", async (engine) => {
  const cluster = await split(engine, 0)
  try {
    await memberIn(cluster, A, 'slow-detach')
    const linked = await linkIn(cluster, A)
    const machineId = linked.daemon.machineId
    expect(await cluster.workspace(M, { op: 'linkRow', workspaceId: A, machineId })).not.toBeNull()
    linked.socket.close()
    await until(async () => {
      const hosts = await hostsOf(cluster, M)
      return hosts.live?.ids.length === 0 && hosts.data.ids.length === 0
    }, 'A drops on M at once')
    // The detach wrote its end: no link row is left.
    expect(await cluster.workspace(P, { op: 'linkRow', workspaceId: A, machineId })).toBeNull()
  } finally {
    await cluster.close()
  }
}, 120_000)

test.each(
  ENGINES,
)('%s: idleDropMs 0: a slow after-commit effect reads an open store (acceptance 7)', async (engine) => {
  const cluster = await split(engine, 0)
  try {
    await memberIn(cluster, A, 'slow-after-commit')
    expect(await cluster.workspace(P, { op: 'slowAfterCommit', workspaceId: A, ms: 1_000 })).toBe(
      'read',
    )
    await until(async () => (await hostsOf(cluster, P)).data.ids.length === 0, 'A drops on P')
  } finally {
    await cluster.close()
  }
}, 120_000)

test.each(
  ENGINES,
)('%s: a pairing code redeems once, after the live load it causes (acceptance 4)', async (engine) => {
  const cluster = await split(engine, 500, undefined, {
    PODIUM_PUBLIC_URL: 'https://pair.example.test',
    PODIUM_UPDATE_CHANNEL: 'edge',
  })
  try {
    const owner = await memberIn(cluster, A, 'pair-owner')
    const client = cluster.clientIn(P, A, owner.cookie)
    const { code, joinCommand } = await client.machines.pairingCode.mutate({ podiumManaged: false })
    expect(joinCommand).toContain('--channel edge')
    expect(decodeJoin(joinCommand?.split(' --join ')[1] ?? '')).toMatchObject({
      workspaceId: A,
      pairCode: code,
      podiumManaged: false,
    })
    await until(async () => (await hostsOf(cluster, P)).data.ids.length === 0, 'A drops on P')
    const api = (await versionOf(cluster, P)).process
    expect(api.registriesConstructed).toBe(0)
    expect(api.liveHost).toBeNull()
    await expect(cluster.pairDaemon(M, code, B)).rejects.toThrow(/auth-failed/)
    expect((await hostsOf(cluster, M)).live?.loads).toBe(0)
    expect(await cluster.workspace(P, { op: 'peekPairingCode', workspaceId: A, code })).toBe(true)
    const daemon = await cluster.pairDaemon(M, code, A)
    const after = await hostsOf(cluster, M)
    expect(after.live?.loads).toBe(1)
    expect(await cluster.workspace(P, { op: 'peekPairingCode', workspaceId: A, code })).toBe(false)
    const again = await cluster.pairDaemon(M, code, A).then(
      () => 'paired',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )
    console.log(`[POD-8102] a second use of the code: ${again}`)
    expect(again).toContain('auth-failed')
    expect(await client.machines.list.query()).toContainEqual(
      expect.objectContaining({ id: daemon.machineId, owned: true }),
    )
  } finally {
    await cluster.close()
  }
}, 120_000)
