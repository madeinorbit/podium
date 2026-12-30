/** The reads the issue commands do not carry (`AssistantReads`, tools.ts), on one call's workspace. */
import { wordWantsAttention } from '@podium/model'
import { type ConnectionCommandPrincipal, connectionActor } from '../../command-principal'
import type { DataComposition } from '../../workspace-composition'
import { lastActivityOf, taskTurnOf } from '../assistant-connections/turn'
import { presentOfSeat } from '../live-readings/session-now'
import { readableRepos } from '../repos/readable'
import { seatOf } from './seats'
import { agentStateOf } from './start-options'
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
      const seats = new Map((await store.sessions.seatFacts('id', seatIds)).map((s) => [s.id, s]))
      const offers = await store.sessions.offersOf(
        found
          .filter(({ node }) => wordWantsAttention(node.word))
          .flatMap(({ node }) => node.sessions.map((s) => s.sessionId)),
      )
      const machineIdsOf = ({ row, node }: (typeof found)[number]) => {
        const seated = node.sessions.flatMap((s) => seats.get(s.sessionId)?.machineId ?? [])
        return [...new Set(seated.length > 0 ? seated : row.machineId ? [row.machineId] : [])]
      }
      const machines = await store.machines.getMachines([...new Set(found.flatMap(machineIdsOf))])
      const connected = await services.machines.connectedSet()
      const agentStateIn = (node: (typeof found)[number]['node']): string | null => {
        const lead = seatOf(node)
        const seat = lead && seats.get(lead.sessionId)
        return seat ? agentStateOf(seat.status, connected.has(seat.machineId)) : null
      }
      return found.map(({ row, node, after }) => {
        const turnSeats = node.sessions.map(({ sessionId, word, status }) => {
          const seat = seats.get(sessionId)
          return {
            sessionId,
            word,
            status: seat?.status ?? status,
            ...(seat && presentOfSeat(seat)),
          }
        })
        return {
          node,
          after,
          draft: row.draft === true,
          updatedAt: row.updatedAt,
          lastActivityAt: lastActivityOf(row.updatedAt, turnSeats),
          agentState: agentStateIn(node),
          turn: taskTurnOf(turnSeats),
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
        }
      })
    },
    filedIn: async (repoId) => await store.issues.filedBy(actor, repoId),
    interaction: async (id) => await services.interactions.get(id),
  }
}
