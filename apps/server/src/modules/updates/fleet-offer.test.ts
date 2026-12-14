import { asMachineId, firstAdminMemberId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { OPERATOR } from '../../test-support/capabilities'
import { updatesWithTargets } from '../../test-support/updates-service'
import { type Context, t } from '../../trpc'
import { fleetSnapshot, updateProcedures } from './trpc'

/**
 * WHAT THE PANEL IS ALLOWED TO OFFER (POD-2783).
 *
 * A human connected a macOS desktop app to a Linux-only sandbox, was offered an
 * update, accepted it, and was refused — because the release had been minted
 * before that Mac existed and its platform list is fixed at mint time. The
 * refusal was correct. Being offered the action at all was the defect.
 *
 * This read model is where the offer comes from: no `behind` machine, no
 * machines row, no button. Its own contract says the set it counts is the set
 * `updates.start` would grant, so a machine the plan defers must not be counted
 * here — otherwise the offer and the operation describe different fleets, which
 * is the disagreement POD-2222 closed one axis over.
 */
const feedTarget = (platforms: readonly string[], trust?: 'instance' | 'release') =>
  ({
    version: '0.4.2',
    critical: false,
    ...(trust ? { trust } : {}),
    artifacts: {
      headless: {
        delivery: 'feed',
        platforms: Object.fromEntries(
          platforms.map((platform) => [
            platform,
            { url: `https://x.test/${platform}.tgz`, digest: 'd', signature: 's' },
          ]),
        ),
      },
    },
  }) as never

const machine = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: id,
  version: '0.4.1',
  state: 'current',
  online: true,
  busy: false,
  deliveryCaps: ['update.delivery.feed'],
  ...over,
})

async function serviceFor(machines: unknown[], platforms: readonly string[]) {
  const svc = updatesWithTargets({
    machines: () => machines as never,
    send: vi.fn(),
    now: () => 1_000,
    nextGrantId: () => 'g1',
    concurrency: 3,
    fleetChannel: () => 'dev',
  })
  await svc.targets.setTarget('dev', feedTarget(platforms))
  return svc
}

describe('the update offer', () => {
  it('keeps a newer machine in inventory without offering it an older release', async () => {
    const svc = await serviceFor(
      [
        machine('newer', { version: '0.4.3' }),
        machine('current', { version: '0.4.2' }),
        machine('older', { version: '0.4.1' }),
      ],
      ['linux-x86_64'],
    )
    const snapshot = await fleetSnapshot(svc, { kind: 'external' })
    expect(snapshot.behind).toBe(1)
    expect(snapshot.machines.map((row) => row.id)).toEqual(['current', 'older'])
    expect(snapshot.allMachines.map((row) => row.id)).toEqual(['newer', 'current', 'older'])
  })

  it('exposes the failed step sentence and machine reason through tRPC after withdrawal', async () => {
    const svc = await serviceFor([machine('vps', { platform: 'linux-x86_64' })], ['linux-x86_64'])
    await svc.onStatus(asMachineId('vps'), {
      type: 'updateStatus',
      state: 'stuck',
      version: '0.4.1',
      detail: 'Disk is full.',
    })
    await svc.targets.setTargetUnavailable(
      'dev',
      'Update op_failed failed: package preparation failed.',
    )
    const operation = {
      id: 'op_failed',
      kind: 'update',
      state: 'failed',
      error: { code: 'operation-failed', message: 'Generic operation failure.' },
      steps: [
        {
          id: 'prepare',
          state: 'failed',
          error: {
            code: 'preparation-failed',
            message: 'Package preparation failed: compiler exited with code 1.',
          },
        },
      ],
    }
    const caller = t.router(updateProcedures()).createCaller({
      principal: userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, firstAdminMemberId(), 'admin'),
      capability: OPERATOR,
      serverPlacement: { kind: 'fleet', machineId: 'vps' },
      workspace: { services: {}, store: {} },
      updateRollout: {
        updates: svc,
        operations: {
          engine: {
            active: async () => undefined,
            history: async () => [{ operation }],
          },
        },
      },
    } as unknown as Context)
    const snapshot = await caller.fleet()
    expect(snapshot.operation).toEqual({
      id: 'op_failed',
      failureReason: operation.steps[0]!.error.message,
    })
    expect(snapshot.allMachines[0]).toMatchObject({
      state: 'stuck',
      reason: { message: 'Disk is full.', source: 'machine' },
    })
  })
  it('exposes a machine refusal on an online row in both fleet projections', async () => {
    const svc = await serviceFor([machine('vps', { platform: 'linux-x86_64' })], ['linux-x86_64'])
    await svc.onStatus(asMachineId('vps'), {
      type: 'updateStatus',
      state: 'rejected',
      version: '0.4.1',
      detail: 'Daemon refused: invalid configuration.',
      reasonCode: 'daemon-refused',
      reportedAt: 900,
    })
    const snapshot = await fleetSnapshot(svc, { kind: 'external' })
    const expected = {
      online: true,
      state: 'rejected',
      reason: {
        code: 'daemon-refused',
        message: 'Daemon refused: invalid configuration.',
        source: 'machine',
        at: 900,
      },
    }
    expect(snapshot.machines[0]).toMatchObject(expected)
    expect(snapshot.allMachines[0]).toMatchObject(expected)
  })
  it('does not count a machine the release predates as behind', async () => {
    const svc = await serviceFor(
      [
        machine('vps', { platform: 'linux-x86_64' }),
        machine('mac', { platform: 'darwin-aarch64' }),
      ],
      ['linux-x86_64'],
    )
    const snapshot = await fleetSnapshot(svc, { kind: 'external' })
    expect(snapshot.behind).toBe(1)
    expect(snapshot.machines.map((row) => row.id)).toEqual(['vps'])
  })

  /** It is still a machine. Settings shows every row, whatever this wave grants. */
  it('keeps it in the full inventory Settings renders', async () => {
    const svc = await serviceFor([machine('mac', { platform: 'darwin-aarch64' })], ['linux-x86_64'])
    expect(
      (await fleetSnapshot(svc, { kind: 'external' })).allMachines.map((row) => row.id),
    ).toEqual(['mac'])
  })

  it('offers nothing at all when the only behind machine is one the release predates', async () => {
    const svc = await serviceFor([machine('mac', { platform: 'darwin-aarch64' })], ['linux-x86_64'])
    expect((await fleetSnapshot(svc, { kind: 'external' })).behind).toBe(0)
  })

  it('still offers the release to the machines it was built for', async () => {
    const svc = await serviceFor([machine('vps', { platform: 'linux-x86_64' })], ['linux-x86_64'])
    expect((await fleetSnapshot(svc, { kind: 'external' })).behind).toBe(1)
  })

  /** A machine that has never reported a platform stays visible, as with caps. */
  it('counts a machine that has reported no platform', async () => {
    const svc = await serviceFor([machine('mute')], ['linux-x86_64'])
    expect((await fleetSnapshot(svc, { kind: 'external' })).behind).toBe(1)
  })

  it('does not offer an instance-trusted feed to a pre-channel-trust build', async () => {
    const legacy = machine('flatblock', {
      platform: 'linux-x86_64',
      deliveryCaps: ['update.delivery.feed', 'update.delivery.bundle'],
    })
    const svc = updatesWithTargets({
      machines: () => [legacy] as never,
      send: vi.fn(),
      now: () => 1_000,
      nextGrantId: () => 'g1',
      concurrency: 3,
      fleetChannel: () => 'dev',
    })
    await svc.targets.setTarget('dev', feedTarget(['linux-x86_64'], 'instance'))

    const snapshot = await fleetSnapshot(svc, { kind: 'external' })
    expect(snapshot.behind).toBe(0)
    expect(snapshot.machines).toEqual([])
    expect(snapshot.blocked).toBe(1)
    expect(snapshot.blockers).toEqual([
      { id: 'flatblock', name: 'flatblock', reason: 'legacy-instance-trust' },
    ])
    expect(snapshot.allMachines.map((row) => row.id)).toEqual(['flatblock'])
  })

  it('still offers release-trusted bytes to that build', async () => {
    const svc = await serviceFor(
      [
        machine('old', {
          platform: 'linux-x86_64',
          deliveryCaps: ['update.delivery.feed', 'update.delivery.bundle'],
        }),
      ],
      ['linux-x86_64'],
    )
    await svc.targets.setTarget('dev', feedTarget(['linux-x86_64'], 'release'))
    const snapshot = await fleetSnapshot(svc, { kind: 'external' })
    expect(snapshot.behind).toBe(1)
    expect(snapshot.blocked).toBe(0)
    expect(snapshot.blockers).toEqual([])
  })
})
