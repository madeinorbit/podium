/**
 * `repos.cloneGithub`, THE PERSON'S CLONE ROUTE, OVER THE `repo.clone` COMMAND (POD-8082).
 *
 * The route keeps its input and its answer (`{ path, repos }`). It refuses a machine that can not
 * hold repositories at once, from its row, with the sentence of the one repository-host check;
 * then it creates the `repo.clone` record through `sync.submit` as its caller, and waits for the
 * RECORD in the database: a re-read on each change notice of any process, with no effect runner,
 * no link and no promise of the machine process. A clone still waiting for its machine, or still
 * running, when the wait runs out answers what the record says ("Waiting for <machine>
 * (offline)", "Cloning…"); the clone goes on, and its record shows how it ends.
 */
import type { MachineId } from '@podium/model'
import { commandStatusText, repoCloneStatus } from '@podium/protocol/command-status'
import { TRPCError } from '@trpc/server'
import type { SessionStore } from '../../store'
import type { EffectRow } from '../../store/effects'
import { normalizeRepoPath } from '../../store/repos'
import type { Context } from '../../trpc'
import { familyState } from '../derived-family'
import { awaitEffectSettled } from '../effects/await'
import { newMachineEffectId } from '../fleet/discovery-effects'
import { localRefreshOf } from '../local-refresh'
import { refusalAsTrpcError, submitFromRoute } from '../sync-write/route-adapter'
import { REPO_CLONE_KIND, type RepoCloneInput } from './clone-command'

/** How long the route waits for its clone's record; then it answers where the clone stands. */
export const REPO_CLONE_WAIT_MS = 180_000

/** What the record says now, as the person reads it: its line, then its detail. */
export async function cloneRecordText(store: SessionStore, row: EffectRow): Promise<string> {
  const machine =
    row.machineId === undefined ? undefined : await store.machines.getMachine(row.machineId)
  const text = commandStatusText(repoCloneStatus, {
    kind: row.kind,
    status: row.status,
    ...(row.stage === undefined ? {} : { stage: row.stage }),
    ...(row.error === undefined ? {} : { error: row.error }),
    ...(row.result === undefined ? {} : { result: row.result }),
    cancelRequested: row.cancelRequested,
    ...(row.deadlineAt === undefined ? {} : { deadline: new Date(row.deadlineAt).toISOString() }),
    machineOnline: machine?.availability?.daemon,
    ...(machine?.name === undefined ? {} : { machineName: machine.name }),
  })
  return [text.line, ...(text.detail ?? [])].join('\n')
}

/** The clone's path, once its record succeeded; else the route's error with the record's words. */
export async function cloneAnswer(
  store: SessionStore,
  id: string,
  row: EffectRow | undefined,
): Promise<string> {
  if (row === undefined) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: `repos.cloneGithub: the clone ${id} was not recorded`,
    })
  }
  const message = await cloneRecordText(store, row)
  switch (row.status) {
    case 'succeeded': {
      const path = (row.result as { path?: unknown } | undefined)?.path
      if (typeof path === 'string') return path
      throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message })
    }
    case 'pending':
    case 'running':
      // Still waiting for its machine, or still cloning: it goes on; its record shows the end.
      throw new TRPCError({ code: 'TIMEOUT', message })
    case 'cancelled':
      throw new TRPCError({ code: 'CONFLICT', message })
    default:
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message })
  }
}

/** `repos.cloneGithub` through a `repo.clone` record, answering as the route always did. */
export async function cloneThroughCommand(
  ctx: Context,
  input: { readonly machineId: MachineId } & RepoCloneInput,
): Promise<string> {
  const state = familyState(ctx)
  // From the row, as the record's own build asks: no liveness, an offline machine waits.
  await state.services.machines.requireRepoHostStructure(
    input.machineId,
    normalizeRepoPath(input.destination),
  )
  const id = newMachineEffectId()
  const { reply, cause } = await submitFromRoute(ctx, {
    command: 'effects.create',
    input: {
      id,
      kind: REPO_CLONE_KIND,
      target: { kind: 'machine', id: input.machineId },
      input: { repository: input.repository, destination: input.destination },
    },
  })
  if (reply.outcome !== 'applied') {
    if (cause !== undefined) throw cause
    throw refusalAsTrpcError('repos.cloneGithub', reply.refusal)
  }
  const store = state.store
  const row = await awaitEffectSettled(
    { repo: store.effects, localRefresh: localRefreshOf(store) },
    id,
    REPO_CLONE_WAIT_MS,
  )
  return await cloneAnswer(store, id, row)
}
