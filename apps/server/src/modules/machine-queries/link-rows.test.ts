/**
 * The link holder's rows of `machine_links` (POD-8030): one write per attach, one delete per
 * link that ends with no other link here, writes of one machine in order, a clean stop that
 * deletes every row of this process, and nothing at all while a link is steady. Each write is
 * announced after it (the `machine-link` wake-up, POD-8050).
 */
import { asMachineId, type MachineId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { LinkRows } from './link-rows'

const LAPTOP = asMachineId('laptop')

/** `address: null`: the pipe does not listen. */
function harness(address: string | null = 'unix:/run/a.sock') {
  const linked = new Set<MachineId>()
  const writes: string[] = []
  const links = {
    hold: vi.fn(async (machineId: MachineId, holder: string, at: string) => {
      writes.push(`hold ${machineId} ${holder} ${at}`)
    }),
    release: vi.fn(async (machineId: MachineId, holder: string) => {
      writes.push(`release ${machineId} ${holder}`)
    }),
    releaseAll: vi.fn(async (holder: string) => {
      writes.push(`releaseAll ${holder}`)
      return [LAPTOP]
    }),
  }
  const rows = new LinkRows({
    links,
    holder: 'me',
    address: () => address ?? undefined,
    linked: (machineId) => linked.has(machineId),
    written: (machineIds) => writes.push(`announce ${machineIds.join(',')}`),
    now: () => 7,
  })
  const settled = () => vi.waitFor(() => expect(rows.pending).toBe(0))
  return { rows, links, linked, writes, settled }
}

describe('the link holder rows', () => {
  it('an attach writes one row; the end of the link deletes it, only where it is ours', async () => {
    const { rows, linked, writes, settled } = harness()
    linked.add(LAPTOP)
    rows.attached(LAPTOP)
    linked.delete(LAPTOP)
    rows.ended(LAPTOP)
    await settled()
    expect(writes).toEqual([
      'hold laptop me unix:/run/a.sock',
      'announce laptop',
      'release laptop me',
      'announce laptop',
    ])
  })

  it('a link replaced by another link of this process keeps the row', async () => {
    const { rows, linked, writes, settled } = harness()
    linked.add(LAPTOP)
    rows.attached(LAPTOP)
    rows.attached(LAPTOP)
    rows.ended(LAPTOP)
    await settled()
    expect(writes).toEqual([
      'hold laptop me unix:/run/a.sock',
      'announce laptop',
      'hold laptop me unix:/run/a.sock',
      'announce laptop',
    ])
  })

  it('writes nothing while the pipe does not listen', async () => {
    const { rows, links } = harness(null)
    rows.attached(LAPTOP)
    rows.ended(LAPTOP)
    await rows.stop()
    expect(links.hold).not.toHaveBeenCalled()
    expect(links.release).not.toHaveBeenCalled()
    expect(links.releaseAll).not.toHaveBeenCalled()
  })

  it('a clean stop waits for the writes, deletes every row of this process, and writes no more', async () => {
    const { rows, linked, writes } = harness()
    linked.add(LAPTOP)
    rows.attached(LAPTOP)
    await rows.stop()
    rows.attached(LAPTOP)
    expect(writes).toEqual([
      'hold laptop me unix:/run/a.sock',
      'announce laptop',
      'releaseAll me',
      'announce laptop',
    ])
  })

  it('a steady link holds no timer and writes nothing', async () => {
    const { rows, linked, links, settled } = harness()
    linked.add(LAPTOP)
    rows.attached(LAPTOP)
    await settled()
    links.hold.mockClear()
    vi.useFakeTimers()
    try {
      await vi.advanceTimersByTimeAsync(10_000)
      expect(vi.getTimerCount()).toBe(0)
      expect(links.hold).not.toHaveBeenCalled()
      expect(links.release).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})
