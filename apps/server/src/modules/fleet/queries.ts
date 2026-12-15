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
import { machineVerbsFor, ownershipSnapshotFromMachines } from '../../machine-access'
import { inferRepoFromRoots } from '../../repo-registry'
import type { FamilyState } from '../derived-family'
import { storedMachineRows } from '../machine-queries/stored-access'
import { defineQuery } from '../query-table'

const q = defineQuery<FamilyState>()
const noInput = z.object({}).passthrough().optional()

/** A registered root is a manage-or-use fact, like a root in the checkout feed.
 * Read the machine/grant snapshot once, rather than doing an access query per root. */
async function readableRepos(s: FamilyState) {
  const [repos, ownership] = await Promise.all([
    s.store.repos.listRepos(),
    ownershipSnapshotFromMachines(storedMachineRows(s.store)),
  ])
  return repos.filter((repo) => {
    const verbs = machineVerbsFor(s.principal, repo.machineId, ownership)
    return verbs.has('manage') || verbs.has('use')
  })
}

export const REPO_QUERIES = {
  // From the rows (POD-8187): the registry's repo list is the same read.
  list: q(noInput, async (s) => (await readableRepos(s)).map((repo) => repo.path)),
  /** Full registered-repo rows incl. the human-facing prefix (#474) — the web's
   *  source for the linkify prefix set and the prefix editor. */
  listDetailed: q(noInput, async (s) => await readableRepos(s)),
  /** cwd → repo inference for the CLI: longest registered root containing `path`. */
  inferFromPath: q(z.object({ path: z.string().max(4096) }), async (s, input) => ({
    repoPath:
      inferRepoFromRoots(
        (await readableRepos(s)).map((repo) => repo.path),
        input.path,
      ) ?? null,
  })),
} as const
