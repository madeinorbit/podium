/**
 * WAIT FOR AN EFFECT TO SETTLE (ADR 12 D6, POD-6357).
 *
 * For the old per-command routes while they stay as thin adapters (plan Global
 * Constraints): the route creates the effect record through `sync.submit`, then
 * answers its old shape once the record has ended, so an older app, the CLI
 * and MCP see no change. New callers read the record's status from the feed
 * instead and never wait on a request.
 *
 * `unknown` counts as settled: nobody will move it without a person.
 *
 * SUBSCRIBE BEFORE READING. A settlement that commits between the read and the
 * subscription would otherwise be missed until the timeout.
 */

import { type EffectStatus, isEffectFinished } from '@podium/model'
import type { EffectRow, EffectsRepository } from '../../store/effects'
import type { LocalRefreshFeed } from '../local-refresh'

export interface EffectAwaitDeps {
  readonly repo: Pick<EffectsRepository, 'get'>
  readonly localRefresh: Pick<LocalRefreshFeed, 'on'>
}

const settled = (status: EffectStatus): boolean => isEffectFinished(status) || status === 'unknown'

/**
 * The record once it has settled, or as it stands when `timeoutMs` runs out.
 * Aborting stops only the wait.
 */
export async function awaitEffectSettled(
  deps: EffectAwaitDeps,
  id: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<EffectRow | undefined> {
  return await awaitEffect(deps, id, (row) => settled(row.status), timeoutMs, signal)
}

/**
 * The record once `reached` holds for it (or it has settled), or as it stands
 * when `timeoutMs` runs out. For an adapter that answers before the end, such
 * as an update's start, which answers once the record names its operation
 * (POD-6358).
 */
export async function awaitEffect(
  deps: EffectAwaitDeps,
  id: string,
  reached: (row: EffectRow) => boolean,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<EffectRow | undefined> {
  signal?.throwIfAborted()
  const { repo, localRefresh } = deps
  const done = (row: EffectRow) => reached(row) || settled(row.status)
  let resolveReached: (row: EffectRow) => void = () => undefined
  const reachedRow = new Promise<EffectRow>((resolve) => {
    resolveReached = resolve
  })
  const unsubscribe = localRefresh.on(['effect'], async (change) => {
    if (!('all' in change) && !change.ids.includes(id)) return
    const row = await repo.get(id)
    if (row !== undefined && done(row)) resolveReached(row)
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal?.reason)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
    signal?.throwIfAborted()
    const read = () => Promise.race([repo.get(id), aborted])
    const now = await read()
    if (now === undefined || done(now)) return now
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs)
    })
    const first = await Promise.race([reachedRow, timedOut, aborted])
    return first === 'timeout' ? await read() : first
  } finally {
    unsubscribe()
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
  }
}
