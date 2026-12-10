/**
 * THE API-ALONE HARNESS (POD-8185, acceptance 1, 5, 5a and 6), on both engines: process A with
 * only the `api` role, process M with only the `machine` role and a daemon, and a combined
 * reference process C on a copy of the database (`test-support/api-alone.ts`).
 *
 * - A boots and serves, and holds nothing of the live part before and after every row; M
 *   shows what it runs.
 * - Every row of `API_SURFACE` in the driven set answers on A as on C (empty after POD-8185:
 *   each task that converts an entry point adds its row).
 * - The harness says no: a planted entry point that answers from a process-local session object
 *   differs on A and C and fails by name; the same answer read from the row passes; a planted
 *   `liveOf` in a fire-and-forget after-commit callback whose error is swallowed is counted and
 *   fails by name.
 */
import { expect, test } from 'bun:test'
import {
  type ApiAloneHarness,
  type DrivenRow,
  drivenRows,
  startApiAlone,
} from './test-support/api-alone'

const ENGINES = ['sqlite', 'pg'] as const

/** A planted entry point of the fixture process (`core-test-api-alone.ts`), driven as a row. */
const planted = (name: 'noop' | 'rowRead' | 'notRunning' | 'swallowedLiveOf'): DrivenRow => ({
  entry: `planted:${name}`,
  cases: [{ name: 'the fixture session', input: (fixtures) => fixtures.sessionId }],
  send: async (to, input) => ({
    status: 200,
    body: await to.op({ op: 'planted', name, sessionId: String(input) }),
  }),
})

async function machineRuns(harness: ApiAloneHarness): Promise<void> {
  const census = await harness.machineCensus()
  // What a machine process holding the workspace, with a daemon linked, has built.
  for (const name of [
    'composeLive',
    'SessionRegistry',
    'Session',
    'EffectsRunner',
    'SessionLifecycleController',
    'MachineNudges',
    'MemberAccessFollower',
    'DaemonMux',
    'ClientMux',
    'SessionFollower',
  ] as const) {
    expect(census.constructed[name], name).toBeGreaterThan(0)
  }
}

for (const engine of ENGINES) {
  test(`${engine}: an api process alone holds nothing live, and the harness catches a planted difference`, async () => {
    const started = performance.now()
    const harness = await startApiAlone(engine)
    try {
      // Acceptance 1: A boots and serves; nothing live; M shows what it runs.
      expect(harness.liveProblems(await harness.census())).toEqual([])
      const health = await fetch(`${harness.a.route.httpUrl}/health`)
      expect(health.status).toBe(200)
      // A route of the data composition answers its member.
      const status = await fetch(`${harness.a.route.httpUrl}/auth/status`, {
        headers: harness.a.route.clientHeaders,
      })
      expect(status.status).toBe(200)
      // Why the driven set is empty: even a procedure that reads identity rows reaches the
      // registry through the tRPC context first (logged for the report).
      const procedure = await fetch(`${harness.a.route.httpUrl}/trpc/auth.status`, {
        headers: harness.a.route.clientHeaders,
      })
      console.info(
        `api-alone (${engine}): trpc auth.status on the api process: ${procedure.status} ${(await procedure.text()).slice(0, 400)}`,
      )
      await machineRuns(harness)

      // The driven set: every row answers on A as on C.
      const rows = drivenRows()
      expect(await harness.drive(rows)).toEqual([])
      const emptySetMs = performance.now() - started

      // Acceptance 5 and 5a: the planted rows. The noop and the row read pass.
      const failures = await harness.drive([
        planted('noop'),
        planted('rowRead'),
        planted('notRunning'),
        planted('swallowedLiveOf'),
      ])
      expect(failures.map((failure) => failure.entry)).toEqual([
        'planted:notRunning',
        'planted:swallowedLiveOf',
      ])
      const [differs, swallowed] = failures
      expect(differs?.problems.join('\n')).toContain(
        'the answers differ: A {"body":"not running","status":200} | C {"body":"running","status":200}',
      )
      expect(swallowed?.problems.join('\n')).toContain(
        'the api process threw MachineRoleRequired 1 time(s)',
      )
      // And still nothing live in A.
      expect(harness.liveProblems(await harness.census())).toEqual([])
      console.info(
        `api-alone harness (${engine}): ${rows.length} driven rows; boot, copy and the driven set ${Math.round(emptySetMs)} ms; with the planted rows ${Math.round(performance.now() - started)} ms`,
      )
    } finally {
      await harness.close()
    }
  }, 240_000)
}
