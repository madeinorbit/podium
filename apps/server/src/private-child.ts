/**
 * THE PRIVATE LISTENER OF A SELF-HOSTED SERVER'S CHILD (POD-7767, POD-8168).
 *
 * A self-hosted server is one service with one public port. Its Sync child and its machine
 * child each listen on a PRIVATE listener only, and the server relays its client apps' and
 * daemons' sockets to them (`gateway/child-pipe.ts`):
 *
 * - an owner-only Unix socket beside the database (folder 0700, socket 0600; a file an earlier
 *   run left is removed at start, one a live process serves is never taken over);
 * - on Windows, loopback TCP on a port the OS picks, which the child names in its `ready`, and
 *   a secret made for each start that every request must carry (`gateway/relay-facts.ts`).
 *
 * Neither child ever listens on a network port.
 */

import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { storeEngineFor } from './store-database'
import type { TransferStoreOwner } from './transfer-store-control'
import type { UpdateBackupStore } from './update-backup-control'

/** The children that listen privately: each gets a folder of its own. */
export type PrivateChildName = 'sync' | 'machine'

/** The longest Unix socket path used beside the database (see the wake-up socket's rule). */
const MAX_SOCKET_PATH = 100

/** Where a child listens: its Unix socket, or (Windows) a loopback port its `ready` names. */
export type PrivateListener = { readonly unix: string } | { readonly secret: string }

/** How the server reaches a child it started: its socket, or its port and secret. */
export type PrivateChildAddress =
  | { readonly unix: string }
  | { readonly port: number; readonly secret: string }

/** Whether this platform's private listener is a Unix socket; Windows' is loopback TCP. */
export function privateChildUsesUnixSocket(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'win32'
}

/**
 * Where the `name` child of the database at `location` listens: `<database folder>/<name>/
 * <database name>.sock` beside a SQLite file, the same rules as the wake-up socket
 * (`store/workspace-wake-up-local.ts`). A Postgres URL, or a path past the platform's limit,
 * gets an owner-only folder under the system temp folder, named by a hash of the location.
 */
export function privateChildSocketPath(location: string, name: PrivateChildName): string {
  const sqlite = storeEngineFor(location) !== 'pg'
  const absolute = sqlite ? resolve(location) : location
  const hash = createHash('sha256').update(absolute).digest('hex').slice(0, 24)
  if (sqlite) {
    const beside = join(dirname(absolute), name, `${basename(absolute)}.sock`)
    if (Buffer.byteLength(beside) <= MAX_SOCKET_PATH) return beside
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user'
  return join(tmpdir(), `podium-${name}-${uid}`, `${hash}.sock`)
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
export async function preparePrivateChildSocket(
  path: string,
  name: PrivateChildName,
): Promise<void> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  // `mkdirSync`'s mode is filtered by the umask, and an existing folder keeps its own.
  chmodSync(dirname(path), 0o700)
  if (!existsSync(path)) return
  if (await someoneServes(path)) {
    throw new Error(`another process serves the ${name} socket ${path}`)
  }
  unlinkSync(path)
}

/**
 * A child's address once it said `ready`: its socket, or (Windows) the port its `ready` named
 * with the secret of the start; undefined while a Windows child has named no port.
 */
export function privateChildAddress(
  socketPath: string,
  secret: string | undefined,
  readyPort: number | undefined,
): PrivateChildAddress | undefined {
  if (secret === undefined) return { unix: socketPath }
  return readyPort === undefined ? undefined : { port: readyPort, secret }
}

/** What the machine child's entry hands `startServer`: its listener and its parent's port. */
export interface MachineChildRun {
  readonly listener: PrivateListener
  readonly publicPort: number
  readonly updateBackup?: UpdateBackupStore
  /** The database owner's part of a server move, asked over the child's line (POD-9044). */
  readonly transferOwner?: TransferStoreOwner
}
