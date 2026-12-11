/**
 * THE SESSION'S LIFECYCLE AS A GENERIC RECORD (ADR 12 D5 E1, POD-6356; by row since POD-8158).
 *
 * `records.session.edit` sets what the session should be (`desired`, and `force` for a stop
 * that discards unsaved work) one spec revision further; `records.session.remove` is kill,
 * which deletes the session row as `sessions.kill` always has. Both are checked against the
 * record's revision by the generic layer, so a stop queued on a laptop that arrives after a
 * newer start from a phone is refused instead of ending the process.
 *
 * The edit only WRITES, and needs no session object: the gate reads rows (owner, an agent's
 * issue scope, machine `use`: the command plane's gate for the route this replaces), and the
 * wish is one statement with the `session-lifecycle` machine nudge in its transaction
 * (`SessionRows.wish`). The process that holds the session's machine link acts on it
 * (`live/lifecycle-controller.ts`) and records what it did as `observedRevision`. Registered by
 * the api services (`api-services.ts`), so every process serves it.
 *
 * The labels are row writes too: `name` (POD-8186), `archived` and `workState` (their
 * session-state commands on `SessionColumnWrites`, POD-8156; an archive of a running session
 * parks it in the same transaction). NOT YET BY ROW: `remove` (kill, POD-8066), through
 * {@link SessionRecordLive}, which only a process with the machine role installs; elsewhere it
 * answers 503 `machine_role_required`.
 */

import { SESSION_RECORD } from '@podium/commands'
import type { MachineId, SessionDesired, SessionId } from '@podium/model'
import type { ApiServices } from '../../api-services'
import { type CommandPrincipal, onBehalfOfUser } from '../../command-principal'
import type { SessionStore } from '../../store'
import type { LinkProbe } from '../machine-queries/link-probe'
import { snapshotOf } from '../sessions/lifecycle-wish'
import {
  applyRename,
  mayWrite,
  ownedTarget,
  type RenameServices,
} from '../sessions/rename-target-path'
import { sessionColumnDeps } from '../sessions/session-column-sync-write'
import { rowSessionTarget } from '../sessions/session-gate-rows'
import type { SessionRows } from '../sessions/session-rows'
import {
  sessionColumnCommandForSync,
  sessionStatePrincipalFor,
} from '../sessions/session-state/registry'
import { SyncWriteRefused } from '../sync-write/entry'
import {
  NO_TARGET,
  type SyncWriteContext,
  type SyncWriteRegistry,
  type SyncWriteTarget,
} from '../sync-write/registry'
import { registerRecordKind } from './generic'

/** What the record does that is not by row yet: the machine process's session services. */
export interface SessionRecordLive {
  /** Kill: the session row deleted (`records.session.remove`, POD-8066). */
  kill(ctx: SyncWriteContext, sessionId: SessionId): Promise<void>
  /** Whether this process holds the machine's daemon link now (POD-8158). */
  linkedHere(machineId: MachineId): boolean
}

/** The answer where {@link SessionRecordLive} is not installed: a 503, as the live bridge's. */
class MachineRoleRequiredHere extends Error {
  override readonly name = 'MachineRoleRequired'
  readonly code = 'machine_role_required'
}

/**
 * WHERE {@link SessionRecordLive} IS INSTALLED: by the registry of a process with the machine
 * role, on the api services it shares with its data composition. Empty everywhere else.
 */
export class SessionRecordLiveSlot {
  private port: SessionRecordLive | undefined

  install(port: SessionRecordLive): () => void {
    this.port = port
    return () => {
      if (this.port === port) this.port = undefined
    }
  }

  /**
   * Whether this process holds the machine's link: `undefined` where nothing is installed (a
   * process without the machine role holds no link, and asks the `machine_links` row).
   */
  linkedHere(machineId: MachineId): boolean | undefined {
    return this.port?.linkedHere(machineId)
  }

  get(): SessionRecordLive {
    if (this.port === undefined) {
      throw new MachineRoleRequiredHere(
        'machine_role_required: a kill of a session is served by the machine process (POD-8066)',
      )
    }
    return this.port
  }
}

export interface SessionLifecycleRecordDeps {
  readonly store: SessionStore
  /** The wish and the labels' row writes (POD-8153, POD-8186, POD-8156). */
  readonly services: RenameServices & { readonly sessionRows: SessionRows } & Pick<
      ApiServices,
      'sessionPrincipals' | 'sessionColumns'
    >
  readonly live: SessionRecordLiveSlot
  /** After a wish commits: is the row naming its machine's link holder still true? */
  readonly linkProbe: Pick<LinkProbe, 'probe'>
}

/**
 * THE LABELS (POD-6406): `name`, `archived` and `workState` are plain fields of
 * the session record, each written by the command that always wrote it, under
 * that command's own gate: rename's (owned target, the live delegation ceiling,
 * the precedence rule for an agent's pick) and the session-state commands'
 * (`sessions.setArchived`, which parks an archived session in its transaction;
 * `sessions.setWorkState`). They never move the spec revision.
 */
const LABELS = ['name', 'archived', 'workState'] as const
export type Edited = {
  readonly patch: Readonly<Record<string, unknown>>
  readonly unset: readonly string[]
}

const named = ({ patch, unset }: Edited): string[] => [
  ...Object.keys(patch).filter((k) => patch[k] !== undefined),
  ...unset,
]
const labelFields = (edited: Edited): string[] =>
  named(edited).filter((k) => (LABELS as readonly string[]).includes(k))
const touchesLifecycle = (edited: Edited): boolean =>
  named(edited).some((k) => !(LABELS as readonly string[]).includes(k))

async function labelTarget(
  deps: SessionLifecycleRecordDeps,
  sessionId: SessionId,
  principal: Exclude<CommandPrincipal, { kind: 'system' }>,
  labels: readonly string[],
  edited: Edited | undefined,
): Promise<SyncWriteTarget> {
  let target: SyncWriteTarget
  if (labels.includes('name')) {
    const owned = await ownedTarget({ sessions: deps.services }, sessionId)
    if (owned === undefined || !mayWrite(principal, owned)) return undefined
    target = owned
  }
  const caller = sessionStatePrincipalFor(principal)
  for (const [field, command] of [
    ['archived', 'sessions.setArchived'],
    ['workState', 'sessions.setWorkState'],
  ] as const) {
    if (!labels.includes(field)) continue
    const value = edited?.patch[field] ?? null
    const gate = await sessionColumnCommandForSync(command).target(
      { sessionId, [field]: value },
      caller,
      sessionColumnDeps(deps.services),
    )
    if (gate === undefined) return undefined
    target ??= gate
  }
  return target
}

async function editLabels(
  deps: SessionLifecycleRecordDeps,
  ctx: SyncWriteContext,
  sessionId: SessionId,
  patch: Readonly<Record<string, unknown>>,
  unset: readonly string[],
): Promise<void> {
  if (typeof patch.name === 'string') {
    const outcome = await applyRename(
      { sessions: deps.services },
      ctx.ledger,
      { sessionId, name: patch.name },
      ctx.principal,
    )
    if (!outcome.ok) throw new SyncWriteRefused({ kind: 'conflict' })
  }
  const caller = sessionStatePrincipalFor(ctx.principal)
  if (typeof patch.archived === 'boolean') {
    await sessionColumnCommandForSync('sessions.setArchived').handle(
      { sessionId, archived: patch.archived },
      caller,
      sessionColumnDeps(deps.services),
      ctx.ledger,
    )
  }
  if (patch.workState !== undefined || unset.includes('workState')) {
    await sessionColumnCommandForSync('sessions.setWorkState').handle(
      { sessionId, workState: patch.workState ?? null },
      caller,
      sessionColumnDeps(deps.services),
      ctx.ledger,
    )
  }
}

/** An agent's `desired: stopped` (with or without `force`) on its own session. */
function isSelfStop(
  op: string,
  id: string,
  principal: CommandPrincipal,
  edited: Edited | undefined,
): boolean {
  if (op !== 'edit' || principal.kind !== 'agent' || principal.agentSessionId !== id) return false
  if (edited === undefined || edited.patch.desired !== 'stopped') return false
  return named(edited).every((field) => field === 'desired' || field === 'force')
}

const gone = (): never => {
  throw new SyncWriteRefused({ kind: 'target-not-found' })
}

export function registerSessionLifecycleRecord(
  registry: SyncWriteRegistry,
  deps: SessionLifecycleRecordDeps,
): void {
  registerRecordKind(registry, SESSION_RECORD, {
    target: async (op, id, { principal, confirmed }, edited) => {
      if (principal.kind === 'system') return undefined
      const labels = edited === undefined ? [] : labelFields(edited)
      if (labels.length > 0) {
        // A label edit is the label command's own gate, never the lifecycle's,
        // and never mixed with a lifecycle edit in one write.
        if (edited !== undefined && touchesLifecycle(edited)) return undefined
        return await labelTarget(deps, id as SessionId, principal, labels, edited)
      }
      // A session may always stop itself (POD-6422): its agent's
      // own stop needs no scope, as the relay's self-stop never did. This kind
      // is not on the relay, so only the server's own adapters write it as an
      // agent (the relay's stop arm).
      if (isSelfStop(op, id, principal, edited)) return NO_TARGET
      // The command plane's gate, on rows. `confirmed` is the caller's --outside-scope.
      try {
        const row = await rowSessionTarget(
          deps.store,
          principal,
          id as SessionId,
          op === 'remove' ? 'sessions.kill' : 'sessions.stop',
          confirmed,
        )
        return row === undefined || row.sessionId !== id ? undefined : NO_TARGET
      } catch {
        // A denied gate and an absent session are one answer (no existence oracle).
        return undefined
      }
    },
    read: async (id) => {
      const state = snapshotOf(await deps.store.sessions.getSession(id as SessionId))
      return state === undefined ? undefined : { revision: state.lifecycle.revision }
    },
    edit: async (ctx, id, patch, _expected, unset) => {
      if (labelFields({ patch, unset }).length > 0) {
        await editLabels(deps, ctx, id as SessionId, patch, unset)
        return { ok: true }
      }
      const desired = patch.desired as SessionDesired | undefined
      // `force` alone qualifies nothing: it belongs to the stop it is sent with.
      if (desired === undefined) {
        throw new SyncWriteRefused({ kind: 'invalid', details: ['patch.desired'] })
      }
      const principal = ctx.principal
      // One statement and the machine's nudge, in the entry's transaction. Nothing acts here:
      // the reply never waits on a machine (ADR 12 D5).
      const saved = (
        await ctx.ledger.commit({
          write: async (scope) =>
            await deps.services.sessionRows.wish(
              scope,
              id as SessionId,
              desired,
              {
                user: onBehalfOfUser(principal),
                agent: principal.kind === 'agent' ? principal.agentSessionId : null,
              },
              { force: patch.force === true },
            ),
        })
      ).result
      if (saved === 'absent') return gone()
      // A killed link holder leaves its row behind (nothing renews or expires it): ask the
      // holder it names, after the commit and without holding the reply (POD-8158 E2).
      ctx.afterCommit(async () => {
        await deps.linkProbe.probe(saved.machineId)
      }, 'session wish: machine link probe')
      return { revision: saved.revision }
    },
    remove: async (ctx, id) => {
      await deps.live.get().kill(ctx, id as SessionId)
      return { ok: true }
    },
  })
}
