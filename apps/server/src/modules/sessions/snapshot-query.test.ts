import { asMachineId, asSessionId, asThreadId, type MachineId } from '@podium/model'
import { MACHINE_QUERY_KINDS as K, type QueryAnswer } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { MachineQueryService } from '../machine-queries'
import { type HeadlessRuntimeRelay, HeadlessService } from './headless'
import { sessionSnapshot } from './snapshot-query'

const sessionId = asSessionId('headless-snapshot-session')
const machineId = asMachineId('snapshot-machine')
const at = '2026-01-02T03:04:05.000Z'
const snapshot: QueryAnswer<typeof K.sessionSnapshot> = {
  sessionId,
  result: {
    snapshot: {
      binding: {
        sessionId,
        driver: 'claude-headless',
        family: 'server',
        harness: 'claude-code',
        workdir: '/project',
        resume: { kind: 'headless-session', value: 'native-resume' },
        process: { key: 'headless-process' },
        bindingVersion: 1,
      },
      state: {},
      cursor: { segmentId: 'headless-process', components: {} },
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

async function completedHeadlessTurn(service: MachineQueryService) {
  const unexpected = (): never => {
    throw new Error('The completed turn must not use a lifecycle mutation port')
  }
  let listener: Parameters<HeadlessRuntimeRelay['onEvent']>[0] | undefined
  const relay: HeadlessRuntimeRelay = {
    onEvent: (callback) => {
      listener = callback
      return () => {
        listener = undefined
      }
    },
    send: async () => {
      const envelope = {
        t: 'turn',
        at,
        provenance: 'live',
        observerGeneration: 1,
        turnEpoch: 1,
        cursor: { segmentId: 'headless-process', components: {} },
      } as const
      await listener?.(sessionId, {
        ...envelope,
        ev: { ev: 'started', turnEpoch: 1, origin: 'system' },
      })
      await listener?.(sessionId, {
        ...envelope,
        ev: { ev: 'completed', turnEpoch: 1, verdict: 'done' },
      })
      return {
        outcome: 'accepted',
        turnEpoch: 1,
        deliveredAs: 'when-ready',
        provenBy: 'protocol-ack',
        at,
      }
    },
    interrupt: async () => ({ ok: true }),
  }
  const headless = new HeadlessService({
    durableLabelFor: unexpected,
    registerSession: unexpected,
    resolveMachine: unexpected,
    toMachine: unexpected,
    nextRequestId: unexpected,
    defaultGeometry: unexpected,
    persist: unexpected,
    write: unexpected,
    broadcastSessions: unexpected,
    clients: unexpected,
    credentialAccess: unexpected,
    fenceObservation: unexpected,
    reattachMachineAccess: unexpected,
    getSession: () => undefined,
    defaultMachine: async () => machineId,
    relay: () => relay,
    store: () => ({
      history: async () => ({ items: [{ role: 'assistant', text: 'completed output' }] }),
      snapshot: (id, machine) => sessionSnapshot(service, id, machine),
    }),
  })
  return await headless.headlessTurn({
    sessionId,
    threadId: asThreadId('snapshot-thread'),
    turnId: 'snapshot-turn',
    agent: 'claude-code',
    cwd: '/project',
    prompt: 'continue',
  })
}

describe('session.snapshot callers', () => {
  it('recovers the headless resume reference from the driver after a completed turn', async () => {
    const { service, send } = queries(true)
    try {
      expect(await completedHeadlessTurn(service)).toMatchObject({
        ok: true,
        output: 'completed output',
        harnessSessionId: 'native-resume',
      })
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

  it('refuses offline at once and finishes the headless turn without a snapshot', async () => {
    const { service, send } = queries(false)
    try {
      const start = performance.now()
      await expect(service.ask(K.sessionSnapshot, machineId, { sessionId })).rejects.toMatchObject({
        reason: 'machine-offline',
      })
      expect(performance.now() - start).toBeLessThan(200)
      expect(await completedHeadlessTurn(service)).toMatchObject({
        ok: true,
        output: 'completed output',
      })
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
