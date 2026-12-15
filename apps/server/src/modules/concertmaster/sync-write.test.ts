/**
 * THE CONCERTMASTER COMMANDS ON THE SYNC WRITE ENTRY POINT (POD-7211), on a
 * composed server: the feature gate, the mark and its briefing, the agent's
 * commands over the relay on its own session only, the person's response
 * reaching the agent, and the conversation as synced records.
 */

import {
  type AgentRuntimeState,
  actorUser,
  asThreadId,
  firstAdminMemberId,
  INSTANCE_PREFERENCES_ROW_ID,
  type SessionId,
} from '@podium/model'
import type { ServerMessage } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { attachTestClient } from '../../test-support/client-transport'
import { applySessionAgentState } from '../../test-support/machine-reports'
import { expectReactionsSettle } from '../../test-support/reactions'
import { disposeOracles, makeOracle, type Oracle } from '../sessions/oracle-support'
import { FAMILY_COMMAND_NAMES } from '../sync-write/family-commands'
import {
  appliedReply,
  changeRows,
  envelope,
  head,
  rowsOf,
  submit,
} from '../sync-write/outbox-test-support'
import { concertmasterAskAttention } from './reactions'

afterEach(() => disposeOracles())

type RelayResult = Extract<ControlMessage, { type: 'agentRelayResult' }>
let request = 0

async function relay(
  o: Oracle,
  sessionId: SessionId,
  router: string,
  proc: string,
  input: unknown,
): Promise<RelayResult> {
  const requestId = `r-cm-${++request}`
  await o.reg.gateway.routeDaemonFrame(o.store.hostMachine!.id, {
    type: 'agentRelayRequest',
    requestId,
    sessionId,
    router,
    proc,
    input,
  })
  const answered = (): RelayResult | undefined =>
    o.daemon.find(
      (msg): msg is RelayResult => msg.type === 'agentRelayResult' && msg.requestId === requestId,
    )
  await vi.waitFor(() => expect(answered()).toBeDefined())
  return answered() as RelayResult
}

const agentSubmit = async (o: Oracle, sessionId: SessionId, command: string, input: unknown) =>
  (await relay(o, sessionId, 'sync', 'submit', envelope(command, input, `mut-${++request}`)))
    .result as { outcome: string; result?: Record<string, unknown>; refusal?: { message: string } }

async function agent(o: Oracle): Promise<SessionId> {
  return (await o.reg.live.sessions.createSession({ agentKind: 'claude-code', cwd: '/w' }))
    .sessionId
}

async function enable(o: Oracle): Promise<void> {
  appliedReply(
    await submit(
      o,
      envelope(
        'records.instancePreferences.edit',
        { id: INSTANCE_PREFERENCES_ROW_ID, patch: { experimental: { concertmaster: true } } },
        `mut-flag-${++request}`,
      ),
    ),
  )
  expect(await o.reg.live.concertmaster?.enabled()).toBe(true)
}

const mark = async (o: Oracle, sessionId: SessionId, on = true) =>
  await submit(o, envelope('concertmaster.assign', { sessionId, on }, `mut-mark-${++request}`))

describe('the concertmaster commands on the entry point', () => {
  it('are registered sync writes', async () => {
    const o = await makeOracle()
    for (const name of ['say', 'ack', 'ask', 'update', 'resolve', 'retract', 'assign', 'respond']) {
      expect(o.reg.services.syncWrite.registry.names()).toContain(`concertmaster.${name}`)
      expect(FAMILY_COMMAND_NAMES).toContain(`concertmaster.${name}`)
    }
  })

  it('refuse while the feature is off, and for a session that is not marked', async () => {
    const o = await makeOracle()
    const sessionId = await agent(o)
    expect(await mark(o, sessionId)).toMatchObject({
      outcome: 'rejected',
      refusal: { kind: 'unauthorized' },
    })
    await enable(o)
    const said = await agentSubmit(o, sessionId, 'concertmaster.say', { body: 'hello' })
    expect(said.outcome).toBe('rejected')
    expect(said.refusal?.message).toMatch(/not a Concertmaster/)
    expect(await o.reg.live.concertmaster?.conversation(sessionId)).toEqual([])
  })

  it('marks a session, briefs its agent, and carries the mark on the session record', async () => {
    const o = await makeOracle()
    await enable(o)
    const sessionId = await agent(o)
    const reply = appliedReply(await mark(o, sessionId))
    expect(reply.result).toEqual({ concertmaster: true, changed: true })
    expect((await o.reg.live.sessions.sessionById(sessionId))?.concertmaster).toBe(true)
    const ledger = await o.store.messages.listLedger({ sessionId, limit: 20 })
    expect(
      ledger.some((m) => m.fromKind === 'system' && /podium concertmaster say/.test(m.body)),
    ).toBe(true)
    // Clearing it is the way back. The mark is a row write (POD-8156): the resident copy the
    // read prefers has it once the follower read the change.
    appliedReply(await mark(o, sessionId, false))
    await o.reg.sessionFollower.catchUp(sessionId)
    expect((await o.reg.live.sessions.sessionById(sessionId))?.concertmaster).toBeUndefined()
  })

  it("briefs a marked session with its person's memory section, and prime carries the same block (POD-7747)", async () => {
    const o = await makeOracle()
    await enable(o)
    const sessionId = await agent(o)
    const owner = (await o.store.sessions.getSession(sessionId))?.ownerUserId
    expect(owner).toBeDefined()
    await o.reg.services.personMemory!.write(
      { kind: 'person', userId: owner! },
      { text: 'Prefers squash merges.', said: true },
    )
    // Not a Concertmaster yet: phase 1 gives it nothing (D2).
    expect(await o.reg.services.memoryPrompt!.forSession(sessionId)).toBe('')

    appliedReply(await mark(o, sessionId))
    const section = await o.reg.services.memoryPrompt!.forSession(sessionId)
    expect(section).toContain('(said) Prefers squash merges.')
    const ledger = await o.store.messages.listLedger({ sessionId, limit: 20 })
    const briefing = ledger.find(
      (m) => m.fromKind === 'system' && /podium concertmaster say/.test(m.body),
    )
    expect(briefing?.body).toContain(section)

    // A fresh or compacted context: the prime carries the same block.
    const primed = await relay(o, sessionId, 'issues', 'prime', {})
    expect(primed.ok).toBe(true)
    expect(String(primed.result)).toContain(section)
    // Another session of the same person, not marked: nothing.
    const other = await agent(o)
    expect(String((await relay(o, other, 'issues', 'prime', {})).result)).not.toContain(
      'Prefers squash merges.',
    )
  })

  it("writes the agent's messages and asks as records of its own session, and lists them", async () => {
    const o = await makeOracle()
    await enable(o)
    const sessionId = await agent(o)
    appliedReply(await mark(o, sessionId))

    const said = await agentSubmit(o, sessionId, 'concertmaster.say', {
      body: 'The fix is merged.',
    })
    expect(said).toMatchObject({ outcome: 'applied', result: { ok: true } })
    const acked = await agentSubmit(o, sessionId, 'concertmaster.ack', { body: 'On it.' })
    expect(acked).toMatchObject({ outcome: 'applied', result: { ok: true } })
    const asked = await agentSubmit(o, sessionId, 'concertmaster.ask', {
      kind: 'decision',
      title: 'Ship today?',
      options: ['Ship', 'Wait'],
    })
    expect(asked).toMatchObject({ outcome: 'applied', result: { ok: true, number: 1 } })
    const bad = await agentSubmit(o, sessionId, 'concertmaster.ask', {
      kind: 'decision',
      title: 'Ship?',
      options: ['Only one'],
    })
    expect(bad.refusal?.message).toMatch(/two options/)

    const conversation = await o.reg.live.concertmaster?.conversation(sessionId)
    // Entries said within one millisecond order by their minted ids, so the
    // three are compared as a set; conversation order has its own unit test.
    const said3 = conversation?.map((entry) => [entry.kind, entry.body, entry.status])
    expect(said3).toHaveLength(3)
    expect(said3).toEqual(
      expect.arrayContaining([
        ['say', 'The fix is merged.', undefined],
        ['ack', 'On it.', undefined],
        ['ask', 'Ship today?', 'open'],
      ]),
    )
    // The entries are on the change log as `concertmasterEntry` records.
    expect((await changeRows(o)).map((row) => row.entity)).toContain('concertmasterEntry')

    const listed = await relay(o, sessionId, 'concertmaster', 'list', {})
    expect(listed).toMatchObject({ ok: true })
    expect((listed.result as { asks: { number: number }[] }).asks.map((a) => a.number)).toEqual([1])

    // Another session reaches none of it: the target is always the caller.
    const other = await agent(o)
    const stray = await agentSubmit(o, other, 'concertmaster.resolve', { number: 1 })
    expect(stray.outcome).toBe('rejected')
  })

  it("settles an ask with the person's response and delivers it to the agent", async () => {
    const o = await makeOracle()
    await enable(o)
    const sessionId = await agent(o)
    appliedReply(await mark(o, sessionId))
    await agentSubmit(o, sessionId, 'concertmaster.ask', { title: 'Which database?' })
    const [ask] = (await o.reg.live.concertmaster?.conversation(sessionId)) ?? []
    const env = envelope(
      'concertmaster.respond',
      { sessionId, entryId: ask?.entryId, response: 'answered', text: 'Postgres' },
      'mut-respond',
    )
    expect(appliedReply(await submit(o, env)).result).toEqual({ settled: true, status: 'answered' })
    const rows = await rowsOf(o, 'mut-respond')
    expect(rows.map((row) => row.entity)).toContain('concertmasterEntry')
    const [settled] = (await o.reg.live.concertmaster?.conversation(sessionId)) ?? []
    expect(settled).toMatchObject({ status: 'answered', answer: 'Postgres', settledBy: 'user' })
    const ledger = await o.store.messages.listLedger({ sessionId, limit: 20 })
    expect(
      ledger.some(
        (m) =>
          m.fromKind === 'operator' &&
          m.body === 'Answer to ask #1 (question: "Which database?"): Postgres',
      ),
    ).toBe(true)
    // The agent settling it again is told it was answered, and nothing changes.
    const again = await agentSubmit(o, sessionId, 'concertmaster.retract', { number: 1 })
    expect(again.result).toMatchObject({ settled: false })
  })

  it('refuses an offer from a Concertmaster and points at its own commands', async () => {
    const o = await makeOracle()
    await enable(o)
    const sessionId = await agent(o)
    appliedReply(await mark(o, sessionId))
    const offer = await agentSubmit(o, sessionId, 'offer.set', {
      message: 'Ready',
      actions: [{ label: 'Merge', prompt: 'Merge it' }],
    })
    expect(offer.outcome).toBe('rejected')
    expect(offer.refusal?.message).toMatch(/podium concertmaster ask/)
  })

  it("adds the person's message to the conversation once its delivery is confirmed", async () => {
    const o = await makeOracle()
    await enable(o)
    const sessionId = await agent(o)
    appliedReply(await mark(o, sessionId))
    const at = new Date().toISOString()
    await o.store.messages.addMessage(fixtureWriteScope(), {
      id: 'msg_person_1',
      threadId: asThreadId('msg_person_1'),
      inReplyTo: null,
      fromKind: 'operator',
      fromSession: null,
      fromIssue: null,
      attribution: { actor: actorUser(firstAdminMemberId()), onBehalfOf: null },
      toKind: 'session',
      toId: sessionId,
      kind: 'message',
      urgency: 'fyi',
      lifecycle: 'wait',
      body: 'explain the concertmaster thing',
      expiresAt: null,
      createdAt: at,
      deliveryStatus: 'stored',
      deliveredAt: null,
      deliveredTo: null,
      ackedBy: null,
      hop: 0,
      clampedFrom: null,
      remindedAt: null,
      expectsResponse: false,
    })
    expect(await o.reg.live.concertmaster?.conversation(sessionId)).toEqual([])
    // Chat capture keys a person's message by its attribution. Confirm it through the
    // composed writer, then run the worker boundary this machine fixture does not start.
    await o.reg.services.messages.onQueuedInputApplied('msg_person_1', sessionId)
    expect(await o.store.messages.getMessage('msg_person_1')).toMatchObject({
      deliveryStatus: 'confirmed',
    })
    await expectReactionsSettle(o.store)
    const conversation = (await o.reg.live.concertmaster?.conversation(sessionId)) ?? []
    expect(conversation.map((entry) => [entry.kind, entry.body])).toEqual([
      ['user', 'explain the concertmaster thing'],
    ])
  })

  describe("raising its person's attention (POD-7536)", () => {
    const owner = firstAdminMemberId()
    async function owned(o: Oracle): Promise<SessionId> {
      const { sessionId } = await o.reg.live.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/w',
        ownerUserId: owner,
      })
      appliedReply(await mark(o, sessionId))
      return sessionId
    }
    function attention(o: Oracle) {
      const raised: { sessionId: string; title: string; body: string; ownerUserId: string }[] = []
      o.reg.bus.on('attention.raised', (event) => {
        raised.push(event)
      })
      return raised
    }
    const askedAt = async (o: Oracle, sessionId: SessionId) =>
      (await o.reg.live.sessions.sessionById(sessionId))?.concertmasterAskedAt
    // How many asks the record counts open (POD-7705): its sidebar row's words.
    const askCount = async (o: Oracle, sessionId: SessionId) =>
      (await o.reg.live.sessions.sessionById(sessionId))?.concertmasterAskCount

    it('an open ask makes the session record wait for its person, until it is settled', async () => {
      const o = await makeOracle()
      await enable(o)
      const sessionId = await owned(o)
      const raised = attention(o)
      expect(await askedAt(o, sessionId)).toBeUndefined()

      // A say is no ask: nothing waits, nothing is raised.
      await agentSubmit(o, sessionId, 'concertmaster.say', { body: 'Looking into it.' })
      expect(await askedAt(o, sessionId)).toBeUndefined()

      const before = await head(o)
      await agentSubmit(o, sessionId, 'concertmaster.ask', { title: 'Which database?' })
      const ask = ((await o.reg.live.concertmaster?.conversation(sessionId)) ?? []).find(
        (entry) => entry.kind === 'ask',
      )
      const opened = await askedAt(o, sessionId)
      expect(opened).toBe(ask?.createdAt)
      expect(await askCount(o, sessionId)).toBe(1)
      // The ask's own write republished the session record.
      const after = (await changeRows(o)).filter((row) => row.seq > before)
      expect(after.some((row) => row.entity === 'session' && row.entityId === sessionId)).toBe(true)
      // Its person hears of it from the row (POD-8408, POD-8422): the ask's write scheduled the
      // worker's notice, and the machine process's bus raises nothing.
      const pushes = await o.store.database.jobs.ofKind(
        o.store.workspaceId,
        concertmasterAskAttention.jobKind.kind,
      )
      expect(pushes).toHaveLength(1)
      expect(raised).toEqual([])

      // A second ask keeps the oldest as the anchor.
      await agentSubmit(o, sessionId, 'concertmaster.ask', {
        kind: 'todo',
        title: 'Rotate the key',
      })
      expect(await askedAt(o, sessionId)).toBe(opened)
      expect(await askCount(o, sessionId)).toBe(2)

      // Settled, by the person and by the agent: the session stops waiting.
      appliedReply(
        await submit(
          o,
          envelope(
            'concertmaster.respond',
            { sessionId, entryId: ask?.entryId, response: 'answered', text: 'Postgres' },
            'mut-respond-attention',
          ),
        ),
      )
      // The to-do is still open.
      expect(await askedAt(o, sessionId)).toEqual(expect.any(String))
      expect(await askCount(o, sessionId)).toBe(1)
      await agentSubmit(o, sessionId, 'concertmaster.retract', { number: 2 })
      expect(await askedAt(o, sessionId)).toBeUndefined()
      expect(await askCount(o, sessionId)).toBeUndefined()
    })

    it('a turn that ends with a say notifies once; an ack, or no new say, notifies nothing', async () => {
      const o = await makeOracle()
      await enable(o)
      const sessionId = await owned(o)
      const raised = attention(o)
      const at = new Date().toISOString()
      const working: AgentRuntimeState = { phase: 'working', since: at, nativeSubagentCount: 0 }
      const done: AgentRuntimeState = {
        phase: 'idle',
        since: at,
        nativeSubagentCount: 0,
        idle: { kind: 'done' },
      }
      const turnEnds = () =>
        o.reg.bus.emit('session.stateChanged', {
          sessionId,
          ownerUserId: owner,
          prev: working,
          next: done,
        })

      await agentSubmit(o, sessionId, 'concertmaster.ack', { body: 'On it.' })
      turnEnds()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(raised).toEqual([])

      await agentSubmit(o, sessionId, 'concertmaster.say', {
        body: 'Done: the fix is merged.\nDetails…',
      })
      await agentSubmit(o, sessionId, 'concertmaster.say', { body: 'Also: tests are green.' })
      turnEnds()
      await vi.waitFor(() =>
        expect(raised).toEqual([
          {
            sessionId,
            ownerUserId: owner,
            title: expect.any(String),
            body: 'Also: tests are green.',
          },
        ]),
      )
      // The next turn ends with no new say: nothing more.
      turnEnds()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(raised).toHaveLength(1)
    })

    it("reaches its person's hidden window as a notification: the turn's say", async () => {
      const o = await makeOracle()
      await enable(o)
      const sessionId = await owned(o)
      // The person's window, in the background: the in-app notice is what the
      // client turns into a browser or desktop notification.
      const sent: ServerMessage[] = []
      const client = attachTestClient(o.reg.clientGateway, (message) => sent.push(message))
      await o.reg.clientGateway.routeClientFrame(client, { type: 'presence', visible: false })
      const notices = () =>
        sent.filter(
          (message) => message.type === 'attentionEvent' && message.sessionId === sessionId,
        )

      // A turn reported by the daemon: working, a say, then idle.
      const state = (phase: 'working' | 'idle'): AgentRuntimeState => ({
        phase,
        since: new Date().toISOString(),
        nativeSubagentCount: 0,
        ...(phase === 'idle' ? { idle: { kind: 'done' as const } } : {}),
      })
      // The daemon's `sessionAgentState` machine report (POD-7682), applied as the batch path does.
      const report = (next: AgentRuntimeState) =>
        applySessionAgentState(o.reg, o.store.hostMachine!.id, { sessionId, state: next })
      await report(state('working'))
      await agentSubmit(o, sessionId, 'concertmaster.say', { body: 'The sidebar is merged.' })
      await report(state('idle'))
      await vi.waitFor(() =>
        expect(notices().map((notice) => 'body' in notice && notice.body)).toEqual([
          'The sidebar is merged.',
        ]),
      )
    })

    it('raises nothing while the feature is off', async () => {
      const o = await makeOracle()
      await enable(o)
      const sessionId = await owned(o)
      await agentSubmit(o, sessionId, 'concertmaster.say', { body: 'Result.' })
      appliedReply(
        await submit(
          o,
          envelope(
            'records.instancePreferences.edit',
            { id: INSTANCE_PREFERENCES_ROW_ID, patch: { experimental: { concertmaster: false } } },
            'mut-flag-off',
          ),
        ),
      )
      const raised = attention(o)
      const at = new Date().toISOString()
      o.reg.bus.emit('session.stateChanged', {
        sessionId,
        ownerUserId: owner,
        prev: { phase: 'working', since: at, nativeSubagentCount: 0 },
        next: { phase: 'idle', since: at, nativeSubagentCount: 0, idle: { kind: 'done' } },
      })
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(raised).toEqual([])
    })
  })
})
