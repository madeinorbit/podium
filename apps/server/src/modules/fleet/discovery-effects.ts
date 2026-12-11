/**
 * SCANS AS EFFECT RECORDS (ADR 12 D5 E2, POD-6396).
 *
 * Two one-off actions on a machine, each an effect record whose TARGET is
 * the machine and whose INPUT is the rest of the old route's input:
 *
 *  - `folder.scan`: walk one folder on the machine for repositories
 *    (`discovery.scanFolder`). Read only.
 *  - `machine.scan`: the tiered per-machine discovery (`discovery.scanMachine`,
 *    `repo-discovery.ts`), which auto-registers origin matches. The newest
 *    succeeded record IS the machine's last scan (`discovery.lastMachineScan`);
 *    the in-memory `running` / `lastResults` maps are gone. A scan asked for
 *    while the same scan already runs there joins that record. The server's
 *    own connect scans (no creator) stay off the feed: no device receives
 *    them (`effectOnFeed`, POD-6941).
 *
 * A clone was the third (`repo.clone`); it is the machine command of that name
 * since POD-8082 (`../repos/clone-command.ts`).
 *
 * PERMISSION: the caller needs machine `use` (the fleet contracts' verb),
 * checked live at create, cancel and dismiss. The server's own connect scan
 * runs as a system principal.
 *
 * RESULT: bounded. A scan keeps at most {@link MAX_KEPT} repositories and
 * diagnostics on the record and says how many it left out in one more
 * diagnostic, so the record (which every device of its creator receives) stays
 * small however big the disk.
 *
 * RECOVERY after a server stop: a scan writes nothing that matters if
 * repeated, so it is `failed` (`interrupted`): scan again.
 *
 * THE OLD ROUTES are adapters (`handlers.ts`): they create the record through
 * `sync.submit` as their caller, wait for it, and answer their old shapes.
 */

import { discoveryScanFolderInput, discoveryScanMachineInput } from '@podium/commands'
import {
  asMachineId,
  type EffectTarget,
  type GitDiscoveryDiagnosticWire,
  type MachineId,
  machineRejectionMessage,
  mintDeviceId,
} from '@podium/model'
import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import type { CommandPrincipal } from '../../command-principal'
import type { RegistryModules } from '../../relay'
import type { MachineDiscoveryResult, MachineRepoDiscovery } from '../../repo-discovery'
import type { EffectRow } from '../../store/effects'
import type { Context } from '../../trpc'
import {
  type CheckoutScanUnavailable,
  type ScanReposResult,
  scanCheckouts,
} from '../checkouts/query'
import { familyState } from '../derived-family'
import { defineEffectKind, type EffectKindContext } from '../effects/kinds'
import type { EffectOutcome } from '../effects/registry'
import { mayUseMachineByRows } from '../sessions/session-gate-rows'
import { NO_TARGET, type SyncWriteTarget } from '../sync-write/registry'
import { refusalAsTrpcError, submitFromRoute } from '../sync-write/route-adapter'

export const FOLDER_SCAN_KIND = 'folder.scan'
export const MACHINE_SCAN_KIND = 'machine.scan'

/** A scan that could not start within this is stale. */
export const MACHINE_EFFECT_DEADLINE_MS = 60_000

/** How long the old routes wait: one folder walk; four tiers. */
export const FOLDER_SCAN_WAIT_MS = 30_000
export const MACHINE_SCAN_WAIT_MS = 120_000

/** The most repositories (and, apart, diagnostics) a scan keeps on its record. */
export const MAX_KEPT = 500

/** The most worktrees one repository of a folder scan keeps. */
const MAX_WORKTREES = 50

export const FolderScanInput = discoveryScanFolderInput.omit({ machineId: true }).strict()
export type FolderScanInput = z.infer<typeof FolderScanInput>

export const MachineScanInput = discoveryScanMachineInput
  .omit({ machineId: true, deep: true })
  .extend({ deep: z.boolean() })
  .strict()
export type MachineScanInput = z.infer<typeof MachineScanInput>

export interface DiscoveryEffectDeps {
  modules(): RegistryModules
  discovery: MachineRepoDiscovery
}

/** The diagnostic that says what a bounded list left out. */
const leftOut = (count: number, what: string): GitDiscoveryDiagnosticWire => ({
  severity: 'warning',
  path: '',
  message: `${count} more ${what} not kept; scan a narrower folder to see them`,
})

function boundDiagnostics(
  diagnostics: readonly GitDiscoveryDiagnosticWire[],
  dropped: readonly GitDiscoveryDiagnosticWire[],
): GitDiscoveryDiagnosticWire[] {
  const kept = diagnostics.slice(0, MAX_KEPT)
  const out = [...kept, ...dropped]
  if (diagnostics.length > kept.length)
    out.push(leftOut(diagnostics.length - kept.length, 'diagnostics'))
  return out
}

/** A folder scan's result, bounded for its record. */
export function boundFolderScan(result: ScanReposResult): ScanReposResult {
  const repositories = result.repositories
    .slice(0, MAX_KEPT)
    .map((repo) =>
      repo.worktrees.length > MAX_WORKTREES
        ? { ...repo, worktrees: repo.worktrees.slice(0, MAX_WORKTREES) }
        : repo,
    )
  const dropped =
    result.repositories.length > MAX_KEPT
      ? [leftOut(result.repositories.length - MAX_KEPT, 'repositories')]
      : []
  return { repositories, diagnostics: boundDiagnostics(result.diagnostics, dropped) }
}

/** A machine scan's result, bounded for its record. */
export function boundMachineScan(result: MachineDiscoveryResult): MachineDiscoveryResult {
  const dropped =
    result.repos.length > MAX_KEPT ? [leftOut(result.repos.length - MAX_KEPT, 'repositories')] : []
  return {
    ...result,
    repos: result.repos.slice(0, MAX_KEPT),
    diagnostics: boundDiagnostics(result.diagnostics, dropped),
  }
}

const INTERRUPTED_SCAN: EffectOutcome = {
  status: 'failed',
  error: { code: 'interrupted', message: 'The server stopped during the scan; scan again.' },
}

/**
 * Machine `use` on the stored machines and grants (POD-8161: in any process). The server's own
 * scans are a system principal.
 */
const scanTarget = async (
  t: EffectTarget,
  principal: CommandPrincipal,
  ctx: EffectKindContext,
): Promise<SyncWriteTarget> => {
  if (t.kind !== 'machine') return undefined
  if (principal.kind === 'system') return NO_TARGET
  return (await mayUseMachineByRows(ctx.store, principal, asMachineId(t.id)))
    ? NO_TARGET
    : undefined
}

/** The scan kinds' request half (POD-8161). */
export const DISCOVERY_KINDS = [
  defineEffectKind<FolderScanInput>({
    kind: FOLDER_SCAN_KIND,
    input: FolderScanInput,
    deadlineMs: MACHINE_EFFECT_DEADLINE_MS,
    target: scanTarget,
  }),
  defineEffectKind<MachineScanInput>({
    kind: MACHINE_SCAN_KIND,
    input: MachineScanInput,
    deadlineMs: MACHINE_EFFECT_DEADLINE_MS,
    target: scanTarget,
  }),
] as const

export function registerDiscoveryEffects(deps: DiscoveryEffectDeps): void {
  const effects = deps.modules().effects
  if (effects === undefined) throw new Error('discovery effects: no effects module')
  const machines = () => deps.modules().machines

  const scanFailure = async (
    result: CheckoutScanUnavailable,
    machineId: MachineId,
  ): Promise<EffectOutcome> => ({
    status: 'failed',
    error: {
      code: result.reason === 'timeout' ? 'timeout' : 'refused',
      message:
        result.reason === 'machine-offline'
          ? machineRejectionMessage(
              await machines().machineName(machineId),
              'offline',
              'scan for repositories',
            )
          : result.message,
    },
  })

  const machineOf = (record: EffectRow) => asMachineId(record.target.id)

  effects.executors.register<FolderScanInput>({
    kind: FOLDER_SCAN_KIND,
    run: async (ctx) => {
      const machineId = machineOf(ctx.record)
      await ctx.stage('scanning')
      const result = await scanCheckouts(
        deps.modules().machineQueries,
        machineId,
        {
          roots: [ctx.input.path],
          includeHome: false,
          maxDepth: ctx.input.maxDepth ?? 6,
        },
        { signal: ctx.signal },
      )
      // Its process stops: the record stays running, and the next holder's recovery answers it
      // `interrupted` (the executor contract, `EffectRunContext.stopped`).
      if (ctx.stopped.aborted) return { status: 'running' }
      if ('reason' in result) return await scanFailure(result, machineId)
      return { status: 'succeeded', result: boundFolderScan(result) }
    },
    recover: async () => INTERRUPTED_SCAN,
  })

  effects.executors.register<MachineScanInput>({
    kind: MACHINE_SCAN_KIND,
    run: async (ctx) => {
      const machineId = machineOf(ctx.record)
      await ctx.stage('scanning')
      const result = await deps.discovery.scan(machineId, {
        deep: ctx.input.deep,
        ...(ctx.input.atPath === undefined ? {} : { atPath: ctx.input.atPath }),
      })
      if (ctx.stopped.aborted) return { status: 'running' }
      if (result.unavailable) return await scanFailure(result.unavailable, machineId)
      return { status: 'succeeded', result: boundMachineScan(result) }
    },
    recover: async () => INTERRUPTED_SCAN,
  })
}

/** A fresh effect id for one scan or a picker write. */
export const newMachineEffectId = (): string => mintDeviceId('eff_')

/**
 * The server's own machine scan (the connect-scan job), as an effect
 * record with no caller behind it. Joins the same scan when one already runs
 * there. Answers once the record has settled. Aborting leaves the effect for a later waiter.
 */
export async function connectScanThroughEffect(
  modules: RegistryModules,
  machineId: MachineId,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted()
  const effects = modules.effects
  if (effects === undefined) throw new Error('connect scan: no effects module')
  const target = { kind: 'machine', id: machineId } as const
  const input: MachineScanInput = { deep: false }
  const running = await effects.newestOnTarget(MACHINE_SCAN_KIND, target, 'active')
  const id =
    running !== undefined && sameScan(running, input)
      ? running.id
      : (
          await effects.createAsSystem({
            id: newMachineEffectId(),
            kind: MACHINE_SCAN_KIND,
            target,
            input,
            job: 'repo-discovery.connect-scan',
          })
        ).id
  const settled = await effects.awaitSettled(id, MACHINE_SCAN_WAIT_MS, signal)
  if (settled?.status === 'failed' || settled?.status === 'unknown') {
    throw new Error(`connect scan of ${machineId}: ${settled.error?.message ?? settled.status}`)
  }
}

/** Whether a running record is the same scan as this input (so a new one joins it). */
export function sameScan(row: EffectRow, input: MachineScanInput): boolean {
  const parsed = MachineScanInput.safeParse(row.input)
  return (
    parsed.success &&
    parsed.data.deep === input.deep &&
    (parsed.data.atPath ?? '') === (input.atPath ?? '')
  )
}

/**
 * An old route's record: created through `sync.submit` as its caller (or the
 * same scan already running there, for `machine.scan`), then waited for.
 * Throws the refusal the route always threw; answers the settled record.
 */
export async function runMachineEffect(
  ctx: Context,
  call: {
    readonly command: string
    readonly kind: string
    readonly machineId: MachineId
    readonly input: unknown
    readonly waitMs: number
    /** A record of this kind already running on the machine that this call may join. */
    readonly joins?: (row: EffectRow) => boolean
    /** The tRPC code of a failed record, by its error code. Default PRECONDITION_FAILED. */
    readonly failedCode?: (code: string | undefined) => 'BAD_REQUEST' | 'PRECONDITION_FAILED'
  },
): Promise<EffectRow> {
  const effects = familyState(ctx).services.effects
  const target = { kind: 'machine', id: call.machineId } as const
  const running =
    call.joins === undefined ? undefined : await effects.newestOnTarget(call.kind, target, 'active')
  let id = running !== undefined && call.joins?.(running) === true ? running.id : undefined
  if (id === undefined) {
    id = newMachineEffectId()
    const { reply, cause } = await submitFromRoute(ctx, {
      command: 'effects.create',
      input: { id, kind: call.kind, target, input: call.input },
    })
    if (reply.outcome !== 'applied') {
      if (call.failedCode && reply.refusal.kind === 'conflict' && reply.refusal.message) {
        throw new TRPCError({ code: call.failedCode('refused'), message: reply.refusal.message })
      }
      if (cause !== undefined) throw cause
      throw refusalAsTrpcError(call.command, reply.refusal)
    }
  }
  const row = await effects.awaitSettled(id, call.waitMs)
  if (row === undefined) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: `${call.command}: effect ${id} is gone`,
    })
  }
  switch (row.status) {
    case 'succeeded':
      return row
    case 'pending':
    case 'running':
      throw new TRPCError({
        code: 'TIMEOUT',
        message: `${call.command} is still running as effect ${id}; its status shows on your devices`,
      })
    case 'failed':
      throw new TRPCError({
        // The machine's own refusals (cannot host repositories, no GitHub CLI) are
        // the precondition answers the routes always gave.
        code: call.failedCode?.(row.error?.code) ?? 'PRECONDITION_FAILED',
        message:
          (row.result as { error?: string } | undefined)?.error ??
          row.error?.message ??
          `${call.command} failed`,
      })
    default:
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: `${call.command} ${row.status}: ${row.error?.message ?? ''}`.trim(),
      })
  }
}
