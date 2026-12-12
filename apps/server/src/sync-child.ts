/**
 * THE SELF-HOSTED SERVER'S SYNC CHILD (POD-7767; POD-6954 design 3, the Sync service).
 *
 * Every deployment runs Sync as a process of its own. A hosted deployment runs a pool of `sync`
 * processes on ports of their own; a self-hosted server, one service with one public port, starts
 * ONE Sync process as its child, supervised like the background worker child
 * (`background-worker.ts`, `ChildSupervisor`), and relays each client app's `/feed` socket to it
 * frame by frame (`gateway/sync-pipe.ts`). There is no Sync in the main process and no setting
 * that turns the child off.
 *
 * WHAT THE CHILD IS. The part A Sync process (`sync-process.ts`), unchanged but for its listener:
 * the store opened read only with `migrateAtBoot: false`, `/feed` admitted by the same checks as
 * on a hosted Sync process. It listens on a PRIVATE listener ({@link syncChildSocketPath}): an
 * owner-only Unix socket beside the database (folder 0700, socket 0600, a file left by an earlier
 * run removed at start). On Windows it listens on loopback TCP on a port the OS picks, tells its
 * parent the port in its `ready`, and refuses any request without the secret of this start
 * ({@link SYNC_CHILD_SECRET_ENV}). It never listens on a network port.
 *
 * HOW IT STARTS. The same program as its parent: the compiled `podium` binary with the argument
 * `sync-process`, or `bun` with the CLI's source entry in a checkout. Both entries answer
 * {@link SYNC_CHILD_ENV} before the CLI runs, so the child claims no instance state and starts no
 * daemon. It says `ready` on the lifecycle line once it listens; the main process relays nothing
 * before that.
 *
 * HOW IT STOPS. `stop` on the lifecycle line (or SIGTERM): it ends its sockets, closes the store
 * and exits. The line closing (the parent died, or was killed) ends it AT ONCE.
 */

import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLogger } from '@podium/logger'
import { asMachineId } from '@podium/model'
import type { ChildCommand } from '@podium/runtime/child-supervisor'
import { connectLifecycleChannel, withoutLifecycleChannel } from '@podium/runtime/lifecycle-channel'
import { unsupervisedEnv } from '@podium/runtime/supervisor'
import { captureServerBuildVersion } from './build-version'
import { type ServerMode, serverCapabilities } from './server-mode'
import { storeEngineFor } from './store-database'
import type { SyncPrivateListener, SyncProcessHandle } from './sync-process'

const log = createLogger('server:sync-child')

/** Set to `1` in the child's environment: the entry runs the Sync child. */
export const SYNC_CHILD_ENV = 'PODIUM_SYNC_CHILD'
/** The parent's deployment mode, carried to its supervised Sync child. */
export const SYNC_CHILD_MODE_ENV = 'PODIUM_SYNC_CHILD_MODE'
/** The effect kinds the server serves, as JSON, for the `kindTokens` of a welcome. */
export const SYNC_CHILD_EFFECT_KINDS_ENV = 'PODIUM_SYNC_CHILD_EFFECT_KINDS'
/** Windows only: the secret of this child start, required on every request to it. */
export const SYNC_CHILD_SECRET_ENV = 'PODIUM_SYNC_CHILD_SECRET'

/** How long a stopping child gets to end its sockets and close its store. */
export const SYNC_CHILD_STOP_BOUND_MS = 3_000

/** The longest Unix socket path used beside the database (see the wake-up socket's rule). */
const MAX_SOCKET_PATH = 100

/** Whether this platform's private listener is a Unix socket; Windows' is loopback TCP. */
export function syncChildUsesUnixSocket(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'win32'
}

/**
 * Where the Sync child of the database at `location` listens: `<database folder>/sync/<database
 * name>.sock` beside a SQLite file, the same rules as the wake-up socket
 * (`store/workspace-wake-up-local.ts`). A Postgres URL, or a path past the platform's limit, gets
 * an owner-only folder under the system temp folder, named by a hash of the location.
 */
export function syncChildSocketPath(location: string): string {
  const sqlite = storeEngineFor(location) !== 'pg'
  const absolute = sqlite ? resolve(location) : location
  const hash = createHash('sha256').update(absolute).digest('hex').slice(0, 24)
  if (sqlite) {
    const beside = join(dirname(absolute), 'sync', `${basename(absolute)}.sock`)
    if (Buffer.byteLength(beside) <= MAX_SOCKET_PATH) return beside
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user'
  return join(tmpdir(), `podium-sync-${uid}`, `${hash}.sock`)
}

/** Whether a process answers on the Unix socket `path` now. */
function someoneServes(path: string): Promise<boolean> {
  return new Promise((resolveServes) => {
    const probe = connect(path)
    probe.once('connect', () => {
      probe.destroy()
      resolveServes(true)
    })
    probe.once('error', () => resolveServes(false))
  })
}

/**
 * Make the socket's owner-only folder and remove a socket file an earlier run left. A file a LIVE
 * process serves is never taken over: two servers on one database each start their own child,
 * and the second one's child refuses to start, which its supervisor shows on `/version`.
 */
export async function prepareSyncChildSocket(path: string): Promise<void> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  // `mkdirSync`'s mode is filtered by the umask, and an existing folder keeps its own.
  chmodSync(dirname(path), 0o700)
  if (!existsSync(path)) return
  if (await someoneServes(path)) {
    throw new Error(`another process serves the Sync socket ${path}`)
  }
  unlinkSync(path)
}

/**
 * The command that starts the child: this program again, with {@link SYNC_CHILD_ENV}.
 * `process.execPath` is the compiled `podium` binary in an installation (and in the desktop app)
 * and `bun` in a source checkout, where the CLI's source entry follows.
 */
export function syncChildCommand(
  input: {
    readonly mode?: ServerMode
    readonly env?: NodeJS.ProcessEnv
    readonly execPath?: string
    readonly compiled?: boolean
    readonly platform?: NodeJS.Platform
  } = {},
): ChildCommand {
  const compiled = input.compiled ?? import.meta.url.includes('/$bunfs/')
  const args = compiled
    ? ['sync-process']
    : [
        '--conditions=@podium/source',
        fileURLToPath(new URL('../../../scripts/cli.ts', import.meta.url)),
        'sync-process',
      ]
  const env: NodeJS.ProcessEnv = {
    // Not the parent's own lifecycle line or supervisor: the child's line is its own.
    ...withoutLifecycleChannel(unsupervisedEnv({ ...(input.env ?? process.env) })),
    [SYNC_CHILD_ENV]: '1',
    [SYNC_CHILD_MODE_ENV]: input.mode ?? 'self-hosted',
    // A secret made for this start: a restart reads the command again and gets a new one.
    ...(syncChildUsesUnixSocket(input.platform)
      ? {}
      : { [SYNC_CHILD_SECRET_ENV]: randomBytes(32).toString('hex') }),
  }
  return { file: input.execPath ?? process.execPath, args, env }
}

/** `command` with the effect kinds the server serves, read when the child starts. */
export function withSyncChildEffectKinds(
  command: ChildCommand,
  effectKinds: readonly string[],
): ChildCommand {
  return {
    ...command,
    env: { ...command.env, [SYNC_CHILD_EFFECT_KINDS_ENV]: JSON.stringify(effectKinds) },
  }
}

/** How the main process reaches the child it started: its socket, or its port and secret. */
export type SyncChildAddress =
  | { readonly unix: string }
  | { readonly port: number; readonly secret: string }

/** The child's address once it said `ready` (`port` from its `ready`, Windows only). */
export function syncChildAddress(
  location: string,
  command: ChildCommand,
  readyPort: number | undefined,
): SyncChildAddress | undefined {
  const secret = command.env[SYNC_CHILD_SECRET_ENV]
  if (secret === undefined) return { unix: syncChildSocketPath(location) }
  return readyPort === undefined ? undefined : { port: readyPort, secret }
}

/**
 * The child's entry. Returns false when {@link SYNC_CHILD_ENV} is not set, so the CLI goes on;
 * otherwise runs the Sync process on its private listener until its parent stops it or goes away.
 * `mode` is the parent's: self-hosted in every installation (a test cluster runs hosted).
 */
export async function runSyncChildIfRequested(
  env: NodeJS.ProcessEnv = process.env,
  overrides: { readonly mode?: ServerMode } = {},
): Promise<boolean> {
  if (env[SYNC_CHILD_ENV] !== '1') return false
  const { loadConfig } = await import('@podium/runtime/config')
  const { readOrCreateLocalMachineId } = await import('@podium/runtime/local-machine')
  const { storeLocation } = await import('./store')
  const { startSyncProcess } = await import('./sync-process')
  const location = storeLocation(env, loadConfig())
  const mode = serverCapabilities({
    mode: overrides.mode ?? (env[SYNC_CHILD_MODE_ENV] as ServerMode | undefined),
  }).mode
  const lifecycle = connectLifecycleChannel({
    role: 'server',
    version: captureServerBuildVersion(),
  })
  // Without a line (started by hand) it runs until SIGTERM. Ending AT ONCE on a lost parent:
  // its sockets were relayed by that parent, so they are gone already.
  lifecycle?.onSupervisorGone(() => {
    log.warn('the server that started this Sync process is gone; exiting')
    process.exit(0)
  })
  let handle: SyncProcessHandle | undefined
  let stopping = false
  const stop = (reason: string) => {
    if (stopping) return
    stopping = true
    log.info('Sync child stopping', { reason })
    if (!handle) process.exit(0)
    void handle.close().then(
      () => process.exit(0),
      (error: unknown) => {
        log.error('the Sync child did not close cleanly', { err: error })
        process.exit(1)
      },
    )
  }
  lifecycle?.onStop(stop)
  process.once('SIGTERM', () => stop('SIGTERM'))
  process.once('SIGINT', () => stop('SIGINT'))

  const secret = env[SYNC_CHILD_SECRET_ENV]
  let privateListener: SyncPrivateListener
  if (secret !== undefined && secret !== '') {
    privateListener = { secret }
  } else {
    const path = syncChildSocketPath(location)
    await prepareSyncChildSocket(path)
    privateListener = { unix: path }
  }
  handle = await startSyncProcess({
    location,
    mode,
    hostMachine: mode === 'hosted' ? null : { id: asMachineId(readOrCreateLocalMachineId()) },
    ...effectKindsOf(env),
    privateListener,
  })
  if ('unix' in privateListener) chmodSync(privateListener.unix, 0o600)
  if (stopping) {
    await handle.close()
    process.exit(0)
  }
  lifecycle?.ready('secret' in privateListener ? { port: handle.port } : {})
  return true
}

/** The served effect kinds the parent named; the server's own list when it named none. */
function effectKindsOf(env: NodeJS.ProcessEnv): { effectKinds?: readonly string[] } {
  const named = env[SYNC_CHILD_EFFECT_KINDS_ENV]
  if (named === undefined || named === '') return {}
  const kinds: unknown = JSON.parse(named)
  if (!Array.isArray(kinds) || !kinds.every((kind) => typeof kind === 'string')) {
    throw new Error(`${SYNC_CHILD_EFFECT_KINDS_ENV} is not a list of kinds`)
  }
  return { effectKinds: kinds }
}
