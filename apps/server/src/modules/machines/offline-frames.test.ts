/**
 * A FRAME FOR A MACHINE WITH NO LINK HERE (POD-8023): refused, dropped, or (a short
 * named list) queued, as `OFFLINE_FRAME_RULES` says. A request is never sent later:
 * each case attaches a daemon afterwards and checks what reached it.
 */

import { asMachineId, asSessionId } from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { emptyLocalRefreshStore } from '../../test-support/local-refresh'
import { OFFLINE_FRAME_RULES } from './offline-frames'
import { isRefusedSend } from './refused-send'
import { type MachinesDeps, MachinesService } from './service'

const MACHINE = asMachineId('offline-machine')
const SESSION = asSessionId('offline-session')

/** Socket bookkeeping only: no durable repository or authorization is replaced. */
function service(deps: Partial<MachinesDeps> = {}): MachinesService {
  return new MachinesService({
    instanceId: 'default',
    store: {
      ...emptyLocalRefreshStore(),
      machines: {
        getMachine: async () => ({ id: MACHINE, revokedAt: null }),
        addMachineComponent: () => false,
        setAvailability: async () => {},
        setPresenceSource: () => {},
      },
    } as unknown as MachinesDeps['store'],
    hostMachine: { id: MACHINE },
    ...deps,
  })
}

/** Attach a daemon and flush: everything that reaches it. */
async function attachAndFlush(svc: MachinesService): Promise<ControlMessage[]> {
  const delivered: ControlMessage[] = []
  await svc.attach(MACHINE, (message) => {
    delivered.push(message)
  })
  await svc.flushQueued(MACHINE)
  return delivered
}

const durableSend: ControlMessage = {
  type: 'runtimeDurableSendRequest',
  requestId: 'send-1',
  sessionId: SESSION,
  rowId: 'row-1',
  turnId: 'row-1',
  text: 'typed while the machine was away',
  origin: 'controller',
  delivery: 'steer',
  deliveryRecovery: false,
  initialPrompt: false,
}

describe('a frame for a machine with no link here (POD-8023)', () => {
  it('refuses a request at once, and the daemon that attaches later never gets it', async () => {
    const svc = service()
    try {
      const requests: ControlMessage[] = [
        durableSend,
        {
          type: 'runtimeInterruptRequest',
          requestId: 'cancel-1',
          sessionId: SESSION,
          cancelRowId: 'row-1',
        },
        { type: 'repoOpRequest', requestId: 'git-1', op: 'mergeFfOnly', cwd: '/repo' },
        { type: 'machineUninstallRequest', requestId: 'uninstall-1' },
        {
          type: 'approvalExecRequest',
          requestId: 'approval-1',
          op: { kind: 'stop' },
        } as ControlMessage,
      ]
      for (const message of requests) {
        let refused: unknown
        try {
          await svc.toMachine(MACHINE, message)
        } catch (error) {
          refused = error
        }
        expect(isRefusedSend(refused), message.type).toBe(true)
      }
      const delivered = await attachAndFlush(svc)
      expect(delivered).toEqual([])
      // Counterfactual: with the link up, the same request goes out.
      await svc.toMachine(MACHINE, durableSend)
      expect(delivered).toEqual([durableSend])
    } finally {
      svc.dispose()
    }
  })

  it('drops answers and watches the machine or the server repeats after a connect', async () => {
    const svc = service()
    try {
      const repeated: ControlMessage[] = [
        { type: 'runtimeEventAck', deliveryId: 'event-1', outcome: 'committed' },
        { type: 'topicWatch', key: 'machine.metrics:offline-machine' as never, on: true },
        { type: 'inventoryRequest' },
        { type: 'resize', sessionId: SESSION, cols: 80, rows: 24 },
        { type: 'input', sessionId: SESSION, data: 'bHM=' },
      ]
      for (const message of repeated) await svc.toMachine(MACHINE, message)
      svc.toPtyInput(MACHINE, {
        sessionId: SESSION,
        inputOrigin: 'controller',
        bytes: new TextEncoder().encode('rm -rf build\r'),
      })
      expect(await attachAndFlush(svc)).toEqual([])
    } finally {
      svc.dispose()
    }
  })

  it('queues only the named session and settings frames, and flushes them in order', async () => {
    const svc = service()
    try {
      const kill: ControlMessage = { type: 'kill', sessionId: SESSION }
      const logLevel = { type: 'setDaemonLogLevel', level: 'debug' } as unknown as ControlMessage
      const priority = { type: 'sessionPriority', sessionId: SESSION } as unknown as ControlMessage
      for (const message of [kill, logLevel, priority]) await svc.toMachine(MACHINE, message)
      expect(await attachAndFlush(svc)).toEqual([kill, logLevel, priority])
    } finally {
      svc.dispose()
    }
  })

  it('the queue list is the named one; every other frame is refused or dropped', () => {
    const queued = Object.entries(OFFLINE_FRAME_RULES)
      .filter(([, rule]) => rule === 'queue')
      .map(([type]) => type)
      .sort()
    expect(queued).toEqual(
      [
        'headlessTurnAck',
        'kill',
        'reattach',
        'sessionAccessRefresh',
        'sessionBindingRetire',
        'sessionPriority',
        'setDaemonLogLevel',
        'spawn',
        'updateGrant',
      ].sort(),
    )
  })

  it('a closed link is reported, so the requests waiting on it end at once', async () => {
    const linkClosed = vi.fn()
    const svc = service({ linkClosed })
    try {
      const transport = () => {}
      await svc.attach(MACHINE, transport)
      expect(linkClosed).not.toHaveBeenCalled()
      // A socket already replaced closes late: the live link stays, nothing is ended.
      expect(svc.detach(MACHINE, () => {})).toBe(false)
      expect(linkClosed).not.toHaveBeenCalled()
      expect(svc.detach(MACHINE, transport)).toBe(true)
      expect(linkClosed).toHaveBeenCalledWith(MACHINE)
    } finally {
      svc.dispose()
    }
  })
})
