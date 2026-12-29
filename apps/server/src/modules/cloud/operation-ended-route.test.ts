/**
 * THE CONTROL PLANE'S END REPORT (POD-8516; design record docs/design/cloud-machines.md 5.5, 9.2):
 * `POST /internal/cloud-machines/operation-ended` on a Hono app over a real store. Only the report
 * of the operation the row waits for writes; a stale report and a repeat answer 204 and change
 * nothing; a wrong token, an unknown workspace and an unknown runtime answer 404 `{}`.
 */

import {
  asMachineId,
  asUserId,
  asWorkspaceId,
  type MachineId,
  type WorkspaceId,
} from '@podium/model'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../../store'
import { openWorkspaceStores } from '../../test-support/workspace-stores'
import {
  cloudCallbackTokens,
  OPERATION_ENDED_PATH,
  type OperationEndedReport,
  registerOperationEndedRoute,
} from './operation-ended-route'

const ALICE = asUserId('usr_alice_report')
const AT = '2026-12-14T10:00:00.000Z'
const LATER = Date.parse('2026-12-14T10:03:00.000Z')
const TOKENS = ['old-token', 'new-token']

const open: SessionStore[] = []
afterEach(async () => {
  await open[0]?.close()
  open.length = 0
})

/** A cloud machine waiting for operation `op-1` (a create) on runtime `rt-1`. */
async function waiting(store: SessionStore, id = 'cloud-1'): Promise<MachineId> {
  const machineId = asMachineId(id)
  await store.machines.enrollMachine({
    id: machineId,
    name: id,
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
    purpose: 'machine',
    provider: null,
    size: 'small',
    createdByUserId: ALICE,
    createdAt: AT,
  })
  await store.cloudMachines.setRuntimeRef(machineId, 'rt-1')
  await store.cloudMachines.setOperation(machineId, 1, { ref: 'op-1', kind: 'create' })
  return machineId
}

async function fixture() {
  const [store] = await openWorkspaceStores(['ws_cloud_report'], { path: ':memory:' })
  open.push(store)
  const suspended = asWorkspaceId('ws_cloud_suspended')
  const app = new Hono()
  registerOperationEndedRoute(app, {
    tokens: TOKENS,
    admission: async (id: WorkspaceId) =>
      id === store.workspaceId ? true : id === suspended ? 'suspended' : 'unknown',
    withStore: async (_id, body) => await body(store),
    now: () => LATER,
  })
  const post = async (body: unknown, token: string | null = 'new-token') =>
    await app.request(OPERATION_ENDED_PATH, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(body),
    })
  const report = (patch: Partial<OperationEndedReport> = {}): OperationEndedReport => ({
    workspaceId: store.workspaceId,
    runtimeRef: 'rt-1',
    operationId: 'op-1',
    kind: 'create',
    status: 'succeeded',
    state: 'awake',
    failure: null,
    ...patch,
  })
  return { store, post, report, suspended }
}

describe('the operation-ended route', () => {
  it("writes the state of the operation the row waits for, with either rotation's token", async () => {
    const { store, post, report } = await fixture()
    const machineId = await waiting(store)

    const answer = await post(report(), 'old-token')
    expect(answer.status).toBe(204)
    expect(await store.cloudMachines.get(machineId)).toMatchObject({
      powerObserved: 'awake',
      observedAt: new Date(LATER).toISOString(),
      failureCode: null,
    })
  })

  it('answers 204 to a repeat and to a stale report, and changes nothing', async () => {
    const { store, post, report } = await fixture()
    const machineId = await waiting(store)
    expect((await post(report())).status).toBe(204)
    const after = await store.cloudMachines.get(machineId)

    expect((await post(report())).status).toBe(204)
    expect(await store.cloudMachines.get(machineId)).toEqual(after)

    // The operation of an older generation: the row waits for another.
    expect(
      (await post(report({ operationId: 'op-0', state: 'asleep', kind: 'sleep' }))).status,
    ).toBe(204)
    expect(await store.cloudMachines.get(machineId)).toEqual(after)
  })

  it('a failed operation fails the machine with its reason', async () => {
    const { store, post, report } = await fixture()
    const machineId = await waiting(store)
    const answer = await post(
      report({
        status: 'failed',
        state: 'failed',
        failure: { code: 'capacity', message: 'No capacity in this region.' },
      }),
    )
    expect(answer.status).toBe(204)
    expect(await store.cloudMachines.get(machineId)).toMatchObject({
      powerObserved: 'failed',
      failureCode: 'capacity',
      failureReason: 'No capacity in this region.',
    })
  })

  it('a delete that ended removes the machine from the workspace', async () => {
    const { store, post, report } = await fixture()
    const machineId = await waiting(store)
    const generation = await store.cloudMachines.setDesired(machineId, 'deleted', 1)
    await store.cloudMachines.setOperation(machineId, generation ?? 0, {
      ref: 'op-2',
      kind: 'delete',
    })

    expect(
      (await post(report({ operationId: 'op-2', kind: 'delete', state: 'deleted' }))).status,
    ).toBe(204)
    expect(await store.cloudMachines.get(machineId)).toMatchObject({ powerObserved: 'deleted' })
    expect((await store.machines.getMachine(machineId))?.revokedAt).not.toBeNull()
  })

  it('answers 404 {} to a wrong or missing token, an unknown workspace and an unknown runtime', async () => {
    const { store, post, report } = await fixture()
    const machineId = await waiting(store)
    const before = await store.cloudMachines.get(machineId)

    for (const [label, answer] of [
      ['wrong token', await post(report(), 'wrong-token')],
      ['no token', await post(report(), null)],
      ['unknown workspace', await post(report({ workspaceId: 'ws_cloud_nobody' }))],
      ['unknown runtime', await post(report({ runtimeRef: 'rt-unknown' }))],
    ] as const) {
      expect(answer.status, label).toBe(404)
      expect(await answer.json(), label).toEqual({})
    }
    expect(await store.cloudMachines.get(machineId)).toEqual(before)
  })

  it('answers 503 for a suspended workspace and 400 for a report it cannot read', async () => {
    const { post, report, suspended } = await fixture()
    expect((await post(report({ workspaceId: suspended }))).status).toBe(503)
    expect((await post({ workspaceId: 'ws_cloud_report' })).status).toBe(400)
  })
})

describe('the callback tokens', () => {
  it('reads the token and the rotation list, without blanks or repeats', () => {
    expect(cloudCallbackTokens({})).toEqual([])
    expect(
      cloudCallbackTokens({
        PODIUM_CLOUD_CALLBACK_TOKEN: ' one ',
        PODIUM_CLOUD_CALLBACK_TOKENS: 'two, ,one,three',
      }),
    ).toEqual(['one', 'two', 'three'])
  })
})
