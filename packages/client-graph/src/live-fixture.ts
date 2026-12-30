/**
 * TESTS AND HARNESSES ONLY: a LiveStore bound to a pool, with setters for its
 * readings (POD-5798). Production readings come from the live feed; a fixture
 * writes them directly, through the same `applyTopic` the feed uses.
 */
import { type FedSession, fixtureFeedEntry } from '@podium/client-core/demo'
import {
  type ConnectionCondition,
  knownReading,
  LiveStore,
  lastValue,
  type OutboxCondition,
  unknownReading,
} from '@podium/client-core/live'
import type { Replica } from '@podium/client-core/replica'
import type { HostMetricsWire, MachineFacts } from '@podium/model'
import type {
  AccountQuotaPayload,
  AccountUsagePayload,
  ActivityFeedEntry,
  MachineConditionPayload,
  SessionActivityPayload,
  SessionConditionPayload,
  SessionTerminalStatePayload,
} from '@podium/protocol'
import { SideSet } from '@podium/sync/side-state'
import { autorun, compareStructural, observable, observe, runInAction } from 'mobx'
import type { HeaderRecord } from './header-schema'
import type { MobxPool } from './pool'

export interface LiveFixture {
  readonly live: LiveStore
  /** A machine's host sample (undefined: no reading). */
  metric(machineId: string, sample: HostMetricsWire | undefined): void
  /** A machine's online condition (undefined: unknown). */
  online(machineId: string, online: boolean | undefined, since?: string | null): void
  /** A machine's whole condition: online and its presence facts (undefined: unknown). */
  condition(machineId: string, value: MachineConditionPayload | undefined): void
  quota(value: AccountQuotaPayload | undefined): void
  /** This account's usage (null: the server answered without usage; undefined: unknown). */
  usage(value: AccountUsagePayload | undefined): void
  outbox(next: OutboxCondition): void
  connection(next: ConnectionCondition): void
  /** A session's condition: gated requests, context use (undefined: unknown). */
  sessionCondition(sessionId: string, value: SessionConditionPayload | undefined): void
  /**
   * A session's saved terminal activity (POD-8050): live, or `lastKnown` with its observation time
   * (`at`, epoch ms) while its machine is offline; undefined: never observed.
   */
  sessionActivity(
    sessionId: string,
    value: SessionActivityPayload | undefined,
    options?: { lastKnown?: boolean; at?: number },
  ): void
  /** A session's terminal state: controller, size, exit (undefined: unknown). */
  sessionTerminalState(sessionId: string, value: SessionTerminalStatePayload | undefined): void
  /**
   * The connection was declared lost: the hub marks every held topic unknown
   * (POD-6945), and each reading follows, keeping its last value.
   */
  lost(since: number): void
}

export function liveFixture(pool: MobxPool, now: () => number = () => Date.now()): LiveFixture {
  const live = pool.live ?? new LiveStore({ now })
  if (!pool.live) pool.bindLive(live)
  return {
    live,
    metric: (machineId, sample) =>
      runInAction(() =>
        live.applyTopic(
          'machine.metrics',
          machineId,
          sample ? knownReading(sample, now()) : undefined,
        ),
      ),
    online: (machineId, online, since = null) =>
      runInAction(() =>
        live.applyTopic(
          'machine.condition',
          machineId,
          online === undefined ? unknownReading(now()) : knownReading({ online, since }, now()),
        ),
      ),
    condition: (machineId, value) =>
      runInAction(() =>
        live.applyTopic(
          'machine.condition',
          machineId,
          value === undefined ? unknownReading(now()) : knownReading(value, now()),
        ),
      ),
    quota: (value) => {
      if (!value) return
      runInAction(() =>
        pool.apply({
          type: 'update',
          rows: value.machines.map((machine) => ({
            kind: 'machine' as const,
            id: machine.machineId,
            value: {
              id: machine.machineId,
              name: machine.machineName,
              loggedOutHarnesses: [],
              use: 'granted',
              machineQuota: machine,
            },
          })),
        }),
      )
    },
    usage: (value) =>
      runInAction(() =>
        live.applyTopic(
          'account.usage',
          'me',
          value === undefined ? unknownReading(now()) : knownReading(value, now()),
        ),
      ),
    outbox: (next) => live.setOutbox(next),
    connection: (next) => live.setConnection(next),
    sessionCondition: (sessionId, value) =>
      runInAction(() =>
        live.applyTopic(
          'session.condition',
          sessionId,
          value === undefined ? unknownReading(now()) : knownReading(value, now()),
        ),
      ),
    sessionActivity: (sessionId, value, options = {}) =>
      runInAction(() => {
        const entry = live.sessionActivityFeed.get(sessionId)
        // The server says it on the feed too, for a session that has an entry there.
        if (value && !options.lastKnown && entry?.known) {
          const { activityAt, busy } = value
          live.applyActivityFeed([
            {
              kind: 'update',
              changed: [{ ...entry.value, id: sessionId, live: true, activityAt, busy }],
              removed: [],
            },
          ])
        }
        live.applyTopic(
          'session.activity',
          sessionId,
          value === undefined
            ? unknownReading(now())
            : options.lastKnown
              ? unknownReading(now(), value, options.at)
              : knownReading(value, now()),
        )
      }),
    sessionTerminalState: (sessionId, value) =>
      runInAction(() =>
        live.applyTopic(
          'session.terminalState',
          sessionId,
          value === undefined ? unknownReading(now()) : knownReading(value, now()),
        ),
      ),
    lost: (since) =>
      runInAction(() => {
        // Unknown without a last value of its own: the store carries the held one.
        const stale = unknownReading(since)
        for (const id of [...live.machineConditions.keys()])
          live.applyTopic('machine.condition', id, stale)
        for (const id of [...live.machineMetrics.keys()])
          live.applyTopic('machine.metrics', id, stale)
        for (const id of [...live.sessionConditions.keys()])
          live.applyTopic('session.condition', id, stale)
        for (const id of [...live.sessionTerminalStates.keys()])
          live.applyTopic('session.terminalState', id, stale)
        for (const id of [...live.readingsOf('session.activity').keys()])
          live.applyTopic('session.activity', id, stale)
        live.applyTopic('account.usage', 'me', stale)
      }),
  }
}

/** The stored records of a fixture's sessions, and their changes. */
type AgentRecords = Partial<Pick<Replica, 'row' | 'subscribeAddressedBatch'>>

/**
 * TESTS AND HARNESSES ONLY (POD-9450): the machines report what the agents of the pool's running
 * sessions do. A fixture says it on each session's row, in the record's place; a real server sends
 * it on the activity feed, which this does, now and after every row that changes. Without it a
 * running session of a fixture reads Unknown, as it does before the feed answers. A fixture that
 * feeds a replica passes it: the pool's row does not carry a running agent's state, nor moves
 * with it. Attach before installing the rows. A fixture that has already installed them
 * passes the IDs of its running sessions so no read has to enumerate the pool.
 */
export function reportAgents(
  pool: MobxPool,
  now?: () => number,
  replica?: AgentRecords,
  initial?: Iterable<string>,
): LiveFixture {
  const fixture = liveFixture(pool, now)
  const { live } = fixture
  const rows = pool.tables.session
  const moved = new SideSet<string>('reportAgents.moved', initial)
  const batch = observable.box(0)
  observe(rows, (change) => {
    moved.add(change.name)
    batch.set(batch.get() + 1)
  })
  replica?.subscribeAddressedBatch?.((change) => {
    // Replacement rows arrive through the observable table above. A record-only
    // change on an existing agent can bypass that table, so follow its address.
    if (change.type !== 'update') return
    for (const row of change.rows) if (row.kind === 'sessions') moved.add(row.id)
    if (moved.size) runInAction(() => batch.set(batch.get() + 1))
  })
  const report = () => {
    const changed: ActivityFeedEntry[] = []
    const removed: string[] = []
    for (const id of moved) {
      const row = (rows.has(id) ? (replica?.row?.('sessions', id) ?? rows.get(id)) : undefined) as
        | FedSession
        | undefined
      // A row the pool let go of says nothing: its agent runs on.
      if (!row) continue
      const held = lastValue(live.sessionActivityFeed.get(id))
      const entry = fixtureFeedEntry({ ...row, sessionId: id })
      if (!entry) {
        if (held) removed.push(id)
      } else if (
        !held ||
        !compareStructural(held.agent, entry.agent) ||
        (row.activityAt !== undefined && entry.activityAt !== held.activityAt)
      )
        changed.push({
          ...entry,
          ...held,
          activityAt: entry.activityAt ?? held?.activityAt ?? null,
          agent: entry.agent,
        })
    }
    moved.clear()
    if (changed.length + removed.length > 0)
      live.applyActivityFeed([{ kind: 'update', changed, removed }])
  }
  // After the action that moved the rows, as a frame of the feed would come.
  autorun(() => {
    batch.get()
    runInAction(report)
  })
  return fixture
}

/**
 * TESTS ONLY: seed machines given in the shape a test writes them (a listing
 * with `online` and presence facts) as the app now receives them (POD-6644):
 * a record row the pool holds (the machine joined with my access row; `use`
 * defaults to granted, so it is in my fleet) and the live condition beside it.
 * Answers the rows, for a fixture that installs them itself.
 */
export function seedFixtureMachines(
  pool: MobxPool,
  machines: readonly (MachineFacts & { linkKind?: MachineConditionPayload['linkKind'] })[],
): HeaderRecord<'machine'>[] {
  const live = liveFixture(pool)
  return machines.map((machine) => {
    const {
      online,
      lastSeenAt,
      presenceSource,
      availability,
      daemonReadiness,
      linkKind,
      serverMoveEligibility: _eligibility,
      ...record
    } = machine
    live.condition(String(machine.id), {
      online,
      since: null,
      ...(lastSeenAt !== undefined ? { lastSeenAt } : {}),
      ...(presenceSource !== undefined ? { presenceSource } : {}),
      ...(availability !== undefined ? { availability } : {}),
      ...(daemonReadiness !== undefined ? { daemonReadiness } : {}),
      ...(linkKind !== undefined ? { linkKind } : {}),
    } as MachineConditionPayload)
    return {
      kind: 'machine' as const,
      id: String(machine.id),
      value: { loggedOutHarnesses: [], use: 'granted' as const, ...record },
    }
  })
}
