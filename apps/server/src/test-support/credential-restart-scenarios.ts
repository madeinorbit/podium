/**
 * A RESTART OWED AT A TURN BOUNDARY, HEARD BY TWO MACHINE PROCESSES (POD-7832). A credential's
 * restart asked while a turn ran was ended `in-turn` by its daemon, touching nothing; that ended
 * command is the debt (`restartOwed`, `run-request.ts`), not a set in one process's memory. A
 * link hand-over can leave the old and the new machine process each hearing the turn's end: the
 * session restarts once, one `session.run` restart, the second joining the open one. Run by real
 * Core processes (`credential-restart.core-process.bun.test.ts`).
 */
import { asSessionId, asUserId, type MachineId } from '@podium/model'
import { SESSION_RUN_IN_TURN, type SessionRunCommandBody } from '@podium/protocol/daemon'
import { composedLedgerOf } from '../ledger-composition'
import type { SessionRegistry } from '../live/relay'
import { createMachineCommand } from '../modules/machine-commands'
import { SESSION_RUN_KIND, sessionPartition } from '../modules/sessions/run-command'
import type { EffectOnceScenario } from './effect-once-scenarios'
import { liveSessionRow } from './lifecycle-pass-scenarios'
import { seedSessionRow } from './session-row-seed'

export const RESTART_OWED_SESSION = asSessionId('restart-owed-session')
export const RESTART_OWED_SCENARIO = 'credentials.restart-owed'
/** The restart its daemon ended `in-turn`. */
const IN_TURN_RESTART = 'restart-owed-in-turn'

async function seed(registry: SessionRegistry, machineId: MachineId): Promise<void> {
  const store = registry.sessionStore
  const composition = composedLedgerOf(store)
  if (!composition) throw new Error('the restart fixture needs the writing registry')
  const admin = await store.users.earliestAdmin()
  if (!admin) throw new Error('the restart fixture needs an administrator')
  const owner = asUserId(admin.id)
  await composition.writes.system('boot.reconcile').commit({
    write: async (scope) =>
      await seedSessionRow(
        store,
        scope,
        liveSessionRow(RESTART_OWED_SESSION, machineId, owner, {
          desired: 'running',
          force: false,
          revision: 1,
          observedRevision: 1,
          failure: null,
          byUser: owner,
          byAgent: null,
        }),
      ),
  })
  // Created and ended in one transaction, so no process hands it over: what the daemon's
  // `in-turn` end leaves.
  await store.transact(async () => {
    await createMachineCommand(store, {
      id: IN_TURN_RESTART,
      machineId,
      kind: SESSION_RUN_KIND,
      partition: sessionPartition(RESTART_OWED_SESSION),
      body: {
        sessionId: RESTART_OWED_SESSION,
        wish: { origin: 'request', replace: true },
      } satisfies SessionRunCommandBody,
    })
    const ended = await store.machineCommands.endUnsent(IN_TURN_RESTART, {
      state: 'failed',
      reason: SESSION_RUN_IN_TURN,
      now: Date.now(),
    })
    if (!ended) throw new Error('the in-turn restart was handed over before it ended')
  })
}

/** The session's run commands asked after the in-turn restart. */
async function restartsAsked(registry: SessionRegistry): Promise<number> {
  const all = await registry.sessionStore.machineCommands.ofKindInPartitionWithIdPrefix(
    sessionPartition(RESTART_OWED_SESSION),
    SESSION_RUN_KIND,
    '',
  )
  return all.filter((row) => row.id !== IN_TURN_RESTART).length
}

export const CREDENTIAL_RESTART_SCENARIOS: Readonly<Record<string, EffectOnceScenario>> = {
  [RESTART_OWED_SCENARIO]: {
    seed: async (registry, { machineId }) => await seed(registry, machineId),
    trigger: async (registry) =>
      await registry.live.credentialHealth.onTurnBoundary(RESTART_OWED_SESSION, null),
    count: restartsAsked,
  },
}
