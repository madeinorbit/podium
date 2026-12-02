/**
 * THE DAEMON WATCHES THE BRANCHES IT IS TOLD ABOUT (POD-7677; ADR 15 D2, D4, D6).
 *
 * The server says which refs this machine watches in the machine setting `git-watched-refs`: the
 * parent branches and landing bases of the issues placed here. This watch looks at each with the
 * local git and sets the `gitRefTip` report value of that ref. The report store keeps the value
 * last set per ref and stores a report only when the tip differs from it, so a tip is reported
 * once when it first is seen and again whenever it moves; while the link is down only the newest
 * tip of a ref waits.
 *
 * - A ref that cannot be read (the repository is gone, the ref not there yet, git failed) sets
 *   nothing: the last tip stays, and when the ref is readable again an unchanged tip is not a
 *   report.
 * - A ref the list no longer names is no longer looked at, and its value is forgotten, so a ref
 *   that comes back is reported again.
 *
 * WHY A TIMER OF 15 SECONDS. A ref moves in another checkout, by a merge or a push the daemon does
 * not run, so there is no event to wait for. A file watch would have to follow loose refs, packed
 * refs and the reflog in every repository, across worktrees and platforms; one `rev-parse` per
 * watched ref every 15 s is cheap (a handful of refs per machine) and halves the 30 s the server's
 * sweep took. The timer runs only while the list names a ref, and a new list is looked at at once.
 *
 * MEMORY. The list is the stored setting; the last tips are the report store's values. Only the
 * pass in flight and its timer are held here.
 */
import { createLogger } from '@podium/logger'
import {
  GIT_WATCHED_REFS_SETTING_KEY,
  type GitRefTipReport,
  type GitWatchedRef,
  GitWatchedRefsSetting,
  gitRefTipKey,
} from '@podium/protocol/daemon'
import type { ReportValue } from '../db'
import { localRepoOp } from '../repo-op-exec'
import type { DaemonSettings } from '../settings'

const log = createLogger('daemon:git-watch')

/** How often the watched refs are looked at while there are any. */
export const GIT_WATCH_INTERVAL_MS = 15_000

/** The tip of `ref` in the repository at `repoPath`, or `undefined` when it cannot be read. */
export async function readLocalRefTip(repoPath: string, ref: string): Promise<string | undefined> {
  const res = await localRepoOp('revParseVerify', repoPath, { ref })
  if (!res.ok) return undefined
  const tip = res.output.trim().split('\n')[0]?.trim() ?? ''
  return /^[0-9a-f]{7,64}$/i.test(tip) ? tip : undefined
}

export interface GitRefWatchDeps {
  readonly settings: Pick<DaemonSettings, 'registerSettingHandler' | 'currentSetting'>
  /** This machine's id: the scope of the setting. */
  readonly machineId: () => string
  /** The report value kind the tips are set on. */
  readonly tips: Pick<ReportValue<GitRefTipReport>, 'set' | 'retain'>
  readonly readTip?: (repoPath: string, ref: string) => Promise<string | undefined>
  readonly intervalMs?: number
}

export interface GitRefWatch {
  /** Look at every watched ref now, and keep the timer going while there are any. */
  check(): Promise<void>
  /** Stop the timer and the handler; nothing runs after it. */
  close(): void
}

/** Register the setting's handler and look at what the stored setting names. */
export function createGitRefWatch(deps: GitRefWatchDeps): GitRefWatch {
  const readTip = deps.readTip ?? readLocalRefTip
  const intervalMs = deps.intervalMs ?? GIT_WATCH_INTERVAL_MS
  let timer: ReturnType<typeof setTimeout> | undefined
  let running: Promise<void> | undefined
  let rerun = false
  let closed = false

  const watched = (): GitWatchedRef[] => {
    const held = deps.settings.currentSetting(
      'machine',
      deps.machineId(),
      GIT_WATCHED_REFS_SETTING_KEY,
    )
    if (!held) return []
    const parsed = GitWatchedRefsSetting.safeParse(held.value)
    return parsed.success ? parsed.data.refs : []
  }

  const arm = (count: number): void => {
    if (timer) clearTimeout(timer)
    timer = undefined
    if (closed || count === 0) return
    timer = setTimeout(() => {
      timer = undefined
      void check()
    }, intervalMs)
    timer.unref?.()
  }

  const pass = async (): Promise<number> => {
    const refs = watched()
    deps.tips.retain(new Set(refs.map(gitRefTipKey)))
    for (const { repoPath, ref } of refs) {
      if (closed) break
      let tip: string | undefined
      try {
        tip = await readTip(repoPath, ref)
      } catch {
        tip = undefined
      }
      if (tip === undefined || closed) continue
      try {
        deps.tips.set({ repoPath, ref, tip })
      } catch (err) {
        log.warn('could not store a watched ref tip', { repoPath, ref, err })
      }
    }
    return refs.length
  }

  const check = async (): Promise<void> => {
    if (closed) return
    if (running) {
      rerun = true
      return await running
    }
    running = (async () => {
      let count = 0
      do {
        rerun = false
        try {
          count = await pass()
        } catch (err) {
          log.warn('watching the git refs failed', { err })
        }
      } while (rerun && !closed)
      arm(count)
    })().finally(() => {
      running = undefined
    })
    return await running
  }

  const unregister = deps.settings.registerSettingHandler(GIT_WATCHED_REFS_SETTING_KEY, {
    schema: GitWatchedRefsSetting,
    apply: () => {
      // The new list is stored before this runs; look at it now, without holding the apply.
      void check()
      return { outcome: 'done' }
    },
    dropped: () => {
      void check()
    },
  })

  return {
    check,
    close() {
      closed = true
      if (timer) clearTimeout(timer)
      timer = undefined
      unregister()
    },
  }
}
