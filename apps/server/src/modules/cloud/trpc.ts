/**
 * THE CLOUD SURFACE ON THE PLAIN PATH (POD-314): `createAgent`, `moveSession` and `capabilities`
 * (`plain-family.ts`). The cloud machine commands are on `sync.submit` (POD-8516).
 */

import type { FamilyProcedures } from '../derived-family'
import { plainFamilyProcedures } from '../plain-command/family'
import { CLOUD_PLAIN_FAMILY } from './plain-family'
import { CLOUD_QUERIES } from './queries'
import type { CLOUD_COMMANDS_TRPC } from './registry'

export type CloudProcedures = FamilyProcedures<typeof CLOUD_COMMANDS_TRPC, typeof CLOUD_QUERIES>

export const cloudFamilyProcedures = (): CloudProcedures =>
  plainFamilyProcedures(CLOUD_PLAIN_FAMILY, CLOUD_QUERIES)
