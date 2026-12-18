/**
 * THE SELF-HOSTED SERVER'S MACHINE CHILD (POD-8168; design POD-8105 section 6, operator option A).
 *
 * The `machine` role (the client request sockets, the daemon links, the live compositions and
 * the loops that act on sessions) never runs in a process with the `api` role, on hosted and on
 * self-hosted alike: an api process holds no session object. A hosted deployment runs a pool of
 * `machine` processes; a self-hosted server, one service with one public port, starts ONE
 * machine process as its child, supervised like its Sync child and its background worker child
 * (`ChildSupervisor`), and relays `/client`, `/daemon`, `/machine`, `/desktop-stream/` and the
 * development feed `/updates/feed/dev/` to it (`gateway/child-pipe.ts`). There is no setting that
 * runs the role in the parent.
 *
 * WHAT THE CHILD IS. `startServer` with the role `machine` alone, the same code a hosted machine
 * process runs, but for its listener: it listens on a PRIVATE listener (`private-child.ts`),
 * an owner-only Unix socket beside the database, or on Windows loopback TCP with the secret of
 * this start ({@link MACHINE_CHILD_SECRET_ENV}). It never listens on a network port. It reads the
 * request as its parent received it (`gateway/relay-facts.ts`), so it admits a socket with the
 * same checks the parent would. It holds the self-hosted workspace live for its whole life, and
 * runs the live half of the installation (`startLiveInstallation`): the update rollout, the
 * operations engine, the update participant.
 *
 * HOW IT STARTS. The same program as its parent: the compiled `podium` binary with the argument
 * `machine-process`, or `bun` with the CLI's source entry in a checkout. Both entries answer
 * {@link MACHINE_CHILD_ENV} before the CLI runs, so the child claims no instance state and
 * starts no daemon. It opens the database its parent migrated, as a second writer of a SQLite
 * file. It says `ready` on the lifecycle line once its workspace is live and it listens; the
 * parent relays nothing before that, and reports ready only then.
 *
 * ITS SUPERVISOR. The child's lifecycle line is to its parent. When the parent itself is
 * supervised ({@link MACHINE_CHILD_SUPERVISED_ENV}), the child's asks on that line (the
 * server's update swap and handover) are passed up to the parent's supervisor
 * (`ChildSupervisor.onControlRequest`), so an update driven here replaces the whole server.
 *
 * HOW IT STOPS. `stop` on the lifecycle line (or SIGTERM): its sockets close, its live
 * compositions close (sessions keep running on their machines) and it exits. The line closing
 * (the parent died, or was killed) ends it AT ONCE: its sockets were relayed by that parent, so
 * they are gone already, and the next machine process runs the recovery pass of an unclean end.
 */

import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createLogger, describeError } from '@podium/logger'
import type { ChildCommand, ChildSupervisorOptions } from '@podium/runtime/child-supervisor'
import { connectLifecycleChannel, withoutLifecycleChannel } from '@podium/runtime/lifecycle-channel'
import { configureProcessLogging } from '@podium/runtime/logging'
import {
  type ParentControlLink,
  parentControlLink,
  setParentControlLink,
} from '@podium/runtime/parent-control'
import { unsupervisedEnv } from '@podium/runtime/supervisor'
import { captureServerBuildVersion } from './build-version'
import { LOCAL_PIPE_SECRET_ENV } from './modules/machine-queries/pipe'
import {
  type PrivateChildAddress,
  type PrivateListener,
  preparePrivateChildSocket,
  privateChildAddress,
  privateChildSocketPath,
  privateChildUsesUnixSocket,
} from './private-child'
import type { ServerHandle } from './server'
import type { ServerMode } from './server-mode'
import { STORE_SECOND_WRITER_ENV } from './store'
import { storeEngineFor } from './store-database'
import {
  answerTransferStoreRequest,
  isTransferStoreRequest,
  machineChildTransferOwner,
  type TransferStoreOwner,
} from './transfer-store-control'
import {
  answerUpdateBackupRequest,
  isUpdateBackupRequest,
  machineChildUpdateBackup,
  type UpdateBackupStore,
} from './update-backup-control'

const log = createLogger('server:machine-child')

/** Set to `1` in the child's environment: the entry runs the machine child. */
export const MACHINE_CHILD_ENV = 'PODIUM_MACHINE_CHILD'
/** The parent's deployment mode, carried to its machine child. */
export const MACHINE_CHILD_MODE_ENV = 'PODIUM_MACHINE_CHILD_MODE'
/** Windows only: the secret of this child start, required on every request to it. */
export const MACHINE_CHILD_SECRET_ENV = 'PODIUM_MACHINE_CHILD_SECRET'
/**
 * The parent's public port: the port the child names as the server's own, where an agent
 * reaches `/mcp`, a daemon fetches a published bundle and the update handover's health gate
 * looks.
 */
export const MACHINE_CHILD_PUBLIC_PORT_ENV = 'PODIUM_MACHINE_CHILD_PUBLIC_PORT'
/** `1` when the parent itself has a supervisor the child's asks are passed up to. */
export const MACHINE_CHILD_SUPERVISED_ENV = 'PODIUM_MACHINE_CHILD_SUPERVISED'

/** How long a stopping child gets to close its sockets and its live compositions. */
export const MACHINE_CHILD_STOP_BOUND_MS = 8_000

/** Where the machine child of the database at `location` listens (`private-child.ts`). */
export function machineChildSocketPath(location: string): string {
  return privateChildSocketPath(location, 'machine')
}

/**
 * The command that starts the child: this program again, with {@link MACHINE_CHILD_ENV}.
 * `process.execPath` is the compiled `podium` binary in an installation (and in the desktop
 * app) and `bun` in a source checkout, where the CLI's source entry follows.
 */
export function machineChildCommand(input: {
  readonly location: string
  readonly publicPort: number
  readonly mode?: ServerMode
  readonly supervised?: boolean
  /**
   * Windows: the secret of this process's machine query pipe (`machine-queries/pipe.ts`), which
   * the child listens with, so this process's calls reach it.
   */
  readonly pipeSecret?: string
  readonly env?: NodeJS.ProcessEnv
  readonly execPath?: string
  readonly compiled?: boolean
  readonly platform?: NodeJS.Platform
}): ChildCommand {
  const compiled = input.compiled ?? import.meta.url.includes('/$bunfs/')
  const args = compiled
    ? ['machine-process']
    : [
        '--conditions=@podium/source',
        fileURLToPath(new URL('../../../scripts/cli.ts', import.meta.url)),
        'machine-process',
      ]
  const env: NodeJS.ProcessEnv = {
    // Not the parent's own lifecycle line or supervisor: the child's line is its own.
    ...withoutLifecycleChannel(unsupervisedEnv({ ...(input.env ?? process.env) })),
    [MACHINE_CHILD_ENV]: '1',
    [MACHINE_CHILD_MODE_ENV]: input.mode ?? 'self-hosted',
    [MACHINE_CHILD_PUBLIC_PORT_ENV]: String(input.publicPort),
    ...(input.supervised ? { [MACHINE_CHILD_SUPERVISED_ENV]: '1' } : {}),
    ...(input.pipeSecret === undefined ? {} : { [LOCAL_PIPE_SECRET_ENV]: input.pipeSecret }),
    // The parent booted the SQLite file; the child is a further writer of it.
    ...(storeEngineFor(input.location) === 'pg' ? {} : { [STORE_SECOND_WRITER_ENV]: '1' }),
    // A secret made for this start: a restart reads the command again and gets a new one.
    ...(privateChildUsesUnixSocket(input.platform)
      ? {}
      : { [MACHINE_CHILD_SECRET_ENV]: randomBytes(32).toString('hex') }),
  }
  return { file: input.execPath ?? process.execPath, args, env }
}

/** The child's address once it said `ready` (`port` from its `ready`, Windows only). */
/**
 * THE PARENT'S ANSWER TO ITS MACHINE CHILD'S ASK (POD-8168 E). The child runs the operations
 * engine, but an update's swap and handover replace the whole server, the parent included: the
 * ask goes on to this process's own supervisor, and its answer comes back down. A parent with no
 * supervisor refuses, so the operation reads "cannot restart" instead of waiting.
 */
export function forwardToSupervisor(
  link: () => ParentControlLink | undefined = parentControlLink,
  updateBackup?: UpdateBackupStore,
  transferOwner?: TransferStoreOwner,
): NonNullable<ChildSupervisorOptions['onControlRequest']> {
  return (request, respond) => {
    const requestId = typeof request.requestId === 'string' ? request.requestId : randomUUID()
    const refused = (error: string) => respond({ requestId, kind: request.kind, ok: false, error })
    if (isUpdateBackupRequest(request)) {
      if (!updateBackup) {
        refused('this server has no database backup owner')
        return
      }
      void answerUpdateBackupRequest(updateBackup, request).then(
        (value) => respond({ requestId, kind: request.kind, ok: true, value }),
        (error: unknown) => refused(describeError(error)),
      )
      return
    }
    if (isTransferStoreRequest(request)) {
      if (!transferOwner) {
        refused('this server has no database owner for a server move')
        return
      }
      void answerTransferStoreRequest(transferOwner, request).then(
        (value) => respond({ requestId, kind: request.kind, ok: true, value }),
        (error: unknown) => refused(describeError(error)),
      )
      return
    }
    const line = link()
    if (line?.open() !== true) {
      refused('this server has no supervisor to ask')
      return
    }
    line.request(requestId, request).then(
      (result) => respond(result),
      (error: unknown) => refused(describeError(error)),
    )
  }
}

export function machineChildAddress(
  location: string,
  command: ChildCommand,
  readyPort: number | undefined,
): PrivateChildAddress | undefined {
  return privateChildAddress(
    machineChildSocketPath(location),
    command.env[MACHINE_CHILD_SECRET_ENV],
    readyPort,
  )
}

/**
 * The child's entry. Returns false when {@link MACHINE_CHILD_ENV} is not set, so the CLI goes
 * on; otherwise runs the machine process on its private listener until its parent stops it or
 * goes away.
 */
export async function runMachineChildIfRequested(
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (env[MACHINE_CHILD_ENV] !== '1') return false
  // This entry bypasses the CLI: install the child's own sink before boot can log.
  configureProcessLogging({ role: 'machine', env })
  const { loadConfig } = await import('@podium/runtime/config')
  const { storeLocation } = await import('./store')
  const { startServer } = await import('./server')
  const location = storeLocation(env, loadConfig())
  const publicPort = Number(env[MACHINE_CHILD_PUBLIC_PORT_ENV])
  if (!Number.isSafeInteger(publicPort) || publicPort <= 0 || publicPort > 65_535) {
    throw new Error(`${MACHINE_CHILD_PUBLIC_PORT_ENV} names no port`)
  }
  const mode = (env[MACHINE_CHILD_MODE_ENV] as ServerMode | undefined) ?? 'self-hosted'
  const lifecycle = connectLifecycleChannel({
    role: 'server',
    version: captureServerBuildVersion(),
  })
  // The line is to the parent. Its asks reach a supervisor only when the parent has one: else
  // this process asks nobody, as the parent would not.
  if (env[MACHINE_CHILD_SUPERVISED_ENV] !== '1') setParentControlLink(undefined)
  // Ending AT ONCE on a lost parent: every socket was relayed by it, so they are gone already.
  lifecycle?.onSupervisorGone(() => {
    log.warn('the server that started this machine process is gone; exiting')
    process.exit(0)
  })
  let handle: ServerHandle | undefined
  let stopping = false
  const stop = (reason: string) => {
    if (stopping) return
    stopping = true
    log.info('machine child stopping', { reason })
    if (!handle) process.exit(0)
    void handle.close().then(
      () => process.exit(0),
      (error: unknown) => {
        log.error('the machine child did not close cleanly', { err: error })
        process.exit(1)
      },
    )
  }
  lifecycle?.onStop(stop)
  process.once('SIGTERM', () => stop('SIGTERM'))
  process.once('SIGINT', () => stop('SIGINT'))

  const secret = env[MACHINE_CHILD_SECRET_ENV]
  let listener: PrivateListener
  if (secret !== undefined && secret !== '') {
    listener = { secret }
  } else {
    const path = machineChildSocketPath(location)
    await preparePrivateChildSocket(path, 'machine')
    listener = { unix: path }
  }
  handle = await startServer({
    roles: ['machine'],
    mode,
    asMachineChild: {
      listener,
      publicPort,
      ...(lifecycle
        ? {
            updateBackup: machineChildUpdateBackup({ request: lifecycle.requestControl }),
            transferOwner: machineChildTransferOwner({ request: lifecycle.requestControl }),
          }
        : {}),
    },
  })
  if ('unix' in listener) chmodSync(listener.unix, 0o600)
  if (stopping) {
    await handle.close()
    process.exit(0)
  }
  lifecycle?.ready('secret' in listener ? { port: handle.port } : {})
  return true
}
