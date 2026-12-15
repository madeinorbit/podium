/** One VM call: isolated C0 overlaps correctness work, then finishes before C6/C7. */
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const args = process.argv.slice(2)
const option = (name: string) =>
  args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
if (args.some((arg) => !arg.startsWith('--out=') && !arg.startsWith('--engine='))) {
  throw new Error('usage: bun run test:api-process-proof -- [--out=<folder>] [--engine=pg|sqlite]')
}
const engine = option('engine')
if (engine !== undefined && engine !== 'pg' && engine !== 'sqlite') {
  throw new Error('--engine must be pg or sqlite')
}
const engines = engine === undefined ? ['pg', 'sqlite'] : [engine]
const out = resolve(option('out') ?? join(tmpdir(), `api-process-proof-${Date.now()}`))
mkdirSync(out, { recursive: true })
const started = performance.now()
interface Part {
  name: string
  code: number
  ms: number
  startedMs: number
  finishedMs: number
}
const parts: Part[] = []
let slowReaderPart: Part | undefined
let slowReaderBeforeLatency:
  | { pass: boolean; reachedMs: number; readerFinishedMs: number }
  | undefined
const summary = () => {
  const ms = Math.round(performance.now() - started)
  const expectedParts = 1 + engines.length * 2 + (engines.includes('pg') ? 2 : 0)
  const complete = engine === undefined && parts.length === expectedParts
  const passed =
    parts.length === expectedParts &&
    parts.every((part) => part.code === 0) &&
    (!engines.includes('pg') || slowReaderBeforeLatency?.pass === true)
  const withinBudget = ms < 30 * 60_000
  writeFileSync(
    join(out, 'run.json'),
    JSON.stringify(
      {
        complete,
        passed,
        withinBudget,
        ms,
        overlap: 'isolated C0 alongside correctness work only',
        slowReaderBeforeLatency,
        parts,
      },
      null,
      2,
    ),
  )
  return { complete, passed, withinBudget, ms }
}

async function run(name: string, command: string[], env: Record<string, string>) {
  console.log(`PROOF BEGIN ${name}`)
  const before = performance.now()
  const child = spawn(process.execPath, command, {
    stdio: 'inherit',
    env: { ...process.env, PODIUM_DEVELOPMENT: '1', ...env },
  })
  const forward = () => child.kill('SIGTERM')
  process.once('SIGINT', forward)
  process.once('SIGTERM', forward)
  const code = await new Promise<number>((resolve) => {
    child.once('error', (error) => {
      console.error(error)
      resolve(1)
    })
    child.once('exit', (code) => resolve(code ?? 1))
  })
  process.removeListener('SIGINT', forward)
  process.removeListener('SIGTERM', forward)
  const ms = Math.round(performance.now() - before)
  const part = {
    name,
    code,
    ms,
    startedMs: Math.round(before - started),
    finishedMs: Math.round(performance.now() - started),
  }
  parts.push(part)
  summary()
  console.log(`PROOF END ${name} exit=${code} ms=${ms}`)
  return part
}

await run(
  'sender-policy',
  [
    'run',
    'test:file',
    '--',
    'apps/server/src/api-process-proof-reports.bun.test.ts',
    'apps/server/src/api-process-proof-http.bun.test.ts',
  ],
  {},
)

// C0 has its own TCP fixture, router and throttled reader: no database or workspace server.
// Keep its full byte/rate/check workload, and prove it is finished before latency probes.
const slowReader = engines.includes('pg')
  ? run(
      'slow-reader',
      [
        '--no-env-file',
        '--conditions=@podium/source',
        'apps/server/src/test-support/api-process-proof/slow-reader.ts',
        `--out=${out}`,
      ],
      {},
    ).then((part) => {
      slowReaderPart = part
      return part
    })
  : undefined

for (const selected of engines) {
  await run(
    `surface-${selected}`,
    ['run', 'test:file', '--', 'apps/server/src/api-process-proof.core-process.bun.test.ts'],
    {
      API_PROCESS_PROOF: '1',
      API_PROCESS_PROOF_ENGINE: selected,
      API_PROCESS_PROOF_OUT: out,
      // A repeat of the complete command cannot accidentally inherit a family's row filter.
      API_PROCESS_PROOF_ROWS: '',
    },
  )
  await run(
    `scenarios-${selected}`,
    [
      '--no-env-file',
      '--conditions=@podium/source',
      'apps/server/src/test-support/api-process-proof/scenarios.ts',
      selected === 'pg' ? '1,2,3,4,5' : 'all',
      `--engine=${selected}`,
      `--out=${join(out, `scenarios-${selected}`)}`,
    ],
    {},
  )
  if (selected === 'pg' && slowReader) {
    const reachedMs = Math.round(performance.now() - started)
    const alreadyFinished = slowReaderPart !== undefined
    const reader = await slowReader
    slowReaderBeforeLatency = {
      pass: alreadyFinished && reader.code === 0 && reader.finishedMs <= reachedMs,
      reachedMs,
      readerFinishedMs: reader.finishedMs,
    }
    if (!slowReaderBeforeLatency.pass)
      console.error('PROOF FAIL C0 did not pass and finish before the C6/C7 barrier')
    summary()
    // Even a failed barrier cannot leave the reader running beside a latency measurement.
    await run(
      'scenarios-pg-latency',
      [
        '--no-env-file',
        '--conditions=@podium/source',
        'apps/server/src/test-support/api-process-proof/scenarios.ts',
        '6,7',
        '--engine=pg',
        `--out=${join(out, 'scenarios-pg-latency')}`,
      ],
      {},
    )
  }
}
const result = summary()
console.log(
  `PROOF ${result.passed && result.withinBudget ? 'PASS' : 'FAIL'} ${JSON.stringify(result)} ${join(out, 'run.json')}`,
)
process.exit(result.passed && result.withinBudget ? 0 : 1)
