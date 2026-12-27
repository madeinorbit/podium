import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_WORKSPACE_HTTP_REQUESTS } from '../../workspace-limits'
import { Cluster } from '../many-workspaces/cluster'
import { checks, numbers, writeResult } from '../many-workspaces/figures'
import { TestRouter } from '../many-workspaces/router'
import { stopRig } from './scenarios'

let root: string
let cluster: Cluster
let rootFile: string

beforeEach(() => {
  checks.length = 0
  for (const key of Object.keys(numbers)) delete numbers[key]
  root = mkdtempSync(join(tmpdir(), 'api-proof-shutdown-'))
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
  await stopRig({
    engine: 'sqlite',
    token: '',
    database: undefined,
    location: root,
    cluster,
    router: new TestRouter({}),
    useRouter: () => {},
    workspaces: [],
    drivers: [],
    secondDaemon: undefined,
    fleet: undefined,
    apiHttpRequests: DEFAULT_WORKSPACE_HTTP_REQUESTS,
    copy: undefined,
    refreshPools: async () => {},
    apis: () => [],
    query: async () => [],
  })
  const passed = writeResult(root, 'api-process-proof shutdown')
  const result = JSON.parse(readFileSync(join(root, 'result.json'), 'utf8'))
  expect(result.checks.at(-1)).toMatchObject({ scenario: 'end', pass: passed })
  expect(cluster.leftovers()).toEqual([])
  return { passed, stops: result.numbers.shutdown.stops }
}

test('API proof accepts clean shutdown and records every exit', async () => {
  await start()
  await start()
  const { passed, stops } = await verdict()
  expect(passed).toBe(true)
  expect(stops).toHaveLength(2)
  for (const stop of stops)
    expect(stop).toMatchObject({ code: 0, signal: null, killed: false, clean: true })
})

test('API proof fails a forced kill even with no leftover processes', async () => {
  const child = await start({ IGNORE_TERM: '1' })
  await child.stop(20)
  const { passed, stops } = await verdict()
  expect(passed).toBe(false)
  expect(stops[0]).toMatchObject({ code: null, signal: 'SIGKILL', killed: true, clean: false })
  expect(stops[0].intentionalKill).toBeUndefined()
})

test('API proof fails a nonzero exit even with no leftover processes', async () => {
  await start({ EXIT_CODE: '7' })
  const { passed, stops } = await verdict()
  expect(passed).toBe(false)
  expect(stops[0]).toMatchObject({ code: 7, signal: null, killed: false, clean: false })
})

test('API proof fails an unplanned SIGKILL', async () => {
  const child = await start()
  child.signal('SIGKILL')
  await child.exited
  const { passed, stops } = await verdict()
  expect(passed).toBe(false)
  expect(stops[0].intentionalKill).toBeUndefined()
})

test.each([
  'API proof 3: API process failure under load',
  'API proof 4: machine process failover under load',
  'API proof 5: whole-deployment crash',
])('API proof accepts a deliberate scenario kill: %s', async (reason) => {
  const victim = await start()
  victim.killIntentionally(reason)
  await victim.exited
  await start()
  const { passed, stops } = await verdict()
  expect(passed).toBe(true)
  expect(stops[0]).toMatchObject({ signal: 'SIGKILL', clean: false, intentionalKill: reason })
  expect(stops[1].clean).toBe(true)
})

test('API proof does not let a deliberate crash excuse another process forced at shutdown', async () => {
  const victim = await start()
  victim.killIntentionally('API proof 4: machine process failover under load')
  const hung = await start({ IGNORE_TERM: '1' })
  await hung.stop(20)
  const { passed, stops } = await verdict()
  expect(passed).toBe(false)
  expect(stops[0].intentionalKill).toBe('API proof 4: machine process failover under load')
  expect(stops[1]).toMatchObject({ killed: true, clean: false })
  expect(stops[1].intentionalKill).toBeUndefined()
})
