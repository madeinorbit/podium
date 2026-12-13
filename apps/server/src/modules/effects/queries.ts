/**
 * `effects.wait` AND `effects.list` (POD-8015, design POD-8010 Q7): the command line app's reads
 * of a machine command's record. The other client apps read the synced record; the command line
 * app has no replica, so it asks these.
 *
 * - `wait` answers the record once it has ended, or once its revision is past `afterRevision`,
 *   or as it stands when `waitMs` (at most 25 s) runs out. It holds no transaction while it
 *   waits: `awaitEffect` reads the table and is woken by the change notice of any process. The
 *   command line app calls it in a loop until its own `--wait` time is over.
 * - `list` answers the command-backed records on an issue or a session, or of a machine, newest
 *   first, each one the caller may act on.
 *
 * Both check the caller with the target check of a cancel: a record the caller may not act on
 * and one that does not exist answer alike.
 */

import type { EffectRecordWire, MachineId, SessionId } from '@podium/model'
import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import type { ApiServices } from '../../api-services'
import { type CommandPrincipal, onBehalfOfUser } from '../../command-principal'
import { isPrivateOwner } from '../../private-resources'
import type { SessionStore } from '../../store'
import type { EffectRow } from '../../store/effects'
import type { FamilyState } from '../derived-family'
import { localRefreshOf } from '../local-refresh'
import type { MachineCommandKinds } from '../machine-commands'
import { defineQuery } from '../query-table'
import { awaitEffect } from './await'
import { effectRecordOf } from './feed'
import type { EffectKindContext, EffectKinds } from './kinds'
import type { EffectPublication } from './published-input'
import { effectRecordTarget } from './sync-write'

/** The longest one `effects.wait` call waits. */
export const EFFECT_WAIT_MAX_MS = 25_000
/** The most records one `effects.list` answers. */
export const EFFECT_LIST_MAX = 50

export const EffectsWaitInput = z
  .object({
    id: z.string().min(1).max(128),
    waitMs: z.number().int().min(0).max(EFFECT_WAIT_MAX_MS),
    /** Answer once the record's revision is past this one: the caller has seen it. */
    afterRevision: z.number().int().min(0).optional(),
  })
  .strict()
export type EffectsWaitInput = z.infer<typeof EffectsWaitInput>

export const EffectsListInput = z.union([
  z.object({ issueId: z.string().min(1).max(128) }).strict(),
  z.object({ sessionId: z.string().min(1).max(128) }).strict(),
  z.object({ machineId: z.string().min(1).max(128) }).strict(),
])
export type EffectsListInput = z.infer<typeof EffectsListInput>

/** What the command line app reads of one record. */
export interface CommandRecordReply {
  readonly record: EffectRecordWire
  /**
   * Whether the record's machine has a daemon link, from the machine's SAVED row
   * (`machines.availability_json`), never from this process's links: an api process holds
   * none. `undefined` when the machine never saved one.
   */
  readonly machineOnline: boolean | undefined
  readonly machineName: string | undefined
}

export interface CommandRecordReadDeps {
  readonly store: SessionStore
  readonly services: () => ApiServices
  /** How each kind publishes its input on the record a caller reads. */
  readonly published: EffectPublication
  /** Who may read a record of an effect kind: its request half (POD-8161). */
  readonly effectKinds: EffectKinds
  readonly kindContext: () => EffectKindContext
  readonly kinds?: MachineCommandKinds
}

async function replyOf(deps: CommandRecordReadDeps, row: EffectRow): Promise<CommandRecordReply> {
  const machineId = row.machineId ?? (await machineNamedBy(deps, row))
  const machine =
    machineId === undefined ? undefined : await deps.store.machines.getMachine(machineId)
  return {
    record: effectRecordOf(row, deps.published),
    machineOnline: machine?.availability?.daemon,
    machineName: machine?.name,
  }
}

/** The machine a server-run record waits for, by its kind (POD-8365: a start's, an issue's work). */
async function machineNamedBy(
  deps: CommandRecordReadDeps,
  row: EffectRow,
): Promise<MachineId | undefined> {
  const kind = deps.effectKinds.get(row.kind)
  if (kind?.machine === undefined) return undefined
  const input = kind.input.safeParse(row.input)
  return input.success ? await kind.machine(input.data, row, deps.kindContext()) : undefined
}

const notFound = (): TRPCError =>
  new TRPCError({ code: 'NOT_FOUND', message: 'No such command, or you may not see it.' })

/**
 * A RECORD ABOUT A SESSION IS ITS OWNER'S, OR ITS WRITER'S (POD-8700). Sessions are private
 * (design §2.3, POD-6283), and a kind's own target check does not always say so: a handoff
 * asks only that the session exists, and a launch passes while its session row is not there
 * yet. So a read of a record that targets a session also needs the person behind the caller
 * to own that session (`isPrivateOwner`, the feed's rule) or to have written the record. One
 * owner read per session a call asks about, memoised for a list.
 */
type SessionReachMemo = Map<string, Promise<boolean>>

const reachesRecordSession = async (
  deps: CommandRecordReadDeps,
  row: EffectRow,
  principal: CommandPrincipal,
  memo: SessionReachMemo,
): Promise<boolean> => {
  if (row.target.kind !== 'session' || principal.kind === 'system') return true
  const human = onBehalfOfUser(principal)
  if (human !== null && row.createdBy === human) return true
  const sessionId = row.target.id
  let owned = memo.get(sessionId)
  if (owned === undefined) {
    owned = deps.store.sessions
      .getSession(sessionId as SessionId)
      .then((session) => isPrivateOwner(human, session?.ownerUserId))
    memo.set(sessionId, owned)
  }
  return await owned
}

const allowed = async (
  deps: CommandRecordReadDeps,
  row: EffectRow | undefined,
  principal: CommandPrincipal,
  memo: SessionReachMemo = new Map(),
): Promise<boolean> =>
  row !== undefined &&
  (await effectRecordTarget(
    {
      repo: deps.store.effects,
      effectKinds: deps.effectKinds,
      kindContext: deps.kindContext,
      store: deps.store,
      services: deps.services,
      ...(deps.kinds ? { kinds: deps.kinds } : {}),
    },
    row,
    principal,
  )) !== undefined &&
  (await reachesRecordSession(deps, row, principal, memo))

/** `effects.wait`. */
export async function waitForRecord(
  deps: CommandRecordReadDeps,
  principal: CommandPrincipal,
  input: EffectsWaitInput,
  signal?: AbortSignal,
): Promise<CommandRecordReply> {
  if (!(await allowed(deps, await deps.store.effects.get(input.id), principal))) throw notFound()
  const after = input.afterRevision
  const row = await awaitEffect(
    { repo: deps.store.effects, localRefresh: localRefreshOf(deps.store) },
    input.id,
    (current) => after !== undefined && current.revision > after,
    input.waitMs,
    signal,
  )
  if (row === undefined || row.deletedAt !== undefined) throw notFound()
  return await replyOf(deps, row)
}

/** `effects.list`. */
export async function listCommandRecords(
  deps: CommandRecordReadDeps,
  principal: CommandPrincipal,
  input: EffectsListInput,
): Promise<CommandRecordReply[]> {
  const rows = await deps.store.effects.listCommandRecords(
    'machineId' in input
      ? { machineId: input.machineId as MachineId }
      : 'issueId' in input
        ? { target: { kind: 'issue', id: input.issueId } }
        : { target: { kind: 'session', id: input.sessionId } },
    EFFECT_LIST_MAX,
  )
  const out: CommandRecordReply[] = []
  const memo: SessionReachMemo = new Map()
  for (const row of rows) {
    if (await allowed(deps, row, principal, memo)) out.push(await replyOf(deps, row))
  }
  return out
}

const q = defineQuery<FamilyState>()

function commandRecords(s: FamilyState) {
  return s.services.effects.commandRecords
}

export const EFFECT_QUERIES = {
  wait: q(
    EffectsWaitInput,
    async (s, input, options) => await commandRecords(s).wait(s.principal, input, options?.signal),
    ['trpc', 'relay'],
  ),
  list: q(EffectsListInput, async (s, input) => await commandRecords(s).list(s.principal, input), [
    'trpc',
    'relay',
  ]),
} as const
