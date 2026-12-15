import {
  AutomationIdField,
  asUserId,
  IssueIdField,
  type MachineId,
  type SessionId,
  type TaskCostComparisonWire,
} from '@podium/model'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import { loadConfig } from '@podium/runtime/config'
import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import { getFeatureStates } from '../features'
import type { FamilyState } from './derived-family'
import { defineQuery } from './query-table'
import { QUOTA_HISTORY_DEFAULT_DAYS } from './quota-history/service'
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
      await s.services.memory.search({ kind: 'user', id: asUserId(s.caller.userId) }, input),
  ),
} as const

// ---------------------------------------------------------------------------
// usage · quota · features
// ---------------------------------------------------------------------------

export const USAGE_QUERIES = {
  /** Hour×model token buckets for the last 7 days, harvested from harness
   *  transcripts on the dev machine (the `usage.read` machine query, POD-8163).
   *  Window math (5h/weekly/cost) is client-side.
   *
   *  Also folds per-task cost on the way out; see `usage-summary.ts`. Clients
   *  with topics get the same answer pushed on `account.quota` (POD-5798). */
  summary: q(noInput, async (s) => {
    try {
      return await readUsageSummary({
        queries: s.services.machineQueries,
        linkedHere: (machineId) => s.services.sessionRecordLive.linkedHere(machineId),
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
    async (s, input) => await ownSessionCostsOnly(s, await s.services.costs.task(input.issueId)),
  ),
  /** One task total plus its all-time own-cost comparison, on request. */
  taskComparison: q(
    z.object({
      issueId: IssueIdField,
      includeSessions: z.boolean().optional(),
    }),
    async (s, input): Promise<TaskCostComparisonWire> => {
      const comparison = await s.services.costs.taskComparison(input.issueId, input.includeSessions)
      return { ...comparison, task: await ownSessionCostsOnly(s, comparison.task) }
    },
  ),
  /** Every task with a stored figure — the sheet's ranked table, and the cohort
   *  the "×median" rate is computed against. OWN cost per task, not rolled up:
   *  a rolled-up parent beside its own children counts the same money twice
   *  down one column. */
  tasks: q(noInput, async (s) => await s.services.costs.tasks(s.caller.userId)),
} as const

/** The machines the caller looks after: their native logins are the caller's. */
async function custodyMachines(s: FamilyState): Promise<ReadonlySet<MachineId>> {
  const standing = await s.privateAccess.machineStanding()
  return new Set([...standing].filter(([, kind]) => kind === 'custody').map(([id]) => id))
}

export const QUOTA_QUERIES = {
  /** Explicit recheck: ask only the machines in the person's custody. */
  refresh: q(noInput, async (s) => {
    const member = asUserId(s.caller.userId)
    return await Promise.all(
      [...(await custodyMachines(s))].map(async (machineId) => ({
        machineId,
        ...(await s.services.machineQueries.ask(
          MACHINE_QUERY_KINDS.machineRefresh,
          machineId,
          { what: ['quota'] },
          { member },
        )),
      })),
    )
  }),
  /** Last reported quota of the caller's machines, including offline machines. */
  summary: q(
    noInput,
    async (s) => await s.store.quotaHistory.readings([...(await custodyMachines(s))]),
  ),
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
    getFeatureStates(await s.services.settings.getSettings(), loadConfig()),
  ),
} as const

// ---------------------------------------------------------------------------
// The reads of families whose WRITES another issue already derived
// ---------------------------------------------------------------------------

/** POD-735 derived the four automation writes; these two reads stayed
 *  hand-written for the same reason. */
export const AUTOMATION_QUERIES = {
  list: q(
    noInput,
    async (s) => await s.services.automations.listForUser(asUserId(s.caller.userId)),
  ),
  runs: q(
    z.object({
      automationId: z.string().min(1).max(4096).pipe(AutomationIdField),
      limit: z.number().int().optional(),
    }),
    async (s, input) =>
      await s.services.automations.runsForUser(
        asUserId(s.caller.userId),
        input.automationId,
        input.limit,
      ),
  ),
} as const
