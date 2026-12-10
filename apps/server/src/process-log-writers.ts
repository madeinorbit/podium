/**
 * THE LOG WRITERS OF ONE SERVER PROCESS (POD-8148).
 *
 * Each writes files under this process's state or log folder on its own: the client log and
 * crash ingestion (`logs/clients`), a raised remote daemon's records (`logs/fleet`), and the
 * mobile client versions seen (`mobile-client-versions.json`, rewritten on an interval with a
 * synchronous write). A process builds ONE of each, `startServer` puts them on its
 * `ServerProcess`, and every workspace's registry takes them: a process with many workspaces
 * must not run one writer per workspace over the same files.
 *
 * Version records and connected client ids are keyed by workspace. The two log stores keep each
 * workspace's files in its own folder (POD-8104: `clients/<workspace>/…`, `fleet/<workspace>/…`),
 * picked from the workspace each registry's door names.
 */
import { join } from 'node:path'
import { createLogger } from '@podium/logger'
import { stateDir } from '@podium/runtime/local-machine'
import { MobileClientVersions } from './gateway/mobile-client-versions'
import { FleetLogStore } from './modules/logs/fleet-store'
import { LogIngestService } from './modules/logs/service'

const log = createLogger('server:logs')

export interface ProcessLogWriters {
  /** Client log and crash ingestion: each registry calls it through its `WorkspaceLogIngest`. */
  readonly logs: LogIngestService
  /** Where a raised remote daemon's records land (POD-3156). */
  readonly fleetLogs: FleetLogStore
  /** The mobile client versions seen on this process's sockets. */
  readonly mobileVersions: MobileClientVersions
  /** Drain and release them all: once, after every registry of the process is disposed. */
  close(): Promise<void>
}

/**
 * Open this process's writers. The two log stores open their file sinks lazily on the first
 * batch; the versions file is read and rewritten now, then on its interval.
 */
export function openProcessLogWriters(): ProcessLogWriters {
  // Client log + crash ingestion (chunk 3 of the logging strategy). Its file sinks open lazily
  // on the first forwarded batch, so a server nobody forwards to opens none.
  const logs = new LogIngestService()
  // FLEET DAEMON LOG CAPTURE (POD-3156, POD-3184). The store's file sinks open
  // lazily on the first batch, and a daemon now forwards `warn`+ without being
  // asked — so a server with a healthy remote fleet opens a file per machine
  // and writes very little to it, and one whose only daemon is its own process
  // still opens nothing (that daemon does not forward outside a raise).
  const fleetLogs = new FleetLogStore()
  const mobileVersions = new MobileClientVersions(join(stateDir(), 'mobile-client-versions.json'))
  let closing: Promise<void> | undefined
  return {
    logs,
    fleetLogs,
    mobileVersions,
    close: () => {
      // Each isolated, as the shutdown steps are (POD-611). The client and fleet log sinks
      // write synchronously, so nothing is buffered and releasing their descriptors loses no
      // records; the versions file takes its last checkpoint and its interval ends.
      closing ??= Promise.allSettled([
        logs.close(),
        fleetLogs.close(),
        (async () => mobileVersions.close())(),
      ]).then((results) => {
        for (const result of results)
          if (result.status === 'rejected')
            log.warn('a process log writer did not close', { err: result.reason })
      })
      return closing
    },
  }
}
