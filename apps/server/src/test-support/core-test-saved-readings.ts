/**
 * Saved readings across real Core processes (POD-8050, acceptance 12). Each Core builds the
 * saved-readings module over its own store connection and the workspace wake-up its store
 * uses, as the registry does, with a publish that records the frames a watcher there would be
 * sent. A test saves a value through one process and reads it, or watches it, through another.
 *
 * Which machines are linked is answered as the registry answers it: the machine's
 * `machine_links` row (POD-8030), read with the value, unless it names this process, whose own
 * daemon links decide (none is linked to a test Core). The `link` and `unlink` ops write and
 * delete this process's row through the link holder's own `LinkRows`, which announce it on the
 * `machine-link` wake-up, as a daemon's attach and detach do.
 */
import { randomUUID } from 'node:crypto'
import {
  type AgentState,
  actorUser,
  asMachineId,
  asSessionId,
  asUserId,
  type MachineId,
  type SessionId,
  savedOfAgentState,
} from '@podium/model'
import { type ActivityFeedServerMessage, SubscriptionRegistry } from '@podium/protocol'
import { fixtureWriteScope } from '@podium/sync/testing'
import { ActivityFeed, type ActivityFeedInputs } from '../gateway/activity-feed'
import { activityFeedSources } from '../gateway/activity-feed-sources'
import type { ClientConn } from '../gateway/client-registry'
import { SavedReadings } from '../modules/live-readings'
import { LinkRows } from '../modules/machine-queries/link-rows'
import { readSessionContextUse } from '../modules/sessions/context-reads'
import { SessionFactsReader } from '../modules/sessions/facts'
import { SessionReadToolkit, type SessionReadToolkitDeps } from '../modules/sessions/read-toolkit'
import { SessionRecords, subjectMeta } from '../modules/sessions/records'
import type { SessionStore } from '../store'
import { probeStatements, type StatementProbeHolder } from '../store/executor/statement-probe'
import { seedSessionRow } from './session-row-seed'

export type CoreSavedReadingsOp =
  /** A running session of `machineId`, as a row. */
  | { op: 'session'; sessionId: string; machineId: string; agentKind?: 'shell' | 'claude-code' }
  /**
   * Save a value as `machineId` observed it, then name it to every process (`announce: false`:
   * the signal is lost, as when the transport drops it).
   */
  | {
      op: 'save'
      sessionId: string
      machineId: string
      busy: boolean
      observedAt: string
      activityAt?: string
      announce?: boolean
    }
  | {
      op: 'saveAgent'
      sessionId: string
      machineId: string
      state: AgentState
      observedAt: string
      announce?: boolean
    }
  /** The actual running-set SQL for a plan check against this cluster's database. */
  | { op: 'feedQueries' }
  /** Subscribe one connection of this process to the activity feed (POD-8049); its snapshot. */
  | { op: 'feed' }
  /** The activity feed frames this process's connection was sent, with the time of each. */
  | { op: 'feedFrames' }
  /** The `saved-reading` transport reconnected here: the listener hears undefined, as it does. */
  | { op: 'feedReconnect' }
  /** Hold the key, as a subscriber's first hold does, and answer its snapshot. */
  | { op: 'watch'; sessionId: string }
  /** The frames this process's watchers were sent, with the time each was sent. */
  | { op: 'frames' }
  /** This process takes the machine's link row, as a daemon's attach here writes it. */
  | { op: 'link'; machineId: string }
  /** This process's link to the machine ended: its row goes. */
  | { op: 'unlink'; machineId: string }
  /** One reader's answer, as server code reads it. */
  | { op: 'read'; sessionId: string }
  | { op: 'context'; sessionId: string }

export interface CoreSavedReadingFrame {
  readonly sessionId: string
  readonly state: string | undefined
  readonly observedAt: string | undefined
  readonly busy: boolean | undefined
  /** This process's clock when the frame went out, epoch ms. */
  readonly at: number
}

export interface CoreFeedFrame {
  readonly frame: ActivityFeedServerMessage
  /** This process's clock when the frame went out, epoch ms. */
  readonly at: number
}

export function coreTestSavedReadings(
  store: SessionStore,
  linked: (machineId: MachineId) => boolean,
) {
  const frames: CoreSavedReadingFrame[] = []
  const holder = `core-test-${randomUUID()}`
  const linkedHere = new Set<MachineId>()
  const linkRows = new LinkRows({
    links: store.machineLinks,
    holder,
    address: () => `unix:/core-test/${holder}.sock`,
    linked: (machineId) => linkedHere.has(machineId),
    written: (machineIds) =>
      store.database.wakeUps.publishMachineLinks(store.workspaceId, machineIds),
  })
  const settled = async () => {
    while (linkRows.pending > 0) await new Promise((resolve) => setTimeout(resolve, 1))
  }
  const readings = new SavedReadings({
    repository: store.savedReadings,
    links: {
      linkedHere: linked,
      holder,
    },
    publish: (_topic, sessionId, value) =>
      frames.push({
        sessionId,
        state: value?.state,
        observedAt: value?.observedAt,
        busy: (value?.payload as { busy?: boolean } | undefined)?.busy,
        at: Date.now(),
      }),
    signal: {
      announce: (names) => store.database.wakeUps.publishSavedReadings(store.workspaceId, names),
      listen: (listener) =>
        store.database.wakeUps.subscribeSavedReadings(store.workspaceId, listener),
      listenLinks: (listener) =>
        store.database.wakeUps.subscribeMachineLinks(store.workspaceId, (ids) =>
          listener(ids?.map(asMachineId)),
        ),
    },
  })
  const producer = readings.producer('session.activity')
  // The activity feed, as the relay builds it, over this process's store and wake-ups; one
  // connection that may see every session.
  const feedFrames: CoreFeedFrame[] = []
  const conn = {
    id: `core-feed-${holder}`,
    principal: { kind: 'user', user: 'core-test-viewer', role: 'admin' },
  } as unknown as ClientConn
  let feedInputs: ActivityFeedInputs | undefined
  const listen = activityFeedSources(store)
  const feed = new ActivityFeed({
    subscriptions: new SubscriptionRegistry(),
    clients: {
      get: (id) => (id === conn.id ? conn : undefined),
      deliver: (_conn, msg) => {
        feedFrames.push({ frame: msg as ActivityFeedServerMessage, at: Date.now() })
      },
      deliverStream: (_id, msg) => {
        feedFrames.push({ frame: msg as ActivityFeedServerMessage, at: Date.now() })
        return true
      },
    },
    read: async (sessionIds) => await readings.readRunningActivity(sessionIds),
    prepareVisibility: async () => () => true,
    listen: (inputs) => {
      feedInputs = inputs
      return listen(inputs)
    },
  })
  return async (op: CoreSavedReadingsOp): Promise<unknown> => {
    switch (op.op) {
      case 'context': {
        const id = asSessionId(op.sessionId)
        const records = new SessionRecords({ store, sessions: new Map() })
        const facts = new SessionFactsReader(new Map(), records, readings)
        const context = await readSessionContextUse(readings, id)
        const metadata = async () =>
          [...(await records.resolve([id], 'facts.byIds')).values()].map(subjectMeta)
        const toolkit = new SessionReadToolkit({
          readSessionFactsByIds: (ids: readonly SessionId[]) => facts.readByIds(ids),
          readSessionFactsByIdPrefix: (prefix: string) => facts.readByIdPrefix(prefix),
          readSessionFactsSpawnedBy: (ids: readonly SessionId[]) => facts.readChildren(ids),
          sessionById: async () => (await metadata())[0],
          connectedMachines: async () => {
            const machineId = (await metadata())[0]?.machineId
            return new Set(context?.state === 'live' && machineId ? [machineId] : [])
          },
          machineName: async () => 'Test machine',
          liveBusy: async () => new Set(),
          readRepo: async () => ({ ok: false, output: '' }),
          sessionRefs: async () => new Map(),
          issues: { reports: { issueForCwd: async () => null } },
          messages: { deliveredUnacked: async () => [] },
          events: { appendEvent: async () => 1 },
          now: () => new Date().toISOString(),
        } as unknown as SessionReadToolkitDeps)
        return {
          reading: context ?? null,
          facts: await facts.readByIds([id]),
          status: await toolkit.status(id, 'operator'),
        }
      }
      case 'session': {
        const owner = asUserId((await store.users.earliestAdmin())?.id ?? 'user-test-owner')
        await seedSessionRow(store, fixtureWriteScope(), {
          id: asSessionId(op.sessionId),
          ownerUserId: owner,
          agentKind: op.agentKind ?? 'shell',
          cwd: '/w',
          title: op.sessionId,
          name: null,
          originKind: 'spawn',
          conversationId: null,
          resumeKind: null,
          resumeValue: null,
          status: 'live',
          exitCode: null,
          durableLabel: `podium-${op.sessionId}`,
          createdAt: new Date().toISOString(),
          finalActivityAt: new Date().toISOString(),
          lastResumedAt: null,
          archived: false,
          workState: null,
          machineId: asMachineId(op.machineId),
          createdBy: { actor: actorUser(owner), onBehalfOf: owner },
        })
        return null
      }
      case 'save': {
        const saved = await readings.saveReading(
          'session.activity',
          op.sessionId,
          {
            busy: op.busy,
            active: true,
            lastInputAt: op.observedAt,
            lastHumanInputAt: null,
            lastOutputAt: null,
            activityAt: op.activityAt ?? null,
            submittedAt: null,
            personSubmittedAt: null,
          },
          op.observedAt,
          asMachineId(op.machineId) as MachineId,
        )
        const announcedAt = Date.now()
        if (saved && op.announce !== false) await readings.changed('session.activity', op.sessionId)
        return { saved, announcedAt }
      }
      case 'saveAgent': {
        const saved = await readings.saveReading(
          'session.agentState',
          op.sessionId,
          savedOfAgentState(op.state, op.observedAt),
          op.observedAt,
          asMachineId(op.machineId),
        )
        const announcedAt = Date.now()
        if (saved && op.announce !== false)
          await readings.changed('session.agentState', op.sessionId)
        return { saved, announcedAt }
      }
      case 'feedQueries': {
        const queries: string[] = []
        const detach = probeStatements(store as unknown as StatementProbeHolder, ({ sql }) =>
          queries.push(sql),
        )
        try {
          await readings.readRunningActivity()
          return queries
        } finally {
          detach()
        }
      }
      case 'watch': {
        producer.start(op.sessionId)
        const snapshot = (await producer.snapshot(op.sessionId)) as
          | { state: string; observedAt: string; payload: { busy: boolean } }
          | undefined
        return snapshot === undefined
          ? null
          : { state: snapshot.state, observedAt: snapshot.observedAt, busy: snapshot.payload.busy }
      }
      case 'frames':
        return frames
      case 'link': {
        linkedHere.add(asMachineId(op.machineId))
        linkRows.attached(asMachineId(op.machineId))
        await settled()
        return { announcedAt: Date.now() }
      }
      case 'unlink': {
        linkedHere.delete(asMachineId(op.machineId))
        linkRows.ended(asMachineId(op.machineId))
        await settled()
        return { announcedAt: Date.now() }
      }
      case 'feed':
        await feed.route(conn, { type: 'activityFeedSubscribe' })
        return feedFrames.at(-1)?.frame ?? null
      case 'feedFrames':
        return feedFrames
      case 'feedReconnect':
        feedInputs?.activityChanged(undefined)
        return { announcedAt: Date.now() }
      case 'read':
        return (
          (await readings.readSavedReading('session.activity', op.sessionId as SessionId)) ?? null
        )
    }
  }
}
