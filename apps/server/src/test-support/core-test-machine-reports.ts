/**
 * Machine reports with removal across real Core processes (POD-8012). Each Core runs the report
 * mechanism (`MachineReportService`, one per process as in production) with the test kind
 * `test.item` over its own store connection, so a test hands a handshake or a batch to one
 * process and reads the saved rows through another. No production kind has a removal yet.
 */
import { asMachineId } from '@podium/model'
import type { ControlMessage, MachineReportItem } from '@podium/protocol/daemon'
import type { SessionRegistry } from '../live/relay'
import { createReportKindRegistry } from '../modules/machine-reports/registry'
import { MachineReportService } from '../modules/machine-reports/service'
import { testItemDefinition, testItems } from './machine-report-items'

export type CoreMachineReportsOp =
  | {
      op: 'state'
      machineId: string
      databaseId: string
      epoch: number
      issued: number
      confirmed: number
    }
  | { op: 'batch'; machineId: string; epoch: number; items: MachineReportItem[] }
  /** The machine's saved `test.item` rows, as this process reads them. */
  | { op: 'items'; machineId: string }
  | { op: 'diagnostics'; machineId: string }
  | { op: 'diagnosticRepo'; machineId: string }
  | { op: 'foundRows'; machineId: string }
  | { op: 'scanDiagnostics'; machineId: string }

export function coreTestMachineReports(registry: SessionRegistry) {
  const store = registry.sessionStore
  let answer: ControlMessage | undefined
  const service = new MachineReportService<unknown>({
    store,
    kinds: createReportKindRegistry<unknown>([testItemDefinition(store)]),
    ports: {},
    // The test kind is about the machine: no session is named, held or loaded.
    sessions: {
      owned: async () => new Map(),
      hold: async (_load, _write, inTurns, afterTurns) => {
        await afterTurns(await inTurns())
      },
      freshen: () => {},
    },
    send: (_machineId, message) => {
      answer = message
    },
  })
  return async (op: CoreMachineReportsOp): Promise<unknown> => {
    const machineId = asMachineId(op.machineId)
    answer = undefined
    if (op.op === 'foundRows') return await registry.services.memory.allConversations()
    if (op.op === 'scanDiagnostics') return await registry.services.memory.diagnostics(machineId)
    if (op.op === 'diagnosticRepo') {
      await store.repos.addRepo('/repo', machineId)
      return true
    }
    if (op.op === 'diagnostics') {
      const rows = (await store.issues.listIssueRows()).filter(
        (row) =>
          row.createdByActor === 'system:machine-diagnostic' &&
          row.brief?.includes(`Machine: ${machineId}`),
      )
      return await Promise.all(
        rows.map(async (row) => ({
          id: row.id,
          title: row.title,
          owner: row.ownerUserId,
          mail: (await store.issues.listIssueMessages(row.id)).length,
        })),
      )
    }
    if (op.op === 'items') return await testItems(store, machineId)
    if (op.op === 'state') {
      await service.onState(machineId, {
        type: 'machineReportsState',
        databaseId: op.databaseId,
        epoch: op.epoch,
        issued: op.issued,
        confirmed: op.confirmed,
        waiting: 0,
      })
      return answer
    }
    await service.onBatch(machineId, { type: 'machineReports', epoch: op.epoch, items: op.items })
    return answer
  }
}
