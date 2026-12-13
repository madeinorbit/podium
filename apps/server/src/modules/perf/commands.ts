/**
 * THE JOIN — the two perf diagnostic contracts (L1) paired with the
 * `PerfRegistry` methods that implement them (L3), per ADR 3 D1.
 *
 * NAMED `commands.ts` AND NOT `registry.ts`, which every other family in this
 * cutover uses, because this module's `registry.ts` is already taken by the
 * PerfRegistry itself — the switch-latency ring [POD-701]. Two different things
 * called "registry" in one directory is how a reader ends up importing the wrong
 * one, so the newcomer yields the name.
 *
 * ---------------------------------------------------------------------------
 * THE SERVICE BUNDLE CARRIES THE TRANSPORT PRINCIPAL (POD-1230)
 * ---------------------------------------------------------------------------
 *
 * `perf.report` used to call `pushClientTrace(…, DEPLOYMENT)` because the handler
 * only saw the registry and /trpc was assumed to have no principal. That was
 * true when this table was written; it is not true now.
 *
 * `FamilyState.feedPrincipal` is already derived from the authenticated cookie
 * principal (`derived-family.ts` → `requestPrincipal` in `server.ts`). Handing
 * it here is the same pattern `files` uses for a multi-member selector: the
 * widening is VISIBLE on the family, the handler never sees a `ctx`, and the
 * attribution cannot come from the trace payload (ADR 3 Am1 D17). A client that
 * forges another session's id in the body still lands on ITS OWN partition.
 */

import {
  type AnyCommandContract,
  PERF_CONTRACT_NAMES,
  PERF_CONTRACTS,
  type PerfContractName,
  registryClassificationErrors,
  type TransportTag,
} from '@podium/commands'
import { createLogger } from '@podium/logger'
import type { LoopMinuteWire, MachineId, WorkspaceId } from '@podium/model'
import type { PerfProcess, Principal } from '@podium/protocol'
import type { LoopAccountingHandle } from '@podium/runtime/loop-accounting'
import { TRPCError } from '@trpc/server'
import type { z } from 'zod'
import { perfPrincipal } from './principal'
import type { PerfRegistry } from './registry'

const log = createLogger('server:perf')

/**
 * Exactly what the perf family reaches. `feedPrincipal` is the transport-
 * derived feed identity for this /trpc call — the same key the feed serving
 * path uses — or absent when the caller is not a user/agent (there is no
 * honest partition for a system principal's "switch trace").
 */
export interface PerfState {
  readonly perf: PerfRegistry
  /**
   * THE PROCESS THAT ANSWERS (POD-8164): every answer of this family names it, because every
   * number in it is that process's own and a reset resets only it. Absent only in a context a
   * test builds.
   */
  readonly process?: PerfProcess
  /** The workspace of this /trpc call's store: a report's partition is keyed by it. */
  readonly workspaceId: WorkspaceId
  /** Hosted callers may read and reset diagnostics of this workspace only. */
  readonly hosted?: boolean
  readonly feedPrincipal?: Principal
  /**
   * THIS PROCESS's event-loop rings, absent at profile level `off` (loop design
   * §7.2). Optional because absence is a real, expected state — at `off` nothing
   * is installed, so there is no handle to hand over — and `snapshot` omits its
   * whole `loop` section rather than reporting an idle loop it never measured.
   */
  readonly loopAccounting?: LoopAccountingHandle
  /**
   * The newest minute each DAEMON LINKED TO THIS PROCESS has reported, from the hosts service
   * of the workspace's live composition when this process holds it; none otherwise (POD-8164).
   *
   * REQUIRED, and a function rather than a value. Required so a test states what it stands
   * in for. A function because the map keeps changing after the bundle is built: every host
   * metrics push updates it, and a value captured at service-selection time would be a
   * snapshot of the wrong moment.
   */
  readonly loopMinutes: () => Record<MachineId, LoopMinuteWire>
}

/** The answering process, as an answer of this family names it (POD-8164). */
export const answeredBy = (state: Pick<PerfState, 'process'>): { process?: PerfProcess } =>
  state.process ? { process: state.process } : {}

export type PerfHandler<In, Out> = (state: PerfState, input: In) => Out

export interface PerfCommand {
  readonly contract: AnyCommandContract
  // biome-ignore lint/suspicious/noExplicitAny: heterogeneous table; each entry's
  // input type is pinned by its own contract through the `satisfies` below.
  readonly handler: PerfHandler<any, unknown>
}

export const PERF_COMMANDS_TRPC = {
  report: {
    contract: PERF_CONTRACTS.report,
    handler: ((state, input) => {
      // Transport principal only. The trace carries sessionId/issueId and those
      // MUST NOT decide the partition — a client could otherwise write into
      // another principal's ring (ADR 3 Am1 D17; POD-1230).
      if (state.feedPrincipal === undefined) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'authenticated feed principal required to report a client switch trace',
        })
      }
      state.perf.pushClientTrace(input, perfPrincipal(state.workspaceId, state.feedPrincipal))
      // Live visibility, MOVED VERBATIM from the router procedure it replaces:
      // one compact line per reported switch with the three slowest gaps between
      // consecutive marks (offsets are relative to t0). Kept because operators
      // read this line in the server log; a cutover that silently dropped it
      // would be a behaviour change wearing a refactor's clothes.
      const marks = [...input.marks].sort(
        (a: { atMs: number }, b: { atMs: number }) => a.atMs - b.atMs,
      )
      const gaps: { name: string; ms: number }[] = []
      let prevAt = 0
      for (const m of marks as { name: string; atMs: number }[]) {
        gaps.push({ name: m.name, ms: m.atMs - prevAt })
        prevAt = m.atMs
      }
      const slowest = gaps
        .sort((a, b) => b.ms - a.ms)
        .slice(0, 3)
        .map((g) => `${g.name}+${Math.round(g.ms)}ms`)
        .join(' ')
      log.info('client switch', {
        sessionId: input.sessionId,
        mode: input.mode,
        cold: input.cold,
        durationMs: input.totalMs,
        timedOut: input.timedOut,
        ...(slowest ? { slowest } : {}),
      })
      // Kept in THIS process's ring only (POD-8164): the answer names it.
      return { ok: true as const, ...answeredBy(state) }
    }) satisfies PerfHandler<z.infer<(typeof PERF_CONTRACTS)['report']['input']>, unknown>,
  },
  reset: {
    contract: PERF_CONTRACTS.reset,
    handler: ((state) => {
      // This process's registry only (POD-8164): the answer names the process it reset.
      if (state.hosted) state.perf.dropWorkspace(state.workspaceId)
      else state.perf.reset()
      return { ok: true as const, ...answeredBy(state) }
    }) satisfies PerfHandler<z.infer<(typeof PERF_CONTRACTS)['reset']['input']>, unknown>,
  },
} as const satisfies Record<PerfContractName, PerfCommand>

export type PerfCommandName = keyof typeof PERF_COMMANDS_TRPC

export const isPerfCommand = (name: string): name is PerfCommandName =>
  Object.hasOwn(PERF_COMMANDS_TRPC, name)

/** ADR 3 D3, default-closed. */
export function isPerfCommandExposedOn(name: string, transport: TransportTag): boolean {
  if (!isPerfCommand(name)) return false
  return PERF_COMMANDS_TRPC[name].contract.exposure.includes(transport)
}

export const perfCommandsOn = (transport: TransportTag): PerfCommandName[] =>
  PERF_CONTRACT_NAMES.filter((n) => isPerfCommandExposedOn(n, transport))

export const perfRegistryClassificationErrors = (): string[] =>
  registryClassificationErrors(Object.values(PERF_COMMANDS_TRPC).map((c) => c.contract))
