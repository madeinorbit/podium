import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LINK_PING_INTERVAL_MS, LINK_SILENT_PINGS, startLinkHeartbeat } from './link-heartbeat'

describe('a machine’s heartbeat on its link (POD-9625)', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('ends a silent link once, after the last ping had its interval to be answered', () => {
    const ping = vi.fn()
    const onSilent = vi.fn()
    startLinkHeartbeat({ ping, onSilent })
    vi.advanceTimersByTime(LINK_PING_INTERVAL_MS * LINK_SILENT_PINGS)
    expect(ping).toHaveBeenCalledTimes(LINK_SILENT_PINGS)
    expect(onSilent).not.toHaveBeenCalled()
    vi.advanceTimersByTime(LINK_PING_INTERVAL_MS * 5)
    expect(onSilent).toHaveBeenCalledTimes(1)
    expect(ping).toHaveBeenCalledTimes(LINK_SILENT_PINGS)
  })

  it('starts the count again with any sign from the server', () => {
    const onSilent = vi.fn()
    const beat = startLinkHeartbeat({ ping: vi.fn(), onSilent })
    for (let n = 0; n < 10; n++) {
      vi.advanceTimersByTime(LINK_PING_INTERVAL_MS * LINK_SILENT_PINGS)
      beat.heard()
    }
    expect(onSilent).not.toHaveBeenCalled()
  })

  it('counts a ping that cannot be sent, and does nothing after its stop', () => {
    const onSilent = vi.fn()
    const failing = {
      ping: () => {
        throw new Error('not open')
      },
      onSilent,
    }
    startLinkHeartbeat(failing).stop()
    vi.advanceTimersByTime(LINK_PING_INTERVAL_MS * 10)
    expect(onSilent).not.toHaveBeenCalled()
    startLinkHeartbeat(failing)
    vi.advanceTimersByTime(LINK_PING_INTERVAL_MS * 10)
    expect(onSilent).toHaveBeenCalledTimes(1)
  })
})
