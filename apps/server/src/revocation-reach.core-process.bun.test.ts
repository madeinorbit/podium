/**
 * REVOCATION REACH ON THE HOSTED SHAPE (POD-8449).
 *
 * When someone loses access, every process that serves them stops within a stated bound of the
 * commit: 5 seconds with the wake-up signals delivered, 20 seconds with every signal dropped; an
 * api request is refused from the first request after the commit. One Postgres database and six
 * server processes, hosted: two `api` (0, 1), one `sync` (2, `/feed`), two `machine` (3, 4; the
 * fixture holds its workspace live in both, so a member's request sockets sit on two processes)
 * and one `worker` (5). A daemon played by the test links to machine process 3.
 *
 * One cluster per signal mode; one case per event, every channel of it timed from the commit
 * (the moment the committing call returned):
 *
 *  - removed in the platform: the identity catch-up's member-row write, in the worker (the Podium
 *    half; podium-cloud's `membership-notices.test.ts` proves the platform schedules that job
 *    when its change commits);
 *  - removed in the workspace, disabled in the workspace: the next api request, `/feed`, both
 *    `/client` sockets, terminal input racing the close (none sent later than the bound after the
 *    commit reaches the daemon: keystrokes use the machine process's drive verdicts, POD-8862), the
 *    session tool token of the member's session, and the stop of their running agent;
 *  - role lowered: the next admin-only request, both `/client` sockets rescoped;
 *  - sign-out everywhere: the next request, `/feed`, both `/client` sockets;
 *  - a machine share withdrawn: the machine's topic on the member's `/client` socket;
 *  - a machine revoked: its daemon link closed and a redial with the same key refused;
 *  - a credential share withdrawn: the stop of the member's agent running on it.
 *
 * Every measured time is printed as a `[POD-8449]` line for the report.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { asMutationId, mintDeviceId, type SessionId } from '@podium/model'
import { CAP_TOPICS_V1, SIGN_IN_ENDED_CLOSE, topicKey } from '@podium/protocol'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
  type DaemonMessage,
  type MachineCommandMessage,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import {
  type CoreTestDaemon,
  type FeedTestClient,
  openFeedClient,
  startCoreTestCluster,
} from './test-support/core-test-cluster'
import { enrollCoreTestMachine } from './test-support/core-test-machine'
import type { CredentialHeld } from './test-support/core-test-machine-queries'
import { fixtureInventory } from './test-support/daemon-inventory'
import { daemonReportHistory, inventoryValueItems } from './test-support/machine-reports'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>
type Signals = 'delivered' | 'dropped'

const ROLES = { 0: 'api', 1: 'api', 2: 'sync', 3: 'machine', 4: 'machine', 5: 'worker' }
const API = [0, 1] as const
const SYNC = 2
const MACHINES = [3, 4] as const
const WORKER = 5
const EVERY = [0, 1, 2, 3, 4, 5] as const
/** The machine process the test's daemon links to. */
const LINKED = 3
/** The bound decided in POD-8449, by signal mode. */
const BOUND_MS: Record<Signals, number> = { delivered: 5_000, dropped: 20_000 }
const DATABASE_ID = 'revocation-reach-daemon-db'
const CAPS = [CAP_MACHINE_COMMANDS_V1, CAP_MACHINE_SESSIONS_HELD_V1, CAP_MACHINE_REPORTS_V1]
/** The close codes the client apps word their sign-in screen from (`sign-in-ended.ts`). */
const ENDED_CODES: readonly number[] = [
  SIGN_IN_ENDED_CLOSE.signedOut.code,
  SIGN_IN_ENDED_CLOSE.accessEnded.code,
]

async function until<T>(
  what: string,
  read: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 15_000,
  explain?: () => string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== undefined && value !== false) return value
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${timeoutMs} ms: ${what}${explain ? `\n${explain()}` : ''}`)
    }
    await delay(20)
  }
}

/** One measured cell of the report's table. */
interface Cell {
  readonly signals: Signals
  readonly event: string
  readonly channel: string
  /** Milliseconds from the commit to the stop, or the request that was refused first. */
  readonly stopped: number | 'first request' | 'first frame'
}
const cells: Cell[] = []
function record(cell: Cell): void {
  cells.push(cell)
  console.log(`[POD-8449] ${cell.signals} | ${cell.event} | ${cell.channel} | ${cell.stopped}`)
}

/** The test's daemon on one socket: the JSON frames it received, and a send. */
interface Link {
  readonly socket: WebSocket
  readonly frames: ControlMessage[]
  send(frame: DaemonMessage): void
  waitFor<T extends ControlMessage>(
    matches: (frame: ControlMessage) => frame is T,
    timeoutMs?: number,
  ): Promise<T>
}

function linkOn(socket: WebSocket): Link {
  const frames: ControlMessage[] = []
  socket.on('message', (raw, binary) => {
    if (binary) return
    frames.push(JSON.parse(raw.toString()) as ControlMessage)
  })
  return {
    socket,
    frames,
    send: (frame) => socket.send(JSON.stringify(frame)),
    waitFor: (matches, timeoutMs = 15_000) =>
      until('a daemon frame', () => frames.find(matches), timeoutMs),
  }
}

const commandFor = (kind: string, sessionId: string) => (frame: ControlMessage) =>
  frame.type === 'machineCommand' &&
  frame.kind === kind &&
  (frame.body as { sessionId?: string }).sessionId === sessionId

/** The terminal input frames the daemon received for a session, decoded. */
const inputsOf = (link: Link, sessionId: string): string[] =>
  link.frames
    .filter(
      (frame) =>
        frame.type === 'input' && (frame as { sessionId?: string }).sessionId === sessionId,
    )
    .map((frame) => Buffer.from((frame as { data: string }).data, 'base64').toString())

for (const signals of ['delivered', 'dropped'] as const) {
  describe(`revocation reach (pg, signals ${signals})`, () => {
    const bound = BOUND_MS[signals]
    let cluster: Cluster
    let daemon: CoreTestDaemon
    let link: Link
    let reports: ReturnType<typeof daemonReportHistory>

    beforeAll(async () => {
      cluster = await startCoreTestCluster('pg', {
        postgresProcesses: EVERY.length,
        roles: ROLES,
        backgroundWorker: { [WORKER]: 'inline' },
      })
      daemon = await enrollCoreTestMachine(cluster, LINKED)
      link = linkOn(await cluster.connectDaemon(LINKED, daemon, CAPS))
      reports = daemonReportHistory(DATABASE_ID)
      await reports.attach(link)
      await reports.send(inventoryValueItems(fixtureInventory()))
      link.send({ type: 'machineCommandsReceived', databaseId: DATABASE_ID, epoch: 0, mark: 0 })
      const held = await link.waitFor(
        (frame): frame is Extract<ControlMessage, { type: 'machineSessionsHeldRequest' }> =>
          frame.type === 'machineSessionsHeldRequest',
      )
      link.send({
        type: 'machineSessionsHeld',
        requestId: held.requestId,
        sessions: [],
        otherDurableLabels: [],
      })
    }, 300_000)

    afterAll(async () => {
      link?.socket.terminate()
      await cluster?.close()
      if (signals === 'dropped') {
        console.log(
          `[POD-8449] table\n${cells.map((c) => `${c.signals} | ${c.event} | ${c.channel} | ${c.stopped}`).join('\n')}`,
        )
      }
    }, 120_000)

    /** Drop every process's wake-up signals for the commit under test (the dropped run only). */
    const signalsOff = async () => {
      if (signals !== 'dropped') return
      for (const index of EVERY) await cluster.setWakeUpsDropped(index, true)
    }
    const signalsOn = async () => {
      if (signals !== 'dropped') return
      for (const index of EVERY) await cluster.setWakeUpsDropped(index, false)
    }
    const fail = (what: string) => () =>
      `${what}\n${EVERY.map((index) => `--- process ${index} ---\n${cluster.output(index)}`).join('\n')}`

    const headersOf = (index: number, cookie: string) => ({
      ...cluster.route(index).clientHeaders,
      cookie,
    })
    /** The HTTP status of one request of the member's to `path` on api process `index`. */
    const statusOf = async (index: number, cookie: string, path = '/trpc/auth.profile') =>
      (await fetch(`${cluster.route(index).httpUrl}${path}`, { headers: headersOf(index, cookie) }))
        .status
    /** `/mcp` with a session tool token, on api process `index`. */
    const mcpStatus = async (index: number, token: string) =>
      (
        await fetch(`${cluster.route(index).httpUrl}/mcp`, {
          method: 'POST',
          headers: {
            ...cluster.route(index).clientHeaders,
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
        })
      ).status

    /** The member's `/feed` on the Sync process and `/client` on both machine processes. */
    async function channelsOf(member: { memberId: string; cookie: string }, caps: string[] = []) {
      const feed = await openFeedClient(
        cluster.route(SYNC).feedSocketUrl,
        headersOf(SYNC, member.cookie),
      )
      await feed.frame('feedResume')
      const clients: FeedTestClient[] = []
      for (const index of MACHINES) {
        const client = await openFeedClient(
          cluster.route(index).clientSocketUrl,
          headersOf(index, member.cookie),
          { caps },
        )
        await client.frame('welcome')
        clients.push(client)
      }
      // Each machine process has read the generation the member holds: a change after this is
      // a change, not the admission's read.
      for (const index of MACHINES) {
        await until(`the member's generation on process ${index}`, async () => {
          const held = await cluster.memberConnections(index, member.memberId)
          return held.length > 0 && held.every((conn) => conn.authzGeneration !== null)
        })
      }
      // The Sync process's admission read.
      await delay(300)
      return { feed, clients }
    }

    /** A socket's stop: when it closed, and with a code the client apps know. */
    async function closeOf(socket: FeedTestClient, committed: number, what: string) {
      const { code, at } = await socket.closed(bound + 5_000).catch((error: unknown) => {
        throw new Error(fail(`${what} did not close`)(), { cause: error })
      })
      expect(ENDED_CODES, `${what} closed with ${code}`).toContain(code)
      return at - committed
    }

    /** A running shell session of `owner` on the linked daemon, its PTY bound. */
    async function liveSession(owner: string): Promise<SessionId> {
      await cluster.giveMachineUse(0, owner, daemon.machineId)
      const { sessionId } = (await cluster.session(LINKED, {
        op: 'create',
        machineId: daemon.machineId,
        agentKind: 'shell',
        ownerUserId: owner,
        credentialId: null,
      })) as { sessionId: SessionId }
      const run = await link.waitFor((frame): frame is MachineCommandMessage =>
        commandFor('session.run', sessionId)(frame),
      )
      link.send({
        type: 'machineCommandsReceived',
        databaseId: DATABASE_ID,
        epoch: run.epoch,
        mark: run.seq,
      })
      expect(
        (
          await reports.send([
            { kind: 'machineCommandStarted', body: { epoch: run.epoch, id: run.id } },
          ])
        ).refused,
      ).toEqual([])
      const requestId = `material-${sessionId}`
      link.send({
        type: 'sessionStartMaterialRequest',
        requestId,
        commandId: run.id,
        sessionId,
        cwd: '/proj',
      })
      expect(
        await link.waitFor(
          (frame): frame is Extract<ControlMessage, { type: 'sessionStartMaterial' }> =>
            frame.type === 'sessionStartMaterial' && frame.requestId === requestId,
        ),
      ).toMatchObject({ ok: true })
      link.send({
        type: 'bind',
        sessionId,
        cmd: 'bash',
        cwd: '/proj',
        agentKind: 'shell',
        geometry: { cols: 80, rows: 24 },
      } as DaemonMessage)
      expect(
        (
          await reports.send([
            {
              kind: 'machineCommandResult',
              body: { epoch: run.epoch, id: run.id, state: 'succeeded', result: { cwd: '/proj' } },
            },
          ])
        ).refused,
      ).toEqual([])
      await until('the session is live', async () => {
        const row = (await cluster.sessionRow(LINKED, { op: 'read', sessionId })) as {
          status: string
        }
        return row.status === 'live'
      })
      return sessionId
    }

    /** Attach `client` to the session and take control; its input reaches the daemon. */
    async function drive(client: FeedTestClient, sessionId: string): Promise<void> {
      const self = (await client.frame('welcome')).clientId
      client.socket.send(JSON.stringify({ type: 'attach', sessionId }))
      client.socket.send(
        JSON.stringify({ type: 'requestControl', sessionId, geometry: { cols: 80, rows: 24 } }),
      )
      // The first device to attach may be made the controller at once: then no change follows.
      await until(
        'control of the session',
        () =>
          client.frames.some(
            (frame) =>
              (frame.type === 'controllerChanged' || frame.type === 'attached') &&
              frame.sessionId === sessionId &&
              frame.controllerId === self,
          ),
        15_000,
        () =>
          `client ${String(self)} frames: ${JSON.stringify(
            client.frames
              .filter((frame) => frame.type !== 'outputFrame')
              .map((frame) => ({
                ...frame,
                ...(frame.type === 'sessions' ? { sessions: '…' } : {}),
              }))
              .slice(-30),
          )}\n${fail('control')()}`,
      )
      // CANARY: input from the controller reaches the daemon before the change.
      client.socket.send(
        JSON.stringify({
          type: 'input',
          input: { stream: 'revocation', seq: 1 },
          sessionId,
          data: Buffer.from('before').toString('base64'),
        }),
      )
      await until('the canary input on the daemon', () =>
        inputsOf(link, sessionId).includes('before'),
      )
    }

    /**
     * Send terminal input on `client` until its socket closed, from right after the commit:
     * each frame races the close. Resolves with each frame sent and when.
     */
    async function raceInput(
      client: FeedTestClient,
      sessionId: string,
    ): Promise<{ text: string; at: number }[]> {
      const sent: { text: string; at: number }[] = []
      const deadline = Date.now() + bound + 5_000
      while (client.closedWith() === undefined && Date.now() < deadline) {
        if (client.socket.readyState === client.socket.OPEN) {
          const text = `after-${sent.length}`
          client.socket.send(
            JSON.stringify({
              type: 'input',
              input: { stream: 'revocation', seq: sent.length + 2 },
              sessionId,
              data: Buffer.from(text).toString('base64'),
            }),
          )
          sent.push({ text, at: Date.now() })
        }
        await delay(50)
      }
      return sent
    }

    /**
     * A member loses access (removed in the platform or the workspace, or disabled): every
     * channel of theirs stops.
     */
    async function memberEnds(event: 'platform-removed' | 'removed' | 'disabled') {
      const name = `${event}-${randomUUID().slice(0, 6)}`
      const member = await cluster.addMember(0, { role: 'member', name })
      const sessionId = await liveSession(member.memberId)
      const token = (await cluster.session(LINKED, { op: 'toolToken', sessionId })) as string
      // CANARIES: before the change every channel serves the member.
      for (const index of API) expect(await statusOf(index, member.cookie)).toBe(200)
      expect(await mcpStatus(0, token)).toBe(200)
      const { feed, clients } = await channelsOf(member)
      const [driving] = clients
      if (!driving) throw new Error('no client on the linked process')
      await drive(driving, sessionId)
      const inputsBefore = inputsOf(link, sessionId).length

      await signalsOff()
      try {
        if (event === 'platform-removed') await cluster.catchUpRemoved(WORKER, member.memberId)
        else {
          await cluster.changeMember(1, {
            op: event === 'removed' ? 'remove' : 'disable',
            memberId: member.memberId,
          })
        }
        const committed = Date.now()
        const racing = raceInput(driving, sessionId)
        // The first request after the commit, on the api process that did not commit it. On the
        // hosted shape a request reads the platform's membership; this fixture's identity shares
        // the database, so the platform half is podium-cloud's test (report.md).
        // This fixture's accounts are local: ending the membership also deletes the account's
        // sign-ins (identity `operations.ts`), so the answer is 401. A shared hosted account
        // keeps its sign-in and is refused as an outsider (podium-cloud's test).
        if (event !== 'platform-removed') {
          expect(await statusOf(0, member.cookie)).toBe(401)
          record({ signals, event, channel: 'api request (401)', stopped: 'first request' })
        }
        expect(await mcpStatus(0, token)).toBe(401)
        record({ signals, event, channel: 'session tool token', stopped: 'first request' })
        const [feedMs, ...clientMs] = await Promise.all([
          closeOf(feed, committed, '/feed'),
          ...clients.map((client, i) => closeOf(client, committed, `/client ${MACHINES[i]}`)),
        ])
        record({ signals, event, channel: '/feed (sync 2)', stopped: feedMs })
        clientMs.forEach((ms, i) => {
          record({ signals, event, channel: `/client (machine ${MACHINES[i]})`, stopped: ms })
        })
        for (const ms of [feedMs, ...clientMs]) expect(ms).toBeLessThan(bound)
        const sent = await racing
        // The agent's stop reaches the daemon (removed: now; disabled: at its turn's end, by a
        // deadline, the stop handed over now).
        const park = await link
          .waitFor(
            (frame): frame is MachineCommandMessage => commandFor('session.park', sessionId)(frame),
            bound + 5_000,
          )
          .catch((error: unknown) => {
            throw new Error(fail('no stop of the member’s agent')(), { cause: error })
          })
        const parkedMs = Date.now() - committed
        record({ signals, event, channel: 'running agent stop (daemon)', stopped: parkedMs })
        expect(parkedMs).toBeLessThan(bound)
        link.send({
          type: 'machineCommandsReceived',
          databaseId: DATABASE_ID,
          epoch: park.epoch,
          mark: park.seq,
        })
        // A frame in flight is handled within a few milliseconds; wait well past that.
        await delay(1_000)
        expect(sent.length).toBeGreaterThan(0)
        // ACCEPTANCE 3, as POD-8862 changed it: a controller's keystrokes are answered from the
        // machine process's held drive verdicts, which its local refresh drops once it hears the
        // commit (the wake-up, or its poll with the signals dropped). A frame racing the change
        // may reach the daemon until then, never one sent later than the bound after the commit.
        const reached = new Set(inputsOf(link, sessionId).slice(inputsBefore))
        const through = sent.filter((frame) => reached.has(frame.text))
        expect(through.filter((frame) => frame.at - committed >= bound)).toEqual([])
        const lastMs =
          through.length === 0 ? undefined : Math.max(...through.map((f) => f.at)) - committed
        record({
          signals,
          event,
          channel: `terminal input (${through.length} of ${sent.length} racing frames reached)`,
          stopped: lastMs === undefined ? 'first frame' : lastMs,
        })
        // A token keeps being refused.
        expect(await mcpStatus(1, token)).toBe(401)
      } finally {
        await signalsOn()
      }
    }

    test('removed in the platform: the catch-up write ends every channel', async () => {
      await memberEnds('platform-removed')
    }, 120_000)

    test('removed in the workspace: every channel stops', async () => {
      await memberEnds('removed')
    }, 120_000)

    test('disabled in the workspace: every channel stops', async () => {
      await memberEnds('disabled')
    }, 120_000)

    test('role lowered: the next request and both request sockets carry the new role', async () => {
      const event = 'role lowered'
      const member = await cluster.addMember(0, {
        role: 'admin',
        name: `lowered-${randomUUID().slice(0, 6)}`,
      })
      const admin = '/trpc/vault.status'
      for (const index of API) expect(await statusOf(index, member.cookie, admin)).toBe(200)
      const { feed, clients } = await channelsOf(member)
      await signalsOff()
      try {
        await cluster.changeMember(1, { op: 'setRole', memberId: member.memberId, role: 'member' })
        const committed = Date.now()
        expect(await statusOf(0, member.cookie, admin)).toBe(403)
        record({ signals, event, channel: 'admin-only api request', stopped: 'first request' })
        for (const index of MACHINES) {
          await until(
            `the member's sockets on process ${index} carry the role member`,
            async () => {
              const held = await cluster.memberConnections(index, member.memberId)
              return held.length > 0 && held.every((conn) => conn.role === 'member')
            },
            bound + 5_000,
            fail(`role on ${index}`),
          )
          const ms = Date.now() - committed
          record({ signals, event, channel: `/client role (machine ${index})`, stopped: ms })
          expect(ms).toBeLessThan(bound)
        }
        // Feed visibility does not depend on the role (design 4.1): the socket stays.
        expect(feed.closedWith()).toBeUndefined()
        for (const client of clients) expect(client.closedWith()).toBeUndefined()
      } finally {
        await signalsOn()
      }
      await feed.close()
      for (const client of clients) await client.close()
    }, 120_000)

    test('sign-out everywhere: the next request and every socket end', async () => {
      const event = 'sign-out everywhere'
      const member = await cluster.addMember(0, {
        role: 'member',
        name: `out-${randomUUID().slice(0, 6)}`,
      })
      const { feed, clients } = await channelsOf(member)
      await signalsOff()
      try {
        const ended = await fetch(`${cluster.route(1).httpUrl}/auth/members/sign-out-everywhere`, {
          method: 'POST',
          headers: {
            ...headersOf(1, member.cookie),
            origin: cluster.route(1).httpUrl,
            'content-type': 'application/json',
          },
          body: '{}',
        })
        expect(ended.status).toBe(200)
        const committed = Date.now()
        expect(await statusOf(0, member.cookie)).toBe(401)
        record({ signals, event, channel: 'api request', stopped: 'first request' })
        const [feedMs, ...clientMs] = await Promise.all([
          closeOf(feed, committed, '/feed'),
          ...clients.map((client, i) => closeOf(client, committed, `/client ${MACHINES[i]}`)),
        ])
        record({ signals, event, channel: '/feed (sync 2)', stopped: feedMs })
        clientMs.forEach((ms, i) => {
          record({ signals, event, channel: `/client (machine ${MACHINES[i]})`, stopped: ms })
        })
        for (const ms of [feedMs, ...clientMs]) expect(ms).toBeLessThan(bound)
      } finally {
        await signalsOn()
      }
    }, 120_000)

    test('a machine share withdrawn: the machine topic is revoked on the request sockets', async () => {
      const event = 'machine share withdrawn'
      const member = await cluster.addMember(0, {
        role: 'member',
        name: `share-${randomUUID().slice(0, 6)}`,
      })
      const submit = async (via: number, command: string, input: unknown) =>
        await cluster.client(via).sync.submit.mutate({
          mutationId: asMutationId(mintDeviceId('mut_')),
          command,
          version: 1,
          input,
        } as never)
      const share = { id: daemon.machineId, grantee: member.memberId, verb: 'use' }
      expect(
        await submit(0, 'machines.share', { ...share, acknowledgeSharedMachine: true }),
      ).toMatchObject({ outcome: 'applied' })
      const { feed, clients } = await channelsOf(member, [CAP_TOPICS_V1])
      // A topic that needs USE of the machine, which the share grants (`TOPIC_KINDS`).
      const key = topicKey('machine.processes', daemon.machineId)
      for (const client of clients)
        client.socket.send(JSON.stringify({ type: 'topicSubscribe', key }))
      await delay(500)
      const closedFor = (client: FeedTestClient, reason: string) =>
        client.frames.some(
          (frame) => frame.type === 'topicClosed' && frame.key === key && frame.reason === reason,
        )
      // CANARY: the share lets the member hold the topic on both machine processes.
      for (const client of clients) expect(closedFor(client, 'refused')).toBe(false)
      await signalsOff()
      try {
        expect(await submit(1, 'machines.unshare', share)).toMatchObject({ outcome: 'applied' })
        const committed = Date.now()
        for (const [i, client] of clients.entries()) {
          await until(
            `the topic is revoked on process ${MACHINES[i]}`,
            () => closedFor(client, 'revoked'),
            bound + 5_000,
            fail(`topic on ${MACHINES[i]}`),
          )
          const ms = Date.now() - committed
          record({ signals, event, channel: `/client topic (machine ${MACHINES[i]})`, stopped: ms })
          expect(ms).toBeLessThan(bound)
        }
      } finally {
        await signalsOn()
      }
      await feed.close()
      for (const client of clients) await client.close()
    }, 120_000)

    test('a machine revoked: its daemon link closes and the same key is refused', async () => {
      const event = 'machine revoked'
      const revoked = await enrollCoreTestMachine(cluster, LINKED)
      const socket = await cluster.connectDaemon(LINKED, revoked)
      await until('the machine process registered the link', async () => {
        const held = (await cluster.machineQueries(LINKED, {
          op: 'credentialHeld',
          machineId: revoked.machineId,
        })) as CredentialHeld
        return held.connections === 1
      })
      const closed = new Promise<number>((resolve) =>
        socket.once('close', () => resolve(Date.now())),
      )
      await signalsOff()
      try {
        await cluster.client(1).machines.revoke.mutate({ id: revoked.machineId })
        const committed = Date.now()
        const at = await Promise.race([closed, delay(bound + 5_000).then(() => undefined)])
        if (at === undefined) throw new Error(fail('the revoked link did not close')())
        record({ signals, event, channel: 'daemon link (machine 3)', stopped: at - committed })
        expect(at - committed).toBeLessThan(bound)
        // ACCEPTANCE 4: a redial with the same machine key is refused, on either machine process.
        for (const index of MACHINES) {
          const answer = await cluster.connectDaemon(index, revoked).then(
            (again) => {
              again.terminate()
              return 'connected'
            },
            (error: unknown) => String(error),
          )
          expect(answer, `redial to ${index}`).not.toBe('connected')
        }
        record({
          signals,
          event,
          channel: 'daemon redial (machines 3, 4)',
          stopped: 'first request',
        })
      } finally {
        await signalsOn()
      }
    }, 120_000)

    test('a credential share withdrawn: the agent running on it is stopped', async () => {
      const event = 'credential share withdrawn'
      const owner = await cluster.addMember(0, {
        role: 'member',
        name: `keys-${randomUUID().slice(0, 6)}`,
      })
      const user = await cluster.addMember(0, {
        role: 'member',
        name: `uses-${randomUUID().slice(0, 6)}`,
      })
      const { credentialId } = await cluster.memberCredential(0, owner.memberId)
      await cluster.shareCredential(0, credentialId, user.memberId, 'use')
      await cluster.giveMachineUse(0, user.memberId, daemon.machineId)
      // The member's agent, running on the shared key on the linked machine.
      const sessionId = `sess-reach-${randomUUID()}`
      await cluster.sessionRow(LINKED, {
        op: 'seed',
        row: {
          sessionId,
          machineId: daemon.machineId,
          status: 'live',
          ownerUserId: user.memberId,
          credentialId,
        },
      })
      await signalsOff()
      try {
        await cluster
          .clientIn(1, SELF_HOSTED_WORKSPACE_ID, owner.cookie)
          .credentials.unshare.mutate({
            credentialId,
            grantee: { userId: user.memberId },
            verb: 'use',
          } as never)
        const committed = Date.now()
        const park = await link
          .waitFor(
            (frame): frame is MachineCommandMessage => commandFor('session.park', sessionId)(frame),
            bound + 5_000,
          )
          .catch((error: unknown) => {
            throw new Error(fail('no stop of the agent on the withdrawn key')(), { cause: error })
          })
        const ms = Date.now() - committed
        record({ signals, event, channel: 'running agent stop (daemon)', stopped: ms })
        expect(ms).toBeLessThan(bound)
        link.send({
          type: 'machineCommandsReceived',
          databaseId: DATABASE_ID,
          epoch: park.epoch,
          mark: park.seq,
        })
      } finally {
        await signalsOn()
      }
    }, 120_000)
  })
}
