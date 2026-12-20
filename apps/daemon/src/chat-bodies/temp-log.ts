import { constants, openSync, readSync, realpathSync, type Stats } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

/** The adapter recognizes the harness's log name. Only that exact name directly in
 * the OS temp folder is eligible, never a link or subfolder. The caller closes the fd. */
export function openTempLog(file: string): number | undefined {
  const dir = tmpdir()
  const name = basename(file)
  if (file !== join(dir, name)) return undefined
  try {
    const real = realpathSync(file)
    if (real !== join(realpathSync(dir), name)) return undefined
    // Refuse a link swapped in at open and avoid waiting for a writer on a FIFO.
    return openSync(
      real,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    )
  } catch {
    // The OS may already have removed the log.
    return undefined
  }
}

/** A temp folder is shared. Check the opened file against the session record before
 * spooling anything. The recorded tail may omit a final line break. */
export function matchesTempLog(fd: number, stat: Stats, tail: string, bytes?: number): boolean {
  if (!tail || stat.nlink !== 1 || (bytes !== undefined && stat.size !== bytes)) return false
  if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) return false
  const suffix = Buffer.from(tail)
  if (stat.size < suffix.length) return false
  const end = Buffer.alloc(Math.min(stat.size, suffix.length + 1))
  if (readSync(fd, end, 0, end.length, stat.size - end.length) !== end.length) return false
  return (
    end.subarray(-suffix.length).equals(suffix) ||
    (end.at(-1) === 10 && end.subarray(0, -1).equals(suffix))
  )
}
