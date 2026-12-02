import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { summarizeStartup } from '../src/lib/startup-report'

const { values } = parseArgs({
  options: {
    input: { type: 'string' },
    out: { type: 'string' },
    pid: { type: 'string' },
    'require-mark': { type: 'string', multiple: true },
  },
  strict: true,
})
if (!values.input)
  throw new Error(
    'Usage: bun apps/mobile/scripts/startup-report.ts --input <unified.ndjson> [--pid <pid>] [--out <report.json>] [--require-mark <phase>]',
  )
const pid = values.pid === undefined ? undefined : Number(values.pid)
if (pid !== undefined && (!Number.isInteger(pid) || pid <= 0))
  throw new Error('--pid must be a positive process ID')
const required = values['require-mark'] ?? []
if (required.length > 40 || required.some((name) => !/^[a-z0-9.-]{1,80}$/.test(name)))
  throw new Error('--require-mark expects at most 40 valid startup mark names')
const report = summarizeStartup(readFileSync(values.input, 'utf8'), pid, required)
const json = JSON.stringify(report, null, 2) + '\n'
if (values.out) writeFileSync(values.out, json)
else process.stdout.write(json)
if (!report.complete) process.exitCode = 2
