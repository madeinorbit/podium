import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Cluster } from './cluster'
import { checkShutdown, checks, numbers, writeResult } from './figures'
import { type Rig, stopRig } from './proof'

let root: string
let cluster: Cluster
let rootFile: string

beforeEach(() => {
  checks.length = 0
  for (const key of Object.keys(numbers)) delete numbers[key]
  root = mkdtempSync(join(tmpdir(), 'harness-shutdown-'))
  cluster = new Cluster({ root, operatorToken: '' }, undefined)
  rootFile = join(root, 'child.ts')
  writeFileSync(
    rootFile,
    `setInterval(() => {}, 1000)
process.on('SIGTERM', () => {
  if (process.env.IGNORE_TERM !== '1') process.exit(Number(process.env.EXIT_CODE ?? 0))
})
process.send?.({ type: 'ready', port: 0, startMs: 0 })
`,
  )
})

afterEach(async () => {
  await Promise.all(cluster.processes.map((entry) => entry.stop(100)))
  rmSync(root, { recursive: true, force: true })
})

const start = (env: Record<string, string> = {}) => cluster.start('self-hosted', { rootFile, env })

async function verdict() {
  const stops = await cluster.stopAll()
  const passed = checkShutdown('end', stops, cluster.leftovers())
  expect(writeResult(root, 'shutdown')).toBe(passed)
  const result = JSON.parse(readFileSync(join(root, 'result.json'), 'utf8'))
  expect(result.numbers.shutdown.stops).toEqual(stops)
  expect(result.checks.at(-1).pass).toBe(passed)
  return { stops, passed }
}

test('clean shutdown passes and retains each process exit in result.json', async () => {
  await start()
  await start()
  const { stops, passed } = await verdict()
  expect(passed).toBe(true)
  expect(stops).toHaveLength(2)
  for (const stop of stops) {
    expect(stop).toMatchObject({ code: 0, signal: null, killed: false, clean: true })
    expect(stop.intentionalKill).toBeUndefined()
  }
})

test('a forced kill after the stop grace fails even with no leftover processes', async () => {
  const child = await start({ IGNORE_TERM: '1' })
  await child.stop(20)
  const { stops, passed } = await verdict()
  expect(passed).toBe(false)
  expect(cluster.leftovers()).toEqual([])
  expect(stops[0]).toMatchObject({ code: null, signal: 'SIGKILL', killed: true, clean: false })
  expect(stops[0]?.intentionalKill).toBeUndefined()
})

test('a nonzero shutdown exit fails even with no leftover processes', async () => {
  await start({ EXIT_CODE: '7' })
  const { stops, passed } = await verdict()
  expect(passed).toBe(false)
  expect(cluster.leftovers()).toEqual([])
  expect(stops[0]).toMatchObject({ code: 7, signal: null, killed: false, clean: false })
})

test.each(['SIGKILL', 'SIGINT'] as const)('an unplanned %s exit fails', async (signal) => {
  const child = await start({ IGNORE_TERM: '1' })
  child.signal(signal)
  await child.exited
  const { stops, passed } = await verdict()
  expect(passed).toBe(false)
  expect(stops[0]?.clean).toBe(false)
  expect(stops[0]?.intentionalKill).toBeUndefined()
})

test.each([false, true])('a named scenario kill passes (await exit first: %s)', async (wait) => {
  const child = await start()
  child.killIntentionally('machine failover scenario')
  if (wait) await child.exited
  await start()
  const { stops, passed } = await verdict()
  expect(passed).toBe(true)
  expect(stops[0]).toMatchObject({
    code: null,
    signal: 'SIGKILL',
    killed: false,
    clean: false,
    intentionalKill: 'machine failover scenario',
  })
  expect(stops[1]?.clean).toBe(true)
})

test('an intentional scenario kill does not excuse a different process forced at shutdown', async () => {
  const victim = await start()
  victim.killIntentionally('machine failover scenario')
  const hung = await start({ IGNORE_TERM: '1' })
  await hung.stop(20)
  const { stops, passed } = await verdict()
  expect(passed).toBe(false)
  expect(stops[0]?.intentionalKill).toBe('machine failover scenario')
  expect(stops[1]).toMatchObject({ killed: true, clean: false })
  expect(stops[1]?.intentionalKill).toBeUndefined()
})

test('a shutdown failure cannot be relabeled as an intentional kill', async () => {
  const child = await start({ IGNORE_TERM: '1' })
  const stopping = child.stop(20)
  expect(() => child.killIntentionally('too late')).toThrow('needs a running process')
  await stopping
  expect(() => child.killIntentionally('too late')).toThrow('needs a running process')
  expect((await verdict()).passed).toBe(false)
})

test('leftover processes fail even when every tracked process stopped cleanly', async () => {
  await start()
  const stops = await cluster.stopAll()
  expect(stops.every((stop) => stop.clean)).toBe(true)
  expect(checkShutdown('end', stops, [123])).toBe(false)
  expect(writeResult(root, 'shutdown')).toBe(false)
  expect(numbers.shutdown).toEqual({ stops, leftovers: [123] })
})

test('stopRig retains the database only when asked', async () => {
  const drops: unknown[] = []
  const makeRig = () =>
    ({
      drivers: [],
      router: { close: async () => undefined, stats: () => ({}) },
      cluster: { processes: [], stopAll: async () => [], leftovers: () => [] },
      audit: { close: async () => undefined },
      database: {
        drop: async (options?: unknown) => {
          drops.push(options)
        },
      },
    }) as unknown as Rig
  await stopRig(makeRig())
  await stopRig(makeRig(), { retainDatabase: true })
  expect(drops).toEqual([{ retain: false }, { retain: true }])
})
