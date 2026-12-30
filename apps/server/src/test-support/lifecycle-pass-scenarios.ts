/**
 * The lifecycle controller's passes in two machine processes (POD-7832): what a link hand-over
 * can leave, the old and the new machine process each running a pass of one session. Run by real
 * Core processes (`lifecycle-pass.core-process.bun.test.ts`).
 */
import { asSessionId, asUserId, type MachineId, type SessionId, type UserId } from '@podium/model'
import { composedLedgerOf } from '../ledger-composition'
import type { SessionRegistry } from '../live/relay'
import type { SessionRow } from '../store'
import type { EffectOnceScenario } from './effect-once-scenarios'
import { seedSessionRow } from './session-row-seed'

export const LIFECYCLE_PASS_SESSION = asSessionId('lifecycle-pass-session')
export const LIFECYCLE_PASS_SCENARIO = 'sessions.lifecycle-pass'
export const LIFECYCLE_STALE_SCENARIO = 'sessions.lifecycle-stale-pass'

/** What a stale pass's actions answered, and what they left on the row. */
export interface StalePassAnswer {
  readonly stop: { readonly ok: boolean; readonly moved?: true }
  readonly run: { readonly ok: boolean; readonly moved?: true }
  readonly status: string | undefined
  readonly parksBefore: number
  readonly parksAfter: number
  readonly runs: number
}

const writerOf = (registry: SessionRegistry) => {
  const composition = composedLedgerOf(registry.sessionStore)
  if (!composition) throw new Error('the lifecycle pass fixture needs the writing registry')
  return composition.writes.system('boot.reconcile')
}

const ownerOf = async (registry: SessionRegistry): Promise<UserId> => {
  const owner = await registry.sessionStore.users.earliestAdmin()
  if (!owner) throw new Error('the lifecycle pass fixture needs an administrator')
  return asUserId(owner.id)
}

const parks = async (registry: SessionRegistry): Promise<number> =>
  (
    await registry.sessionStore.machineCommands.openAllOfKindInPartition(
      `session:${LIFECYCLE_PASS_SESSION}`,
      'session.park',
    )
  ).length

const runs = async (registry: SessionRegistry): Promise<number> =>
  (
    await registry.sessionStore.machineCommands.openAllOfKindInPartition(
      `session:${LIFECYCLE_PASS_SESSION}`,
      'session.run',
    )
  ).length

/** A live session row on `machineId`, with a resume reference and the lifecycle given. */
export function liveSessionRow(
  id: SessionId,
  machineId: MachineId,
  owner: UserId,
  lifecycle: NonNullable<SessionRow['lifecycle']>,
): SessionRow {
  return {
    id,
    ownerUserId: owner,
    agentKind: 'claude-code',
    cwd: '/core-test',
    title: 'Core test session',
    name: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: 'claude-session',
    resumeValue: `${id}-resume`,
    status: 'live',
    exitCode: null,
    durableLabel: `podium-${id}`,
    createdAt: '2026-12-01T00:00:00.000Z',
    finalActivityAt: '2026-12-01T00:00:00.000Z',
    lastResumedAt: null,
    archived: false,
    workState: null,
    machineId,
    lifecycle,
  }
}

export const LIFECYCLE_PASS_SCENARIOS: Readonly<Record<string, EffectOnceScenario>> = {
  /**
   * A stop wish pending at revision 2; both processes run the session's pass at once. The stop
   * acts once: one row write, one park.
   */
  [LIFECYCLE_PASS_SCENARIO]: {
    seed: async (registry, { machineId }) => {
      const owner = await ownerOf(registry)
      await writerOf(registry).commit({
        write: async (scope) =>
          await seedSessionRow(
            registry.sessionStore,
            scope,
            liveSessionRow(LIFECYCLE_PASS_SESSION, machineId, owner, {
              desired: 'stopped',
              force: false,
              revision: 2,
              observedRevision: 1,
              failure: null,
              byUser: owner,
              byAgent: null,
            }),
          ),
      })
    },
    trigger: async (registry) =>
      await registry.live.sessionLifecycleController.reconcile(LIFECYCLE_PASS_SESSION),
    count: parks,
  },
  /**
   * A PASS THAT READ AN OLDER ROW (the old machine process during a hand-over): a newer wish,
   * `running` at revision 3, was met and acknowledged; the stale pass of revision 2 then stops
   * and asks for a run. Neither may write anything.
   */
  [LIFECYCLE_STALE_SCENARIO]: {
    seed: async () => {},
    trigger: async (registry): Promise<StalePassAnswer> => {
      const store = registry.sessionStore
      const row = await store.sessions.getSession(LIFECYCLE_PASS_SESSION)
      if (!row?.machineId) throw new Error('the stale pass needs the seeded session')
      const owner = await ownerOf(registry)
      await writerOf(registry).commit({
        write: async (scope) =>
          await seedSessionRow(
            store,
            scope,
            liveSessionRow(LIFECYCLE_PASS_SESSION, row.machineId as MachineId, owner, {
              desired: 'running',
              force: false,
              revision: 3,
              observedRevision: 3,
              failure: null,
              byUser: owner,
              byAgent: null,
            }),
          ),
      })
      const parksBefore = await parks(registry)
      const lifecycle = registry.live.issueSessionLifecycle
      const stop = await lifecycle.stopSession({
        sessionId: LIFECYCLE_PASS_SESSION,
        atRevision: 2,
      })
      const run = await lifecycle.resurrectSession({
        sessionId: LIFECYCLE_PASS_SESSION,
        origin: 'desired-state',
        revision: 2,
        onBehalfOf: owner,
        whenNotParked: 'run',
      })
      return {
        stop: { ok: stop.ok, ...(stop.moved ? { moved: true as const } : {}) },
        run: { ok: run.ok, ...(run.moved ? { moved: true as const } : {}) },
        status: (await store.sessions.getSession(LIFECYCLE_PASS_SESSION))?.status,
        parksBefore,
        parksAfter: await parks(registry),
        runs: await runs(registry),
      }
    },
    count: parks,
  },
}
