import { observeLiveConnection } from '@podium/client-core/live-connection'
import { SocketHub, type WebSocketLike } from '@podium/client-core/socket-transport'
import { addSink, type LogRecord, resetLogging, setLogLevel } from '@podium/logger'
import { actorUser, asMutationId, asUserId } from '@podium/model'
import { CLIENT_WIRE_VERSION, encode, wireSchemaDigest } from '@podium/protocol'
import { IndexedDbSyncStore } from '@podium/sync/adapters/indexeddb'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { currentSkew, reportSkew, resetSkewNotice } from '@/app/skew-notice'
import { reloadBudgetSpent } from '@/lib/reload-budget'
import { registerReloadGuard, registerReloadPreparation } from '@/lib/reload-preparation'
import { freshInterfaceUrl } from '@/lib/reload-route'
import {
  checkRefusedReconnect,
  checkServedAssets,
  checkServerVersion,
  forceReload,
  recoverFromWireSkew,
  resetWireSkewRecovery,
} from './version-guard'

const ORIGIN = 'https://relay.test'
const COUNTER_KEY = 'podium.vreload'

/** The budget as the guard writes it: attempts, and the served build they were spent against. */
const budgetFor = (target: string, spent: number) => JSON.stringify({ n: spent, t: target })
/** The key the guard derives from a `/version` body — `wireVersion/wireSchemaDigest`. */
const targetOf = (wire: number, digest?: string) => `${wire}/${digest ?? '?'}`

let reload: ReturnType<typeof vi.fn>
let unregister: ReturnType<typeof vi.fn>
let cacheDelete: ReturnType<typeof vi.fn>
let store: Map<string, string>
let releaseDocument: (() => void) | undefined
// POD-3911: a successful navigation ends a document; each new one gets a fresh latch.
function nextDocument(): void {
  releaseDocument?.()
  releaseDocument = registerReloadPreparation(async () => {})
}

// POD-3911: Bun's happy-dom window and global location must observe the same
// navigation; recovery calls window.location.replace while the guard reads the global.
function stubLocation(origin: string, pathname = '/'): void {
  const location = {
    reload,
    replace: reload,
    origin,
    protocol: new URL(origin).protocol,
    href: `${origin}${pathname}`,
    pathname,
  }
  vi.stubGlobal('location', location)
  vi.spyOn(window, 'location', 'get').mockReturnValue(location as unknown as Location)
}

/** A minimal `/version` fetch Response stub. */
function versionResponse(body: unknown): {
  ok: boolean
  status: number
  json: () => Promise<unknown>
} {
  return { ok: true, status: 200, json: async () => body }
}

beforeEach(() => {
  resetWireSkewRecovery()
  nextDocument()
  reload = vi.fn()
  unregister = vi.fn().mockResolvedValue(true)
  cacheDelete = vi.fn().mockResolvedValue(true)
  store = new Map<string, string>()

  vi.stubGlobal('navigator', {
    serviceWorker: { getRegistrations: vi.fn().mockResolvedValue([{ unregister }]) },
  })
  vi.stubGlobal('caches', {
    keys: vi.fn().mockResolvedValue(['podium-precache', 'podium-runtime']),
    delete: cacheDelete,
  })
  // POD-3911: browsers replace the document via the network-only recovery entry.
  stubLocation(ORIGIN)
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, String(v))
    },
    removeItem: (k: string) => {
      store.delete(k)
    },
  })
})

afterEach(() => {
  releaseDocument?.()
  releaseDocument = undefined
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('forceReload', () => {
  it('unregisters every service worker, deletes every cache, then reloads', async () => {
    await forceReload()
    expect(unregister).toHaveBeenCalledTimes(1)
    expect(cacheDelete).toHaveBeenCalledTimes(2)
    expect(reload).toHaveBeenCalledTimes(1)
    expect(reload).toHaveBeenCalledWith(freshInterfaceUrl(`${ORIGIN}/`))
  })

  it('still reloads when the service-worker + caches APIs are unavailable', async () => {
    vi.stubGlobal('navigator', {})
    vi.stubGlobal('caches', undefined)
    await forceReload()
    expect(reload).toHaveBeenCalledTimes(1)
  })
})

describe('checkServerVersion', () => {
  it('returns ok and does not reload when the wire versions match, clearing a stale counter', async () => {
    store.set(COUNTER_KEY, '1') // a leftover counter from an earlier blip
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        versionResponse({
          wireVersion: CLIENT_WIRE_VERSION,
          minSupportedVersion: CLIENT_WIRE_VERSION,
          appVersion: 'test',
        }),
      ),
    )
    const result = await checkServerVersion(ORIGIN)
    expect(result).toBe('ok')
    expect(reload).not.toHaveBeenCalled()
    expect(store.has(COUNTER_KEY)).toBe(false)
  })

  it('hard-reloads when the server wire version differs from the bundle', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        versionResponse({
          wireVersion: CLIENT_WIRE_VERSION + 1,
          minSupportedVersion: CLIENT_WIRE_VERSION,
          appVersion: 'test',
        }),
      ),
    )
    const result = await checkServerVersion(ORIGIN)
    expect(result).toBe('reloaded')
    expect(unregister).toHaveBeenCalledTimes(1)
    expect(cacheDelete).toHaveBeenCalledTimes(2)
    expect(reload).toHaveBeenCalledTimes(1)
    // First reload recorded — AGAINST the build it is aimed at, which is what lets a later,
    // different build start over instead of inheriting this attempt (POD-2253).
    expect(store.get(COUNTER_KEY)).toBe(budgetFor(targetOf(CLIENT_WIRE_VERSION + 1), 1))
  })

  it('does not reload when this client is ahead of its server', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        versionResponse({
          wireVersion: CLIENT_WIRE_VERSION - 1,
          minSupportedVersion: CLIENT_WIRE_VERSION - 1,
          appVersion: 'test',
        }),
      ),
    )
    const result = await checkServerVersion(ORIGIN)
    expect(result).toBe('server-behind')
    expect(reload).not.toHaveBeenCalled()
  })

  it('tells the user the server is behind, not that the build is stale', async () => {
    resetSkewNotice()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        versionResponse({
          wireVersion: CLIENT_WIRE_VERSION - 1,
          minSupportedVersion: CLIENT_WIRE_VERSION - 1,
          appVersion: 'test',
        }),
      ),
    )
    await checkServerVersion(ORIGIN)
    expect(currentSkew()).toEqual(
      expect.objectContaining({
        message: expect.stringContaining('server'),
      }),
    )
    expect(currentSkew()?.message).not.toContain('bun run build')
  })

  it('does not burn a reload attempt on the server-behind path', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        versionResponse({
          wireVersion: CLIENT_WIRE_VERSION - 1,
          minSupportedVersion: CLIENT_WIRE_VERSION - 1,
        }),
      ),
    )
    await checkServerVersion(ORIGIN)
    expect(store.has(COUNTER_KEY)).toBe(false)
  })

  it('hard-reloads when the bundle is older than the server minimum', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        versionResponse({
          wireVersion: CLIENT_WIRE_VERSION,
          minSupportedVersion: CLIENT_WIRE_VERSION + 1,
          appVersion: 'test',
        }),
      ),
    )
    const result = await checkServerVersion(ORIGIN)
    expect(result).toBe('reloaded')
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('blocks (no further reload) after two reloads at the same build, surfacing an error', async () => {
    // Already reloaded twice this session AT THIS BUILD — the loop the budget exists to stop.
    store.set(COUNTER_KEY, budgetFor(targetOf(CLIENT_WIRE_VERSION + 1), 2))
    // A REAL sink with no pinned level, per the epic's testing note: the
    // diagnostic moved from the console to the logger, and a capture pinned at
    // `trace` would observe records a deployment never emits.
    const logged: LogRecord[] = []
    setLogLevel('warn')
    addSink({ name: 'capture', write: (record) => logged.push(record) })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        versionResponse({
          wireVersion: CLIENT_WIRE_VERSION + 1,
          minSupportedVersion: CLIENT_WIRE_VERSION,
          appVersion: 'test',
        }),
      ),
    )
    const result = await checkServerVersion(ORIGIN)
    expect(result).toBe('blocked')
    expect(reload).not.toHaveBeenCalled()
    expect(logged.filter((r) => r.level === 'error')).toHaveLength(1)
    resetLogging()
  })

  it('treats a fetch rejection as ok (never blocks on a flaky /version)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
    const result = await checkServerVersion(ORIGIN)
    expect(result).toBe('ok')
    expect(reload).not.toHaveBeenCalled()
  })

  it('treats a non-JSON /version body as ok (old server serving the SPA shell)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('Unexpected token < in JSON')
        },
      }),
    )
    const result = await checkServerVersion(ORIGIN)
    expect(result).toBe('ok')
    expect(reload).not.toHaveBeenCalled()
  })
})

/**
 * THE CHECK THE WIRE VERSION COULD NOT MAKE (POD-1610).
 *
 * The stale bundle and its server agreed on wire 2 for three days while failing
 * to understand each other, because `CLIENT_WIRE_VERSION` is coarse on purpose. These
 * cases pin the finer one — and, as importantly, pin the two ways it must NOT
 * fire: on a matched pair, and on a server too old to advertise a digest at all.
 */
describe('checkServerVersion — schema digest', () => {
  const matched = {
    wireVersion: CLIENT_WIRE_VERSION,
    minSupportedVersion: CLIENT_WIRE_VERSION,
    appVersion: 'test',
    wireSchemaDigest: wireSchemaDigest(),
  }

  beforeEach(() => {
    resetSkewNotice()
  })

  it('CAN SAY NO: a matched pair does not reload and raises no notice', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(versionResponse(matched)))
    expect(await checkServerVersion(ORIGIN)).toBe('ok')
    expect(reload).not.toHaveBeenCalled()
    expect(currentSkew()).toBeNull()
  })

  it('says nothing when the server does not advertise a digest at all', async () => {
    // An older server. Silence is not skew — treating it as skew would reload-loop
    // every deployment that predates the field.
    const { wireSchemaDigest: _omitted, ...noDigest } = matched
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(versionResponse(noDigest)))
    expect(await checkServerVersion(ORIGIN)).toBe('ok')
    expect(currentSkew()).toBeNull()
  })

  it('hard-reloads on a digest mismatch, even at the same wire version', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(versionResponse({ ...matched, wireSchemaDigest: 'deadbeefdeadbeef' })),
    )
    expect(await checkServerVersion(ORIGIN)).toBe('reloaded')
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('raises a VISIBLE notice once reloading has failed twice', async () => {
    store.set(COUNTER_KEY, budgetFor(targetOf(CLIENT_WIRE_VERSION, 'deadbeefdeadbeef'), 2))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(versionResponse({ ...matched, wireSchemaDigest: 'deadbeefdeadbeef' })),
    )
    expect(await checkServerVersion(ORIGIN)).toBe('blocked')
    // The whole point: 'blocked' used to be a console.error and nothing else.
    const notice = currentSkew()
    expect(notice?.source).toBe('boot-digest')
    expect(notice?.message).toContain('different app builds')
    // ONE REMEDY, NOT A SECOND PRESCRIPTION (POD-2102, spec §6.1). The banner
    // used to name a specific button; that button is the panel's business, and
    // naming it here was how the two surfaces came to recommend different
    // things. It points at the panel now.
    expect(notice?.message).toContain('update panel')
    expect(notice?.message).not.toContain('bun run build')
  })

  /**
   * THE BUDGET IS SPENT AGAINST A BUILD, NOT INTO THE AIR (POD-2253).
   *
   * The first real update on a live instance changed the wire digest, which is the moment the
   * guard exists for — and it met a budget already emptied against an earlier, unrelated
   * mismatch, so the tab never reloaded and stayed dead until the service worker was cleared by
   * hand. These cases pin BOTH halves: a new digest earns a fresh attempt, and a repeat against
   * the same digest still stops, because the second is the loop the budget is actually for.
   */
  const spentDigest = 'deadbeefdeadbeef'
  const nextDigest = 'feedfacefeedface'

  const serveDigest = (digest: string) =>
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(versionResponse({ ...matched, wireSchemaDigest: digest })),
    )

  it('a budget spent against an EARLIER build does not strand the tab on a new one', async () => {
    store.set(COUNTER_KEY, budgetFor(targetOf(CLIENT_WIRE_VERSION, spentDigest), 2))
    serveDigest(nextDigest)
    expect(await checkServerVersion(ORIGIN)).toBe('reloaded')
    expect(reload).toHaveBeenCalledTimes(1)
    // And the fresh attempt is booked against the NEW build, not added to the old tally.
    expect(store.get(COUNTER_KEY)).toBe(budgetFor(targetOf(CLIENT_WIRE_VERSION, nextDigest), 1))
  })

  it('CAN SAY NO: two reloads at the SAME digest still stop the loop', async () => {
    store.set(COUNTER_KEY, budgetFor(targetOf(CLIENT_WIRE_VERSION, spentDigest), 2))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    serveDigest(spentDigest)
    expect(await checkServerVersion(ORIGIN)).toBe('blocked')
    expect(reload).not.toHaveBeenCalled()
  })

  it('a pre-POD-2253 bare counter reads as unspent and is replaced by the keyed form', async () => {
    // The old spelling records attempts against a build it cannot name, so it can never match a
    // target — the tabs holding one are exactly the tabs this stranded, and they get another
    // attempt. The second assertion is the one with teeth: the value it leaves behind must be
    // the keyed form, or the next check would read this same unnameable counter again forever.
    store.set(COUNTER_KEY, '2')
    serveDigest(nextDigest)
    expect(await checkServerVersion(ORIGIN)).toBe('reloaded')
    expect(reload).toHaveBeenCalledTimes(1)
    expect(store.get(COUNTER_KEY)).toBe(budgetFor(targetOf(CLIENT_WIRE_VERSION, nextDigest), 1))
  })

  it('a server that advertises no digest is ONE target, not a new one every poll', async () => {
    // Otherwise silence would look like perpetual change and the budget would never bind.
    const { wireSchemaDigest: _omitted, ...noDigest } = matched
    store.set(COUNTER_KEY, budgetFor(targetOf(CLIENT_WIRE_VERSION + 1), 2))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(versionResponse({ ...noDigest, wireVersion: CLIENT_WIRE_VERSION + 1 })),
    )
    expect(await checkServerVersion(ORIGIN)).toBe('blocked')
    expect(reload).not.toHaveBeenCalled()
  })

  it('records the spent reload budget so the panel can explain it afterwards', async () => {
    store.set(COUNTER_KEY, budgetFor(targetOf(CLIENT_WIRE_VERSION, 'deadbeefdeadbeef'), 2))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(versionResponse({ ...matched, wireSchemaDigest: 'deadbeefdeadbeef' })),
    )
    expect(await checkServerVersion(ORIGIN)).toBe('blocked')
    expect(reloadBudgetSpent()).toBe(true)
  })
})

/**
 * THE TAB THAT WAS ALREADY OPEN (POD-2253).
 *
 * The boot check saves the tab you open after an update. The tab that was open THROUGH the
 * update is the one this issue is about: a wire-schema change breaks its ability to decode, and
 * therefore its ability to be clicked, and the only thing it got was a banner asking it to press
 * a button that no longer works. Refused frames are the transport saying so out loud.
 */
describe('recoverFromWireSkew', () => {
  const matched = {
    wireVersion: CLIENT_WIRE_VERSION,
    minSupportedVersion: CLIENT_WIRE_VERSION,
    appVersion: 'test',
    wireSchemaDigest: wireSchemaDigest(),
  }

  it('forces the takeover when the server is genuinely serving a different build', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(versionResponse({ ...matched, wireSchemaDigest: 'deadbeef' })),
    )
    expect(await recoverFromWireSkew(ORIGIN, { refusedFrames: 3 })).toBe('reloaded')
    expect(unregister).toHaveBeenCalledTimes(1)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('CAN SAY NO: a matching digest means the skew is not a stale shell, so it does nothing', async () => {
    // A reload here would be a guess dressed as a remedy — the served build is the one we have.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(versionResponse(matched)))
    expect(await recoverFromWireSkew(ORIGIN, { refusedFrames: 3 })).toBe('ok')
    expect(reload).not.toHaveBeenCalled()
  })

  it('CAN SAY NO: quarantined rows alone are not grounds to take a tab away from its user', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    expect(await recoverFromWireSkew(ORIGIN, { refusedFrames: 0 })).toBe('ignored')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
  })

  it('acts once per page load, however many frames the transport refuses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(versionResponse({ ...matched, wireSchemaDigest: 'deadbeef' })),
    )
    expect(await recoverFromWireSkew(ORIGIN, { refusedFrames: 1 })).toBe('reloaded')
    expect(await recoverFromWireSkew(ORIGIN, { refusedFrames: 1 })).toBe('ignored')
    expect(reload).toHaveBeenCalledTimes(1)
  })
})

/**
 * THE OPEN TAB WHOSE RECONNECTS ARE REFUSED (POD-6940). A real hub: its first
 * socket is welcomed and drops (the server restarts), and every redial after
 * that fails, which is all a browser sees of the new server's 426.
 */
describe('checkRefusedReconnect over a hub whose reconnects keep failing', () => {
  const matched = {
    wireVersion: CLIENT_WIRE_VERSION,
    minSupportedVersion: CLIENT_WIRE_VERSION,
    appVersion: 'test',
    wireSchemaDigest: wireSchemaDigest(),
  }
  const newerWire = {
    wireVersion: CLIENT_WIRE_VERSION + 1,
    minSupportedVersion: CLIENT_WIRE_VERSION + 1,
    appVersion: 'test',
  }

  beforeEach(() => {
    vi.useFakeTimers()
    resetSkewNotice()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** A hub whose one welcomed connection has dropped; `refuse` fails its next redials,
   *  `reconnect` welcomes the next one and drops it again. */
  function refusingHub(): {
    refuse(dials: number): Promise<void>
    reconnect(): Promise<void>
    stop(): Promise<void>
  } {
    const sockets: WebSocketLike[] = []
    const hub = new SocketHub({
      url: 'wss://relay.test/ws',
      onError: () => {},
      makeSocket: () => {
        const socket: WebSocketLike = {
          send: () => {},
          close: () => socket.onclose?.({}),
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
        }
        sockets.push(socket)
        return socket
      },
    })
    const stop = observeLiveConnection(hub, {
      onReconnectRefused: (dial) => {
        void checkRefusedReconnect(ORIGIN, dial)
      },
    })
    const welcomeThenDrop = (socket: WebSocketLike): void => {
      socket.onopen?.({})
      socket.onmessage?.({ data: encode({ type: 'welcome', kindTokens: {}, clientId: 'c' }) })
      socket.onclose?.({ code: 1006 })
    }
    hub.connect()
    welcomeThenDrop(sockets[0]!)
    return {
      async refuse(dials) {
        for (let dial = 0; dial < dials; dial++) {
          // The backoff never waits 10 s, so each advance fires exactly one redial.
          await vi.advanceTimersByTimeAsync(10_000)
          const socket = sockets.at(-1)!
          socket.onerror?.({})
          socket.onclose?.({ code: 1006 })
        }
      },
      async reconnect() {
        await vi.advanceTimersByTimeAsync(10_000)
        welcomeThenDrop(sockets.at(-1)!)
      },
      async stop() {
        await vi.advanceTimersByTimeAsync(10_000)
        stop()
        hub.dispose()
      },
    }
  }

  /** Runs `dials` refused redials after one welcomed connection drops. */
  async function refuseRedials(dials: number): Promise<void> {
    const tab = refusingHub()
    await tab.refuse(dials)
    await tab.stop()
  }

  it('hard-reloads exactly once when /version reports a newer wire', async () => {
    const fetchMock = vi.fn().mockResolvedValue(versionResponse(newerWire))
    vi.stubGlobal('fetch', fetchMock)
    await refuseRedials(5)
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${ORIGIN}/version`)
    expect(unregister).toHaveBeenCalledTimes(1)
    expect(reload).toHaveBeenCalledTimes(1)
    expect(store.get(COUNTER_KEY)).toBe(budgetFor(targetOf(CLIENT_WIRE_VERSION + 1), 1))
  })

  it('reloads a wire mismatch on the first refused dial', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(versionResponse(newerWire)))
    const tab = refusingHub()
    await tab.refuse(1)
    await tab.stop()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  /** Same wire, another digest: the server does not refuse this bundle for that. */
  const schemaOnly = { ...matched, wireSchemaDigest: 'deadbeefdeadbeef' }

  it('reloads a schema-only mismatch only on the second consecutive refused dial', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(versionResponse(schemaOnly)))
    const tab = refusingHub()
    await tab.refuse(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(reload).not.toHaveBeenCalled()
    await tab.refuse(4)
    await tab.stop()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('does not reload for a schema-only mismatch when a reconnect succeeds in between', async () => {
    const fetchMock = vi.fn().mockResolvedValue(versionResponse(schemaOnly))
    vi.stubGlobal('fetch', fetchMock)
    const tab = refusingHub()
    await tab.refuse(1)
    await tab.reconnect()
    await tab.refuse(1)
    await tab.stop()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(reload).not.toHaveBeenCalled()
  })

  it('takes the desktop update path in the bundled app, never a reload', async () => {
    stubLocation('tauri://localhost')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(versionResponse(newerWire)))
    await refuseRedials(5)
    expect(currentSkew()).toMatchObject({
      severe: true,
      message: expect.stringContaining('Update Podium to continue'),
    })
    expect(reload).not.toHaveBeenCalled()
    expect(cacheDelete).not.toHaveBeenCalled()
  })

  it('leaves an ordinary restart alone when /version matches', async () => {
    const fetchMock = vi.fn().mockResolvedValue(versionResponse(matched))
    vi.stubGlobal('fetch', fetchMock)
    await refuseRedials(5)
    expect(fetchMock).toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
    expect(currentSkew()).toBeNull()
  })

  it('spends no budget while reload preparation refuses, and reloads once it allows', async () => {
    const releaseGuard = registerReloadGuard(() => 'This file has unsaved changes.')
    // A failed assertion must not leave later tests behind a refusing guard.
    onTestFinished(releaseGuard)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(versionResponse(newerWire)))
    const tab = refusingHub()
    await tab.refuse(5)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(reload).not.toHaveBeenCalled()
    expect(store.has(COUNTER_KEY)).toBe(false)
    expect(reloadBudgetSpent()).toBe(false)
    expect(currentSkew()).toBeNull()

    releaseGuard()
    await tab.refuse(1)
    await tab.stop()
    expect(reload).toHaveBeenCalledTimes(1)
    expect(store.get(COUNTER_KEY)).toBe(budgetFor(targetOf(CLIENT_WIRE_VERSION + 1), 1))
  })

  it('bounds /version below the backoff cap, so a request that never answers frees the check', async () => {
    const bounds: number[] = []
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      bounds.push(ms)
      const controller = new AbortController()
      setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms)
      return controller.signal
    })
    const hangs = (_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
      })
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(hangs)
      .mockResolvedValue(versionResponse(newerWire))
    vi.stubGlobal('fetch', fetchMock)
    await refuseRedials(5)
    expect(bounds[0]).toBeLessThan(10_000)
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('logs a spent budget once per build, not on every refused dial', async () => {
    store.set(COUNTER_KEY, budgetFor(targetOf(CLIENT_WIRE_VERSION + 1), 2))
    const logged: LogRecord[] = []
    setLogLevel('warn')
    addSink({ name: 'capture', write: (record) => logged.push(record) })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(versionResponse(newerWire)))
    await refuseRedials(5)
    expect(reload).not.toHaveBeenCalled()
    expect(logged.filter((r) => r.level === 'error')).toHaveLength(1)
    resetLogging()
  })

  it('leaves a server that is still restarting alone when /version fails', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
    vi.stubGlobal('fetch', fetchMock)
    await refuseRedials(5)
    expect(fetchMock).toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
    expect(currentSkew()).toBeNull()
  })
})

/**
 * ITERATION MODE (POD-2513). A page served from source by `bun run iterate` sits
 * in front of the INSTALLED server, so a wire mismatch is the expected state
 * whenever the branch has touched the protocol — and no reload can resolve it,
 * because the fresh bundle is the same source. Reloading twice and then
 * declaring the served build stale would be two wasted reloads and a wrong
 * diagnosis, on a page whose whole purpose is to differ.
 */
describe('checkServerVersion in iteration mode', () => {
  const mismatched = () =>
    versionResponse({
      wireVersion: CLIENT_WIRE_VERSION + 1,
      minSupportedVersion: CLIENT_WIRE_VERSION + 1,
    })

  afterEach(() => {
    vi.unstubAllEnvs()
    resetSkewNotice()
  })

  it('never reloads, and says the page is source rather than stale', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mismatched()))
    expect(await checkServerVersion(ORIGIN, true)).toBe('iteration')
    expect(reload).not.toHaveBeenCalled()
    expect(currentSkew()?.message).toMatch(/iteration mode/i)
  })

  /**
   * The common VPS case, and the one a wire-number sentence gets wrong: the
   * installed server is simply an older commit, so both sides are on the same
   * wire VERSION and only the schema digest differs. "wire 2 against this
   * bundle's 2" was the first wording, seen in a real browser against the live
   * server — it names two identical numbers and explains nothing.
   */
  it('names the commit difference, not the wire number, on a schema skew', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        versionResponse({
          wireVersion: CLIENT_WIRE_VERSION,
          minSupportedVersion: CLIENT_WIRE_VERSION,
          wireSchemaDigest: 'a-different-build',
        }),
      ),
    )
    expect(await checkServerVersion(ORIGIN, true)).toBe('iteration')
    const message = currentSkew()?.message ?? ''
    expect(message).toMatch(/different commit/i)
    expect(message).toMatch(/wire schema/i)
    expect(message).not.toMatch(new RegExp(`wire ${CLIENT_WIRE_VERSION}\\b`))
  })

  it('spends no reload budget, so leaving iteration mode starts with a full one', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mismatched()))
    await checkServerVersion(ORIGIN, true)
    expect(store.get(COUNTER_KEY)).toBeUndefined()
    expect(reloadBudgetSpent()).toBe(false)
  })

  it('still reports a clean match as ok — iteration mode suppresses nothing else', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        versionResponse({
          wireVersion: CLIENT_WIRE_VERSION,
          minSupportedVersion: CLIENT_WIRE_VERSION,
          wireSchemaDigest: wireSchemaDigest(),
        }),
      ),
    )
    expect(await checkServerVersion(ORIGIN, true)).toBe('ok')
    expect(currentSkew()).toBeNull()
  })

  it('reloads as usual when iteration mode is off', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mismatched()))
    expect(await checkServerVersion(ORIGIN, false)).toBe('reloaded')
    expect(reload).toHaveBeenCalled()
  })
})

/**
 * BEING TOLD, RATHER THAN FINDING OUT BY FAILING (POD-2721).
 *
 * This is the regression for the incident. A page was open across a server
 * version change; the wire was byte-identical on both sides, so every existing
 * check said "fine"; and the first thing that told the page its assets had moved
 * was a lazy import 404 that took the whole interface down.
 *
 * The numbers below are the sandbox's own: one commit, `a55ec3d`, built twice —
 * the packaged `bundle+Bw5YMffE` and the dev release `bundle+CFyX4Q_p`.
 */
describe('checkServedAssets', () => {
  beforeEach(() => {
    resetSkewNotice()
  })

  const SAME_WIRE = { wireVersion: CLIENT_WIRE_VERSION, wireSchemaDigest: wireSchemaDigest() }
  const serving = (bundle: string) => ({
    ...SAME_WIRE,
    appVersion: '0.1.1-dev.1+a55ec3d',
    sourceDigest: 'a55ec3d',
    web: { present: true, appVersion: '0.1.1-dev.1+a55ec3d', digest: 'a55ec3d', bundle },
  })

  it('TELLS a page whose build the server has replaced', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(versionResponse(serving('bundle+CFyX4Q_p'))))
    expect(await checkServedAssets(ORIGIN, 'bundle+Bw5YMffE')).toBe('replaced')
    const notice = currentSkew()
    expect(notice?.source).toBe('assets-replaced')
    expect(notice?.message).toMatch(/reload/i)
  })

  /**
   * The incident produced a crash in EACH direction: a page from the old build
   * after the update landed, and a page from the new build after the coordinator
   * rolled back onto the old one 88 seconds later. A check that only fired when
   * the server was NEWER would have reported the first and missed the second.
   */
  it('tells a page the server rolled back underneath just the same', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(versionResponse(serving('bundle+Bw5YMffE'))))
    expect(await checkServedAssets(ORIGIN, 'bundle+CFyX4Q_p')).toBe('replaced')
    expect(currentSkew()?.source).toBe('assets-replaced')
  })

  it('fires where the wire check cannot: same wire, same commit, different bytes', async () => {
    const body = serving('bundle+CFyX4Q_p')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(versionResponse(body)))
    // The guard that exists today is satisfied, and reloads nothing.
    expect(await checkServerVersion(ORIGIN, false)).toBe('ok')
    expect(reload).not.toHaveBeenCalled()
    expect(currentSkew()).toBeNull()
    // The assets check is the one that has something to say.
    expect(await checkServedAssets(ORIGIN, 'bundle+Bw5YMffE')).toBe('replaced')
    expect(currentSkew()).not.toBeNull()
  })

  it('says nothing when the page is running the build the server serves', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(versionResponse(serving('bundle+Bw5YMffE'))))
    expect(await checkServedAssets(ORIGIN, 'bundle+Bw5YMffE')).toBe('ok')
    expect(currentSkew()).toBeNull()
  })

  /**
   * IT NEVER RELOADS. Not on `replaced`, not on anything. The page is told and
   * the person decides — the reload loop of POD-2608 needed an automatic action
   * to loop, and this deliberately has none.
   */
  it('never reloads the page by itself, however sure it is', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(versionResponse(serving('bundle+CFyX4Q_p'))))
    await checkServedAssets(ORIGIN, 'bundle+Bw5YMffE')
    expect(reload).not.toHaveBeenCalled()
    expect(unregister).not.toHaveBeenCalled()
  })

  it('does not spend the wire guard’s reload budget', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(versionResponse(serving('bundle+CFyX4Q_p'))))
    await checkServedAssets(ORIGIN, 'bundle+Bw5YMffE')
    expect(store.get(COUNTER_KEY)).toBeUndefined()
    expect(reloadBudgetSpent()).toBe(false)
  })

  /** CAN SAY NO — each of these is an unidentifiable build, and silence is the answer. */
  it('stays quiet when the page cannot name its own bundle', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(versionResponse(serving('bundle+CFyX4Q_p'))))
    expect(await checkServedAssets(ORIGIN, undefined)).toBe('unknown')
    expect(currentSkew()).toBeNull()
  })

  it('stays quiet against a server too old to report what it serves', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(versionResponse(SAME_WIRE)))
    expect(await checkServedAssets(ORIGIN, 'bundle+Bw5YMffE')).toBe('unknown')
    expect(currentSkew()).toBeNull()
  })

  /**
   * STILL QUIET, BUT NO LONGER MUTE (POD-2762).
   *
   * An unreachable `/version` used to answer `unknown`, which threw away the one
   * thing it does know: the server is not there. That mattered because the
   * caller has to choose between two opposite remedies — offer a reload because
   * the assets moved, or wait because the server is coming back — and `unknown`
   * cannot pick either, so a page mid-handover got the crash screen.
   *
   * What has NOT changed is that it says nothing to the user: no skew notice, no
   * banner, no reload. A socket that is briefly down is not a build
   * disagreement, and this function only reports those.
   */
  it('reports an unreachable server as unreachable, and still says nothing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    expect(await checkServedAssets(ORIGIN, 'bundle+Bw5YMffE')).toBe('unreachable')
    expect(currentSkew()).toBeNull()
    expect(reload).not.toHaveBeenCalled()
  })

  /**
   * And the OTHER silence keeps its own answer. A server that answers but cannot
   * name what it serves is `unknown` — a different situation from one that does
   * not answer at all, and the whole point of the split is that they stop being
   * the same word.
   */
  it('keeps "unknown" for a server that answers without naming a build', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(versionResponse(SAME_WIRE)))
    expect(await checkServedAssets(ORIGIN, 'bundle+Bw5YMffE')).toBe('unknown')
  })

  it('does not shout down a live severe wire notice with a milder one', async () => {
    reportSkew({ source: 'dropped-frames', severe: true, message: 'nothing decodes' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(versionResponse(serving('bundle+CFyX4Q_p'))))
    expect(await checkServedAssets(ORIGIN, 'bundle+Bw5YMffE')).toBe('replaced')
    expect(currentSkew()?.severe).toBe(true)
    expect(currentSkew()?.source).toBe('dropped-frames')
  })
})

/**
 * THE OFFER THAT COULD NEVER CLEAR, CAUGHT BEFORE IT SHIPPED.
 *
 * Some pages are not running the website the server they talk to is serving, and
 * never will be: a desktop shell with a baked `tauri://` UI, an iteration-mode
 * page served from source by Vite in front of an installed server, and any page
 * under `/mobile`, whose Metro entry hash can never equal the Vite one. Compared
 * against the desktop dist, every one of them is `replaced` on every poll —
 * a banner recommending a reload that provably cannot change their assets.
 *
 * That is the POD-2608 failure mode reached by a new road, so it gets its own
 * regression rather than a comment.
 */
describe('checkServedAssets and pages this server did not serve', () => {
  beforeEach(() => {
    resetSkewNotice()
  })

  const servingDesktop = {
    wireVersion: CLIENT_WIRE_VERSION,
    wireSchemaDigest: wireSchemaDigest(),
    web: { present: true, appVersion: '0.1.1', bundle: 'bundle+CFyX4Q_p' },
    mobileWeb: {
      present: true,
      appVersion: '0.1.1',
      bundle: 'bundle+a833d1a61f7a6d85a8c7fe49922500f0',
    },
  }

  it('stays quiet for a desktop shell running its own baked bundle', async () => {
    stubLocation('tauri://localhost', '/')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(versionResponse(servingDesktop)))
    expect(await checkServedAssets(ORIGIN, 'bundle+Bw5YMffE')).toBe('unknown')
    expect(currentSkew()).toBeNull()
  })

  it('stays quiet for an iteration-mode page served from source', async () => {
    stubLocation('http://localhost:5173', '/')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(versionResponse(servingDesktop)))
    expect(await checkServedAssets(ORIGIN, 'bundle+Bw5YMffE')).toBe('unknown')
    expect(currentSkew()).toBeNull()
  })

  it('measures a phone page against the phone export, which it matches', async () => {
    stubLocation(ORIGIN, '/mobile/sessions')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(versionResponse(servingDesktop)))
    expect(await checkServedAssets(ORIGIN, 'bundle+a833d1a61f7a6d85a8c7fe49922500f0')).toBe('ok')
    expect(currentSkew()).toBeNull()
  })

  it('asks the host that serves a Podium Cloud page, not the server it talks to', async () => {
    stubLocation('https://app.example', '/w/team/issues')
    const fetch = vi.fn(async (url: string) =>
      versionResponse(
        url === 'https://app.example/version' ? servingDesktop : { web: { present: false } },
      ),
    )
    vi.stubGlobal('fetch', fetch)
    expect(await checkServedAssets('https://api.example', 'bundle+Bw5YMffE')).toBe('replaced')
    expect(currentSkew()?.message).toContain('new version')
  })

  it('still tells a phone page when the phone export itself was replaced', async () => {
    stubLocation(ORIGIN, '/mobile/sessions')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(versionResponse(servingDesktop)))
    expect(await checkServedAssets(ORIGIN, 'bundle+0000000000000000000000000000000f')).toBe(
      'replaced',
    )
    expect(currentSkew()?.source).toBe('assets-replaced')
  })
})

describe('HTTP cutover preserves queued work', () => {
  it('reloads toward the enforcing wire, bounds stale-bundle retries, and reopens the unchanged outbox', async () => {
    const factory = new IDBFactory()
    vi.stubGlobal('indexedDB', factory)
    const deleteDatabase = vi.spyOn(factory, 'deleteDatabase')
    const principal = asUserId('cutover-user')
    const entry = {
      mutationId: asMutationId('queued-before-cutover'),
      command: { name: 'issues.close', version: 1, delivery: 'offline-eligible' as const },
      input: { entityId: 'keep-me' },
      partitionKey: 'issue:keep-me',
      attribution: { actor: actorUser(principal), onBehalfOf: principal },
      state: 'queued' as const,
      queuedAt: 123,
      attempts: 0,
    }
    const open = () =>
      IndexedDbSyncStore.open({
        factory: factory as never,
        databaseName: 'cutover-outbox',
        onDegraded: (error) => {
          throw new Error(JSON.stringify(error))
        },
      })
    const db = await open()
    expect(
      await db.viewFor(principal).outbox.apply({
        put: [entry],
        expect: [{ mutationId: entry.mutationId, expect: 'absent' }],
      }),
    ).toEqual({ ok: true })
    db.close()
    // Emulate a stale cached bundle: identical digest, next wire version.
    // This is the precise cap-only rollout signal, independent of schema changes.
    const fetch = vi.fn().mockResolvedValue(
      versionResponse({
        wireVersion: CLIENT_WIRE_VERSION + 1,
        minSupportedVersion: 1,
        wireSchemaDigest: wireSchemaDigest(),
      }),
    )
    vi.stubGlobal('fetch', fetch)
    expect(await checkServerVersion(ORIGIN)).toBe('reloaded')
    nextDocument()
    expect(await checkServerVersion(ORIGIN)).toBe('reloaded')
    expect(await checkServerVersion(ORIGIN)).toBe('blocked')
    expect(reload).toHaveBeenCalledTimes(2)
    expect(unregister).toHaveBeenCalledTimes(2)
    // The matching bundle succeeds and clears the budget after the upgrade.
    fetch.mockResolvedValue(
      versionResponse({
        wireVersion: CLIENT_WIRE_VERSION,
        minSupportedVersion: 1,
        wireSchemaDigest: wireSchemaDigest(),
      }),
    )
    expect(await checkServerVersion(ORIGIN)).toBe('ok')
    expect(store.has(COUNTER_KEY)).toBe(false)
    const reopened = await open()
    try {
      expect(await reopened.viewFor(principal).outbox.read()).toEqual([entry])
      expect(deleteDatabase).not.toHaveBeenCalled()
    } finally {
      reopened.close()
    }
  })
})

describe('unsupported bundled desktop client', () => {
  it.each([
    'tauri://localhost',
    'http://tauri.localhost',
    'https://tauri.localhost',
  ])('shows an update state without reload loops at %s', async (origin) => {
    resetSkewNotice()
    stubLocation(origin)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        versionResponse({
          wireVersion: CLIENT_WIRE_VERSION + 1,
          minSupportedVersion: CLIENT_WIRE_VERSION + 1,
          wireSchemaDigest: wireSchemaDigest(),
        }),
      ),
    )
    for (let attempt = 0; attempt < 4; attempt++) {
      expect(await checkServerVersion(ORIGIN, false)).toBe('blocked')
      expect(currentSkew()).toMatchObject({
        severe: true,
        message: expect.stringContaining('Update Podium to continue'),
      })
    }
    expect(reload).not.toHaveBeenCalled()
    expect(cacheDelete).not.toHaveBeenCalled()
  })
})
