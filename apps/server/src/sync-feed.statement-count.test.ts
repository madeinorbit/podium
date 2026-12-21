/**
 * THE SYNC FEED'S OPERATIONS RUN A FIXED NUMBER OF STATEMENTS [POD-6227,
 * server-data rule 8]: a client's `hello`, a bootstrap and a catch-up delta,
 * at 5 and 200 issues and sessions in the world.
 *
 * Bootstrap and delta are pinned on the current worker paths:
 * - the sync worker's (`GET /sync/bootstrap`, `GET /sync/delta`), which every
 *   current client uses. It runs on a read-only connection the producer opens
 *   itself, so these pins count on THAT connection: the repository reads the
 *   driver probe sees, plus the producer's own raw statements, which are
 *   prepared on the handle directly and never reach a driver;
 *
 * Reads that page or chunk grow by one per page (the worker's delta reads 500
 * changes a page) or per 250 keys of one entity kind
 * (`KEY_CHUNK`, the IN-list bound); both sizes here stay inside one page and
 * one chunk, so what is pinned is the per-page cost. A bootstrap's two passes
 * over `change_latest` stream every row by design (criterion 1 lists them).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asMachineId,
  firstAdminMemberId,
  type IssueId,
  noticeRowId,
  type UserId,
} from '@podium/model'
import type { FeedCursorField, Principal, ServerMessage } from '@podium/protocol'
import { queryKey } from '@podium/runtime/query-attribution'
import type { OpenOptions, SqlDatabase } from '@podium/runtime/sqlite'
import { DEVICE_GRADE_PRINCIPAL } from '@podium/sync'
import { SyncRepository } from '@podium/sync/adapters/sqlite/sync-repository'
import { describe, expect, it, vi } from 'vitest'
import type { ControlSend } from './gateway/daemon-ports'
import { SessionRegistry } from './live/relay'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import type { SessionStore } from './store'
import type { PgDriverOptions } from './store/executor/pg-driver'
import { probeRoundTrips, probeStatements } from './store/executor/statement-probe'
import { GrantsRepository } from './store/grants'
import { SessionsRepository } from './store/sessions'
import { produceBootstrap } from './sync-worker/producer'
import type { SyncJob } from './sync-worker/types'
import { attachHostDaemon } from './test-support/host-daemon'
import { openTestStore } from './test-support/open-test-store'
import { testStoreEngine } from './test-support/pg-test-database'
import { relayFeed } from './test-support/relay-feed'
import {
  expectConstantRoundTrips,
  type RoundTripTally,
  roundTripRecorder,
} from './test-support/round-trip-count'
import {
  type EngineStatementCounts,
  expectArmed,
  expectConstantStatements,
  quietBackgroundWork,
  type StatementPin,
  type StatementTally,
  tallyOf,
} from './test-support/statement-count'

/** Every read-only handle opened while a worker job is being counted. */
const worker = vi.hoisted(() => ({ onOpen: undefined as ((db: unknown) => void) | undefined }))

vi.mock('@podium/runtime/sqlite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@podium/runtime/sqlite')>()
  return {
    ...actual,
    openDatabase: (path: string, opts?: OpenOptions) => {
      const db = actual.openDatabase(path, opts)
      if (opts?.readOnly) worker.onOpen?.(db)
      return db
    },
  }
})

// On Postgres the worker's read session is a pool of one, and its driver is the
// statement probe's key (`sync-worker/pg-read-session.ts`, POD-6991).
vi.mock('./store/executor/pg-driver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./store/executor/pg-driver')>()
  return {
    ...actual,
    createPgStoreDriver: (options: PgDriverOptions) => {
      const driver = actual.createPgStoreDriver(options)
      if (options.poolSize === 1) worker.onOpen?.(driver)
      return driver
    },
  }
})

interface World {
  dir: string
  path: string
  store: SessionStore
  reg: SessionRegistry
  owner: UserId
  issues: IssueId[]
  /** The head before the delta's writes, when the world made some. */
  from: number
}

/** `size` issues and `size` sessions on a file store, so the worker can open it. */
async function world(size: number, delta = false): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), 'pod-6227-sync-feed-'))
  const path = join(dir, 'podium.db')
  const store = await openTestStore(path)
  // A Postgres NOTIFY is delivered to this process's listener asynchronously and can outlive
  // world setup, waking a feed tail or a nudge read inside a counted admission. Mute the
  // wake-up publishers while the fixture writes and restores them once it is settled.
  const wakeUps = store.database.wakeUps
  const muted = {
    publish: wakeUps.publish,
    publishMachineNudge: wakeUps.publishMachineNudge,
    publishJob: wakeUps.publishJob,
    publishEffects: wakeUps.publishEffects,
    publishCredentials: wakeUps.publishCredentials,
    publishMemberAccess: wakeUps.publishMemberAccess,
    publishVisibility: wakeUps.publishVisibility,
    publishWorkspaceState: wakeUps.publishWorkspaceState,
    publishSavedReadings: wakeUps.publishSavedReadings,
    publishMachineLinks: wakeUps.publishMachineLinks,
    publishClientLogLevels: wakeUps.publishClientLogLevels,
  }
  wakeUps.publish = () => {}
  wakeUps.publishMachineNudge = () => {}
  wakeUps.publishJob = () => {}
  wakeUps.publishEffects = () => {}
  wakeUps.publishCredentials = () => {}
  wakeUps.publishMemberAccess = () => {}
  wakeUps.publishVisibility = () => {}
  wakeUps.publishWorkspaceState = () => {}
  wakeUps.publishSavedReadings = () => {}
  wakeUps.publishMachineLinks = () => {}
  wakeUps.publishClientLogLevels = () => {}
  const restoreWakeUps = () => Object.assign(wakeUps, muted)
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  // A session's handed-over start triggers login propagation fire-and-forget; it belongs to
  // the start, not this feed pin, and its opt-in read would otherwise race the admission.
  reg.live.loginPropagation.schedule = async () => ({
    status: 'skipped',
    reason: 'feed admission pin',
  })
  // The daemon runs no `session.run`: a run it played would poll its session's state every
  // 20 ms until the session bound, which a test daemon never does, so a counted window caught
  // one read per session at the large size, more the longer the window (POD-7769).
  await attachHostDaemon(reg, answeringRepoScans(reg), { repos: ['/repo'], runSessionRuns: false })
  await quietBackgroundWork(reg)
  const owner = await firstAdminMemberId(store)
  const issues: IssueId[] = []
  for (let i = 0; i < size; i++) {
    // An explicit parent: create would otherwise probe the repo for its base
    // branch (POD-2065), which the test daemon never answers (3 s per issue).
    const created = await reg.issues.crud.create(reg.issues.reports.store.serverWriter, {
      repoPath: '/repo',
      title: `Issue ${i}`,
      startNow: false,
      parentBranch: 'main',
    })
    issues.push(created.id)
    await reg.live.sessions.createSession({ agentKind: 'codex', cwd: `/other/w${i}` })
  }
  await settle(reg)
  // The registered repository's checkout at every size, written as a
  // registration change writes it: the host daemon's inventory writes it only
  // when it runs, which a short setup can finish before. The first download
  // holds every checkout (POD-7085), so the load must not see one at one size
  // and none at the other.
  await reg.live.checkouts.registrationsChanged(asMachineId(store.hostMachine!.id))
  await settle(reg)
  // The notice record is part of the current bootstrap, not just an empty
  // builder whose extra query happens to change the pin (POD-6881).
  await store.notices.open({
    id: 'ntc_statement_bootstrap',
    recipientUserId: owner,
    kind: 'mention',
    subjectKind: 'issue',
    subjectId: issues[0]!,
    title: 'You were mentioned',
    dedupeKey: 'statement-bootstrap-mention',
    createdAt: '2026-11-13T00:00:00.000Z',
  })
  await settle(reg)
  const from = await store.sync.maxChangeSeq()
  if (delta) {
    for (const id of issues)
      await reg.issues.crud.update(reg.issues.reports.store.serverWriter, id, {
        title: `Renamed ${id}`,
      })
    await settle(reg)
  }
  // The feed identity is minted on first use and cached; mint it here.
  await reg.syncDelta.serving.identity()
  // A delayed nudge from the setup's commands must not hand commands over inside a pin's
  // window, and admission reads the store only.
  await reg.machineCommands.close()
  restoreWakeUps()
  return { dir, path, store, reg, owner, issues, from }
}

/**
 * A fake daemon that answers a repo scan the way a real one does: each root it
 * was asked about is a repository. Without an answer the scan waits out its
 * timeout and writes its checkouts then, at a time no pin controls.
 */
function answeringRepoScans(reg: SessionRegistry): ControlSend {
  return (message) => {
    if (message.type !== 'machineQuery' || message.kind !== 'checkout.scan') return
    const request = message.request as { roots: string[] }
    void reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'machineQueryAnswer',
      id: message.id,
      ok: true,
      answer: {
        repositories: request.roots.map((path) => ({ path, kind: 'repository', worktrees: [] })),
        diagnostics: [],
      },
    })
  }
}

async function settle(reg: SessionRegistry): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
  await reg.live.sessions.flushBroadcasts()
  await new Promise((resolve) => setTimeout(resolve, 20))
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
  await reg.sessionStore.database.effectsSettled()
  await reg.changeLedger.authority.settled()
  await reg.machineNudges.settled()
  await reg.machineCommands.settled()
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}

const teardown = async (w: World) => {
  await w.reg.dispose()
  await w.store.close()
  rmSync(w.dir, { recursive: true, force: true })
}

const principalOf = (w: World): Principal =>
  ({ ...DEVICE_GRADE_PRINCIPAL, user: w.owner }) as Principal

/**
 * Count what a worker job runs on the read-only handle it opens: every
 * statement the driver probe sees there, and every statement the producer
 * prepares on the handle itself (any text the driver did not run).
 */
async function countWorker(run: () => unknown): Promise<{ result: unknown } & StatementTally> {
  const driven: string[] = []
  const prepared: string[] = []
  const detachers: (() => void)[] = []
  worker.onOpen = (db) => {
    detachers.push(
      probeStatements({ db: db as object }, (observation) => driven.push(observation.sql)),
    )
    // A SQLite handle's own prepares are the producer's raw statements; a Postgres
    // session has none outside the probe.
    const handle = db as Partial<SqlDatabase>
    if (typeof handle.prepare !== 'function') return
    const prepare = handle.prepare.bind(handle)
    handle.prepare = (sql: string) => {
      prepared.push(sql)
      return prepare(sql)
    }
  }
  let result: unknown
  try {
    result = await run()
  } finally {
    worker.onOpen = undefined
    for (const detach of detachers) detach()
  }
  const viaDriver = new Set(driven)
  const raw = prepared.filter((sql) => !viaDriver.has(sql))
  return { result, ...tallyOf([...driven, ...raw].map(queryKey)) }
}

/**
 * The round trips a worker job makes on the handle it opens (POD-6992): the driver calls
 * that wait for the server, by the Postgres driver's pipelining, and one for each
 * statement the producer prepared on the handle itself, which no driver call carries.
 * SQLite's job opens its transaction with a raw BEGIN on the handle, so its statements read
 * as root ones; the Postgres session (`sync-worker/pg-read-session.ts`) sends its BEGIN
 * with the first statement and ends the transaction when it closes: one round trip more.
 * (A job given an idle budget sets it first, which carries the BEGIN: one more again.)
 */
async function countWorkerTrips(run: () => unknown): Promise<{ result: unknown } & RoundTripTally> {
  const recorder = roundTripRecorder()
  const driven: string[] = []
  const prepared: string[] = []
  const detachers: (() => void)[] = []
  worker.onOpen = (db) => {
    detachers.push(probeRoundTrips({ db: db as object }, recorder.onTrip))
    detachers.push(
      probeStatements({ db: db as object }, (observation) => {
        driven.push(observation.sql)
        recorder.onStatement()
      }),
    )
    // Only a SQLite handle prepares statements of its own (see countWorker).
    const handle = db as Partial<SqlDatabase>
    if (typeof handle.prepare !== 'function') return
    const prepare = handle.prepare.bind(handle)
    handle.prepare = (sql: string) => {
      prepared.push(sql)
      return prepare(sql)
    }
  }
  let result: unknown
  try {
    result = await run()
  } finally {
    worker.onOpen = undefined
    for (const detach of detachers) detach()
  }
  const viaDriver = new Set(driven)
  const raw = prepared.filter((sql) => !viaDriver.has(sql))
  const tally = recorder.tally()
  const byCall = new Map(tally.byCall)
  for (const sql of raw)
    byCall.set(`raw: ${queryKey(sql)}`, (byCall.get(`raw: ${queryKey(sql)}`) ?? 0) + 1)
  return {
    result,
    roundTrips: tally.roundTrips + raw.length + (tally.statements + raw.length > 0 ? 1 : 0),
    statements: tally.statements + raw.length,
    byCall:
      tally.statements + raw.length > 0
        ? new Map([...byCall, ['close-rollback (read)', 1]])
        : byCall,
  }
}

/** Drain a worker job and return its records. */
async function records(w: World, job: SyncJob): Promise<{ type: string; changes?: unknown[] }[]> {
  let text = ''
  for await (const chunk of produceBootstrap(
    w.store.database.location,
    job,
    new AbortController().signal,
    () => {},
  )) {
    text += new TextDecoder().decode(chunk)
  }
  return text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
}

const job = (w: World, extra: Partial<SyncJob> = {}): SyncJob =>
  ({
    workspaceId: SELF_HOSTED_WORKSPACE_ID,
    transferId: 'pin',
    principal: principalOf(w),
    feedId: 'feed',
    epoch: 'epoch',
    encoding: 'identity',
    deadlineMs: Date.now() + 60_000,
    ...extra,
  }) as SyncJob

const rowsOf = (out: { type: string; changes?: unknown[] }[], type: string) =>
  out.filter((record) => record.type === type).flatMap((record) => record.changes ?? [])

/**
 * Plant a read per issue of the world where the operation reads the head of
 * the change log: the spy asks the same repository once more per issue, so the
 * planted reads run on the operation's own connection (the worker's snapshot,
 * or the store's).
 */
const plantPerIssue = (w: World): (() => void) => {
  const original = SyncRepository.prototype.maxChangeSeq
  const spy = vi.spyOn(SyncRepository.prototype, 'maxChangeSeq').mockImplementation(async function (
    this: SyncRepository,
  ) {
    for (let i = 0; i < w.issues.length; i++) await original.call(this)
    return await original.call(this)
  })
  return () => spy.mockRestore()
}

/**
 * Plant a read per issue of the world on the worker's own connection: the
 * visibility prefetch reads the batch's sessions once, and the spy reads one
 * session more per issue, on the same repository. It was planted on the grants
 * read until that read left the prefetch: tasks are shared and sessions private,
 * so neither kind's grants decide anything (POD-6288, POD-6283), and grants are
 * read only for the custody of machines that tasks are homed on, which this
 * world's tasks are not.
 */
const plantPerSessionRead = (w: World): (() => void) => {
  const original = SessionsRepository.prototype.getSessions
  const spy = vi
    .spyOn(SessionsRepository.prototype, 'getSessions')
    .mockImplementation(async function (
      this: SessionsRepository,
      ...args: Parameters<SessionsRepository['getSessions']>
    ) {
      for (const id of w.issues) await original.call(this, [id])
      return await original.apply(this, args)
    })
  return () => spy.mockRestore()
}

/**
 * The delta's counterpart: a delta reads no sessions, so the loop is planted on
 * its grant-audiences read (the anchors' audience of each issue in the batch),
 * one more read per issue, on the same repository.
 */
const plantPerAudienceRead = (w: World): (() => void) => {
  const original = GrantsRepository.prototype.visibilityAudiencesFor
  const spy = vi
    .spyOn(GrantsRepository.prototype, 'visibilityAudiencesFor')
    .mockImplementation(async function (
      this: GrantsRepository,
      ...args: Parameters<GrantsRepository['visibilityAudiencesFor']>
    ) {
      for (const id of w.issues) await original.call(this, 'issue', [id])
      return await original.apply(this, args)
    })
  return () => spy.mockRestore()
}

const pin = (
  name: string,
  setup: (size: number) => Promise<World>,
  run: (w: World) => Promise<unknown>,
  check: (result: unknown, w: World, size: number) => void,
  onWorker = false,
): StatementPin<World> => ({
  name,
  setup,
  target: (w) => w.store,
  ...(onWorker ? { count: (_w: World, go: () => unknown) => countWorker(go) } : {}),
  run,
  check,
  teardown,
})

// The 200-row setup exceeds 20 seconds on the unchanged parent too (POD-7030).
// This budgets generated fixture work; statement and trip budgets stay exact.
const fixtureTimeout = testStoreEngine() === 'pg' ? 90_000 : 60_000
describe('sync worker: pinned statement counts at 5 and 200', { timeout: fixtureTimeout }, () => {
  const bootstrap = pin(
    'worker bootstrap',
    (size) => world(size),
    async (w) => await records(w, job(w)),
    (result, _w, size) => {
      const out = result as { type: string; changes?: { entity: string }[] }[]
      const rows = rowsOf(out, 'feedBootstrap') as { entity: string; entityId: string }[]
      expect(new Set(rows.map((row) => `${row.entity}:${row.entityId}`)).size).toBe(rows.length)
      expect(rows.filter((row) => row.entity === 'issueProjection')).toHaveLength(size)
      expect(rows.filter((row) => row.entity === 'session')).toHaveLength(size)
      expect(rows.filter((row) => row.entity === 'inboxNotice')).toMatchObject([
        { entity: 'inboxNotice', entityId: noticeRowId(_w.owner, 'ntc_statement_bootstrap') },
      ])
    },
    true,
  )

  // The snapshot's head, floor and kind generations, then for each kind its
  // builder reads (one or a few statements per page) and the sharing
  // rules' reads for that page. The count is per PAGE of 500 records, by
  // design: it is the same at 5 and 200 rows, and a kind with more than one
  // page pays its reads once per page. Before, it was two passes over
  // `change_latest` and one prefetch for the whole world.
  // POD-6791 shares the issue/body-header read; the kind-generation read adds one: 65.
  // RE-PINNED 64 -> 67 FOR POD-7061: the world's checkout is now written before it is
  // counted (its daemon answers the attach scan). 64 counted an empty checkout kind only
  // because the unanswered scan wrote that row 10 s later; the row's sharing reads
  // (admin users, checkout paths, grants) are the three, once per page.
  // POD-7104 answers the asking sessions from an index on a derived column, so
  // the first download no longer reads offers and checkpoints for it: 80. The first
  // download (POD-7085) reads by collection, not kind by kind, so POD-7061's three
  // checkout reads are inside those 80 (measured at the merge, POD-7118).
  // POD-7153 skips records already sent by a preceding collection, instead of
  // building and discarding them. The issue-access reader is also thin. SQLite
  // and Postgres now both execute 78 statements (79 trips including close),
  // with complete, unique issue/session output at both sizes.
  // POD-6881 adds the notice builder: 79 statements / 80 trips. The fixture
  // above carries a real recipient notice and the output check proves it arrives.
  // POD-7682: the session record no longer reads the runtime checkpoint's turn state in either of its two session reads: 79 -> 77.
  // Removing the retired thread, cursor and event collections removes four
  // reads: 77 -> 73. Complete, unique ordinary records are still checked above.
  // POD-8238 (statement diff against 54adc171f0c, at c67725f614): the shipper's records are
  // gone (8c9fbeac11: ship orders, holds and delivery receipts, two reads each, and the
  // stack edges, -7); the quota summary reads the saved readings (+1); one workspace_meta
  // key read (+1); the draft-time reads become the listed-at reads (0): 73 -> 68.
  const bootstrapStatements: EngineStatementCounts = {
    sqlite: 71,
    pg: 70,
    reason:
      "SQLite prepares its read-session PRAGMA/BEGIN setup through the handle, which countWorker counts as one raw statement; Postgres pipelines BEGIN with the first driver read.",
  }
  const bootstrapRoundTrips: EngineStatementCounts = {
    sqlite: 70,
    pg: 69,
    reason:
      "SQLite's handle-prepared read-session setup adds one raw round trip beside the closing rollback; Postgres pipelines BEGIN with the first read and closes with one rollback.",
  }
  it('a bootstrap for the owner', async () => {
    await expectConstantStatements(bootstrap, bootstrapStatements)
  })

  it('a bootstrap pin is armed', async () => {
    await expectArmed(bootstrap, bootstrapStatements, plantPerSessionRead)
  })

  // ROUND TRIPS ON HOSTED POSTGRES [POD-6992, POD-6958 design 2.11]: the worker's read
  // session's driver calls that wait for the server, by the Postgres driver's pipelining.
  // About 2.6 ms each on hosted Postgres; docs/measurements/pod-6958-hosted-round-trips.md.
  it('a bootstrap for the owner: round trips', async () => {
    // Two sets of five independent session-record reads share pipelines (POD-7030).
    // The four retired-collection reads each cost a trip: 72 -> 68. The two
    // turn state reads POD-7682 removed shared pipelines with the other record reads.
    // POD-8045: the session records read no draft time; the session projection reads it: 68 -> 70.
    // POD-8238: the shipper's seven reads are gone, the saved quota readings and one
    // workspace_meta key read are one trip each: 70 -> 65.
    await expectConstantRoundTrips(bootstrap, bootstrapRoundTrips, (_w, go) => countWorkerTrips(go))
  }, 60_000)

  const delta = pin(
    'worker delta',
    (size) => world(size, true),
    // One page, whatever the size: a page is one read by design (see the header).
    async (w) => await records(w, job(w, { mode: 'delta', from: w.from, pageRows: 10_000 })),
    (result, _w, size) => {
      const rows = rowsOf(result as { type: string; changes?: unknown[] }[], 'feedDelta') as {
        entity: string
      }[]
      expect(rows.filter((row) => row.entity === 'issueProjection')).toHaveLength(size)
    },
    true,
  )

  // The producer's head, floor and kind generations, the page of changes, and the batch
  // prefetch's reads (issues, grant audiences, sessions). RE-PINNED 8 -> 7 FOR
  // POD-6341: the prefetch's issue grants read (#9119be47) left with POD-6288
  // (tasks are shared, design §2.2, §4.1). RE-PINNED 7 -> 6 FOR POD-6766: the
  // issue-event subjects are no longer read from change_latest up front.
  it('a delta over one rename of every issue', async () => {
    await expectConstantStatements(delta, 6)
  })

  // BEGIN DELTA CENSUS
  it('a delta over one rename of every issue: round trips', async () => {
    await expectConstantRoundTrips(delta, 7, (_w, go) => countWorkerTrips(go))
  }, 90_000)
  // END DELTA CENSUS

  it('a delta pin is armed', async () => {
    await expectArmed(delta, 6, plantPerAudienceRead)
  })
})

/**
 * A CLIENT APP'S `/feed` ADMISSION (POD-7769). The combined `/client` hello admitted saved data
 * and read the kind generations for its welcome; `/client` carries neither now. What is counted
 * is the serving edge's admission as a Sync process runs it, over this registry's log
 * (`test-support/relay-feed.ts`); the Sync process's own welcome (its kind tokens) is pinned in
 * `sync-process.core-process.bun.test.ts`.
 */
describe('feed admission: pinned statement counts at 5 and 200', {
  timeout: fixtureTimeout,
}, () => {
  interface Client extends World {
    inbox: ServerMessage[]
  }

  const connected = async (size: number): Promise<Client> => ({ ...(await world(size)), inbox: [] })

  const admit = (c: Client, cursor?: FeedCursorField) =>
    relayFeed(c.reg).attach((message) => c.inbox.push(message), cursor ? { cursor } : {})

  const admissionPin = (
    name: string,
    cursor: (c: Client) => Promise<FeedCursorField | undefined>,
  ): StatementPin<World> => ({
    name,
    setup: connected,
    target: (w) => w.store,
    run: async (w) => {
      const c = w as Client
      admit(c, await cursor(c))
      await relayFeed(c.reg).serving.admissionSettled()
      await settle(c.reg)
    },
    check: (_result, w) => {
      expect((w as Client).inbox.some((message) => message.type === 'feedResume')).toBe(true)
    },
    teardown,
  })

  const fresh = admissionPin('admission without a cursor', async () => undefined)

  // The head it is admitted at, and the log tail's first read, from the socket's position, as
  // the workspace's first socket starts it (POD-7288). The kind generations went with the
  // `/client` welcome (POD-7769): 3 -> 2.
  it('an admission without a cursor is at the head', async () => {
    await expectConstantStatements(fresh, 2)
  })

  it('an admission pin is armed', async () => {
    await expectArmed(fresh, 2, plantPerIssue)
  })

  it('an admission that resumes from a cursor', async () => {
    await expectConstantStatements(
      admissionPin('admission with a cursor', async (c) => ({
        ...(await c.reg.syncDelta.serving.identity()),
        seq: c.from,
      })),
      // The head, the retention floor and the log tail's first read, from the cursor. The kind
      // generations went with the `/client` welcome (POD-7769): 4 -> 3.
      3,
    )
  })

  it('resumes without a shape-version capability', async () => {
    const c = await connected(5)
    try {
      const feed = relayFeed(c.reg)
      admit(c, { ...(await c.reg.syncDelta.serving.identity()), seq: c.from })
      await feed.serving.admissionSettled()
      expect(c.inbox).toContainEqual(expect.objectContaining({ type: 'feedResume' }))
      expect(c.inbox.some((message) => message.type === 'feedResyncRequired')).toBe(false)
    } finally {
      await teardown(c)
    }
  })
})
