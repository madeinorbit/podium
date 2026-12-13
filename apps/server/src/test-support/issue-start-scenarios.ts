/**
 * ONE START PER MUTATION ID, ON ANY API PROCESS (POD-7832). `issues.start` under one mutation id
 * reaches two api processes at the same moment, as a client app's retry after a lost answer may.
 * Nothing in either process's memory orders them: the start is an `issue.begin` effect record
 * written through the sync write entry point, whose receipt is read in the write transaction, and
 * the record's id is the mutation id's. The effect is the issue's `issue.begin` records: one.
 */
import { asIssueId, asMutationId, asUserId, type IssueId, type MachineId } from '@podium/model'
import type { SyncSubmitReply } from '@podium/protocol'
import type { ApiServices } from '../api-services'
import { userCommandPrincipal } from '../command-principal'
import { ISSUE_WORK_EFFECT_KIND } from '../modules/issues/work-effects'
import type { SessionStore } from '../store'
import type { EffectOnceDataContext, EffectOnceScenario } from './effect-once-scenarios'

export const START_ONCE_SCENARIO = 'issues.start-once'
const START_ISSUE: IssueId = asIssueId('iss_78320000-0000-4000-8000-000000000001')
/** The one mutation id both deliveries carry: a UUID, so the record's id is derived from it. */
const START_MUTATION = '78320000-0000-4000-8000-0000000000aa'
const START_REPO = '/pod-7832'

function applied(reply: SyncSubmitReply): void {
  if (reply.outcome !== 'applied')
    throw new Error(`the seed write was refused: ${JSON.stringify(reply)}`)
}

async function seed(
  store: SessionStore,
  services: ApiServices | undefined,
  machineId: MachineId,
): Promise<void> {
  if (!services) throw new Error('the start fixture needs a process with the request services')
  const owner = await store.users.earliestAdmin()
  if (!owner) throw new Error('the start fixture needs an administrator')
  await store.repos.addRepo(START_REPO, machineId)
  applied(
    await services.syncWrite.submit(
      {
        mutationId: asMutationId('pod-7832-seed-issue'),
        command: 'issues.create',
        version: 1,
        input: { id: START_ISSUE, repoPath: START_REPO, title: 'Start once', startNow: false },
      },
      userCommandPrincipal(store.workspaceId, asUserId(owner.id), 'admin'),
      'trpc',
    ),
  )
}

/** The person's `issues.start`, through this api process's own route. */
async function startByRequest(_store: SessionStore, context: EffectOnceDataContext) {
  if (!context.request) throw new Error('the start is a request: it needs a process with `api`')
  const response = await fetch(`${context.request.url}/trpc/issues.start`, {
    method: 'POST',
    headers: { ...context.request.headers, 'content-type': 'application/json' },
    body: JSON.stringify({ id: START_ISSUE, agentKind: 'shell', mutationId: START_MUTATION }),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`issues.start answered ${response.status}: ${text}`)
  const body = JSON.parse(text) as { result?: { data?: { effectId?: string } } }
  return { status: response.status, effectId: body.result?.data?.effectId }
}

/** The issue's `issue.begin` records, waiting or running. */
async function begins(store: SessionStore): Promise<number> {
  const rows = [
    ...(await store.effects.listInStatus('pending', 500)),
    ...(await store.effects.listInStatus('running', 500)),
  ]
  return rows.filter(
    (row) => row.kind === ISSUE_WORK_EFFECT_KIND.start && row.target.id === START_ISSUE,
  ).length
}

export const ISSUE_START_SCENARIOS: Readonly<Record<string, EffectOnceScenario>> = {
  [START_ONCE_SCENARIO]: {
    data: {
      seed: async (store, { machineId }, context) => await seed(store, context.services, machineId),
      trigger: startByRequest,
      count: async (store) => await begins(store),
    },
    seed: async () => {
      throw new Error(`${START_ONCE_SCENARIO} runs on api processes`)
    },
    trigger: async () => {
      throw new Error(`${START_ONCE_SCENARIO} runs on api processes`)
    },
    count: async (registry) => await begins(registry.sessionStore),
  },
}
