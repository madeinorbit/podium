/**
 * ONE TARGET PER PROCESS, ONE FLEET PER WORKSPACE (POD-8192).
 *
 * A process publishes the version of each channel once (`ChannelTargets`); every workspace it
 * holds follows it with its own `UpdatesService`: its own machine rows, grants and checkpoint.
 * A change reaches every loaded workspace and no unloaded one; a workspace that loads after the
 * target moved on resets what it planned against the older one, in one checkpoint write.
 */

import { asMachineId } from '@podium/model'
import type { UpdateTarget } from '@podium/protocol'
import { updateFingerprint } from '@podium/runtime/machine-update'
import { describe, expect, it, vi } from 'vitest'
import { ChannelTargets } from './channel-targets'
import type { GrantCause } from './grant-cause'
import type { UpdateRecoverySnapshot } from './recovery-store'
import { UpdatesService } from './service'

const APPLY: GrantCause = {
  initiator: { kind: 'operator-apply' },
  eligibility: 'a person pressed Apply on this fleet row',
}

const target = (version: string, url = 'https://feed.example/a'): UpdateTarget => ({
  version,
  critical: false,
  artifacts: {
    headless: {
      delivery: 'feed',
      platforms: { 'linux-x86_64': { url, digest: 'sha256-fixture', signature: 'sig' } },
    },
  },
})

describe('release-only target trust', () => {
  it('rejects instance and unlabelled targets when there is no instance signing key', async () => {
    const targets = new ChannelTargets({ now: Date.now, instanceSigningKey: false })
    await expect(
      targets.setTarget('stable', { ...target('0.4.2'), trust: 'instance' }),
    ).rejects.toThrow('release-trust')
    await expect(targets.setTargetFromProducer('stable', target('0.4.2'))).rejects.toThrow(
      'release-trust',
    )
    expect(targets.target('stable')).toBeUndefined()
    await targets.setTarget('stable', { ...target('0.4.2'), trust: 'release' })
    expect(targets.target('stable')?.trust).toBe('release')
  })
})

describe('human update target resolution', () => {
  it('does not withdraw a newer publication when an older operation finishes failing', async () => {
    const targets = new ChannelTargets({ now: Date.now })
    const old = target('0.4.2')
    const latest = target('0.4.3')
    await targets.setTarget('stable', old)
    await targets.setTargetFromProducer('stable', latest)

    await targets.withdrawFailedTarget('stable', old, 'The old canary failed.')

    expect(targets.target('stable')).toEqual(latest)
    expect(targets.withdrawnTarget('stable')).toBeUndefined()
  })

  it('shares a fresh check with polling before reapproving a withdrawn release', async () => {
    const release = target('0.4.2')
    let resolve!: (target: UpdateTarget) => void
    const resolveTarget = vi.fn(
      () =>
        new Promise<UpdateTarget>((done) => {
          resolve = done
        }),
    )
    const targets = new ChannelTargets({ now: Date.now, resolveTarget })
    await targets.withdrawFailedTarget('stable', release, 'The canary failed.')

    const poll = targets.refreshTarget('stable')
    const start = targets.reapproveTarget('stable')
    resolve(release)

    expect(await poll).toBe(true)
    expect(await start).toEqual({ status: 'ok' })
    expect(resolveTarget).toHaveBeenCalledTimes(1)
    expect(targets.target('stable')).toEqual(release)
    expect(targets.withdrawnTarget('stable')).toBeUndefined()
  })

  it('does not reapprove a descriptor with an incompatible daemon wire range', async () => {
    const release = target('0.4.2')
    const targets = new ChannelTargets({
      now: Date.now,
      resolveTarget: async () => ({ ...release, daemonWire: { min: 999, max: 999 } }),
    })
    await targets.withdrawFailedTarget('stable', release, 'The canary failed.')

    expect(await targets.reapproveTarget('stable')).toMatchObject({ status: 'unavailable' })
    expect(targets.target('stable')).toBeUndefined()
    expect(targets.withdrawnTarget('stable')).toEqual(release)
  })
})

function workspace(
  targets: ChannelTargets,
  ids: readonly string[],
  options: {
    saved?: UpdateRecoverySnapshot
    restoresTargets?: boolean
    exclusiveOperationActive?: () => Promise<boolean>
  } = {},
) {
  const send = vi.fn()
  const writes: UpdateRecoverySnapshot[] = []
  let n = 0
  const updates = new UpdatesService({
    targets,
    machines: async () =>
      ids.map((id) => ({ id, version: '0.4.1', state: 'current', online: true, busy: false })),
    send,
    now: () => 1_000,
    nextGrantId: () => `${ids[0]}-g${++n}`,
    concurrency: 3,
    fleetChannel: () => 'stable',
    recovery: {
      read: () => options.saved,
      write: (snapshot) => {
        writes.push(structuredClone(snapshot()))
      },
    },
    ...(options.restoresTargets ? { restoresTargets: true } : {}),
    ...(options.exclusiveOperationActive
      ? { exclusiveOperationActive: options.exclusiveOperationActive }
      : {}),
  })
  return { updates, send, writes }
}

const rowOf = async (updates: UpdatesService, id: string) =>
  (await updates.fleet()).find((row) => row.id === id)

describe('the process publishes, each workspace follows', () => {
  it('one publication reaches every workspace, and each grants and hears only its own machines', async () => {
    const targets = new ChannelTargets({ now: () => 1_000 })
    const a = workspace(targets, ['a1'])
    const b = workspace(targets, ['b1', 'b2'])

    await targets.setTarget('stable', target('0.4.2'))

    expect(a.updates.target('stable')?.version).toBe('0.4.2')
    expect(b.updates.target('stable')?.version).toBe('0.4.2')
    // Each workspace checkpoints what its machines are planned against, once.
    expect(a.writes.map((w) => w.targets)).toEqual([[['stable', target('0.4.2')]]])
    expect(b.writes.map((w) => w.targets)).toEqual([[['stable', target('0.4.2')]]])

    expect(await a.updates.authorizeMachine(asMachineId('a1'), APPLY)).toEqual({
      result: 'granted',
      version: '0.4.2',
    })
    expect(a.send).toHaveBeenCalledTimes(1)
    expect(a.send.mock.calls[0]?.[0]).toBe('a1')
    expect(b.send).not.toHaveBeenCalled()

    await a.updates.onStatus(asMachineId('a1'), {
      type: 'updateStatus',
      grantId: 'a1-g1',
      targetVersion: '0.4.2',
      version: '0.4.1',
      state: 'downloading',
    })
    expect(await rowOf(a.updates, 'a1')).toMatchObject({ state: 'downloading' })
    // B has no row for A's machine, and its own are untouched.
    expect(await rowOf(b.updates, 'a1')).toBeUndefined()
    expect((await b.updates.fleet()).every((row) => row.state === 'current')).toBe(true)
    // The scheduled refresh is held by the workspace with a grant in flight, whichever it is.
    expect(await a.updates.operationActive('stable')).toBe(true)
    expect(await b.updates.operationActive('stable')).toBe(false)
    expect(await targets.operationActive('stable')).toBe(true)
  })

  it('a new version starts the channel over in every workspace', async () => {
    const targets = new ChannelTargets({ now: () => 1_000 })
    const a = workspace(targets, ['a1'])
    const b = workspace(targets, ['b1'])
    await targets.setTarget('stable', target('0.4.2'))
    await a.updates.authorizeMachine(asMachineId('a1'), APPLY)
    await b.updates.authorizeMachine(asMachineId('b1'), APPLY)
    expect(await targets.operationActive('stable')).toBe(true)

    await targets.setTarget('stable', target('0.4.3'))

    expect(await a.updates.operationActive('stable')).toBe(false)
    expect(await b.updates.operationActive('stable')).toBe(false)
    expect(a.writes.at(-1)?.grants).toEqual([])
    expect(b.writes.at(-1)?.grants).toEqual([])
    expect(await b.updates.authorizeMachine(asMachineId('b1'), APPLY)).toEqual({
      result: 'granted',
      version: '0.4.3',
    })
  })

  it('a withdrawal ends the in-flight rows of every workspace', async () => {
    const targets = new ChannelTargets({ now: () => 1_000 })
    const a = workspace(targets, ['a1'])
    const b = workspace(targets, ['b1'])
    await targets.setTarget('stable', target('0.4.2'))
    await a.updates.authorizeMachine(asMachineId('a1'), APPLY)
    await b.updates.authorizeMachine(asMachineId('b1'), APPLY)

    await targets.setTargetUnavailable('stable', 'The release was pulled.')

    for (const [updates, id] of [
      [a.updates, 'a1'],
      [b.updates, 'b1'],
    ] as const) {
      expect(await rowOf(updates, id)).toMatchObject({
        state: 'stuck',
        detail: 'update-withdrawn: The release was pulled.',
      })
    }
  })

  it('an unloaded workspace stops following', async () => {
    const targets = new ChannelTargets({ now: () => 1_000 })
    const a = workspace(targets, ['a1'])
    const b = workspace(targets, ['b1'])
    await targets.setTarget('stable', target('0.4.2'))
    await b.updates.authorizeMachine(asMachineId('b1'), APPLY)
    const written = b.writes.length

    b.updates.dispose()
    await targets.setTarget('stable', target('0.4.3'))

    expect(b.writes).toHaveLength(written)
    expect(a.writes.at(-1)?.targets).toEqual([['stable', target('0.4.3')]])
    // Its grant no longer holds the process's refresh.
    expect(await targets.operationActive('stable')).toBe(false)
  })

  it('a publication waits while an exclusive operation of any workspace runs', async () => {
    const targets = new ChannelTargets({ now: () => 1_000 })
    let running = false
    workspace(targets, ['a1'])
    workspace(targets, ['b1'], { exclusiveOperationActive: async () => running })
    await targets.setTargetFromProducer('stable', target('0.4.2'))

    running = true
    await targets.setTargetFromProducer('stable', target('0.4.3'))
    expect(targets.target('stable')?.version).toBe('0.4.2')
    expect(targets.nextTarget('stable')?.version).toBe('0.4.3')

    running = false
    expect(await targets.publishNextTargets()).toEqual(['stable'])
    expect(targets.target('stable')?.version).toBe('0.4.3')
  })

  it('a newer publication after settlement replaces an older queued release', async () => {
    const targets = new ChannelTargets({ now: Date.now })
    let running = false
    workspace(targets, ['a1'], { exclusiveOperationActive: async () => running })
    await targets.setTargetFromProducer('stable', target('0.4.2'))
    running = true
    await targets.setTargetFromProducer('stable', target('0.4.3'))
    running = false
    await targets.setTargetFromProducer('stable', target('0.4.4'))

    expect(await targets.publishNextTargets()).toEqual([])
    expect(targets.target('stable')?.version).toBe('0.4.4')
  })
})

/** A checkpoint planned against `planned`: one machine downloading it under a pending grant. */
function checkpoint(planned: UpdateTarget): UpdateRecoverySnapshot {
  return {
    format: 1,
    lastGrantAuthority: 0,
    targets: [['stable', planned]],
    withdrawnTargets: [],
    machines: [
      [
        'b1',
        {
          channel: 'stable',
          state: 'downloading',
          version: '0.4.1',
          grantId: 'old-grant',
          targetVersion: planned.version,
        },
      ],
    ],
    grants: [
      [
        'b1',
        {
          targetFingerprint: updateFingerprint(planned),
          channel: 'stable',
          grantId: 'old-grant',
          issuedAt: 1,
        },
      ],
    ],
    retiredGrants: [],
    rollouts: [],
  }
}

describe('the process’s targets and a workspace’s checkpoint', () => {
  it('only the installation’s checkpoint seeds the process, and never over a known channel', () => {
    const hosted = new ChannelTargets({ now: () => 1_000 })
    workspace(hosted, ['b1'], { saved: checkpoint(target('0.4.1')) })
    expect(hosted.target('stable')).toBeUndefined()

    const installed = new ChannelTargets({ now: () => 1_000 })
    workspace(installed, ['b1'], { saved: checkpoint(target('0.4.1')), restoresTargets: true })
    expect(installed.target('stable')?.version).toBe('0.4.1')
    workspace(installed, ['c1'], { saved: checkpoint(target('0.4.0')), restoresTargets: true })
    expect(installed.target('stable')?.version).toBe('0.4.1')
  })

  it('a workspace loading after the target moved on resets its older plan, in one write', async () => {
    const targets = new ChannelTargets({ now: () => 1_000 })
    await targets.setTarget('stable', target('0.4.3'))
    const b = workspace(targets, ['b1'], { saved: checkpoint(target('0.4.2')) })
    expect(await b.updates.operationActive('stable')).toBe(true)

    await b.updates.followProcessTargets()

    expect(b.writes).toHaveLength(1)
    expect(b.writes[0]).toMatchObject({
      targets: [['stable', target('0.4.3')]],
      machines: [],
      grants: [],
    })
    expect(await b.updates.operationActive('stable')).toBe(false)
    // It never hands out the version its checkpoint remembered.
    expect(await b.updates.authorizeMachine(asMachineId('b1'), APPLY)).toEqual({
      result: 'granted',
      version: '0.4.3',
    })
    expect(b.send.mock.calls[0]?.[1].target.version).toBe('0.4.3')
    // Once, at the load.
    const written = b.writes.length
    await b.updates.followProcessTargets()
    expect(b.writes).toHaveLength(written)
  })

  it('a checkpoint planned against the process’s own target is left as it is', async () => {
    const targets = new ChannelTargets({ now: () => 1_000 })
    await targets.setTarget('stable', target('0.4.2'))
    const b = workspace(targets, ['b1'], { saved: checkpoint(target('0.4.2')) })

    await b.updates.followProcessTargets()

    expect(b.writes).toHaveLength(0)
    expect(await b.updates.operationActive('stable')).toBe(true)
  })

  it('a new descriptor of the same version keeps the rows and checkpoints once', async () => {
    const targets = new ChannelTargets({ now: () => 1_000 })
    await targets.setTarget('stable', target('0.4.2', 'https://feed.example/b'))
    const b = workspace(targets, ['b1'], { saved: checkpoint(target('0.4.2')) })

    await b.updates.followProcessTargets()

    expect(b.writes).toHaveLength(1)
    expect(b.writes[0]?.targets).toEqual([['stable', target('0.4.2', 'https://feed.example/b')]])
    expect(b.writes[0]?.machines.map(([id]) => id)).toEqual(['b1'])
  })

  it('a channel the process has not resolved yet keeps the rows until its first resolve', async () => {
    const targets = new ChannelTargets({ now: () => 1_000 })
    const b = workspace(targets, ['b1'], { saved: checkpoint(target('0.4.2')) })

    await b.updates.followProcessTargets()
    expect(b.writes).toHaveLength(0)
    // Nothing is offered meanwhile: the old version is not handed out.
    expect(await b.updates.authorizeMachine(asMachineId('b1'), APPLY)).toMatchObject({
      result: 'no-target',
    })

    await targets.setTarget('stable', target('0.4.3'))
    expect(b.writes.at(-1)).toMatchObject({ machines: [], grants: [] })
  })
})
