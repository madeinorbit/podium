/**
 * THE HAND-WRITTEN INPUTS OF THE API-ALONE HARNESS (POD-8185), by entry of `API_SURFACE`.
 *
 * A read (a tRPC query) of the driven set needs none: the harness builds its input from the
 * procedure's input schema and the fixtures (`api-alone.ts`, `inputFromSchema`). A write needs a
 * case here for EVERY branch that changes what it reaches, not only a minimal input: `startNow`,
 * `archived: true`, a parent-branch change, a credential with running sessions, a repository on
 * an online machine (design POD-8105, 3.3 item 5: review 1 found every miss on such a branch).
 * One family per block; the census (`api-surface.census.test.ts`) fails when a driven write has
 * no case here or a case names an entry that is not driven.
 *
 * Example, for the task that converts `layout.set`:
 *
 *   'trpc:layout.set': [
 *     { name: 'a layout', input: ({ userId }) => ({ userId, layout: { panes: [] } }) },
 *   ],
 */

/** What every case may name: rows the harness seeds before it copies the database. */
export interface ApiAloneFixtures {
  readonly workspaceId: string
  /** The machine paired through the machine process, linked to it and to the reference. */
  readonly machineId: string
  /** A session of that machine whose row says `live`. */
  readonly sessionId: string
}

export interface ApiAloneCase {
  /** The branch it drives, named in a failure. */
  readonly name: string
  readonly input: (fixtures: ApiAloneFixtures) => unknown
  /** A `sync:` entry's contract version (`sync.submit`'s `version`); 1 when absent. */
  readonly version?: number
}

export const API_ALONE_INPUTS: Readonly<Record<string, readonly ApiAloneCase[]>> = {}
