import { describe, expect, it, vi } from 'vitest'
import { restartAsServer, retireTargetDaemonAfterAcknowledgement } from './transfer-lifecycle'

describe('target transfer lifecycle parent seam', () => {
  it('retains the target daemon while the parent starts and proves the server', async () => {
    const startServer = vi.fn(async () => {})
    const report = () => {}

    await restartAsServer(report, { startServer })
    await restartAsServer(report, { startServer })

    expect(startServer).toHaveBeenCalledTimes(2)
    expect(startServer).toHaveBeenNthCalledWith(1, report)
  })

  it('does not retire the in-flight daemon when parent health proof fails', async () => {
    const startServer = vi.fn(async () => {
      throw new Error('the port is taken')
    })

    await expect(restartAsServer(undefined, { startServer })).rejects.toThrow('the port is taken')
  })

  it('removes the target daemon only after the acknowledgement flush delay', async () => {
    const signalTopology = vi.fn(async () => ({ ok: true as const, pid: 100 }))
    let scheduled: (() => void | Promise<void>) | undefined
    const schedule = vi.fn((callback: () => void | Promise<void>, delayMs: number) => {
      expect(delayMs).toBe(50)
      scheduled = callback
    })

    retireTargetDaemonAfterAcknowledgement({
      signalTopology,
      schedule,
      agentExecution: () => false,
    })

    expect(signalTopology).not.toHaveBeenCalled()
    await scheduled?.()
    expect(signalTopology).toHaveBeenCalledWith({ children: ['server'], health: 'none' })
  })

  it('replaces the retired daemon with a fresh one on the new server when the machine runs agents', async () => {
    const signalTopology = vi.fn(async () => ({ ok: true as const }))
    let scheduled: (() => void | Promise<void>) | undefined
    retireTargetDaemonAfterAcknowledgement({
      signalTopology,
      schedule: (callback) => {
        scheduled = callback
      },
      agentExecution: () => true,
    })
    await scheduled?.()
    expect(signalTopology).toHaveBeenCalledWith({
      children: ['server', 'daemon'],
      restartDaemon: true,
      health: 'none',
    })
  })
})
