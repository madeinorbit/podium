/**
 * A RUNNING SESSION'S MODEL CHANGE AND ITS COMPACTION ARE MACHINE COMMANDS (POD-8065).
 *
 * `session.configure` asks the session's driver to change the model or the effort;
 * `session.compact` asks it to compact the context now. A person asks for either through
 * `effects.create` with the kind's name (the model chip, the context overlay); the request
 * reads the session's ROW and writes the command and its record in the create's unit of work,
 * and no session column. The daemon holding the session does the whole step and reports one
 * result (`apps/daemon/src/runtime/session-model-commands.ts`).
 *
 * THE REQUESTED MODEL IS WRITTEN BY THE END. `requested_model` and `requested_effort` are
 * machine-owned columns (`session-columns.ts`): a change the driver did not grant must never
 * show as the session's model. So only a `succeeded` configure writes them, in the transaction
 * that ended it, with one column statement (`updateColumns`), in whichever process ended it.
 * Every other end (`failed`, `expired`, `cancelled`, `machine-deleted`, `unknown`) writes
 * nothing, and the row keeps the last granted pair. Two changes queue in `session:<id>` and run
 * in order, so the last one granted is on the row.
 *
 * TIME. A change or a compaction applied later than a minute after the press would land on
 * another turn than the one the person chose it for: the command must be handed over within
 * {@link SESSION_MODEL_COMMAND_START_WITHIN_MS} (`startBy`, before the hand-over), and its body
 * carries the same moment as `notAfter`, which the daemon checks when it starts (a command can
 * wait on the machine behind earlier work of the same session). After the start the daemon's
 * own limit ends it `timed-out`. The server keeps no timer.
 *
 * WHO. The person who may command the session (the owner; an agent within its issue scope)
 * and may use its machine; `on_behalf_of` is that person, and the hand-over checks machine use
 * again. The state and title of the record are visible to whoever sees the session.
 *
 * Every role loads this module (`ledger-composition.ts`): the end handler runs in the machine
 * process's report, in a cancel, in a machine's removal, and in the background worker's expiry.
 * It reads and writes rows only, and never throws for an end it can expect.
 */
import type { EffectTarget, MachineId, SessionId } from '@podium/model'
import { asIssueId, asSessionId } from '@podium/model'
import type { SyncSubmitRefusal } from '@podium/protocol'
import {
  commandReasonText,
  sessionCompactStatus,
  sessionConfigureStatus,
} from '@podium/protocol/command-status'
import {
  SessionCompactCommandBody,
  SessionConfigureCommandBody,
  SessionConfigureCommandResult,
} from '@podium/protocol/daemon'
import type { WriteScope } from '@podium/sync'
import { z } from 'zod'
import { type CommandPrincipal, onBehalfOfUser } from '../../command-principal'
import { checkMachineUse, ownershipSnapshotFromMachines } from '../../machine-access'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionRow, SessionStore } from '../../store'
import { withWriteProvenance } from '../../write-provenance'
import { DurableIssueAccessIndex } from '../issues/access-index'
import {
  type CommandEndedContext,
  defineCommandKind,
  effectIdOfCommand,
  type MachineCommandView,
  onCommandEnded,
  type RequestAnswered,
  type RequestedCommand,
} from '../machine-commands'
import { NO_TARGET, type SyncWriteTarget } from '../sync-write/registry'
import {
  assertMayCommandSession,
  resolveSessionTarget,
  type SessionAccessDeps,
  type SessionTargetRow,
} from './session-access'

export const SESSION_CONFIGURE_KIND = 'session.configure' as const
export const SESSION_COMPACT_KIND = 'session.compact' as const

/** A change or a compaction not handed over within a minute of the press is not made. */
export const SESSION_MODEL_COMMAND_START_WITHIN_MS = 60_000

/** The patch, as the contract states it (`sessions.configure` without the id). */
export const SessionConfigureInput = z
  .object({
    model: z.string().min(1).max(200).optional(),
    effort: z.string().min(1).max(64).optional(),
  })
  .refine((value) => value.model !== undefined || value.effort !== undefined, {
    message: 'name a model or an effort to change',
  })
export type SessionConfigureInput = z.infer<typeof SessionConfigureInput>

/** A compaction takes no input: the session is its target. */
export const SessionCompactInput = z.object({}).strict()
export type SessionCompactInput = z.infer<typeof SessionCompactInput>

/** Both kinds' commands of one session run in order, with the session's other commands. */
export const sessionPartition = (sessionId: string): string => `session:${sessionId}`

const conflict = (message: string): SyncSubmitRefusal => ({ kind: 'conflict', message })

/** The session's row, unless it is a tombstone. */
async function liveRow(store: SessionStore, id: string): Promise<SessionRow | undefined> {
  const row = await store.sessions.getSession(asSessionId(id))
  return row === undefined || row.deletedAt ? undefined : row
}

const targetRowOf = (row: SessionRow): SessionTargetRow =>
  ({
    sessionId: row.id,
    cwd: row.cwd,
    ...(row.issueId ? { issueId: row.issueId } : {}),
    ...(row.spawnedBy ? { spawnedBy: row.spawnedBy } : {}),
    status: row.status,
    archived: row.archived,
    agentKind: row.agentKind,
  }) as SessionTargetRow

/** The session gate of the session commands, on rows: what `sessions.configure` checks. */
function rowAccess(store: SessionStore): SessionAccessDeps {
  const issues = new DurableIssueAccessIndex(store.issues, store.grants, store.repos)
  return {
    ownerOf: async (id) => (await liveRow(store, id))?.ownerUserId,
    sessionById: async (id) => {
      const row = await liveRow(store, id)
      return row === undefined ? undefined : targetRowOf(row)
    },
    issues: {
      has: async (id) => await issues.has(asIssueId(id)),
      ancestorIds: async (id) => await issues.ancestorIds(asIssueId(id)),
      issueForCwd: async (cwd) => await issues.issueForCwd(cwd),
    },
  }
}

async function mayUseMachine(
  store: SessionStore,
  principal: CommandPrincipal,
  machineId: MachineId,
): Promise<boolean> {
  const ownership = await ownershipSnapshotFromMachines({
    ownershipRows: async () => await store.machines.listMachines(),
    grantsForMachines: async (ids) => await store.grants.listForResources('machine', ids),
  })
  return checkMachineUse(principal, machineId, ownership) === undefined
}

/**
 * May `principal` command this session, by its rows: the owner gate, an agent's issue scope
 * (`sessions.configure`), and machine use on the session's machine. Never throws.
 */
export async function maySessionCommand(
  store: SessionStore,
  target: EffectTarget,
  principal: CommandPrincipal,
): Promise<SyncWriteTarget> {
  if (principal.kind === 'system' || target.kind !== 'session') return undefined
  try {
    const access = rowAccess(store)
    const resolved = await resolveSessionTarget(principal, asSessionId(target.id), access)
    if (resolved.kind !== 'visible' || resolved.session.sessionId !== target.id) return undefined
    await assertMayCommandSession(principal, resolved.session, 'sessions.configure', access)
    const row = await liveRow(store, target.id)
    if (row === undefined) return undefined
    return (await mayUseMachine(store, principal, row.machineId)) ? NO_TARGET : undefined
  } catch {
    // A gate refusal (scope, an issueless target) refuses alike.
    return undefined
  }
}

type SessionCommandStatus = typeof sessionConfigureStatus | typeof sessionCompactStatus

/**
 * What both requests check on the row, in the create's transaction: an accountable member, a
 * session that runs, no open move, machine use. The row, or the refusal.
 */
async function runningRow(
  store: SessionStore,
  target: EffectTarget,
  principal: CommandPrincipal,
  status: SessionCommandStatus,
): Promise<SessionRow | SyncSubmitRefusal> {
  if (onBehalfOfUser(principal) === null) return conflict('no-accountable-member')
  if (target.kind !== 'session') return { kind: 'target-not-found' }
  const row = await liveRow(store, target.id)
  if (row === undefined) return { kind: 'target-not-found' }
  if (row.status !== 'live' && row.status !== 'starting') {
    return conflict(commandReasonText(status, 'not_running') ?? 'The session is not running.')
  }
  if (row.handoffTargetMachineId) {
    return conflict(commandReasonText(status, 'handoff-open') ?? 'The session is moving.')
  }
  if (!(await mayUseMachine(store, principal, row.machineId))) return { kind: 'unauthorized' }
  return row
}

const isRow = (value: SessionRow | SyncSubmitRefusal): value is SessionRow =>
  'id' in value && 'machineId' in value

/** A configure's command, or no command when the row already holds the pair (3c). */
export async function buildSessionConfigure(
  store: SessionStore,
  input: SessionConfigureInput,
  target: EffectTarget,
  principal: CommandPrincipal,
  now: number = Date.now(),
): Promise<RequestedCommand<SessionConfigureCommandBody> | RequestAnswered | SyncSubmitRefusal> {
  const row = await runningRow(store, target, principal, sessionConfigureStatus)
  if (!isRow(row)) return row
  const model = input.model?.trim() || undefined
  const effort = input.effort?.trim() || undefined
  if (model === undefined && effort === undefined) {
    return { kind: 'invalid', details: ['input.model', 'input.effort'] }
  }
  const partition = sessionPartition(row.id)
  const holds =
    (model === undefined || row.requestedModel === model) &&
    (effort === undefined || row.requestedEffort === effort)
  if (
    holds &&
    (await store.machineCommands.openOfKindInPartition(partition, SESSION_CONFIGURE_KIND)) ===
      undefined
  ) {
    // Nothing to change and nothing on its way that could change it: today's grant of a pair
    // the session already holds, without asking the machine.
    const granted = {
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
    }
    return {
      machineId: row.machineId,
      answered: {
        ok: true,
        effective: 'next-turn',
        granted,
      } satisfies SessionConfigureCommandResult,
    }
  }
  const startBy = now + SESSION_MODEL_COMMAND_START_WITHIN_MS
  return {
    machineId: row.machineId,
    partition,
    body: {
      sessionId: row.id,
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      notAfter: startBy,
    },
    startBy,
  }
}

/** A compaction's command. */
export async function buildSessionCompact(
  store: SessionStore,
  target: EffectTarget,
  principal: CommandPrincipal,
  now: number = Date.now(),
): Promise<RequestedCommand<SessionCompactCommandBody> | SyncSubmitRefusal> {
  const row = await runningRow(store, target, principal, sessionCompactStatus)
  if (!isRow(row)) return row
  const startBy = now + SESSION_MODEL_COMMAND_START_WITHIN_MS
  return {
    machineId: row.machineId,
    partition: sessionPartition(row.id),
    body: { sessionId: row.id, notAfter: startBy },
    startBy,
  }
}

/** What the session's row answers to a granted change's write. */
export type GrantedWrite = 'updated' | 'absent' | 'condition-failed' | 'not-granted'

/**
 * A GRANTED CHANGE WRITES THE REQUESTED PAIR (the end handler). One column statement with the
 * row's tombstone condition, through the server's own writer, in the ending transaction; the
 * session's change reaches client apps and the machine process's resident copy through the
 * row. Any end but `succeeded` writes nothing. Never throws for what it can expect: a missing
 * session answers `absent`, a body or result of another shape `not-granted`.
 */
export async function writeGrantedModel(
  command: MachineCommandView,
  ctx: CommandEndedContext,
): Promise<GrantedWrite> {
  if (command.state !== 'succeeded') return 'not-granted'
  const body = SessionConfigureCommandBody.safeParse(command.body)
  const result = SessionConfigureCommandResult.safeParse(command.result)
  if (!body.success || !result.success) return 'not-granted'
  const model = result.data.granted.model?.trim() || undefined
  const effort = result.data.granted.effort?.trim() || undefined
  if (model === undefined && effort === undefined) return 'not-granted'
  const sessionId: SessionId = asSessionId(body.data.sessionId)
  const { store } = ctx
  return await asSystemWrite(
    async () =>
      await withWriteProvenance(
        { causationId: effectIdOfCommand(command.id) ?? command.id },
        async () => {
          const written = await ctx.ledger.writes.system('sessions.model-change').commit({
            write: async (scope: WriteScope) =>
              await store.sessions.updateColumns(scope, sessionId, {
                ...(model !== undefined ? { requestedModel: model } : {}),
                ...(effort !== undefined ? { requestedEffort: effort } : {}),
              }),
          })
          return written.result.kind
        },
      ),
  )
}

defineCommandKind<SessionConfigureCommandBody>({
  kind: SESSION_CONFIGURE_KIND,
  schema: SessionConfigureCommandBody,
  // The member who asked must still use the machine when it gets the change.
  recheck: 'use',
  status: {
    view: sessionConfigureStatus,
    about: (body): EffectTarget => ({ kind: 'session', id: body.sessionId }),
    request: {
      input: SessionConfigureInput as unknown as z.ZodType<SessionConfigureInput>,
      allowed: async (target, principal, { store }) =>
        await maySessionCommand(store, target, principal),
      build: async (input: SessionConfigureInput, target, principal, { store }) =>
        await buildSessionConfigure(store, input, target, principal),
    },
  },
})

onCommandEnded(SESSION_CONFIGURE_KIND, async (command, ctx) => {
  await writeGrantedModel(command, ctx)
})

defineCommandKind<SessionCompactCommandBody>({
  kind: SESSION_COMPACT_KIND,
  schema: SessionCompactCommandBody,
  recheck: 'use',
  status: {
    view: sessionCompactStatus,
    about: (body): EffectTarget => ({ kind: 'session', id: body.sessionId }),
    request: {
      input: SessionCompactInput,
      allowed: async (target, principal, { store }) =>
        await maySessionCommand(store, target, principal),
      build: async (_input: SessionCompactInput, target, principal, { store }) =>
        await buildSessionCompact(store, target, principal),
    },
  },
})
