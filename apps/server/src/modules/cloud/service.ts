/**
 * THE CLOUD SERVICE ON THE PLAIN PATH (POD-314; POD-8516): `cloud.capabilities`.
 *
 * CLOUD MACHINES ARE NOT HERE. A cloud machine is a machine of the workspace: its commands
 * (`cloud.createMachine`, `cloud.sleep`, `cloud.wake`, `cloud.delete`) write rows and schedule a
 * background job on `sync.submit` (`machines.ts`, `sync-write.ts`), and the jobs call the control
 * plane (`jobs.ts`). No request waits on the cloud for a machine.
 *
 * `capabilities` answers per workspace, with no call to the control plane: whether a control plane
 * is configured AND the plan names cloud machines (design 5.10), with the plan's sizes.
 */

import type { MachineId } from '@podium/model'
import type { sandboxSetupReport } from '../machines/sandbox-setup-storage'
import type { DeletePreview } from './delete-preview'
import type { CloudMachineService } from './machines'
import type { projectNames, projectLog as readProjectLog } from './project-environment'
import type { CloudSettings } from './settings'

export class CloudService {
  constructor(
    private readonly cloudMachines: Pick<CloudMachineService, 'capabilities'>,
    readonly agentSetup: () => ReturnType<typeof sandboxSetupReport>,
    readonly settings: () => Promise<CloudSettings>,
    /** Null for a machine this caller may not manage, or that is no sandbox any more. */
    readonly deletePreview: (machineId: MachineId) => Promise<DeletePreview | null>,
    readonly projectEnvironment: (
      repoId: string,
    ) => Promise<Awaited<ReturnType<typeof projectNames>> | null>,
    readonly projectLog: (sessionId: string) => ReturnType<typeof readProjectLog>,
  ) {}

  /** Whether this workspace may have cloud machines, and their sizes (POD-8516). */
  async capabilities() {
    return await this.cloudMachines.capabilities()
  }
}
