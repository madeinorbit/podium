/**
 * WHAT A WORKING AGENT PUTS INTO THE CHANGE LOG (POD-9453), on the run's engine: nothing of its
 * state or activity. Both reach the client apps on the activity feed while the session runs; its
 * record says them once, when it stops. The machine's reports go through the server's real path.
 * Numbers in parentheses are the points of the acceptance list.
 */
import type { AgentState, SessionId } from '@podium/model'
import type { RuntimeEvent } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it } from 'vitest'
import type { Oracle } from '../modules/sessions/oracle-support'
import { disposeOracles, makeOracle } from '../modules/sessions/oracle-support'
import { agentStateNow } from '../test-support/agent-state-body'
import { reportBatchToServer, reportToServer } from '../test-support/machine-reports'
import { endDeliver, nextDeliverCommand } from '../test-support/session-deliver'
import { runEnded, runStarted } from '../test-support/session-run'

afterEach(async () => await disposeOracles())

const T0 = Date.now() + 60_000
const at = (second: number) => new Date(T0 + second * 1000).toISOString()

/** A running agent with nothing of its start left to happen. */
async function agent(o: Oracle): Promise<SessionId> {
  const { sessionId } = await o.call.sessions.create({ agentKind: 'claude-code', cwd: '/w' })
  await runStarted(o.reg, sessionId)
  await o.reg.gateway.routeDaemonFrame(o.machineId, {
    type: 'bind',
    sessionId,
    cmd: 'claude',
    cwd: '/w',
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  })
  await runEnded(o.reg, sessionId)
  return sessionId as SessionId
}

const activityOf = (sessionId: SessionId, second: number, submitted = false) => ({
  sessionId,
  active: true,
  busy: false,
  lastInputAt: submitted ? at(second) : null,
  lastHumanInputAt: submitted ? at(second) : null,
  lastOutputAt: at(second),
  activityAt: at(second),
  submittedAt: submitted ? at(second) : null,
  personSubmittedAt: submitted ? at(second) : null,
  observedAt: at(second),
})

/** One turn, `start` seconds in: a prompt, tool calls, a permission request, more work, the end. */
function turn(start: number): readonly { second: number; state: AgentState }[] {
  const turnStartedAt = at(start)
  const working: AgentState = { state: 'working', since: at(start), turnStartedAt }
  return [
    { second: start, state: working },
    {
      second: start + 3,
      state: {
        state: 'blocked',
        since: at(start + 3),
        turnStartedAt,
        need: { kind: 'permission', summary: 'Run the tests?', ask: { toolName: 'Bash' } },
      },
    },
    { second: start + 4, state: { ...working, since: at(start + 4) } },
    {
      second: start + 6,
      state: {
        state: 'idle',
        since: at(start + 6),
        outcome: 'done',
        turnStartedAt,
        turnFinishedAt: at(start + 6),
      },
    },
  ]
}

/** What the record says of the agent's state and activity, by any server that ever wrote it. */
const STATE_AND_ACTIVITY: ReadonlySet<string> = new Set([
  'agentState',
  'lastActiveAt',
  'finalState',
  'finalActivityAt',
  'finalTurnFinishedAt',
])

/**
 * The query the design's section 7 measured with, over the whole log: the entries of a session
 * whose record differs from the one before it. `touched`: in its state or activity, whatever else;
 * `only`: in nothing else. (A write of a column the record does not show, such as the first
 * message's binding of the conversation, logs the same record again: that is neither.)
 */
async function sessionEntries(o: Oracle, from: number, ids: readonly SessionId[]) {
  const wanted = new Set<string>(ids)
  const last = new Map<string, Record<string, unknown>>()
  const count = { all: 0, bytes: 0, touched: 0, only: 0 }
  for (const change of await o.store.sync.changesSince(0, 1_000_000)) {
    if (change.entity !== 'session' || !wanted.has(change.entityId)) continue
    const record = JSON.parse(change.payload ?? 'null') as Record<string, unknown>
    const before = last.get(change.entityId)
    last.set(change.entityId, record)
    if (change.seq <= from) continue
    const keys = new Set([...Object.keys(record), ...Object.keys(before ?? {})])
    const differs = [...keys].filter(
      (key) => JSON.stringify(record[key]) !== JSON.stringify(before?.[key]),
    )
    count.all++
    count.bytes += Buffer.byteLength(change.payload ?? '', 'utf8')
    if (differs.some((key) => STATE_AND_ACTIVITY.has(key))) count.touched++
    if (differs.length > 0 && differs.every((key) => STATE_AND_ACTIVITY.has(key))) count.only++
  }
  return count
}

const position = async (o: Oracle) => await o.store.sync.maxChangeSeq()

describe('the change log of a working agent', () => {
  it('ten turns with messages, tool calls and a permission request add no entry for its state or activity; the stop adds one (1)', async () => {
    const o = await makeOracle()
    const id = await agent(o)
    let seq = 0
    const item = async (second: number, value: object) => {
      const cursor = `item-${++seq}`
      const event = {
        t: 'item',
        item: { kind: 'complete', item: { id: cursor, cursor, ts: at(second), ...value } },
        at: at(second),
        provenance: 'live',
        cursor: { segmentId: 'segment', components: { seq } },
        observerGeneration: 1,
        turnEpoch: 1,
      } as unknown as RuntimeEvent
      await o.reg.gateway.routeDaemonFrame(o.machineId, {
        type: 'runtimeEvent',
        sessionId: id,
        deliveryId: cursor,
        event,
      })
    }
    const from = await position(o)
    for (let n = 0; n < 10; n++) {
      const start = n * 10
      await o.call.sessions.sendText({ sessionId: id, text: `Turn ${n}` })
      const command = await nextDeliverCommand(o.daemon, id, { after: n })
      await endDeliver(o.reg, o.machineId, command)
      await reportToServer(o.reg, o.machineId, 'sessionActivity', activityOf(id, start, true))
      await item(start, { role: 'user', text: `Turn ${n}` })
      for (const { second, state } of turn(start)) {
        await reportToServer(o.reg, o.machineId, 'sessionAgentState', {
          sessionId: id,
          state,
          observedAt: at(second),
        })
        await item(second, { role: 'tool', text: '', toolName: 'Bash' })
        await reportToServer(o.reg, o.machineId, 'sessionActivity', activityOf(id, second + 1))
      }
      await item(start + 6, { role: 'assistant', text: 'Done.', answer: true })
    }
    // The reports did arrive.
    expect(await agentStateNow(o.store, id)).toMatchObject({
      state: 'idle',
      turnFinishedAt: at(96),
    })
    const during = await sessionEntries(o, from, [id])
    expect(during).toMatchObject({ touched: 0, only: 0 })

    const stopAt = await position(o)
    await reportToServer(o.reg, o.machineId, 'sessionEnded', {
      sessionId: id,
      end: { kind: 'parked', because: 'memory' },
    })
    await o.reg.machineReports.settled()
    expect((await sessionEntries(o, stopAt, [id])).touched).toBe(1)
    expect(await o.store.sessions.getSession(id)).toMatchObject({
      status: 'hibernated',
      finalActivityAt: at(97),
      finalTurnFinishedAt: at(96),
    })
  })

  it('a replay of 100 turns over 10 sessions adds no entry that carries only state or activity (5)', async () => {
    const o = await makeOracle()
    const ids: SessionId[] = []
    for (let n = 0; n < 10; n++) ids.push(await agent(o))
    const from = await position(o)
    for (let n = 0; n < 10; n++) {
      // Each step reaches the server as one batch of all ten machines' sessions.
      for (const [step] of turn(0).entries()) {
        await reportBatchToServer(
          o.reg,
          o.machineId,
          ids.flatMap((sessionId) => {
            const { second, state } = turn(n * 10)[step]!
            return [
              {
                kind: 'sessionAgentState' as const,
                body: { sessionId, state, observedAt: at(second) },
              },
              {
                kind: 'sessionActivity' as const,
                body: activityOf(sessionId, second + 1, step === 0),
              },
            ]
          }),
        )
      }
    }
    for (const id of ids) expect((await agentStateNow(o.store, id))?.turnFinishedAt).toBe(at(96))
    const counted = await sessionEntries(o, from, ids)
    const stopAt = await position(o)
    for (const sessionId of ids) {
      await reportToServer(o.reg, o.machineId, 'sessionEnded', {
        sessionId,
        end: { kind: 'parked', because: 'memory' },
      })
    }
    await o.reg.machineReports.settled()
    const stops = await sessionEntries(o, stopAt, ids)
    process.stdout.write(
      `100 turns, 10 sessions (UTF-8 payload bytes) ${JSON.stringify({ running: counted, stops })}\n`,
    )
    expect(counted).toEqual({ all: 0, bytes: 0, touched: 0, only: 0 })
    expect(stops).toEqual({ all: 10, bytes: expect.any(Number), touched: 10, only: 0 })
    expect(stops.bytes).toBeGreaterThan(0)
    for (const id of ids) {
      expect(await o.store.sessions.getSession(id)).toMatchObject({
        status: 'hibernated',
        finalActivityAt: at(97),
        finalTurnFinishedAt: at(96),
      })
    }
  })
})
