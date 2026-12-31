/**
 * THE HOSTED DEPLOYMENT SHAPE ON ONE MACHINE (POD-8183; design POD-8084, task 8a, DESIGN 1).
 *
 * One Postgres database, migrated by the deploy step (`podium server migrate --database <url>`),
 * then the pools of cloud-requirements.md section 2, each process a `server-root.ts` of its own:
 * `machine` processes, `api` processes, Sync processes and worker-only processes (one of each by
 * default; pools in `pools.ts`, POD-8487). No process runs `api` and `machine` together. Every process has `PODIUM_OPERATOR_TOKENS` and
 * `PODIUM_DEVELOPMENT=1`; the `machine` processes listen on the private path of POD-8030
 * (`PODIUM_INTERNAL_*`, a loopback TCP port each) and every process carries its secret.
 *
 * Each process has a state folder of its own under the run's folder and shares the vault key
 * file. Its log (NDJSON) goes to `<run>/logs/<name>.ndjson`. The processes start one at a time.
 *
 * The Postgres server is the test host's (`pg-test-host.ts`: the container the store lanes use);
 * the database is a new, empty one of this run, dropped at the end.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { serverControlSocketPath } from '@podium/runtime/user-socket'
import { CONNECT_KEY_ENV } from '../../live-directory/connect-token'
import { OPERATOR_TOKENS_ENV } from '../../operator-routes'
import { QUERY_TAGS_ENV } from '../../store/executor/query-tags'
import {
  connectPgTest,
  pgRunPrefix,
  pgUrlForDatabase,
  quotePgIdentifier,
} from '../pg-test-database'
import { preparePgTestServer } from '../pg-test-host'
import { operatorFetch } from './operator-fetch'
import {
  type HeapClassesAnswer,
  IDLE_DROP_MS_ENV,
  SELF_HOSTED_ENV,
  type ServerRootReady,
  type StatementFiguresAnswer,
} from './server-root'

export type ProcessKind = 'machine' | 'api' | 'sync' | 'worker' | 'self-hosted'

export interface ProcessExit {
  readonly code: number | null
  readonly signal: string | null
  /** The stop grace expired and cleanup sent SIGKILL. */
  readonly killed: boolean
}

export interface ProcessStop extends ProcessExit {
  readonly name: string
  readonly kind: ProcessKind
  readonly pid: number
  readonly clean: boolean
  /** A scenario deliberately killed this process, before shutdown began. */
  readonly intentionalKill?: string
}

const ROLES: Readonly<Record<Exclude<ProcessKind, 'self-hosted'>, string>> = {
  machine: 'machine',
  api: 'api',
  sync: 'sync',
  worker: 'worker',
}

/** One running server process. */
export interface HarnessProcess {
  /** Read process figures using this fixture's operator credential on hosted processes. */
  diagnostics(): Promise<Response>
  readonly name: string
  readonly kind: ProcessKind
  readonly pid: number
  /** `http://127.0.0.1:<port>`: its own address, which the router and the operator use. */
  readonly url: string
  /** From the call of `startServerProcess` to its answer, in the process. */
  readonly startMs: number
  /** From the spawn to the process's "ready". */
  readonly spawnToReadyMs: number
  readonly logFile: string
  /** Its log records, parsed (the lines that are JSON). */
  records(): Record<string, unknown>[]
  /** SIGTERM, then SIGKILL after `graceMs`. Answers how it ended. */
  stop(graceMs?: number): Promise<ProcessExit>
  readonly running: () => boolean
  /** Send a signal as it is (`SIGKILL`, `SIGSTOP`, `SIGCONT`): no grace, no wait. */
  signal(name: NodeJS.Signals): void
  /** Kill a running process for a named failure scenario, never for final cleanup. */
  killIntentionally(reason: string): void
  readonly intentionalKill: string | undefined
  /** Resolves when the process has exited, however. */
  readonly exited: Promise<{ code: number | null; signal: string | null }>
  /** Arm the scenario-k fault (server-root.ts, `MANY_WORKSPACES_FAULTS=1`); resolves once armed. */
  faultCommit(workspaceId: string): Promise<void>
  /** Its statement figures (server-root.ts, `MANY_WORKSPACES_STATEMENT_FIGURES=1`, POD-8545). */
  statementFigures(): Promise<StatementFiguresAnswer>
  /**
   * Send one harness message and wait for the first message back of type `answer`
   * (process-hooks.ts, POD-8487).
   */
  ask<T>(message: { readonly type: string }, answer: string, timeoutMs?: number): Promise<T>
  /**
   * The `access-applied` (process-hooks.ts, POD-8487) and `workspace-purged` (server-root.ts,
   * POD-8501) messages it sent, in order.
   */
  readonly events: readonly Record<string, unknown>[]
  /** Instances of these constructor names in its heap (`MANY_WORKSPACES_HEAP_CLASSES=1`, POD-8169). */
  heapClasses(names: readonly string[]): Promise<HeapClassesAnswer>
}

export interface ClusterOptions {
  /** The run's folder: state folders, logs, the vault key. */
  readonly root: string
  readonly operatorToken: string
  /** Overrides the server's idle time (ms) on every process; unset: the server's default. */
  readonly idleDropMs?: number
}

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  if (address === null || typeof address === 'string') throw new Error('no port')
  return address.port
}

const ROOT_FILE = fileURLToPath(new URL('./server-root.ts', import.meta.url))
const CLI_FILE = fileURLToPath(new URL('../../../../../scripts/cli.ts', import.meta.url))

/** The environment of the harness without any `PODIUM_` setting: each process gets its own. */
function baseEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        !entry[0].startsWith('PODIUM_') && entry[0] !== 'NODE_ENV' && entry[1] !== undefined,
    ),
  )
}

/** The Postgres database of a run: made empty, migrated by the deploy step, dropped at the end. */
export interface HarnessDatabase {
  readonly url: string
  /** `podium server migrate` took this long. */
  readonly migrateMs: number
  /** Connections open on the database now (`pg_stat_activity`). */
  connections(): Promise<number>
  /**
   * Close the harness's observer and drop the database. With `retain`, keep the database and its
   * rows for inspection (the load run's `--keep-pg`); the run's processes have already stopped.
   */
  drop(options?: { readonly retain?: boolean }): Promise<void>
}

export async function startDatabase(): Promise<HarnessDatabase> {
  const prepared = await preparePgTestServer()
  const name = `${pgRunPrefix(prepared.runId)}many_workspaces`
  const admin = connectPgTest(prepared.adminUrl)
  try {
    await admin.unsafe(`CREATE DATABASE ${quotePgIdentifier(name)}`)
  } finally {
    await admin.close({ timeout: 5 })
  }
  const url = pgUrlForDatabase(prepared.adminUrl, name)
  const started = performance.now()
  const migrate = spawn(
    process.execPath,
    [
      '--no-env-file',
      '--conditions=@podium/source',
      CLI_FILE,
      'server',
      'migrate',
      '--database',
      url,
    ],
    { env: baseEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let output = ''
  migrate.stdout?.on('data', (chunk: Buffer) => {
    output += chunk.toString()
  })
  migrate.stderr?.on('data', (chunk: Buffer) => {
    output += chunk.toString()
  })
  const code = await new Promise<number | null>((resolve) => migrate.once('close', resolve))
  if (code !== 0) {
    await prepared.drop()
    throw new Error(`podium server migrate failed (${code}): ${output.slice(-4000)}`)
  }
  const migrateMs = performance.now() - started
  const watcher = connectPgTest(prepared.adminUrl)
  let watcherClosed = false
  return {
    url,
    migrateMs,
    async connections() {
      const rows = await watcher.unsafe<{ n: number | string }>(
        'SELECT count(*) AS n FROM pg_stat_activity WHERE datname = $1',
        [name],
      )
      return Number(rows[0]?.n ?? 0)
    },
    async drop(options) {
      if (!watcherClosed) {
        watcherClosed = true
        await watcher.close({ timeout: 5 })
      }
      if (options?.retain === true) return
      await prepared.drop()
    },
  }
}

/**
 * The pools. `start(kind)` adds one process; `stop` ends one. Every process of a kind gets the
 * same settings but its own state folder, log and (machine) private listener.
 */
export class Cluster {
  readonly processes: HarnessProcess[] = []
  private readonly internalSecret = randomBytes(32).toString('hex')
  private serial = 0

  constructor(
    private readonly options: ClusterOptions,
    /** The database URL; absent for the self-hosted server (its SQLite file). */
    private readonly databaseUrl: string | undefined,
  ) {
    mkdirSync(join(options.root, 'logs'), { recursive: true })
    const keyPath = this.vaultKeyFile
    if (databaseUrl !== undefined && !existsSync(keyPath)) {
      writeFileSync(keyPath, `${randomBytes(32).toString('base64')}\n`, {
        flag: 'wx',
        mode: 0o600,
      })
    }
  }

  /**
   * The vault's outside key file every process of the run shares. Whatever else opens the
   * database (provisioning) opens it with this file too: the first opener mints the install's
   * vault key wrapped by its file (POD-8454), and a process on another file cannot open it.
   */
  get vaultKeyFile(): string {
    return join(this.options.root, 'vault.key')
  }

  of(kind: ProcessKind): HarnessProcess[] {
    return this.processes.filter((entry) => entry.kind === kind && entry.running())
  }

  /** Preserve the server's load refusal before a failing fixture removes its logs. */
  explainFailure(error: unknown): Error {
    const details = this.processes.flatMap((entry) => {
      const records = entry
        .records()
        .filter((record) => record.level === 'error' || record.level === 'warn')
        .slice(-8)
        .map((record) => `${entry.name}: ${JSON.stringify(record)}`)
      // Bun's uncaught request errors and native stderr are not NDJSON records. Keep
      // their bounded tail too, before close() deletes this fixture's process logs.
      const raw = readFileSync(entry.logFile, 'utf8')
        .split('\n')
        .filter((line) => line.trim() && !line.startsWith('{'))
        .slice(-30)
        .join('\n')
      return [...records, ...(raw ? [`${entry.name} stderr: ${raw}`] : [])]
    })
    return new Error([String(error), ...details].join('\n'), { cause: error })
  }

  /** The state folder of the process `name` (the self-hosted server's holds its SQLite file). */
  stateDirOf(name: string): string {
    return join(this.options.root, name)
  }

  /**
   * Start one process. `stateName` reuses a state folder (the self-hosted server, started again);
   * `env` adds settings of its own.
   */
  async start(
    kind: ProcessKind,
    extra: {
      readonly stateName?: string
      readonly env?: Readonly<Record<string, string>>
      /** Another composition root than `server-root.ts` (POD-8169: the combined reference). */
      readonly rootFile?: string
    } = {},
  ): Promise<HarnessProcess> {
    const name = `${kind}-${this.serial++}`
    const stateDir = this.stateDirOf(extra.stateName ?? name)
    mkdirSync(stateDir, { recursive: true })
    const env: Record<string, string> = {
      ...baseEnv(),
      PODIUM_STATE_DIR: stateDir,
      PODIUM_VAULT_KEY_FILE: this.vaultKeyFile,
      PODIUM_DEVELOPMENT: '1',
      PODIUM_HOST: '127.0.0.1',
      PODIUM_MODE: 'all-in-one',
      PODIUM_NO_RELAY: '1',
      PODIUM_CONNECT: 'off',
      PODIUM_TELEMETRY: 'off',
      PODIUM_UPDATE_FEED_POLLING: 'off',
      // The statement tags under measurement (POD-8545): the run's own setting, passed on.
      ...(process.env[QUERY_TAGS_ENV] === undefined
        ? {}
        : { [QUERY_TAGS_ENV]: process.env[QUERY_TAGS_ENV] }),
      ...(this.options.idleDropMs === undefined
        ? {}
        : { [IDLE_DROP_MS_ENV]: String(this.options.idleDropMs) }),
    }
    if (kind === 'self-hosted') {
      env[SELF_HOSTED_ENV] = '1'
      // The key the driver's live dials mint their tokens with (test-support/live-dial.ts):
      // without one a self-hosted server makes its own and refuses them.
      const connectKey = process.env[CONNECT_KEY_ENV]
      if (connectKey !== undefined) env[CONNECT_KEY_ENV] = connectKey
    } else {
      if (this.databaseUrl === undefined) throw new Error('a hosted pool needs the database')
      env.PODIUM_DATABASE_URL = this.databaseUrl
      env.PODIUM_SERVER_ROLES = ROLES[kind]
      // Its root sets `identityWithoutSeamForTests`, refused outside a test (POD-8454). With its
      // roles named, a test environment changes nothing else of its start (no child either way).
      env.NODE_ENV = 'test'
      if (this.options.operatorToken)
        env[OPERATOR_TOKENS_ENV] = JSON.stringify({ test_operator: this.options.operatorToken })
      env.PODIUM_ROUTER_ADDRESSES = '127.0.0.1'
      env.PODIUM_INTERNAL_SECRET = this.internalSecret
      if (kind === 'machine') {
        const port = await freePort()
        env.PODIUM_INTERNAL_LISTEN = `127.0.0.1:${port}`
        env.PODIUM_INTERNAL_URL = `http://127.0.0.1:${port}`
        // The event-loop delay beside the operator route's figures (POD-8104).
        env.PODIUM_LOOP_PROFILE = 'accounting'
      }
    }
    Object.assign(env, extra.env ?? {})
    const logFile = join(this.options.root, 'logs', `${name}.ndjson`)
    const log = openSync(logFile, 'a')
    const spawnedAt = performance.now()
    let child: ChildProcess
    try {
      child = spawn(
        process.execPath,
        ['--no-env-file', '--conditions=@podium/source', extra.rootFile ?? ROOT_FILE],
        {
          env,
          stdio: ['ignore', log, log, 'ipc'],
        },
      )
    } finally {
      closeSync(log)
    }
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
      child.once('close', (code, signal) => resolve({ code, signal })),
    )
    const tail = () => readFileSync(logFile, 'utf8').slice(-6000)
    const ready = await new Promise<ServerRootReady>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${name} did not start: ${tail()}`)), 90_000)
      child.on('message', (message: ServerRootReady) => {
        if (message?.type !== 'ready') return
        clearTimeout(timer)
        resolve(message)
      })
      void exited.then(({ code, signal }) => {
        clearTimeout(timer)
        reject(new Error(`${name} exited (${signal ?? code}) before it served: ${tail()}`))
      })
    })
    const spawnToReadyMs = performance.now() - spawnedAt
    let stopping: Promise<ProcessExit> | undefined
    let ended = false
    void exited.then(() => {
      ended = true
    })
    const pid = child.pid as number
    let killedHard = false
    let intentionalKill: string | undefined
    const events: Record<string, unknown>[] = []
    child.on('message', (message: { type?: string }) => {
      if (message?.type === 'access-applied' || message?.type === 'workspace-purged')
        events.push(message as Record<string, unknown>)
    })
    const entry: HarnessProcess = {
      diagnostics: () => {
        if (kind === 'self-hosted') {
          const init: RequestInit & { unix: string } = {
            unix: serverControlSocketPath({ root: stateDir }),
          }
          return fetch('http://localhost/v1/version', init)
        }
        return operatorFetch(`http://127.0.0.1:${ready.port}/operator/version`, {
          headers: { authorization: `Bearer ${this.options.operatorToken}` },
        })
      },
      exited,
      events,
      ask: <T>(message: { readonly type: string }, answer: string, timeoutMs = 10_000) =>
        new Promise<T>((resolve, reject) => {
          const timer = setTimeout(() => {
            child.off('message', onMessage)
            reject(new Error(`${name}: no ${answer} to ${message.type}`))
          }, timeoutMs)
          const onMessage = (reply: { type?: string }) => {
            if (reply?.type !== answer) return
            clearTimeout(timer)
            child.off('message', onMessage)
            resolve(reply as T)
          }
          child.on('message', onMessage)
          child.send(message)
        }),
      signal: (signalName) => {
        if (signalName === 'SIGKILL') killedHard = true
        child.kill(signalName)
      },
      killIntentionally: (reason) => {
        if (!reason.trim() || ended || killedHard || stopping !== undefined) {
          throw new Error(`${name}: an intentional kill needs a running process and a reason`)
        }
        if (child.kill('SIGKILL')) {
          killedHard = true
          intentionalKill = reason
        }
      },
      get intentionalKill() {
        return intentionalKill
      },
      faultCommit: (workspaceId) =>
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`${name}: the fault was not armed`)),
            10_000,
          )
          const onMessage = (message: { type?: string; workspaceId?: string }) => {
            if (message?.type !== 'fault-armed' || message.workspaceId !== workspaceId) return
            clearTimeout(timer)
            child.off('message', onMessage)
            resolve()
          }
          child.on('message', onMessage)
          child.send({ type: 'fault-commit', workspaceId })
        }),
      statementFigures: () =>
        new Promise<StatementFiguresAnswer>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`${name}: no statement figures`)), 10_000)
          const onMessage = (message: StatementFiguresAnswer) => {
            if (message?.type !== 'statement-figures') return
            clearTimeout(timer)
            child.off('message', onMessage)
            resolve(message)
          }
          child.on('message', onMessage)
          child.send({ type: 'statement-figures' })
        }),
      heapClasses: (names) =>
        new Promise<HeapClassesAnswer>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`${name}: no heap classes`)), 60_000)
          const onMessage = (message: HeapClassesAnswer) => {
            if (message?.type !== 'heap-classes') return
            clearTimeout(timer)
            child.off('message', onMessage)
            resolve(message)
          }
          child.on('message', onMessage)
          child.send({ type: 'heap-classes', names })
        }),
      name,
      kind,
      pid,
      url: `http://127.0.0.1:${ready.port}`,
      startMs: ready.startMs,
      spawnToReadyMs,
      logFile,
      running: () => !ended && !killedHard && stopping === undefined,
      records: () =>
        readFileSync(logFile, 'utf8')
          .split('\n')
          .flatMap((line) => {
            if (!line.startsWith('{')) return []
            try {
              return [JSON.parse(line) as Record<string, unknown>]
            } catch {
              return []
            }
          }),
      stop: (graceMs = 90_000) => {
        stopping ??= (async () => {
          if (ended) return { ...(await exited), killed: false }
          child.kill('SIGTERM')
          let killed = false
          const timer = setTimeout(() => {
            killed = true
            child.kill('SIGKILL')
          }, graceMs)
          const end = await exited
          clearTimeout(timer)
          return { ...end, killed }
        })()
        return stopping
      },
    }
    this.processes.push(entry)
    return entry
  }

  /** Stop every process still running, the machine pool last (it holds the live state). */
  async stopAll(): Promise<ProcessStop[]> {
    const order: ProcessKind[] = ['api', 'sync', 'worker', 'self-hosted', 'machine']
    const results: ProcessStop[] = []
    for (const kind of order) {
      const ended = await Promise.all(
        this.processes
          .filter((entry) => entry.kind === kind)
          .map(async (entry) => ({ entry, end: await entry.stop() })),
      )
      for (const { entry, end } of ended) {
        results.push({
          name: entry.name,
          kind: entry.kind,
          pid: entry.pid,
          ...end,
          clean: end.code === 0 && end.signal === null && !end.killed,
          ...(end.signal === 'SIGKILL' && !end.killed && entry.intentionalKill !== undefined
            ? { intentionalKill: entry.intentionalKill }
            : {}),
        })
      }
    }
    return results
  }

  /**
   * Processes left over from this run (Linux): any process whose environment names one of this
   * run's state folders, children of the servers included.
   */
  leftovers(): number[] {
    const marker = `PODIUM_STATE_DIR=${this.options.root}`
    const found: number[] = []
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue
      try {
        const environ = readFileSync(`/proc/${entry}/environ`, 'utf8')
        if (environ.split('\0').some((pair) => pair.startsWith(marker))) found.push(Number(entry))
      } catch {
        // Gone, or not ours to read.
      }
    }
    return found
  }
}
