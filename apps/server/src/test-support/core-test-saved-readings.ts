/**
 * Saved readings across real Core processes (POD-8050, acceptance 12). Each Core builds the
 * saved-readings module over its own store connection and the workspace wake-up its store
 * uses, as the registry does, with a publish that records the frames a watcher there would be
 * sent. A test saves a value through one process and reads it, or watches it, through another.
 *
 * Which machines are linked is answered from this process's daemon links, as the registry
 * answers it until POD-8030's `machine_links` row lands: no daemon is linked to a test Core.
 */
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
import type { SessionRegistry } from '../relay'

export type CoreSavedReadingsOp =
  /** A running session of `machineId`, as a row. */
  | { op: 'session'; sessionId: string; machineId: string }
  /** Save a value as `machineId` observed it, then name it to every process. */
  | { op: 'save'; sessionId: string; machineId: string; busy: boolean; observedAt: string }
  /** Hold the key, as a subscriber's first hold does, and answer its snapshot. */
  | { op: 'watch'; sessionId: string }
  /** The frames this process's watchers were sent, with the time each was sent. */
  | { op: 'frames' }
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
  const readings = new SavedReadings({
    repository: store.savedReadings,
    links: {
      linked: async (machineIds) =>
        new Set(machineIds.filter((id) => registry.modules.machines.hasDaemon(id))),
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
    },
  })
  const producer = readings.producer('session.activity')
  return async (op: CoreSavedReadingsOp): Promise<unknown> => {
    switch (op.op) {
      case 'session': {
        const owner = asUserId((await store.users.earliestAdmin())?.id ?? 'user-test-owner')
        await store.sessions.upsertSession(fixtureWriteScope(), {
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
      case 'read':
        return (
          (await readings.readSavedReading('session.activity', op.sessionId as SessionId)) ?? null
        )
    }
  }
}
