import { existsSync, readFileSync } from 'node:fs'
import { mkdir, open, readFile, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { fsyncPath } from '@podium/runtime/fsync'
import {
  holderIsLive,
  type ProcessIdentityTriple,
  selfIdentityTriple,
} from '@podium/runtime/instance-guard'
import { TRPCError } from '@trpc/server'

/**
 * Whether the process that wrote this lock still runs. Its pid alone does not say: a restarted
 * container hands the same pids out again, and a dead server's lock would refuse every move.
 */
function ownerIsLive(owner: Partial<ProcessIdentityTriple>): boolean {
  return typeof owner.pid !== 'number' || holderIsLive({ ...owner, pid: owner.pid })
}

export function transferLockHeld(path: string): boolean {
  if (!existsSync(path)) return false
  try {
    const owner = JSON.parse(readFileSync(path, 'utf8')) as Partial<ProcessIdentityTriple>
    return ownerIsLive(owner)
  } catch {
    return true
  }
}

export class TransferLock {
  private handle: Awaited<ReturnType<typeof open>> | undefined

  constructor(
    readonly path: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async acquire(): Promise<void> {
    if (this.handle) throw new Error('server transfer lock is already held')
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
    for (;;) {
      try {
        const handle = await open(this.path, 'wx', 0o600)
        try {
          await handle.writeFile(
            `${JSON.stringify({ ...selfIdentityTriple(), acquiredAt: this.now().toISOString() })}\n`,
          )
          await handle.sync()
          fsyncPath(dirname(this.path))
          this.handle = handle
          return
        } catch (error) {
          await handle.close()
          await rm(this.path, { force: true })
          throw error
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        let owner: Partial<ProcessIdentityTriple>
        try {
          owner = JSON.parse(await readFile(this.path, 'utf8')) as Partial<ProcessIdentityTriple>
        } catch {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'another server transfer owns an unreadable lock',
          })
        }
        if (ownerIsLive(owner)) {
          throw new TRPCError({ code: 'CONFLICT', message: 'another server transfer is active' })
        }
        await rm(this.path, { force: true })
        fsyncPath(dirname(this.path))
      }
    }
  }

  async release(): Promise<void> {
    const handle = this.handle
    if (!handle) return
    this.handle = undefined
    await handle.close()
    if (existsSync(this.path)) {
      await rm(this.path, { force: true })
      fsyncPath(dirname(this.path))
    }
  }
}
