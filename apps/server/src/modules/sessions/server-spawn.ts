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
 * Only a SHELL is started here. A shell gets no credential, no driver and no model (the launch
 * config answers so before it reads anything else), so the launch config's daemon ports are
 * never asked; they refuse loudly if a caller ever passes another harness.
 */
import { asMachineId, type MachineId, type SessionId } from '@podium/model'
import { durableSessionLabel, resolveInstanceId } from '@podium/runtime/instance'
import type { LedgerComposition } from '../../ledger-composition'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionStore } from '../../store'
import { SessionLaunchConfig } from './launch-config'
import { SessionSpawn, type SessionSpawnResult } from './session-start'

type ShellSpawnInput = Omit<Parameters<SessionSpawn['spawn']>[0], 'agentKind' | 'machineId'> & {
  readonly machineId: MachineId
}

const NO_DAEMON_LINK = (): never => {
  throw new Error('a shell the server opens from rows reads no daemon link')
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
  const instanceId = opts.instanceId ?? resolveInstanceId()
  const spawner = new SessionSpawn({
    now: opts.now ?? Date.now,
    store,
    writer: ledger.writes.system('sessions.lifecycle'),
    launchConfig: new SessionLaunchConfig({
      store,
      daemonSupports: NO_DAEMON_LINK,
      daemonLinkKind: NO_DAEMON_LINK,
    }),
    durableLabelFor: (sessionId: SessionId) => durableSessionLabel(sessionId, instanceId),
    defaultMachine: async () => asMachineId(input.machineId),
    machineName: async (machineId) =>
      (await store.machines.getMachine(machineId))?.name ?? machineId,
  })
  // The server's own write, also when a plain command's work (a sign-in's cancel) ended the
  // command whose end opens it.
  return await asSystemWrite(
    async () => await spawner.spawn({ ...input, agentKind: 'shell', machineId: input.machineId }),
  )
}
