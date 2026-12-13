import { asMachineId } from '@podium/model'
import { expect, it, vi } from 'vitest'
import type { SessionStore } from '../../store'
import { FleetLogLevelDirector } from './fleet-director'

// Storage and delivery are exercised against real databases in store/machine-log-level.test.ts.
it('nudges every saved target inside the transaction that saved it (POD-8164)', async () => {
  const machineId = asMachineId('machine-a')
  const machine = {
    id: machineId,
    name: 'Machine A',
    revokedAt: null,
    connected: false,
  }
  let open = false
  const changed = vi.fn(async () => {
    expect(open).toBe(true)
  })
  const director = new FleetLogLevelDirector({
    store: {
      transact: async (run: () => Promise<unknown>) => {
        open = true
        try {
          return await run()
        } finally {
          open = false
        }
      },
      machines: { logLevelTargets: async () => [machine], setLogLevels: async () => {} },
    } as unknown as SessionStore,
    settingChanged: changed,
  })
  // No per-process counters: the reply is the same from every process.
  expect((await director.setLevel({ level: 'debug' })).daemons).toEqual([
    { machineId, name: 'Machine A', connected: false },
  ])
  expect(changed).toHaveBeenCalledWith(machineId)
})
