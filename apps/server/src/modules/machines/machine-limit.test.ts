/**
 * A PLAN'S MACHINE LIMIT (POD-8439).
 *
 * Live machines (neither revoked nor superseded) are counted, whatever their pairing mode.
 * Every mint path refuses a code when the plan's machines are in use: a plain code (the fleet's
 * `pairingCode` and the join command, which embeds one), a replacement code for a revoked
 * machine, and the desktop app's automatic registration. The enrolment compares again inside
 * its transaction, so a code minted while there was room is refused once the room is gone.
 *
 * Runs on both engines (the store's engine switch, POD-6980).
 */
import { asMachineId, firstAdminMemberId, type MachineId } from '@podium/model'
import { mintSigningKeyPair, publicKeyWire } from '@podium/runtime/signing'
import { afterEach, describe, expect, test } from 'vitest'
import { PairingManager } from '../../hub/pairing'
import { composeLedger } from '../../ledger-composition'
import { asSystemWrite } from '../../plain-command-scope'
import { LimitsUnavailable, PlanLimitReached } from '../../plan-limits'
import type { WorkspaceLimits } from '../../plugins'
import type { SessionStore } from '../../store'
import { changeLogCommit } from '../../store/change-log-commit'
import { memberFacts } from '../../store/fixtures/test-support'
import { settleLocalRefresh } from '../../test-support/local-refresh'
import { openTestStore } from '../../test-support/open-test-store'
import { MachinesService } from './service'

const INSTALLATION = 'installation-machine-limit'
const ADMIN = firstAdminMemberId()

const disposed: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of disposed.splice(0).reverse()) await dispose()
})

let serial = 0
const newMachineId = () => asMachineId(`limited-machine-${++serial}`)

/** A machines service whose plan answers `limits()`, with a store that commits machine records. */
async function world(limits: () => Promise<WorkspaceLimits | null>) {
  const store: SessionStore = await openTestStore(':memory:')
  await store.attachChangeLog()
  const { writes } = composeLedger(store, {
    effectExecutors: { get: () => undefined },
    now: Date.now,
  })
  const commit = changeLogCommit(writes.system('machines.records'))
  store.grants.machineRecordWrites.compare = async (write) =>
    await asSystemWrite(() => commit(write))
  if (!(await store.users.get(ADMIN)))
    await memberFacts(store).create(
      {
        id: ADMIN,
        displayName: 'Pairer',
        role: 'admin',
        createdAt: new Date().toISOString(),
        disabledAt: null,
      },
      'hash',
    )
  const pairing = new PairingManager({ store, installationId: INSTALLATION })
  const svc = new MachinesService({
    instanceId: 'machine-limit',
    installationId: INSTALLATION,
    store,
    hostMachine: store.hostMachine ? { id: store.hostMachine.id } : null,
    pairing,
    workspaceLimits: limits,
  })
  disposed.push(async () => {
    svc.dispose()
    await store.close()
  })
  /** Pair a new machine with a fresh plain code. */
  const pair = async (grant: { podiumManaged?: boolean } = {}, id: MachineId = newMachineId()) =>
    await svc.authenticateDaemon(
      frame(await svc.mintPairingCode({ ownerUserId: ADMIN, ...grant }), id),
    )
  return { store, svc, pairing, pair }
}

function frame(code: string, machineId: MachineId) {
  return {
    type: 'pair' as const,
    publicKey: publicKeyWire(mintSigningKeyPair()),
    code,
    machineId,
    hostname: `${machineId}.limit`,
  }
}

async function refusedWith(run: () => Promise<unknown>): Promise<unknown> {
  return await run().then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
}

describe('a plan machine limit', () => {
  test('every mint path refuses a code once the plan machines are in use', async () => {
    let limits: WorkspaceLimits | null = null
    const { store, svc, pair } = await world(async () => limits)
    const allowed = (await store.machines.liveCount()) + 1
    limits = { machines: allowed, upgradeUrl: 'https://plans.example/upgrade' }
    // A machine paired, then revoked: its place is free again.
    const retired = newMachineId()
    expect(await pair({}, retired)).toMatchObject({ ok: true })
    await svc.revokeMachine(retired)
    await settleLocalRefresh(store)
    expect(await pair()).toMatchObject({ ok: true })
    expect(await store.machines.liveCount()).toBe(allowed)

    const refusals = [
      // The fleet's `pairingCode` and the join command, which embeds a plain code.
      await refusedWith(() => svc.mintPairingCode({ ownerUserId: ADMIN })),
      // A replacement code makes the revoked machine live again.
      await refusedWith(() =>
        svc.mintReplacementPairingCode(retired, { ownerUserId: ADMIN }, true),
      ),
      // The desktop app's automatic registration of its own machine.
      await refusedWith(() =>
        svc.mintClientRegistrationCode(
          { machineId: newMachineId(), publicKey: publicKeyWire(mintSigningKeyPair()) },
          ADMIN,
        ),
      ),
    ]
    for (const refusal of refusals) {
      expect(refusal).toBeInstanceOf(PlanLimitReached)
      expect((refusal as PlanLimitReached).body()).toEqual({
        code: 'plan_limit_reached',
        limit: 'machines',
        allowed,
        current: allowed,
        upgradeUrl: 'https://plans.example/upgrade',
      })
      expect((refusal as PlanLimitReached).message).toBe(
        `This workspace's plan allows ${allowed} ${allowed === 1 ? 'machine' : 'machines'}.`,
      )
    }
  })

  test('a code minted while there was room is refused at enrolment once the room is gone', async () => {
    let limits: WorkspaceLimits | null = null
    const { store, svc } = await world(async () => limits)
    const allowed = (await store.machines.liveCount()) + 1
    limits = { machines: allowed }
    // Both codes are minted while one place is free.
    const first = await svc.mintPairingCode({ ownerUserId: ADMIN })
    const second = await svc.mintPairingCode({ ownerUserId: ADMIN })
    expect(await svc.authenticateDaemon(frame(first, newMachineId()))).toMatchObject({ ok: true })
    const late = newMachineId()
    const refused = await svc.authenticateDaemon(frame(second, late))
    const message = `This workspace's plan allows ${allowed} ${allowed === 1 ? 'machine' : 'machines'}.`
    expect(refused).toEqual({ ok: false, reason: message, peerMessage: message })
    expect(await store.machines.getMachine(late)).toBeUndefined()
    expect(await store.machines.liveCount()).toBe(allowed)
  })

  test('re-pairing a revoked machine over its own identity is allowed while there is room', async () => {
    let limits: WorkspaceLimits | null = null
    const { store, svc, pair } = await world(async () => limits)
    const allowed = (await store.machines.liveCount()) + 1
    limits = { machines: allowed }
    const id = newMachineId()
    expect(await pair({}, id)).toMatchObject({ ok: true })
    await svc.revokeMachine(id)
    await settleLocalRefresh(store)
    const code = await svc.mintReplacementPairingCode(id, { ownerUserId: ADMIN }, true)
    expect(await svc.authenticateDaemon(frame(code, id))).toMatchObject({ ok: true })
    expect((await store.machines.getMachine(id))?.revokedAt).toBeFalsy()
    expect(await store.machines.liveCount()).toBe(allowed)
  })

  test('machines paired with and without podiumManaged both count', async () => {
    let limits: WorkspaceLimits | null = null
    const { store, svc, pair } = await world(async () => limits)
    const base = await store.machines.liveCount()
    limits = { machines: base + 2 }
    const managed = newMachineId()
    const shared = newMachineId()
    expect(await pair({ podiumManaged: true }, managed)).toMatchObject({ ok: true })
    expect(await pair({ podiumManaged: false }, shared)).toMatchObject({ ok: true })
    expect((await store.machines.getMachine(managed))?.podiumManaged).toBe(true)
    expect((await store.machines.getMachine(shared))?.podiumManaged).toBe(false)
    const refusal = await refusedWith(() => svc.mintPairingCode({ ownerUserId: ADMIN }))
    expect(refusal).toBeInstanceOf(PlanLimitReached)
    expect((refusal as PlanLimitReached).current).toBe(base + 2)
  })

  test('limits that cannot be read refuse a code and a pairing with limits_unavailable', async () => {
    let failing = false
    const { pairing, svc } = await world(async () => {
      if (failing) throw new LimitsUnavailable()
      return null
    })
    const code = await svc.mintPairingCode({ ownerUserId: ADMIN })
    failing = true
    expect(await refusedWith(() => svc.mintPairingCode({ ownerUserId: ADMIN }))).toBeInstanceOf(
      LimitsUnavailable,
    )
    const refused = await svc.authenticateDaemon(frame(code, newMachineId()))
    expect(refused).toMatchObject({ ok: false, peerMessage: new LimitsUnavailable().message })
    // Refused before the code was used: it pairs once the limits answer again.
    expect(await pairing.peek(code)).toBeDefined()
    failing = false
    expect(await svc.authenticateDaemon(frame(code, newMachineId()))).toMatchObject({ ok: true })
  })

  test('without limits every code is minted and every machine enrols', async () => {
    const { store, pair } = await world(async () => null)
    const base = await store.machines.liveCount()
    for (let i = 0; i < 3; i++) expect(await pair()).toMatchObject({ ok: true })
    expect(await store.machines.liveCount()).toBe(base + 3)
  })
})
