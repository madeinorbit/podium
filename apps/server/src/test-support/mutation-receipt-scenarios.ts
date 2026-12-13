/**
 * A CLIENT APP'S WRITE SENT TWICE UNDER ONE MUTATION ID (POD-8100). The sync write entry point
 * reads the mutation receipt inside the write transaction, under the workspace write lock, so a
 * second delivery of the same id, on this server process or on another one, answers the first
 * one's result and runs no second body. The write here is a small real one: a comment on a task.
 */

import { asIssueId, asMutationId, asUserId, type IssueId, type MachineId } from '@podium/model'
import type { SyncSubmitReply } from '@podium/protocol'
import { type CommandPrincipal, userCommandPrincipal } from '../command-principal'
import type { SessionRegistry } from '../live/relay'
import type { EffectOnceScenario } from './effect-once-scenarios'

/** The task the comment is written on, created by the seed. */
export const RECEIPT_ISSUE: IssueId = asIssueId('iss_81000000-0000-4000-8000-000000000001')
/** The one mutation id both deliveries carry, as a client app's retry does. */
export const RECEIPT_MUTATION = asMutationId('pod-8100-comment-once')
const RECEIPT_REPO = '/pod-8100'
const COMMENT = 'written once, whichever process gets it'

/** The workspace's first administrator, as the person whose client app sends the write. */
async function person(registry: SessionRegistry): Promise<CommandPrincipal> {
  const store = registry.sessionStore
  const owner = await store.users.earliestAdmin()
  if (!owner) throw new Error('the mutation receipt fixture needs an administrator')
  return userCommandPrincipal(store.workspaceId, asUserId(owner.id), 'admin')
}

/** What a delivery answered, as the test compares it across the two callers. */
export interface ReceiptAnswer {
  readonly replayed: boolean
  readonly result: unknown
}

function applied(reply: SyncSubmitReply): ReceiptAnswer {
  if (reply.outcome !== 'applied')
    throw new Error(`the write was refused: ${JSON.stringify(reply)}`)
  return { replayed: reply.replayed === true, result: reply.result }
}

/** The comment write of a client app, through the sync write entry point. */
export async function submitReceiptComment(registry: SessionRegistry): Promise<ReceiptAnswer> {
  return applied(
    await registry.services.syncWrite.submit(
      {
        mutationId: RECEIPT_MUTATION,
        command: 'issues.addComment',
        version: 1,
        input: { id: RECEIPT_ISSUE, body: COMMENT },
      },
      await person(registry),
      'trpc',
    ),
  )
}

/** The task the comment goes on, filed through the same entry point. */
export async function seedReceiptIssue(
  registry: SessionRegistry,
  machineId: MachineId,
): Promise<void> {
  await registry.sessionStore.repos.addRepo(RECEIPT_REPO, machineId)
  applied(
    await registry.services.syncWrite.submit(
      {
        mutationId: asMutationId('pod-8100-seed-issue'),
        command: 'issues.create',
        version: 1,
        input: { id: RECEIPT_ISSUE, repoPath: RECEIPT_REPO, title: 'Receipt', startNow: false },
      },
      await person(registry),
      'trpc',
    ),
  )
}

/** The comments the write left on the task, read from the saved rows. */
export async function receiptComments(registry: SessionRegistry): Promise<number> {
  return (await registry.sessionStore.issues.listIssueComments(RECEIPT_ISSUE)).filter(
    (row) => row.body === COMMENT,
  ).length
}

export const MUTATION_RECEIPT_SCENARIOS: Readonly<Record<string, EffectOnceScenario>> = {
  'sync.mutation-receipt': {
    seed: async (registry, { machineId }) => await seedReceiptIssue(registry, machineId),
    trigger: async (registry) => await submitReceiptComment(registry),
    count: async (registry) => await receiptComments(registry),
  },
}
