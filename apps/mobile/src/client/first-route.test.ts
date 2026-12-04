import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.useRealTimers()
  vi.resetModules()
})

async function load() {
  return await import('./first-route')
}

it('releases deferred work after launch reveal, and at once afterwards', async () => {
  const route = await load()
  let released = false
  const pending = route.afterFirstRoute().then(() => {
    released = true
  })
  await Promise.resolve()
  expect(released).toBe(false)
  expect(route.firstRouteReached()).toBe(false)
  route.markFirstRoute()
  await pending
  expect(released).toBe(true)
  expect(route.firstRouteReached()).toBe(true)
  await expect(route.afterFirstRoute()).resolves.toBe(true)
})

it('keeps offscreen work deferred through a slow launch instead of racing its first frame', async () => {
  vi.useFakeTimers()
  const route = await load()
  let released = false
  const pending = route.afterFirstRoute().then(() => {
    released = true
  })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(released).toBe(false)
  expect(route.firstRouteReached()).toBe(false)
  route.markFirstRoute()
  await pending
  expect(released).toBe(true)
})

it('cancels a departed principal before reveal and releases its subscription', async () => {
  const route = await load()
  let dispose = () => {}
  const unsubscribe = vi.fn()
  const owner = {
    isDisposed: false,
    onDispose: vi.fn((run: () => void) => {
      dispose = run
      return unsubscribe
    }),
  }
  const pending = route.afterFirstRoute(owner)
  dispose()
  await expect(pending).resolves.toBe(false)
  expect(unsubscribe).toHaveBeenCalledOnce()
  route.markFirstRoute()
  expect(unsubscribe).toHaveBeenCalledOnce()
  await expect(route.afterFirstRoute({ ...owner, isDisposed: true })).resolves.toBe(false)
  expect(owner.onDispose).toHaveBeenCalledOnce()
})

it('handles disposal during subscription without retaining the departed owner', async () => {
  const route = await load()
  const unsubscribe = vi.fn()
  await expect(
    route.afterFirstRoute({
      isDisposed: false,
      onDispose: (run) => {
        run()
        return unsubscribe
      },
    }),
  ).resolves.toBe(false)
  expect(unsubscribe).toHaveBeenCalledOnce()
})

it('notifies React subscribers once, and not after it has passed', async () => {
  const route = await load()
  const listener = vi.fn()
  const stop = route.subscribeFirstRoute(listener)
  route.markFirstRoute()
  route.markFirstRoute()
  expect(listener).toHaveBeenCalledOnce()
  stop()
  const late = vi.fn()
  route.subscribeFirstRoute(late)()
  expect(late).not.toHaveBeenCalled()
})
