/**
 * THE SELF-HOSTED SERVER'S UPDATE ROLLOUT (POD-8160 option c, POD-8408; POD-8190).
 *
 * Server updates, their rollout to the machines and the operations engine that runs them (a
 * server move's included) run only on the single-process self-hosted server. Its installation
 * hands this to the requests it serves (`Context.updateRollout`, from `LiveInstallation`); a
 * process without it (a hosted one) has none, and its update and operation commands refuse with
 * the self-hosted-only answer. It is the only part of a machine process a request names, and it
 * is the installation's, never a workspace's: POD-8168, which runs the self-hosted server's
 * machine role in a child process, takes it.
 *
 * Declared here, outside `live/`, so a file a request reaches names no live file.
 */
import type { MachinesService } from '../machines/service'
import type { OperationsModule } from '../operations'
import type { UpdatesService } from './service'

export interface UpdateRollout {
  /** The fleet's update state, as the daemons report it, and the rollout. */
  readonly updates: UpdatesService
  /** Durable long-running operations (POD-2097): the engine, its timers and its kinds. */
  readonly operations: OperationsModule
  /** A machine's free space for an update, asked of its supervisor over its link. */
  readonly machines: Pick<MachinesService, 'checkUpdateSpace'>
}
