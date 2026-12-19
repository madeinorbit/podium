import { asMachineId, type ConversationDiscoveryWire, firstAdminMemberId } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import { reportBatchToServer, reportHandshake } from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'
import { testStoreEngine } from '../../test-support/pg-test-database'
import { countStatements, quietBackgroundWork } from '../../test-support/statement-count'
import { foundConversationReport, type MachineReportPorts } from '../machine-reports/definitions'

const opened: SessionRegistry[] = []
afterEach(async () => {
  for (const registry of opened.splice(0)) await registry.dispose()
})
const machineId = asMachineId('found-machine')
async function fixture() {
  const store = await openTestStore(':memory:')
  const registry = await SessionRegistry.create(store, undefined, {
    instanceId: 'default',
    rehearseBoot: true,
  })
  opened.push(registry)
  await store.machines.upsertMachine({
    id: machineId,
    name: 'Found machine',
    hostname: 'machine.example.invalid',
    tokenHash: 'test',
    ownerUserId: firstAdminMemberId(),
    assignment: { server: false, agentExecution: true },
  })
  await quietBackgroundWork(registry)
  // Setup's post-commit broadcasts must finish before the measured commit starts.
  await store.database.effectsSettled()
  await registry.changeLedger.authority.settled()
  return { store, registry, memory: registry.services.memory }
}
const values = (size: number): ConversationDiscoveryWire[] =>
  Array.from({ length: size }, (_, i) => ({
    id: `native-${i}`,
    agentKind: 'codex',
    providerId: 'codex-jsonl',
    title: `Title ${i}`,
    path: `/transcripts/${i}.jsonl`,
    sizeBytes: i,
  }))

describe('found conversation report application', () => {
  it('writes 500 conversations in the original fixed statement budget and repeats without another record', async () => {
    const { store, registry, memory } = await fixture()
    const bodies = values(500)
    const ctx = {
      machineId,
      seq: 500,
      epoch: 1,
      now: Date.now(),
      later: [],
      ports: { memory } as unknown as MachineReportPorts,
    }
    const tally = await countStatements(store, () =>
      foundConversationReport.applyMany!(bodies, ctx),
    )
    const appends = [...tally.byQuery].reduce(
      (n, [key, count]) => (/^insert into "changes"/i.test(key) ? n + count : n),
      0,
    )
    expect(appends).toBe(5)
    // The existing ledger/capture bookkeeping costs one fewer statement on Postgres.
    // The identity batches and single index upsert are unchanged on both engines.
    expect(tally.statements - appends).toBe(testStoreEngine() === 'pg' ? 8 : 9)
    expect(await memory.allConversations()).toHaveLength(500)
    const head = await store.sync.maxChangeSeq()
    const repeated = await countStatements(store, () =>
      foundConversationReport.applyMany!(bodies, ctx),
    )
    expect(repeated.statements).toBeLessThanOrEqual(4)
    expect(await store.sync.maxChangeSeq()).toBe(head)

    await reportHandshake(registry, machineId)
    for (let offset = 0; offset < bodies.length; offset += 250)
      await reportBatchToServer(
        registry,
        machineId,
        bodies.slice(offset, offset + 250).map((body) => ({ kind: 'foundConversation', body })),
      )
    const heads = await store.machineReports.heads(machineId, Date.now())
    const duplicate = bodies.map((body, i) => ({
      seq: heads.savedThrough - 499 + i,
      kind: 'foundConversation',
      body,
    }))
    for (let offset = 0; offset < duplicate.length; offset += 250) {
      await registry.gateway.routeDaemonFrame(machineId, {
        type: 'machineReports',
        epoch: heads.epoch,
        items: duplicate.slice(offset, offset + 250),
      })
      await registry.machineReports.settled()
    }
    expect(registry.machineReports.counters().kinds.foundConversation?.repeated).toBe(500)
    expect(await store.sync.maxChangeSeq()).toBe(head)
  })

  it('diagnostics and epoch stamps append no client records', async () => {
    const { store, memory } = await fixture()
    const bodies = values(2)
    await memory.indexConversations(bodies, machineId, 1)
    const head = await store.sync.maxChangeSeq()
    await memory.reportDiagnostics(machineId, [{ severity: 'warning', message: 'scan incomplete' }])
    expect(await memory.diagnostics(machineId)).toEqual([
      { severity: 'warning', message: 'scan incomplete' },
    ])
    await memory.indexConversations(bodies, machineId, 2)
    await memory.reportDiagnostics(machineId, [])
    expect(await memory.diagnostics(machineId)).toEqual([])
    expect(await store.sync.maxChangeSeq()).toBe(head)
  })

  it('joins the report transaction: a later failure rolls back conversations and no lake read starts', async () => {
    const { store, registry, memory } = await fixture()
    await expect(
      store.transact(async () => {
        await memory.indexConversations(values(2), machineId, 3)
        expect(await memory.allConversations()).toHaveLength(2)
        expect(registry.live.transcriptLake.pendingReads).toBe(0)
        throw new Error('batch failed')
      }),
    ).rejects.toThrow('batch failed')
    expect(await memory.allConversations()).toEqual([])
    expect(registry.live.transcriptLake.pendingReads).toBe(0)
  })
})
