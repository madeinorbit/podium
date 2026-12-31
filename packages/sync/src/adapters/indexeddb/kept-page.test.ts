import type { MutationId } from '@podium/model'
import { actorUser, asUserId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import type { OutboxRecord } from '../../outbox/records'
import type { CachedReading } from '../../replica'
import { PageTransactions, windowLifecycle } from '../browser/page-transactions'
import type { IdbFactoryLike, IdbObjectStoreLike, IdbRequestLike } from './idb'
import { type DurabilityDegradation, IndexedDbBusyError, IndexedDbSyncStore } from './store'
import { freshFactory, readDurable } from './test-support'

/*
 * POD-9596: Safari keeps the page that is left, with its scripts stopped. A transaction
 * that still waits for an answer handled in JavaScript never ends there, and the next
 * page of the site waited behind its lock on the loading screen.
 */

const PRINCIPAL = asUserId('ada')
const QUEUED: OutboxRecord = {
  mutationId: 'unsent' as MutationId,
  command: { name: 'issues.close', version: 1, delivery: 'offline-eligible' },
  input: { entityId: 'ADA-1' },
  partitionKey: 'issue:ADA-1',
  attribution: { actor: actorUser(PRINCIPAL), onBehalfOf: PRINCIPAL },
  state: 'queued',
  queuedAt: 1_700_000_000_000,
  attempts: 0,
}
const reading = (entityId: string): CachedReading => ({
  entity: 'session',
  entityId,
  topic: 'session.activity',
  value: { busy: true },
  observedAt: 5,
  writtenAt: 6,
})

/**
 * One page over the browser's shared databases. `leave()` fires `pagehide`, then stops the
 * page: no request event reaches it any more, while its transactions stay alive as they do
 * in WebKit (a request nobody has handled keeps one open; here another read stands for it).
 */
function page(shared: IdbFactoryLike) {
  let frozen = false
  const listeners = { pagehide: [] as Function[], pageshow: [] as Function[] }
  const onRequest = (request: IdbRequestLike<unknown>, store: IdbObjectStoreLike): unknown => {
    let onsuccess: IdbRequestLike<unknown>['onsuccess'] = null
    request.onsuccess = (event) => {
      const deliver = (): void => {
        if (frozen) store.get(['', '', '']).onsuccess = deliver
        else onsuccess?.call(proxy, event)
      }
      deliver()
    }
    const proxy = new Proxy(request, {
      get: (target, key) => Reflect.get(target, key, target),
      set: (target, key, value) => {
        if (key === 'onsuccess') onsuccess = value
        else Reflect.set(target, key, value, target)
        return true
      },
    })
    return proxy
  }
  const bound = <T extends object>(target: T, own: Partial<Record<string, unknown>>): T =>
    new Proxy(target, {
      get(inner, key) {
        if (typeof key === 'string' && key in own) return own[key]
        const value = Reflect.get(inner, key, inner)
        return typeof value === 'function' ? value.bind(inner) : value
      },
      set: (inner, key, value) => Reflect.set(inner, key, value, inner),
    })
  const factory = bound(shared, {
    open: (name: string, version?: number) => {
      const request = shared.open(name, version)
      return bound(request, {
        get result() {
          const db = request.result
          return bound(db, {
            transaction: (names: string | string[], mode?: 'readonly' | 'readwrite') => {
              const tx = db.transaction(names, mode)
              return bound(tx, {
                objectStore: (at: string) => {
                  const store = tx.objectStore(at)
                  const read = (method: 'get' | 'getAll') => (query?: unknown) =>
                    onRequest(store[method](query) as IdbRequestLike<unknown>, store)
                  return bound(store, { get: read('get'), getAll: read('getAll') })
                },
              })
            },
          })
        },
      })
    },
  })
  const fire = (type: 'pagehide' | 'pageshow', persisted: boolean): void => {
    for (const listener of listeners[type]) listener({ persisted })
  }
  return {
    factory,
    guard: new PageTransactions(
      windowLifecycle({ addEventListener: (type, listener) => listeners[type].push(listener) }),
    ),
    leave(): void {
      fire('pagehide', true)
      frozen = true
    },
    comeBack(): void {
      frozen = false
      fire('pageshow', true)
    },
  }
}

/** Notes the scope of every transaction that asked for its commit. */
function watchCommits(shared: IdbFactoryLike, commits: string[][]): IdbFactoryLike {
  const open = shared.open.bind(shared)
  shared.open = (name, version) => {
    const request = open(name, version)
    const seen = new WeakSet<object>()
    return new Proxy(request, {
      get(target, key) {
        const value = Reflect.get(target, key, target)
        if (key !== 'result' || seen.has(value as object)) return value
        const db = value as typeof request.result
        seen.add(db)
        const begin = db.transaction.bind(db)
        db.transaction = (names, mode) => {
          const tx = begin(names, mode)
          const commit = tx.commit?.bind(tx)
          tx.commit = () => {
            commits.push([names].flat())
            commit?.()
          }
          return tx
        }
        return db
      },
      set: (target, key, value) => Reflect.set(target, key, value, target),
    })
  }
  return shared
}

const open = (
  factory: IdbFactoryLike,
  options: { guard?: PageTransactions; onDegraded?: (event: DurabilityDegradation) => void } = {},
) =>
  IndexedDbSyncStore.open({
    factory,
    ...(options.guard === undefined ? {} : { pageTransactions: options.guard }),
    onDegraded: options.onDegraded ?? (() => {}),
    lockTimeoutMs: 400,
  })

/** A page with one session on disk and one unsent change, as any signed-in page has. */
async function signedIn(factory: IdbFactoryLike, guard?: PageTransactions) {
  const store = await open(factory, guard === undefined ? {} : { guard })
  const view = store.viewFor(PRINCIPAL)
  view.cache.applyAtomic({
    operations: [
      { kind: 'upsert', entity: 'session', entityId: 's1', value: {}, provenance: { seq: 1 } },
    ],
    cursor: { feedId: 'feed', epoch: 'e1', seq: 1 },
  })
  await view.outbox.apply({
    put: [QUEUED],
    expect: [{ mutationId: QUEUED.mutationId, expect: 'absent' }],
  })
  await store.settled()
  expect(store.durability()).toBe('durable')
  return { store, view }
}

const turns = async (count = 6): Promise<void> => {
  for (let at = 0; at < count; at += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('a page kept in the back/forward cache (POD-9596)', () => {
  it.each([
    'before the page is kept',
    'as the page turns hidden, after pagehide',
  ] as const)('leaves the database to the next page when its readings are flushed %s', async (when) => {
    const shared = freshFactory()
    const left = page(shared)
    const { store, view } = await signedIn(left.factory, left.guard)

    let flush: Promise<void> | undefined
    if (when === 'before the page is kept') {
      flush = view.cache.writeReadingCache([reading('s1')], [])
      await Promise.resolve().then(() => {})
      left.leave()
    } else {
      left.leave()
      flush = view.cache.writeReadingCache([reading('s1')], [])
    }
    await turns()

    const next = await open(shared)
    expect(next.durability()).toBe('durable')
    expect(next.viewFor(PRINCIPAL).cache.readEntities()).toHaveLength(1)
    expect(await next.viewFor(PRINCIPAL).outbox.read()).toHaveLength(1)
    expect(await next.viewFor(PRINCIPAL).cache.readReadingCache()).toEqual([])
    next.close()

    // Back in the page: the write it could not finish is made now, once and whole.
    left.comeBack()
    await flush
    expect(store.durability()).toBe('durable')
    expect(await view.cache.readReadingCache()).toMatchObject([{ entityId: 's1', observedAt: 5 }])
  })

  it('does not lose or degrade a change being saved when the page is kept', async () => {
    const shared = freshFactory()
    const left = page(shared)
    const { store, view } = await signedIn(left.factory, left.guard)
    const second = { ...QUEUED, mutationId: 'second' as MutationId }
    const saved = view.outbox.apply({
      put: [second],
      expect: [{ mutationId: second.mutationId, expect: 'absent' }],
    })
    await Promise.resolve().then(() => {})
    left.leave()
    await turns()
    const next = await open(shared)
    expect(next.durability()).toBe('durable')
    next.close()

    left.comeBack()
    expect(await saved).toMatchObject({ ok: true })
    expect(store.durability()).toBe('durable')
    expect((await readDurable(shared)).outbox).toHaveLength(2)
  })

  it('asks for the commit of a queued change with its last write, and not for a cache write', async () => {
    const shared = freshFactory()
    const commits: string[][] = []
    const store = await open(watchCommits(shared, commits))
    const view = store.viewFor(PRINCIPAL)
    view.cache.applyAtomic({
      operations: [
        { kind: 'upsert', entity: 'session', entityId: 's1', value: {}, provenance: { seq: 1 } },
      ],
      cursor: { feedId: 'feed', epoch: 'e1', seq: 1 },
    })
    await store.settled()
    expect(commits).toEqual([])
    await view.outbox.apply({
      put: [QUEUED],
      expect: [{ mutationId: QUEUED.mutationId, expect: 'absent' }],
    })
    expect(commits).toEqual([['outbox']])
    expect((await readDurable(shared)).outbox).toHaveLength(1)
  })

  it('gives up after a bounded wait when a page holds the database all the same', async () => {
    const shared = freshFactory()
    const left = page(shared)
    const { view } = await signedIn(left.factory) // no guard: any page that never lets go
    left.leave()
    void view.cache.writeReadingCache([reading('s1')], [])
    await turns()

    const degraded = vi.fn()
    const next = await open(shared, { onDegraded: degraded })
    expect(next.durability()).toBe('unavailable')
    expect(degraded.mock.calls[0]?.[0].error).toBeInstanceOf(IndexedDbBusyError)

    left.comeBack()
    await turns()
    // Nothing was thrown away for it: the unsent change is still on disk.
    const again = await open(shared)
    expect(again.durability()).toBe('durable')
    expect(await again.viewFor(PRINCIPAL).outbox.read()).toHaveLength(1)
  })

  it('takes no part when the page is destroyed instead of kept', async () => {
    const listeners: ((event: { persisted?: boolean }) => void)[] = []
    const guard = new PageTransactions(
      windowLifecycle({
        addEventListener: (type, listener) => {
          if (type === 'pagehide') listeners.push(listener)
        },
      }),
    )
    for (const listener of listeners) listener({ persisted: false })
    await expect(guard.run(async () => 'ran')).resolves.toBe('ran')
  })
})
