import { setActiveLogFlusher } from '@podium/client-core/logging'
import { addSink, type LogRecord, resetLogging, setLogLevel } from '@podium/logger'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  installPhonePageLifecycle,
  navigatePhonePage,
  PHONE_PAGE_KEY,
  type PhonePageEnv,
} from './phone-page-lifecycle'

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  setActiveLogFlusher(null)
  resetLogging()
})

function fixture() {
  const records: LogRecord[] = []
  resetLogging()
  setLogLevel('info')
  addSink({
    name: 'capture',
    write: (record) => {
      records.push(record)
    },
  })
  const session = new Map<string, string>()
  const local = new Map<string, string>()
  const storage = (map: Map<string, string>) => ({
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value)
    },
  })
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible', wasDiscarded: false })
  const win = new EventTarget()
  let time = 10_000
  const env = {
    window: win,
    document: doc,
    now: () => time,
    sessionStorage: storage(session),
    localStorage: storage(local),
    performance: {
      now: () => time,
      getEntriesByType: () => [{ type: 'reload' }],
      memory: { usedJSHeapSize: 100, totalJSHeapSize: 200, jsHeapSizeLimit: 1000 },
    },
  } as unknown as PhonePageEnv
  const install = () => {
    const dispose = installPhonePageLifecycle('1.2.3', env)
    disposers.push(dispose)
    return dispose
  }
  return {
    env,
    records,
    doc,
    win,
    session,
    local,
    install,
    tick: () => {
      time += 1500
    },
  }
}

describe('phone page lifecycle', () => {
  it('records a boot with navigation type and diagnoses an end without pagehide on the next boot', () => {
    const f = fixture()
    const stop = f.install()
    expect(f.records.at(-1)).toMatchObject({
      msg: 'page boot',
      version: '1.2.3',
      navigationType: 'reload',
      previousPage: null,
    })
    f.tick()
    f.doc.visibilityState = 'hidden'
    f.doc.dispatchEvent(new Event('visibilitychange'))
    stop() // Simulate process loss: no pagehide is dispatched.
    f.install()
    expect(f.records.at(-1)).toMatchObject({
      previousPage: {
        endedCleanly: false,
        visibility: 'hidden',
        uptimeMs: 1500,
        scope: 'tab',
        memory: { usedJSHeapSize: 100 },
      },
    })
  })

  it('distinguishes a clean pagehide from a killed tab and keeps a reload reason across boots', () => {
    const f = fixture()
    const stop = f.install()
    const navigate = vi.fn()
    const flush = vi.fn(() => 1)
    setActiveLogFlusher(flush)
    navigatePhonePage('settings-sign-out', navigate)
    expect(flush).toHaveBeenCalledBefore(navigate)
    f.win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false }))
    stop()
    f.install()
    expect(f.records.at(-1)).toMatchObject({
      previousPage: { endedCleanly: true, reloadReason: 'settings-sign-out' },
    })
  })

  it('marks a restored BFCache page active again', () => {
    const f = fixture()
    f.install()
    f.win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }))
    f.win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    expect(JSON.parse(f.session.get(PHONE_PAGE_KEY) ?? 'null')).toMatchObject({ pagehide: false })
  })

  it('labels origin fallback evidence and tolerates unavailable storage', () => {
    const f = fixture()
    const stop = f.install()
    stop()
    f.session.clear()
    f.install()
    expect(f.records.at(-1)).toMatchObject({ previousPage: { scope: 'origin' } })
    const denied = {
      getItem() {
        throw new Error('denied')
      },
      setItem() {
        throw new Error('denied')
      },
    }
    expect(() => {
      disposers.push(
        installPhonePageLifecycle('test', {
          ...f.env,
          sessionStorage: denied,
          localStorage: denied,
        }),
      )
    }).not.toThrow()
  })
})
