/**
 * THE DERIVED FILE SURFACE (POD-314) — `write` from the contract table, `read`
 * and `list` from the query table.
 *
 * The selector returns the three things this family reaches (see `registry.ts`),
 * so the widening past a single service is visible in the family rather than in
 * the builder.
 *
 * `write` IS A MACHINE COMMAND (POD-8060; an effect record since POD-6395). The
 * procedure is an adapter with the shipped input and answer: it keeps the root
 * gate, creates a `file.write` record through `sync.submit` as its caller
 * (`write-command.ts`), and waits for the RECORD in the database at most 30 s: a
 * re-read on each change notice of any process, with no effect runner and no
 * link. A save still waiting for its machine answers when it would give up; one
 * the machine has and has not confirmed answers so, never "saved".
 */

import { FILE_CONTRACTS } from '@podium/commands'
import { mintDeviceId } from '@podium/model'
import type { TRPCMutationProcedure } from '@trpc/server'
import type { z } from 'zod'
import type { SessionStore } from '../../store'
import type { EffectRow } from '../../store/effects'
import type { Context } from '../../trpc'
import {
  assertSurfaceMatchesDeclarations,
  derivedFamilyProcedures,
  familyState,
  type QueryProcedures,
} from '../derived-family'
import { awaitEffectSettled } from '../effects/await'
import { localRefreshOf } from '../local-refresh'
import type { DetailedSubmit } from '../sync-write/entry'
import { refusalAsTrpcError } from '../sync-write/route-adapter'
import { syncRoute } from '../write-routes/sync'
import { FILE_QUERIES } from './queries'
import {
  assertOwnsSessionFiles,
  assertReadableRoot,
  FILE_COMMANDS_TRPC,
  type FileState,
} from './registry'
import { FILE_WRITE_KIND, type FileWriteInput, fileWriteTarget } from './write-command'

/** How long `files.write` waits for its record; then it answers where the save stands. */
export const FILE_WRITE_WAIT_MS = 30_000

/** What `files.write` has always answered. */
export interface FileWriteAnswer {
  ok: boolean
  baseHash?: string
  conflict?: boolean
  error?: string
}

export type FileProcedures = QueryProcedures<typeof FILE_QUERIES> & {
  write: TRPCMutationProcedure<{
    meta: unknown
    input: z.input<(typeof FILE_CONTRACTS)['write']['input']>
    output: FileWriteAnswer
  }>
}

const fileState = (ctx: Context): FileState => {
  const state = familyState(ctx)
  return {
    rpc: state.modules.rpc,
    artifacts: state.services.issueArtifacts,
    repos: state.repos,
    access: state.privateAccess,
  }
}

/** A fresh effect id for one save. */
export const newFileEffectId = (): string => mintDeviceId('eff_')

const clock = (at: number): string => new Date(at).toISOString().slice(11, 16)

/** `files.write`'s answer for its record as it stands. */
export async function fileWriteAnswer(
  store: SessionStore,
  row: EffectRow | undefined,
): Promise<FileWriteAnswer> {
  const result = (row?.result ?? {}) as { baseHash?: string }
  const base = result.baseHash ? { baseHash: result.baseHash } : {}
  const machine = async () =>
    row?.machineId === undefined
      ? 'the machine'
      : ((await store.machines.getMachine(row.machineId))?.name ?? row.machineId)
  switch (row?.status) {
    case 'succeeded':
      return { ok: true, ...base }
    case 'failed':
      if (row.error?.code === 'conflict') return { ok: false, conflict: true, ...base }
      return { ok: false, error: row.error?.message || 'The save failed.' }
    case 'pending':
      // Not handed over yet: the machine is offline or busy; the command waits until its start-by.
      return {
        ok: false,
        error:
          row.deadlineAt === undefined
            ? `Waiting for ${await machine()}; the save is queued`
            : `Waiting for ${await machine()}; the save is queued until ${clock(row.deadlineAt)} UTC`,
      }
    case 'running':
      return {
        ok: false,
        error: `${await machine()} has the save and has not confirmed it yet. Check the file.`,
      }
    case undefined:
      return { ok: false, error: 'The save was not recorded.' }
    default:
      return { ok: false, error: row?.error?.message || `The save ended ${row?.status}.` }
  }
}

/** `files.write` through a `file.write` record, answering as the route always did. */
async function writeThroughCommand(
  ctx: Context,
  input: FileWriteInput,
  submit: (envelopeInput: unknown) => Promise<DetailedSubmit>,
): Promise<FileWriteAnswer> {
  // Resolve and authorize the exact dispatch target before recording the save.
  if ('root' in input) {
    const machineId = await assertReadableRoot(fileState(ctx), input.root, input.machineId)
    input = { ...input, machineId }
  } else {
    await assertOwnsSessionFiles(fileState(ctx), input.sessionId)
  }
  const store = familyState(ctx).store
  // A fresh envelope id: a save is never replayed (online-only, ADR 3 D18.3).
  const id = newFileEffectId()
  const { reply, cause } = await submit({
    id,
    kind: FILE_WRITE_KIND,
    target: fileWriteTarget(input),
    input,
  })
  if (reply.outcome !== 'applied') {
    if (cause !== undefined) throw cause
    throw refusalAsTrpcError('files.write', reply.refusal)
  }
  const row = await awaitEffectSettled(
    { repo: store.effects, localRefresh: localRefreshOf(store) },
    id,
    FILE_WRITE_WAIT_MS,
  )
  return await fileWriteAnswer(store, row)
}

/** THE DERIVED PROCEDURES, spread into `router.ts`'s `files` router. */
export const fileFamilyProcedures = (): FileProcedures => {
  const derived = derivedFamilyProcedures({
    family: 'files',
    service: (state) => ({
      rpc: state.modules.rpc,
      artifacts: state.services.issueArtifacts,
      repos: state.repos,
      access: state.privateAccess,
    }),
    queries: FILE_QUERIES,
  })
  const built = {
    ...derived,
    // Served under its contract, reaching `effects.create` (see the header).
    write: syncRoute({
      command: FILE_CONTRACTS.write,
      registration: 'effects.create',
      input: FILE_CONTRACTS.write.input,
      run: async ({ ctx, input, submit }) => await writeThroughCommand(ctx, input, submit),
    }),
  }
  assertSurfaceMatchesDeclarations('files', FILE_COMMANDS_TRPC, FILE_QUERIES, built)
  return built as unknown as FileProcedures
}
