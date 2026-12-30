/**
 * A STATE REPORT ASKS FOR ITS OWNER'S SETTINGS ONCE [POD-6218,
 * server-data rule 8].
 *
 * This originally pinned the default principal of a runtime state snapshot.
 * POD-7597 (bd9965a2a4) removed the ambient admin from projections, and
 * POD-7682 (9d4701738f) moved state transitions to daemon reports. Send that
 * report for a non-admin's session: its notification reaction reads the owner's
 * preferences once, and never chooses the first admin as a recipient.
 */
import { asUserId, type SessionId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from './live/relay'
import type { SessionStore } from './store'
import { memberFacts } from './store/fixtures/test-support'
import { agentStateNow } from './test-support/agent-state-body'
import { attachHostDaemon } from './test-support/host-daemon'
import { reportHandshake, reportToServer } from './test-support/machine-reports'
import { openTestStore } from './test-support/open-test-store'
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
  ids: SessionId[]
  checkOwnerReads(): void
}

const OWNER = asUserId('state-owner')

/** `size` bound codex sessions on the app-server contract driver. */
async function fixture(size: number): Promise<Fixture> {
  const store = await openTestStore(':memory:')
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  await attachHostDaemon(reg, () => {})
  await quietBackgroundWork(reg)
  await memberFacts(store).create({
    id: OWNER,
    displayName: 'Session owner',
    email: null,
    role: 'member',
    createdAt: at,
    disabledAt: null,
  })
  // The owner's native login is usable only on a machine in their custody.
  await store.machines.setMachineOwner(reg.sessionStore.hostMachine!.id, OWNER)
  const ids: SessionId[] = []
  for (let i = 0; i < size; i++) {
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'codex',
      cwd: `/w${i}`,
      ownerUserId: OWNER,
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'codex',
      cwd: `/w${i}`,
      agentKind: 'codex',
      geometry: { cols: 80, rows: 24 },
      driverId: 'codex-app-server',
    } as never)
    ids.push(sessionId)
  }
  // POD-7725 (f65d60f897): a connect handshake is outside the per-report window.
  await reportHandshake(reg, reg.sessionStore.hostMachine!.id)
  await settle(reg)
  const adminRead = vi.spyOn(store.users, 'earliestAdmin')
  const settingsRead = vi.spyOn(store.settings, 'getSettingsFor')
  return {
    store,
    reg,
    ids,
    checkOwnerReads: () => {
      expect(adminRead).not.toHaveBeenCalled()
      expect(settingsRead).toHaveBeenCalledWith(OWNER)
      for (const [member] of settingsRead.mock.calls) expect(member).toBe(OWNER)
    },
  }
}

/** Let the frame's unawaited bus listeners and the coalesced broadcast finish. */
async function settle(reg: SessionRegistry): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
  await reg.live.sessions.flushBroadcasts()
  await new Promise((resolve) => setTimeout(resolve, 20))
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}

const reads = (tally: StatementTally, table: RegExp): number =>
  [...tally.byQuery].reduce((n, [key, count]) => (table.test(key) ? n + count : n), 0)

const USERS = /^select\b.*\bfrom "users"/i
// The instance settings are a workspace key, in workspace_meta since POD-7013.
const META = /^select\b.*\bfrom "workspace_meta"/i
const PREFERENCES = /^select\b.*\bfrom "user_preferences"/i

const expectReads = (counts: PinnedCounts, table: RegExp, expected: number): void => {
  expect(reads(counts.small, table), `${table} at the small size`).toBe(expected)
  expect(reads(counts.large, table), `${table} at the large size`).toBe(expected)
}

const at = '2026-10-17T12:00:20.000Z'

const asking = {
  phase: 'needs_user' as const,
  since: at,
  workingMsTotal: 0,
  nativeSubagentCount: 0,
  need: { kind: 'question' as const, summary: 'Which file?' },
}

const pin: StatementPin<Fixture> = {
  name: 'sessionAgentState for its non-admin owner',
  setup: fixture,
  target: (f) => f.store,
  run: async (f) => {
    const refusal = await reportToServer(
      f.reg,
      f.reg.sessionStore.hostMachine!.id,
      'sessionAgentState',
      { sessionId: f.ids[0]!, state: asking },
    )
    await settle(f.reg)
    return refusal
  },
  check: async (refusal, f) => {
    expect(refusal).toBeUndefined()
    expect(await agentStateNow(f.store, f.ids[0]!)).toMatchObject({
      state: 'blocked',
      need: asking.need,
    })
    f.checkOwnerReads()
  },
  teardown: async (f) => {
    await f.reg.dispose()
    await f.store.close()
  },
}

describe('the owner per state report: pinned at 5 and 200 sessions', () => {
  it('reads its owner settings once without an ambient admin', async () => {
    const counts = await expectConstantStatements(pin, AGENT_STATE)
    expectReads(counts, USERS, 0)
    expectReads(counts, META, 1)
    expectReads(counts, PREFERENCES, 1)
  })
})

// POD-7682 (9d4701738f) rejects runtime state events; pin the accepted report and its reactions instead.
// POD-7725 (f65d60f897) adds batch bookkeeping; POD-8045 (a97808d0d8) reads draft times in projections.
// POD-7301 (30dc2fa3d9): the first phase events also schedule housekeeping.steward-poll (+1).
// A needs_user report runs the owner notification and attention reactions, reading the
// owner's settings once: the integrated report costs 42 statements at both sizes.
// POD-9448: the state is saved in session_agent_state (one upsert), and a session that is still
// starting asks once whether a later run has started: 42 -> 44.
// POD-9453: no write of the session row and so no change log, no capture drain and no record
// builds for it; the fleet's count reads the saved states of the running sessions in one: 44 -> 37.
const AGENT_STATE = 37
