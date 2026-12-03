/** The refs of this process's connected machines follow saved records (POD-7849). */
import { createLogger } from '@podium/logger'
import type { MachineId } from '@podium/model'
import type { LocalRefreshFeed } from '../local-refresh'
import type { GitRefWatch } from './git-ref-watch'

const log = createLogger('server:issues')
export const GIT_WATCH_REFRESH_MS = 2_000

export class GitRefWatchRefresh {
  private timer: ReturnType<typeof setTimeout> | undefined
  private running: Promise<void> | undefined
  private again = false
  private closed = false
  private readonly off: (() => void)[] = []

  constructor(
    private readonly deps: {
      readDefaultBase: () => Promise<string>
      invalidateRepos: () => Promise<void>
      localRefresh: Pick<LocalRefreshFeed, 'on'>
      watch: Pick<GitRefWatch, 'landingBasesChanged'>
      connectedHere: () => Iterable<MachineId>
    },
  ) {}

  async start(): Promise<void> {
    let applied = await this.defaultBase()
    this.off.push(
      this.deps.localRefresh.on(['issueProjection', 'repo'], async (change) => {
        // The registry holds base branches too. SQLite sees foreign commits through
        // data_version; Postgres needs this saved-record notification to drop that read.
        if (change.kind === 'repo') await this.deps.invalidateRepos()
        this.recheck()
      }),
      this.deps.localRefresh.on(['instancePreferences'], async () => {
        const now = await this.defaultBase()
        if (now === applied) return
        applied = now
        this.recheck()
      }),
    )
  }

  private async defaultBase(): Promise<string> {
    return (await this.deps.readDefaultBase()).trim()
  }

  /** One pass two seconds after the FIRST call, with one trailing pass for changes during it. */
  private recheck(): void {
    if (this.closed) return
    if (this.running !== undefined) {
      this.again = true
      return
    }
    if (this.timer !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.running = this.deps.watch
        .landingBasesChanged(this.deps.connectedHere())
        .catch((err: unknown) => log.warn('could not update the watched refs', { err }))
        .finally(() => {
          this.running = undefined
          if (this.again) {
            this.again = false
            this.recheck()
          }
        })
    }, GIT_WATCH_REFRESH_MS)
    this.timer.unref?.()
  }

  /** Stop listening, cancel a pending pass and drain one already using the store. */
  async close(): Promise<void> {
    this.closed = true
    for (const off of this.off.splice(0)) off()
    clearTimeout(this.timer)
    this.timer = undefined
    await this.running
  }
}
