import { asMachineId } from '@podium/model'
import { expect, it, vi } from 'vitest'
import type { SessionStore } from '../../store'
import { FleetLogLevelDirector } from './fleet-director'

// Storage and delivery are exercised against real databases in store/machine-log-level.test.ts.
it('reports the existing drop counters separately for every saved target', async () => {
  const machineId = asMachineId('machine-a')
  const machine = {
    id: machineId,
    name: 'Machine A',
    revokedAt: null,
    connected: false,
  }
  const changed = vi.fn(async () => undefined)
  const director = new FleetLogLevelDirector({
    store: {
      transact: async (run: () => Promise<unknown>) => await run(),
      machines: { logLevelTargets: async () => [machine], setLogLevels: async () => {} },
    } as unknown as SessionStore,
    settingChanged: changed,
    drops: { droppedFor: () => 12, serverDroppedFor: () => 40 },
  })
  expect((await director.setLevel({ level: 'debug' })).daemons).toEqual([
    { machineId, name: 'Machine A', connected: false, dropped: 12, serverDropped: 40 },
  ])
  expect(changed).toHaveBeenCalledWith(machineId)
})
