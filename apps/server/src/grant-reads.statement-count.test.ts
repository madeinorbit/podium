// POD-6789: two model-table builds replace the stored-copy comparison; source queue and registry writes publish atomically. Pins measured at both fixture sizes on the agents VM.
/**
 * A CHANGE READS ITS GRANTS ONCE [POD-6217, server-data rule 8].
 *
 * One write is one operation, and its passes ask about the same session under
 * two rules: the access check and the projection pass read the grants of the
 * session's issue (or of the session when it has none), and the publication's
 * visibility pass (`feed-visibility.ts` `prepareOver`) reads the session's own
 * grants, and the issue's for an issue row. Through the per-operation loader
 * (POD-6189) a repeat of the same key is free, but a different key was a
 * statement of its own, and so was each resource kind: on the server-data bench
 * (POD-6140 result §4) grant reads were 8,062 statements/min, about 3.9 per
 * write. Now the passes ask for the keys the later passes need, and one read
 * covers every kind (`GrantsRepository.loadForResourcesOfKinds`).
 *
 * Grant reads per operation, for a running session on an issue, before -> now:
 * - `sessions.rename` over tRPC: 3 -> 2 (the caller's machine grants, which
 *   the machine-use snapshot reads directly, and the issue's and the session's
 *   grants in one read at the access check); 1 since POD-6350, whose adapter
 *   onto the sync write entry point builds no machine-use snapshot;
 * - `issues.update` over tRPC: 2 -> 1 (the issue's and its session's grants,
 *   one read per kind in the visibility pass, now one);
 * - an `agentObservation` daemon frame (a `sessionAgentState` one since POD-7682): 2 -> 1 (the projection pass reads the
 *   session's own grants with the issue's).
 * Each at 5 and 200 other sessions on the server.
 *
 * POD-6283 made sessions private: their access check, projection and feed
 * visibility read the session's own owner, never a grant. So `sessions.rename`
 * reads only the caller's machine grants (2 -> 1), and an `agentObservation`
 * frame reads none (1 -> 0). `issues.update` still reads its issue's grants.
 *
 * POD-6288 made tasks shared: every member reads every task and a legacy issue
 * grant decides nothing (design §2.2, §4.1), so `issues.update` reads no grant
 * either (1 -> 0).
 */

import { asUserId, firstAdminMemberId, type IssueId, type SessionId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { userCommandPrincipal } from './command-principal'
import { SessionRegistry } from './live/relay'
import { appRouter } from './router'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import type { SessionStore } from './store'
import { agentStateNow } from './test-support/agent-state-body'
import { OPERATOR } from './test-support/capabilities'
import { attachHostDaemon } from './test-support/host-daemon'
import { reportHandshake, reportToServer } from './test-support/machine-reports'
import { openTestStore } from './test-support/open-test-store'
import { requestPartsOf } from './test-support/request-parts'
import {
  expectConstantStatements,
  type PinnedCounts,
  quietBackgroundWork,
  type StatementPin,
  type StatementTally,
} from './test-support/statement-count'

interface Fixture {
  store: SessionStore
  reg: SessionRegistry
  issueId: IssueId
  /** Running, on the issue. */
  sessionId: SessionId
  call: ReturnType<typeof appRouter.createCaller>
}

const reader = asUserId('reader')

async function settle(reg: SessionRegistry): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
  await reg.live.sessions.flushBroadcasts()
  await new Promise((resolve) => setTimeout(resolve, 20))
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}

/** One running session on a shared issue, among `size` running sessions with none. */
async function fixture(size: number): Promise<Fixture> {
  const store = await openTestStore(':memory:')
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  await attachHostDaemon(reg, () => {}, { repos: ['/repo'] })
  await quietBackgroundWork(reg)
  const owner = firstAdminMemberId()
  const issue = await reg.issues.crud.create(reg.issues.reports.store.serverWriter, {
    repoPath: '/repo',
    title: 'Shared issue',
    startNow: false,
  })
  const start = async (cwd: string, issueId?: IssueId): Promise<SessionId> => {
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'codex',
      cwd,
      ...(issueId ? { issueId } : {}),
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'codex',
      cwd,
      agentKind: 'codex',
      geometry: { cols: 80, rows: 24 },
    } as never)
    return sessionId
  }
  const sessionId = await start('/repo/w', issue.id)
  for (let i = 0; i < size; i++) await start(`/other/w${i}`)
  // Edges on both resources, so each read returns a row.
  for (const [resourceKind, resourceId] of [
    ['issue', issue.id],
    ['session', sessionId],
  ] as const) {
    await store.grants.upsert({
      resourceKind,
      resourceId,
      grantee: reader,
      verb: 'read',
      owner,
      visibility: 'personal',
      createdAt: '2026-10-17T00:00:00.000Z',
      actorKind: 'user',
      actorId: owner,
      onBehalfOf: null,
    })
  }
  // POD-7725 (f65d60f897): the connect handshake is setup, not part of each state report.
  await reportHandshake(reg, reg.sessionStore.hostMachine!.id)
  const repos = reg.services.repos

  const call = appRouter.createCaller({
    ...requestPartsOf(reg),
    repos,
    capability: OPERATOR,
    principal: userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, owner, 'admin'),
  })
  await settle(reg)
  return { store, reg, issueId: issue.id, sessionId, call }
}

const grantReads = (tally: StatementTally): number =>
  [...tally.byQuery].reduce(
    (n, [key, count]) => (/^select\b.*\bfrom "grants"/i.test(key) ? n + count : n),
    0,
  )

const expectGrantReads = (counts: PinnedCounts, reads: number): void => {
  expect(grantReads(counts.small), 'grant reads at the small size').toBe(reads)
  expect(grantReads(counts.large), 'grant reads at the large size').toBe(reads)
}

const pin = (
  name: string,
  run: (f: Fixture) => Promise<unknown>,
  check: (f: Fixture) => Promise<void>,
): StatementPin<Fixture> => ({
  name,
  setup: fixture,
  target: (f) => f.store,
  run: async (f) => {
    await run(f)
    await settle(f.reg)
  },
  check: async (_result, f) => await check(f),
  teardown: async (f) => {
    await f.reg.dispose()
    await f.store.close()
  },
})

const at = '2026-10-17T12:00:10.000Z'
const idle = { phase: 'idle' as const, since: at, workingMsTotal: 0, nativeSubagentCount: 0 }

describe('grant reads per change, a running session on an issue: pinned at 5 and 200', () => {
  it('sessions.rename does not read session or machine grants', async () => {
    const counts = await expectConstantStatements(
      pin(
        'sessions.rename (on an issue)',
        async (f) => await f.call.sessions.rename({ sessionId: f.sessionId, name: 'Renamed' }),
        async (f) =>
          expect((await f.store.sessions.loadSession(f.sessionId))?.name).toBe('Renamed'),
      ),
      RENAME,
    )
    expectGrantReads(counts, 0)
  })

  it('issues.update reads no grant', async () => {
    const counts = await expectConstantStatements(
      pin(
        'issues.update',
        async (f) => await f.call.issues.update({ id: f.issueId, patch: { priority: 1 } }),
        async (f) => expect((await f.store.issues.getIssue(f.issueId))?.priority).toBe(1),
      ),
      ISSUE_UPDATE,
    )
    expectGrantReads(counts, 0)
    for (const tally of [counts.small, counts.large]) {
      const marks = [...tally.byQuery].filter(([key]) =>
        key.includes('coalesce(max("id"), 0) from "sync_capture"'),
      )
      expect(marks.reduce((sum, [, count]) => sum + count, 0)).toBe(1)
    }
  })

  // Since POD-7682 the agent state arrives as the daemon's own `sessionAgentState` report.
  it('a sessionAgentState frame reads no grant', async () => {
    const counts = await expectConstantStatements(
      pin(
        'sessionAgentState (on an issue)',
        async (f) =>
          await reportToServer(f.reg, f.reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
            sessionId: f.sessionId,
            state: idle,
          } as never),
        async (f) =>
          expect((await agentStateNow(f.reg.sessionStore, f.sessionId))?.state).toBe('idle'),
      ),
      AGENT_STATE,
    )
    expectGrantReads(counts, 0)
  })
})

// Measured on the polaris VM (see the header for the grant reads in each).
// POD-6219: the session write's delivery trigger counted the session's and its
// issue's pending mail (two statements); the flush now asks for both in one: -1.
// POD-6218: the earliest admin is one statement, once per operation: issues.update -1.
// Incoming scoped-write receipt reads plus private owner-only session/shared-task projection.
// POD-6920: derived change capture (no build before the write; one drain after it): 25 -> 21.
// POD-7682: the session record no longer reads runtime_event_checkpoints for asks_user: 21 -> 20.
// POD-7843: the mail re-check after a saved change is a local refresh now, outside the counted operation: 20 -> 19.
const RENAME = 19
// POD-6791: measured on the integration base at 63. Sharing the issue and
// body-header reads on both sides of the write removes two statements.
// POD-6864: re-measured on integrate/6253-sync-log 964ad37114 at both sizes: 78 -> 79.
// POD-6920: derived change capture: 79 -> 66. The issue's sessions watch only
// its reference columns, so a priority edit rebuilds none of them: 66 -> 57.
// The authority now marks the transaction's pre-existing capture before applying
// the command (captureMark, POD-7100): one scalar read, not another grant read.
// POD-7552: an issue's visibility edge is no access move (POD-6288), so a write to a
// shared issue records none: still 58.
// POD-7682: the session record no longer reads runtime_event_checkpoints for asks_user: 58 -> 57.
// POD-7843: the mail re-check after a saved change is a local refresh now, outside the counted operation: 57 -> 55.
// POD-7964 (83d9189aaa): removing the issue-event feed removes its capture and publication: 55 -> 51.
// Integration row/query changes: 51 -> 53.
const ISSUE_UPDATE = 53
// POD-6920: derived change capture: 24 -> 17.
// POD-7682: the frame is the daemon's sessionAgentState report, not an observation. Stored
// as told and followed by the state reactions (the queued-message tallies, the pending
// interactions and the user preference read of the notice); no grant read: 17 -> 24.
// POD-7288: the write no longer evaluates the device principal's feed slice in the commit; the log tail reads it once per wake-up, only on a process holding sockets: 24 -> 23.
// POD-7725 (f65d60f897): report-batch bookkeeping adds four fixed statements: 23 -> 27.
// POD-7843 (627dc517d6): the mail re-check leaves the counted operation: 27 -> 25.
// POD-8045 (a97808d0d8): the three projection passes read draft times from SQL: 25 -> 28.
// Integration row/query changes: 28 -> 39.
// POD-9448: the state is saved in session_agent_state (one upsert), and a session that is still
// starting asks once whether a later run has started: 39 -> 41.
// POD-9453: no write of the session row and so no change log, no capture drain and no record
// builds for it; the fleet's count reads the saved states of the running sessions in one: 41 -> 31.
const AGENT_STATE = 31
