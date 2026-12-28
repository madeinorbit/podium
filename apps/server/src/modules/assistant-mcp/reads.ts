/** The reads the issue commands do not carry (`AssistantReads`, tools.ts), on one call's workspace. */
import { type ConnectionCommandPrincipal, connectionActor } from '../../command-principal'
import type { DataComposition } from '../../workspace-composition'
import { readableRepos } from '../repos/readable'
import type { AssistantReads } from './tools'

export function assistantReads(
  workspace: Pick<DataComposition, 'store' | 'services'>,
  principal: ConnectionCommandPrincipal,
): AssistantReads {
  const { store, services } = workspace
  const actor = connectionActor(principal.connectionId)
  return {
    repos: async () => await readableRepos(store, principal),
    openInteractions: async (sessionIds) => {
      // One statement says which sessions have an ask at all; most have none.
      const counts = await store.interactions.openCountsOf(sessionIds)
      const open = [...counts].flatMap(([sessionId, count]) => (count > 0 ? [sessionId] : []))
      return (await Promise.all(open.map((id) => services.interactions.listOpen(id)))).flat()
    },
    tasks: async ({ repoIds, closed, mine, text, limit }) => {
      const { repos, allTasks, onBehalfOf } = principal
      const found = await services.issues.reports.taskListing(
        {
          repoIds: repos === null ? repoIds : repoIds.filter((id) => repos.includes(id)),
          closed,
          limit,
          ...(mine || !allTasks ? { createdBy: actor } : {}),
          ...(text === undefined ? {} : { text: text.toLowerCase() }),
        },
        onBehalfOf,
      )
      return found.map(({ row, node }) => ({
        node,
        repoId: row.repoId ?? null,
        parentId: row.parentId,
        closeReason: row.closedReason,
        mine: row.createdByActor === actor,
      }))
    },
    filedIn: async (repoId) => await store.issues.filedBy(actor, repoId),
    interaction: async (id) => await services.interactions.get(id),
  }
}
