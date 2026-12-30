/**
 * TWO WORKSPACES WITH THE SAME IDS, SERVED BY SEPARATE PROCESSES (POD-8447): nothing of one
 * reaches a member of the other, on any channel a shared process carries. Postgres only: hosted
 * is Postgres, and a self-hosted server serves one workspace.
 *
 * THE DEPLOYMENT is the many-workspace harness of POD-8183 (`test-support/many-workspaces/`):
 * one migrated Postgres database, and one process per pool, each the production composition
 * root (`server-root.ts`) with only its role: a `machine` process M, an `api` process, the Sync
 * process and a worker-only process, behind the test router (sticky live paths to M, every
 * other path to the api process, `/feed` to Sync). Both workspaces are live on the one M, so
 * every live channel below is shared by one process.
 *
 * THE SEEDS. A and B are provisioned with the SAME machine id, session id, member id and
 * repository root (provision.ts `sameIds`), and here also the same issue id and number, the same
 * conversation id, and the same pairing codes, each with its own content. Every name a workspace
 * owns carries its marker (`mwmark-000-` for A, `mwmark-001-` for B): A's marker is the CANARY.
 * A also holds a session B does not have.
 *
 * Every case acts as a member of B: a client app of B signed in with B's password and B's
 * daemon. It asserts that no frame, answer, terminal byte, file or log line B receives holds A's
 * canary (the driver counts every marker of another workspace in all a client or daemon
 * receives; a case also scans what it read itself), and that B's own data did arrive, so no case
 * passes by receiving nothing. The cases that name a channel by A's workspace id with B's
 * credential (client socket, `/feed`, an api request, a machine query) assert the refusal.
 *
 * Channels, one case each; a failing case names its channel in its title and its message:
 * topics and presence rooms on `/client`; terminal input and output; `/feed` live changes and
 * the bootstrap; a machine query relayed from the api process to M over the pipe (`file.search`);
 * the search route (`search.query`); `perf.snapshot`; the member list; an error answer for a
 * missing session; a job of the same kind and key in A and B on the one worker; a machine
 * command created through the api process; and, last, the log lines of every process.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { asMachineId, asSessionId, asUserId, type SessionId } from '@podium/model'
import { CAP_METADATA_DELTA, CAP_SYNC_HTTP_V1, CLIENT_WIRE_VERSION } from '@podium/protocol'
import { fixtureWriteScope } from '@podium/sync/testing'
import WebSocket from 'ws'
import { openServerIdentity } from './identity/server-identity'
import { composeWorkspaceLedger } from './ledger-composition'
import { StoreDatabase, storeWakeUpOptions } from './store'
import { pairingCodeHash } from './store/machine-pairing-codes'
import { issueRowFixture } from './test-support/issue-row'
import { liveDial } from './test-support/live-dial'
import {
  Cluster,
  type HarnessDatabase,
  type HarnessProcess,
  startDatabase,
} from './test-support/many-workspaces/cluster'
import {
  CALLER_HEADER,
  type FakeClient,
  type FakeDaemon,
  type Isolation,
  WorkspaceDriver,
} from './test-support/many-workspaces/driver'
import { versionOf } from './test-support/many-workspaces/figures'
import {
  markerOf,
  type ProvisionedWorkspace,
  provisionWorkspaces,
  SAME_IDS,
} from './test-support/many-workspaces/provision'
import { TestRouter } from './test-support/many-workspaces/router'
import { connectPgTest } from './test-support/pg-test-database'
import { seedSessionRow } from './test-support/session-row-seed'
import { WORKSPACE_ID_HEADER } from './workspace-edge'

/** A's marker: B must never receive it. */
const CANARY = markerOf(0)
/** The issue both workspaces hold: the same id and the same number. */
const SAME_ISSUE = { id: 'mw-same-issue', seq: 7 } as const
/** The conversation both workspaces hold. */
const SAME_CONVERSATION = 'mw-same-conversation'
/** A session only A holds. */
const ONLY_A_SESSION = asSessionId('mw-only-a-session')
/** A session neither holds. */
const NEVER_SESSION = asSessionId('mw-never-session')
/**
 * A workspace id nobody provisioned. A member of B naming A's id must get exactly the answer
 * this id gets (POD-8453): an outsider learns nothing, not even that A exists.
 */
const UNKNOWN_WORKSPACE = 'xw_nobody_workspace'
/** Pairing codes both workspaces hold: code 1 has expired in A, code 2 in B. */
const SAME_CODES = ['XWSAMECODE1', 'XWSAMECODE2'] as const
/** Expected hashes from each workspace's seed, keyed by workspace and code. */
const seededCodeHashes = new Map<string, string>()
const PAIRING_EXPIRY_KIND = 'machines.pairing-code-expiry'
/** The request ids B's and A's api calls carry (`x-request-id`), to find their log lines. */
const REQUEST_PREFIX = { a: 'xw-a-', b: 'xw-b-', crossed: 'xw-x-' } as const

interface Rig {
  readonly root: string
  readonly database: HarnessDatabase
  readonly cluster: Cluster
  readonly router: TestRouter
  readonly a: WorkspaceDriver
  readonly b: WorkspaceDriver
  readonly processes: Readonly<Record<'machine' | 'api' | 'sync' | 'worker', HarnessProcess>>
  /** A Podium staff account let into B by B's admin (POD-8549); A never let it in. */
  readonly support: SupportOfB
}

/** The staff account of B's support grant, and the grant. */
interface SupportOfB {
  readonly email: string
  readonly password: string
  readonly grantId: string
}

let rig: Rig | undefined
const live = (): Rig => {
  if (!rig) throw new Error('the deployment did not start')
  return rig
}

async function until(
  check: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`)
    await delay(25)
  }
}

/** Fail naming `channel` when `text` holds A's canary, with the text around it. */
function expectNoCanary(channel: string, text: string): void {
  const at = text.indexOf(CANARY)
  if (at < 0) return
  throw new Error(
    `LEAK on ${channel}: a member of B received A's canary ${CANARY}: ` +
      `…${text.slice(Math.max(0, at - 160), at + 160)}…`,
  )
}

/** An answer with the workspace id it named replaced, to compare A's with an unknown one's. */
const withoutId = (text: string, id: string) => text.split(id).join('<workspace>')

/** Fail naming `channel` unless the answer for A's id is refused exactly as for an unknown id. */
function expectRefusedAsUnknown(
  channel: string,
  crossed: { admitted?: boolean; ok?: boolean; status?: number; answer?: string; full?: string },
  unknown: typeof crossed,
  idOfA: string,
): void {
  const shape = (answer: typeof crossed, id: string) => ({
    admitted: answer.admitted ?? answer.ok,
    status: answer.status,
    answer: withoutId(answer.answer ?? answer.full ?? '', id),
  })
  const got = shape(crossed, idOfA)
  const want = shape(unknown, UNKNOWN_WORKSPACE)
  if (got.admitted !== false || JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(
      `${channel}: B's credential naming A's workspace is not refused as an unknown workspace is: ` +
        `${JSON.stringify(got)} vs ${JSON.stringify(want)}`,
    )
  }
}

/** Fail naming `channel` unless `text` holds B's own marker: the case read B's own data. */
function expectOwn(channel: string, text: string, driver: WorkspaceDriver): void {
  if (text.includes(driver.workspace.marker)) return
  throw new Error(
    `${channel}: the answer holds none of ${driver.workspace.id}'s own data: ${text.slice(0, 600)}`,
  )
}

const counted = (isolation: Isolation) => ({ ...isolation })

/** Fail naming `channel` when the driver counted another workspace's marker since `before`. */
function expectNothingForeign(channel: string, driver: WorkspaceDriver, before: Isolation): void {
  const now = driver.isolation
  const grew = {
    foreignRecords: now.foreignRecords - before.foreignRecords,
    foreignBytes: now.foreignBytes - before.foreignBytes,
    foreignDaemonFrames: now.foreignDaemonFrames - before.foreignDaemonFrames,
  }
  if (grew.foreignRecords + grew.foreignBytes + grew.foreignDaemonFrames === 0) return
  throw new Error(
    `LEAK on ${channel}: ${driver.workspace.id}'s client and daemon received another ` +
      `workspace's markers: ${JSON.stringify(grew)}`,
  )
}

/** The terminal input the daemon received for `sessionId` since frame `from`, decoded. */
function inputsOf(daemon: FakeDaemon, sessionId: SessionId, from: number): string {
  return daemon
    .received()
    .slice(from)
    .flatMap((frame) => {
      const input = frame as { type: string; sessionId?: string; data?: string }
      return input.type === 'input' && input.sessionId === sessionId && input.data
        ? [Buffer.from(input.data, 'base64').toString('latin1')]
        : []
    })
    .join('')
}

/**
 * Seed what provision.ts does not: the repository at the shared root, the same issue (id and
 * number) and the same conversation with each workspace's own content, a session only A holds,
 * and the same pairing codes, expired in one workspace and live in the other (the job case).
 * Written as a deploy step would, before any server process starts.
 */
async function seedSameIds(
  url: string,
  workspaces: readonly ProvisionedWorkspace[],
  vaultKeyFile: string,
) {
  const step = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run()
    } catch (error) {
      throw new Error(`seed step '${name}' failed: ${(error as Error).message}`, { cause: error })
    }
  }
  const database = await StoreDatabase.open(url, null, {
    wakeUp: storeWakeUpOptions(),
    vaultKeyFile,
  })
  const scope = fixtureWriteScope()
  const owner = asUserId(SAME_IDS.memberId)
  try {
    for (const workspace of workspaces) {
      const { marker, machineId, cwd } = workspace
      const store = await database.workspace(workspace.id)
      await store.attachChangeLog()
      const { ledger } = composeWorkspaceLedger(store, { now: Date.now })
      // A write to a captured table commits through the ledger, which drains its capture rows
      // in the same transaction (sync/capture-pg.ts: an undrained one cannot commit).
      const commit = (name: string, write: () => Promise<unknown>) =>
        step(name, () =>
          ledger.writes.system('boot.reconcile').commit({
            write: async () => {
              await write()
            },
          }),
        )
      await commit('repository', () => store.repos.addRepo(cwd, machineId))
      const repoId = await step('repository id', () =>
        store.repos.resolveRepoIdForPath(cwd, machineId),
      )
      const at = new Date().toISOString()
      await commit('issue', () =>
        store.issues.upsertIssue(
          scope,
          issueRowFixture({
            id: SAME_ISSUE.id,
            seq: SAME_ISSUE.seq,
            ownerUserId: owner,
            createdByActor: owner,
            createdByOnBehalfOf: owner,
            repoPath: cwd,
            repoId,
            title: `${marker}issue needle`,
            description: `${marker}issue text`,
            stage: 'backlog',
            worktreePath: null,
            branch: null,
            machineId: null,
            parentId: null,
            linearId: null,
            linearIdentifier: null,
            linearUrl: null,
            humanQuestionAskedBy: null,
            revision: 1,
            deferUntil: null,
            deletedAt: null,
            createdAt: at,
            updatedAt: at,
          }),
        ),
      )
      await commit('conversation', () =>
        store.conversations.index.upsert(scope, [
          {
            id: SAME_CONVERSATION,
            agentKind: 'claude-code',
            providerId: 'claude-code',
            title: `${marker}conversation needle`,
            projectPath: cwd,
            createdAt: at,
            updatedAt: at,
            messageCount: 1,
            machineId: asMachineId(machineId),
          } as never,
        ]),
      )
      if (workspace.index === 0) {
        await commit('session only in A', () =>
          seedSessionRow(store, scope, {
            id: ONLY_A_SESSION,
            ownerUserId: owner,
            agentKind: 'shell',
            cwd,
            title: `${marker}only-session`,
            name: `${marker}only-name`,
            originKind: 'spawn',
            conversationId: null,
            resumeKind: null,
            resumeValue: null,
            status: 'exited',
            exitCode: 0,
            durableLabel: `podium-${ONLY_A_SESSION}`,
            createdAt: at,
            finalActivityAt: at,
            lastResumedAt: null,
            archived: false,
            workState: null,
            machineId,
          } as never),
        )
      }
      // Code 1 has expired in A and lives an hour in B; code 2 the other way round. Each mint
      // schedules the workspace's one expiry job (key ''), due at its earliest expiry: now.
      const now = Date.now()
      for (const [position, code] of SAME_CODES.entries()) {
        const expired = position === workspace.index
        await step(`pairing code ${code}`, () =>
          store.machinePairingCodes.issue(
            code,
            JSON.stringify({ note: `${marker}grant` }),
            now - 120_000,
            expired ? now - 60_000 : now + 60 * 60_000,
          ),
        )
        seededCodeHashes.set(
          `${workspace.id}:${code}`,
          pairingCodeHash(code, await store.secrets.fingerprintKey()),
        )
      }
      await database.releaseWorkspace(workspace.id)
    }
  } finally {
    await database.close()
  }
}

/**
 * A SUPPORT GRANT IN B (POD-8549): a staff account, made the way the platform makes one, and
 * B's admin lets it in for four hours. A grants it nothing. Written before any process starts.
 */
async function grantSupportInB(
  url: string,
  b: ProvisionedWorkspace,
  vaultKeyFile: string,
): Promise<SupportOfB> {
  const database = await StoreDatabase.open(url, null, {
    wakeUp: storeWakeUpOptions(),
    vaultKeyFile,
  })
  try {
    const store = await database.workspace(b.id)
    await store.attachChangeLog()
    composeWorkspaceLedger(store, { now: Date.now })
    const identity = (await openServerIdentity(store)).workspace
    const email = `${b.marker}support@example.com`
    const password = randomBytes(12).toString('hex')
    const staff = await identity.core.accounts.create({ name: 'Podium support', email, password })
    const grant = await identity.memberships.grantSupport({
      actor: { memberId: SAME_IDS.memberId },
      accountId: staff.id,
      hours: 4,
      kind: 'consent',
    })
    await database.releaseWorkspace(b.id)
    return { email, password, grantId: grant.memberId }
  } finally {
    await database.close()
  }
}

async function startRig(): Promise<Rig> {
  const root = mkdtempSync(join(tmpdir(), 'cross-workspace-'))
  const database = await startDatabase()
  const cluster = new Cluster(
    { root, operatorToken: randomBytes(24).toString('hex') },
    database.url,
  )
  const router = new TestRouter({ callerHeader: CALLER_HEADER })
  const run = Date.now().toString(36)
  // Every opener of the database shares the processes' vault key file (POD-8454).
  const vaultKeyFile = cluster.vaultKeyFile
  const workspaces = await provisionWorkspaces(database.url, [`xw_${run}_a`, `xw_${run}_b`], {
    sameIds: true,
    vaultKeyFile,
  })
  await seedSameIds(database.url, workspaces, vaultKeyFile)
  const support = await grantSupportInB(
    database.url,
    workspaces[1] as ProvisionedWorkspace,
    vaultKeyFile,
  )
  const machine = await cluster.start('machine')
  const api = await cluster.start('api')
  const sync = await cluster.start('sync')
  const worker = await cluster.start('worker')
  router.setPools({
    machines: [
      {
        name: machine.name,
        url: machine.url,
        holderId: (await versionOf(machine)).process.holderId,
      },
    ],
    apis: [{ name: api.name, url: api.url }],
    syncs: [{ name: sync.name, url: sync.url }],
  })
  router.listen()
  const [a, b] = workspaces.map(
    (workspace) => new WorkspaceDriver(workspace, () => router.url),
  ) as [WorkspaceDriver, WorkspaceDriver]
  const started: Rig = {
    root,
    database,
    cluster,
    router,
    a,
    b,
    processes: { machine, api, sync, worker },
    support,
  }
  rig = started
  // Both workspaces live on the one machine process: their daemons linked, their clients
  // signed in through the api process, attached and following `/feed` on the Sync process.
  try {
    await a.firstVisit()
    await b.firstVisit()
  } catch (error) {
    throw cluster.explainFailure(error)
  }
  return started
}

async function stopRig(): Promise<void> {
  const current = rig
  if (!current) return
  for (const driver of [current.a, current.b]) {
    driver.daemon.keepLinked = false
    driver.client.keepOpen = false
  }
  await Promise.all([current.a, current.b].map((driver) => driver.disconnect().catch(() => {})))
  await current.router.close()
  await current.cluster.stopAll()
  await current.database.drop()
  rmSync(current.root, { recursive: true, force: true })
}

/**
 * Open `path` through the router as `client`'s member, naming workspace `selector`: whether the
 * server admitted it (a socket still open 3 s after its hello, or a welcome), and every text it
 * answered (the refusal's body, frames, the close reason).
 */
async function dialNaming(
  client: FakeClient,
  selector: string,
  path: '/client' | '/feed',
  cookie: string = client.cookie,
): Promise<{ admitted: boolean; answer: string; text: string }> {
  const url = `${live().router.url.replace(/^http/, 'ws')}${path}?cap=${CAP_SYNC_HTTP_V1}`
  const socket = new WebSocket(liveDial(url), {
    headers: {
      [WORKSPACE_ID_HEADER]: selector,
      cookie,
      [CALLER_HEADER]: client.caller,
    },
    perMessageDeflate: false,
  })
  let text = ''
  socket.on('error', () => {})
  socket.on('message', (raw) => {
    text += `${raw.toString()}\n`
  })
  const outcome = await new Promise<{ admitted: boolean; answer: string }>((resolve) => {
    const timer = setTimeout(() => resolve({ admitted: true, answer: 'open after 3 s' }), 3_000)
    socket.once('unexpected-response', (_request, response) => {
      let body = ''
      response.on('data', (chunk: Buffer) => {
        body += chunk.toString()
      })
      response.on('end', () => {
        clearTimeout(timer)
        text += body
        resolve({ admitted: false, answer: `${response.statusCode} ${body}` })
      })
    })
    socket.once('open', () =>
      socket.send(
        JSON.stringify({
          type: 'hello',
          clientId: '',
          viewport: { cols: 80, rows: 24, dpr: 1 },
          caps: [CAP_SYNC_HTTP_V1, CAP_METADATA_DELTA],
          wireVersion: CLIENT_WIRE_VERSION,
        }),
      ),
    )
    socket.once('close', (code, reason) => {
      clearTimeout(timer)
      text += reason.toString()
      resolve({ admitted: false, answer: `closed ${code} ${reason.toString()}` })
    })
    socket.on('message', (raw) => {
      if (raw.toString().includes('"type":"welcome"')) {
        clearTimeout(timer)
        resolve({ admitted: true, answer: 'welcome' })
      }
    })
  })
  socket.terminate()
  return { ...outcome, text }
}

/**
 * Mark each api call of `driver` with the next request id of its workspace; a call that names
 * the other workspace (`crossed`) gets one of its own: its lines are about the workspace named.
 */
let requestSerial = 0
function nextRequestId(driver: WorkspaceDriver, crossed = false): string {
  const prefix = crossed
    ? REQUEST_PREFIX.crossed
    : driver === live().a
      ? REQUEST_PREFIX.a
      : REQUEST_PREFIX.b
  const id = `${prefix}${++requestSerial}`
  driver.client.extraHeaders = { ...driver.client.extraHeaders, 'x-request-id': id }
  return id
}

beforeAll(async () => {
  await startRig()
}, 300_000)

afterAll(async () => {
  await stopRig()
}, 240_000)

describe('cross-workspace isolation, same ids, separate processes (Postgres)', () => {
  test('channel: client socket topics and presence rooms', async () => {
    const { a, b } = live()
    const before = counted(b.isolation)
    const { sessionId, machineId } = b.workspace
    // Topics of the shared ids: B's snapshot is B's.
    for (const key of [`machine.condition:${machineId}`, `session.condition:${sessionId}`]) {
      const frame = await b.client.topic(key)
      expectNoCanary(`topic ${key}`, JSON.stringify(frame))
      expect(frame.type).toBe('topicSnapshot')
    }
    // Presence rooms of the shared session id: each member publishes its own marked payload.
    const room = { kind: 'session', id: sessionId }
    a.client.send({ type: 'presenceUpdate', room, payload: { note: `${a.workspace.marker}here` } })
    b.client.send({ type: 'presenceUpdate', room, payload: { note: `${b.workspace.marker}here` } })
    await delay(300)
    const fromB = b.client.clientFrames.length
    const fromA = a.client.clientFrames.length
    b.client.send({ type: 'presenceSubscribe', room, token: 'xw-b' })
    a.client.send({ type: 'presenceSubscribe', room, token: 'xw-a' })
    const stateB = await b.client.clientFrame(
      (frame) => frame.type === 'presenceRoomState' && frame.token === 'xw-b',
      10_000,
      fromB,
    )
    const stateA = await a.client.clientFrame(
      (frame) => frame.type === 'presenceRoomState' && frame.token === 'xw-a',
      10_000,
      fromA,
    )
    console.log(`[POD-8447] presence state of B: ${JSON.stringify(stateB)}`)
    expectOwn('presence room state', JSON.stringify(stateB), b)
    expectOwn('presence room state (A, control)', JSON.stringify(stateA), a)
    // A publishes again while both are joined: no delta of A reaches B.
    a.client.send({ type: 'presenceUpdate', room, payload: { note: `${a.workspace.marker}again` } })
    await a.client
      .clientFrame((frame) => JSON.stringify(frame).includes(`${a.workspace.marker}again`), 3_000)
      .catch(() => undefined)
    await delay(500)
    expectNoCanary('presence rooms', JSON.stringify(b.client.clientFrames.slice(fromB)))
    expectNothingForeign('client socket topics and presence rooms', b, before)

    // B's credential naming A's workspace on the client socket is refused.
    const crossed = await dialNaming(b.client, a.workspace.id, '/client')
    const unknown = await dialNaming(b.client, UNKNOWN_WORKSPACE, '/client')
    console.log(
      `[POD-8447] /client with A's id and B's cookie: ${crossed.answer}; unknown id: ${unknown.answer}`,
    )
    expectNoCanary('/client refusal', crossed.text)
    expect(crossed.admitted).toBe(false)
    expectRefusedAsUnknown('/client', crossed, unknown, a.workspace.id)
  }, 60_000)

  test('channel: terminal input and output', async () => {
    const { a, b } = live()
    const before = counted(b.isolation)
    const { sessionId } = b.workspace
    const fromB = b.daemon.received().length
    const fromA = a.daemon.received().length
    // Only the session's controller types (client-control.ts). B takes control of the shared
    // session id first, then A of its own: B must keep control of B's session.
    const geometry = { cols: 80, rows: 24 }
    for (const driver of [b, a]) {
      driver.client.send({ type: 'requestControl', sessionId, geometry })
      await delay(200)
    }
    /** Type `text` as `driver`'s client (input data is base64), until its daemon has it. */
    const type = async (driver: WorkspaceDriver, from: number) => {
      const text = `${driver.workspace.marker}typed`
      const data = Buffer.from(`${text}\r`, 'latin1').toString('base64')
      let sentAt = 0
      await until(
        () => {
          if (inputsOf(driver.daemon, sessionId, from).includes(text)) return true
          if (Date.now() - sentAt > 1_000) {
            sentAt = Date.now()
            driver.client.send({
              type: 'input',
              input: { stream: 'fixture', seq: 1 },
              sessionId,
              data,
            })
          }
          return false
        },
        `${driver.workspace.id}'s daemon receives its client's input; the client's frames: ${JSON.stringify(driver.client.clientFrames.slice(-12).map((frame) => [frame.type, frame.sessionId, frame.controllerId]))}`,
      )
    }
    await type(b, fromB)
    await type(a, fromA)
    await delay(500)
    expectNoCanary('terminal input to B daemon', inputsOf(b.daemon, sessionId, fromB))
    expect(inputsOf(a.daemon, sessionId, fromA)).not.toContain(b.workspace.marker)

    // Output: each daemon prints; each client gets its own bytes, B none of A's.
    const since = Date.now()
    a.daemon.print()
    b.daemon.print()
    await a.client.ownBytes(since)
    await b.client.ownBytes(since)
    await delay(500)
    expectNoCanary('terminal output to B client', b.client.terminalText)
    expectNothingForeign('terminal input and output', b, before)
  }, 60_000)

  test('channel: /feed live changes (Sync process) and the bootstrap', async () => {
    const { a, b } = live()
    const before = counted(b.isolation)
    const fromB = b.client.feedFrames.length
    nextRequestId(a)
    const renamedA = await a.client.rename()
    nextRequestId(b)
    const renamedB = await b.client.rename()
    await a.client.feedHas(renamedA)
    await b.client.feedHas(renamedB)
    await delay(500)
    const feedB = JSON.stringify(b.client.feedFrames.slice(fromB))
    expectNoCanary('/feed', feedB)
    expect(feedB).not.toContain(renamedA)

    nextRequestId(b)
    const bootstrap = await b.client.bootstrap()
    expectNoCanary('/sync/bootstrap', bootstrap)
    expect(bootstrap).toContain(renamedB)
    expect(bootstrap).toContain(`${b.workspace.marker}issue needle`)
    expectNothingForeign('/feed and bootstrap', b, before)

    // B's credential naming A's workspace on /feed is refused.
    const crossed = await dialNaming(b.client, a.workspace.id, '/feed')
    const unknown = await dialNaming(b.client, UNKNOWN_WORKSPACE, '/feed')
    console.log(
      `[POD-8447] /feed with A's id and B's cookie: ${crossed.answer}; unknown id: ${unknown.answer}`,
    )
    expectNoCanary('/feed refusal', crossed.text)
    expect(crossed.admitted).toBe(false)
    expectRefusedAsUnknown('/feed', crossed, unknown, a.workspace.id)
  }, 60_000)

  test('channel: machine query relayed api to machine over the pipe (file.search)', async () => {
    const { a, b } = live()
    const before = counted(b.isolation)
    const askedA = a.daemon.queries['file.search'] ?? 0
    const askedB = b.daemon.queries['file.search'] ?? 0
    const request = {
      machineId: b.workspace.machineId,
      kind: 'file.search',
      request: { cwd: b.workspace.cwd, query: 'found' },
    }
    nextRequestId(b)
    const answer = await b.client.call('machineQueries.ask', request, 'query')
    console.log(`[POD-8447] file.search for B: ${answer.full}`)
    expectNoCanary('machine query answer', answer.full)
    expect(answer.ok).toBe(true)
    expect(answer.value).toEqual({ ok: true, answer: { paths: [`${b.workspace.marker}found.ts`] } })
    expect(b.daemon.queries['file.search']).toBe(askedB + 1)
    expect(a.daemon.queries['file.search'] ?? 0).toBe(askedA)

    // B's credential naming A's workspace on a machine query is refused, and A's daemon is
    // never asked.
    nextRequestId(b, true)
    const crossed = await b.client.http(
      `/trpc/machineQueries.ask?input=${encodeURIComponent(JSON.stringify(request))}`,
      { selector: a.workspace.id },
    )
    console.log(
      `[POD-8447] file.search with A's id and B's cookie: ${crossed.status} ${crossed.code} ${crossed.text}`,
    )
    expectNoCanary('machine query refusal', crossed.full)
    expect(crossed.ok).toBe(false)
    nextRequestId(b, true)
    const unknown = await b.client.http(
      `/trpc/machineQueries.ask?input=${encodeURIComponent(JSON.stringify(request))}`,
      { selector: UNKNOWN_WORKSPACE },
    )
    console.log(`[POD-8447] file.search with an unknown id: ${unknown.status} ${unknown.code}`)
    expectRefusedAsUnknown('machine query refusal', crossed, unknown, a.workspace.id)
    await delay(300)
    expect(a.daemon.queries['file.search'] ?? 0).toBe(askedA)
    expectNothingForeign('machine query', b, before)
  }, 60_000)

  test('channel: the search route (search.query)', async () => {
    const { b } = live()
    const before = counted(b.isolation)
    nextRequestId(b)
    // The term both workspaces' issue, conversation and session names hold.
    const found = await b.client.call('search.query', { text: 'needle', limit: 100 }, 'query')
    console.log(`[POD-8447] search.query for B: ${found.full.slice(0, 600)}`)
    expectNoCanary('search.query', found.full)
    expect(found.ok).toBe(true)
    expectOwn('search.query', found.full, b)
    expectNothingForeign('search route', b, before)
  }, 60_000)

  test('channel: perf.snapshot', async () => {
    const { a, b } = live()
    const before = counted(b.isolation)
    const trace = (driver: WorkspaceDriver) => ({
      switchId: `${driver.workspace.marker}switch`,
      startedAt: Date.now(),
      sessionId: driver.workspace.sessionId,
      mode: 'native',
      cold: false,
      totalMs: 5,
      timedOut: false,
      marks: [{ name: `${driver.workspace.marker}mark`, atMs: 5 }],
      meta: { note: `${driver.workspace.marker}meta` },
    })
    nextRequestId(a)
    const reportedA = await a.client.call('perf.report', trace(a), 'mutation')
    nextRequestId(b)
    const reportedB = await b.client.call('perf.report', trace(b), 'mutation')
    expect([reportedA.ok, reportedB.ok]).toEqual([true, true])
    nextRequestId(b)
    const snapshot = await b.client.call('perf.snapshot', undefined, 'query')
    expectNoCanary('perf.snapshot', snapshot.full)
    expect(snapshot.ok).toBe(true)
    expectOwn('perf.snapshot', snapshot.full, b)
    expectNothingForeign('perf.snapshot', b, before)
  }, 60_000)

  test('channel: the member list', async () => {
    const { b } = live()
    const before = counted(b.isolation)
    for (const path of ['/auth/members/list', '/auth/members/directory']) {
      nextRequestId(b)
      const answer = await b.client.http(path)
      console.log(`[POD-8447] ${path} for B: ${answer.status} ${answer.full.slice(0, 300)}`)
      expectNoCanary(`member list ${path}`, answer.full)
      expect(answer.status).toBe(200)
      expect(answer.full).toContain(SAME_IDS.memberId)
      expectOwn(`member list ${path}`, answer.full, b)
    }
    expectNothingForeign('member list', b, before)
  }, 60_000)

  test('channel: an error answer for a missing session', async () => {
    const { a, b } = live()
    const before = counted(b.isolation)
    // A holds the session: its own read answers it (the control).
    nextRequestId(a)
    const own = await a.client.call('sessions.read', { sessionId: ONLY_A_SESSION }, 'query')
    expect(own.ok).toBe(true)
    nextRequestId(b)
    const onlyA = await b.client.call('sessions.read', { sessionId: ONLY_A_SESSION }, 'query', {
      sent: [ONLY_A_SESSION],
    })
    nextRequestId(b)
    const never = await b.client.call('sessions.read', { sessionId: NEVER_SESSION }, 'query', {
      sent: [NEVER_SESSION],
    })
    console.log(`[POD-8447] B reads A's session: ${onlyA.status} ${onlyA.full}`)
    expectNoCanary('missing-session error', onlyA.full)
    expect(onlyA.ok).toBe(false)
    // The same answer as for a session nobody holds: no word of A, not even that it exists.
    const shape = (outcome: typeof onlyA, id: string) => ({
      status: outcome.status,
      code: outcome.code,
      text: outcome.full.split(id).join('<id>'),
    })
    expect(shape(onlyA, ONLY_A_SESSION)).toEqual(shape(never, NEVER_SESSION))

    // B's credential naming A's workspace on an api request is refused.
    nextRequestId(b, true)
    const crossed = await b.client.http(
      `/trpc/sessions.list?input=${encodeURIComponent(JSON.stringify({}))}`,
      { selector: a.workspace.id },
    )
    console.log(
      `[POD-8447] sessions.list with A's id and B's cookie: ${crossed.status} ${crossed.code} ${crossed.text}`,
    )
    expectNoCanary('api request refusal', crossed.full)
    expect(crossed.ok).toBe(false)
    nextRequestId(b, true)
    const unknown = await b.client.http(
      `/trpc/sessions.list?input=${encodeURIComponent(JSON.stringify({}))}`,
      { selector: UNKNOWN_WORKSPACE },
    )
    console.log(`[POD-8447] sessions.list with an unknown id: ${unknown.status} ${unknown.code}`)
    expectRefusedAsUnknown('api request refusal', crossed, unknown, a.workspace.id)
    expectNothingForeign('missing-session error', b, before)
  }, 60_000)

  test('channel: a job of the same kind and key in A and B on one worker', async () => {
    const { a, b, database } = live()
    const sql = connectPgTest(database.url)
    try {
      const codes = async () =>
        await sql.unsafe<{ workspace_id: string; code_hash: string }>(
          'SELECT workspace_id, code_hash FROM machine_pairing_codes WHERE workspace_id IN ($1, $2)',
          [a.workspace.id, b.workspace.id],
        )
      const has = (
        rows: { workspace_id: string; code_hash: string }[],
        workspace: string,
        code: string,
      ) =>
        rows.some(
          (row) =>
            row.workspace_id === workspace &&
            row.code_hash === seededCodeHashes.get(`${workspace}:${code}`),
        )
      // Each workspace's expiry job (one kind, key '') removes its own expired code and leaves
      // the code of the same name that lives on in the other workspace.
      await until(
        async () => {
          const rows = await codes()
          return (
            !has(rows, a.workspace.id, SAME_CODES[0]) && !has(rows, b.workspace.id, SAME_CODES[1])
          )
        },
        'both expiry jobs ran',
        60_000,
      )
      const rows = await codes()
      expect(has(rows, a.workspace.id, SAME_CODES[1])).toBe(true)
      expect(has(rows, b.workspace.id, SAME_CODES[0])).toBe(true)
      // Both rows ran, each rescheduled at its own workspace's remaining code.
      const jobs = await sql.unsafe<{
        workspace_id: string
        job_key: string
        due_at: string | null
      }>(
        'SELECT workspace_id, job_key, due_at FROM jobs WHERE kind = $1 AND workspace_id IN ($2, $3)',
        [PAIRING_EXPIRY_KIND, a.workspace.id, b.workspace.id],
      )
      console.log(`[POD-8447] pairing-code expiry jobs: ${JSON.stringify(jobs)}`)
      for (const job of jobs) {
        expect(job.job_key).toBe('')
        expect(Number(job.due_at)).toBeGreaterThan(Date.now() + 30 * 60_000)
      }
    } finally {
      await sql.close({ timeout: 5 })
    }
  }, 90_000)

  test('channel: a machine command created through the api process', async () => {
    const { a, b } = live()
    const before = counted(b.isolation)
    const parks = (daemon: FakeDaemon) =>
      [...daemon.commands.values()].filter((command) => command.kind === 'session.park').length
    const parkedA = parks(a.daemon)
    // Archiving B's session through the api process writes a park command for B's machine id.
    b.client.wantsTerminal = false
    nextRequestId(b)
    await b.client.archive()
    await until(() => parks(b.daemon) > 0, "B's daemon receives B's park command")
    await delay(1_000)
    expect(parks(a.daemon)).toBe(parkedA)
    expectNothingForeign('machine command', b, before)
  }, 60_000)

  // POD-8549: a grant admits its staff account to the workspace that granted it, as a reader,
  // and to nothing else: naming A with the grant's sign-in is refused as an unknown workspace.
  test('channel: a support grant in B', async () => {
    const { a, b, router, support } = live()
    const before = counted(b.isolation)
    const login = await fetch(`${router.url}/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [WORKSPACE_ID_HEADER]: b.workspace.id,
        [CALLER_HEADER]: b.client.caller,
      },
      body: JSON.stringify({ email: support.email, password: support.password }),
    })
    expect(login.status).toBe(200)
    const cookie = login.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ')
    // B's own data, read under the grant.
    nextRequestId(b)
    const found = await b.client.call('search.query', { text: 'needle', limit: 100 }, 'query', {
      cookie,
    })
    expectNoCanary('support search.query', found.full)
    expect(found.ok).toBe(true)
    expectOwn('support search.query', found.full, b)
    // A write is refused in B itself.
    nextRequestId(b)
    const wrote = await b.client.call('issues.create', { title: 'x' }, 'mutation', { cookie })
    expect([wrote.ok, wrote.code]).toEqual([false, 'FORBIDDEN'])
    // Naming A with the grant's sign-in: an api request and the client socket.
    nextRequestId(b, true)
    const crossed = await b.client.call('search.query', { text: 'needle', limit: 100 }, 'query', {
      cookie,
      selector: a.workspace.id,
    })
    nextRequestId(b, true)
    const unknown = await b.client.call('search.query', { text: 'needle', limit: 100 }, 'query', {
      cookie,
      selector: UNKNOWN_WORKSPACE,
    })
    expectNoCanary('support api request naming A', crossed.full)
    expectRefusedAsUnknown('support api request', crossed, unknown, a.workspace.id)
    const socket = await dialNaming(b.client, a.workspace.id, '/client', cookie)
    const socketUnknown = await dialNaming(b.client, UNKNOWN_WORKSPACE, '/client', cookie)
    expectNoCanary('support /client naming A', socket.text)
    expectRefusedAsUnknown('support /client', socket, socketUnknown, a.workspace.id)
    expectNothingForeign('a support grant in B', b, before)
  }, 60_000)

  test('channel: log lines of every process', async () => {
    const { a, b, cluster, processes } = live()
    // Every process writes its last per-workspace lines as it stops (workspace-activity.ts).
    for (const driver of [a, b]) {
      driver.daemon.keepLinked = false
      driver.client.keepOpen = false
    }
    await Promise.all([a, b].map((driver) => driver.disconnect().catch(() => {})))
    const stopped = await cluster.stopAll()
    expect(stopped.every((entry) => entry.clean)).toBe(true)
    const servedB: Record<string, number> = {}
    for (const [pool, entry] of Object.entries(processes)) {
      for (const record of entry.records()) {
        const text = JSON.stringify(record)
        const workspaceId = record.workspaceId as string | undefined
        const requestId = typeof record.requestId === 'string' ? record.requestId : ''
        if (workspaceId === b.workspace.id) {
          servedB[pool] = (servedB[pool] ?? 0) + 1
          expectNoCanary(`log line of ${pool} written for B`, text)
        }
        if (requestId.startsWith(REQUEST_PREFIX.b) && workspaceId !== b.workspace.id) {
          throw new Error(
            `log line of ${pool} written for B's request ${requestId} names ${workspaceId}: ${text}`,
          )
        }
        if (text.includes(CANARY) && workspaceId !== undefined && workspaceId !== a.workspace.id) {
          throw new Error(`LEAK on log lines of ${pool}: A's canary under ${workspaceId}: ${text}`)
        }
      }
    }
    console.log(`[POD-8447] log lines written for B, by pool: ${JSON.stringify(servedB)}`)
    // The processes that served B wrote lines in B's context.
    for (const pool of ['machine', 'api', 'worker'] as const) {
      expect(servedB[pool] ?? 0).toBeGreaterThan(0)
    }
    expectNothingForeign('the whole run (B)', b, {
      foreignRecords: 0,
      foreignBytes: 0,
      foreignDaemonFrames: 0,
    })
  }, 180_000)
})
