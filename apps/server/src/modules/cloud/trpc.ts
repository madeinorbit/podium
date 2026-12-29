/** The cloud capabilities query. Machine commands are on `sync.submit` (POD-8516). */
import { derivedFamilyProcedures, type FamilyProcedures } from '../derived-family'
import { memberMayManageMachine } from '../machine-queries/stored-access'
import { sandboxSetupReport } from '../machines/sandbox-setup-storage'
import { deletePreview } from './delete-preview'
import { projectLog, projectNames } from './project-environment'
import { CLOUD_QUERIES } from './queries'
import { CloudService } from './service'

export type CloudProcedures = FamilyProcedures<Record<never, never>, typeof CLOUD_QUERIES>

export const cloudFamilyProcedures = (): CloudProcedures =>
  derivedFamilyProcedures({
    family: 'cloud',
    service: (state) =>
      new CloudService(
        state.services.cloudMachines,
        async () =>
          state.principal?.kind === 'user'
            ? sandboxSetupReport(state.store, state.caller.userId)
            : null,
        () =>
          state.services.cloudSettings(
            state.principal?.kind === 'user' ? state.caller.userId : undefined,
          ),
        async (machineId) =>
          state.principal?.kind === 'user' &&
          (await memberMayManageMachine(state.store, state.caller.userId, machineId))
            ? await deletePreview(state.store, state.services.machineQueries, machineId)
            : null,
        async (repoId) =>
          state.principal?.kind === 'user'
            ? projectNames(state.store, repoId, state.caller.userId)
            : null,
        async (id) =>
          state.principal?.kind === 'user'
            ? projectLog(state.store, state.caller.userId, id)
            : null,
      ),
    queries: CLOUD_QUERIES,
  })
