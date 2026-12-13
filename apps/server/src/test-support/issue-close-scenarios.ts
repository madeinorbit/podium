/**
 * THE CLOSE'S PARKS, ONCE ACROSS PROCESSES (POD-8114): `issues.close` for one issue reaches two
 * processes at the same moment. The data steps send the real request to each api process's own
 * route; the registry steps (a process with every role) close through the issue service in one
 * transaction, as the route does. The effect is the parks of the closer's running sessions
 * (`issue-close-once.ts`): one `session.park` command each.
 */

import { asIssueId, asUserId, type MachineId } from '@podium/model'
import type { SessionRegistry } from '../live/relay'
import type { IssueService } from '../modules/issues/service'
import type { SessionStore } from '../store'
import type { EffectOnceDataContext, EffectOnceScenario } from './effect-once-scenarios'
import { closeSessionIds, freesOf, seedCloseFixture, uniformParks } from './issue-close-once'

/** The running sessions of the closer on the issue. */
export const CLOSE_SCENARIO_SESSIONS = 3

/** The fixture's issue, read from its first session's row. */
async function closeIssueId(store: SessionStore) {
  const [first] = closeSessionIds(CLOSE_SCENARIO_SESSIONS)
  const row = first ? await store.sessions.getSession(first) : undefined
  if (!row?.issueId) throw new Error('the close fixture is not seeded')
  return asIssueId(row.issueId)
}

async function seed(
  store: SessionStore,
  issues: Pick<IssueService, 'crud' | 'reports'> | undefined,
  machineId: MachineId,
) {
  if (!issues) throw new Error('the close fixture needs a process with the request services')
  await seedCloseFixture(store, issues, { machineId, sessions: CLOSE_SCENARIO_SESSIONS })
}

/** The person's `issues.close`, through this api process's own route. */
async function closeByRequest(store: SessionStore, context: EffectOnceDataContext) {
  if (!context.request) throw new Error('the close is a request: it needs a process with `api`')
  const response = await fetch(`${context.request.url}/trpc/issues.close`, {
    method: 'POST',
    headers: { ...context.request.headers, 'content-type': 'application/json' },
    body: JSON.stringify({ id: await closeIssueId(store) }),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`issues.close answered ${response.status}: ${text}`)
  return { status: response.status }
}

/** The same close through the issue service, in one write transaction as the route runs it. */
async function closeInProcess(registry: SessionRegistry) {
  const store = registry.sessionStore
  const issues = registry.services.issues
  const admin = await store.users.earliestAdmin()
  if (!admin) throw new Error('the close fixture needs an administrator')
  const issueId = await closeIssueId(store)
  await store.transact(
    async () =>
      await issues.crud.close(issues.reports.store.serverWriter, issueId, 'done', {
        caller: asUserId(admin.id),
      }),
  )
}

/** The parks each session has; -1 when they differ or the worktree has two free commands. */
const parks = async (store: SessionStore) =>
  (await freesOf(store)) > 1
    ? -1
    : await uniformParks(store, closeSessionIds(CLOSE_SCENARIO_SESSIONS))

export const ISSUE_CLOSE_SCENARIOS: Readonly<Record<string, EffectOnceScenario>> = {
  'issues.close-park': {
    data: {
      seed: async (store, { machineId }, context) =>
        await seed(store, context.services?.issues, machineId),
      trigger: closeByRequest,
      count: async (store) => await parks(store),
    },
    seed: async (registry, { machineId }) =>
      await seed(registry.sessionStore, registry.services.issues, machineId),
    trigger: closeInProcess,
    count: async (registry) => await parks(registry.sessionStore),
  },
}
