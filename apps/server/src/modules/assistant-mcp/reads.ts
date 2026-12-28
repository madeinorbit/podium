/** The reads the issue commands do not carry (`AssistantReads`, tools.ts), on one call's workspace. */
import { wordWantsAttention } from '@podium/model'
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
    tasks: async ({ repoIds, closed, mine, text, updatedSince, after, limit }) => {
      const { repos, allTasks, onBehalfOf } = principal
      const found = await services.issues.reports.taskListing(
        {
          repoIds: repos === null ? repoIds : repoIds.filter((id) => repos.includes(id)),
          closed,
          limit,
          ...(mine || !allTasks ? { createdBy: actor } : {}),
          ...(text === undefined ? {} : { text: text.toLowerCase() }),
          ...(updatedSince === undefined ? {} : { updatedSince }),
          ...(after === undefined ? {} : { after }),
        },
        onBehalfOf,
      )
      // What the list shows beside the word, each in one read for the whole page.
      const seatIds = found.flatMap(({ node }) => node.sessions.map((s) => s.sessionId))
      const machineOf = new Map(
        (await store.sessions.seatFacts('id', seatIds)).map((s) => [s.id, s.machineId]),
      )
      const offers = await store.sessions.offersOf(
        found
          .filter(({ node }) => wordWantsAttention(node.word))
          .flatMap(({ node }) => node.sessions.map((s) => s.sessionId)),
      )
      const machineIdsOf = ({ row, node }: (typeof found)[number]) => {
        const seated = node.sessions.flatMap((s) => machineOf.get(s.sessionId) ?? [])
        return [...new Set(seated.length > 0 ? seated : row.machineId ? [row.machineId] : [])]
      }
      const machines = await store.machines.getMachines([...new Set(found.flatMap(machineIdsOf))])
      const connected = await services.machines.connectedSet()
      return found.map(({ row, node, after }) => ({
        node,
        after,
        draft: row.draft === true,
        updatedAt: row.updatedAt,
        machines: machineIdsOf({ row, node, after }).flatMap((id) => {
          const name = machines.get(id)?.name
          return name === undefined ? [] : [{ name, online: connected.has(id) }]
        }),
        asking: {
          ...row,
          sessions: node.sessions.map(({ sessionId }) => ({
            sessionId,
            offer: offers[sessionId] ?? null,
          })),
        },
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
