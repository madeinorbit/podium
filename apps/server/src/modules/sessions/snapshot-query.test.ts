import { asMachineId, asSessionId, type MachineId } from '@podium/model'
import { MACHINE_QUERY_KINDS as K, type QueryAnswer } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { MachineQueryService } from '../machine-queries'
import { sessionSnapshot } from './snapshot-query'

const sessionId = asSessionId('snapshot-session')
const machineId = asMachineId('snapshot-machine')
const at = '2026-01-02T03:04:05.000Z'
const snapshot: QueryAnswer<typeof K.sessionSnapshot> = {
  sessionId,
  result: {
    snapshot: {
      binding: {
        sessionId,
        driver: 'codex-app-server',
        family: 'server',
        harness: 'codex',
        workdir: '/project',
        resume: { kind: 'codex', value: 'native-resume' },
        process: { key: 'snapshot-process' },
        bindingVersion: 1,
      },
      state: {},
      cursor: { segmentId: 'snapshot-process', components: {} },
      observerGeneration: 1,
      turnEpoch: 1,
      interactions: [],
      at,
    },
  },
}

function queries(online: boolean) {
  const link = {}
  const send = vi.fn((_machineId: MachineId, message: ControlMessage) => {
    if (message.type === 'machineQuery') {
      queueMicrotask(() =>
        service.onAnswer(machineId, {
          type: 'machineQueryAnswer',
          id: message.id,
          ok: true,
          answer: snapshot,
        }),
      )
    }
    return true
  })
  const service = new MachineQueryService({
    store: {} as never,
    link: () => (online ? link : undefined),
    linkSupports: () => true,
    links: { of: async () => undefined, release: async () => {} },
    secretLinkUnsafe: async () => undefined,
    send,
  })
  return { service, send }
}

describe('session.snapshot callers', () => {
  it('reads the snapshot through the machine query', async () => {
    const { service, send } = queries(true)
    try {
      expect(await sessionSnapshot(service, sessionId, machineId)).toEqual(snapshot)
      expect(send).toHaveBeenCalledWith(
        machineId,
        expect.objectContaining({
          type: 'machineQuery',
          kind: 'session.snapshot',
          request: { sessionId },
          timeoutMs: 10_000,
        }),
      )
      expect(service.inFlight).toBe(0)
    } finally {
      service.close()
    }
  })

  it('refuses offline at once and returns the unavailable snapshot', async () => {
    const { service, send } = queries(false)
    try {
      const start = performance.now()
      await expect(service.ask(K.sessionSnapshot, machineId, { sessionId })).rejects.toMatchObject({
        reason: 'machine-offline',
      })
      expect(performance.now() - start).toBeLessThan(200)
      expect(await sessionSnapshot(service, sessionId, machineId)).toEqual({
        sessionId,
        result: { reason: 'not_running' },
      })
      expect(send).not.toHaveBeenCalled()
      expect(service.inFlight).toBe(0)
    } finally {
      service.close()
    }
  })
})
