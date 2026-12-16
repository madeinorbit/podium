/**
 * THE AGENT STATE A SERVER HOLDS CARRIES NO OBSERVATION (POD-8052), on the run's store engine.
 *
 * How sure the machine is of an agent's state and when it last observed it stay on the machine;
 * the record keeps the state word, its fields, `since` and `stateSource`. What must hold here:
 * - (4) the source a stored state names is the one of its last real change: the daemon (its
 *   real owner, `test-support/daemon-agent-state.ts`) reports no observation of the same state by
 *   another channel, so `sourceFor` answers for the channel that made the change;
 * - (9) a second delivery of the same agent state writes nothing;
 * - (10) a session row stored before POD-8052, whose agent state still holds the two observation
 *   fields, builds a record without them, and a server restart changes nothing a person sees.
 * The two fields are not named here: the state that holds them is made by the machine's own
 * reducer, and what a record may hold is listed ({@link RECORD_STATE_KEYS}).
 * Numbers in parentheses are the points of the POD-8052 acceptance list.
 */
import { initialAgentState, reduceAgentState } from '@podium/harness/metadata'
import { type AgentRuntimeState, asSessionId, type SessionId } from '@podium/model'
import type { RuntimeEvent } from '@podium/protocol/daemon'
import { collectRecords } from '@podium/sync/record-builders'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../live/relay'
import { sourceFor } from '../modules/interactions/synthesis'
import type { SessionStore } from '../store'
import { type RecordReads, serverRecordBuilders } from '../sync/record-builders'
import { daemonAgentState } from '../test-support/daemon-agent-state'
import { attachHostDaemon } from '../test-support/host-daemon'
import { reportToServer } from '../test-support/machine-reports'
import { openTestStore } from '../test-support/open-test-store'
import { seedSessionRow } from '../test-support/session-row-seed'
import { storeSql } from '../test-support/store-sql'

const T0 = Date.parse('2026-12-09T10:00:00.000Z')
const atMs = (ms: number) => new Date(T0 + ms).toISOString()

const registries: SessionRegistry[] = []
const stores: SessionStore[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
  for (const store of stores.splice(0)) await store.close()
})

async function serverWithSession(store?: SessionStore) {
  const opened = store ?? (await openTestStore(':memory:'))
  if (!store) stores.push(opened)
  const reg = await SessionRegistry.create(opened, undefined, { instanceId: 'default' })
  registries.push(reg)
  const machineId = opened.hostMachine!.id
  await attachHostDaemon(reg, () => {})
  const { sessionId } = await reg.live.sessions.createSession({
    agentKind: 'claude-code',
    cwd: '/agent-state-observation',
  })
  await reg.gateway.routeDaemonFrame(machineId, {
    type: 'bind',
    sessionId,
    cmd: 'claude',
    cwd: '/agent-state-observation',
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  })
  const session = () => reg.live.sessions.sessions.get(sessionId as SessionId)!
  return { store: opened, reg, machineId, sessionId: sessionId as SessionId, session }
}

let cursor = 0
/** A state change event of the terminal driver, as the daemon's owner takes it. */
const stateEvent = (change: Record<string, unknown>, ms: number): RuntimeEvent =>
  ({
    t: 'state',
    change,
    at: atMs(ms),
    provenance: 'live',
    observerGeneration: 1,
    turnEpoch: 0,
    cursor: { segmentId: 'segment', components: { seq: ++cursor } },
  }) as unknown as RuntimeEvent

/** The records the server builds for its sessions, as a client app receives them. */
async function records(store: SessionStore): Promise<Map<string, Record<string, unknown>>> {
  const reads = {
    store,
    effectExecutors: { get: () => undefined },
    now: () => T0,
  } as unknown as RecordReads
  const built = await collectRecords(serverRecordBuilders().streamAll(reads, 'session'))
  return new Map(
    built.map(({ value }) => {
      const record = value as Record<string, unknown>
      return [record['sessionId'] as string, record]
    }),
  )
}

/** The keys an agent state off the machine may have: none says how or when it was observed. */
const RECORD_STATE_KEYS = new Set([
  'phase',
  'since',
  'workingMsTotal',
  'nativeSubagentCount',
  'nativeSubagents',
  'awaitingSubagents',
  'idle',
  'need',
  'error',
  'compactingFrom',
  'observationGap',
  'stateSource',
  'turnStartedAt',
])
const keysOutsideTheRecord = (state: object | null | undefined): string[] =>
  Object.keys(state ?? {}).filter((key) => !RECORD_STATE_KEYS.has(key))

describe('the source of an agent state is the one of its last real change (POD-8052, 4)', () => {
  for (const [made, observed, source] of [
    ['hook', 'poll', 'hook'],
    ['poll', 'hook', 'screen-classifier'],
  ] as const) {
    it(`a ${made}-made need followed by ${observed} observations of it: sourceFor answers ${source}`, async () => {
      const s = await serverWithSession()
      const daemon = daemonAgentState(s.reg, s.machineId)
      const confidence = { hook: 1, poll: 0.7 }
      const need = { kind: 'needs_user', need: 'permission', summary: 'Run the tests?' }
      await daemon.take(
        s.sessionId,
        stateEvent({ ...need, source: made, confidence: confidence[made], observedAt: atMs(0) }, 0),
      )
      expect(s.session().agentState).toMatchObject({ phase: 'needs_user', stateSource: made })
      const writes = vi.spyOn(s.store.sessions, 'updateColumns')
      // The other channel sees the same need again and again: as the terminal driver's reading
      // of the screen (a snapshot) and as a restatement on its own channel. The daemon stores
      // what changed its observation and reports none of it.
      for (let i = 1; i <= 20; i += 1) {
        const ms = i * 5_000
        const reading = { ...daemon.current(s.sessionId)!, stateSource: observed }
        await daemon.take(s.sessionId, stateEvent({ kind: 'state_snapshot', state: reading }, ms))
        await daemon.take(
          s.sessionId,
          stateEvent(
            { ...need, source: observed, confidence: confidence[observed], observedAt: atMs(ms) },
            ms,
          ),
        )
      }
      expect(daemon.current(s.sessionId)?.stateSource).toBe(observed)
      expect(writes).not.toHaveBeenCalled()
      const stored = s.session().agentState!
      expect(stored.stateSource).toBe(made)
      expect(keysOutsideTheRecord(stored)).toEqual([])
      expect(sourceFor(stored)).toBe(source)
      const row = await s.store.sessions.getSession(s.sessionId)
      expect(row?.agentState?.stateSource).toBe(made)
    })
  }
})

describe('a second delivery of the same agent state (POD-8052, 9)', () => {
  it('writes nothing', async () => {
    const s = await serverWithSession()
    const body = {
      sessionId: s.sessionId,
      state: {
        phase: 'working',
        since: atMs(0),
        nativeSubagentCount: 0,
        stateSource: 'hook',
      } satisfies AgentRuntimeState,
    }
    await reportToServer(s.reg, s.machineId, 'sessionAgentState', body)
    expect(s.session().agentState).toMatchObject({ phase: 'working', stateSource: 'hook' })
    const writes = vi.spyOn(s.store.sessions, 'updateColumns')
    await reportToServer(s.reg, s.machineId, 'sessionAgentState', body)
    expect(writes).not.toHaveBeenCalled()
  })
})

describe('a session row stored with the observation (POD-8052, 10)', () => {
  it('builds a record without it, and a restart changes nothing a person sees', async () => {
    const s = await serverWithSession()
    const sessionId = asSessionId(s.sessionId)
    // The state as the machine observes it, with how sure and when it last observed it: what a
    // server before POD-8052 stored whole.
    const observed = reduceAgentState(
      initialAgentState(atMs(0)),
      { kind: 'prompt_submitted', source: 'poll', confidence: 0.7, observedAt: atMs(4_000) },
      atMs(0),
    )
    const extra = keysOutsideTheRecord(observed)
    expect(extra).toHaveLength(2)
    const row = (await s.store.sessions.getSession(sessionId))!
    await seedSessionRow(s.store, fixtureWriteScope(), {
      ...row,
      agentState: observed as AgentRuntimeState,
    })
    const stored = await storeSql(s.store).get<{ json: string | object }>(
      sql`SELECT agent_state_json AS json FROM sessions WHERE workspace_id = ${s.store.workspaceId} AND id = ${sessionId}`,
    )
    const raw = typeof stored?.json === 'string' ? JSON.parse(stored.json) : stored?.json
    expect(Object.keys(raw as object)).toEqual(expect.arrayContaining(extra))
    // The store reads the state back without them.
    const readBack = (await s.store.sessions.getSession(sessionId))?.agentState
    expect(readBack).toMatchObject({ phase: 'working', since: atMs(0), stateSource: 'poll' })
    expect(keysOutsideTheRecord(readBack)).toEqual([])
    // The record a client app receives carries none either.
    const before = (await records(s.store)).get(sessionId)!
    expect(before['agentState']).toEqual(readBack)

    // A server restart over the same database.
    await s.reg.dispose()
    registries.splice(registries.indexOf(s.reg), 1)
    const again = await SessionRegistry.create(s.store, undefined, { instanceId: 'default' })
    registries.push(again)
    expect(again.live.sessions.sessions.get(sessionId)?.agentState).toEqual(readBack)
    const after = (await records(s.store)).get(sessionId)!
    expect(after['agentState']).toEqual(before['agentState'])
    expect(after['lastActiveAt']).toEqual(before['lastActiveAt'])
  })
})
