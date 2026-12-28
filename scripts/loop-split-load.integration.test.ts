import { asIssueId, firstAdminMemberId, type SessionId } from '@podium/model'
import { CLIENT_WIRE_VERSION } from '@podium/protocol'
import { startLoopMetrics } from '@podium/runtime/loop-metrics'
import { fixtureWriteScope } from '@podium/sync/testing'
import { describe, expect, it } from 'vitest'
import { SessionRegistry } from '../apps/server/src/live/relay'
import { perf } from '../apps/server/src/modules/perf/registry'
import type { IssueRow } from '../apps/server/src/store'
import { attachHostDaemon } from '../apps/server/src/test-support/host-daemon'
import { openTestStore } from '../apps/server/src/test-support/open-test-store'
import { relayFeed } from '../apps/server/src/test-support/relay-feed'

const SESSION_COUNT = 588
const ISSUE_COUNT = 800
const INTERACTION_P95_TARGET_MS = 25
const INTERACTION_P99_TARGET_MS = 50
const LOOP_P99_TARGET_MS = 50
const INTERACTION_CYCLES = 250
const CLIENT_COUNT = 2

function issueRow(seq: number): IssueRow {
  const timestamp = '2026-07-18T00:00:00.000Z'
  return {
    id: asIssueId(`iss_load_${seq}`),
    ownerUserId: firstAdminMemberId(),
    visibility: 'personal',
    createdByActor: firstAdminMemberId(),
    createdByOnBehalfOf: firstAdminMemberId(),
    repoPath: '/representative-load',
    seq,
    title: `Representative issue ${seq}`,
    description: '',
    stage: 'backlog',
    worktreePath: null,
    branch: null,
    parentBranch: 'main',
    defaultAgent: 'shell',
    defaultModel: 'auto',
    defaultEffort: 'auto',
    linearId: null,
    linearIdentifier: null,
    linearUrl: null,
    activityNotes: null,
    notesUpdatedAt: null,
    suggestedStage: null,
    suggestedReason: null,
    blockedBy: [],
    dependencyNote: null,
    prUrl: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    archived: false,
    priority: 2,
    type: 'task',
    assignee: null,
    parentId: null,
    acceptance: null,
    dueAt: null,
    deferUntil: null,
    closedReason: null,
    closedAt: null,
    supersededBy: null,
    duplicateOf: null,
    estimateMin: null,
    needsHuman: false,
    humanQuestion: null,
  }
}

function percentile(values: number[], quantile: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(quantile * sorted.length) - 1))
  return sorted[index] ?? 0
}

async function until(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for publication')
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

describe('loop split representative load', () => {
  it('holds publication interaction and event-loop targets at 588 sessions / 800 issues', async () => {
    const store = await openTestStore(':memory:')
    await store.repos.addRepo('/representative-load', store.hostMachine!.id)
    await store.transact(async () => {
      for (let seq = 1; seq <= ISSUE_COUNT; seq += 1)
        await store.issues.upsertIssue(fixtureWriteScope(), issueRow(seq))
    })
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    await attachHostDaemon(registry)
    const sessionIds: SessionId[] = []
    let loop: ReturnType<typeof startLoopMetrics> | undefined
    try {
      for (let index = 0; index < SESSION_COUNT; index += 1) {
        sessionIds.push(
          (
            await registry.live.sessions.createSession({
              agentKind: 'shell',
              cwd: `/representative-load/session-${index}`,
            })
          ).sessionId,
        )
      }
      registry.live.sessions.flushBroadcasts()
      expect(await registry.live.sessions.readSessionFacts()).toHaveLength(SESSION_COUNT)
      // A listing answers the newest 100 unless its caller asks for more (POD-9010).
      expect(
        await registry.services.issues.reports.list(undefined, undefined, undefined, ISSUE_COUNT),
      ).toHaveLength(ISSUE_COUNT)

      const clients: Array<{
        id: string
        publications: string[]
        attached: string[]
        allowedSessionIds: SessionId[]
      }> = []
      const sessionsPerWorld = Math.ceil(SESSION_COUNT / 4)
      for (let clientIndex = 0; clientIndex < CLIENT_COUNT; clientIndex += 1) {
        const publications: string[] = [],
          attached: string[] = []
        // Two live transports for the same scoped operator model concurrent
        // browser tabs and exercise view-key coalescing. Differing-world and
        // revocation correctness is pinned separately in the focused suite.
        const allowedSessionIds = Array.from({ length: sessionsPerWorld }, (_, offset) => {
          const sessionId = sessionIds[offset % SESSION_COUNT]
          if (!sessionId) throw new Error('representative session fixture is empty')
          return sessionId
        })
        const id = registry.clientGateway.attachClient({
          send: (message) => {
            if (message.type === 'attached') attached.push(message.sessionId)
          },
          userId: firstAdminMemberId(),
          userRole: 'admin',
        })
        clients.push({ id, publications, attached, allowedSessionIds })
        await registry.clientGateway.routeClientFrame(id, {
          type: 'hello',
          clientId: '',
          viewport: { cols: 80, rows: 24, dpr: 1 },
          wireVersion: CLIENT_WIRE_VERSION,
          caps: ['metadataDelta', 'sync.http.v1'],
        })
        // Saved data comes on the app's `/feed` socket (POD-7769).
        relayFeed(registry).attach((message) => {
          if (message.type === 'feedResume' || message.type === 'feedDelta') {
            publications.push(JSON.stringify(message))
          }
        })
      }
      await until(() => clients.every((client) => client.publications.length > 0), 15_000)
      // Hello changes the ViewKey after the pre-capability bootstrap has already
      // been queued. Do not let that intentional bootstrap replacement bleed
      // into the measured steady-state window.
      await new Promise((resolve) => setTimeout(resolve, 250))

      perf.reset()
      const loopWarnings: string[] = []
      loop = startLoopMetrics({
        longTickMs: LOOP_P99_TARGET_MS,
        sampleMs: 50,
        onLongTick: (ms, classification) =>
          loopWarnings.push(
            `long tick ${ms.toFixed(0)}ms${classification ? ` verdict=${classification.verdict}` : ''}`,
          ),
      })
      await new Promise((resolve) => setTimeout(resolve, 25))

      const interactionMs: number[] = []
      for (let cycle = 0; cycle < INTERACTION_CYCLES; cycle += 1) {
        const client = clients[cycle % clients.length]
        if (!client) throw new Error('representative client fixture is empty')
        const targetSession = client.allowedSessionIds[cycle % client.allowedSessionIds.length]
        if (!targetSession) throw new Error('representative scoped world is empty')
        for (const type of ['attach', 'detach'] as const) {
          const attachedBefore = client.attached.length
          const startedAt = performance.now()
          // The gateway's async handler is the completion boundary. A terminal
          // attach replies with `attached`; detach has no wire acknowledgement.
          // Neither changes a durable record, so neither owes a feed delta.
          await registry.clientGateway.routeClientFrame(client.id, {
            type,
            sessionId: targetSession,
          })
          await registry.live.sessions.flushBroadcasts()
          if (type === 'attach') {
            expect(client.attached.length).toBe(attachedBefore + 1)
            expect(client.attached.at(-1)).toBe(targetSession)
          }
          expect(perf.snapshot().phases[`ws.${type}`]?.count).toBe(cycle + 1)
          interactionMs.push(performance.now() - startedAt)
        }
        // Representative interaction cadence; do not turn this into a worker
        // throughput benchmark that no human client can generate.
        await new Promise((resolve) => setTimeout(resolve, 5))
      }

      const eventLoop = loop.snapshot()
      const phases = perf.snapshot().phases
      expect(percentile(interactionMs, 0.95)).toBeLessThan(INTERACTION_P95_TARGET_MS)
      expect(percentile(interactionMs, 0.99)).toBeLessThan(INTERACTION_P99_TARGET_MS)
      expect(eventLoop.p99, loopWarnings.join('\n')).toBeLessThan(LOOP_P99_TARGET_MS)
      expect(phases['ws.attach']).toMatchObject({ count: INTERACTION_CYCLES })
      expect(phases['ws.detach']).toMatchObject({ count: INTERACTION_CYCLES })
      expect(phases['ws.attach']?.p95Ms).toBeLessThan(INTERACTION_P95_TARGET_MS)
      expect(phases['ws.attach']?.p99Ms).toBeLessThan(INTERACTION_P99_TARGET_MS)
      expect(phases['ws.detach']?.p95Ms).toBeLessThan(INTERACTION_P95_TARGET_MS)
      expect(phases['ws.detach']?.p99Ms).toBeLessThan(INTERACTION_P99_TARGET_MS)
      expect(phases['sessionsBroadcast.total']?.p99Ms).toBeLessThan(LOOP_P99_TARGET_MS)
    } finally {
      loop?.stop()
      await registry.dispose()
      await store.close()
    }
  }, 60_000)
})
