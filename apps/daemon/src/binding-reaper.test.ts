import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asAgentIdentityId, asMachineId, asSessionId, asUserId } from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BINDING_REAP_INTERVAL_MS, type BindingReaper, createBindingReaper } from './binding-reaper'
import { BindingStore } from './binding-store'

const machine = asMachineId('machine-a')
const closedId = asSessionId('closed-session')
const roots: string[] = []
const reapers: BindingReaper[] = []

afterEach(async () => {
  for (const reaper of reapers.splice(0)) reaper.close()
  vi.useRealTimers()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function track(reaper: BindingReaper): BindingReaper {
  reapers.push(reaper)
  return reaper
}

/** A store holding one binding the server confirmed closed: quarantined until its process is gone. */
async function storeWithClosedBinding(): Promise<{ store: BindingStore; receipts: string }> {
  const root = await mkdtemp(join(tmpdir(), 'podium-binding-reaper-'))
  roots.push(root)
  const receipts = join(root, 'receipts')
  await mkdir(receipts)
  const store = await BindingStore.open({ dir: join(root, 'bindings') })
  await store.ensureBinding({
    sessionId: closedId,
    agentKind: 'claude-code',
    claimantMachineId: machine,
    delegation: {
      actor: asAgentIdentityId(closedId),
      onBehalfOf: asUserId('mem_alice'),
      grantedScope: { kind: 'none' },
      parentBindingId: null,
      revision: 1,
    },
  })
  await store.inventory(receipts)
  store.confirmInventory(machine, {
    [closedId]: { owner: 'mem_alice', machineId: machine, closed: true },
  })
  expect(store.quarantinedCount).toBe(1)
  return { store, receipts }
}

function fakeClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
}

describe('binding reaper (POD-7673)', () => {
  it('cleans up a closed binding whose process is gone within one interval, unasked', async () => {
    fakeClock()
    const { store, receipts } = await storeWithClosedBinding()
    const counts: number[] = []
    // No metrics watch, no link: nothing but the reaper's own timer is here.
    const reaper = track(
      createBindingReaper({
        quarantinedCount: () => store.quarantinedCount,
        clean: () => store.reapQuarantined(async () => false, receipts),
        cleaned: () => counts.push(store.quarantinedCount),
        failed: (err) => {
          throw err
        },
      }),
    )
    reaper.arm()
    expect(reaper.armed).toBe(true)

    await vi.advanceTimersByTimeAsync(BINDING_REAP_INTERVAL_MS - 1)
    expect(await store.read(closedId)).not.toBeNull()

    await vi.advanceTimersByTimeAsync(1)
    await vi.waitFor(async () => expect(await store.read(closedId)).toBeNull())
    expect(store.quarantinedCount).toBe(0)
    // The readiness record hears the new count once, after the pass.
    await vi.waitFor(() => expect(counts).toEqual([0]))
    // Count zero: the timer stopped with the pass.
    expect(reaper.armed).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('holds no timer while nothing is quarantined', () => {
    fakeClock()
    let count = 0
    const clean = vi.fn(async () => {})
    const reaper = track(
      createBindingReaper({
        quarantinedCount: () => count,
        clean,
        cleaned: () => {},
        failed: () => {},
      }),
    )
    reaper.arm()
    expect(reaper.armed).toBe(false)
    expect(vi.getTimerCount()).toBe(0)

    count = 1
    reaper.arm()
    reaper.arm()
    expect(reaper.armed).toBe(true)
    expect(vi.getTimerCount()).toBe(1)

    // The count fell to zero some other way (a connect without confirmations):
    // the next arm drops the pending timer instead of letting it fire once more.
    count = 0
    reaper.arm()
    expect(reaper.armed).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    expect(clean).not.toHaveBeenCalled()
  })

  it('keeps ticking while a binding stays quarantined and stops when the count reaches zero', async () => {
    fakeClock()
    let count = 2
    const clean = vi.fn(async () => {
      count--
    })
    const failed = vi.fn()
    const reaper = track(
      createBindingReaper({ quarantinedCount: () => count, clean, cleaned: () => {}, failed }),
    )
    reaper.arm()
    await vi.advanceTimersByTimeAsync(BINDING_REAP_INTERVAL_MS)
    expect(clean).toHaveBeenCalledTimes(1)
    expect(reaper.armed).toBe(true)
    await vi.advanceTimersByTimeAsync(BINDING_REAP_INTERVAL_MS)
    expect(clean).toHaveBeenCalledTimes(2)
    expect(count).toBe(0)
    expect(reaper.armed).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(BINDING_REAP_INTERVAL_MS * 4)
    expect(clean).toHaveBeenCalledTimes(2)
    expect(failed).not.toHaveBeenCalled()
  })

  it('a failed pass is reported and the timer keeps running while anything is quarantined', async () => {
    fakeClock()
    const clean = vi.fn(async () => {
      throw new Error('disk gone')
    })
    const failed = vi.fn()
    const reaper = track(
      createBindingReaper({ quarantinedCount: () => 1, clean, cleaned: () => {}, failed }),
    )
    reaper.arm()
    await vi.advanceTimersByTimeAsync(BINDING_REAP_INTERVAL_MS)
    expect(failed).toHaveBeenCalledOnce()
    expect(reaper.armed).toBe(true)
    await vi.advanceTimersByTimeAsync(BINDING_REAP_INTERVAL_MS)
    expect(clean).toHaveBeenCalledTimes(2)
  })

  it('runs one clean-up for two triggers at once', async () => {
    fakeClock()
    let release!: () => void
    const clean = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
    const cleaned = vi.fn()
    const reaper = track(
      createBindingReaper({ quarantinedCount: () => 1, clean, cleaned, failed: () => {} }),
    )
    reaper.arm()
    // The timer fires while a recovery's clean-up is already running.
    const recovery = reaper.reap()
    await vi.advanceTimersByTimeAsync(BINDING_REAP_INTERVAL_MS)
    const again = reaper.reap()
    expect(clean).toHaveBeenCalledOnce()
    release()
    await Promise.all([recovery, again])
    expect(cleaned).toHaveBeenCalledOnce()
  })

  it('runs nothing after close', async () => {
    fakeClock()
    const clean = vi.fn(async () => {})
    const cleaned = vi.fn()
    const reaper = createBindingReaper({
      quarantinedCount: () => 1,
      clean,
      cleaned,
      failed: () => {},
    })
    reaper.arm()
    expect(vi.getTimerCount()).toBe(1)
    reaper.close()
    expect(reaper.armed).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    reaper.arm()
    await reaper.reap()
    await vi.advanceTimersByTimeAsync(BINDING_REAP_INTERVAL_MS * 4)
    expect(clean).not.toHaveBeenCalled()
    expect(cleaned).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a pass running at close re-arms nothing', async () => {
    fakeClock()
    let release!: () => void
    const clean = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
    const reaper = createBindingReaper({
      quarantinedCount: () => 1,
      clean,
      cleaned: () => {},
      failed: () => {},
    })
    reaper.arm()
    await vi.advanceTimersByTimeAsync(BINDING_REAP_INTERVAL_MS)
    expect(clean).toHaveBeenCalledOnce()
    reaper.close()
    release()
    await vi.advanceTimersByTimeAsync(BINDING_REAP_INTERVAL_MS * 4)
    expect(clean).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })
})
