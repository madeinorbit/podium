import type { MachineServiceAssignment } from '@podium/model'
import { asMachineId, asUserId, firstAdminMemberId, structuralRejection } from '@podium/model'
import { mintSigningKeyPair, publicKeyWire } from '@podium/runtime/signing'
import type { SqlDatabase } from '@podium/runtime/sqlite'
import { describe, expect, it, vi } from 'vitest'
import { systemPrincipal } from './command-principal'
import { machineVerbsFor, ownershipSnapshotFromMachines } from './machine-access'
import { MachinesService } from './modules/machines/service'
import { MACHINE_ASSIGNMENT_NUDGE } from './modules/machines/writes'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { memberFacts } from './store/fixtures/test-support'
import { openTestStore } from './test-support/open-test-store'
import { testStoreEngine } from './test-support/pg-test-database'

const combinations: MachineServiceAssignment[] = [
  { server: false, agentExecution: false },
  { server: true, agentExecution: false },
  { server: false, agentExecution: true },
  { server: true, agentExecution: true },
]
const id = asMachineId('component-machine')
async function fixture(assignment: MachineServiceAssignment) {
  const store = await openTestStore(':memory:')
  await store.machines.upsertMachine({
    id,
    name: 'machine',
    hostname: 'host',
    tokenHash: 'hash',
    ownerUserId: firstAdminMemberId(),
    assignment,
    assignmentEvidence: { version: 1, source: 'test-enrollment', requestId: 'enroll-1' },
  })
  const service = new MachinesService({
    store,
    hostMachine: { id: store.hostMachine!.id },
    instanceId: 'test',
  })
  return { store, service }
}

describe('desired assignment and observed availability', () => {
  for (const assignment of combinations) {
    it(`round trips ${JSON.stringify(assignment)} and gates detached/attached execution`, async () => {
      const { store, service } = await fixture(assignment)
      try {
        expect((await store.machines.getMachine(id))?.serviceAssignment).toEqual(assignment)
        expect((await store.machines.getMachine(id))?.assignmentEvidence).toEqual({
          version: 1,
          source: 'test-enrollment',
          requestId: 'enroll-1',
        })
        const verbs = async () =>
          machineVerbsFor(
            systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'component-test'),
            id,
            await ownershipSnapshotFromMachines(service),
          )
        expect((await verbs()).has('use')).toBe(false)
        await expect(service.defaultMachine()).rejects.toThrow('no assigned and available daemon')
        const transport = vi.fn()
        await service.attach(id, transport)
        expect((await store.machines.getMachine(id))?.serviceAssignment).toEqual(assignment)
        expect((await store.machines.getMachine(id))?.availability?.daemon).toBe(true)
        expect((await verbs()).has('use')).toBe(assignment.agentExecution)
        expect(structuralRejection((await service.listMachines())[0]!)).toBe(
          assignment.agentExecution ? undefined : 'no-daemon',
        )
        if (assignment.agentExecution) {
          expect(await service.defaultMachine()).toBe(id)
          expect(await service.resolveMachineForAgent(undefined, '/repo', 'codex')).toBe(id)
        } else
          await expect(service.defaultMachine()).rejects.toThrow('no assigned and available daemon')
        expect(service.detach(id, transport)).toBe(true)
        expect((await verbs()).has('use')).toBe(false)
        await vi.waitFor(async () =>
          expect((await store.machines.getMachine(id))?.availability?.daemon).toBe(false),
        )
        expect((await store.machines.getMachine(id))?.serviceAssignment).toEqual(assignment)
      } finally {
        service.dispose()
        await store.close()
      }
    })
  }

  for (const assignment of [combinations[0]!, combinations[1]!]) {
    it(`supervisor enrollment preserves ${JSON.stringify(assignment)} without offering a task target`, async () => {
      const store = await openTestStore(':memory:')
      const ownerUserId = asUserId('component-owner')
      await memberFacts(store).create(
        {
          id: ownerUserId,
          displayName: 'Component owner',
          role: 'admin',
          createdAt: '2026-01-01T00:00:00.000Z',
          disabledAt: null,
        },
        'fixture-hash',
      )
      const installationId = 'component-installation'
      const publicKey = publicKeyWire(mintSigningKeyPair())
      const service = new MachinesService({
        store,
        hostMachine: { id: store.hostMachine!.id },
        instanceId: 'test',
        installationId,
        pairing: {
          mint: async () => 'valid',
          prepareMint: async () => ({ workspaceId: store.workspaceId, candidates: [] }),
          mintPrepared: async () => 'valid',
          redeem: async () => ({ ownerUserId, installationId }),
        },
      })
      try {
        expect(
          (
            await service.authenticateDaemon(
              {
                type: 'pair',
                code: 'valid',
                machineId: id,
                hostname: 'host',
                assignment,
                publicKey,
              },
              { source: 'supervisor' },
            )
          ).ok,
        ).toBe(true)
        expect(await store.machines.credentialIncarnation(id)).toBe(publicKey)
        expect(await store.machines.custodian(id)).toBe(ownerUserId)
        const send = vi.fn()
        await service.attachSupervisor(id, send, {}, [])
        expect((await store.machines.getMachine(id))?.serviceAssignment).toEqual(assignment)
        expect((await service.listMachines())[0]?.availability).toMatchObject({
          daemon: false,
          supervisor: true,
        })
        const principal = {
          kind: 'user' as const,
          workspaceId: SELF_HOSTED_WORKSPACE_ID,
          user: ownerUserId,
          capability: {
            workspaceId: SELF_HOSTED_WORKSPACE_ID,
            role: 'admin' as const,
            scope: { kind: 'all' as const },
          },
        }
        const verbs = machineVerbsFor(principal, id, await ownershipSnapshotFromMachines(service))
        expect(verbs.has('manage')).toBe(true)
        // Execution consent survives an unassigned daemon; placement still refuses it.
        expect(verbs.has('use')).toBe(true)
        expect(structuralRejection((await service.listMachines())[0]!)).toBe('no-daemon')
        await expect(service.resolveMachineForAgent(undefined, '/repo', 'codex')).rejects.toThrow()
        await service.detachSupervisor(id, send)
        expect((await store.machines.getMachine(id))?.availability?.supervisor).toBe(false)
      } finally {
        service.dispose()
        await store.close()
      }
    })
  }

  it('assignment removal is immediate and does not invent a detach; add restores use', async () => {
    const { store, service } = await fixture(combinations[2]!)
    try {
      await service.attach(id, () => {})
      await service.changeAssignment(id, combinations[0]!, 'remove-1')
      expect((await store.machines.getMachine(id))?.availability?.daemon).toBe(true)
      await expect(service.defaultMachine()).rejects.toThrow()
      await service.changeAssignment(id, combinations[2]!, 'add-1')
      expect(await service.defaultMachine()).toBe(id)
      await expect(service.changeAssignment(id, combinations[3]!, 'server-add')).rejects.toThrow(
        'server transfer',
      )
    } finally {
      service.dispose()
      await store.close()
    }
  })

  // POD-8188: the write is rows; the daemon hears it from the process that holds its link.
  it('an assignment change raises a machine nudge with the row; the link holder sends the row', async () => {
    const { store, service } = await fixture(combinations[2]!)
    try {
      const send = vi.fn()
      await service.attachSupervisor(id, send, {}, [])
      send.mockClear()
      const nudges = async () =>
        (await store.machineNudges.ofMachines([id])).filter(
          (row) => row.topic === MACHINE_ASSIGNMENT_NUDGE,
        )
      await service.changeAssignment(id, combinations[0]!, 'remove-1')
      expect((await nudges()).map((row) => row.version)).toEqual([1])
      // Nothing is pushed by the write itself.
      expect(send).not.toHaveBeenCalled()
      await service.sendServiceAssignment(id)
      expect(send).toHaveBeenCalledWith({
        type: 'serviceAssignment',
        assignment: combinations[0],
      })
      // A refused change writes neither the row nor a nudge.
      await expect(service.changeAssignment(id, combinations[3]!, 'server-add')).rejects.toThrow(
        'server transfer',
      )
      expect((await nudges()).map((row) => row.version)).toEqual([1])
      // No supervisor link here: nothing to send.
      await service.detachSupervisor(id, send)
      send.mockClear()
      await service.sendServiceAssignment(id)
      expect(send).not.toHaveBeenCalled()
    } finally {
      service.dispose()
      await store.close()
    }
  })

  it('a new service cannot use persisted observations from the old run', async () => {
    const { store, service } = await fixture(combinations[2]!)
    await service.attach(id, () => {})
    service.dispose()
    const fresh = new MachinesService({
      store,
      hostMachine: { id: store.hostMachine!.id },
      instanceId: 'test',
    })
    try {
      expect((await store.machines.getMachine(id))?.availability?.daemon).toBe(true)
      expect((await fresh.listMachines())[0]?.availability?.daemon).toBe(false)
      await expect(fresh.defaultMachine()).rejects.toThrow()
    } finally {
      fresh.dispose()
      await store.close()
    }
  })

  it('a late detach of another registry changes nothing once this one attached (POD-8180)', async () => {
    const { store, service: old } = await fixture(combinations[2]!)
    const current = new MachinesService({
      store,
      hostMachine: { id: store.hostMachine!.id },
      instanceId: 'test',
    })
    try {
      const oldLink = vi.fn()
      await old.attach(id, oldLink)
      const oldEpoch = (await store.machines.getMachine(id))?.availability?.epoch
      await current.attach(id, () => {})
      const attached = (await store.machines.getMachine(id))?.availability
      expect(attached?.daemon).toBe(true)
      expect(attached?.epoch).not.toBe(oldEpoch)
      // The old registry's socket closes late: its detach write finds another epoch.
      expect(old.detach(id, oldLink)).toBe(true)
      // Its availability writes go one after another: wait for the last.
      await (old as unknown as { availabilityWrites: Promise<void> }).availabilityWrites
      expect((await store.machines.getMachine(id))?.availability).toEqual(attached)
      // The same write replayed with the old epoch changes nothing either.
      await store.machines.setAvailability(
        id,
        { epoch: oldEpoch as string, server: false, daemon: false, supervisor: false },
        { onlyInEpoch: oldEpoch as string },
      )
      expect((await store.machines.getMachine(id))?.availability).toEqual(attached)
    } finally {
      old.dispose()
      current.dispose()
      await store.close()
    }
  })

  it('ignores a superseded socket close, then records the current detach', async () => {
    const { store, service } = await fixture(combinations[2]!)
    try {
      const old = vi.fn(),
        current = vi.fn()
      await service.attach(id, old)
      await service.attach(id, current)
      expect(service.detach(id, old)).toBe(false)
      expect(await service.defaultMachine()).toBe(id)
      expect(service.detach(id, current)).toBe(true)
      await vi.waitFor(async () =>
        expect((await store.machines.getMachine(id))?.availability?.daemon).toBe(false),
      )
    } finally {
      service.dispose()
      await store.close()
    }
  })

  it('server transfer preserves source and target daemon policy and retries', async () => {
    const { store, service } = await fixture(combinations[1]!)
    const target = asMachineId('target-machine')
    try {
      await store.machines.upsertMachine({
        id: target,
        name: 'target',
        hostname: 'target',
        tokenHash: 'hash',
        ownerUserId: firstAdminMemberId(),
        assignment: combinations[2]!,
      })
      for (let retry = 0; retry < 2; retry++)
        await store.machines.transferServerAssignment(id, target, 'transfer-1')
      expect((await store.machines.getMachine(id))?.serviceAssignment).toEqual(combinations[0])
      expect((await store.machines.getMachine(target))?.serviceAssignment).toEqual(combinations[3])
    } finally {
      service.dispose()
      await store.close()
    }
  })

  // A json column on Postgres refuses malformed text at the write, so a corrupt stored
  // document is SQLite's case only (POD-6958 design 2.3, rule 8; POD-6994).
  it.runIf(testStoreEngine() !== 'pg')(
    'malformed assignment and observation fail closed',
    async () => {
      const { store, service } = await fixture(combinations[2]!)
      try {
        // @ts-expect-error private database: corrupt persisted input deliberately
        const db: SqlDatabase = store.db
        db.prepare(
          'UPDATE machines SET service_assignment_json = ?, availability_json = ? WHERE id = ?',
        ).run('{broken', '{broken', id)
        const row = await store.machines.getMachine(id)
        expect(row?.serviceAssignment).toEqual(combinations[0])
        expect(row?.availability).toBeNull()
        expect(structuralRejection({ id, online: true })).toBe('no-daemon')
      } finally {
        service.dispose()
        await store.close()
      }
    },
  )
})
