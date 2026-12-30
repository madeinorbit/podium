import { omitGone } from '@podium/client-graph/lookup'

/**
 * A REAL STORE FOR MOBILE COMPONENT TESTS (POD-332).
 *
 * The provider builds the same runtime, replica, outbox and pool as the app.
 * Tests publish into that replica and drive the production pool readers. So this mounts the actual `StoreProvider` over a memory-backed
 * replica and drives the three entry points a real client has:
 *
 *   entities  → seeded into the replica (`applySnapshot`), the same collection a
 *               cold offline start paints from;
 *   repos     → seeded as `checkout` records, one per registered root and
 *               worktree (POD-6644);
 *   machines  → seeded as each machine's `machine` record and my
 *               `machineAccess` row, with online and presence written on the
 *               runtime's LiveStore as the live feed would (`setMachines`
 *               moves them after mount).
 */

import type { SessionFixture } from '@podium/client-core/demo'
import { knownReading } from '@podium/client-core/live'
import { asClientPrincipal } from '@podium/client-core/principal'
import {
  type NoticeSink,
  StoreProvider,
  type UserFocus,
  useClientRuntime,
} from '@podium/client-core/react'
import type { IssueViewModel, Replica } from '@podium/client-core/replica'
import { createMemoryRouterWindow } from '@podium/client-core/router'
import type { ClientRuntime, VisibilitySource } from '@podium/client-core/runtime-root'
import { machineAndRepoRecords } from '@podium/client-core/test-support/machine-records'
import { fullDevice } from '@podium/client-graph/full-device-fixture'
import { liveFixture, reportAgents } from '@podium/client-graph/live-fixture'
import type { MobxPool } from '@podium/client-graph/pool'
import {
  asUserId,
  type GitRepositoryWire,
  type HostMetricsWire,
  type IssueDepProjection,
  type IssueGitStateProjection,
  type IssueProjection,
  type IssueUserStateWire,
  type MachineProjection,
  type MachineWire,
  type MessageRecordWire,
  type NoticeWire,
  type PinWire,
  type RepoProjection,
  type SessionMeta,
  type SessionUserStateWire,
} from '@podium/model'
import { render, waitFor } from '@testing-library/react'
import { runInAction } from 'mobx'
import type { ReactNode } from 'react'
import { act } from 'react'
import { markFirstRoute } from './first-route'
import { seedIssueFixtures } from './issue-fixtures'
import { attachMobilePool, useMobilePool, useMobilePoolProjection } from './mobile-pool'
import { MobileShellProvider } from './shell'
import { MobileShellSurface, useShellErrorChannel } from './shell-surface'
import { createMobileTestReplica } from './test-replica'
import type { MobileTrpc } from './trpc'

export interface MobileStoreFixture {
  visibility?: VisibilitySource
  screenFocus?: () => UserFocus | null
  /** A pre-seeded production kernel facade for addressed feed consumers. */
  replica?: Replica
  /** Exercise an app's real pool attachment on the provider-owned runtime. */
  attachRuntime?: (runtime: ClientRuntime<MobileTrpc>) => () => void
  /**
   * The fixture supplies every record a screen reads, so the pool answers its
   * collections complete (`fullDevice`). The issue page's rosters and
   * sub-issues read through holding reads (POD-7579), which a pool without a
   * collection loader answers LOADING otherwise.
   */
  fullDevice?: boolean
  sessions?: (SessionMeta | SessionFixture)[]
  sessionUserStates?: SessionUserStateWire[]
  machineProjections?: MachineProjection[]
  issues?: IssueViewModel[]
  /** Explicit feed homes bypass the compatibility fixture adapter. */
  issueProjections?: IssueProjection[]
  issueUserStates?: IssueUserStateWire[]
  /** My pin records (POD-6692: a pinned task is one of kind 'issue'). */
  pins?: PinWire[]
  issueGitStates?: IssueGitStateProjection[]
  repoProjections?: RepoProjection[]
  issueDeps?: IssueDepProjection[]
  /** Synced chat message records (POD-4764), as the feed would carry them. */
  messageRecords?: MessageRecordWire[]

  /** My open notices (POD-6881), as the feed would carry them. */
  inboxNotices?: NoticeWire[]
  repos?: GitRepositoryWire[]
  machines?: MachineWire[]
  /** Machines there is a live link to, for a test that needs no record of them: only then does
   *  an agent there read Working and not "was working". */
  linkedMachines?: readonly string[]
  principal?: string
  error?: string | null
  notice?: string | null
  /**
   * Mount the composition root's REAL shell instead of a fixed value: the
   * production error channel handed to the store as its `notices`, under the
   * production `MobileShellSurface`. `error` is ignored — an error arrives the
   * way a real one does, through the channel (POD-4662).
   */
  liveShell?: boolean
  /** Extra/overriding tRPC procedures merged over the defaults. */
  api?: object
}

const CONFIG = { httpOrigin: 'http://127.0.0.1:0', wsClientUrl: 'ws://127.0.0.1:0/client' }

/**
 * A socket that opens silently and never reaches the network.
 *
 * The runtime opens one on start, and in this lane the real `ws` emits an
 * unhandled ErrorEvent that takes the whole worker down — a harness failure
 * that arrives as an unrelated crash. Nothing here tests the transport: entity
 * rows come from the replica (which is the cold-offline path anyway) and
 * machine lists are pushed through the hub's own event. Opening the fake is an
 * explicit statement that component fixtures have a live transport; before the
 * exact `hub.connected` reader existed, the coarse initial health label made
 * that same assumption implicitly even though this socket never opened.
 */
export class SilentSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  /** Every socket the runtime opened in this worker, newest last: a second one on a path is a reconnect. */
  static readonly opened: SilentSocket[] = []
  /** The newest socket on one path: `/client` (the hub) or `/feed` (POD-7768). */
  static newest(path: '/client' | '/feed'): SilentSocket | undefined {
    return SilentSocket.opened.filter((socket) => socket.path === path).at(-1)
  }
  /** How many sockets the runtime opened on one path. */
  static count(path: '/client' | '/feed'): number {
    return SilentSocket.opened.filter((socket) => socket.path === path).length
  }
  readonly path: string
  readyState = 0
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null
  /** A test playing the server hears each frame the hub sends. */
  onSend: ((data: string) => void) | null = null
  constructor(url?: string | URL) {
    this.path = url === undefined ? '' : new URL(String(url)).pathname
    SilentSocket.opened.push(this)
    queueMicrotask(() => {
      this.readyState = SilentSocket.OPEN
      this.onopen?.()
    })
  }
  send(data: string): void {
    // THE FEED SOCKET IS SERVED (POD-7768): its hello is welcomed, so the
    // runtime counts it up, as a real server would. It never carries rows here:
    // they come from the replica.
    if (this.path === '/feed' && (JSON.parse(data) as { type?: string }).type === 'hello') {
      queueMicrotask(() =>
        this.recv(JSON.stringify({ type: 'welcome', clientId: 'feed', caps: [], kindTokens: {} })),
      )
    }
    this.onSend?.(data)
  }
  /** Deliver one server frame, as the network would. */
  recv(data: string): void {
    this.onmessage?.({ data })
  }
  close(): void {}
  addEventListener(): void {}
  removeEventListener(): void {}
}

function stubApi(fixture: MobileStoreFixture): MobileTrpc {
  const noop = async () => {}
  return {
    pins: { list: { query: async () => ({ panels: [], worktrees: [], repos: [] }) } },
    tabs: { listOrders: { query: async () => ({}) } },
    settings: { get: { query: async () => ({ sidebar: {} }) }, updatePersonal: { mutate: noop } },
    layout: { get: { query: async () => [] } },
    sessions: {
      transcriptRead: { query: async () => ({ items: [], hasMore: false }) },
      answerAskUserQuestion: { mutate: async () => ({ ok: true }) },
      create: { mutate: async () => ({ sessionId: 'created' }) },
    },
    issues: {
      update: { mutate: noop },
      panelApply: { mutate: async () => ({}) },
      clearNeedsHuman: { mutate: noop },
    },
    repos: { list: { query: async () => [] } },
    ...(fixture.api ?? {}),
  } as unknown as MobileTrpc
}

/**
 * Mount `children` under a live store seeded from `fixture`.
 *
 * Returns testing-library's render result plus the hub-emit helper, so a test
 * can move the world AFTER mount (a machine going offline, a grant revoked)
 * rather than only setting it up.
 */
export async function renderWithMobileStore(children: ReactNode, fixture: MobileStoreFixture = {}) {
  ;(globalThis as { WebSocket?: unknown }).WebSocket = SilentSocket
  // The pool's addressed feed is the production kernel facade. Fixture-only
  // metadata changes enter through its cache/events; no compatibility replica
  // or second runtime is constructed.
  const seededReplica = fixture.replica ? undefined : createMobileTestReplica()
  const replica = fixture.replica ?? seededReplica!
  if (seededReplica) {
    replica.applySnapshot('sessions', (fixture.sessions ?? []) as SessionMeta[])
    if (fixture.sessionUserStates)
      replica.applySnapshot('sessionUserStates', fixture.sessionUserStates)
    if (fixture.machineProjections) replica.applySnapshot('machines', fixture.machineProjections)
    seedIssueFixtures(replica, fixture.issues ?? [], asUserId(fixture.principal ?? 'user:test'))
    if (fixture.issueProjections)
      replica.applySnapshot('issueProjections', fixture.issueProjections)
    if (fixture.issueUserStates) replica.applySnapshot('issueUserStates', fixture.issueUserStates)
    if (fixture.pins) replica.applySnapshot('pins', fixture.pins)
    if (fixture.issueGitStates) replica.applySnapshot('issueGitStates', fixture.issueGitStates)
    if (fixture.repoProjections) replica.applySnapshot('repos', fixture.repoProjections)
    if (fixture.issueDeps) replica.applySnapshot('issueDeps', fixture.issueDeps)
    replica.applySnapshot('messageRecords', fixture.messageRecords ?? [])
    if (fixture.inboxNotices) replica.applySnapshot('inboxNotices', fixture.inboxNotices)
    seedMachineRecords(seededReplica, fixture)
    // This fixture supplies a complete offline bootstrap, including known
    // absence of personal markers. Custom replicas control their own posture.
    seededReplica.finishBootstrap()
  }
  const api = stubApi(fixture)
  let hub: { emit(event: string, ...payload: unknown[]): void } | null = null
  let pool: MobxPool | null = null
  const declared = new WeakSet<MobxPool>()
  let ready = false
  let runtimeHandle: ClientRuntime<MobileTrpc> | undefined
  function PoolReady() {
    pool = useMobilePool()
    if (fixture.fullDevice && pool && !declared.has(pool)) {
      declared.add(pool)
      fullDevice(pool)
    }
    // The host publishes the pool before its lazy screen sources finish attaching.
    // A fixture is ready only when the actual readers and launch facts are present.
    ready = useMobilePoolProjection(readReady, false)
    return null
  }

  function Capture({ inner }: { inner: ReactNode }) {
    // Reaching the hub through the store snapshot, not through a module import:
    // the hub under test must be the one the provider built.
    const store = useClientRuntime<MobileTrpc>()
    runtimeHandle = store
    hub = store.services.connection.hub as unknown as {
      emit(event: string, ...payload: unknown[]): void
    }
    return (
      <>
        {(!fixture.attachRuntime || fixture.fullDevice) && <PoolReady />}
        {inner}
      </>
    )
  }

  const notice =
    fixture.notice == null ? null : { message: fixture.notice, dismiss: () => undefined }
  // Built once: a live shell re-renders its root on every notice, and a fresh
  // router window or replica factory per render would be a different store.
  const routerWindow = createMemoryRouterWindow()
  const principal = asClientPrincipal(asUserId(fixture.principal ?? 'user:test'))
  const createReplicaFn = () => replica

  function Store({ notices, children: inner }: { notices?: NoticeSink; children: ReactNode }) {
    return (
      <StoreProvider
        config={CONFIG}
        api={api}
        onFatalError={() => {}}
        notices={notices}
        principal={principal}
        createReplicaFn={createReplicaFn}
        routerWindow={routerWindow}
        visibility={fixture.visibility}
        screenFocus={fixture.screenFocus}
        attachRuntime={
          fixture.attachRuntime ??
          ((runtime) =>
            attachMobilePool(runtime, (cause) => {
              throw cause
            }))
        }
      >
        {inner}
      </StoreProvider>
    )
  }

  function LiveShellRoot({ inner }: { inner: ReactNode }) {
    const channel = useShellErrorChannel()
    return (
      <Store notices={channel.notices}>
        <MobileShellSurface
          value={{ error: channel.error, notice, eraseLocalData: async () => {} }}
        >
          <Capture inner={inner} />
        </MobileShellSurface>
      </Store>
    )
  }

  const result = render(
    fixture.liveShell ? (
      <LiveShellRoot inner={children} />
    ) : (
      <Store>
        <MobileShellProvider
          value={{
            error:
              fixture.error == null ? null : { message: fixture.error, dismiss: () => undefined },
            notice,
            eraseLocalData: async () => {},
          }}
        >
          <Capture inner={children} />
        </MobileShellProvider>
      </Store>
    ),
  )

  // Let the boot fan-out (pins, tab orders) resolve, then publish each
  // machine's online condition exactly as the live feed would.
  await act(async () => {
    // Component fixtures omit the launch overlay and start after its reveal.
    // Release the app's deferred command and shell attachments through the
    // same signal the launch boundary sends before waiting for their readers.
    markFirstRoute()
    await Promise.resolve()
    await Promise.resolve()
  })
  if (fixture.machines) {
    await act(async () => {
      applyMachineConditions(runtimeHandle, fixture.machines ?? [])
      await Promise.resolve()
    })
  }
  if (!fixture.attachRuntime) {
    await waitFor(
      () => {
        if (!ready) throw new Error('Mobile pool is attaching')
      },
      { timeout: 5000 },
    )
    // What each running agent does arrives on the activity feed, not on its record.
    await act(async () => {
      if (!pool) return
      const reported = liveFixture(pool)
      if ('bindAgentFeed' in replica && typeof replica.bindAgentFeed === 'function')
        replica.bindAgentFeed(reported.live)
      else reportAgents(pool, undefined, fixture.replica)
      for (const id of fixture.linkedMachines ?? []) reported.online(id, true)
    })
    // Paint may ask for cold inputs after source attachment. Settle the production
    // batched loader; custom counter fixtures retain control of their own windows.
    for (let turn = 0; turn < 100; turn++) {
      let loaded = 0
      await act(async () => {
        loaded = pool?.hydrate() ?? 0
      })
      if (loaded === 0) break
      if (turn === 99) throw new Error('Mobile fixture loads did not settle')
    }
  }
  return {
    ...result,
    replica,
    api,
    runtime: runtimeHandle!,
    /** The pool the screens read, for a test that watches a model as a screen would. */
    pool: pool as MobxPool | null,
    emit: (event: string, ...payload: unknown[]) => hub?.emit(event, ...payload),
    /** Machine samples arrive as per-machine LiveStore readings. */
    setHostMetrics(samples: readonly HostMetricsWire[]) {
      runInAction(() => {
        const live = runtimeHandle!.live
        const incoming = new Set(
          samples.map((sample) => String(sample.machineId ?? sample.hostname)),
        )
        for (const id of live.machineMetrics.keys())
          if (!incoming.has(id)) live.applyTopic('machine.metrics', id, undefined)
        for (const sample of samples)
          live.applyTopic(
            'machine.metrics',
            String(sample.machineId ?? sample.hostname),
            knownReading(sample, Date.now()),
          )
      })
    },
    /** Move the machines after mount: their records and live conditions (POD-6644). */
    setMachines(machines: MachineWire[]) {
      seedMachineRecords(replica as ReturnType<typeof createMobileTestReplica>, {
        ...fixture,
        machines,
        repos: undefined,
      })
      applyMachineConditions(runtimeHandle, machines)
    },
    /** Move the repositories after mount: their checkout records (POD-6644). */
    setRepos(repos: GitRepositoryWire[]) {
      seedMachineRecords(replica as ReturnType<typeof createMobileTestReplica>, {
        ...fixture,
        machines: undefined,
        repos,
      })
    },
  }
}

/** The fixture's machines and repositories as their synced records (POD-6644). */
function seedMachineRecords(
  replica: Pick<ReturnType<typeof createMobileTestReplica>, 'applySnapshot'>,
  fixture: Pick<MobileStoreFixture, 'machines' | 'repos' | 'principal' | 'machineProjections'>,
) {
  const records = machineAndRepoRecords({
    userId: fixture.principal ?? 'user:test',
    ...(fixture.machines ? { machines: fixture.machines } : {}),
    ...(fixture.repos ? { repos: fixture.repos } : {}),
  })
  const of = (entity: string) =>
    records.filter((record) => record.entity === entity).map((record) => record.value)
  if (fixture.machines) {
    // A test's machine projections are the machines' records; its listing
    // supplies a record only where it gave none (and always the access rows).
    const projected = new Set((fixture.machineProjections ?? []).map((row) => String(row.id)))
    replica.applySnapshot('machines', [
      ...(fixture.machineProjections ?? []),
      ...(of('machine') as { id: string }[]).filter((row) => !projected.has(String(row.id))),
    ] as never)
    replica.applySnapshot('machineAccess', of('machineAccess') as never)
  }
  if (fixture.repos) replica.applySnapshot('checkouts', of('checkout') as never)
}

/** Each machine's online and presence facts on the runtime's LiveStore. */
function applyMachineConditions(
  runtime: ClientRuntime<MobileTrpc> | undefined,
  machines: readonly MachineWire[],
) {
  if (!runtime) return
  runInAction(() => {
    for (const machine of machines) {
      const { online, lastSeenAt, availability, presenceSource, daemonReadiness } =
        machine as MachineWire & Record<string, unknown>
      runtime.live.applyTopic(
        'machine.condition',
        String(machine.id),
        knownReading(
          {
            online: online === true,
            since: null,
            ...(lastSeenAt !== undefined ? { lastSeenAt } : {}),
            ...(availability !== undefined ? { availability } : {}),
            ...(presenceSource !== undefined ? { presenceSource } : {}),
            ...(daemonReadiness !== undefined ? { daemonReadiness } : {}),
          } as never,
          Date.now(),
        ),
      )
    }
  })
}

function readReady(pool: MobxPool): boolean {
  for (const kind of ['mobileScreenReader', 'mobileSessionReader', 'commandCatalog'] as const) {
    const row = omitGone(pool.row(kind, kind === 'commandCatalog' ? 'catalog' : 'reader'))
    if (!row || typeof row === 'symbol') return false
  }
  return true
}
