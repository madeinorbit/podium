/** The cloud capabilities query. Machine commands are on `sync.submit` (POD-8516). */
import { derivedFamilyProcedures, type FamilyProcedures } from '../derived-family'
import { CLOUD_QUERIES } from './queries'
import { CloudService } from './service'

export type CloudProcedures = FamilyProcedures<Record<never, never>, typeof CLOUD_QUERIES>

export const cloudFamilyProcedures = (): CloudProcedures =>
  derivedFamilyProcedures({
    family: 'cloud',
    service: (state) => new CloudService(state.services.cloudMachines),
    queries: CLOUD_QUERIES,
  })
