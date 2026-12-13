/**
 * THE SURFACE RUN (POD-8169; design "API without session objects", POD-8105, task 18, A and B),
 * on both engines.
 *
 * The api-alone harness (`test-support/api-alone.ts`) with the test router of the many-workspace
 * harness in front: Postgres api processes A and B (role `api` alone) in round robin, never
 * sticky; the machine process M (role `machine` alone) holding the workspace and the fake
 * daemon's link, reached by the router's live paths; a combined reference process C on a copy of
 * the database. SQLite uses one api and one machine process sharing one file (the self-hosted
 * shape of POD-8168); Postgres uses one database.
 *
 * - A. Every row of `API_SURFACE` gets at least one real request through the router
 *   (`test-support/api-process-proof/surface-rows.ts`; the run fails for a row with neither a
 *   case nor an exception) and the same request to C. The answer, the rows written and the
 *   change-log entries must be the same (the harness's comparison), and neither api process may
 *   build or arm anything live before or after it (their censuses, read before and after every
 *   request). Verdict e: the router sends the live path to M; the same dial at A and at B
 *   themselves must not open or serve. Verdict d: sent again with M stopped, each must answer
 *   its refusal (no 5xx, no `machine_role_required`), from an api process.
 * - B. After the run: every api process's census is 0, and a heap snapshot of each (after a
 *   full collection) holds no instance of `Session`, `SessionRegistry`, `DaemonMux` or
 *   `ClientMux`, searched by constructor name only.
 *
 * It prints one `ROW <entry> <verdict> <how> <result> <status of A> <served by>` line per row
 * and writes `surface-<engine>.json` to `API_PROCESS_PROOF_OUT` when set (the report's table).
 *
 * IT RUNS ONLY WITH `API_PROCESS_PROOF=1`: about half an hour on an agent VM, so the Bun lane's
 * roster holds it skipped. Its trigger is release validation and any change to the boundaries of
 * `srv/live/` (docs/agents/testing.md, "The api process proof").
 */
import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { API_SURFACE } from './api-surface'
import {
  type ApiAloneAnswer,
  type ApiAloneHarness,
  type DrivenRow,
  startApiAlone,
} from './test-support/api-alone'
import {
  LAST_ENTRIES,
  type LiveDials,
  refusedLive,
  SURFACE_EXCEPTIONS,
  surfaceRows,
} from './test-support/api-process-proof/surface-rows'

const ENGINES = ['pg', 'sqlite'] as const
const selectedEngine = process.env.API_PROCESS_PROOF_ENGINE
if (selectedEngine !== undefined && !ENGINES.some((engine) => engine === selectedEngine)) {
  throw new Error('API_PROCESS_PROOF_ENGINE must be pg or sqlite')
}

/** The classes an api process must hold no instance of (design B). */
const LIVE_CLASSES = ['Session', 'SessionRegistry', 'DaemonMux', 'ClientMux'] as const

interface RowResult {
  entry: string
  verdict: string
  how: string
  result: 'pass' | 'fail' | 'excepted'
  /** A's status per case; agent-control uses a logical status, recorded by transport. */
  statuses: number[]
  /** Statuses from routed HTTP requests only, excluding private control replies. */
  httpStatuses: number[]
  /** Private agent-control replies are explicitly distinguished from routed HTTP. */
  transports: ('router' | 'agent-control')[]
  /** Successful application answers; a 200 carrying an explicit refusal does not count. */
  successes: number
  /** Refused generated requests retain their answer so the next run can fix its fixture. */
  refusedAnswers: { status: number; body: unknown }[]
  /** The api process the router sent each HTTP request of the row to. */
  servedBy: string[]
  problems: string[]
  /** Verdict d: M stopped in A's world; daemon links disconnected in the combined reference. */
  machineDown?: { status: number; code: string; referenceStatus: number; referenceCode: string }
  /** Verdict e: each api process's own answer to the live path. */
  direct?: Record<string, number>
}

const codeOf = (answer: ApiAloneAnswer): string => {
  const text = JSON.stringify(answer.body ?? null)
  return (
    text.match(/"code":"([A-Za-z_]+)"/)?.[1] ??
    text.match(/"error":"([A-Za-z_]+)"/)?.[1] ??
    String(answer.status)
  )
}

/** Wrap a row so its answers on A (through the router) and the api that served each are kept. */
function recorded(
  harness: ApiAloneHarness,
  row: DrivenRow,
  results: Map<string, RowResult>,
): DrivenRow {
  return {
    ...row,
    send: async (to, input, which) => {
      if (to.name !== 'A') return await row.send(to, input, which)
      const before = harness.routerCounts()?.apiRequests ?? {}
      results.get(row.entry)?.transports.push(which.agent ? 'agent-control' : 'router')
      try {
        const answer = await row.send(to, input, which)
        const result = results.get(row.entry)
        if (result) {
          result.statuses.push(answer.status)
          if (!which.agent) result.httpStatuses.push(answer.status)
          const body = answer.body as {
            result?: { data?: unknown }
            ok?: unknown
          } | null
          const data =
            body?.result?.data ??
            (body?.ok !== null && typeof body?.ok === 'object' && 'outcome' in body.ok
              ? body.ok
              : answer.body)
          const outcome = data as {
            ok?: boolean
            outcome?: string
            result?: { ok?: boolean } | null
          } | null
          if (
            answer.status >= 200 &&
            answer.status < 300 &&
            outcome?.ok !== false &&
            outcome?.outcome !== 'rejected' &&
            !(outcome?.outcome === 'applied' && outcome.result?.ok === false)
          )
            result.successes += 1
          else if (result.how === 'sampled' || result.how === 'agent-control')
            result.refusedAnswers.push({ status: answer.status, body: answer.body })
        }
        return answer
      } finally {
        // A response validator may throw after the HTTP request was served.
        const after = harness.routerCounts()?.apiRequests ?? {}
        const result = results.get(row.entry)
        for (const [name, count] of Object.entries(after)) {
          if (count !== (before[name] ?? 0)) result?.servedBy.push(name)
        }
      }
    },
  }
}

const enabled = process.env.API_PROCESS_PROOF === '1'

/**
 * `API_PROCESS_PROOF_ROWS=<entry>,<entry>`: drive only these rows (a family's repeat after its
 * fix, or the broken build of acceptance 4). The table then holds them alone, and the run does
 * not claim the whole surface.
 */
const only = (process.env.API_PROCESS_PROOF_ROWS || undefined)
  ?.split(',')
  .map((entry) => entry.trim())
  .filter(Boolean)
const surface =
  only === undefined ? API_SURFACE : API_SURFACE.filter((row) => only.includes(row.entry))
for (const entry of only ?? []) {
  if (!API_SURFACE.some((row) => row.entry === entry))
    throw new Error(`API_PROCESS_PROOF_ROWS names no surface row: ${entry}`)
}

for (const engine of ENGINES.filter((engine) => !selectedEngine || engine === selectedEngine)) {
  test.skipIf(!enabled)(
    `${engine}: every entry point answers from an api process as from a combined one, and the api processes hold nothing live`,
    async () => {
      const started = performance.now()
      const harness = await startApiAlone(engine, {
        router: true,
        apiProcesses: engine === 'sqlite' ? 1 : 2,
        simulateUtilities: true,
        surfaceFixtures: true,
      })
      try {
        // The copied reference has just reattached its daemon. Drain setup command receipts
        // before any row snapshot, so the first request does not inherit that background work.
        await Promise.all([
          harness.machineOp({ op: 'settle', receiptsFor: harness.fixtures.machineId }),
          harness.c.op({ op: 'settle', receiptsFor: harness.fixtures.machineId }),
        ])
        const beforeCensuses = await harness.apiCensuses()
        const apiNames = Object.keys(beforeCensuses) as ('A' | 'B')[]
        for (const [name, census] of Object.entries(beforeCensuses)) {
          expect(harness.liveProblems(census), `api process ${name} at the start`).toEqual([])
        }
        const liveDials: LiveDials = new Map()
        const { rows, how } = surfaceRows(
          () => Object.fromEntries(apiNames.map((name) => [name, harness.directRoute(name)])),
          liveDials,
        )
        const results = new Map<string, RowResult>()
        for (const row of surface) {
          results.set(row.entry, {
            entry: row.entry,
            verdict: row.verdict,
            how: how.get(row.entry) ?? 'excepted',
            result: how.get(row.entry) === 'excepted' ? 'excepted' : 'pass',
            statuses: [],
            httpStatuses: [],
            transports: [],
            successes: 0,
            refusedAnswers: [],
            servedBy: [],
            problems:
              how.get(row.entry) === 'excepted' ? [SURFACE_EXCEPTIONS[row.entry] as string] : [],
          })
        }
        const fail = (entry: string, problem: string) => {
          const result = results.get(entry)
          if (!result) throw new Error(`no row ${entry}`)
          result.result = 'fail'
          result.problems.push(problem)
        }
        const wrapped = rows
          .filter((row) => results.has(row.entry))
          .map((row) => recorded(harness, row, results))
        const first = wrapped.filter((row) => !LAST_ENTRIES.includes(row.entry))
        const last = wrapped.filter((row) => LAST_ENTRIES.includes(row.entry))
        const out = process.env.API_PROCESS_PROOF_OUT
        if (out) mkdirSync(out, { recursive: true })
        const checkpoint = () => {
          if (out)
            writeFileSync(
              join(out, `surface-${engine}.partial.json`),
              JSON.stringify(
                {
                  engine,
                  complete: false,
                  elapsedMs: Math.round(performance.now() - started),
                  rows: [...results.values()],
                },
                null,
                2,
              ),
            )
        }

        const drive = async (rows: readonly DrivenRow[]) => {
          for (const row of rows) {
            const startedRow = performance.now()
            console.info(`BEGIN ${engine} ${row.entry} (${row.cases.length} cases)`)
            for (const failure of await harness.drive([row])) {
              for (const problem of failure.problems) {
                fail(failure.entry, `${failure.case}: ${problem}`)
                console.error(`FAIL ${engine} ${failure.entry} (${failure.case}): ${problem}`)
              }
            }
            console.info(
              `END ${engine} ${row.entry} ${results.get(row.entry)?.result} ${Math.round(performance.now() - startedRow)} ms`,
            )
            checkpoint()
          }
        }
        // A. Every row but the last ones, through the router, compared with C.
        await drive(first)
        const drivenMs = performance.now() - started

        // Verdict e: A and B themselves refuse every live path the router gave M.
        for (const [entry, direct] of liveDials) {
          const result = results.get(entry)
          if (result) {
            result.direct = Object.fromEntries(
              Object.entries(direct).map(([api, answer]) => [api, answer.status]),
            )
          }
          for (const [api, answer] of Object.entries(direct)) {
            if (!refusedLive(answer)) {
              fail(entry, `the api process ${api} served the live path: ${JSON.stringify(answer)}`)
            }
          }
        }
        for (const row of surface) {
          if (
            row.verdict === 'e' &&
            !liveDials.has(row.entry) &&
            !(row.entry in SURFACE_EXCEPTIONS)
          )
            fail(row.entry, 'its live path was not dialled at the api processes')
        }

        // Verdict d with M stopped. Repeat metadata writes in the disconnected reference too;
        // query refusals and any legitimate offline metadata outcome remain visible below.
        await harness.stopMachine()
        const machineDown = wrapped.filter((row) => {
          const verdict = results.get(row.entry)?.verdict
          return verdict === 'd' && !LAST_ENTRIES.includes(row.entry)
        })
        for (const row of machineDown) {
          const which = row.cases[0]
          if (!which) continue
          let input: unknown
          try {
            input = which.input(harness.fixtures)
          } catch (error) {
            fail(row.entry, `with M stopped: its input could not be built: ${String(error)}`)
            continue
          }
          const sent = row.entry.startsWith('sync:')
            ? { mutationId: `mut_machine_down_${row.entry.replace(/\W/g, '_')}`, input }
            : input
          const answer = await row
            .send(harness.a, sent, which)
            .catch((error: unknown): ApiAloneAnswer => ({ status: 0, body: String(error) }))
          const reference = await row
            .send(harness.c, sent, which)
            .catch((error: unknown): ApiAloneAnswer => ({ status: 0, body: String(error) }))
          const result = results.get(row.entry)
          if (result)
            result.machineDown = {
              status: answer.status,
              code: codeOf(answer),
              referenceStatus: reference.status,
              referenceCode: codeOf(reference),
            }
          if (reference.status === 0 || (reference.status >= 500 && reference.status !== 503))
            fail(
              row.entry,
              `with reference daemons disconnected: ${reference.status} ${JSON.stringify(reference.body).slice(0, 300)}`,
            )
          if (answer.status === 0 || (answer.status >= 500 && answer.status !== 503)) {
            fail(
              row.entry,
              `with M stopped: ${answer.status} ${JSON.stringify(answer.body).slice(0, 300)}`,
            )
          }
          if (row.entry === 'trpc:quota.refresh') {
            const message = (answer.body as { error?: { message?: string } } | null)?.error?.message
            if (
              answer.status !== 412 ||
              codeOf(answer) !== 'PRECONDITION_FAILED' ||
              message !== 'The machine is offline. Start Podium on it and try again.'
            ) {
              fail(
                row.entry,
                `with M stopped: expected the offline refusal; received ${JSON.stringify(answer)}`,
              )
            }
          }
          if (JSON.stringify(answer.body ?? null).includes('machine_role_required')) {
            fail(
              row.entry,
              'with M stopped: machine_role_required (a live bridge in an api process)',
            )
          }
        }
        await harness.startMachine()

        // The rows that end something a later request needs, last.
        await drive(last)

        // B. Nothing live in either api process after the whole run: the census and the heap.
        const censuses = await harness.apiCensuses()
        const heaps: Record<string, unknown> = {}
        for (const name of apiNames) {
          heaps[name] = await harness.apiOp(name, { op: 'heapClasses', names: [...LIVE_CLASSES] })
        }
        const totalMs = performance.now() - started

        // The table.
        for (const result of results.values()) {
          if (result.result !== 'excepted' && result.statuses.length === 0)
            fail(result.entry, 'no request of it reached A')
          if (
            (result.how === 'sampled' || result.how === 'agent-control') &&
            result.successes === 0
          ) {
            fail(
              result.entry,
              `the generated input produced no successful answer; add a valid fixture or a documented exception before claiming coverage; answers ${JSON.stringify(result.refusedAnswers).slice(0, 1200)}`,
            )
          }
          console.info(
            `ROW ${result.entry} ${result.verdict} ${result.how} ${result.result} ${result.statuses.join(',') || '-'} ${[...new Set(result.servedBy)].join(',') || '-'}${result.machineDown ? ` down:${result.machineDown.status}/${result.machineDown.code}` : ''}${result.direct ? ` direct:${JSON.stringify(result.direct)}` : ''}`,
          )
        }
        const table = [...results.values()]
        const counts = {
          rows: table.length,
          pass: table.filter((row) => row.result === 'pass').length,
          fail: table.filter((row) => row.result === 'fail').length,
          excepted: table.filter((row) => row.result === 'excepted').length,
          answered2xx: table.filter((row) => row.statuses.some((s) => s >= 200 && s < 300)).length,
          httpAnswered2xx: table.filter((row) => row.httpStatuses.some((s) => s >= 200 && s < 300))
            .length,
        }
        console.info(
          `SURFACE ${engine}: ${JSON.stringify(counts)}; driven in ${Math.round(drivenMs / 1000)} s, all in ${Math.round(totalMs / 1000)} s; router ${JSON.stringify(harness.routerCounts())}`,
        )
        console.info(`CENSUS ${engine}: ${JSON.stringify(censuses)}`)
        console.info(`HEAP ${engine}: ${JSON.stringify(heaps)}`)
        if (out) {
          mkdirSync(out, { recursive: true })
          writeFileSync(
            join(out, `surface-${engine}.json`),
            JSON.stringify(
              {
                engine,
                complete: true,
                machineDriver:
                  'simulated daemon and utility results; real-daemon lab proof is separate',
                counts,
                drivenMs,
                totalMs,
                censuses,
                heaps,
                rows: table,
              },
              null,
              2,
            ),
          )
        }
        for (const result of table) {
          if (result.result === 'fail')
            console.error(`FAIL ${result.entry}: ${result.problems.join(' | ')}`)
        }

        expect(counts.rows).toBe(only === undefined ? API_SURFACE.length : only.length)
        expect(table.filter((row) => row.result === 'fail').map((row) => row.entry)).toEqual([])
        for (const [name, census] of Object.entries(censuses)) {
          expect(harness.liveProblems(census), `api process ${name} after the run`).toEqual([])
        }
        for (const [name, heap] of Object.entries(heaps)) {
          const { instances } = heap as { instances: Record<string, number> }
          expect(instances, `the heap of api process ${name}`).toEqual(
            Object.fromEntries(LIVE_CLASSES.map((cls) => [cls, 0])),
          )
        }
      } finally {
        await harness.close()
      }
    },
    2_400_000,
  )
}
