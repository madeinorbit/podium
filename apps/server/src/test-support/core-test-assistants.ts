/**
 * THE ASSISTANT ENDPOINT OF A CORE TEST PROCESS (POD-9276): with `PODIUM_CORE_TEST_ASSISTANTS`
 * the Core starts with a plugin that names the endpoint's address and issuer, and its keys as
 * the test published them. A connection is made and ended through what the hosted edition and
 * Settings use.
 */
import { AssistantConnectionId, asMachineId, asUserId, type WorkspaceId } from '@podium/model'
import type { JSONWebKeySet } from 'jose'
import type { PodiumPlugin, PodiumPluginHooks } from '../plugins'
import type { DataComposition } from '../workspace-composition'

/** A {@link CoreTestAssistants} as JSON. */
export const CORE_TEST_ASSISTANTS_ENV = 'PODIUM_CORE_TEST_ASSISTANTS'

export interface CoreTestAssistants {
  readonly resource: string
  readonly issuer: string
  readonly jwks: JSONWebKeySet
}

export type CoreAssistantOp =
  /** Connect an assistant for an account of the workspace: the connection's id. */
  | {
      op: 'assistantConnect'
      workspaceId: string
      accountId: string
      memberId: string
      clientId: string
    }
  /** End it, as its member does in Settings. */
  | { op: 'assistantRevoke'; workspaceId: string; memberId: string; connectionId: string }

let connections: PodiumPluginHooks['assistantConnections']

export function assistantsPlugin(env: NodeJS.ProcessEnv): PodiumPlugin[] {
  const named = env[CORE_TEST_ASSISTANTS_ENV]
  if (!named) return []
  const { resource, issuer, jwks } = JSON.parse(named) as CoreTestAssistants
  return [
    {
      name: 'core-test-assistants',
      assistantEndpoint: {
        resource,
        issuer,
        keys: async () => jwks,
        workspaceAppUrl: async (id) => `https://app.podium.test/w/${id}`,
      },
      register: (hooks) => {
        connections = hooks.assistantConnections
      },
    },
  ]
}

export async function runAssistantOp(
  workspace: DataComposition,
  id: WorkspaceId,
  op: CoreAssistantOp,
): Promise<unknown> {
  const memberId = asUserId(op.memberId)
  if (op.op === 'assistantRevoke') {
    const connectionId = AssistantConnectionId.parse(op.connectionId)
    await workspace.services.assistantConnections.revoke(memberId, connectionId)
    return null
  }
  if (!connections) throw new Error('the Core has no assistant plugin')
  const machineId = asMachineId(`machine-${id}`)
  await workspace.store.machines.upsertMachine({
    id: machineId,
    name: 'Machine',
    hostname: 'machine.invalid',
    tokenHash: `hash-${id}`,
    ownerUserId: memberId,
  })
  await workspace.store.repos.addRepo('/r', machineId)
  const outcome = await connections.connect({
    workspaceId: id,
    accountId: op.accountId,
    clientId: op.clientId,
    clientName: `Assistant of ${id}`,
  })
  if (!outcome.ok) throw new Error(`refused: ${outcome.reason}`)
  return outcome.connectionId
}
