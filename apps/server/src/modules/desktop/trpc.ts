/**
 * The `desktop` router's procedures (POD-7526): `desktop.act` and `desktop.frame`, generated from
 * its plain family (`plain-family.ts`).
 */

import type { FamilyProcedures } from '../derived-family'
import { plainFamilyProcedures } from '../plain-command/family'
import { type DESKTOP_COMMANDS_TRPC, DESKTOP_PLAIN_FAMILY } from './plain-family'

const DESKTOP_QUERIES = {} as const

export type DesktopProcedures = FamilyProcedures<
  typeof DESKTOP_COMMANDS_TRPC,
  typeof DESKTOP_QUERIES
>

/** `desktop.act`, spread into `router.ts`'s `desktop` router. */
export const desktopFamilyProcedures = (): DesktopProcedures =>
  plainFamilyProcedures(DESKTOP_PLAIN_FAMILY, DESKTOP_QUERIES)
