import {
  askMachine,
  isMachineQueryError,
  type MachineQueryApi,
  machineQueryReasonText,
} from '@podium/client-core/machine-queries'
import {
  type HarnessAction,
  type HarnessActionResult,
  type HarnessInstallAction,
  MACHINE_QUERY_KINDS,
} from '@podium/protocol'
import type { MachineHarness } from './machine-harness'
import { RequestAnswer } from './request-answer'

export interface HarnessInstallClient extends MachineQueryApi {
  harnessInstalls: {
    action: {
      mutate(input: {
        machineId: MachineHarness['machine']['id']
        harness: MachineHarness['kind']
        action: HarnessInstallAction
        confirmedConversations?: string[]
      }): Promise<HarnessActionResult>
    }
  }
}

/** An action answer belongs to its open view; machine facts arrive through inventory sync. */
export class HarnessInstallAnswer extends RequestAnswer<HarnessActionResult> {
  async run(
    client: HarnessInstallClient,
    row: MachineHarness,
    action: HarnessAction,
    confirmedConversations?: string[],
  ): Promise<void> {
    await this.load(async () => {
      if (action === 'home-info' || action === 'changes') {
        try {
          return await askMachine(
            client,
            action === 'home-info'
              ? MACHINE_QUERY_KINDS.harnessHomeInfo
              : MACHINE_QUERY_KINDS.harnessChanges,
            row.machine.id,
            { harness: row.kind },
          )
        } catch (error) {
          if (isMachineQueryError(error)) {
            throw new Error(machineQueryReasonText(error, row.machine.name) ?? error.message)
          }
          throw error
        }
      }
      const result = await client.harnessInstalls.action.mutate({
        machineId: row.machine.id,
        harness: row.kind,
        action,
        ...(confirmedConversations ? { confirmedConversations } : {}),
      })
      return result
    }, true)
  }
}
