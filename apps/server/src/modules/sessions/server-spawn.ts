/**
 * A SHELL THE SERVER OPENS ITSELF, STARTED FROM ROWS IN ANY PROCESS (POD-8117).
 *
 * A sign-in to an agent program runs the vendor's sign-in in a terminal on the machine. That
 * terminal is started by the end of the attempt's `home.ensure` command, which runs in whichever
 * process ended the command: the machine process that applied the machine's report, an api
 * process, or the background worker. So the start is {@link SessionSpawn.spawn} (POD-8068: the
 * session row, its ref and its first `session.run`, in the caller's transaction) built from the
 * store and its ledger composition alone: no registry, no session object, no daemon link.
 *
 * A scheduled automation (POD-8473) uses the same start. The launch chooses a credential by
 * name from rows. Link checks and any secret delivery belong to the machine's start material.
 */
import type { MachineId, SessionId } from '@podium/model'
import { durableSessionLabel, resolveInstanceId } from '@podium/runtime/instance'
import type { LedgerComposition } from '../../ledger-composition'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionStore } from '../../store'
import { SessionLaunchConfig } from './launch-config'
import { SessionSpawn, type SessionSpawnPorts, type SessionSpawnResult } from './session-start'

type ShellSpawnInput = Omit<Parameters<SessionSpawn['spawn']>[0], 'agentKind' | 'machineId'> & {
  readonly machineId: MachineId
}

export function serverSessionSpawn(
  store: SessionStore,
  ledger: LedgerComposition,
  machineId: MachineId,
  opts: Pick<SessionSpawnPorts, 'ownerMayUseMachine' | 'recordIssueParticipation'> & {
    readonly now?: () => number
    readonly instanceId?: string
  },
): SessionSpawn {
  const instanceId = opts.instanceId ?? resolveInstanceId()
  return new SessionSpawn({
    now: opts.now ?? Date.now,
    store,
    writer: ledger.writes.system('sessions.lifecycle'),
    launchConfig: new SessionLaunchConfig({
      store,
      daemonSupports: () => false,
      daemonLinkKind: async () => undefined,
    }),
    ...(opts.ownerMayUseMachine ? { ownerMayUseMachine: opts.ownerMayUseMachine } : {}),
    ...(opts.recordIssueParticipation
      ? { recordIssueParticipation: opts.recordIssueParticipation }
      : {}),
    durableLabelFor: (sessionId: SessionId) => durableSessionLabel(sessionId, instanceId),
    defaultMachine: async () => machineId,
    machineName: async (machineId) =>
      (await store.machines.getMachine(machineId))?.name ?? machineId,
  })
}

/**
 * Start a shell on `input.machineId` from rows, in the caller's transaction: its row and its first
 * `session.run`. Throws the spawn's refusals (a missing owner, a refused command) as the spawn
 * does; the caller decides what a refusal means for its flow.
 */
export async function spawnServerShell(
  store: SessionStore,
  ledger: LedgerComposition,
  input: ShellSpawnInput,
  opts: { readonly now?: () => number; readonly instanceId?: string } = {},
): Promise<SessionSpawnResult> {
  const spawner = serverSessionSpawn(store, ledger, input.machineId, opts)
  // The server's own write, also when a plain command's work (a sign-in's cancel) ended the
  // command whose end opens it.
  return await asSystemWrite(
    async () => await spawner.spawn({ ...input, agentKind: 'shell', machineId: input.machineId }),
  )
}
