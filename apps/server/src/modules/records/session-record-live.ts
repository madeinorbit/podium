/**
 * WHAT `records.session.*` STILL DOES THROUGH THE REGISTRY (POD-8158): the `archived` and
 * `workState` labels, through the session-state commands that always wrote them (POD-8156 moves
 * them to `SessionRows`), and kill (`records.session.remove`, POD-8066). Installed into the api
 * services' {@link SessionRecordLiveSlot} by the registry of a process with the machine role.
 */
import type { MachineId, SessionId } from '@podium/model'
import type { RegistryModules } from '../../relay'
import {
  type SessionStateDeps,
  sessionStateCommandForSync,
  sessionStatePrincipalFor,
} from '../sessions/session-state/registry'
import type { SessionRecordLive } from './session-lifecycle-record'

function stateDeps(modules: RegistryModules): SessionStateDeps {
  return { sessions: modules.sessions, state: modules.sessions.state, mutations: modules.mutations }
}

function stateCommand(name: 'sessions.setArchived' | 'sessions.setWorkState') {
  const command = sessionStateCommandForSync(name)
  if (command === undefined) throw new Error(`records: no session-state command ${name}`)
  return command
}

/** The registry's half of the session record, read per call (composed after the entry). */
export function sessionRecordLiveFor(
  modules: () => RegistryModules,
  linkedHere: (machineId: MachineId) => boolean,
): SessionRecordLive {
  return {
    linkedHere,
    labelTarget: async (sessionId, principal, labels, edited) => {
      const caller = sessionStatePrincipalFor(principal)
      let target: Awaited<ReturnType<SessionRecordLive['labelTarget']>>
      for (const [field, command] of [
        ['archived', 'sessions.setArchived'],
        ['workState', 'sessions.setWorkState'],
      ] as const) {
        if (!labels.includes(field)) continue
        const value = edited?.patch[field] ?? null
        const gate = await stateCommand(command).target(
          { sessionId, [field]: value },
          caller,
          stateDeps(modules()),
        )
        if (gate === undefined) return undefined
        target ??= gate
      }
      return target
    },
    editLabels: async (ctx, sessionId, patch, unset) => {
      const caller = sessionStatePrincipalFor(ctx.principal)
      if (typeof patch.archived === 'boolean') {
        await stateCommand('sessions.setArchived').handle(
          { sessionId, archived: patch.archived },
          caller,
          stateDeps(modules()),
          ctx.ledger,
        )
      }
      if (patch.workState !== undefined || unset.includes('workState')) {
        await stateCommand('sessions.setWorkState').handle(
          { sessionId, workState: patch.workState ?? null },
          caller,
          stateDeps(modules()),
          ctx.ledger,
        )
      }
    },
    kill: async (ctx, sessionId: SessionId) => {
      await modules().sessions.killSession(ctx.ledger, { sessionId })
    },
  }
}
