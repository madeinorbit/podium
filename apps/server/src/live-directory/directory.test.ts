/**
 * THE LIVE DIRECTORY'S DECISION (POD-9106; design POD-9105 section 3; acceptance 2, server side).
 */
import { describe, expect, it, vi } from 'vitest'
import { type DirectoryPorts, whereIsLive } from './directory'
import { liveSlots } from './slots'

const SLOTS = liveSlots([
  { slot: 'm1', address: 'http://10.0.0.1:18790', base: 'https://podium.example/live/m1' },
  { slot: 'm2', address: 'http://10.0.0.2:18790', base: 'https://podium.example/live/m2' },
  { slot: 'm3', address: 'http://10.0.0.3:18790', base: 'https://podium.example/live/m3' },
])
const WS = 'ws_000000000000000000000000001'

function ports(
  over: Partial<Omit<DirectoryPorts, 'slots'>> & { held?: Record<string, number> } = {},
) {
  const heldPerAddress = vi.fn(async () => new Map(Object.entries(over.held ?? {})))
  const ready = vi.fn(over.ready ?? (async () => true))
  const holds = vi.fn(over.holds ?? (async () => true))
  const port: DirectoryPorts = {
    slots: SLOTS,
    liveLimit: over.liveLimit ?? 10,
    heldPerAddress,
    ready,
    holds,
    random: over.random ?? (() => 0.5),
  }
  return { port, heldPerAddress, ready, holds }
}

describe('whereIsLive', () => {
  it('a named holder answers its slot with no probe and no other read', async () => {
    const { port, heldPerAddress, ready, holds } = ports()
    const where = await whereIsLive(
      port,
      WS,
      { holder: 'h2', address: 'http://10.0.0.2:18790/' },
      undefined,
    )
    expect(where).toEqual({ kind: 'slot', slot: SLOTS.bySlot('m2'), placed: false })
    expect(heldPerAddress).not.toHaveBeenCalled()
    expect(ready).not.toHaveBeenCalled()
    expect(holds).not.toHaveBeenCalled()
  })

  it('no holder: the ready slot holding the fewest, past the avoided one and those at their limit', async () => {
    const { port, ready } = ports({
      held: { 'http://10.0.0.1:18790': 0, 'http://10.0.0.2:18790': 10, 'http://10.0.0.3:18790': 4 },
    })
    // m1 holds fewest but is avoided; m2 is at its limit; m3 is placed.
    const where = await whereIsLive(port, WS, { holder: null, address: null }, 'm1')
    expect(where).toMatchObject({ kind: 'slot', slot: { slot: 'm3' }, placed: true })
    expect(ready).toHaveBeenCalledTimes(1)
  })

  it('a slot that is not ready is passed over; none ready answers none', async () => {
    const notM1 = ports({ ready: async (slot) => slot.slot !== 'm1' })
    expect(await whereIsLive(notM1.port, WS, undefined, undefined)).toMatchObject({
      slot: { slot: 'm2' },
    })
    const none = ports({ ready: async () => false })
    expect(await whereIsLive(none.port, WS, undefined, undefined)).toEqual({ kind: 'none' })
  })

  it('avoiding the holder: it is asked once; holding, its slot again', async () => {
    const { port, holds } = ports({ holds: async () => true })
    const lease = { holder: 'h1', address: 'http://10.0.0.1:18790' }
    expect(await whereIsLive(port, WS, lease, 'm1')).toMatchObject({
      slot: { slot: 'm1' },
      placed: false,
    })
    expect(holds).toHaveBeenCalledWith('http://10.0.0.1:18790', WS, 'h1')
  })

  it('avoiding a holder that is gone or silent: placed elsewhere', async () => {
    const { port } = ports({ holds: async () => false })
    const where = await whereIsLive(
      port,
      WS,
      { holder: 'h1', address: 'http://10.0.0.1:18790' },
      'm1',
    )
    expect(where).toMatchObject({ kind: 'slot', placed: true })
    expect(where.kind === 'slot' && where.slot.slot).not.toBe('m1')
  })

  it('two first dials of a cold workspace may be placed on two slots; once one took it, both resolve to it (acceptance 2)', async () => {
    let tie = 0
    const { port } = ports({ random: () => [0.1, 0.9, 0.5, 0.9, 0.1, 0.5][tie++ % 6] as number })
    const first = await whereIsLive(port, WS, undefined, undefined)
    const second = await whereIsLive(port, WS, undefined, undefined)
    expect(first.kind === 'slot' && first.slot.slot).toBe('m1')
    expect(second.kind === 'slot' && second.slot.slot).toBe('m2')
    // m1's take won the compare-and-set; m2 refused its dial 4504. The next resolve of both
    // callers reads the lease row and answers m1.
    const lease = { holder: 'h1', address: SLOTS.bySlot('m1')?.address ?? null }
    for (let caller = 0; caller < 2; caller++)
      expect(await whereIsLive(port, WS, lease, undefined)).toMatchObject({ slot: { slot: 'm1' } })
  })
})

describe('liveSlots', () => {
  it('refuses a malformed slot name and a name or address named twice', () => {
    expect(() => liveSlots([{ slot: 'M 1', address: 'http://a', base: 'https://b' }])).toThrow()
    expect(() =>
      liveSlots([
        { slot: 'm1', address: 'http://a', base: 'https://b/live/m1' },
        { slot: 'm1', address: 'http://c', base: 'https://b/live/m1' },
      ]),
    ).toThrow()
  })
})
