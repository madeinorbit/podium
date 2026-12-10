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
  actorUser,
  asMachineId,
  asSessionId,
  asUserId,
  type MachineId,
  type SessionId,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { SavedReadings } from '../modules/live-readings'
import { LinkRows } from '../modules/machine-queries/link-rows'
import type { SessionRegistry } from '../relay'
import { seedSessionRow } from './session-row-seed'

export type CoreSavedReadingsOp =
  /** A running session of `machineId`, as a row. */
  | { op: 'session'; sessionId: string; machineId: string }
  /** Save a value as `machineId` observed it, then name it to every process. */
  | { op: 'save'; sessionId: string; machineId: string; busy: boolean; observedAt: string }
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

export interface CoreSavedReadingFrame {
  readonly sessionId: string
  readonly state: string | undefined
  readonly observedAt: string | undefined
  readonly busy: boolean | undefined
  /** This process's clock when the frame went out, epoch ms. */
  readonly at: number
}

export function coreTestSavedReadings(registry: SessionRegistry) {
  const store = registry.sessionStore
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
      linkedHere: (machineId) => registry.modules.machines.hasDaemon(machineId),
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
  return async (op: CoreSavedReadingsOp): Promise<unknown> => {
    switch (op.op) {
      case 'session': {
        const owner = asUserId((await store.users.earliestAdmin())?.id ?? 'user-test-owner')
        await seedSessionRow(store, fixtureWriteScope(), {
          id: asSessionId(op.sessionId),
          ownerUserId: owner,
          agentKind: 'shell',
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
          lastActiveAt: new Date().toISOString(),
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
          },
          op.observedAt,
          asMachineId(op.machineId) as MachineId,
        )
        const announcedAt = Date.now()
        if (saved) await readings.changed('session.activity', op.sessionId)
        return { saved, announcedAt }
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
      case 'read':
        return (
          (await readings.readSavedReading('session.activity', op.sessionId as SessionId)) ?? null
        )
    }
  }
}
