/**
 * WAIT FOR SOMETHING TO CHANGE, WITHOUT ASKING AGAIN AND AGAIN (POD-9317).
 *
 * The wait hangs on the workspace's change notices (`local-refresh`): any process that saves a
 * record wakes it, and only then are the rows read again, at most once per {@link UntilOptions.gapMs}.
 * Nothing is held between two reads: no transaction, no connection to the database. It listens
 * before it reads first, so a change between the two is not missed, and it reads once more when
 * the time is up, which heals a lost notice. It ends when `signal` aborts.
 */

import type { LocalRefreshChange } from '../local-refresh'
import type { AssistantRunReads } from './run-control'
import type { AssistantToolContext } from './tools'

export interface UntilOptions<T> {
  readonly runs: Pick<AssistantRunReads, 'onChange'>
  readonly kinds: readonly string[]
  /** Asked of every change, also while a read runs. */
  readonly matters: (change: LocalRefreshChange) => boolean
  readonly read: () => Promise<T>
  readonly reached: (value: T) => boolean
  readonly timeoutMs: number
  readonly signal: AbortSignal
  /** The least time between two reads. */
  readonly gapMs?: number
}

const DEFAULT_GAP_MS = 500

/** How long a tool may watch what came of its act: `ms`, or less when the call says so. */
export const patience = (ctx: Pick<AssistantToolContext, 'patienceMs'>, ms: number): number =>
  Math.min(ms, ctx.patienceMs ?? ms)

export async function until<T>(options: UntilOptions<T>): Promise<T> {
  const { signal, gapMs = DEFAULT_GAP_MS } = options
  signal.throwIfAborted()
  const endsAt = performance.now() + options.timeoutMs
  let changed = false
  let wake: () => void = () => undefined
  const off = options.runs.onChange(options.kinds, (change) => {
    if (!options.matters(change)) return
    changed = true
    wake()
  })
  const onAbort = () => wake()
  signal.addEventListener('abort', onAbort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  /** Sleep `ms`, or less when woken. */
  const sleep = async (ms: number, early: () => boolean): Promise<void> => {
    if (ms <= 0 || early()) return
    await new Promise<void>((resolve) => {
      wake = () => {
        if (early()) resolve()
      }
      timer = setTimeout(resolve, ms)
    })
    clearTimeout(timer)
  }
  try {
    for (;;) {
      changed = false
      const readAt = performance.now()
      const value = await options.read()
      signal.throwIfAborted()
      // The read that began when the time was up is the last one.
      if (options.reached(value) || readAt >= endsAt) return value
      await sleep(endsAt - performance.now(), () => changed || signal.aborted)
      signal.throwIfAborted()
      const gap = Math.min(readAt + gapMs, endsAt) - performance.now()
      await sleep(gap, () => signal.aborted)
      signal.throwIfAborted()
    }
  } finally {
    off()
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }
}
