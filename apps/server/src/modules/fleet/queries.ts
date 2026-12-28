/**
 * THE FLEET-FAMILY READS (POD-314) — the queries that sat beside POD-384's
 * derived writes in `router.ts`: `repos`, `machines` and `discovery`.
 *
 * NOT CONTRACTS, for the reason POD-384 gave when it left them hand-written: a
 * `visibility` class describes what a command WRITES. The hub-role gate that
 * POD-384 derived from `serverRole` applies to the WRITES and is untouched here —
 * these reads were never hub-gated, and adding a gate under cover of a move would
 * be a behaviour change wearing a refactor's clothes.
 */

import { z } from 'zod'
import { inferRepoFromRoots } from '../../repo-registry'
import type { FamilyState } from '../derived-family'
import { defineQuery } from '../query-table'
import { readableRepos } from '../repos/readable'

const q = defineQuery<FamilyState>()
const noInput = z.object({}).passthrough().optional()

const readable = async (s: FamilyState) => await readableRepos(s.store, s.principal)

export const REPO_QUERIES = {
  // From the rows (POD-8187): the registry's repo list is the same read.
  list: q(noInput, async (s) => (await readable(s)).map((repo) => repo.path)),
  /** Full registered-repo rows incl. the human-facing prefix (#474) — the web's
   *  source for the linkify prefix set and the prefix editor. */
  listDetailed: q(noInput, async (s) => await readable(s)),
  /** cwd → repo inference for the CLI: longest registered root containing `path`. */
  inferFromPath: q(z.object({ path: z.string().max(4096) }), async (s, input) => ({
    repoPath:
      inferRepoFromRoots(
        (await readable(s)).map((repo) => repo.path),
        input.path,
      ) ?? null,
  })),
} as const
