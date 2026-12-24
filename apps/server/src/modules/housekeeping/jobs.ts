/** One bounded run, using the worker's own store and Ledger. */
import { asAutomationId, asIssueId, asMachineId, asSessionId } from '@podium/model'
import {
  APPLIED_MUTATION_PRUNE_BATCH_ROWS,
  AUTO_ARCHIVE_READ_WINDOW_MS,
  CHANGE_KEEP_ROWS,
  CHANGE_MAX_AGE_MS,
  CHANGE_PRUNE_BATCH_ROWS,
  connectScanRunKey,
  EVENT_PRUNE_BATCH_ROWS,
  EVENT_RETENTION_MAX_AGE_DAYS,
  EVENT_RETENTION_MAX_ROWS,
  MAINTENANCE_COMMAND_MAX_AGE_MS,
  MAINTENANCE_COMMAND_PRUNE_BATCH_ROWS,
  PROJECTOR_LAG_CHECK_EVERY_MS,
  PROJECTOR_LAG_MAX_ROWS,
  QUEUED_MESSAGE_MAX_AGE_MS,
  worktreeGcRunKey,
} from '@podium/protocol'
import { attributionOf, systemPrincipal } from '../../command-principal'
import { composedLedgerOf } from '../../ledger-composition'
import { STEWARD_CURSOR_KEY, STEWARD_EVENT_LIMIT } from '../../steward'
import type { SessionStore } from '../../store'
import { moved } from '../../store/messages'
import { SETTINGS_AUDIT_MAX_AGE_MS } from '../../store/settings-audit'
import { boundMachineScan, MACHINE_SCAN_KIND, newMachineEffectId } from '../fleet/discovery-effects'
import { tryObservedWorktreeGc } from '../issues/service/worktree-gc'
import { type JobKinds, type JobOutcome, type JobRunContext, jobKinds } from '../jobs/kinds'
import { expireQueuedInput, queuedExpiryPlan } from '../sessions/custody-command'
import { APPLIED_MUTATIONS_MAX_AGE_MS } from '../sessions/session-shared'
import { runProjectorLag } from './projector-lag-job'
import {
  HOUSEKEEPING_INTERVAL_MS,
  HOUSEKEEPING_NAMES,
  type HousekeepingName,
  housekeepingJob,
  type NoPayloadHousekeepingName,
  scheduleHousekeeping,
} from './schedule'

const DAY_MS = 24 * 60 * 60_000
export const HOUSEKEEPING_BATCHES: Readonly<Record<HousekeepingName, number>> = {
  'message-expiry': 100,
  'event-log-prune': EVENT_PRUNE_BATCH_ROWS,
  'change-log-prune': CHANGE_PRUNE_BATCH_ROWS,
  'maintenance-commands-prune': MAINTENANCE_COMMAND_PRUNE_BATCH_ROWS,
  'applied-mutations-prune': APPLIED_MUTATION_PRUNE_BATCH_ROWS,
  'queued-messages-expiry': 100,
  'issue-auto-archive': 1,
  'session-auto-archive': 1,
  'worktree-gc': 1,
  'automation-fires': 1,
  'steward-poll': STEWARD_EVENT_LIMIT,
  'connect-scans': 1,
  'projector-lag': PROJECTOR_LAG_MAX_ROWS + 1,
}
const full = (n: number, max: number): JobOutcome => (n >= max ? 'more' : 'done')
const at = (deadline: number | undefined): JobOutcome =>
  deadline === undefined ? 'done' : { again: { at: deadline } }
function writer(store: SessionStore, origin: 'effects.system' | 'housekeeping' = 'housekeeping') {
  const composition = composedLedgerOf(store)
  if (!composition) throw new Error('housekeeping needs its workspace ledger composition')
  return composition.writes.system(origin)
}

export async function runHousekeeping(
  name: NoPayloadHousekeepingName,
  ctx: JobRunContext<undefined>,
  nowMs = Date.now(),
): Promise<JobOutcome | undefined> {
  const store = ctx.store
  if (!store) throw new Error(`${ctx.kind} requires a workspace`)
  const now = new Date(nowMs).toISOString()
  if (name === 'event-log-prune')
    return await ctx.commit(
      async () => {
        const plan = await store.events.planEventPrune({
          maxAgeDays: EVENT_RETENTION_MAX_AGE_DAYS,
          maxRows: EVENT_RETENTION_MAX_ROWS,
        })
        const events = await store.events.pruneEventBatch(plan, ctx.maxItems)
        // The security trail's retention rides the same run (POD-8457): 400 days.
        const audit = await store.settingsAudit.pruneOlderThan(
          new Date(nowMs - SETTINGS_AUDIT_MAX_AGE_MS).toISOString(),
          ctx.maxItems,
        )
        return Math.max(events, audit)
      },
      (n) => full(n, ctx.maxItems),
    )
  if (name === 'change-log-prune')
    return await ctx.commit(
      async () => {
        const plan = await store.sync.planChangePrune({
          keepRows: CHANGE_KEEP_ROWS,
          maxAgeMs: CHANGE_MAX_AGE_MS,
          now: nowMs,
        })
        return await store.sync.pruneChangeBatch(plan, ctx.maxItems)
      },
      (n) => full(n, ctx.maxItems),
    )
  if (name === 'maintenance-commands-prune')
    return await ctx.commit(
      () =>
        store.maintenance.pruneCommandsBatch(
          new Date(nowMs - MAINTENANCE_COMMAND_MAX_AGE_MS).toISOString(),
          ctx.maxItems,
        ),
      (n) => full(n, ctx.maxItems),
    )
  if (name === 'applied-mutations-prune')
    return await ctx.commit(
      () =>
        store.sync.pruneAppliedMutationsBatch(nowMs - APPLIED_MUTATIONS_MAX_AGE_MS, ctx.maxItems),
      (n) => full(n, ctx.maxItems),
    )
  if (name === 'message-expiry')
    return await ctx.commit(
      async () => {
        const ids = await store.housekeeping.dueMessages(nowMs, ctx.maxItems)
        if (!ids.length) return at(await store.housekeeping.nextMessageExpiry())
        const messages = await store.messages.getMessages(ids)
        await writer(store).commit({
          write: async (scope) => {
            for (const message of messages) {
              if (!moved(await store.messages.expireObserved(scope, message))) continue
              await store.events.appendEvent({
                ts: now,
                kind: 'message.expired',
                subject: message.id,
                payload: {
                  messageId: message.id,
                  threadId: message.threadId,
                  fromKind: message.fromKind,
                  fromName: message.fromName,
                  fromIssue: message.fromIssue,
                  fromSession: message.fromSession,
                  toKind: message.toKind,
                  toId: message.toId,
                  kind: message.kind,
                  urgency: message.urgency,
                  lifecycle: message.lifecycle,
                  status: 'expired',
                  hop: message.hop,
                  clampedFrom: message.clampedFrom,
                  deliveredTo: message.deliveredTo,
                  attribution: attributionOf(systemPrincipal(store.workspaceId, 'expiry')),
                },
              })
            }
          },
        })
        return ids.length >= ctx.maxItems
          ? 'more'
          : at(await store.housekeeping.nextMessageExpiry())
      },
      (outcome) => outcome as JobOutcome,
    )
  if (name === 'queued-messages-expiry') {
    // Composed outside the job's transaction: composing the services is no part of its write.
    const messages = (await ctx.services?.())?.messages
    return await ctx.commit(
      async () => {
        const session = await store.sessions.getSession(asSessionId(ctx.key))
        // A live session owns delivery. Its next state change re-arms retention.
        if (session?.status === 'live' || session?.status === 'starting') return 'done'
        const oldest = await store.housekeeping.oldestQueued(ctx.key)
        if (oldest === undefined) return 'done'
        if (oldest + QUEUED_MESSAGE_MAX_AGE_MS > nowMs)
          return at(oldest + QUEUED_MESSAGE_MAX_AGE_MS)
        // THE ROWS END WITH THEIR MESSAGES (POD-9031): a row deleted alone left its message
        // `dispatched` for good. One no machine was given ends here; one a machine was given ends
        // when that machine says whether typing started (`session.custody`).
        const through = nowMs - QUEUED_MESSAGE_MAX_AGE_MS
        if (messages) {
          const sessionId = asSessionId(ctx.key)
          const plan = await queuedExpiryPlan(
            store,
            sessionId,
            through,
            QUEUED_MESSAGE_MAX_AGE_MS,
            ctx.maxItems,
          )
          if (plan.rowIds.length > 0)
            await writer(store).commit({
              write: async (scope) =>
                await expireQueuedInput(
                  store,
                  scope,
                  {
                    messages: async (s, id, ids, end, mayHaveArrived) =>
                      await messages.endQueuedMessages(s, id, ids, end, mayHaveArrived),
                  },
                  sessionId,
                  plan.rowIds,
                  { now: nowMs },
                ),
            })
          if (plan.rowIds.length >= ctx.maxItems) return 'more'
          if (plan.rowIds.length === 0) return at(plan.next)
          // Rows released just now wait for their machine: look again by their release's deadline.
          const after = await queuedExpiryPlan(
            store,
            sessionId,
            through,
            QUEUED_MESSAGE_MAX_AGE_MS,
            0,
          )
          return at(after.next)
        }
        const { result: n } = await writer(store).commit({
          write: async () => await store.housekeeping.expireQueued(ctx.key, through, ctx.maxItems),
        })
        if (n >= ctx.maxItems) return 'more'
        const next = await store.housekeeping.oldestQueued(ctx.key)
        return at(next === undefined ? undefined : next + QUEUED_MESSAGE_MAX_AGE_MS)
      },
      (outcome) => outcome as JobOutcome,
    )
  }

  if (name === 'worktree-gc') {
    const policy = (await store.settings.getSettings()).worktreeGc
    if (ctx.key.startsWith('@')) {
      if (policy.mode === 'off') return 'done'
      const page = await store.housekeeping.worktreePolicyPage(ctx.key.slice(1), ctx.maxItems)
      return await ctx.commit(async () => {
        for (const id of page) await scheduleHousekeeping(ctx.database, store.workspaceId, name, id)
        if (page.length >= ctx.maxItems)
          await scheduleHousekeeping(ctx.database, store.workspaceId, name, `@${page.at(-1)}`)
      }, 'done')
    }
    const row = await store.issues.getIssueLive(ctx.key)
    if (
      policy.mode === 'off' ||
      !row?.worktreePath ||
      !row.closedAt ||
      (row.stage !== 'done' && !row.closedReason)
    )
      return 'done'
    const due = Date.parse(row.closedAt) + policy.afterDays * DAY_MS
    if (due > nowMs) return at(due)
    const observed = {
      issueId: asIssueId(row.id),
      worktreePath: row.worktreePath,
      closedAt: row.closedAt,
      stage: row.stage,
      closedReason: row.closedReason,
      deletedAt: null,
      mode: policy.mode,
      afterDays: policy.afterDays,
    }
    const runKey = worktreeGcRunKey(observed)
    // Done already: nothing is owed until the receipt goes. A settings change re-arms every
    // issue with a worktree, so looking again each hour would run them all for days (POD-9213).
    const applied = await store.maintenance.commandAppliedAt('worktree-gc', runKey)
    if (applied !== undefined)
      return at(
        Math.max(applied + MAINTENANCE_COMMAND_MAX_AGE_MS, nowMs + HOUSEKEEPING_INTERVAL_MS),
      )
    return await ctx.commit(
      async () => {
        if (await store.maintenance.getCommand('worktree-gc', runKey))
          return { outcome: 'precondition' as const }
        const result = await tryObservedWorktreeGc(
          store,
          observed,
          nowMs,
          systemPrincipal(store.workspaceId, 'expiry'),
          (await store.settings.getSettings()).worktreeGc,
        )
        if (result.outcome !== 'not-due' && result.outcome !== 'precondition')
          await store.maintenance.recordCommand(
            {
              status: 'applied',
              jobKind: 'worktree-gc',
              runKey,
              ...(result.outcome === 'asked' ? { asked: result.asked } : {}),
            },
            now,
          )
        return result
      },
      (result) => ({
        again: {
          delayMs:
            result.outcome === 'precondition'
              ? HOUSEKEEPING_INTERVAL_MS
              : MAINTENANCE_COMMAND_MAX_AGE_MS,
        },
      }),
    )
  }

  if (name === 'automation-fires') {
    const automation = await store.automations.get(ctx.key)
    if (!automation?.enabled || !automation.nextRunAt) return 'done'
    const due = Date.parse(automation.nextRunAt)
    if (due > nowMs) return at(due)
    const services = await ctx.services?.()
    if (!services) throw new Error(`${ctx.kind} requires the workspace's api services`)
    // One fenced transaction saves the occurrence, issue, session, prompt, commands and
    // next deadline. If this process dies before the finish, the next holder sees the
    // new deadline (or a disabled one-off) and cannot repeat the start.
    const nextRunAt = automation.nextRunAt
    await ctx.checkpoint(async () => {
      await services.automations.applyObservedOccurrence({
        automationId: asAutomationId(automation.id),
        enabled: true,
        nextRunAt,
        now: new Date(nowMs),
      })
    })
    return await ctx.commit(
      async () => {
        const current = await store.automations.get(ctx.key)
        if (!current?.enabled || !current.nextRunAt) return 'done' as const
        // An inactive owner leaves the schedule untouched. Avoid a tight loop on it.
        if (current.nextRunAt === nextRunAt) return { again: { delayMs: HOUSEKEEPING_INTERVAL_MS } }
        return at(Date.parse(current.nextRunAt))
      },
      (outcome) => outcome,
    )
  }

  if (name === 'connect-scans') {
    const machineId = asMachineId(ctx.key)
    // The link holder schedules the next run when the machine connects. Read
    // lastSeenAt after the link so a new attachment has its current run key.
    if (!store.shouldScanOnConnect(machineId) || !(await store.machineLinks.of(machineId)))
      return 'done'
    const machine = await store.machines.getMachine(machineId)
    if (!machine || machine.revokedAt || machine.supersededBy) return 'done'
    const runKey = connectScanRunKey({
      machineId: machine.id,
      lastSeenAt: machine.lastSeenAt,
      deep: false,
    })
    if (await store.maintenance.getCommand('connect-scan', runKey)) return 'done'
    const services = await ctx.services?.()
    if (!services) throw new Error(`${ctx.kind} requires the workspace's api services`)
    ctx.signal.throwIfAborted()
    const result = await services.repoDiscovery.scan(machine.id, {
      deep: false,
      signal: ctx.signal,
    })
    if (result.unavailable) {
      // A stale link row or a disconnect between tiers is also an offline
      // machine. No receipt, no timer. A transient query failure can retry.
      const { reason, message } = result.unavailable
      if (
        reason === 'machine-offline' ||
        reason === 'link-lost' ||
        reason === 'machine-too-old' ||
        reason === 'forbidden'
      )
        return 'done'
      throw new Error(`connect scan of ${machine.id}: ${message}`)
    }
    const scan = boundMachineScan(result)
    // Keep discovery.lastMachineScan and the run key in the same commit.
    // A repeat after a crash can re-read the machine, but cannot save twice.
    return await ctx.commit(async () => {
      await writer(store, 'effects.system').commit({
        write: async (scope) => {
          await store.effects.insertSucceeded(
            scope,
            {
              id: newMachineEffectId(),
              kind: MACHINE_SCAN_KIND,
              target: { kind: 'machine', id: machine.id },
              input: { deep: false },
              deadlineAt: undefined,
              result: scan,
              createdBy: null,
              actor: attributionOf(
                systemPrincipal(store.workspaceId, 'repo-discovery.connect-scan'),
              ).actor,
            },
            Date.now(),
          )
        },
      })
      await store.maintenance.recordCommand(
        { status: 'applied', jobKind: 'connect-scan', runKey },
        now,
      )
    }, 'done')
  }
  if (name === 'steward-poll') {
    const services = await ctx.services?.()
    if (!services) throw new Error(`${ctx.kind} requires the workspace's api services`)
    const through = await services.runStewardTick()
    return await ctx.commit(
      async () => {
        // The poll's cursor advance commits with the finish: one commit per poll, not two
        // (POD-8659; `StewardService.tick`).
        if (through !== undefined)
          await store.events.setStewardState(STEWARD_CURSOR_KEY, String(through))
        const cursor =
          through ?? Number((await store.events.getStewardState(STEWARD_CURSOR_KEY)) ?? 0)
        return cursor < (await store.events.maxEventId()) &&
          (await store.settings.getSettings()).steward.enabled
          ? 'more'
          : 'done'
      },
      (outcome) => outcome as JobOutcome,
    )
  }

  if (name === 'issue-auto-archive') {
    const row = await store.issues.getIssueLive(ctx.key)
    if (
      !row?.ownerUserId ||
      row.deletedAt ||
      row.archived ||
      row.parentId ||
      (row.stage !== 'done' && !row.closedReason)
    )
      return 'done'
    const readerUserId = row.ownerUserId
    const readAt = (await store.issues.getIssueUserState(readerUserId, row.id))?.readAt
    if (!readAt) return 'done'
    const due = Date.parse(readAt) + AUTO_ARCHIVE_READ_WINDOW_MS
    if (due > nowMs) return at(due)
    const services = await ctx.services?.()
    if (!services) throw new Error(`${ctx.kind} requires the workspace's api services`)
    // The owner, read window and session activity are checked again under the
    // workspace lock. The archive, its cascade and the job finish commit together.
    return await ctx.commit(
      () =>
        services.issues.attention.tryAutoArchiveObserved(
          {
            issueId: row.id,
            stage: row.stage,
            closedReason: row.closedReason,
            readerUserId,
            archived: false,
            deletedAt: null,
          },
          nowMs,
          systemPrincipal(store.workspaceId, 'expiry'),
        ),
      'done',
    )
  }
  if (name === 'session-auto-archive') {
    const services = await ctx.services?.()
    if (!services) throw new Error(`${ctx.kind} requires the workspace's api services`)
    // Read the stop and its owner's acknowledgement on the writer. A resume,
    // a new stop or a move to a child issue before the claim wins.
    return await ctx.commit(
      async (): Promise<JobOutcome> => {
        const row = await store.sessions.getSession(asSessionId(ctx.key))
        if (
          !row?.ownerUserId ||
          row.deletedAt ||
          row.archived ||
          !row.stoppedAt ||
          (row.status !== 'hibernated' && row.status !== 'exited')
        )
          return 'done'
        const stoppedMs = Date.parse(row.stoppedAt)
        const readMs = Date.parse((await store.sessions.getReadAt(row.ownerUserId, row.id)) ?? '')
        if (!Number.isFinite(stoppedMs) || !Number.isFinite(readMs) || readMs < stoppedMs)
          return 'done'
        const due = readMs + AUTO_ARCHIVE_READ_WINDOW_MS
        if (due > nowMs) return at(due)
        if (row.issueId) {
          const issue = await store.issues.getIssueLive(row.issueId)
          if (!issue || issue.deletedAt || issue.parentId) return 'done'
        }
        await services.sessionColumns.setArchived(writer(store), row.id, true)
        return 'done'
      },
      (outcome) => outcome,
    )
  }
  throw new Error(`unknown housekeeping kind ${name}`)
}

export function defineHousekeepingJobs(registry: JobKinds, now: () => number = Date.now) {
  return HOUSEKEEPING_NAMES.map((name) => {
    if (name === 'projector-lag')
      return registry.define({
        ...housekeepingJob(name),
        maxItems: HOUSEKEEPING_BATCHES[name],
        recurring: { everyMs: PROJECTOR_LAG_CHECK_EVERY_MS },
        run: (ctx) => runProjectorLag(ctx, now()),
      })
    return registry.define({
      ...housekeepingJob(name),
      maxItems: HOUSEKEEPING_BATCHES[name],
      // A scan can ask several tiers. A steward window can send notices and
      // ask for Git context. Renew their holds while those calls are in flight.
      ...(name === 'connect-scans' || name === 'steward-poll' ? { held: true } : {}),
      ...(name.endsWith('-prune') ? { recurring: { everyMs: HOUSEKEEPING_INTERVAL_MS } } : {}),
      run: (ctx) => runHousekeeping(name, ctx, now()),
    })
  })
}
export const HOUSEKEEPING_JOBS = defineHousekeepingJobs(jobKinds)
