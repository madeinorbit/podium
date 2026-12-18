/**
 * CONVERSATION LATENCY CHECK (POD-9062): how fast conversations open, follow live and catch up,
 * on the web and phone web builds, against the targets of the user flows (POD-9047, flows F1,
 * F3, F5, F6). Measurement only.
 *
 *   bun --conditions=@podium/source scripts/conversation-latency/run.ts --dry-run
 *   bun --conditions=@podium/source scripts/conversation-latency/run.ts --group=all --runs=1,2
 *   bun --conditions=@podium/source scripts/conversation-latency/run.ts --group=all --run=1
 *   bun --conditions=@podium/source scripts/conversation-latency/run.ts --group=f1-good-on --run=2
 *   bun --conditions=@podium/source scripts/conversation-latency/run.ts --report
 *   bun --conditions=@podium/source scripts/conversation-latency/run.ts --probe[=web|phone]
 *   bun --conditions=@podium/source scripts/conversation-latency/run.ts --cleanup
 *
 * Options: [--root=~/server-data-bench/conversation-latency] [--samples=100]
 *   [--chats=2000x10,20000x10,100000x5] [--no-trace]
 *
 * WHAT RUNS. The built web (`/`) and phone web (`/mobile`) clients (`bun run build:clients`),
 * served by an isolated server (`scripts/server-data-bench/serve.ts`: its own state directory,
 * ports and password, no relay, no telemetry) on a database seeded by
 * `scripts/server-data-bench/seed.ts --chats` and packed by the server's own worker. A headless
 * Chromium reaches the server only through a TCP proxy (`proxy.ts`) that shapes or cuts the
 * link; a fake daemon (`fake-daemon.ts`) in this process is the machine. Clock points are marks
 * and a post-paint frame check installed by this script (`page-probe.ts`), not by app code.
 *
 * GROUPS are units of one VM lease each (see `GROUPS`); `--group=all` runs every group in
 * turn. Results go to `<root>/results/<group>.run<n>.json`; `--report` writes
 * `<root>/report-tables.md` from every result there.
 *
 * Never run it on the operator's host: on an agent VM, through remote-lane.
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { cpus, homedir, hostname, totalmem } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { type Browser, type BrowserContext, chromium, devices, type Page } from '@playwright/test'
import { chatItem, chatMarker, ITEMS_PER_TURN } from '../server-data-bench/chat-corpus'
import { benchEnvironment } from '../server-data-bench/run'
import { type ChatFixture, parseArgs } from '../server-data-bench/seed'
import { FakeDaemon } from './fake-daemon'
import { installLatencyProbe, type WatchResult, type WatchSpec } from './page-probe'
import { GOOD, POOR, type ShapedLink, startShapedLink } from './proxy'
import { ms, needsThirdRun, passes, type Summary, summarize, type Target } from './stats'

const HARNESS = fileURLToPath(new URL('../..', import.meta.url))
const BUN = process.execPath
const PASSWORD = 'server-data-bench-password'
const DEFAULT_CHATS = '2000x10,20000x10,100000x5'
const PG_CONTAINER = 'podium-latency-pg'
const PG_PORT = 56532
const PG_PASSWORD = 'latency-bench'

type Engine = 'sqlite' | 'pg'
type Surface = 'web' | 'phone'
type Flow = 'F1-seen' | 'F1-unseen' | 'F3' | 'F5' | 'F6'
type Link = 'good' | 'poor'

/** Targets of the flows document (POD-9047 transcript-user-flows.md § 5), p75 / p95 in ms. */
export const TARGETS: Record<Flow, Record<Link, Target>> = {
  'F1-seen': { good: { p75: 100, p95: 200 }, poor: { p75: 100, p95: 200 } },
  'F1-unseen': { good: { p75: 300, p95: 1000 }, poor: { p75: 1000, p95: 2500 } },
  F3: { good: { p75: 500, p95: 1500 }, poor: { p75: 1500, p95: 3000 } },
  F5: { good: { p75: 200, p95: 500 }, poor: { p75: 1000, p95: 2500 } },
  F6: { good: { p75: 1000, p95: 3000 }, poor: { p75: 3000, p95: 6000 } },
}

interface Cell {
  readonly id: string
  readonly flow: Flow
  readonly surface: Surface
  readonly size: number
  readonly machine: 'on' | 'off'
  readonly link: Link
  readonly engine: Engine
}

const cellId = (c: Omit<Cell, 'id'>) =>
  `${c.engine}/${c.surface}/${c.flow}/${c.size}/${c.link}/machine-${c.machine}`
const cell = (c: Omit<Cell, 'id'>): Cell => ({ ...c, id: cellId(c) })
const SIZES = [2000, 20_000, 100_000] as const

function f1Cells(engine: Engine, link: Link, machine: 'on' | 'off'): Cell[] {
  const out: Cell[] = []
  for (const size of SIZES) {
    if (link === 'good')
      out.push(cell({ flow: 'F1-seen', surface: 'web', size, machine, link, engine }))
    out.push(cell({ flow: 'F1-unseen', surface: 'web', size, machine, link, engine }))
  }
  return out
}

/** The F1 groups of one engine: one VM lease each, so each stays well under the lane's limit. */
function f1Groups(engine: Engine): Group[] {
  const prefix = engine === 'pg' ? 'pg-' : ''
  return (['good', 'poor'] as const).flatMap((link) =>
    (['off', 'on'] as const).map((machine) => ({
      name: `${prefix}f1-${link}-${machine}`,
      engine,
      cells: f1Cells(engine, link, machine),
    })),
  )
}

interface Group {
  readonly name: string
  readonly engine: Engine
  readonly cells: readonly Cell[]
}

/** One VM lease each. */
export const GROUPS: readonly Group[] = [
  ...f1Groups('sqlite'),
  ...(['good', 'poor'] as const).map((link) => ({
    name: `live-${link}`,
    engine: 'sqlite' as const,
    cells: (['F3', 'F5', 'F6'] as const).map((flow) =>
      cell({ flow, surface: 'web', size: 20_000, machine: 'on', link, engine: 'sqlite' }),
    ),
  })),
  {
    name: 'phone',
    engine: 'sqlite',
    cells: (['F1-seen', 'F1-unseen', 'F3', 'F6'] as const).map((flow) =>
      cell({ flow, surface: 'phone', size: 20_000, machine: 'on', link: 'good', engine: 'sqlite' }),
    ),
  },
  ...f1Groups('pg'),
]

// ---------------------------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------------------------

interface CellResult {
  cell: Cell
  /** ms per sample. */
  samples: number[]
  failed: number
  failures: string[]
  /** F6: connection back → first socket open, ms per sample (reported apart). */
  reconnect?: number[]
  /** F5: samples whose page-up had to wait for older items to load. */
  extra?: Record<string, unknown>
  trace?: string
  /** What the frames showed, for the first samples and the slowest one (see WatchResult.steps). */
  timelines?: { value: number | null; steps: readonly (readonly [number, string])[] }[]
  slowest?: { value: number; steps: readonly (readonly [number, string])[] }
  /** What the page looked like at the first failures (WatchResult.detail). */
  failureDetails?: Record<string, unknown>[]
}

interface GroupResult {
  group: string
  run: number
  sha: string
  host: { name: string; cpus: number; memGiB: number; chromium: string }
  startedAt: string
  finishedAt: string
  samplesPerCell: number
  /** The measuring's own cost per frame, ms. */
  probeCost: { frames: number; mean?: number; p50: number; p95: number; max: number }
  cells: CellResult[]
  notes: string[]
}

// ---------------------------------------------------------------------------------------------
// Infrastructure
// ---------------------------------------------------------------------------------------------

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))
const log = (...parts: unknown[]) => console.error('[latency]', ...parts)

function run(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): string {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? HARNESS,
    env: options.env ?? process.env,
    encoding: 'utf8',
    maxBuffer: 256 << 20,
  })
  if (result.status !== 0)
    throw new Error(
      `${command} ${args.join(' ')} (exit ${result.status}):\n${result.stdout}\n${result.stderr}`,
    )
  return result.stdout
}

function headSha(): string {
  return run('git', ['-C', HARNESS, 'rev-parse', 'HEAD']).trim()
}

function prepareRoot(dir: string): void {
  for (const name of [
    'home',
    'tmp',
    'runtime',
    'cache',
    'config',
    'data',
    'xdg-state',
    'abduco',
    'state',
  ])
    mkdirSync(join(dir, name), { recursive: true, mode: 0o700 })
}

function pgUrl(database: string): string {
  return `postgres://postgres:${PG_PASSWORD}@127.0.0.1:${PG_PORT}/${database}`
}

function serverEnvironment(dir: string, engine: Engine, database?: string): NodeJS.ProcessEnv {
  return {
    ...benchEnvironment(dir),
    PODIUM_DEVELOPMENT: '1',
    ...(engine === 'pg' && database
      ? { PODIUM_DATABASE_URL: pgUrl(database), PODIUM_DATABASE_MIGRATE_AT_BOOT: '1' }
      : {}),
  }
}

interface BenchServer {
  port: number
  child: ChildProcess
  stop(): Promise<void>
}

async function startServer(
  dir: string,
  engine: Engine,
  database?: string,
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<BenchServer> {
  const logPath = join(dir, 'server.ndjson')
  const child = spawn(
    BUN,
    [
      '--conditions=@podium/source',
      join(HARNESS, 'scripts/server-data-bench/serve.ts'),
      `--checkout=${HARNESS}`,
    ],
    {
      cwd: HARNESS,
      env: { ...serverEnvironment(dir, engine, database), ...extraEnv },
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  )
  const lines: string[] = []
  const flush = () => writeFileSync(logPath, lines.join('\n'))
  const ready = new Promise<number>((resolveReady, rejectReady) => {
    const timer = setTimeout(
      () => rejectReady(new Error(`server did not boot in 300 s; see ${logPath}`)),
      300_000,
    )
    createInterface({ input: child.stdout! }).on('line', (line) => {
      lines.push(line)
      if (!line.startsWith('{"benchReady"')) return
      clearTimeout(timer)
      resolveReady(JSON.parse(line).port)
    })
    child.stderr!.on('data', (bytes) => lines.push(String(bytes)))
    child.once('exit', (code) => {
      clearTimeout(timer)
      flush()
      rejectReady(new Error(`server exited ${code} before ready; see ${logPath}`))
    })
  })
  const port = await ready
  const exited = new Promise<void>((done) => child.once('exit', () => done()))
  return {
    port,
    child,
    stop: async () => {
      child.stdin!.write('stop\n')
      const killer = setTimeout(() => {
        try {
          process.kill(-child.pid!, 'SIGKILL')
        } catch {}
      }, 30_000)
      await exited
      clearTimeout(killer)
      flush()
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {}
    },
  }
}

function ensureClients(force: boolean): void {
  const web = join(HARNESS, 'apps/web/dist/index.html')
  const phone = join(HARNESS, 'apps/mobile/dist/index.html')
  const stamped = (dir: string) => {
    try {
      return JSON.parse(readFileSync(join(HARNESS, dir, 'podium-build.json'), 'utf8')).sha as string
    } catch {
      return undefined
    }
  }
  const sha = headSha()
  if (
    !force &&
    existsSync(web) &&
    existsSync(phone) &&
    stamped('apps/web/dist') === sha &&
    stamped('apps/mobile/dist') === sha
  )
    return
  log('building the web and phone clients (bun run build:clients)')
  run(BUN, ['run', 'build:clients'])
}

async function ensurePostgres(): Promise<void> {
  const running = spawnSync('docker', ['inspect', '-f', '{{.State.Running}}', PG_CONTAINER], {
    encoding: 'utf8',
  })
  if (running.stdout.trim() !== 'true') {
    spawnSync('docker', ['rm', '-f', PG_CONTAINER])
    run('docker', [
      'run',
      '-d',
      '--name',
      PG_CONTAINER,
      '-e',
      `POSTGRES_PASSWORD=${PG_PASSWORD}`,
      '-p',
      `127.0.0.1:${PG_PORT}:5432`,
      'postgres:17-bookworm',
      '-c',
      'shared_buffers=512MB',
      '-c',
      'max_connections=200',
      '-c',
      'fsync=on',
    ])
  }
  for (let i = 0; i < 60; i++) {
    const ok = spawnSync('docker', ['exec', PG_CONTAINER, 'pg_isready', '-U', 'postgres'], {
      encoding: 'utf8',
    })
    if (ok.status === 0) return
    await pause(1000)
  }
  throw new Error('postgres container did not become ready')
}

async function pgQuery<T>(database: string, text: string): Promise<T[]> {
  const { default: postgres } = await import('postgres')
  const client = postgres(pgUrl(database), { max: 1, onnotice: () => {} })
  try {
    return (await client.unsafe(text)) as unknown as T[]
  } finally {
    await client.end()
  }
}

// ---------------------------------------------------------------------------------------------
// Template: seeded and packed once per commit, chat plan and engine
// ---------------------------------------------------------------------------------------------

interface Template {
  dir: string
  fixture: ChatFixture
  engine: Engine
  database?: string
}

async function countRows(
  template: Omit<Template, 'fixture'>,
  sessionIds: readonly string[],
): Promise<{ rows: number; packs: number }> {
  const list = sessionIds.map((id) => `'${id}'`).join(',')
  const rowsSql = `SELECT count(*) AS n FROM chat_items WHERE session_id IN (${list})`
  const packsSql = `SELECT count(*) AS n FROM chat_packs WHERE session_id IN (${list})`
  if (template.engine === 'pg') {
    const [rows] = await pgQuery<{ n: string }>(template.database!, rowsSql)
    const [packs] = await pgQuery<{ n: string }>(template.database!, packsSql)
    return { rows: Number(rows!.n), packs: Number(packs!.n) }
  }
  const { Database } = await import('bun:sqlite')
  const db = new Database(join(template.dir, 'state', 'podium.db'), { readonly: true })
  try {
    const rows = db.query(rowsSql).get() as { n: number }
    const packs = db.query(packsSql).get() as { n: number }
    return { rows: rows.n, packs: packs.n }
  } finally {
    db.close()
  }
}

const pgDatabaseOf = (key: string) =>
  `lb_${key.replace(/[^a-z0-9]/gi, '_').toLowerCase()}`.slice(0, 60)

/**
 * What a template depends on: every tracked file but this measuring script's own folder (the
 * server, the clients' data code, the seed). A fix to the measuring keeps the seeded template.
 */
function templateSource(): string {
  const tree = run('git', ['ls-tree', '-r', 'HEAD']).split('\n')
  const kept = tree.filter(
    (line) =>
      !line.endsWith('\tscripts/conversation-latency') &&
      !line.includes('\tscripts/conversation-latency/'),
  )
  return createHash('sha256').update(kept.join('\n')).digest('hex')
}

async function template(root: string, engine: Engine, chats: string): Promise<Template> {
  const sha = templateSource()
  const key = `${sha.slice(0, 12)}-${engine}-${chats.replace(/[^0-9x,]/g, '').replace(/,/g, '_')}`
  const dir = join(root, 'templates', key)
  const database = engine === 'pg' ? pgDatabaseOf(key) : undefined
  const fixturePath = join(dir, 'fixture.json')
  if (existsSync(join(dir, '.ready')))
    return { dir, engine, database, fixture: JSON.parse(readFileSync(fixturePath, 'utf8')) }
  // A template of an older commit with the same spec is stale: the disk holds one at a time.
  const suffix = key.slice(13)
  for (const old of existsSync(join(root, 'templates')) ? readdirSync(join(root, 'templates')) : [])
    if (old !== key && old.slice(13) === suffix) {
      log(`removing the stale template ${old}`)
      rmSync(join(root, 'templates', old), { recursive: true, force: true })
      if (engine === 'pg')
        await pgQuery('postgres', `DROP DATABASE IF EXISTS ${pgDatabaseOf(old)}`).catch(() => {})
    }
  rmSync(dir, { recursive: true, force: true })
  prepareRoot(dir)
  if (engine === 'pg') {
    await ensurePostgres()
    await pgQuery('postgres', `DROP DATABASE IF EXISTS ${database}`)
    await pgQuery('postgres', `CREATE DATABASE ${database}`)
  }
  const started = Date.now()
  log(`seeding ${chats} on ${engine}`)
  // A first boot on the empty state migrates the database and mints the installation's update
  // signing key, which a server that finds enrolled machines needs.
  const boot = await startServer(dir, engine, database)
  await boot.stop()
  run(
    BUN,
    [
      '--conditions=@podium/source',
      join(HARNESS, 'scripts/server-data-bench/seed.ts'),
      `--chats=${chats}`,
      `--checkout=${HARNESS}`,
      `--db=${engine === 'pg' ? pgUrl(database!) : join(dir, 'state', 'podium.db')}`,
      `--out=${fixturePath}`,
    ],
    { env: serverEnvironment(dir, engine, database) },
  )
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as ChatFixture
  log(
    `seeded in ${((Date.now() - started) / 1000).toFixed(0)} s; packing through the server's worker`,
  )
  const packed = fixture.sessions.filter((s) => s.packed).map((s) => s.id)
  const server = await startServer(dir, engine, database)
  try {
    const deadline = Date.now() + 30 * 60_000
    for (;;) {
      const count = await countRows({ dir, engine, database }, packed)
      if (count.rows === 0) {
        log(`packed: ${count.packs} files for ${packed.length} sessions`)
        break
      }
      if (Date.now() > deadline)
        throw new Error(`packing did not finish in 30 min: ${count.rows} rows left`)
      await pause(5000)
    }
  } finally {
    await server.stop()
  }
  rmSync(join(dir, 'state', 'perf'), { recursive: true, force: true })
  writeFileSync(
    join(dir, '.ready'),
    JSON.stringify({ sha, engine, chats, seconds: (Date.now() - started) / 1000 }),
  )
  return { dir, engine, database, fixture }
}

// ---------------------------------------------------------------------------------------------
// The browser side
// ---------------------------------------------------------------------------------------------

/** Placeholders: rows not drawn yet, cold-start shapes, empty states (web and phone). */
const PLACEHOLDERS = [
  '[data-transcript-placeholder]',
  '.transcript-cold',
  '[data-testid="transcript-empty-state"]',
  '[data-testid="transcript-empty"]',
  '[data-testid="bootstrap-placeholder"]',
  // The web's "Earlier transcript" pager: older items not drawn yet above the loaded ones.
  '.transcript-pager',
].join(', ')

interface Rig {
  /** The probe's output folder (screenshots), when probing. */
  probeDir?: string
  readonly origin: string
  readonly link: ShapedLink
  readonly daemon: FakeDaemon
  readonly fixture: ChatFixture
  readonly browser: Browser
  readonly cookie: { name: string; value: string }
}

async function login(serverPort: number): Promise<{ name: string; value: string }> {
  const response = await fetch(`http://127.0.0.1:${serverPort}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD }),
  })
  if (!response.ok) throw new Error(`login failed (${response.status}): ${await response.text()}`)
  const pair = response.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
  const at = pair.indexOf('=')
  if (at <= 0) throw new Error('login returned no cookie')
  return { name: pair.slice(0, at), value: pair.slice(at + 1) }
}

async function newClient(
  rig: Rig,
  surface: Surface,
): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  const pixel = devices['Pixel 7']
  const context = await rig.browser.newContext(
    surface === 'phone'
      ? {
          viewport: pixel.viewport,
          userAgent: pixel.userAgent,
          deviceScaleFactor: pixel.deviceScaleFactor,
          isMobile: true,
          hasTouch: true,
        }
      : { viewport: { width: 1600, height: 1000 } },
  )
  await context.addCookies([
    {
      name: rig.cookie.name,
      value: rig.cookie.value,
      url: rig.origin,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ])
  await context.addInitScript(installLatencyProbe)
  if (surface === 'phone') await context.addInitScript(returningPhone)
  const page = await context.newPage()
  await deferUpdateOffers(page)
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(`page: ${error.message}`))
  if (surface === 'phone') {
    // A phone's CPU: the repository's phone benchmarks run Chromium four times slower.
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  }
  await page.goto(surface === 'phone' ? `${rig.origin}/mobile/issues` : `${rig.origin}/`, {
    waitUntil: 'domcontentloaded',
    timeout: 120_000,
  })
  await appReady(page, surface, rig.fixture)
  return { context, page, errors }
}

/**
 * Open sessions in Chat (`roles.coding.startScreen`), the person's synced setting, set once per
 * server through the web settings page as a person would. A desktop opens a terminal by default.
 */
async function preferChat(rig: Rig): Promise<void> {
  const context = await rig.browser.newContext({ viewport: { width: 1600, height: 1000 } })
  try {
    await context.addCookies([
      {
        name: rig.cookie.name,
        value: rig.cookie.value,
        url: rig.origin,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ])
    const page = await context.newPage()
    await page.goto(`${rig.origin}/settings/agents`, {
      waitUntil: 'domcontentloaded',
      timeout: 120_000,
    })
    const row = page.locator('fieldset[aria-label="Open new sessions in"]')
    const chat = row.getByRole('button', { name: 'Chat', exact: true })
    await chat.click({ timeout: 60_000 })
    await page.waitForFunction(
      () =>
        document
          .querySelector('fieldset[aria-label="Open new sessions in"] button[aria-pressed="true"]')
          ?.textContent?.trim() === 'Chat',
      undefined,
      { timeout: 30_000 },
    )
    // Saved on change; give the write its round trip before the first client app starts.
    await page.waitForTimeout(2000)
  } finally {
    await context.close()
  }
}

/** The app is up and lists the seeded sessions' tasks. */
async function appReady(page: Page, surface: Surface, fixture: ChatFixture): Promise<void> {
  await passGates(page, fixture.sessions[0]!.title)
  void surface
  // Let the first sync settle before the first measured tap.
  await page.waitForTimeout(1500)
}

/**
 * Get past what stands between a fresh client app and its task list, as a person would: the
 * phone's "no agent machine" notice (Review work) and its one-time agent setup, which the fake
 * machine answers with no agents (Install 0 and continue). Resolves once `title` shows.
 */
async function passGates(page: Page, title: string): Promise<string[]> {
  const passed: string[] = []
  const target = page.getByText(title, { exact: true }).first()
  const gates = [
    page.getByRole('button', { name: 'Review work' }),
    page.getByRole('button', { name: /^Install \d+ and continue$/ }),
  ]
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    if (await target.isVisible().catch(() => false)) return passed
    for (const gate of gates) {
      if (await gate.isVisible().catch(() => false)) {
        passed.push(String(await gate.textContent().catch(() => '?')))
        await gate.click({ timeout: 10_000 }).catch(() => {})
      }
    }
    await page.waitForTimeout(250)
  }
  await target.waitFor({ state: 'visible', timeout: 1000 })
  return passed
}

/**
 * A phone that has used this server before finished its one-time agent setup: its answer is
 * stored on the device (`podium.mobile.agent-setup.v1:<profile>`, AsyncStorage, which is
 * localStorage on the web build). The fake machine cannot answer the setup's harness checks.
 */
function returningPhone(): void {
  const read = Storage.prototype.getItem
  Storage.prototype.getItem = function getItem(this: Storage, key: string) {
    const value = read.call(this, key)
    return value === null && key.startsWith('podium.mobile.agent-setup.v1:') ? 'completed' : value
  }
}

/** The web app's update offer covers the transcript: put it off, as the browser tests do. */
async function deferUpdateOffers(page: Page): Promise<void> {
  await page.addLocatorHandler(
    page.getByRole('dialog', { name: 'Podium update', exact: true }),
    async (dialog) => {
      await dialog.getByRole('button', { name: 'Later', exact: true }).click()
    },
  )
}

/** Tap the session's task in the list: the clock starts at the pointer going down. */
async function tapSession(page: Page, surface: Surface, title: string): Promise<void> {
  if (surface === 'phone') {
    if (!page.url().includes('/mobile/issues')) {
      await page.goBack().catch(() => {})
      await page
        .getByText(title, { exact: true })
        .first()
        .waitFor({ state: 'visible', timeout: 30_000 })
    }
    await page.getByText(title, { exact: true }).first().click({ timeout: 30_000 })
    return
  }
  const row = page.locator('[data-testid="unified-issue-row"]', { hasText: title }).first()
  await row.scrollIntoViewIfNeeded({ timeout: 30_000 })
  await row.click({ timeout: 30_000 })
}

async function watch(
  page: Page,
  spec: WatchSpec,
  afterArm?: () => Promise<void>,
): Promise<WatchResult> {
  await page.evaluate((s) => (window as any).__lb.watch(s), spec)
  if (afterArm) await afterArm()
  return (await page.evaluate(() => (window as any).__lb.result())) as WatchResult
}

/** One wheel gesture of a page up over the transcript, where the armed page-up check asks. */
async function pageUpGesture(page: Page): Promise<void> {
  const point = (await page.evaluate(() => (window as any).__lb.gesturePoint())) as
    | { x: number; y: number; page: number }
    | undefined
  if (!point) return
  await page.mouse.move(point.x, point.y)
  await page.mouse.wheel(0, -point.page)
}

const costs: number[] = []
async function collectCosts(page: Page): Promise<void> {
  const got = (await page.evaluate(() => (window as any).__lb.costs()).catch(() => [])) as number[]
  for (const c of got) costs.push(c)
}

// ---------------------------------------------------------------------------------------------
// The flows
// ---------------------------------------------------------------------------------------------

function sessionsOf(fixture: ChatFixture, size: number) {
  return fixture.sessions.filter((s) => s.size === size)
}

function rotate<T>(list: readonly T[], by: number): T[] {
  const k = ((by % list.length) + list.length) % list.length
  return [...list.slice(k), ...list.slice(0, k)]
}

interface Collected {
  [cellId: string]: CellResult
}

function slot(collected: Collected, c: Cell): CellResult {
  const found = collected[c.id]
  if (found) return found
  const fresh: CellResult = { cell: c, samples: [], failed: 0, failures: [] }
  collected[c.id] = fresh
  return fresh
}

function record(result: CellResult, outcome: WatchResult, value?: number): void {
  const steps = outcome.steps ?? []
  const measured = outcome.ok && value !== undefined && Number.isFinite(value) ? value : null
  result.timelines ??= []
  if (result.timelines.length < 5) result.timelines.push({ value: measured, steps })
  if (measured !== null && measured > (result.slowest?.value ?? -1))
    result.slowest = { value: measured, steps }
  if (measured !== null) result.samples.push(measured)
  else {
    result.failed++
    if (result.failures.length < 10) result.failures.push(outcome.reason ?? 'not measured')
    result.failureDetails ??= []
    if (outcome.detail && result.failureDetails.length < 5)
      result.failureDetails.push(outcome.detail)
  }
}

/**
 * F1: a fresh client app per round (nothing seen, nothing stored on the device), warmed up;
 * every session of the size is opened once (unseen), then once more in the same order (seen).
 * Between two opens of one session every other session of the size was opened, so a seen open
 * comes back past the client app's warm set of open conversations (3 on desktop, 2 on a phone)
 * to what the device stored.
 */
async function measureF1(
  rig: Rig,
  cells: readonly Cell[],
  samples: number,
  collected: Collected,
): Promise<void> {
  const first = cells[0]!
  const { size, link, surface } = first
  const unseen = cells.find((c) => c.flow === 'F1-unseen')
  const seen = cells.find((c) => c.flow === 'F1-seen')
  const sessions = sessionsOf(rig.fixture, size)
  for (let round = 0; ; round++) {
    const needUnseen =
      unseen && slot(collected, unseen).samples.length + slot(collected, unseen).failed < samples
    const needSeen =
      seen && slot(collected, seen).samples.length + slot(collected, seen).failed < samples
    if (!needUnseen && !needSeen) return
    const client = await newClient(rig, surface)
    try {
      rig.link.profile = link === 'poor' ? POOR : GOOD
      const order = rotate(sessions, round)
      for (const pass of ['unseen', 'seen'] as const) {
        const target = pass === 'unseen' ? unseen : seen
        for (const session of order) {
          const outcome = await watch(
            client.page,
            {
              marker: session.newestMarker,
              placeholders: PLACEHOLDERS,
              start: 'tap',
              timeoutMs: 30_000,
            },
            () => tapSession(client.page, surface, session.title),
          )
          if (
            target &&
            slot(collected, target).samples.length + slot(collected, target).failed < samples
          )
            record(slot(collected, target), outcome, outcome.readableAt! - outcome.startedAt)
          await client.page.waitForTimeout(400)
        }
        if (!seen) break
      }
      await collectCosts(client.page)
    } finally {
      rig.link.profile = GOOD
      await client.context.close()
    }
  }
}

/** Items after the seeded ones, as the agent goes on: whole turns, numbered on. */
class LiveTurns {
  private next: number
  /** The marker of the newest marked item sent so far (empty before the first). */
  lastMarked = ''

  constructor(
    private readonly tag: string,
    start: number,
  ) {
    this.next = start
  }
  /** The marker of the next item that carries one. */
  peekMarked(): string {
    let n = this.next
    while (n % ITEMS_PER_TURN === 2 || n % ITEMS_PER_TURN === 3) n++
    return chatMarker(this.tag, n)
  }
  /** Emit items up to and including the next item that carries a marker; answers it. */
  emitMarked(daemon: FakeDaemon, sessionId: string): { marker: string; sentAt: number } {
    for (;;) {
      const n = this.next++
      const item = chatItem(this.tag, n, new Date().toISOString())
      const sentAt = daemon.emit(sessionId, item)
      if (n % ITEMS_PER_TURN !== 2 && n % ITEMS_PER_TURN !== 3) {
        this.lastMarked = chatMarker(this.tag, n)
        return { marker: this.lastMarked, sentAt }
      }
    }
  }
  emitTurns(daemon: FakeDaemon, sessionId: string, items: number): string {
    let marker = ''
    for (let i = 0; i < items; i++) {
      const n = this.next++
      daemon.emit(sessionId, chatItem(this.tag, n, new Date().toISOString()))
      if (n % ITEMS_PER_TURN !== 2 && n % ITEMS_PER_TURN !== 3) marker = chatMarker(this.tag, n)
    }
    if (marker) this.lastMarked = marker
    return marker
  }
}

async function openForLive(
  rig: Rig,
  surface: Surface,
  session: ChatFixture['sessions'][number],
  newest: string,
) {
  const client = await newClient(rig, surface)
  const opened = await watch(
    client.page,
    { marker: newest, placeholders: PLACEHOLDERS, start: 'tap', timeoutMs: 60_000 },
    () => tapSession(client.page, surface, session.title),
  )
  if (!opened.ok) throw new Error(`could not open ${session.title}: ${opened.reason}`)
  // Following: the follow's catch-up is done before the first live sample.
  await client.page.waitForTimeout(2000)
  return client
}

/** F3: an item leaves the fake daemon → it is drawn, read off one clock. */
async function measureF3(
  rig: Rig,
  c: Cell,
  session: ChatFixture['sessions'][number],
  turns: LiveTurns,
  newest: string,
  samples: number,
  collected: Collected,
): Promise<void> {
  const client = await openForLive(rig, c.surface, session, newest)
  try {
    rig.link.profile = c.link === 'poor' ? POOR : GOOD
    await client.page.waitForTimeout(1000)
    const out = slot(collected, c)
    while (out.samples.length + out.failed < samples) {
      const { result, sentAt } = await watchLive(client.page, rig.daemon, session.id, turns)
      record(out, result, result.ok ? result.readableEpoch! - sentAt : undefined)
      // Items come at irregular moments, so they do not lock onto the frame clock.
      await client.page.waitForTimeout(600 + Math.random() * 600)
    }
    await collectCosts(client.page)
  } finally {
    rig.link.profile = GOOD
    await client.context.close()
  }
}

/** Arm the frame check on the marker of the next marked item, then emit up to that item. */
async function watchLive(
  page: Page,
  daemon: FakeDaemon,
  sessionId: string,
  turns: LiveTurns,
): Promise<{ result: WatchResult; sentAt: number }> {
  let sentAt = Number.NaN
  const result = await watch(
    page,
    { marker: turns.peekMarked(), placeholders: PLACEHOLDERS, start: 'now', timeoutMs: 15_000 },
    async () => {
      sentAt = turns.emitMarked(daemon, sessionId).sentAt
    },
  )
  return { result, sentAt }
}

/** F5: one page up at a time from the newest screen; the page above readable. */
async function measureF5(
  rig: Rig,
  c: Cell,
  session: ChatFixture['sessions'][number],
  samples: number,
  collected: Collected,
) {
  const client = await openForLive(rig, c.surface, session, session.newestMarker)
  const out = slot(collected, c)
  try {
    rig.link.profile = c.link === 'poor' ? POOR : GOOD
    await client.page.waitForTimeout(1000)
    let waited = 0
    while (out.samples.length + out.failed < samples) {
      const outcome = await watch(
        client.page,
        {
          marker: session.newestMarker,
          placeholders: PLACEHOLDERS,
          start: 'now',
          timeoutMs: 30_000,
          pageUp: true,
        },
        () => pageUpGesture(client.page),
      )
      const value = outcome.ok ? outcome.readableAt! - outcome.startedAt : undefined
      if (value !== undefined && value > 50) waited++
      record(out, outcome, value)
      // Reading pace: a page every 0.8 to 1.2 s.
      await client.page.waitForTimeout(800 + Math.random() * 400)
    }
    out.extra = { ...(out.extra ?? {}), samplesOver50ms: waited }
    await collectCosts(client.page)
  } finally {
    rig.link.profile = GOOD
    await client.context.close()
  }
}

/**
 * F6: the link is cut with the chat open, the agent writes 20 items meanwhile, the link comes
 * back. Clock: the first socket the page opens after the link is back → the last of those items
 * drawn. The time from the link coming back to that socket opening (the client app's reconnect
 * back-off) is kept apart.
 */
async function measureF6(
  rig: Rig,
  c: Cell,
  session: ChatFixture['sessions'][number],
  turns: LiveTurns,
  newest: string,
  samples: number,
  collected: Collected,
) {
  const client = await openForLive(rig, c.surface, session, newest)
  const out = slot(collected, c)
  out.reconnect ??= []
  try {
    rig.link.profile = c.link === 'poor' ? POOR : GOOD
    await client.page.waitForTimeout(1000)
    while (out.samples.length + out.failed < samples) {
      rig.link.cut()
      await client.page.waitForTimeout(2000)
      const marker = turns.emitTurns(rig.daemon, session.id, 20)
      await client.page.waitForTimeout(1000)
      await client.page.evaluate(() => (window as any).__lb.clearMarks())
      const restoredAt = Date.now()
      const outcome = await watch(
        client.page,
        { marker, placeholders: PLACEHOLDERS, start: 'now', timeoutMs: 60_000 },
        async () => rig.link.restore(),
      )
      const marks = (await client.page.evaluate(() => (window as any).__lb.marks())) as {
        name: string
        at: number
      }[]
      const origin = (await client.page.evaluate(() => performance.timeOrigin)) as number
      const open = marks
        .filter((m) => m.name === 'lb:socket-open')
        .map((m) => m.at)
        .sort((a, b) => a - b)[0]
      if (outcome.ok && open !== undefined) {
        record(out, outcome, Math.max(0, outcome.readableAt! - open))
        out.reconnect.push(origin + open - restoredAt)
      } else
        record(out, outcome.ok ? { ...outcome, ok: false, reason: 'no socket opened' } : outcome)
      await client.page.waitForTimeout(1500)
    }
    await collectCosts(client.page)
  } finally {
    rig.link.restore()
    rig.link.profile = GOOD
    await client.context.close()
  }
}

/** One extra sample of a cell under a Chromium trace: what a miss's issue links to. */
async function traceCell(
  rig: Rig,
  c: Cell,
  outDir: string,
  turns: LiveTurns,
  newest: string,
): Promise<string | undefined> {
  const session = sessionsOf(rig.fixture, c.size)[c.flow === 'F1-seen' ? 1 : 0]!
  const client = await newClient(rig, c.surface)
  const path = join(outDir, `${c.id.replace(/\//g, '_')}.trace.json.gz`)
  mkdirSync(outDir, { recursive: true })
  try {
    rig.link.profile = c.link === 'poor' ? POOR : GOOD
    if (c.flow === 'F1-seen') {
      for (const s of [
        session,
        ...sessionsOf(rig.fixture, c.size).filter((s) => s.id !== session.id),
      ])
        await watch(
          client.page,
          { marker: s.newestMarker, placeholders: PLACEHOLDERS, start: 'tap', timeoutMs: 30_000 },
          () => tapSession(client.page, c.surface, s.title),
        )
    }
    await rig.browser.startTracing(client.page, {
      screenshots: true,
      categories: [
        'devtools.timeline',
        'disabled-by-default-devtools.timeline',
        'blink.user_timing',
        'v8.execute',
        'loading',
        // Sampled JS stacks: with the build's source maps they name the hot functions.
        'disabled-by-default-v8.cpu_profiler',
      ],
    })
    if (c.flow.startsWith('F1')) {
      await watch(
        client.page,
        {
          marker: session.newestMarker,
          placeholders: PLACEHOLDERS,
          start: 'tap',
          timeoutMs: 30_000,
        },
        () => tapSession(client.page, c.surface, session.title),
      )
    } else {
      await watch(
        client.page,
        { marker: newest, placeholders: PLACEHOLDERS, start: 'tap', timeoutMs: 60_000 },
        () => tapSession(client.page, c.surface, session.title),
      )
      await client.page.waitForTimeout(1500)
      if (c.flow === 'F3') {
        await watchLive(client.page, rig.daemon, session.id, turns)
      } else if (c.flow === 'F5') {
        for (let i = 0; i < 5; i++)
          await watch(
            client.page,
            {
              marker: newest,
              placeholders: PLACEHOLDERS,
              start: 'now',
              timeoutMs: 30_000,
              pageUp: true,
            },
            () => pageUpGesture(client.page),
          )
      } else if (c.flow === 'F6') {
        rig.link.cut()
        await client.page.waitForTimeout(2000)
        const marker = turns.emitTurns(rig.daemon, session.id, 20)
        await client.page.waitForTimeout(1000)
        await watch(
          client.page,
          { marker, placeholders: PLACEHOLDERS, start: 'now', timeoutMs: 60_000 },
          async () => rig.link.restore(),
        )
      }
    }
    const buffer = await rig.browser.stopTracing()
    writeFileSync(path, gzipSync(buffer))
    return path
  } catch (error) {
    log(`trace of ${c.id} failed: ${String(error)}`)
    return undefined
  } finally {
    rig.link.restore()
    rig.link.profile = GOOD
    await client.context.close()
  }
}

// ---------------------------------------------------------------------------------------------
// A group
// ---------------------------------------------------------------------------------------------

/** Rough seconds a group takes, for the dry run (per sample, per client app start). */
export function estimateSeconds(
  group: Group,
  samples: number,
  fixture?: { sizes: Record<number, number> },
): number {
  const perSize = (size: number) => fixture?.sizes[size] ?? (size === 100_000 ? 5 : 10)
  let seconds = 120 // server boot, warm-up, daemon
  for (const c of group.cells) {
    const k = perSize(c.size)
    const opens = c.flow === 'F1-seen' || c.flow === 'F1-unseen'
    if (opens) {
      // A client app start (~6 s) per k samples; an open (~1.5 s, poor ~4 s) per sample.
      const perOpen = c.link === 'poor' ? 4 : 1.5
      const pair = group.cells.some(
        (o) => o !== c && o.size === c.size && o.machine === c.machine && o.flow !== c.flow,
      )
      seconds += (samples / k) * (pair && c.flow === 'F1-seen' ? 0 : 6) + samples * (perOpen + 0.4)
    } else if (c.flow === 'F3') seconds += 10 + samples * (c.link === 'poor' ? 2.5 : 1.5)
    else if (c.flow === 'F5') seconds += 10 + samples * (c.link === 'poor' ? 2.5 : 1.3)
    else seconds += 10 + samples * (c.link === 'poor' ? 9 : 6.5)
    seconds += 15 // the traced sample
  }
  return Math.round(seconds)
}

async function runGroup(
  root: string,
  group: Group,
  runNumber: number,
  samples: number,
  chats: string,
  trace: boolean,
): Promise<GroupResult> {
  // What is measured so far, kept on disk per cell: a run cut short still leaves its cells.
  const checkpoint = () =>
    writeFileSync(
      join(root, 'results', `${group.name}.run${runNumber}.json.partial`),
      JSON.stringify(Object.values(collected), null, 1),
    )
  const startedAt = new Date().toISOString()
  ensureClients(false)
  const tpl = await template(root, group.engine, chats)
  const dir = join(root, 'runs', `${group.name}.run${runNumber}`)
  rmSync(dir, { recursive: true, force: true })
  cpSync(tpl.dir, dir, { recursive: true })
  rmSync(join(dir, '.ready'), { force: true })
  const notes: string[] = []
  // Postgres: a copy of the template database per run, as the state directory is copied.
  const database = tpl.database ? `${tpl.database.slice(0, 50)}_run` : undefined
  if (tpl.database && database) {
    await ensurePostgres()
    await pgQuery('postgres', `DROP DATABASE IF EXISTS ${database}`)
    await pgQuery('postgres', `CREATE DATABASE ${database} TEMPLATE ${tpl.database}`)
  }
  const server = await startServer(dir, tpl.engine, database)
  const link = await startShapedLink(server.port)
  const origin = `http://127.0.0.1:${link.port}`
  const browser = await chromium.launch({
    headless: true,
    // Without smooth scrolling a wheel gesture lands at once: the page-up clock is the app's.
    // Only where pages are turned, so every other flow runs as in a default browser.
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      ...(group.cells.some((c) => c.flow === 'F5') ? ['--disable-smooth-scrolling'] : []),
    ],
  })
  const daemon = new FakeDaemon({
    port: server.port,
    machine: tpl.fixture.machine,
    sessionIds: tpl.fixture.sessions.map((s) => s.id),
  })
  const rig: Rig = {
    origin,
    link,
    daemon,
    fixture: tpl.fixture,
    browser,
    cookie: await login(server.port),
  }
  const collected: Collected = {}
  costs.length = 0
  try {
    await preferChat(rig)
    const offCells = group.cells.filter((c) => c.machine === 'off')
    const onCells = group.cells.filter((c) => c.machine === 'on')
    for (const [machine, cells] of [
      ['off', offCells],
      ['on', onCells],
    ] as const) {
      if (cells.length === 0) continue
      if (machine === 'on' && !daemon.open) {
        await daemon.connect()
        await pause(3000)
      }
      const f1 = cells.filter((c) => c.flow.startsWith('F1'))
      for (const size of SIZES) {
        const bySize = f1.filter((c) => c.size === size)
        if (bySize.length === 0) continue
        log(
          `${group.name}: F1 ${size} machine ${machine} (${bySize.map((c) => c.flow + '/' + c.link).join(', ')})`,
        )
        await measureF1(rig, bySize, samples, collected)
        checkpoint()
      }
      for (const c of cells.filter((c) => !c.flow.startsWith('F1'))) {
        log(`${group.name}: ${c.id}`)
        const pool = sessionsOf(rig.fixture, c.size)
        const session = pool[c.flow === 'F3' ? 2 : c.flow === 'F5' ? 3 : 4]!
        const turns = new LiveTurns(
          session.tag,
          session.size + 1_000_000 * (1 + group.cells.indexOf(c)),
        )
        if (c.flow === 'F5') await measureF5(rig, c, session, samples, collected)
        else {
          // The newest item of a live session moves: the last one emitted, or the seeded one.
          const newest = liveNewest.get(session.id) ?? session.newestMarker
          if (c.flow === 'F3') {
            await measureF3(rig, c, session, turns, newest, samples, collected)
          } else await measureF6(rig, c, session, turns, newest, samples, collected)
          liveNewest.set(session.id, turns.emitMarked(daemon, session.id).marker)
          await pause(1000)
        }
        checkpoint()
      }
      if (trace)
        for (const c of cells) {
          const pool = sessionsOf(rig.fixture, c.size)
          const session = pool[c.flow === 'F3' ? 2 : c.flow === 'F5' ? 3 : c.flow === 'F6' ? 4 : 0]!
          const turns = new LiveTurns(
            session.tag,
            session.size + 50_000_000 + group.cells.indexOf(c) * 1000,
          )
          const newest = liveNewest.get(session.id) ?? session.newestMarker
          const path = await traceCell(
            rig,
            c,
            join(root, 'traces', `${group.name}.run${runNumber}`),
            turns,
            newest,
          ).catch(() => undefined)
          if (path) slot(collected, c).trace = path
          if (c.flow === 'F3' || c.flow === 'F6') {
            liveNewest.set(session.id, turns.emitMarked(daemon, session.id).marker)
            await pause(1000)
          }
        }
    }
  } finally {
    daemon.close()
    await browser.close()
    await link.close()
    await server.stop()
  }
  if (Object.keys(daemon.received).length > 0)
    notes.push(`fake daemon received: ${JSON.stringify(daemon.received)}`)
  const sorted = [...costs].sort((a, b) => a - b)
  const pick = (p: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? Number.NaN
  rmSync(join(dir, 'state'), { recursive: true, force: true })
  if (database) await pgQuery('postgres', `DROP DATABASE IF EXISTS ${database}`).catch(() => {})
  return {
    group: group.name,
    run: runNumber,
    sha: headSha(),
    host: {
      name: hostname(),
      cpus: cpus().length,
      memGiB: Math.round(totalmem() / 2 ** 30),
      chromium: chromium.name(),
    },
    startedAt,
    finishedAt: new Date().toISOString(),
    samplesPerCell: samples,
    probeCost: {
      frames: sorted.length,
      mean: sorted.reduce((a, b) => a + b, 0) / Math.max(1, sorted.length),
      p50: pick(0.5),
      p95: pick(0.95),
      max: sorted.at(-1) ?? Number.NaN,
    },
    cells: group.cells.map((c) => slot(collected, c)),
    notes,
  }
}

const liveNewest = new Map<string, string>()

// ---------------------------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------------------------

export function report(root: string): string {
  const dir = join(root, 'results')
  const results = (existsSync(dir) ? readdirSync(dir) : [])
    .filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')) as GroupResult)
    .sort((a, b) => a.group.localeCompare(b.group) || a.run - b.run)
  const byCell = new Map<
    string,
    { cell: Cell; runs: Array<{ run: number; summary: Summary; result: CellResult }> }
  >()
  for (const result of results)
    for (const r of result.cells) {
      const entry = byCell.get(r.cell.id) ?? { cell: r.cell, runs: [] }
      entry.runs.push({ run: result.run, summary: summarize(r.samples, r.failed), result: r })
      byCell.set(r.cell.id, entry)
    }
  const lines: string[] = []
  lines.push('| Cell | Run | n | p50 | p75 | p95 | Target p75 / p95 | Result |')
  lines.push('|---|---|---|---|---|---|---|---|')
  const thirds: string[] = []
  for (const { cell: c, runs } of byCell.values()) {
    const target = TARGETS[c.flow][c.link]
    for (const { run, summary } of runs) {
      lines.push(
        `| ${c.id} | ${run} | ${summary.n}${summary.failed ? ` (+${summary.failed} failed)` : ''} | ${ms(summary.p50)} | ${ms(summary.p75)} | ${ms(summary.p95)} | ${target.p75} / ${target.p95} | ${passes(summary, target) ? 'pass' : 'MISS'} |`,
      )
    }
    const [a, b] = runs
    if (a && b && runs.length === 2 && needsThirdRun(a.summary, b.summary)) thirds.push(c.id)
  }
  const extras: string[] = []
  for (const { cell: c, runs } of byCell.values())
    for (const { run, result } of runs) {
      if (result.reconnect?.length) {
        const r = summarize(result.reconnect)
        extras.push(
          `| ${c.id} | ${run} | link back → socket open | ${ms(r.p50)} | ${ms(r.p75)} | ${ms(r.p95)} |`,
        )
      }
      if (result.extra) extras.push(`| ${c.id} | ${run} | ${JSON.stringify(result.extra)} | | | |`)
      if (result.failures.length)
        extras.push(
          `| ${c.id} | ${run} | failures: ${[...new Set(result.failures)].join('; ')} | | | |`,
        )
    }
  const costLines = results.map(
    (r) =>
      `| ${r.group} | ${r.run} | ${r.probeCost.frames} | ${r.probeCost.mean?.toFixed(3) ?? '–'} | ${r.probeCost.p50.toFixed(3)} | ${r.probeCost.p95.toFixed(3)} | ${r.probeCost.max.toFixed(3)} |`,
  )
  const runs = results.map(
    (r) =>
      `| ${r.group} | ${r.run} | ${r.sha.slice(0, 10)} | ${r.host.name} (${r.host.cpus} CPU, ${r.host.memGiB} GiB) | ${r.startedAt} | ${r.finishedAt} | ${r.notes.join('; ')} |`,
  )
  return [
    '## Cells',
    '',
    ...lines,
    '',
    '## Third runs due (p95 differs by more than 20 %)',
    '',
    thirds.length ? thirds.map((id) => `- ${id}`).join('\n') : 'None.',
    '',
    '## Beside the clock',
    '',
    '| Cell | Run | What | p50 | p75 | p95 |',
    '|---|---|---|---|---|---|',
    ...extras,
    '',
    '## Cost of the measuring, ms per frame',
    '',
    '| Group | Run | Frames | mean | p50 | p95 | max |',
    '|---|---|---|---|---|---|---|',
    ...costLines,
    '',
    '## Runs',
    '',
    '| Group | Run | Commit | Host | Started | Finished | Notes |',
    '|---|---|---|---|---|---|---|',
    ...runs,
    '',
  ].join('\n')
}

// ---------------------------------------------------------------------------------------------
// Probe: learn the screens once, with screenshots
// ---------------------------------------------------------------------------------------------

async function probe(root: string, surfaces: readonly Surface[]): Promise<void> {
  ensureClients(false)
  const tpl = await template(root, 'sqlite', '2000x3,20000x2')
  const dir = join(root, 'runs', 'probe')
  rmSync(dir, { recursive: true, force: true })
  cpSync(tpl.dir, dir, { recursive: true })
  const out = join(root, 'probe')
  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  const server = await startServer(dir, 'sqlite', undefined, { PODIUM_LOG_LEVEL: 'debug' })
  const link = await startShapedLink(server.port)
  const browser = await chromium.launch({
    headless: true,
    // Without smooth scrolling a wheel gesture lands at once: the page-up clock is the app's.
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-smooth-scrolling'],
  })
  const daemon = new FakeDaemon({
    port: server.port,
    machine: tpl.fixture.machine,
    sessionIds: tpl.fixture.sessions.map((s) => s.id),
  })
  const rig: Rig = {
    probeDir: out,
    origin: `http://127.0.0.1:${link.port}`,
    link,
    daemon,
    fixture: tpl.fixture,
    browser,
    cookie: await login(server.port),
  }
  const info: Record<string, unknown> = {
    fixture: tpl.fixture.sessions.map((s) => [s.title, s.size, s.packed, s.newestMarker]),
  }
  try {
    info.packs = await countRows(
      tpl,
      tpl.fixture.sessions.map((s) => s.id),
    )
    try {
      await daemon.connect()
    } catch (error) {
      info.daemonError = String(error)
    }
    info.daemonTrail = daemon.trail
    try {
      await preferChat(rig)
      info.preferChat = 'ok'
    } catch (error) {
      info.preferChat = String(error)
    }
    await pause(2000)
    const live = tpl.fixture.sessions[0]!
    const turns = new LiveTurns(live.tag, live.size)
    const emitted = daemon.open ? turns.emitTurns(daemon, live.id, 5) : live.newestMarker
    await pause(3000)
    info.daemonReceived = { ...daemon.received }
    info.afterEmit = await countRows({ dir, engine: 'sqlite' }, [live.id])
    for (const surface of surfaces) {
      const page = await (
        await browser.newContext(
          surface === 'phone'
            ? { ...devices['Pixel 7'] }
            : { viewport: { width: 1600, height: 1000 } },
        )
      ).newPage()
      await page.context().addCookies([
        {
          name: rig.cookie.name,
          value: rig.cookie.value,
          url: rig.origin,
          httpOnly: true,
          sameSite: 'Lax',
        },
      ])
      await page.context().addInitScript(installLatencyProbe)
      if (surface === 'phone') await page.context().addInitScript(returningPhone)
      await deferUpdateOffers(page)
      const errors: string[] = []
      page.on('pageerror', (e) => errors.push(e.message))
      page.on('console', (m) => {
        if (m.type() === 'error' && errors.length < 30) errors.push(`console: ${m.text()}`)
      })
      await page.goto(surface === 'phone' ? `${rig.origin}/mobile/issues` : `${rig.origin}/`, {
        waitUntil: 'domcontentloaded',
      })
      await page.waitForTimeout(8000)
      await page.screenshot({ path: join(out, `${surface}-home.png`) })
      const gates = await passGates(page, live.title).catch((e) => [`failed: ${String(e)}`])
      await page.screenshot({ path: join(out, `${surface}-listed.png`) })
      const titleVisible = await page
        .getByText(live.title, { exact: true })
        .first()
        .isVisible()
        .catch(() => false)
      const testIds = await page.evaluate(() =>
        Array.from(
          new Set(
            Array.from(document.querySelectorAll('[data-testid]')).map((e) =>
              e.getAttribute('data-testid'),
            ),
          ),
        ).slice(0, 200),
      )
      const s = { gates, titleVisible, testIds, url: page.url(), errors: [] as string[] } as Record<
        string,
        unknown
      >
      try {
        const result = await watch(
          page,
          { marker: emitted, placeholders: PLACEHOLDERS, start: 'tap', timeoutMs: 30_000 },
          () => tapSession(page, surface, live.title),
        )
        s.open = result
      } catch (error) {
        s.openError = String(error)
      }
      await page.waitForTimeout(3000)
      await page.screenshot({ path: join(out, `${surface}-chat.png`) })
      s.urlAfter = page.url()
      s.marks = await page.evaluate(() => (window as any).__lb.marks())
      s.scroller = await page.evaluate((marker) => {
        const found = document.evaluate(
          `//text()[contains(., ${JSON.stringify(marker)})]`,
          document.body,
          null,
          XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
          null,
        )
        const chain: string[] = []
        const el = found.snapshotItem(found.snapshotLength - 1)?.parentElement
        for (let node = el; node && chain.length < 25; node = node.parentElement) {
          const st = getComputedStyle(node)
          chain.push(
            `${node.tagName.toLowerCase()} testid=${node.getAttribute('data-testid') ?? ''} row=${node.getAttribute('data-transcript-row') ?? ''} class=${(node.className || '').toString().slice(0, 60)} overflowY=${st.overflowY} sh=${node.scrollHeight} ch=${node.clientHeight}`,
          )
        }
        return { hits: found.snapshotLength, chain }
      }, emitted)
      s.testIdsAfter = await page.evaluate(() =>
        Array.from(
          new Set(
            Array.from(document.querySelectorAll('[data-testid]')).map((e) =>
              e.getAttribute('data-testid'),
            ),
          ),
        ).slice(0, 300),
      )
      s.costs = await page.evaluate(() => (window as any).__lb.costs())
      s.errors = errors
      info[surface] = s
      await page.context().close()
    }
    info.flows = await probeFlows(rig, surfaces)
  } finally {
    daemon.close()
    await browser.close()
    await link.close()
    await server.stop()
    writeFileSync(join(out, 'probe.json'), JSON.stringify(info, null, 2))
    console.log(JSON.stringify(info, null, 2))
  }
}

/** A few samples of every flow on both surfaces, through the measuring code itself. */
async function probeFlows(
  rig: Rig,
  surfaces: readonly Surface[],
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {}
  const small = sessionsOf(rig.fixture, 2000)
  const big = sessionsOf(rig.fixture, 20_000)
  const at = (flow: Flow, surface: Surface, size: number) =>
    cell({ flow, surface, size, machine: 'on', link: 'good', engine: 'sqlite' })
  const step = async (name: string, body: (collected: Collected) => Promise<void>) => {
    const collected: Collected = {}
    const started = Date.now()
    try {
      await body(collected)
    } catch (error) {
      out[`${name}.error`] = String(error).slice(0, 2000)
    }
    out[name] = {
      seconds: Math.round((Date.now() - started) / 1000),
      cells: Object.values(collected).map((r) => ({
        id: r.cell.id,
        samples: r.samples.map((v) => Math.round(v)),
        failed: r.failed,
        failures: r.failures,
        reconnect: r.reconnect?.map((v) => Math.round(v)),
        extra: r.extra,
        timelines: r.timelines,
      })),
    }
    log(`probe ${name}: ${JSON.stringify(out[name])}`)
  }
  // One live session for both surfaces: its items go on numbering where the last step stopped.
  const liveSession = small[1]!
  const turns = new LiveTurns(liveSession.tag, liveSession.size)
  let newest = liveSession.newestMarker
  for (const surface of surfaces) {
    await step(`${surface}.F1-2000`, (c) =>
      measureF1(rig, [at('F1-unseen', surface, 2000), at('F1-seen', surface, 2000)], 3, c),
    )
    await step(`${surface}.F1-20000`, (c) =>
      measureF1(rig, [at('F1-unseen', surface, 20_000), at('F1-seen', surface, 20_000)], 2, c),
    )
    await step(`${surface}.F3`, (c) =>
      measureF3(rig, at('F3', surface, 2000), liveSession, turns, newest, 4, c),
    )
    newest = turns.lastMarked
    await step(`${surface}.F6`, (c) =>
      measureF6(rig, at('F6', surface, 2000), liveSession, turns, newest, 2, c),
    )
    newest = turns.lastMarked
    if (surface === 'web') await probeDeepPaging(rig, big[0]!, out)
  }
  out.costs = summarizeCosts()
  return out
}

/** Page up far back through a packed conversation; screenshots where paging stops. */
async function probeDeepPaging(
  rig: Rig,
  session: ChatFixture['sessions'][number],
  out: Record<string, unknown>,
): Promise<void> {
  const client = await openForLive(rig, 'web', session, session.newestMarker)
  const pages: unknown[] = []
  let shot = 0
  try {
    for (let i = 0; i < 90; i++) {
      const r = await watch(
        client.page,
        {
          marker: session.newestMarker,
          placeholders: PLACEHOLDERS,
          start: 'now',
          timeoutMs: 15_000,
          pageUp: true,
        },
        () => pageUpGesture(client.page),
      )
      const state = await client.page.evaluate(() => {
        const rows = document.querySelectorAll('[data-transcript-row]')
        return {
          rows: rows.length,
          first: rows[0]?.getAttribute('data-transcript-row'),
          text: (rows[0]?.textContent ?? '').slice(0, 60),
        }
      })
      pages.push({
        i,
        ok: r.ok,
        ms: r.ok ? Math.round(r.readableAt! - r.startedAt) : r.reason,
        detail: r.detail,
        ...state,
      })
      if (!r.ok && shot < 2) {
        await client.page.screenshot({
          path: join(rig.probeDir ?? '.', `web-paging-stop-${shot++}.png`),
        })
      }
      await client.page.waitForTimeout(500)
    }
  } finally {
    await client.context.close()
  }
  out['web.F5-deep'] = pages
  log(`probe web.F5-deep: ${JSON.stringify(pages).slice(0, 6000)}`)
}

function summarizeCosts(): { frames: number; p50: number; p95: number; max: number } {
  const sorted = [...costs].sort((a, b) => a - b)
  const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0
  return { frames: sorted.length, p50: q(0.5), p95: q(0.95), max: sorted.at(-1) ?? 0 }
}

// ---------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const root = resolve(args.root ?? join(homedir(), 'server-data-bench', 'conversation-latency'))
  if (!root.includes('server-data-bench'))
    throw new Error('--root must be inside a server-data-bench directory')
  mkdirSync(root, { recursive: true })
  const samples = Number(args.samples ?? 100)
  const chats = args.chats ?? DEFAULT_CHATS
  if (args.cleanup) {
    spawnSync('docker', ['rm', '-f', PG_CONTAINER], { stdio: 'inherit' })
    rmSync(join(root, 'runs'), { recursive: true, force: true })
    return
  }
  if (args.probe)
    return await probe(
      root,
      args.probe === 'phone' || args.probe === 'web' ? [args.probe] : ['web', 'phone'],
    )
  if (args.report) {
    const text = report(root)
    writeFileSync(join(root, 'report-tables.md'), text)
    console.log(text)
    return
  }
  const names = (args.group ?? 'all') === 'all' ? GROUPS.map((g) => g.name) : args.group!.split(',')
  const sizes = Object.fromEntries(
    chats.split(',').map((p) => p.split('x').map(Number) as [number, number]),
  )
  const groups = names.map((name) => {
    const g = GROUPS.find((x) => x.name === name)
    if (!g)
      throw new Error(`unknown group ${name}; groups: ${GROUPS.map((x) => x.name).join(', ')}`)
    // A round over zero sessions never records a sample, so it cannot finish.
    const cells = g.cells.filter((c) => (sizes[c.size] ?? 0) > 0)
    if (!cells.length) throw new Error(`--chats=${chats} has no sizes for group ${name}`)
    return { ...g, cells }
  })
  for (const g of groups)
    console.log(
      `${g.name}: ${g.cells.length} cells, about ${Math.round(estimateSeconds(g, samples, { sizes }) / 60)} min at ${samples} samples a cell`,
    )
  if (args['dry-run']) return
  // `--run=N` runs each group once as run N; `--runs=1,2` runs every group as each run in turn.
  const runNumbers = (args.runs ?? args.run ?? '1').split(',').map(Number)
  mkdirSync(join(root, 'results'), { recursive: true })
  for (const runNumber of runNumbers)
    for (const group of groups) {
      const started = Date.now()
      const result = await runGroup(
        root,
        group,
        runNumber,
        samples,
        chats,
        args['no-trace'] === undefined,
      )
      writeFileSync(
        join(root, 'results', `${group.name}.run${runNumber}.json`),
        JSON.stringify(result, null, 2),
      )
      rmSync(join(root, 'results', `${group.name}.run${runNumber}.json.partial`), { force: true })
      log(
        `${group.name} run ${runNumber} done in ${Math.round((Date.now() - started) / 60_000)} min`,
      )
      for (const r of result.cells) {
        const s = summarize(r.samples, r.failed)
        log(
          `  ${r.cell.id}: n=${s.n} failed=${s.failed} p50=${ms(s.p50)} p75=${ms(s.p75)} p95=${ms(s.p95)}`,
        )
      }
    }
  writeFileSync(join(root, 'report-tables.md'), report(root))
  log(`tables: ${join(root, 'report-tables.md')}`)
}

if (import.meta.main) await main()
