/** The api process proof, sequentially on an agent VM. Results survive failing parts. */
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
const parts: { name: string; code: number; ms: number }[] = []
const summary = () => {
  const ms = Math.round(performance.now() - started)
  const complete = engine === undefined
  const expectedParts = engines.length * 2 + (engines.includes('pg') ? 1 : 0)
  const passed = parts.length === expectedParts && parts.every((part) => part.code === 0)
  const withinBudget = ms < 30 * 60_000
  writeFileSync(
    join(out, 'run.json'),
    JSON.stringify({ complete, passed, withinBudget, ms, parts }, null, 2),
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
  parts.push({ name, code, ms })
  summary()
  console.log(`PROOF END ${name} exit=${code} ms=${ms}`)
}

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
      'all',
      `--engine=${selected}`,
      `--out=${join(out, `scenarios-${selected}`)}`,
    ],
    {},
  )
}
if (engines.includes('pg')) {
  await run(
    'slow-reader',
    [
      '--no-env-file',
      '--conditions=@podium/source',
      'apps/server/src/test-support/api-process-proof/slow-reader.ts',
      `--out=${out}`,
    ],
    {},
  )
}
const result = summary()
console.log(
  `PROOF ${result.passed && result.withinBudget ? 'PASS' : 'FAIL'} ${JSON.stringify(result)} ${join(out, 'run.json')}`,
)
process.exit(result.passed && result.withinBudget ? 0 : 1)
