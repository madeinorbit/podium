/**
 * A temp root in memory for a test run whose cases open real databases (POD-9234).
 *
 * The daemon's database commits with `synchronous = FULL` and the machine's state file is
 * published with an fsync of the file and its directory. That is what the product promises, so
 * the tests run it as it is, but a test proves nothing about the disk under it. On a disk, each
 * sync also waits for whatever other processes have written to it: `connection-state.test.ts`
 * made 3,316 syncs in one lean gate, 44 of its 52 seconds, and one busy moment on the host was
 * enough to push an arbitrary case over its limit. On tmpfs the same calls return at once.
 */
import { mkdtempSync, readdirSync, rmSync, statfsSync } from 'node:fs'
import { join } from 'node:path'

const PREFIX = 'podium-lean-'
/** `f_type` of a tmpfs, from linux/magic.h. */
const TMPFS_MAGIC = 0x01021994
/** Far above what one run holds at a time, so the run never meets a full filesystem. */
export const MEMORY_TMP_MIN_FREE_BYTES = 512 * 1024 * 1024

export interface MemoryTmpRoot {
  readonly dir: string
  release(): void
}

export interface MemoryTmpRootDeps {
  /** Where to look for a memory filesystem. */
  readonly base?: string
  readonly statfs?: (path: string) => { type: number; bavail: number; bsize: number }
  readonly pidAlive?: (pid: number) => boolean
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: it runs, as somebody else.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/** Remove the roots of runs that were killed: nothing else would give their memory back. */
function sweep(base: string, alive: (pid: number) => boolean): void {
  for (const name of readdirSync(base)) {
    const pid = name.startsWith(PREFIX) ? /^(\d+)-/.exec(name.slice(PREFIX.length))?.[1] : undefined
    if (pid === undefined || alive(Number(pid))) continue
    try {
      rmSync(join(base, name), { recursive: true, force: true })
    } catch {
      // Another user's leftover; it is theirs to remove.
    }
  }
}

/**
 * A fresh directory on `/dev/shm`, or undefined where there is no such memory filesystem with
 * room (macOS, a container with a small one): the run then keeps the temp root it has.
 */
export function openMemoryTmpRoot(deps: MemoryTmpRootDeps = {}): MemoryTmpRoot | undefined {
  const base = deps.base ?? '/dev/shm'
  try {
    const fs = (deps.statfs ?? statfsSync)(base)
    if (fs.type !== TMPFS_MAGIC) return undefined
    sweep(base, deps.pidAlive ?? pidAlive)
    if (fs.bavail * fs.bsize < MEMORY_TMP_MIN_FREE_BYTES) return undefined
    const dir = mkdtempSync(join(base, `${PREFIX}${process.pid}-`))
    return { dir, release: () => rmSync(dir, { recursive: true, force: true }) }
  } catch {
    return undefined
  }
}
