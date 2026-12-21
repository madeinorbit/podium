/**
 * SOFTWARE UPDATE AND SERVER MOVE AS EFFECT RECORDS (ADR 12 D5 E3, POD-6358).
 *
 * The two kinds as the composed server registers them (`relay.ts`): who may ask,
 * what a record names, and that an update record waits for the server's ports
 * and then answers the old route's precondition as its own status.
 */

import { asMachineId, asMutationId, asUserId, mintDeviceId } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import { systemPrincipal, userCommandPrincipal } from '../../command-principal'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { settledEffects } from '../../test-support/effects'
import { requestPartsOf, selfHostedRolloutOf } from '../../test-support/request-parts'
import { SERVED_EFFECT_KINDS } from '../effects/published-input'
import { SERVER_MOVE_EFFECT_KIND } from '../fleet/server-move-effect'
import { disposeOracles, makeOracle, type Oracle } from '../sessions/oracle-support'
import { appliedReply, envelope, submit } from '../sync-write/outbox-test-support'
import { ChannelTargets } from '../updates/channel-targets'
import { updateStartPortsOf } from '../updates/trpc'
import { UPDATE_EFFECT_KIND, updateEffectTarget } from '../updates/update-effect'
import { operationIdForEffect } from './effects'

afterEach(() => disposeOracles())

const OTHER = asMachineId('other-box')

async function oracle(channelTargets?: ChannelTargets): Promise<Oracle> {
  return await makeOracle({
    offlineMachines: [{ id: OTHER, name: 'Other box' }],
    ...(channelTargets ? { channelTargets } : {}),
  })
}

const updateCreate = (o: Oracle, id: string, target = o.store.hostMachine!.id) =>
  envelope(
    'effects.create',
    { id, kind: UPDATE_EFFECT_KIND, target: updateEffectTarget(target), input: {} },
    `m-${crypto.randomUUID()}`,
  )

const moveCreate = (id: string) =>
  envelope(
    'effects.create',
    {
      id,
      kind: SERVER_MOVE_EFFECT_KIND,
      target: { kind: 'machine', id: OTHER },
      input: {
        targetMachineId: OTHER,
        publicUrl: 'https://podium.example.test',
        bindHost: '0.0.0.0',
        confirmation: 'TRANSFER SERVER',
      },
    },
    `m-${crypto.randomUUID()}`,
  )

async function submitAs(
  o: Oracle,
  env: ReturnType<typeof envelope>,
  principal: Parameters<Oracle['reg']['services']['syncWrite']['submitDetailed']>[1],
) {
  return (await o.reg.services.syncWrite.submitDetailed(env, principal, 'trpc')).reply
}

describe('the composed server registers both kinds', () => {
  it('serves server.update and server.move', async () => {
    const o = await oracle()
    const kinds = o.reg.live.effects?.executors.kinds() ?? []
    expect(kinds).toContain(UPDATE_EFFECT_KIND)
    expect(kinds).toContain(SERVER_MOVE_EFFECT_KIND)
  })

  it('serves exactly the kinds the Sync process digests (POD-7766)', async () => {
    const o = await oracle()
    const kinds = o.reg.live.effects?.executors.kinds() ?? []
    expect([...new Set(kinds)].sort()).toEqual([...SERVED_EFFECT_KINDS].sort())
  })
})

describe('who may ask', () => {
  it('a server move needs an administrator who may manage the destination', async () => {
    const o = await oracle()
    const member = userCommandPrincipal(
      SELF_HOSTED_WORKSPACE_ID,
      asUserId('usr_member_6358'),
      'member',
    )
    const refused = await submitAs(o, moveCreate(mintDeviceId('eff_')), member)
    expect(refused.outcome).toBe('rejected')
    const system = await submitAs(
      o,
      moveCreate(mintDeviceId('eff_')),
      systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'test'),
    )
    expect(system.outcome).toBe('rejected')
  })

  it('a server move must name its destination as its target', async () => {
    const o = await oracle()
    const env = moveCreate(mintDeviceId('eff_'))
    const input = env.input as { target: { kind: string; id: string } }
    input.target = { kind: 'machine', id: o.store.hostMachine!.id }
    const reply = await submit(o, env)
    expect(reply.outcome === 'rejected' && reply.refusal.kind).toBe('invalid')
  })

  it('an update is an admin’s: a member and the system are refused, and it targets this server', async () => {
    const o = await oracle()
    const member = userCommandPrincipal(
      SELF_HOSTED_WORKSPACE_ID,
      asUserId('usr_member_6358'),
      'member',
    )
    const byMember = await submitAs(o, updateCreate(o, mintDeviceId('eff_')), member)
    expect(byMember.outcome).toBe('rejected')
    const system = await submitAs(
      o,
      updateCreate(o, mintDeviceId('eff_')),
      systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'test'),
    )
    expect(system.outcome).toBe('rejected')
    const elsewhere = await submit(o, updateCreate(o, mintDeviceId('eff_'), OTHER))
    expect(elsewhere.outcome === 'rejected' && elsewhere.refusal.kind).toBe('invalid')
  })
})

describe('an update record', () => {
  it('waits pending for the server’s ports, then fails with the old route’s sentence when nothing is published', async () => {
    // A direct publisher with no target exercises the publication precondition.
    // The default registry resolves a feed, which fixtures deliberately disable.
    const o = await oracle(new ChannelTargets({ now: Date.now }))
    const effects = o.reg.live.updateEffects
    if (effects === undefined) throw new Error('no update effects on the composed server')
    const id = mintDeviceId('eff_')
    appliedReply(await submit(o, updateCreate(o, id)))
    await settledEffects(o.store, o.reg.live.effects?.runner)
    // No ports yet (the server binds them at boot): it stays pending, unclaimed.
    expect((await o.store.effects.get(id))?.status).toBe('pending')
    expect((await o.store.effects.get(id))?.attempts).toBe(0)

    effects.bindPorts(
      updateStartPortsOf({
        ...requestPartsOf(o.reg),
        ...selfHostedRolloutOf(o.reg),
        capability: { role: 'admin' },
        principal: userCommandPrincipal(
          SELF_HOSTED_WORKSPACE_ID,
          asUserId('usr_admin_6358'),
          'admin',
        ),
        serverPlacement: { kind: 'fleet', machineId: o.store.hostMachine!.id },
      } as unknown as Parameters<typeof updateStartPortsOf>[0]),
    )
    for (let i = 0; i < 100 && (await o.store.effects.get(id))?.status === 'pending'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    await settledEffects(o.store, o.reg.live.effects?.runner)
    const row = await o.store.effects.get(id)
    expect(row?.status).toBe('failed')
    expect(row?.error?.code).toBe('precondition')
    expect(row?.error?.message).toMatch(/published/)
    expect(await o.reg.live.operations.engine.get(operationIdForEffect(id))).toBeUndefined()
  })
})

describe('a mutation id is the record’s, not the operation’s', () => {
  it('a replayed create is the same record and never a second operation', async () => {
    const o = await oracle()
    const id = mintDeviceId('eff_')
    const env = { ...updateCreate(o, id), mutationId: asMutationId(`m-${id}`) }
    appliedReply(await submit(o, env))
    expect(appliedReply(await submit(o, env)).replayed).toBe(true)
  })
})

describe('the old routes answer through the records', () => {
  it('machines.moveServer starts a server.move record and answers its operation', async () => {
    const o = await oracle()
    const answer = await o.call.machines.moveServer({
      targetMachineId: OTHER,
      publicUrl: 'https://podium.example.test',
      bindHost: '0.0.0.0',
      confirmation: 'TRANSFER SERVER',
    })
    expect(answer.started).toBe(true)
    const operationId = answer.started ? answer.operationId : ''
    expect(operationId).toMatch(/^op_eff_/)
    const record = await o.store.effects.get(operationId.replace(/^op_/, ''))
    expect(record).toMatchObject({
      kind: SERVER_MOVE_EFFECT_KIND,
      target: { kind: 'machine', id: OTHER },
      result: { operationId },
    })
    expect((await o.reg.live.operations.engine.get(operationId))?.kind).toBe('server-move')
    // The started operation's drive reports progress asynchronously; stop the engine and
    // let its queued work quiesce before the fixture closes the store.
    o.reg.live.operations.engine.stop()
    await o.reg.live.operations.engine.whenSettled(operationId)
  })
})
