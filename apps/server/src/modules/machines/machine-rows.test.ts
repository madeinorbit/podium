/**
 * WHO IS ONLINE, FROM ROWS, AFTER A RESTART (POD-9531). A server that ended without its detach
 * writes leaves machines marked as attached to their supervisor. The next load of the workspace
 * clears those marks before any machine attaches, so the list of every process that answers from
 * rows (the command line, the agents' machine list) shows only machines that came back.
 */
import { asMachineId, firstAdminMemberId } from '@podium/model'
import { afterEach, expect, it } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import type { SessionStore } from '../../store'
import { openTestStore } from '../../test-support/open-test-store'
import { MachineRows } from './machine-rows'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const GONE = asMachineId('machine-gone')
const BACK = asMachineId('machine-back')

async function online(store: SessionStore): Promise<Record<string, unknown>> {
  const rows = new MachineRows({
    store,
    hostMachine: store.hostMachine ?? null,
    fleetUpdateChannel: () => 'stable',
  } as never)
  const listed = (await rows.listMachines()).filter((m) => m.id === GONE || m.id === BACK)
  return Object.fromEntries(listed.map((m) => [m.id, [m.online, m.availability?.supervisor]]))
}

it('a machine an earlier server left attached is offline until it attaches again', async () => {
  const store = await openTestStore(':memory:')
  cleanups.push(async () => await store.close())
  for (const id of [GONE, BACK]) {
    await store.machines.upsertMachine({
      id,
      name: id,
      hostname: id,
      tokenHash: `token-${id}`,
      ownerUserId: await firstAdminMemberId(store),
    })
    await store.machines.setAvailability(id, {
      epoch: 'an-earlier-server',
      server: false,
      daemon: true,
      supervisor: true,
    })
  }
  expect(await online(store)).toEqual({ [GONE]: [true, true], [BACK]: [true, true] })

  const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  cleanups.push(async () => await registry.dispose())
  expect(await online(store)).toEqual({ [GONE]: [false, false], [BACK]: [false, false] })
  expect((await store.machines.logLevelTargets(GONE)).map((m) => m.connected)).toEqual([false])

  await registry.live.machines.attachSupervisor(
    BACK,
    () => {},
    { appVersion: '0.5.0', wireSchemaDigest: '', installKind: 'installed' } as never,
    [],
  )
  expect(await online(store)).toEqual({ [GONE]: [false, false], [BACK]: [true, true] })

  // A second load of the same data, with the first registry's mark on the machine that came back.
  const next = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  cleanups.push(async () => await next.dispose())
  expect(await online(store)).toEqual({ [GONE]: [false, false], [BACK]: [false, false] })
})
