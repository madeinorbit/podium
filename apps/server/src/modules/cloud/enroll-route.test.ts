/**
 * A CLOUD MACHINE'S ENROLLMENT (POD-9344; design record docs/design/cloud-machines.md 5.1 and
 * 9.2): `POST /internal/cloud-machines/enroll` on a Hono app over a real store, and the pair and
 * hello that follow on the real machines service. The code turns the one pending row into a
 * machine with the one key; every other use of it, and every other way in, is refused.
 */

import { asMachineId, asUserId, type MachineId, type WorkspaceId } from '@podium/model'
import { decodeJoin } from '@podium/runtime/join'
import { mintSigningKeyPair, publicKeyWire } from '@podium/runtime/signing'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import { PairingManager } from '../../hub/pairing'
import type { SessionStore } from '../../store'
import { memberFacts } from '../../store/fixtures/test-support'
import { openWorkspaceStores } from '../../test-support/workspace-stores'
import { MachinesService } from '../machines/service'
import { CLOUD_ENROLL_PATH, registerCloudEnrollRoute } from './enroll-route'

const ALICE = asUserId('mem_1AAAAAAAAAAAAAAAAAAAAAAAAAA')
const AT = '2026-12-28T10:00:00.000Z'
const INSTALLATION = 'installation-cloud'

const open: { close(): Promise<void> }[] = []
afterEach(async () => {
  for (const each of open.splice(0)) await each.close()
})

const newKey = () => publicKeyWire(mintSigningKeyPair())

async function pendingMachine(store: SessionStore, id: string): Promise<MachineId> {
  const machineId = asMachineId(id)
  await store.machines.enrollMachine({
    id: machineId,
    name: 'Cloud sandbox',
    hostname: '',
    tokenHash: '',
    credentialKind: 'pending',
    ownerUserId: ALICE,
    podiumManaged: true,
    assignment: { server: false, agentExecution: true },
    assignmentEvidence: { version: 1, source: 'cloud-create', requestId: id },
  })
  await store.cloudMachines.insert({
    machineId,
    madeForIssueId: null,
    purpose: 'sandbox',
    provider: null,
    size: 'small',
    createdByUserId: ALICE,
    createdAt: AT,
  })
  await store.cloudMachines.setRuntimeRef(machineId, `rt-${id}`, 'cloudkin')
  return machineId
}

async function fixture(
  options: {
    namesWorkspace?: boolean
    machineLimit?: number
    daemon?: { version: string; installerUrl: string }
  } = {},
) {
  const [store] = await openWorkspaceStores(['ws_cloud_enroll'], { path: ':memory:' })
  await memberFacts(store).create(
    { id: ALICE, displayName: 'Alice', role: 'member', createdAt: AT, disabledAt: null },
    'unused',
  )
  const pairing = new PairingManager({ store, installationId: INSTALLATION })
  const machines = new MachinesService({
    instanceId: 'test',
    installationId: INSTALLATION,
    store,
    hostMachine: { id: store.hostMachine!.id },
    pairing,
    ...(options.machineLimit === undefined
      ? {}
      : { workspaceLimits: async () => ({ machines: options.machineLimit as number }) }),
  })
  open.push({
    close: async () => {
      machines.dispose()
      await store.close()
    },
  })
  const app = new Hono()
  registerCloudEnrollRoute(app, {
    tokens: ['callback-token'],
    admitted: async (id: WorkspaceId) => id === store.workspaceId,
    withPairing: async (_id, body) => await body(store, pairing),
    publicUrl: () => 'https://podium.example.com',
    namesWorkspace: options.namesWorkspace ?? true,
    ...(options.daemon === undefined ? {} : { daemon: options.daemon }),
  })
  const post = async (body: unknown, token = 'callback-token') =>
    await app.request(CLOUD_ENROLL_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    })
  const enroll = async (id: string, machinePublicKey: string) => {
    const answer = await post({
      workspaceId: store.workspaceId,
      runtimeRef: `rt-${id}`,
      machinePublicKey,
    })
    expect(answer.status).toBe(200)
    return decodeJoin(((await answer.json()) as { join: string }).join)
  }
  const pair = async (code: string, machineId: string, publicKey: string) =>
    await machines.authenticateDaemon({
      type: 'pair',
      code,
      machineId: asMachineId(machineId),
      publicKey,
      hostname: 'sandbox-host',
      name: 'a name the daemon made up',
    })
  return { store, pairing, machines, post, enroll, pair }
}

describe('the cloud enroll route', () => {
  it('turns the pending row into a machine with the key the control plane read', async () => {
    // The plan has room for one machine, and the pending row is it: the pair does not count again.
    const { store, enroll, pair } = await fixture({ machineLimit: 1 })
    const machineId = await pendingMachine(store, 'cloud-1')
    const key = newKey()

    const join = await enroll('cloud-1', key)
    expect(join).toEqual({
      v: 1,
      serverUrl: 'wss://podium.example.com',
      pairCode: join.pairCode,
      workspaceId: store.workspaceId,
      podiumManaged: true,
      name: 'Cloud sandbox',
      machineId,
    })

    expect(await pair(join.pairCode, 'cloud-1', key)).toMatchObject({
      ok: true,
      machineId,
      name: 'Cloud sandbox',
      enrolledPublicKey: key,
    })
    expect(await store.machines.getMachine(machineId)).toMatchObject({
      name: 'Cloud sandbox',
      hostname: 'sandbox-host',
      serviceAssignment: { server: false, agentExecution: true },
    })
    expect(await store.machines.credentialIncarnation(machineId)).toBe(key)
    expect(await store.machines.custodian(machineId)).toBe(ALICE)
    // Enrolled: neither the code nor another ask works again.
    expect(await pair(join.pairCode, 'cloud-1', key)).toMatchObject({ ok: false })
  })

  it('binds the code to the pending id and the key, and refuses every other pair over the row', async () => {
    const { store, pairing, machines, enroll, pair } = await fixture()
    const machineId = await pendingMachine(store, 'cloud-1')
    const key = newKey()
    const { pairCode } = await enroll('cloud-1', key)

    // Another key, or another id: the code is not spent by either.
    expect(await pair(pairCode, 'cloud-1', newKey())).toMatchObject({ ok: false })
    expect(await pair(pairCode, 'some-laptop', key)).toMatchObject({ ok: false })
    // An ordinary code of the same member says nothing about a pending row.
    const ordinary = await pairing.mint({ ownerUserId: ALICE })
    expect(await pair(ordinary, 'cloud-1', key)).toEqual({
      ok: false,
      reason: 'machine id already registered',
    })
    // A hello has no credential to match.
    expect(
      await machines.authenticateDaemon({ type: 'hello', machineId, token: '', hostname: 'x' }),
    ).toMatchObject({ ok: false })
    expect(await store.machines.awaitsEnrollment(machineId)).toBe(true)

    expect(await pair(pairCode, 'cloud-1', key)).toMatchObject({ ok: true })
  })

  it('names the daemon this server serves, and none where it serves none', async () => {
    const daemon = {
      version: '0.5.0-hosted.7',
      installerUrl: 'https://podium.example.com/updates/daemon/install.sh',
    }
    for (const [options, expected] of [
      [{ daemon }, { join: expect.any(String), daemon }],
      [{}, { join: expect.any(String) }],
    ] as const) {
      const { store, post } = await fixture(options)
      await pendingMachine(store, 'cloud-version')
      const answer = await post({
        workspaceId: store.workspaceId,
        runtimeRef: 'rt-cloud-version',
        machinePublicKey: newKey(),
      })
      expect(await answer.json()).toEqual(expected)
    }
  })

  it('keeps only the newest code of a machine', async () => {
    const { store, enroll, pair } = await fixture()
    await pendingMachine(store, 'cloud-1')
    await pendingMachine(store, 'cloud-2')
    const key = newKey()
    const first = await enroll('cloud-1', key)
    const other = await enroll('cloud-2', key)
    const second = await enroll('cloud-1', key)

    expect(await pair(first.pairCode, 'cloud-1', key)).toEqual({
      ok: false,
      reason: 'machine id already registered',
    })
    expect(await pair(second.pairCode, 'cloud-1', key)).toMatchObject({ ok: true })
    expect(await pair(other.pairCode, 'cloud-2', key)).toMatchObject({ ok: true })
  })

  it('answers 404 and nothing more to anything it does not enroll', async () => {
    const { store, post, enroll, pair } = await fixture()
    const enrolled = await pendingMachine(store, 'cloud-1')
    const deleted = await pendingMachine(store, 'cloud-2')
    await pendingMachine(store, 'cloud-3')
    const key = newKey()
    await pair((await enroll('cloud-1', key)).pairCode, 'cloud-1', key)
    expect(await store.machines.awaitsEnrollment(enrolled)).toBe(false)
    await store.cloudMachines.setDesired(deleted, 'deleted', 1)

    const ask = { workspaceId: store.workspaceId, runtimeRef: 'rt-cloud-3', machinePublicKey: key }
    for (const [what, answer] of [
      ['a wrong token', await post(ask, 'another-token')],
      ['an unknown workspace', await post({ ...ask, workspaceId: 'ws_other' })],
      ['an unknown runtime', await post({ ...ask, runtimeRef: 'rt-none' })],
      ['a key in the wrong form', await post({ ...ask, machinePublicKey: 'ed25519:short' })],
      ['an enrolled machine', await post({ ...ask, runtimeRef: 'rt-cloud-1' })],
      ['a deleted machine', await post({ ...ask, runtimeRef: 'rt-cloud-2' })],
    ] as const) {
      expect(answer.status, what).toBe(404)
      expect(await answer.json(), what).toEqual({})
    }
    expect((await post(ask)).status).toBe(200)
  })

  it('answers 429 once the owner used up the minute, and names no workspace when self-hosted', async () => {
    const { store, post, enroll } = await fixture({ namesWorkspace: false })
    await pendingMachine(store, 'cloud-1')
    const key = newKey()
    expect(await enroll('cloud-1', key)).not.toHaveProperty('workspaceId')
    for (let mint = 1; mint < 5; mint += 1) await enroll('cloud-1', key)

    const answer = await post({
      workspaceId: store.workspaceId,
      runtimeRef: 'rt-cloud-1',
      machinePublicKey: key,
    })
    expect(answer.status).toBe(429)
    expect(await answer.json()).toEqual({})
  })
})
