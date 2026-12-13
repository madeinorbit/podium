import { createHash } from 'node:crypto'
import { asMachineId, asUserId, firstAdminMemberId } from '@podium/model'
import { DAEMON_WIRE_VERSION } from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import { wireDaemonSocket } from '../live/gateway/daemon-socket'
import { SessionRegistry } from '../live/relay'
import { openTestStore } from '../test-support/open-test-store'
import { recordHelloBuild } from './peer-handshake'

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex')

function fakeWs() {
  const sent: string[] = []
  const handlers: Record<string, Array<(...args: unknown[]) => void>> = {}
  return {
    sent,
    readyState: 1,
    bufferedAmount: 0,
    send: (s: string) => sent.push(s),
    terminate: () => {},
    on: (event: string, callback: (...args: unknown[]) => void) => {
      let eventHandlers = handlers[event]
      if (eventHandlers === undefined) {
        eventHandlers = []
        handlers[event] = eventHandlers
      }
      eventHandlers.push(callback)
    },
    emit: async (event: string, ...args: unknown[]) => {
      for (const callback of handlers[event] ?? []) await callback(...args)
    },
  }
}

const frame = (value: unknown): string => JSON.stringify(value)

describe('build report on hello accept', () => {
  it('persists a report carried by the hello', async () => {
    const store = await openTestStore()
    await store.machines.upsertMachine({
      id: 'm1',
      name: 'box',
      hostname: 'box.local',
      tokenHash: 'token-hash',
      ownerUserId: firstAdminMemberId(),
    })
    await recordHelloBuild(store.machines, asMachineId('m1'), {
      build: { appVersion: '0.4.2', installKind: 'installed' },
      caps: ['update.delivery.feed'],
      at: '2026-08-04T00:00:00.000Z',
    })
    expect((await store.machines.getMachine('m1'))?.appVersion).toBe('0.4.2')
  })

  it('leaves an existing report untouched when a hello carries none', async () => {
    const store = await openTestStore()
    await store.machines.upsertMachine({
      id: 'm1',
      name: 'box',
      hostname: 'box.local',
      tokenHash: 'token-hash',
      ownerUserId: firstAdminMemberId(),
    })
    await recordHelloBuild(store.machines, asMachineId('m1'), {
      build: { appVersion: '0.4.2' },
      caps: [],
      at: '2026-08-04T00:00:00.000Z',
    })
    await recordHelloBuild(store.machines, asMachineId('m1'), {
      build: undefined,
      caps: [],
      at: '2026-08-04T01:00:00.000Z',
    })
    expect((await store.machines.getMachine('m1'))?.appVersion).toBe('0.4.2')
  })

  it('records the build only after the envelope hello authenticates', async () => {
    const store = await openTestStore()
    await store.machines.upsertMachine({
      id: 'm1',
      name: 'box',
      hostname: 'box.local',
      tokenHash: sha256('tok'),
      ownerUserId: firstAdminMemberId(),
    })
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const ws = fakeWs()
    wireDaemonSocket(ws as never, registry, registry.workspaceId)

    await ws.emit(
      'message',
      frame({
        type: 'peerHello',
        v: DAEMON_WIRE_VERSION,
        caps: ['update.delivery.feed'],
        credential: { kind: 'machineToken', token: 'tok', machineHint: 'm1' },
        build: { appVersion: '0.4.2', wireSchemaDigest: 'abc', installKind: 'installed' },
      }),
    )

    expect(await store.machines.getMachine('m1')).toMatchObject({
      appVersion: '0.4.2',
      wireSchemaDigest: 'abc',
      installKind: 'installed',
      deliveryCaps: ['update.delivery.feed'],
    })
  })
})
