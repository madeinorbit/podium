/**
 * TWO WORKSPACES LOADED ON DEMAND, ACROSS PROCESSES (POD-8102; design POD-8084), on each store
 * engine. An api process P and a machine process M share one database in hosted mode and name no
 * workspace; the test provisions A and B. P serves both from stored data and builds no registry.
 * M loads a workspace live when it admits that workspace's daemon link or client socket, and keeps
 * the two apart.
 *
 * - acceptance 1: each workspace's daemon link and client socket on M, each client seeing only
 *   its own daemon's terminal output; `/sync` and the member check of both through P; P's
 *   `/version`; a registry procedure through P answers `503 machine_role_required`;
 * - acceptance 2: the isolation refusals on M;
 * - acceptance 3: the split shape (P, M, and a worker-only W): a machine command written through
 *   P reaches A's daemon once through M's nudge hub, a pending effect of A is dispatched by M, and
 *   neither P nor W builds a registry;
 * - acceptance 5: a clean reload of A runs no recovery pass and leaves no `machine_links` row;
 * - acceptance 8: one device sign-in with a socket in A and in B, signed out: both close;
 * - acceptance 9: M's `/version` before, during and after A is live; the store is released.
 */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import { asSessionId, type SessionId } from '@podium/model'
import {
  type BinaryEnvelopeHeader,
  CAP_SYNC_HTTP_V1,
  CAP_TERMINAL_OUTPUT_BINARY_V1,
  CLIENT_WIRE_VERSION,
  decodeBinaryEnvelope,
  encodeBinaryEnvelope,
  PtyOutputBinaryMetadata,
} from '@podium/protocol'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
  type DaemonMessage,
  type MachineCommandMessage,
} from '@podium/protocol/daemon'
import WebSocket from 'ws'
import { startCoreSession } from './test-support/core-session-start'
import { type CoreTestDaemon, startCoreTestCluster } from './test-support/core-test-cluster'
import {
  type CoreWorkspaceHosts,
  ON_DEMAND_IDLE_DROP_MS_ENV,
  ON_DEMAND_WORKSPACES_ENV,
} from './test-support/core-test-on-demand'
import { fixtureInventory } from './test-support/daemon-inventory'
import { daemonReportHistory, inventoryValueItems } from './test-support/machine-reports'
import { WORKSPACE_ID_HEADER } from './workspace-edge'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

const ENGINES = ['sqlite', 'pg'] as const
const A = 'ws_split_a'
const B = 'ws_split_b'
/** The api process and the machine process. */
const P = 0
const M = 1

const CAPS = [
  CAP_MACHINE_COMMANDS_V1,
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
  engine: (typeof ENGINES)[number],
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
    dataHost: { loaded: number }
    liveHost: { loaded: number } | null
    registriesConstructed: number
  }
}

async function versionOf(cluster: Cluster, index: number): Promise<VersionTotals> {
  const response = await fetch(`${cluster.route(index).httpUrl}/version`)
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
  const socket = new WebSocket(route.clientSocketUrl, { headers: route.clientHeaders })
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
    socket.once('unexpected-response', (_request, response) =>
      reject(new Error(`client upgrade answered ${response.statusCode}`)),
    )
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
    for (const workspace of [A, B]) {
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
    for (const workspace of [A, B]) {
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
    await expect(
      cluster
        .clientIn(P, A, owners[A].cookie)
        .machines.pairingCode.mutate({ podiumManaged: false }),
    ).rejects.toThrow(/machine_role_required/)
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
    clientA.send({ type: 'input', sessionId: sessionOfB, data: 'not yours\r' })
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
    await cluster.workspace(M, {
      op: 'createSession',
      workspaceId: A,
      machineId: linked[A].daemon.machineId,
    })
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
    await delay(500)
    expect(bothInB.closed()).toBeUndefined()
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
    const stores = (await hostsOf(cluster, M)).data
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
    expect((await versionOf(cluster, W)).process.dataHost.loaded).toBe(0)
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
