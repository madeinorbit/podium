/**
 * THE CALL CONTEXT OF A NODE PROCESS'S RECORDS (POD-8104).
 *
 * ```ts
 * import { runWithLogContext } from '@podium/logger/node'
 * runWithLogContext({ workspaceId }, () => serve(request))
 * ```
 *
 * Every record built while `fn` runs, and in every timer, promise continuation and callback it
 * starts, carries the context's fields, unless the call names the same field itself (the call
 * wins; see `setLogContextSource` in `../logger`). The fields live in an `AsyncLocalStorage`,
 * which is why this is behind `./node`: the browser-safe root holds only the hook, and nothing
 * there imports `node:async_hooks`.
 *
 * Loading this module installs the source, once per process. A process that never loads it
 * builds its records exactly as before.
 *
 * A PROCESS-LEVEL THING STARTED FROM INSIDE A CONTEXT KEEPS IT FOREVER: an interval created while
 * serving workspace A names A on every line it writes, for any workspace. So whatever outlives
 * the call that created it (a shared timer, a pool, a lazily opened file) is created inside
 * {@link runOutsideLogContext}, and a callback a shared emitter calls back later is wrapped with
 * {@link bindLogContext} where it is handed over.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { setLogContextSource } from '../logger'
import type { Fields } from '../record'

const storage = new AsyncLocalStorage<Readonly<Fields> | undefined>()

setLogContextSource(() => storage.getStore())

/**
 * Run `fn` with `fields` as the call context: merged over the context it is called in, so an
 * inner context names what it adds and keeps the rest.
 */
export function runWithLogContext<T>(fields: Fields, fn: () => T): T {
  const outer = storage.getStore()
  return storage.run(Object.freeze(outer ? { ...outer, ...fields } : { ...fields }), fn)
}

/**
 * Run `fn` with no call context at all: for a process-level timer, pool, listener or sink that
 * is created lazily by whatever call needs it first.
 */
export function runOutsideLogContext<T>(fn: () => T): T {
  return storage.run(undefined, fn)
}

/**
 * `fn`, fixed to the call context it is bound in (none, if it is bound outside one): for a
 * callback handed to a shared emitter that calls it later from its own context.
 */
export function bindLogContext<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const bound = storage.getStore()
  return (...args: A) => storage.run(bound, () => fn(...args))
}

/** The current call context, or undefined outside one. */
export function currentLogContext(): Readonly<Fields> | undefined {
  return storage.getStore()
}
