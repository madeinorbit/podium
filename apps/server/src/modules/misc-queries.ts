import {
  AutomationIdField,
  asUserId,
  IssueIdField,
  type MachineId,
  type SessionId,
  type TaskCostComparisonWire,
} from '@podium/model'
import { loadConfig } from '@podium/runtime/config'
import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import { getFeatureStates } from '../features'
import type { FamilyState } from './derived-family'
import { defineQuery } from './query-table'
import { QUOTA_HISTORY_DEFAULT_DAYS, recordQuotaSamples } from './quota-history/service'
import { readUsageSummary, UsageAttributionUnavailable } from './usage-summary'

const q = defineQuery<FamilyState>()
const noInput = z.object({}).passthrough().optional()

// ---------------------------------------------------------------------------
// search
// ---------------------------------------------------------------------------

export const SEARCH_QUERIES = {
  /** Omni-search (docs/spec/search-v1.md §2.4): one ranked, typed result list
   *  across transcripts/issues/conversations/sessions/settings. Wire shape:
   *  SearchResultWire (@podium/protocol). */
  query: q(
    z.object({
      text: z.string().min(1).max(256),
      limit: z.number().int().positive().max(100).optional(),
    }),
    async (s, input) =>
      await s.modules.memory.search({ kind: 'user', id: asUserId(s.caller.userId) }, input),
  ),
} as const

// ---------------------------------------------------------------------------
// usage · quota · features
// ---------------------------------------------------------------------------

export const USAGE_QUERIES = {
  /** Hour×model token buckets for the last 7 days, harvested from harness
   *  transcripts on the dev machine. Window math (5h/weekly/cost) is
   *  client-side.
   *
   *  Also folds per-task cost on the way out; see `usage-summary.ts`. Clients
   *  with topics get the same answer pushed on `account.quota` (POD-5798). */
  summary: q(noInput, async (s) => {
    try {
      return await readUsageSummary({
        rpc: s.modules.rpc,
        store: s.store,
        privateAccess: s.privateAccess,
        userId: s.caller.userId,
      })
    } catch (err) {
      if (err instanceof UsageAttributionUnavailable) {
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: err.message })
      }
      throw err
    }
  }),
} as const

// ---------------------------------------------------------------------------
// cost — what a task cost (POD-1858)
// ---------------------------------------------------------------------------

/** A task's cost breakdown names each session that spent: the caller is shown
 *  only its OWN sessions' lines (POD-6284). The task's totals are the task's. */
async function ownSessionCostsOnly<T extends { sessions: Array<{ sessionId: SessionId | null }> }>(
  s: FamilyState,
  task: T,
): Promise<T> {
  const own = await Promise.all(
    task.sessions.map(
      async (line) =>
        line.sessionId !== null && (await s.privateAccess.ownsSession(line.sessionId)),
    ),
  )
  return { ...task, sessions: task.sessions.filter((_, index) => own[index] === true) }
}

export const COST_QUERIES = {
  /** One task's accounting: own cost, rollup over ALL descendants, descendant
   *  count, the per-session breakdown, and which of the four states it is in.
   *  Own and rollup are returned separately because the UI draws a labelled
   *  split and cannot derive one from the other.
   *
   *  Tokens are priced through the shared model/cost-pricing table. Transcript
   *  presence is a bounded daemon metadata check; no transcript content is read. */
  task: q(
    z.object({ issueId: IssueIdField }),
    async (s, input) => await ownSessionCostsOnly(s, await s.modules.costs.task(input.issueId)),
  ),
  /** One task total plus its all-time own-cost comparison, on request. */
  taskComparison: q(
    z.object({
      issueId: IssueIdField,
      includeSessions: z.boolean().optional(),
    }),
    async (s, input): Promise<TaskCostComparisonWire> => {
      const comparison = await s.modules.costs.taskComparison(input.issueId, input.includeSessions)
      return { ...comparison, task: await ownSessionCostsOnly(s, comparison.task) }
    },
  ),
  /** Every task with a stored figure — the sheet's ranked table, and the cohort
   *  the "×median" rate is computed against. OWN cost per task, not rolled up:
   *  a rolled-up parent beside its own children counts the same money twice
   *  down one column. */
  tasks: q(noInput, async (s) => await s.modules.costs.tasks()),
} as const

/** The machines the caller looks after: their native logins are the caller's. */
async function custodyMachines(s: FamilyState): Promise<ReadonlySet<MachineId>> {
  const standing = await s.privateAccess.machineStanding()
  return new Set([...standing].filter(([, kind]) => kind === 'custody').map(([id]) => id))
}

export const QUOTA_QUERIES = {
  /** Per-agent plan-quota (5h/weekly % used + reset times), read live on the
   *  daemon host from each agent's own usage endpoint. Fans out to every online
   *  machine (each runs its agents under its own account) — one entry per
   *  machine. Distinct from `usage`, which is transcript-harvested token-cost
   *  analytics.
   *
   *  ALSO WRITES (POD-1571), and deliberately: every reading served here is
   *  folded into the window ledger on the way out, so an open tab adds
   *  resolution the 15-minute sampler alone would miss. It stays a `query`
   *  because the write is a fold of what was just read — no caller input reaches
   *  it, nothing is created, and the same fold runs whether or not anyone asks.
   *  Best-effort: a failed fold never fails the read. */
  summary: q(noInput, async (s) => {
    const machines = await s.modules.rpc.agentQuotaAll()
    await recordQuotaSamples(
      s.store.quotaHistory,
      machines,
      undefined,
      async (machineId) => await s.store.machines.custodian(machineId),
    )
    // A machine's plan quota is the quota of its native logins, and those
    // belong to the person who looks after the machine (POD-6300; design
    // §4.6). Every reading is folded into the ledger above, but the caller is
    // shown only the machines in its own custody: a `use` grant on someone
    // else's machine does not make that person's plan the caller's.
    const custody = await custodyMachines(s)
    return machines.filter((machine) => custody.has(machine.machineId))
  }),
  /** The window ledger: one entry per run of a plan window, oldest first, over
   *  the requested lookback. `peakPercent` is what a window came to before it
   *  reset — the whole point of the series. See `viewmodels/quota-history`. */
  history: q(
    z.object({ days: z.number().int().positive().max(365).optional() }).optional(),
    async (s, input) => {
      const days = input?.days ?? QUOTA_HISTORY_DEFAULT_DAYS
      const now = Date.now()
      // A window ledger row is keyed by the provider account, not by machine
      // (POD-6284's seam), so it records its owner when it opens: the custodian
      // of the machine that reported it (POD-6300). It stays theirs after the
      // login or the machine is gone, and nobody else's.
      return await s.store.quotaHistory.listFor(
        asUserId(s.caller.userId),
        now - days * 24 * 60 * 60 * 1000,
        now,
      )
    },
  ),
} as const

export const FEATURE_QUERIES = {
  /** Experimental feature flags — the CLI's read; the apps resolve flags from welcome and the instance record. */
  state: q(noInput, async (s) =>
    getFeatureStates(await s.modules.settings.getSettings(), loadConfig()),
  ),
} as const

// ---------------------------------------------------------------------------
// The reads of families whose WRITES another issue already derived
// ---------------------------------------------------------------------------

/** POD-735 derived the four automation writes; these two reads stayed
 *  hand-written for the same reason. */
export const AUTOMATION_QUERIES = {
  list: q(noInput, async (s) => await s.modules.automations.listForUser(asUserId(s.caller.userId))),
  runs: q(
    z.object({
      automationId: z.string().min(1).pipe(AutomationIdField),
      limit: z.number().int().optional(),
    }),
    async (s, input) =>
      await s.modules.automations.runsForUser(
        asUserId(s.caller.userId),
        input.automationId,
        input.limit,
      ),
  ),
} as const
