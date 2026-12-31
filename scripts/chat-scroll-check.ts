/**
 * The chat scroll check (POD-9025): `bun run test:chat-scroll`.
 *
 * Records a fixed subset of the chat scroll harness
 * (apps/web/harness/chat-scroll-recording.ts) and fails when a limit in
 * apps/web/harness/chat-scroll-thresholds.ts is exceeded. Run it on an agents VM
 * for any change to the chat scroll code (docs/agents/testing.md lists the
 * files). It builds the recording page once, then records each group with one
 * run per scenario.
 *
 *   bun run test:chat-scroll [-- --out <dir>] [--no-build] [--evaluate]
 *
 * --evaluate records nothing: it judges the recordings already in --out
 * against the current limits.
 *
 * Exit 0: every limit holds, or only known-open ones (KNOWN_OPEN, each with a
 * filed issue) are exceeded. 1: another limit is exceeded. 2: a recording failed.
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  ANCHORING_ENGINES,
  CHECK_PRELOAD_MS,
  CHECK_RECORDINGS,
  type CheckProject,
  KNOWN_OPEN,
  LIMITS,
  type Measure,
  WRITES_ALLOWED_DURING_INPUT,
} from '../apps/web/harness/chat-scroll-thresholds'

const repoRoot = resolve(import.meta.dirname, '..')
const argv = process.argv.slice(2)
const option = (name: string, fallback: string) => {
  const at = argv.indexOf(`--${name}`)
  return at >= 0 ? (argv[at + 1] ?? fallback) : fallback
}
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const out = resolve(repoRoot, option('out', `.artifacts/chat-scroll-check/${stamp}`))
const harness = join(repoRoot, 'apps/web/harness/chat-scroll-recording.ts')

// The agents VMs keep Chromium's and WebKit's system libraries in user caches
// (chat-scroll-recording.md, host notes). Use them when present.
const env: Record<string, string | undefined> = { ...process.env }
const chromiumLibs = join(homedir(), '.cache/podium-chromium-deps/root/usr/lib/x86_64-linux-gnu')
if (existsSync(chromiumLibs)) env.LD_LIBRARY_PATH = chromiumLibs
// The lane toolchain's own libraries (a newer libasound) stop the browsers.
else if (env.LD_LIBRARY_PATH?.includes('podium-lanes-toolchain')) delete env.LD_LIBRARY_PATH
const webkitLauncher = join(homedir(), '.cache/podium-webkit-deps/run-webkit.sh')
if (!env.PODIUM_WEBKIT_EXECUTABLE && existsSync(webkitLauncher))
  env.PODIUM_WEBKIT_EXECUTABLE = webkitLauncher

function record(args: string[]) {
  const result = spawnSync('bun', [harness, ...args], { cwd: repoRoot, env, stdio: 'inherit' })
  return result.status ?? 1
}

interface RunFile {
  scenario: string
  project: CheckProject
  metrics: Record<string, unknown> & { writesDuringInput: Record<string, number> }
  outcome: Record<string, unknown> | null
}

type Key = `${string}|${string}|${number}`
const keyOf = (scenario: string, project: string, rows: number): Key =>
  `${scenario}|${project}|${rows}`

async function loadRuns(dir: string, rows: number) {
  const runs = new Map<Key, RunFile[]>()
  const failures: string[] = []
  const summary = JSON.parse(await readFile(join(dir, 'summary.json'), 'utf8')) as {
    failures: { scenario: string; project: string; run: number; error: string }[]
  }
  for (const failure of summary.failures)
    failures.push(`${failure.scenario} ${failure.project} ${rows} rows: ${failure.error}`)
  const timelines = join(dir, 'timelines')
  for (const project of existsSync(timelines) ? await readdir(timelines) : [])
    for (const file of await readdir(join(timelines, project))) {
      const run = JSON.parse(await readFile(join(timelines, project, file), 'utf8')) as RunFile
      const key = keyOf(run.scenario, run.project, rows)
      runs.set(key, [...(runs.get(key) ?? []), run])
    }
  return { runs, failures }
}

function measure(
  name: Measure,
  run: RunFile,
  rows: number,
  runs: Map<Key, RunFile[]>,
): number | null {
  const m = run.metrics
  const number = (value: unknown) => (typeof value === 'number' ? value : null)
  switch (name) {
    case 'writesDuringInput':
      return Object.entries(m.writesDuringInput)
        .filter(([reason]) => !WRITES_ALLOWED_DURING_INPUT.has(reason))
        .reduce((total, [, count]) => total + count, 0)
    case 'p95Ratio': {
      const small = runs.get(keyOf(run.scenario, run.project, 300))
      const base = small ? Math.max(...small.map((other) => Number(other.metrics.p95FrameMs))) : 0
      return base > 0 && rows !== 300 ? Number(m.p95FrameMs) / base : null
    }
    case 'remounts':
      return number(run.outcome?.remounts)
    case 'msToTail':
    case 'framesOffTailAfterReaching':
      // Never reaching the tail fails the limit.
      return number(run.outcome?.[name]) ?? Number.POSITIVE_INFINITY
    case 'movedByOneScroll': {
      // The row gone from the feed fails the limit.
      const moved = number(run.outcome?.[name])
      return moved === null ? Number.POSITIVE_INFINITY : Math.abs(moved)
    }
    default:
      return number(m[name])
  }
}

async function main() {
  await mkdir(out, { recursive: true })
  console.log(`chat scroll check: recordings in ${out}`)
  const evaluateOnly = argv.includes('--evaluate')
  if (!evaluateOnly && !argv.includes('--no-build') && record(['--build', '--build-only']) !== 0) {
    console.log('chat scroll check: the recording page did not build')
    process.exit(2)
  }
  const started = Date.now()
  const all = new Map<Key, RunFile[]>()
  const failures: string[] = []
  for (const recording of CHECK_RECORDINGS) {
    const dir = join(out, `${recording.project}-${recording.rows}`)
    // Judge only what this run records: a reused --out keeps older timelines.
    if (!evaluateOnly) await rm(dir, { recursive: true, force: true })
    const status = evaluateOnly
      ? 0
      : record([
          '--scenario',
          recording.scenarios.join(','),
          '--project',
          recording.project,
          '--rows',
          String(recording.rows),
          '--runs',
          '1',
          '--preload-ms',
          String(CHECK_PRELOAD_MS),
          '--out',
          dir,
        ])
    if (status !== 0)
      failures.push(`${recording.project} ${recording.rows} rows: harness exit ${status}`)
    if (!existsSync(join(dir, 'summary.json'))) continue
    const loaded = await loadRuns(dir, recording.rows)
    failures.push(...loaded.failures)
    for (const [key, runs] of loaded.runs) all.set(key, runs)
    for (const scenario of recording.scenarios)
      if (!loaded.runs.has(keyOf(scenario, recording.project, recording.rows)))
        failures.push(`${scenario} ${recording.project} ${recording.rows} rows: no recording`)
  }

  const rowsOut: {
    entry: string
    measure: string
    value: number
    limit: number
    pass: boolean
    /** The filed issue of a known-open limit (KNOWN_OPEN). */
    knownOpen?: string
  }[] = []
  for (const [key, runs] of all) {
    const [scenario, project, rowsText] = key.split('|') as [string, CheckProject, string]
    const rows = Number(rowsText)
    const limits: Partial<Record<Measure, number>> = {}
    for (const limit of LIMITS)
      if (
        (limit.scenario === '*' || limit.scenario === scenario) &&
        (limit.project === '*' || limit.project === project) &&
        (limit.rows === '*' || limit.rows === rows)
      )
        Object.assign(limits, limit.max)
    if (ANCHORING_ENGINES[project]) limits.writesDuringInput ??= 0
    for (const [name, limit] of Object.entries(limits) as [Measure, number][]) {
      const values = runs
        .map((run) => measure(name, run, rows, all))
        .filter((value): value is number => value !== null)
      if (!values.length) continue
      const value = Math.round(Math.max(...values) * 100) / 100
      const known = KNOWN_OPEN.find(
        (entry) =>
          entry.scenario === scenario && entry.project === project && entry.measure === name,
      )
      rowsOut.push({
        entry: `${scenario} ${project} ${rows}`,
        measure: name,
        value,
        limit,
        pass: value <= limit,
        ...(known ? { knownOpen: known.issue } : {}),
      })
    }
  }
  rowsOut.sort((a, b) => a.entry.localeCompare(b.entry) || a.measure.localeCompare(b.measure))
  const failed = rowsOut.filter((row) => !row.pass && !row.knownOpen)
  const knownOpen = rowsOut.filter((row) => !row.pass && row.knownOpen)
  const lines = [
    '# Chat scroll check',
    '',
    `${rowsOut.length} limits, ${failed.length} exceeded, ${knownOpen.length} known open, ${failures.length} recording failures, ${Math.round((Date.now() - started) / 1000)} s.`,
    '',
    '| recording | measure | value | limit | |',
    '| --- | --- | --- | --- | --- |',
    ...rowsOut.map(
      (row) =>
        `| ${row.entry} | ${row.measure} | ${row.value} | ${row.limit} | ${row.pass ? 'ok' : row.knownOpen ? `KNOWN OPEN (${row.knownOpen})` : 'EXCEEDED'} |`,
    ),
    ...(knownOpen.length
      ? [
          '',
          '## KNOWN OPEN: exceeded, not failing the run',
          '',
          ...knownOpen.map(
            (row) =>
              `- KNOWN OPEN ${row.knownOpen}: ${row.entry} ${row.measure} ${row.value} over the limit ${row.limit}`,
          ),
        ]
      : []),
    ...(failures.length ? ['', '## Recording failures', '', ...failures.map((f) => `- ${f}`)] : []),
  ]
  await writeFile(join(out, 'check.md'), `${lines.join('\n')}\n`)
  await writeFile(
    join(out, 'check.json'),
    JSON.stringify(
      { limits: rowsOut, failures, knownOpen, seconds: (Date.now() - started) / 1000 },
      null,
      2,
    ),
  )
  console.log(lines.join('\n'))
  if (failures.length) process.exit(2)
  if (failed.length) process.exit(1)
}

await main()
