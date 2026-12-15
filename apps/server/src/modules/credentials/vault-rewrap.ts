/** A resumable install job: each page visits vaults, never the secrets sealed under them. */
import { z } from 'zod'

export const VAULT_REWRAP = {
  kind: 'vault.rewrap',
  lane: 'worker',
  payload: z.object({ after: z.string() }).optional(),
} as const

export const VAULT_REWRAP_EVERY_MS = 5 * 60_000
