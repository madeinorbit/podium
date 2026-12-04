/**
 * `podium memory` ON A COMPOSED SERVER (POD-7746, person memory design §5.2, §8, G2,
 * G5): the agent's writes over the relay inside `sync.submit`, the relay's reads,
 * the scope defaults in a lasting bot and in an ordinary session, the receipt a
 * Concertmaster's chat gets for every save, and the person's Undo.
 */

import {
  concertmasterMemoryOf,
  firstAdminMemberId,
  INSTANCE_PREFERENCES_ROW_ID,
  type SessionId,
} from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { seedRows } from '../../test-support/seed-rows'
import { disposeOracles, makeOracle, type Oracle } from '../sessions/oracle-support'
import { FAMILY_COMMAND_NAMES } from '../sync-write/family-commands'
import { appliedReply, envelope, submit } from '../sync-write/outbox-test-support'
import { PersonMemoryService } from './service'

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
  const requestId = `r-mem-${++request}`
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

interface Fact {
  id: string
  text: string
  scope: string
  tier: string
  said: boolean
}
interface Written {
  outcome: string
  result?: {
    outcome: 'saved' | 'reinforced'
    fact: Fact
    replaced: Fact | null
    receiptEntryId: string | null
  }
  refusal?: { message: string }
}

const write = async (o: Oracle, sessionId: SessionId, input: Record<string, unknown>) =>
  (
    await relay(
      o,
      sessionId,
      'sync',
      'submit',
      envelope('memory.write', input, `mut-mem-${++request}`),
    )
  ).result as Written

const recall = async (o: Oracle, sessionId: SessionId, input: Record<string, unknown>) =>
  (await relay(o, sessionId, 'memory', 'recall', input)).result as {
    scope: string
    facts: (Fact & { label: string | null })[]
  }

async function agent(o: Oracle): Promise<SessionId> {
  return (await o.reg.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/w' }))
    .sessionId
}

/** A Concertmaster: the feature on, and the session marked. */
async function bot(o: Oracle): Promise<SessionId> {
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
  const sessionId = await agent(o)
  appliedReply(
    await submit(
      o,
      envelope('concertmaster.assign', { sessionId, on: true }, `mut-mark-${++request}`),
    ),
  )
  return sessionId
}

const undo = async (o: Oracle, sessionId: SessionId, entryId: string) =>
  await submit(o, envelope('memory.undo', { sessionId, entryId }, `mut-undo-${++request}`))

const receipts = async (o: Oracle, sessionId: SessionId) =>
  ((await o.reg.modules.concertmaster?.conversation(sessionId)) ?? []).filter(
    (entry) => entry.kind === 'memory',
  )

describe('podium memory on the entry point', () => {
  it('are registered sync writes', async () => {
    const o = await makeOracle()
    for (const name of ['write', 'forget', 'undo']) {
      expect(o.reg.modules.syncWrite.registry.names()).toContain(`memory.${name}`)
      expect(FAMILY_COMMAND_NAMES).toContain(`memory.${name}`)
    }
  })

  it("an ordinary session writes its person's shared memory by default (G2, D3)", async () => {
    const o = await makeOracle()
    const sessionId = await agent(o)
    const saved = await write(o, sessionId, { text: 'Lives in CET.', said: true })
    expect(saved).toMatchObject({
      outcome: 'applied',
      result: {
        outcome: 'saved',
        fact: { scope: 'user', tier: 'log', said: true, text: 'Lives in CET.' },
        receiptEntryId: null,
      },
    })
    const fact = await o.store.personMemory.fact(saved.result!.fact.id)
    expect(fact?.ownerUserId).toBe(firstAdminMemberId())
    // `--shared` changes nothing outside a bot; `agent` is refused there.
    expect(
      (await write(o, sessionId, { text: 'Works late evenings.', shared: true })).result?.fact,
    ).toMatchObject({ scope: 'user' })
    // Recall: `all` finds it, `agent` is empty outside a bot.
    expect((await recall(o, sessionId, { query: 'CET' })).facts.map((f) => f.text)).toEqual([
      'Lives in CET.',
    ])
    expect((await recall(o, sessionId, { query: 'CET', scope: 'agent' })).facts).toEqual([])
    // Another session of the same person reads the same shared memory.
    const other = await agent(o)
    expect((await recall(o, other, { query: 'CET' })).facts).toHaveLength(1)
    // An ordinary session's write adds no receipt anywhere.
    expect(await receipts(o, sessionId)).toEqual([])
  })

  it("a lasting bot writes its own memory by default, --shared the person's (§5.2)", async () => {
    const o = await makeOracle()
    const sessionId = await bot(o)
    const own = await write(o, sessionId, { text: 'Posts the changelog on Fridays.' })
    expect(own.result?.fact).toMatchObject({ scope: 'agent' })
    const shared = await write(o, sessionId, { text: 'Prefers squash merges.', shared: true })
    expect(shared.result?.fact).toMatchObject({ scope: 'user' })
    // Recall by scope: agent is the bot's own, user the shared memory.
    expect((await recall(o, sessionId, { query: 'changelog', scope: 'agent' })).facts).toHaveLength(
      1,
    )
    expect((await recall(o, sessionId, { query: 'changelog', scope: 'user' })).facts).toEqual([])
    // An ordinary session of the same person does not see the bot's own memory.
    const plain = await agent(o)
    expect((await recall(o, plain, { query: 'changelog' })).facts).toEqual([])
    expect((await recall(o, plain, { query: 'squash' })).facts).toHaveLength(1)
    // `show` prints the section exactly as this session's prompt holds it (POD-7748).
    const shown = (await relay(o, sessionId, 'memory', 'show', {})).result as { text: string }
    expect(shown.text).toBe(await o.reg.modules.memoryPrompt!.forSession(sessionId))
    expect(shown.text).toContain('Posts the changelog on Fridays.')
    expect(shown.text).toContain('Prefers squash merges.')
    // Phase 1 (D2): an ordinary session gets no section, and `show` says so with ''.
    expect(((await relay(o, plain, 'memory', 'show', {})).result as { text: string }).text).toBe('')
  })

  it('refuses an unknown tier and a direct write outside sync.submit', async () => {
    const o = await makeOracle()
    const sessionId = await agent(o)
    const bad = await write(o, sessionId, { text: 'x y z', tier: 'memo' })
    expect(bad.outcome).toBe('rejected')
    expect(bad.refusal?.message).toMatch(/Unknown tier "memo"/)
    const direct = await relay(o, sessionId, 'memory', 'write', { text: 'Lives in CET.' })
    expect(direct.ok).toBe(false)
  })

  it('a Concertmaster save gets a receipt in its chat; Undo forgets the fact (G5)', async () => {
    const o = await makeOracle()
    const sessionId = await bot(o)
    const saved = await write(o, sessionId, { text: 'Travelling to Lisbon this week.' })
    const factId = saved.result!.fact.id
    const [receipt] = await receipts(o, sessionId)
    expect(receipt).toMatchObject({ kind: 'memory', body: 'Travelling to Lisbon this week.' })
    expect(receipt!.entryId).toBe(saved.result!.receiptEntryId)
    expect(concertmasterMemoryOf(receipt!.entryId)).toEqual({ factId, replacedFactId: null })
    // A duplicate only reinforces: nothing new was remembered, so no second receipt.
    const again = await write(o, sessionId, { text: 'travelling to lisbon this week' })
    expect(again.result?.outcome).toBe('reinforced')
    expect(await receipts(o, sessionId)).toHaveLength(1)

    expect(appliedReply(await undo(o, sessionId, receipt!.entryId)).result).toEqual({
      ok: true,
      undone: true,
    })
    expect(await o.store.personMemory.fact(factId)).toBeUndefined()
    const [undone] = await receipts(o, sessionId)
    expect(undone).toMatchObject({ status: 'undone', settledBy: 'user' })
    // A second Undo (another device) changes nothing.
    expect(appliedReply(await undo(o, sessionId, receipt!.entryId)).result).toEqual({
      ok: true,
      undone: false,
    })
  })

  it('Undo of a correction brings back the fact it replaced', async () => {
    const o = await makeOracle()
    const sessionId = await bot(o)
    const first = await write(o, sessionId, { text: 'Release 1.0 is due 15 January.' })
    const oldId = first.result!.fact.id
    const fixed = await write(o, sessionId, {
      text: 'Release 1.0 shipped on 14 January.',
      replaces: oldId,
    })
    expect(fixed.result?.replaced?.id).toBe(oldId)
    const entryId = fixed.result!.receiptEntryId!
    expect(concertmasterMemoryOf(entryId)).toEqual({
      factId: fixed.result!.fact.id,
      replacedFactId: oldId,
    })
    appliedReply(await undo(o, sessionId, entryId))
    expect(await o.store.personMemory.fact(fixed.result!.fact.id)).toBeUndefined()
    expect(await o.store.personMemory.fact(oldId)).toMatchObject({
      replacedBy: null,
      validUntil: null,
    })
  })

  it("refuses an Undo by an agent, and a receipt of another session's", async () => {
    const o = await makeOracle()
    const sessionId = await bot(o)
    const saved = await write(o, sessionId, { text: 'Uses a standing desk.' })
    const entryId = saved.result!.receiptEntryId!
    const byAgent = await relay(
      o,
      sessionId,
      'sync',
      'submit',
      envelope('memory.undo', { sessionId, entryId }, `mut-agent-undo-${++request}`),
    )
    expect((byAgent.result as { outcome?: string } | undefined)?.outcome ?? 'refused').not.toBe(
      'applied',
    )
    const other = await bot(o)
    expect(await undo(o, other, entryId)).toMatchObject({
      outcome: 'rejected',
      refusal: { kind: 'target-not-found' },
    })
    expect(await o.store.personMemory.fact(saved.result!.fact.id)).toBeDefined()
  })

  it("the person's memory switch, set as a preference, refuses an agent's write", async () => {
    const o = await makeOracle()
    const sessionId = await agent(o)
    const owner = firstAdminMemberId()
    const at = new Date().toISOString()
    // A setting the test sets up, below the change log (spawn-credential.test.ts).
    await seedRows(o.store, async () => {
      await o.store.settings.userPreferences.set(owner, 'memory.enabled', false, at)
    })
    const refused = await write(o, sessionId, { text: 'Lives in CET.' })
    expect(refused.outcome).toBe('rejected')
    expect(refused.refusal?.message).toMatch(/turned memory off/)
    // A setting the test sets up, below the change log (spawn-credential.test.ts).
    await seedRows(o.store, async () => {
      await o.store.settings.userPreferences.set(owner, 'memory.enabled', true, at)
    })
    expect((await write(o, sessionId, { text: 'Lives in CET.' })).outcome).toBe('applied')
  })

  it('with the memory switch off, a write is refused with a clear message (§8.3)', async () => {
    const o = await makeOracle()
    const sessionId = await agent(o)
    const memory = new PersonMemoryService({
      facts: o.store.personMemory,
      sessions: o.store.sessions,
      settingsOf: async () => ({ enabled: false, budgetTokens: null }),
    })
    await expect(
      memory.write({ kind: 'session', sessionId }, { text: 'Lives in CET.' }),
    ).rejects.toThrow(/turned memory off/)
  })
})

interface Summary {
  id: string
  text: string
  tier: string
  scope: string
  said: boolean
}

const person = async (o: Oracle, name: string, input: Record<string, unknown>) =>
  await submit(o, envelope(`memory.${name}`, input, `mut-person-${++request}`))

describe("the Memory screen: the person's commands and reads (POD-7748, design §10)", () => {
  it('are registered sync writes', async () => {
    const o = await makeOracle()
    for (const name of ['edit', 'pin', 'correct', 'remove', 'revert']) {
      expect(o.reg.modules.syncWrite.registry.names()).toContain(`memory.${name}`)
      expect(FAMILY_COMMAND_NAMES).toContain(`memory.${name}`)
    }
  })

  it('preview is byte for byte what `podium memory show` prints in a plain session', async () => {
    const o = await makeOracle()
    const plain = await agent(o)
    await write(o, plain, { text: 'Timezone: Europe/Berlin.', tier: 'profile', said: true })
    await write(o, plain, { text: 'Prefers squash merges.' })
    // A bot's own fact is not in what a plain session gets.
    const own = await bot(o)
    await write(o, own, { text: 'Posts the changelog on Fridays.' })
    const preview = await o.call.memory.preview()
    expect(preview.enabled).toBe(true)
    expect(preview.budgetTokens).toBe(800)
    expect(preview.text).toContain('- (said) Timezone: Europe/Berlin.')
    expect(preview.text).not.toContain('changelog')
    expect(preview.tokens).toBe(Math.ceil(preview.text.length / 4))
    // Once memory reaches every session (phase 2), a plain session's `show` is the preview.
    vi.spyOn(o.reg.modules.memoryPrompt!, 'reaches').mockResolvedValue(true)
    const shown = (await relay(o, plain, 'memory', 'show', {})).result as { text: string }
    expect(shown.text).toBe(preview.text)
  })

  it('edit marks the fact as said by the person; pin moves it to the profile', async () => {
    const o = await makeOracle()
    const sessionId = await agent(o)
    const saved = (await write(o, sessionId, { text: 'Prefers squash merges.' })).result!.fact
    expect(saved.said).toBe(false)
    const edited = appliedReply(
      await person(o, 'edit', { factId: saved.id, text: 'Prefers squash merges on main.' }),
    ).result as { fact: Summary }
    expect(edited.fact).toMatchObject({ text: 'Prefers squash merges on main.', said: true })
    const pinned = appliedReply(await person(o, 'pin', { factId: saved.id, pinned: true }))
      .result as { fact: Summary }
    expect(pinned.fact.tier).toBe('profile')
    expect(await o.store.personMemory.fact(saved.id)).toMatchObject({
      pinned: true,
      fadesAtMs: null,
    })
    appliedReply(await person(o, 'pin', { factId: saved.id, pinned: false }))
    expect(await o.store.personMemory.fact(saved.id)).toMatchObject({ tier: 'log', pinned: false })
  })

  it('pin past the budget is refused with the reason', async () => {
    const o = await makeOracle()
    const sessionId = await agent(o)
    const owner = firstAdminMemberId()
    await seedRows(o.store, async () => {
      await o.store.settings.userPreferences.set(
        owner,
        'memory.budgetTokens',
        300,
        new Date().toISOString(),
      )
    })
    const long = (n: number) => `Fact ${n}: ${'words that fill the profile '.repeat(9)}`.trim()
    for (let n = 1; n <= 6; n += 1) await write(o, sessionId, { text: long(n) })
    const facts = await o.store.personMemory.factsOf(owner)
    let refusal: { message: string } | undefined
    for (const fact of facts) {
      const reply = await person(o, 'pin', { factId: fact.id, pinned: true })
      if (reply.outcome !== 'applied') {
        refusal = (reply as { refusal?: { message: string } }).refusal
        break
      }
    }
    expect(refusal?.message).toMatch(/would pass the profile's budget of 300 tokens/)
  })

  it('correct keeps the old fact as history; revert brings it back', async () => {
    const o = await makeOracle()
    const sessionId = await agent(o)
    const old = (await write(o, sessionId, { text: 'Release 1.0 is due 15 January.' })).result!.fact
    const corrected = appliedReply(
      await person(o, 'correct', { factId: old.id, text: 'Release 1.0 shipped on 14 January.' }),
    ).result as { fact: Summary; replaced: Summary }
    expect(corrected.fact).toMatchObject({ said: true, scope: 'user', tier: 'log' })
    expect(corrected.replaced.id).toBe(old.id)
    expect(await o.store.personMemory.fact(old.id)).toMatchObject({
      replacedBy: corrected.fact.id,
    })
    appliedReply(await person(o, 'revert', { factId: corrected.fact.id, replacedFactId: old.id }))
    expect(await o.store.personMemory.fact(corrected.fact.id)).toBeUndefined()
    expect(await o.store.personMemory.fact(old.id)).toMatchObject({ replacedBy: null })
  })

  it("remove forgets a fact; an agent may not use the person's commands", async () => {
    const o = await makeOracle()
    const sessionId = await agent(o)
    const fact = (await write(o, sessionId, { text: 'Uses a standing desk.' })).result!.fact
    const byAgent = await relay(
      o,
      sessionId,
      'sync',
      'submit',
      envelope('memory.remove', { factId: fact.id }, `mut-agent-remove-${++request}`),
    )
    expect((byAgent.result as { outcome?: string } | undefined)?.outcome ?? 'refused').not.toBe(
      'applied',
    )
    expect(await o.store.personMemory.fact(fact.id)).toBeDefined()
    appliedReply(await person(o, 'remove', { factId: fact.id }))
    expect(await o.store.personMemory.fact(fact.id)).toBeUndefined()
    expect(await person(o, 'remove', { factId: fact.id })).toMatchObject({
      outcome: 'rejected',
      refusal: { kind: 'target-not-found' },
    })
  })

  it('search answers the ids of matching facts, history included; export holds every field', async () => {
    const o = await makeOracle()
    const sessionId = await agent(o)
    const old = (await write(o, sessionId, { text: 'Travelling to Lisbon this week.' })).result!
      .fact
    await write(o, sessionId, { text: 'Travelling to Porto this week.', replaces: old.id })
    await write(o, sessionId, { text: 'Prefers squash merges.' })
    const found = await o.call.memory.search({ query: 'travelling' })
    expect(found.factIds).toHaveLength(2)
    expect(found.factIds).toContain(old.id)

    const exported = await o.call.memory.export()
    expect(exported.facts).toHaveLength(3)
    const stored = await o.store.personMemory.factsOf(firstAdminMemberId())
    for (const fact of exported.facts) {
      const { evidence, ...row } = fact
      expect(row).toEqual(stored.find((s) => s.id === fact.id))
      expect(evidence.length).toBeGreaterThan(0)
      expect(Object.keys(evidence[0]!).sort()).toEqual(
        ['at', 'atMs', 'factId', 'id', 'kind', 'messageId', 'saidByPerson', 'sessionId'].sort(),
      )
    }
    // A JSON round trip keeps every field.
    expect(JSON.parse(JSON.stringify(exported))).toEqual(exported)
  })
})
