import { asMachineId } from '@podium/model'
import { afterEach, expect, it, vi } from 'vitest'
import type { LocalRefreshChange, LocalRefreshListener } from '../local-refresh'
import { GIT_WATCH_REFRESH_MS, GitRefWatchRefresh } from './git-ref-watch-refresh'

const opened: GitRefWatchRefresh[] = []
afterEach(async () => {
  for (const refresh of opened.splice(0)) await refresh.close()
  vi.useRealTimers()
})

async function harness(run = vi.fn(async (_ids: Iterable<string>) => {})) {
  vi.useFakeTimers()
  const listeners = new Map<LocalRefreshListener, readonly string[]>()
  let base = 'main'
  const machine = asMachineId('mac_connected_here')
  const invalidateRepos = vi.fn(async () => {})
  const refresh = new GitRefWatchRefresh({
    readDefaultBase: async () => base,
    invalidateRepos,
    connectedHere: () => [machine],
    watch: { landingBasesChanged: run },
    localRefresh: {
      on: (kinds, listener) => {
        listeners.set(listener, kinds)
        return () => {
          listeners.delete(listener)
        }
      },
    },
  })
  opened.push(refresh)
  await refresh.start()
  return {
    refresh,
    listeners,
    machine,
    invalidateRepos,
    run,
    setBase: (value: string) => {
      base = value
    },
    async emit(change: LocalRefreshChange) {
      for (const [listener, kinds] of listeners) {
        if (kinds.includes(change.kind)) await listener(change)
      }
    },
  }
}

it('coalesces 50 edits from the first call and rechecks only locally connected machines', async () => {
  const h = await harness()
  await h.emit({ kind: 'issueProjection', ids: ['iss_first'] })
  await vi.advanceTimersByTimeAsync(GIT_WATCH_REFRESH_MS - 1)
  for (let i = 0; i < 49; i++) await h.emit({ kind: 'issueProjection', ids: [`iss_${i}`] })
  expect(h.run).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(h.run).toHaveBeenCalledExactlyOnceWith([h.machine])
  await vi.advanceTimersByTimeAsync(GIT_WATCH_REFRESH_MS)
  expect(h.run).toHaveBeenCalledTimes(1)
})

it('keeps one trailing pass for 50 changes while a pass is running, without overlapping it', async () => {
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const run = vi.fn(async (_ids: Iterable<string>) => await held)
  const h = await harness(run)
  await h.emit({ kind: 'repo', all: true })
  expect(h.invalidateRepos).toHaveBeenCalledOnce()
  expect(run).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(GIT_WATCH_REFRESH_MS)
  for (let i = 0; i < 50; i++) await h.emit({ kind: 'issueProjection', ids: [`iss_${i}`] })
  await vi.advanceTimersByTimeAsync(GIT_WATCH_REFRESH_MS * 2)
  expect(run).toHaveBeenCalledTimes(1)
  release()
  await vi.advanceTimersByTimeAsync(GIT_WATCH_REFRESH_MS)
  expect(run).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(GIT_WATCH_REFRESH_MS)
  expect(run).toHaveBeenCalledTimes(2)
})

it('compares the trimmed default base and ignores unrelated preferences', async () => {
  const h = await harness()
  await h.emit({ kind: 'instancePreferences', ids: ['instance'] })
  h.setBase(' main ')
  await h.emit({ kind: 'instancePreferences', all: true })
  await vi.advanceTimersByTimeAsync(GIT_WATCH_REFRESH_MS)
  expect(h.run).not.toHaveBeenCalled()
  h.setBase(' develop ')
  await h.emit({ kind: 'instancePreferences', ids: ['instance'] })
  await vi.advanceTimersByTimeAsync(GIT_WATCH_REFRESH_MS)
  expect(h.run).toHaveBeenCalledTimes(1)
})

it('cancels a pending pass and removes listeners on shutdown', async () => {
  const h = await harness()
  await h.emit({ kind: 'issueProjection', all: true })
  await h.refresh.close()
  await vi.advanceTimersByTimeAsync(GIT_WATCH_REFRESH_MS)
  expect(h.run).not.toHaveBeenCalled()
  expect(h.listeners.size).toBe(0)
})

it('drains an active pass on shutdown and cancels its trailing pass', async () => {
  let release!: () => void
  const run = vi.fn(
    async (_ids: Iterable<string>) =>
      await new Promise<void>((resolve) => {
        release = resolve
      }),
  )
  const h = await harness(run)
  await h.emit({ kind: 'repo', all: true })
  await vi.advanceTimersByTimeAsync(GIT_WATCH_REFRESH_MS)
  await h.emit({ kind: 'repo', all: true })
  let closed = false
  const closing = h.refresh.close().then(() => {
    closed = true
  })
  expect(closed).toBe(false)
  release()
  await closing
  await vi.advanceTimersByTimeAsync(GIT_WATCH_REFRESH_MS)
  expect(h.run).toHaveBeenCalledTimes(1)
})
