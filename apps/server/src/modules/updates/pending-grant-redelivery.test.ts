/**
 * A GRANT OFFERED JUST BEFORE A LINK DROP MUST BE OFFERED AGAIN ON RE-ATTACH
 * (POD-9181): the server has a pending grant, the daemon never reported a
 * phase for it, and previously the pending state blocked any later grant for
 * ever. Re-delivery repeats the exact frame so the daemon's runner joins it,
 * and acknowledgement/terminal outcomes stop the repeats.
 */
import { asMachineId } from '@podium/model'
import type { UpdateGrantMessage, UpdateTarget } from '@podium/protocol'
import { updateFingerprint } from '@podium/runtime/machine-update'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { updatesWithTargets } from '../../test-support/updates-service'
import type { UpdateRecoverySnapshot } from './recovery-store'

const MACHINE = asMachineId('update-machine')
const SOURCE_DIGEST = 'abcdef0'.padEnd(40, '9')

const target: UpdateTarget = {
  version: '0.4.2',
  critical: false,
  trust: 'instance',
  artifacts: { headless: { delivery: 'feed', platforms: {} } },
}

const machine = (over: Record<string, unknown> = {}) => ({
  id: MACHINE,
  version: '0.4.1',
  state: 'current',
  online: true,
  busy: false,
  ...over,
})

function memoryRecovery() {
  let saved: UpdateRecoverySnapshot | undefined
  return {
    read: () => saved && structuredClone(saved),
    write: (value: () => UpdateRecoverySnapshot) => {
      saved = structuredClone(value())
    },
  }
}

function harness(options: { recovery?: ReturnType<typeof memoryRecovery> } = {}) {
  const row = machine()
  const send = vi.fn()
  let n = 0
  const recovery = options.recovery ?? memoryRecovery()
  const svc = updatesWithTargets({
    machines: async () => [row] as never,
    send,
    now: () => 1_000,
    nextGrantId: () => `g${++n}`,
    concurrency: 3,
    fleetChannel: () => 'dev',
    recovery,
    hostedDaemon: {
      sourceDigest: SOURCE_DIGEST,
      claimGrant: async (_id, grant) => ({ grant, created: true }),
    },
  })
  return { svc, send, machine: row, recovery }
}

function sentGrant(send: ReturnType<typeof vi.fn>, index: number): UpdateGrantMessage {
  const call = send.mock.calls[index]
  if (!call) throw new Error(`expected sent grant at index ${index}`)
  return call[1] as UpdateGrantMessage
}

async function publishAndGrant(h: ReturnType<typeof harness>): Promise<UpdateGrantMessage> {
  await h.svc.targets.setTarget('dev', target)
  await h.svc.convergeHostedDaemon(MACHINE)
  expect(h.send).toHaveBeenCalledTimes(1)
  return sentGrant(h.send, 0)
}

describe('pending machine update grant re-delivery', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('re-delivers the same grant on re-attach after a drop before acknowledgement', async () => {
    const h = harness()
    const grant = await publishAndGrant(h)

    // The link drops after the offer, before the daemon reports any phase.
    h.machine.online = false
    h.machine.online = true

    await h.svc.handleMachineConnected(MACHINE)
    expect(h.send).toHaveBeenCalledTimes(2)
    expect(sentGrant(h.send, 1)).toEqual(grant)

    // The daemon receives it on the new link and proceeds.
    await h.svc.onStatus(MACHINE, {
      type: 'updateStatus',
      grantId: grant.grantId,
      targetVersion: target.version,
      version: '0.4.1',
      state: 'downloading',
      percent: 25,
    })
    expect((await h.svc.fleet())[0]).toMatchObject({ state: 'downloading', percent: 25 })
  })

  it('does not re-send a grant once the daemon has acknowledged it', async () => {
    const h = harness()
    const grant = await publishAndGrant(h)
    await h.svc.onStatus(MACHINE, {
      type: 'updateStatus',
      grantId: grant.grantId,
      targetVersion: target.version,
      version: '0.4.1',
      state: 'downloading',
    })
    h.send.mockClear()

    await h.svc.handleMachineConnected(MACHINE)
    expect(h.send).not.toHaveBeenCalled()
  })

  it.each([
    'rejected',
    'stuck',
  ] as const)('does not re-send a %s grant after its terminal report', async (state) => {
    const h = harness()
    const grant = await publishAndGrant(h)
    await h.svc.onStatus(MACHINE, {
      type: 'updateStatus',
      grantId: grant.grantId,
      targetVersion: target.version,
      version: '0.4.1',
      state,
      detail: 'the daemon refused this update',
    })
    h.send.mockClear()

    await h.svc.handleMachineConnected(MACHINE)
    expect(h.send).not.toHaveBeenCalled()
  })

  it('does not re-send a grant after the machine completed at the target', async () => {
    const h = harness()
    const grant = await publishAndGrant(h)
    await h.svc.onStatus(MACHINE, {
      type: 'updateStatus',
      grantId: grant.grantId,
      targetVersion: target.version,
      version: target.version,
      state: 'current',
      phaseDetail: 'current',
    })
    h.machine.version = target.version
    h.send.mockClear()

    await h.svc.handleMachineConnected(MACHINE)
    expect(h.send).not.toHaveBeenCalled()
  })

  it('re-delivers a persisted unacknowledged grant after a restart while the link was down', async () => {
    const h = harness()
    const grant = await publishAndGrant(h)
    const recovery = {
      read: h.recovery.read,
      write: h.recovery.write,
    }
    h.machine.online = false

    const next = harness({ recovery })
    next.machine.online = true
    await next.svc.handleMachineConnected(MACHINE)
    expect(next.send).toHaveBeenCalledTimes(1)
    expect(sentGrant(next.send, 0)).toEqual(grant)
  })

  it('re-delivers the hosted canonical frame for an older checkpoint that did not retain it', async () => {
    const canonical: UpdateGrantMessage = {
      type: 'updateGrant',
      grantId: 'g-old',
      issuedAt: 42,
      target,
    }
    const send = vi.fn()
    let saved: UpdateRecoverySnapshot = {
      format: 1,
      lastGrantAuthority: 42,
      targets: [['dev', target]],
      machines: [
        [
          MACHINE,
          {
            channel: 'dev',
            state: 'granted',
            version: '0.4.1',
            grantId: canonical.grantId,
            targetVersion: target.version,
          },
        ],
      ],
      grants: [
        [
          MACHINE,
          {
            channel: 'dev',
            grantId: canonical.grantId,
            issuedAt: 42,
            targetFingerprint: updateFingerprint(target),
          },
        ],
      ],
      retiredGrants: [],
      rollouts: [],
    }
    const svc = updatesWithTargets({
      machines: async () => [machine()] as never,
      send,
      now: () => 1_000,
      nextGrantId: () => 'unused',
      concurrency: 3,
      fleetChannel: () => 'dev',
      recovery: {
        read: () => structuredClone(saved),
        write: (value) => {
          saved = structuredClone(value())
        },
      },
      hostedDaemon: {
        sourceDigest: SOURCE_DIGEST,
        claimGrant: async () => ({ grant: canonical, created: false }),
      },
    })
    await svc.handleMachineConnected(MACHINE)
    expect(send).toHaveBeenCalledTimes(1)
    expect(sentGrant(send, 0)).toEqual(canonical)
  })
})
