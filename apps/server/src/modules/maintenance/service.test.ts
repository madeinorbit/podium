import {
  asIssueId,
  asMachineId,
  asMutationId,
  asSessionId,
  asThreadId,
  asUserId,
  firstAdminMemberId,
} from '@podium/model'
import {
  APPLIED_MUTATION_PRUNE_BATCH_ROWS,
  appliedMutationsPruneRunKey,
  CHANGE_KEEP_ROWS,
  CHANGE_MAX_AGE_MS,
  CHANGE_PRUNE_BATCH_ROWS,
  changeLogPruneRunKey,
  connectScanRunKey,
  EVENT_PRUNE_BATCH_ROWS,
  EVENT_RETENTION_MAX_AGE_DAYS,
  EVENT_RETENTION_MAX_ROWS,
  eventLogPruneRunKey,
  issueAutoArchiveRunKey,
  MAINTENANCE_COMMAND_MAX_AGE_MS,
  MAINTENANCE_COMMAND_PRUNE_BATCH_ROWS,
  MAINTENANCE_PROTOCOL_VERSION,
  MAINTENANCE_SCHEMA_VERSION,
  maintenanceCommandsPruneRunKey,
  messageExpiryRunKey,
  type ProjectorLagObservation,
  projectorLagRunKey,
  QUEUED_MESSAGE_MAX_AGE_MS,
  queuedMessagesExpiryRunKey,
  sessionAutoArchiveRunKey,
  stewardPollRunKey,
  worktreeGcRunKey,
} from '@podium/protocol'
import { fixtureWriteScope } from '@podium/sync/testing'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MessageRow, SessionStore } from '../../store'
import { openTestStore } from '../../test-support/open-test-store'
import type { EmitNoticeInput } from '../notices/emit'
import { APPLIED_MUTATIONS_MAX_AGE_MS } from '../sessions/session-shared'
import { MaintenanceService, projectorLagNoticeKey } from './service'

const baseMessage = (over: Partial<MessageRow> = {}): MessageRow => ({
  id: 'msg_1',
  threadId: asThreadId('thread_1'),
  inReplyTo: null,
  fromKind: 'agent',
  fromSession: asSessionId('sess_sender'),
  fromName: null,
  fromIssue: asIssueId('issue_sender'),
  toKind: 'issue',
  toId: 'issue_target',
  kind: 'message',
  urgency: 'fyi',
  lifecycle: 'wait',
  body: 'hello',
  expiresAt: null,
  createdAt: '2026-07-01T00:00:00.000Z',
  deliveryStatus: 'stored',
  deliveredAt: null,
  deliveredTo: null,
  ackedBy: null,
  hop: 0,
  clampedFrom: null,
  remindedAt: null,
  factKey: null,
  factTarget: null,
  expectsResponse: false,
  ...over,
})

describe('MaintenanceService', () => {
  let nowMs: number
  let store: SessionStore
  let service: MaintenanceService
  let funnelWrites: number

  beforeEach(async () => {
    nowMs = Date.parse('2026-07-18T00:00:00.000Z')
    store = await openTestStore(':memory:')
    funnelWrites = 0
    service = new MaintenanceService(
      store,
      {
        run<T>({ write }: { authorize?: () => void; write: () => T }): T {
          funnelWrites += 1
          return write()
        },
      },
      {
        now: () => nowMs,
        leaseTtlMs: 90_000,
        // The delivery service's own expiry write, over this store (POD-6602).
        messages: {
          expireObserved: async (input) =>
            await store.messages.expireObserved(fixtureWriteScope(), input),
        },
      },
    )
  })

  const handshake = async (generationId: string) =>
    await service.handshake({
      protocolVersion: MAINTENANCE_PROTOCOL_VERSION,
      schemaVersion: MAINTENANCE_SCHEMA_VERSION,
      generationId,
    })

  it('renews one generation without changing its fence and advances after lease expiry', async () => {
    const first = await handshake('gen_a')
    expect(first).toMatchObject({ status: 'ready', fencingToken: 1 })
    nowMs += 10_000
    expect(await handshake('gen_a')).toMatchObject({ status: 'ready', fencingToken: 1 })
    expect(await handshake('gen_b')).toMatchObject({ status: 'busy' })
    nowMs += 91_000
    expect(await handshake('gen_b')).toMatchObject({ status: 'ready', fencingToken: 2 })
  })

  it('does not issue or renew a lease across protocol/schema incompatibility', async () => {
    expect(
      await service.handshake({
        protocolVersion: MAINTENANCE_PROTOCOL_VERSION + 1,
        schemaVersion: MAINTENANCE_SCHEMA_VERSION,
        generationId: 'gen_old',
      }),
    ).toMatchObject({ status: 'incompatible' })
    expect(await handshake('gen_current')).toMatchObject({ status: 'ready', fencingToken: 1 })
  })

  it('expires through one atomic idempotent command and emits one durable transition', async () => {
    const message = baseMessage({
      deliveredTo: asSessionId('sess_previous'),
      hop: 2,
      clampedFrom: '{"urgency":"interrupt"}',
    })
    await store.messages.addMessage(fixtureWriteScope(), message)
    const lease = await handshake('gen_a')
    expect(lease.status).toBe('ready')
    if (lease.status !== 'ready') throw new Error('expected lease')
    const observed = {
      messageId: message.id,
      deliveryStatus: 'stored' as const,
      lifecycle: message.lifecycle,
      createdAt: message.createdAt,
      expiresAt: message.expiresAt,
    }
    const command = {
      protocolVersion: MAINTENANCE_PROTOCOL_VERSION,
      schemaVersion: MAINTENANCE_SCHEMA_VERSION,
      jobKind: 'message-expiry' as const,
      runKey: messageExpiryRunKey(observed),
      fencingToken: lease.fencingToken,
      observed,
    }

    expect(await service.apply(command)).toMatchObject({ status: 'applied' })
    expect((await store.messages.getMessage(message.id))?.deliveryStatus).toBe('expired')
    expect(await service.apply(command)).toMatchObject({ status: 'already-applied' })
    const events = (await store.events.listEventsSince(0)).filter(
      (event) => event.kind === 'message.expired',
    )
    expect(events).toHaveLength(1)
    expect(events[0]?.payload).toMatchObject({
      deliveredTo: 'sess_previous',
      hop: 2,
      clampedFrom: '{"urgency":"interrupt"}',
    })
    expect(funnelWrites).toBe(3)
  })

  it('[POD-4787] refuses a row handed on since the janitor read it as stored', async () => {
    // Not due yet, so only the observation check can answer `precondition`: the
    // guarded move (which also refuses a handed-on row) is never reached.
    const message = baseMessage({ expiresAt: '2026-07-19T00:00:00.000Z' })
    await store.messages.addMessage(fixtureWriteScope(), message)
    const lease = await handshake('gen_a')
    if (lease.status !== 'ready') throw new Error('expected lease')
    const observed = {
      messageId: message.id,
      deliveryStatus: 'stored' as const,
      lifecycle: message.lifecycle,
      createdAt: message.createdAt,
      expiresAt: message.expiresAt,
    }
    const command = {
      protocolVersion: MAINTENANCE_PROTOCOL_VERSION,
      schemaVersion: MAINTENANCE_SCHEMA_VERSION,
      jobKind: 'message-expiry' as const,
      runKey: messageExpiryRunKey(observed),
      fencingToken: lease.fencingToken,
      observed,
    }
    // Handed on between the read and the command: the observation no longer
    // describes the row, so the command is stale rather than an expiry.
    await store.messages.markDispatched(
      fixtureWriteScope(),
      message.id,
      asSessionId('sess_next'),
      message.createdAt,
    )
    expect(await service.apply(command)).toMatchObject({ status: 'stale', reason: 'precondition' })
    expect((await store.messages.getMessage(message.id))?.deliveryStatus).toBe('dispatched')
  })

  it('returns stale for a superseded fence, changed facts, and not-yet-due work', async () => {
    const explicit = baseMessage({ expiresAt: '2026-07-19T00:00:00.000Z' })
    await store.messages.addMessage(fixtureWriteScope(), explicit)
    const lease = await handshake('gen_a')
    if (lease.status !== 'ready') throw new Error('expected lease')
    const observed = {
      messageId: explicit.id,
      deliveryStatus: 'stored' as const,
      lifecycle: explicit.lifecycle,
      createdAt: explicit.createdAt,
      expiresAt: explicit.expiresAt,
    }
    const command = {
      protocolVersion: MAINTENANCE_PROTOCOL_VERSION,
      schemaVersion: MAINTENANCE_SCHEMA_VERSION,
      jobKind: 'message-expiry' as const,
      runKey: messageExpiryRunKey(observed),
      fencingToken: lease.fencingToken,
      observed,
    }
    expect(await service.apply(command)).toMatchObject({ status: 'stale', reason: 'not-due' })

    expect(
      await service.apply({ ...command, observed: { ...observed, createdAt: 'changed' } }),
    ).toMatchObject({
      status: 'stale',
      reason: 'invalid-run-key',
    })

    nowMs = Date.parse('2026-07-19T00:00:00.001Z')
    nowMs += 91_000
    const next = await handshake('gen_b')
    if (next.status !== 'ready') throw new Error('expected successor lease')
    expect(await service.apply(command)).toMatchObject({ status: 'stale', reason: 'fenced' })
    expect(await service.apply({ ...command, fencingToken: next.fencingToken })).toMatchObject({
      status: 'applied',
    })
  })

  it('[POD-925] event-log prune applies one bounded batch idempotently', async () => {
    for (let i = 0; i < 3; i++) {
      await store.events.appendEvent({
        ts: '2026-06-01T00:00:00.000Z',
        kind: 'test.old',
        subject: `s${i}`,
      })
    }
    const lease = await handshake('gen_a')
    if (lease.status !== 'ready') throw new Error('expected lease')
    const plan = await store.events.planEventPrune({
      maxAgeDays: EVENT_RETENTION_MAX_AGE_DAYS,
      maxRows: EVENT_RETENTION_MAX_ROWS,
    })
    const observed = {
      maxAgeDays: EVENT_RETENTION_MAX_AGE_DAYS,
      maxRows: EVENT_RETENTION_MAX_ROWS,
      cutoff: plan.cutoff,
      capThroughId: plan.capThroughId,
      batchSize: EVENT_PRUNE_BATCH_ROWS,
      fromId: 1,
    }
    const command = {
      protocolVersion: MAINTENANCE_PROTOCOL_VERSION,
      schemaVersion: MAINTENANCE_SCHEMA_VERSION,
      jobKind: 'event-log-prune' as const,
      runKey: eventLogPruneRunKey(observed),
      fencingToken: lease.fencingToken,
      observed,
    }
    expect(await service.apply(command)).toMatchObject({ status: 'applied', deleted: 3 })
    expect(await service.apply(command)).toMatchObject({ status: 'already-applied' })
    expect(await store.events.listEventsSince(0)).toHaveLength(0)
  })

  it('[POD-925] change-log prune applies one bounded batch under the plan', async () => {
    const now = nowMs
    for (let i = 0; i < 5; i++) {
      await store.sync.appendChanges(
        [{ entity: 'issueProjection', entityId: `i${i}`, op: 'upsert', payload: '{}' }],
        now - CHANGE_MAX_AGE_MS - 1_000,
      )
    }
    const lease = await handshake('gen_a')
    if (lease.status !== 'ready') throw new Error('expected lease')
    const plan = await store.sync.planChangePrune({
      keepRows: CHANGE_KEEP_ROWS,
      maxAgeMs: CHANGE_MAX_AGE_MS,
      now: nowMs,
    })
    expect(plan.thresholdSeq).toBeGreaterThan(0)
    const observed = {
      tenantId: 'local',
      keepRows: CHANGE_KEEP_ROWS,
      maxAgeMs: CHANGE_MAX_AGE_MS,
      thresholdSeq: plan.thresholdSeq,
      batchSize: CHANGE_PRUNE_BATCH_ROWS,
      fromSeq: 1,
    }
    const command = {
      protocolVersion: MAINTENANCE_PROTOCOL_VERSION,
      schemaVersion: MAINTENANCE_SCHEMA_VERSION,
      jobKind: 'change-log-prune' as const,
      runKey: changeLogPruneRunKey(observed),
      fencingToken: lease.fencingToken,
      observed,
    }
    const reply = await service.apply(command)
    expect(reply).toMatchObject({ status: 'applied' })
    expect(reply.status === 'applied' && (reply.deleted ?? 0) > 0).toBe(true)
    expect(await service.apply(command)).toMatchObject({ status: 'already-applied' })
  })

  it("prunes its own workspace's feed and refuses another workspace's (POD-7021)", async () => {
    await store.sync.appendChanges(
      Array.from({ length: 5 }, (_, i) => ({
        entity: 'issueProjection' as const,
        entityId: `i${i}`,
        op: 'upsert' as const,
        payload: '{}',
      })),
      nowMs - CHANGE_MAX_AGE_MS - 1_000,
    )
    const lease = await handshake('gen_tenants')
    if (lease.status !== 'ready') throw new Error('expected lease')
    const commands = [store.sync.workspaceId, 'other/tenant'].map((tenantId) => {
      const observed = {
        tenantId,
        keepRows: CHANGE_KEEP_ROWS,
        maxAgeMs: CHANGE_MAX_AGE_MS,
        // Never the head row (POD-7593): seqs 1..4 of a head at 5.
        thresholdSeq: 4,
        batchSize: CHANGE_PRUNE_BATCH_ROWS,
        fromSeq: 1,
      }
      return {
        protocolVersion: MAINTENANCE_PROTOCOL_VERSION,
        schemaVersion: MAINTENANCE_SCHEMA_VERSION,
        jobKind: 'change-log-prune' as const,
        runKey: changeLogPruneRunKey(observed),
        fencingToken: lease.fencingToken,
        observed,
      }
    })
    expect(commands[0]!.runKey).not.toBe(commands[1]!.runKey)
    expect(await service.apply(commands[1]!)).toMatchObject({
      status: 'stale',
      reason: 'precondition',
    })
    expect(await store.sync.changesSince(0)).toHaveLength(5)
    expect(await service.apply(commands[0]!)).toMatchObject({ status: 'applied', deleted: 4 })
    expect((await store.sync.changesSince(0)).map((change) => change.seq)).toEqual([5])
    expect(await service.apply(commands[0]!)).toMatchObject({ status: 'already-applied' })
    expect(await store.sync.readFeedState()).toEqual({ headSeq: 5, floorSeq: 5 })
  })

  it('[POD-925] issue auto-archive revalidates via issues seam at apply', async () => {
    const tryAutoArchiveObserved = vi.fn(
      async (): Promise<'applied' | 'precondition' | 'not-due'> => 'applied',
    )
    service = new MaintenanceService(
      store,
      {
        run<T>({ write }: { authorize?: () => void; write: () => T }): T {
          funnelWrites += 1
          return write()
        },
      },
      {
        now: () => nowMs,
        leaseTtlMs: 90_000,
        issues: {
          attention: {
            tryAutoArchiveObserved,
          },
          gitWorkflow: {
            tryWorktreeGcObserved: vi.fn(async () => ({ outcome: 'proposed' as const })),
          },
        },
      },
    )
    const lease = await handshake('gen_a')
    if (lease.status !== 'ready') throw new Error('expected lease')
    const observed = {
      issueId: asIssueId('iss_1'),
      stage: 'done',
      closedReason: null,
      readerUserId: firstAdminMemberId(),
      archived: false as const,
      deletedAt: null,
    }
    const command = {
      protocolVersion: MAINTENANCE_PROTOCOL_VERSION,
      schemaVersion: MAINTENANCE_SCHEMA_VERSION,
      jobKind: 'issue-auto-archive' as const,
      runKey: issueAutoArchiveRunKey(observed),
      fencingToken: lease.fencingToken,
      observed,
    }
    expect(await service.apply(command)).toMatchObject({ status: 'applied' })
    expect(tryAutoArchiveObserved).toHaveBeenCalledWith(
      observed,
      nowMs,
      expect.objectContaining({ kind: 'system', job: 'expiry' }),
    )
    expect(await service.apply(command)).toMatchObject({ status: 'already-applied' })
    tryAutoArchiveObserved.mockResolvedValueOnce('not-due')
    const second = {
      ...observed,
      issueId: asIssueId('iss_2'),
    }
    expect(
      await service.apply({
        ...command,
        observed: second,
        runKey: issueAutoArchiveRunKey(second),
      }),
    ).toMatchObject({ status: 'stale', reason: 'not-due' })
  })

  describe('stopped-session auto-archive', () => {
    const observed = {
      sessionId: asSessionId('ses_done'),
      issueId: null,
      stoppedAt: '2026-07-01T00:00:00.000Z',
      readerUserId: firstAdminMemberId(),
      archived: false as const,
    }
    const withSessions = async (
      tryAutoArchiveStoppedObserved: (
        o: typeof observed,
        now: number,
      ) => Promise<'applied' | 'precondition' | 'not-due'>,
    ) => {
      service = new MaintenanceService(
        store,
        { run: <T>({ write }: { write: () => T }): T => write() },
        { now: () => nowMs, sessions: { tryAutoArchiveStoppedObserved } },
      )
      const lease = await handshake('gen_session_archive')
      if (lease.status !== 'ready') throw new Error('expected lease')
      return {
        protocolVersion: MAINTENANCE_PROTOCOL_VERSION,
        schemaVersion: MAINTENANCE_SCHEMA_VERSION,
        jobKind: 'session-auto-archive' as const,
        runKey: sessionAutoArchiveRunKey(observed),
        fencingToken: lease.fencingToken,
        observed,
      }
    }

    it('revalidates via the sessions seam and records the applied run', async () => {
      const tryAutoArchiveStoppedObserved = vi.fn(async () => 'applied' as const)
      const command = await withSessions(tryAutoArchiveStoppedObserved)
      expect(await service.apply(command)).toMatchObject({ status: 'applied' })
      expect(tryAutoArchiveStoppedObserved).toHaveBeenCalledWith(observed, nowMs)
      expect(
        await store.maintenance.getCommand('session-auto-archive', command.runKey),
      ).toBeDefined()
    })

    // POD-6206: the seam is async. Compared un-awaited, a Promise never equals
    // 'not-due' or 'precondition', so every refusal was recorded as applied.
    it.each([
      'not-due',
      'precondition',
    ] as const)('a %s refusal is stale and records nothing', async (reason) => {
      const command = await withSessions(async () => reason)
      expect(await service.apply(command)).toMatchObject({ status: 'stale', reason })
      expect(
        await store.maintenance.getCommand('session-auto-archive', command.runKey),
      ).toBeUndefined()
    })

    it('answers only once the archive has settled', async () => {
      let settle!: (outcome: 'applied') => void
      const command = await withSessions(() => new Promise((resolve) => (settle = resolve)))
      let replied = false
      const reply = service.apply(command).then((r) => {
        replied = true
        return r
      })
      await vi.waitFor(() => expect(settle).toBeTypeOf('function'))
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(replied).toBe(false)
      settle('applied')
      expect(await reply).toMatchObject({ status: 'applied' })
    })

    it('a failed archive rejects the command and records nothing', async () => {
      const command = await withSessions(async () => {
        throw new Error('archive failed')
      })
      await expect(service.apply(command)).rejects.toThrow('archive failed')
      expect(
        await store.maintenance.getCommand('session-auto-archive', command.runKey),
      ).toBeUndefined()
    })
  })

  it('[POD-925] maintenance_commands prune deletes aged rows in batches', async () => {
    const lease = await handshake('gen_a')
    if (lease.status !== 'ready') throw new Error('expected lease')
    // Seed applied commands with old applied_at via direct SQL.
    await store.transact(async () => {
      for (let i = 0; i < 3; i++) {
        await store.maintenance.recordCommand(
          {
            status: 'applied',
            jobKind: 'message-expiry',
            runKey: `old/${i}`,
          },
          lease.fencingToken,
          '2026-06-01T00:00:00.000Z',
        )
      }
    })
    const observed = {
      maxAgeMs: MAINTENANCE_COMMAND_MAX_AGE_MS,
      cutoffAppliedAt: new Date(nowMs - MAINTENANCE_COMMAND_MAX_AGE_MS).toISOString(),
      batchSize: MAINTENANCE_COMMAND_PRUNE_BATCH_ROWS,
      fromRowId: 1,
    }
    const command = {
      protocolVersion: MAINTENANCE_PROTOCOL_VERSION,
      schemaVersion: MAINTENANCE_SCHEMA_VERSION,
      jobKind: 'maintenance-commands-prune' as const,
      runKey: maintenanceCommandsPruneRunKey(observed),
      fencingToken: lease.fencingToken,
      observed,
    }
    expect(await service.apply(command)).toMatchObject({ status: 'applied', deleted: 3 })
  })

  it('[POD-925 review] rejects maintenance-commands prune with a future/aggressive cutoff', async () => {
    const lease = await handshake('gen_a')
    if (lease.status !== 'ready') throw new Error('expected lease')
    await store.transact(async () => {
      await store.maintenance.recordCommand(
        { status: 'applied', jobKind: 'message-expiry', runKey: 'recent/1' },
        lease.fencingToken,
        new Date(nowMs - 24 * 60 * 60 * 1000).toISOString(), // 1 day old — within 14d policy
      )
    })
    const observed = {
      maxAgeMs: MAINTENANCE_COMMAND_MAX_AGE_MS,
      cutoffAppliedAt: new Date(nowMs + 60_000).toISOString(), // future = more aggressive than policy
      batchSize: MAINTENANCE_COMMAND_PRUNE_BATCH_ROWS,
      fromRowId: 1,
    }
    const reply = await service.apply({
      protocolVersion: MAINTENANCE_PROTOCOL_VERSION,
      schemaVersion: MAINTENANCE_SCHEMA_VERSION,
      jobKind: 'maintenance-commands-prune',
      runKey: maintenanceCommandsPruneRunKey(observed),
      fencingToken: lease.fencingToken,
      observed,
    })
    expect(reply).toMatchObject({ status: 'stale', reason: 'precondition' })
    expect(await store.maintenance.getCommand('message-expiry', 'recent/1')).toBeDefined()
  })

  describe('[POD-7035] the mutation receipt prune', () => {
    const DAY = 24 * 60 * 60 * 1000
    const pruneCommand = (fencingToken: number, cutoffAppliedAt: number, batch = 0) => {
      const observed = {
        maxAgeMs: APPLIED_MUTATIONS_MAX_AGE_MS,
        cutoffAppliedAt,
        batchSize: APPLIED_MUTATION_PRUNE_BATCH_ROWS,
        fromAppliedAt: 0,
        batch,
      }
      return {
        protocolVersion: MAINTENANCE_PROTOCOL_VERSION,
        schemaVersion: MAINTENANCE_SCHEMA_VERSION,
        jobKind: 'applied-mutations-prune' as const,
        runKey: appliedMutationsPruneRunKey(observed),
        fencingToken,
        observed,
      }
    }

    it('hands the janitor the receipt and queue horizons with the lease', async () => {
      expect(await handshake('gen_a')).toMatchObject({
        appliedMutationMaxAgeMs: APPLIED_MUTATIONS_MAX_AGE_MS,
        queuedMessageMaxAgeMs: QUEUED_MESSAGE_MAX_AGE_MS,
      })
    })

    it('deletes one batch of receipts past the horizon, once', async () => {
      const lease = await handshake('gen_a')
      if (lease.status !== 'ready') throw new Error('expected lease')
      const horizon = nowMs - APPLIED_MUTATIONS_MAX_AGE_MS
      for (let i = 0; i < APPLIED_MUTATION_PRUNE_BATCH_ROWS + 5; i += 1) {
        await store.sync.recordAppliedMutation(
          asMutationId(`old-${i}`),
          'p',
          '"r"',
          horizon - DAY - i,
        )
      }
      await store.sync.recordAppliedMutation(asMutationId('young'), 'p', '"r"', horizon + DAY)
      const command = pruneCommand(lease.fencingToken, horizon - 1)
      expect(await service.apply(command)).toMatchObject({
        status: 'applied',
        deleted: APPLIED_MUTATION_PRUNE_BATCH_ROWS,
      })
      // The same occurrence again is the receipt, not a second batch.
      expect(await service.apply(command)).toMatchObject({ status: 'already-applied' })
      expect(await service.apply(pruneCommand(lease.fencingToken, horizon - 1, 1))).toMatchObject({
        status: 'applied',
        deleted: 5,
      })
      expect(await store.sync.getAppliedMutation(asMutationId('young'))).toBe('"r"')
    })

    it('refuses a cutoff inside the horizon: a queued write may still need that receipt', async () => {
      const lease = await handshake('gen_a')
      if (lease.status !== 'ready') throw new Error('expected lease')
      const horizon = nowMs - APPLIED_MUTATIONS_MAX_AGE_MS
      await store.sync.recordAppliedMutation(asMutationId('inside'), 'p', '"r"', horizon + 1_000)
      expect(await service.apply(pruneCommand(lease.fencingToken, horizon + 60_000))).toMatchObject(
        {
          status: 'stale',
          reason: 'precondition',
        },
      )
      expect(await store.sync.getAppliedMutation(asMutationId('inside'))).toBe('"r"')
    })
  })

  describe("[POD-7035] the expiry of a parked session's old queue", () => {
    const expiryCommand = (fencingToken: number, sessionId: string, throughQueuedAt: number) => {
      const observed = {
        sessionId: asSessionId(sessionId),
        maxAgeMs: QUEUED_MESSAGE_MAX_AGE_MS,
        throughQueuedAt,
        rows: 1,
      }
      return {
        protocolVersion: MAINTENANCE_PROTOCOL_VERSION,
        schemaVersion: MAINTENANCE_SCHEMA_VERSION,
        jobKind: 'queued-messages-expiry' as const,
        runKey: queuedMessagesExpiryRunKey(observed),
        fencingToken,
        observed,
      }
    }
    const queue = async (id: string, sessionId: string, queuedAt: number) =>
      await store.sync.enqueueMessage({ id, sessionId: asSessionId(sessionId), text: id, queuedAt })
    const queued = async (sessionId: string) =>
      (await store.sync.queuedMessageCounts(asSessionId(sessionId))).get(asSessionId(sessionId)) ??
      0

    it("expires a parked session's rows through the observed time and keeps the later ones", async () => {
      const lease = await handshake('gen_a')
      if (lease.status !== 'ready') throw new Error('expected lease')
      const horizon = nowMs - QUEUED_MESSAGE_MAX_AGE_MS
      await queue('q1', 's_parked', horizon - 2_000)
      await queue('q2', 's_parked', horizon - 1_000)
      await queue('q3', 's_parked', horizon + 1_000)
      expect(
        await service.apply(expiryCommand(lease.fencingToken, 's_parked', horizon - 1_000)),
      ).toMatchObject({ status: 'applied', deleted: 2 })
      expect(await queued('s_parked')).toBe(1)
    })

    it("leaves a running session's queue to its delivery", async () => {
      const running = new MaintenanceService(
        store,
        { run: <T>({ write }: { write: () => T }): T => write() },
        { now: () => nowMs, leaseTtlMs: 90_000, liveSessionIds: () => new Set(['s_live']) },
      )
      const lease = await running.handshake({
        protocolVersion: MAINTENANCE_PROTOCOL_VERSION,
        schemaVersion: MAINTENANCE_SCHEMA_VERSION,
        generationId: 'gen_a',
      })
      if (lease.status !== 'ready') throw new Error('expected lease')
      const horizon = nowMs - QUEUED_MESSAGE_MAX_AGE_MS
      await queue('q1', 's_live', horizon - 1_000)
      expect(
        await running.apply(expiryCommand(lease.fencingToken, 's_live', horizon - 1_000)),
      ).toMatchObject({ status: 'stale', reason: 'precondition' })
      expect(await queued('s_live')).toBe(1)
    })

    it('says not-due for a row younger than the horizon', async () => {
      const lease = await handshake('gen_a')
      if (lease.status !== 'ready') throw new Error('expected lease')
      const horizon = nowMs - QUEUED_MESSAGE_MAX_AGE_MS
      await queue('q1', 's_parked', horizon + 1_000)
      expect(
        await service.apply(expiryCommand(lease.fencingToken, 's_parked', horizon + 1_000)),
      ).toMatchObject({ status: 'stale', reason: 'not-due' })
      expect(await queued('s_parked')).toBe(1)
    })
  })

  it('[POD-925 B2] steward-poll rechecks fence after side effects before recording', async () => {
    let release!: () => void
    const paused = new Promise<void>((r) => {
      release = r
    })
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    let stewardCalls = 0
    service = new MaintenanceService(
      store,
      {
        run<T>({ write }: { authorize?: () => void; write: () => T }): T {
          funnelWrites += 1
          return write()
        },
      },
      {
        now: () => nowMs,
        leaseTtlMs: 90_000,
        stewardTick: async () => {
          stewardCalls += 1
          entered()
          await paused
        },
      },
    )
    const lease1 = await handshake('gen_a')
    if (lease1.status !== 'ready') throw new Error('expected lease')
    const observed = { fromCursor: 0, toEventId: 1 }
    const command = {
      protocolVersion: MAINTENANCE_PROTOCOL_VERSION,
      schemaVersion: MAINTENANCE_SCHEMA_VERSION,
      jobKind: 'steward-poll' as const,
      runKey: stewardPollRunKey(observed),
      fencingToken: lease1.fencingToken,
      observed,
    }
    const flight = service.apply(command)
    await started
    // Expire gen_a and hand the fence to gen_b while the tick is mid-flight.
    nowMs += 91_000
    const lease2 = await handshake('gen_b')
    if (lease2.status !== 'ready') throw new Error('expected successor')
    release()
    const reply = await flight
    expect(reply).toMatchObject({ status: 'stale', reason: 'fenced' })
    expect(stewardCalls).toBe(1)
    expect(await store.maintenance.getCommand('steward-poll', command.runKey)).toBeUndefined()
  })

  it('[POD-925 B2] connect-scan applies when lastSeenAt matches even if older than 5m', async () => {
    const scans: string[] = []
    // Freeze "now" for upsert so lastSeenAt is controlled.
    const oldSeenMs = nowMs - 6 * 60_000
    const oldSeen = new Date(oldSeenMs).toISOString()
    // Only the clock: the store's Postgres I/O waits on real timers (POD-6994).
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(oldSeenMs)
    try {
      await store.machines.upsertMachine({
        id: 'remote',
        name: 'remote',
        hostname: 'remote',
        tokenHash: 'x',
        ownerUserId: firstAdminMemberId(),
      })
    } finally {
      vi.useRealTimers()
    }
    expect((await store.machines.getMachine('remote'))?.lastSeenAt).toBe(oldSeen)
    service = new MaintenanceService(
      store,
      {
        run<T>({ write }: { authorize?: () => void; write: () => T }): T {
          return write()
        },
      },
      {
        now: () => nowMs,
        leaseTtlMs: 90_000,
        connectScan: (id) => {
          scans.push(id)
        },
        localMachineId: asMachineId('local'),
      },
    )
    const lease = await handshake('gen_a')
    if (lease.status !== 'ready') throw new Error('expected lease')
    const observed = {
      machineId: asMachineId('remote'),
      lastSeenAt: oldSeen,
      deep: false as const,
    }
    const reply = await service.apply({
      protocolVersion: MAINTENANCE_PROTOCOL_VERSION,
      schemaVersion: MAINTENANCE_SCHEMA_VERSION,
      jobKind: 'connect-scan',
      runKey: connectScanRunKey(observed),
      fencingToken: lease.fencingToken,
      observed,
    })
    expect(reply).toMatchObject({ status: 'applied' })
    expect(scans).toEqual(['remote'])
  })
})

describe('worktree-gc is the janitor asking, never deciding [POD-564]', () => {
  let store: SessionStore
  let nowMs: number
  let service: MaintenanceService
  let policy: { mode: 'off' | 'propose' | 'auto'; afterDays: number }
  let tryWorktreeGcObserved: ReturnType<typeof vi.fn>

  const observed = {
    issueId: asIssueId('iss_gc'),
    worktreePath: '/r/.worktrees/issue-gc',
    stage: 'done',
    closedReason: null,
    closedAt: '2026-07-01T00:00:00.000Z',
    deletedAt: null as null,
    mode: 'propose' as const,
    afterDays: 14,
  }

  beforeEach(async () => {
    nowMs = Date.parse('2026-07-18T00:00:00.000Z')
    store = await openTestStore(':memory:')
    policy = { mode: 'propose', afterDays: 14 }
    tryWorktreeGcObserved = vi.fn(async () => ({ outcome: 'proposed' as const }))
    service = new MaintenanceService(
      store,
      {
        run<T>({ write }: { authorize?: () => void; write: () => T }): T {
          return write()
        },
      },
      {
        now: () => nowMs,
        leaseTtlMs: 90_000,
        issues: {
          attention: {
            tryAutoArchiveObserved: vi.fn(async () => 'applied' as const),
          },
          gitWorkflow: {
            tryWorktreeGcObserved: tryWorktreeGcObserved as never,
          },
        },
        worktreeGcPolicy: () => policy,
      },
    )
  })

  const lease = async () => {
    const reply = await service.handshake({
      protocolVersion: MAINTENANCE_PROTOCOL_VERSION,
      schemaVersion: MAINTENANCE_SCHEMA_VERSION,
      generationId: 'gen_gc',
    })
    if (reply.status !== 'ready') throw new Error('expected lease')
    return reply
  }

  const command = async (over: Partial<typeof observed> = {}) => {
    const o = { ...observed, ...over }
    return {
      protocolVersion: MAINTENANCE_PROTOCOL_VERSION,
      schemaVersion: MAINTENANCE_SCHEMA_VERSION,
      jobKind: 'worktree-gc' as const,
      runKey: worktreeGcRunKey(o),
      fencingToken: (await lease()).fencingToken,
      observed: o,
    }
  }

  it('hands the policy out with the lease, so a settings flip reaches the next handshake', async () => {
    expect(await lease()).toMatchObject({ worktreeGcMode: 'propose', worktreeGcAfterDays: 14 })
    policy = { mode: 'auto', afterDays: 30 }
    nowMs += 10_000
    expect(await lease()).toMatchObject({ worktreeGcMode: 'auto', worktreeGcAfterDays: 30 })
  })

  it('reads `off` as a policy the janitor is told, not one this service silently applies', async () => {
    policy = { mode: 'off', afterDays: 14 }
    expect(await lease()).toMatchObject({ worktreeGcMode: 'off' })
  })

  it('revalidates through the issues seam and records the occurrence once', async () => {
    const cmd = await command()
    expect(await service.apply(cmd)).toMatchObject({ status: 'applied' })
    expect(tryWorktreeGcObserved).toHaveBeenCalledWith(
      cmd.observed,
      nowMs,
      expect.objectContaining({ kind: 'system', job: 'expiry' }),
    )
    expect(await service.apply(cmd)).toMatchObject({ status: 'already-applied' })
  })

  it('a worktree freed between propose and apply is `precondition`, not an error', async () => {
    tryWorktreeGcObserved.mockResolvedValueOnce({ outcome: 'precondition' })
    expect(
      await service.apply(await command({ worktreePath: '/r/.worktrees/gone' })),
    ).toMatchObject({
      status: 'stale',
      reason: 'precondition',
    })
  })

  it('says not-due when the close is younger than the window', async () => {
    tryWorktreeGcObserved.mockResolvedValueOnce({ outcome: 'not-due' })
    expect(
      await service.apply(await command({ closedAt: '2026-07-17T00:00:00.000Z' })),
    ).toMatchObject({
      status: 'stale',
      reason: 'not-due',
    })
  })

  it('records a REFUSAL as applied, so a dirty tree is not re-asked every 30 seconds', async () => {
    // The occurrence is the ATTEMPT, not the removal: the directory stays, the
    // refusal is in the log once, and the next sweep re-asks after the command
    // row ages out of retention. Retrying each tick would emit a refusal event
    // twice a minute for as long as the work is uncommitted.
    tryWorktreeGcObserved.mockResolvedValueOnce({
      outcome: 'refused',
      reason: 'worktree has unsaved changes',
    })
    const cmd = await command()
    expect(await service.apply(cmd)).toMatchObject({ status: 'applied' })
    expect(await service.apply(cmd)).toMatchObject({ status: 'already-applied' })
  })

  it('refuses a run key that does not describe its own observation', async () => {
    expect(
      await service.apply({ ...(await command()), runKey: 'worktree-gc/somebody-elses-key' }),
    ).toMatchObject({ status: 'stale', reason: 'invalid-run-key' })
    expect(tryWorktreeGcObserved).not.toHaveBeenCalled()
  })

  it('refuses when no issues seam is wired at all', async () => {
    service = new MaintenanceService(
      store,
      {
        run<T>({ write }: { authorize?: () => void; write: () => T }): T {
          return write()
        },
      },
      { now: () => nowMs, leaseTtlMs: 90_000, worktreeGcPolicy: () => policy },
    )
    expect(await service.apply(await command())).toMatchObject({
      status: 'stale',
      reason: 'precondition',
    })
  })
})

describe('projector-lag tells the admins, and only about a stall that is still there (POD-7765)', () => {
  const ADMIN = asUserId('mem_projector_lag_admin')
  const BOARD = 'runtime.board.v1'
  let nowMs: number
  let store: SessionStore
  let service: MaintenanceService
  let emitted: EmitNoticeInput[]
  let resolved: string[]

  beforeEach(async () => {
    nowMs = Date.parse('2026-12-03T12:00:00.000Z')
    store = await openTestStore(':memory:')
    emitted = []
    resolved = []
    service = new MaintenanceService(
      store,
      { run: <T>({ write }: { write: () => T }): T => write() },
      {
        now: () => nowMs,
        leaseTtlMs: 90_000,
        projectorLagNotices: {
          admins: async () => [ADMIN],
          emit: async (notice) => {
            emitted.push(notice)
          },
          resolve: async (key) => {
            resolved.push(key)
          },
        },
      },
    )
    await store.events.saveRuntimeEventProjectionCursor(
      BOARD,
      5_502_587,
      '2026-11-30T09:52:25.000Z',
    )
  })

  const lagging = {
    projector: BOARD,
    state: 'lagging' as const,
    lastEventId: 5_502_587,
    cursorUpdatedAt: '2026-11-30T09:52:25.000Z',
    pendingEventId: 5_502_591,
    pendingSince: '2026-11-30T09:52:26.000Z',
    unprojectedRows: 10_001,
  }

  const commandOf = async (observed: ProjectorLagObservation) => {
    const lease = await service.handshake({
      protocolVersion: MAINTENANCE_PROTOCOL_VERSION,
      schemaVersion: MAINTENANCE_SCHEMA_VERSION,
      generationId: 'gen_lag',
    })
    if (lease.status !== 'ready') throw new Error('expected lease')
    return {
      protocolVersion: MAINTENANCE_PROTOCOL_VERSION,
      schemaVersion: MAINTENANCE_SCHEMA_VERSION,
      jobKind: 'projector-lag' as const,
      runKey: projectorLagRunKey(observed),
      fencingToken: lease.fencingToken,
      observed,
    }
  }

  it('opens one notice per admin for a stall, and records it once', async () => {
    const command = await commandOf(lagging)
    expect(await service.apply(command)).toMatchObject({ status: 'applied' })
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({
      recipientUserId: ADMIN,
      kind: 'projector-lagging',
      subject: { kind: 'server', id: BOARD },
      dedupeKey: projectorLagNoticeKey(BOARD),
    })
    expect(emitted[0]?.title).toContain(BOARD)
    expect(emitted[0]?.body).toContain('has waited 3 days')
    expect(emitted[0]?.body).toContain('more than 10,000 events wait')
    expect(await service.apply(command)).toMatchObject({ status: 'already-applied' })
    expect(emitted).toHaveLength(1)
  })

  it('a cursor that moved since the janitor looked is stale, and nobody is told', async () => {
    await store.events.saveRuntimeEventProjectionCursor(
      BOARD,
      5_502_600,
      '2026-12-03T11:59:00.000Z',
    )
    expect(await service.apply(await commandOf(lagging))).toMatchObject({
      status: 'stale',
      reason: 'precondition',
    })
    expect(emitted).toEqual([])
  })

  it('a short wait with few rows is not due on the server clock', async () => {
    const recent = {
      ...lagging,
      pendingSince: new Date(nowMs - 60_000).toISOString(),
      unprojectedRows: 10,
    }
    expect(await service.apply(await commandOf(recent))).toMatchObject({
      status: 'stale',
      reason: 'not-due',
    })
    expect(emitted).toEqual([])
  })

  it('caught up resolves the notice', async () => {
    const caughtUp = {
      ...lagging,
      state: 'caught-up' as const,
      pendingEventId: null,
      pendingSince: null,
      unprojectedRows: 0,
    }
    expect(await service.apply(await commandOf(caughtUp))).toMatchObject({ status: 'applied' })
    expect(resolved).toEqual([projectorLagNoticeKey(BOARD)])
    expect(emitted).toEqual([])
  })

  it('refuses a run key that does not describe its own observation', async () => {
    const command = await commandOf(lagging)
    expect(
      await service.apply({ ...command, observed: { ...lagging, lastEventId: 1 } }),
    ).toMatchObject({ status: 'stale', reason: 'invalid-run-key' })
  })
})
