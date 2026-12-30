/**
 * THE PROTOCOL-ASK ROUND TRIP, ON THE SERVER SIDE (POD-1761 W5; POD-2023 review,
 * finding 2).
 *
 * ---------------------------------------------------------------------------
 * WHAT WAS UNTESTED, AND WHY IT MATTERED
 * ---------------------------------------------------------------------------
 *
 * W5's headline claim is "permission/question events → W2 PendingInteractions
 * answered via REST". The DRIVER half is covered by the conformance corpus
 * against a real listener. The SERVER half — the seam W2 declared and W5 filled —
 * had no test at any level: the structured delivery port and the `structuredDelivery`
 * capability appeared in zero test files, and the live e2e deliberately does not
 * answer anything. So the composition surface → `InteractionService.answer` →
 * the runtime gateway → the daemon → the driver → `POST /permission/{id}/reply`
 * had never executed, anywhere, ever.
 *
 * This is a SEAM test rather than another live lane, and deliberately so: what
 * was unproven is the WIRING — that an ask carries the driver's own identity into
 * the aggregate, that a structured ask stops being refused once a route exists,
 * and that the answer leaves through the structured door instead of being typed
 * at a terminal the session does not have. None of that needs a model.
 */

import type { SessionId } from '@podium/model'
import { asMachineId, asSessionId } from '@podium/model'
import type { InteractionAnswer, PendingInteraction } from '@podium/protocol'
import { beforeEach, describe, expect, it } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { workspaceQueries } from '../../store/executor/sync-drizzle'
import { InteractionsRepository } from '../../store/interactions'
import { deliveringThrough } from '../../test-support/interaction-delivery'
import { openMigratedTestDatabase } from '../../test-support/migrated-database'
import { stageASeam } from '../../test-support/stage-a-seam'
import { SYSTEM_INBOX_PRINCIPAL } from '../sessions/inbox'
import { driverInteractionId } from './identity'
import { InteractionService, unsupportedAnswerReason } from './service'

const SESSION = asSessionId('44444444-4444-4444-8444-444444444444')

/** The ask an opencode session's driver produces: its OWN request id, protocol
 *  source, structured answerability. Exactly what `runtimeInteractionAsked`
 *  carries. */
const protocolAsk = (id = 'per_live_1'): PendingInteraction & { sessionId: SessionId } => ({
  id,
  sessionId: SESSION,
  kind: 'permission',
  payload: { v: 1, toolName: 'bash', inputSummary: 'echo hello', canAlwaysAllow: true },
  askedAt: '2026-08-14T00:00:00.000Z',
  source: 'protocol',
  answerable: 'structured',
})

interface Harness {
  service: InteractionService
  delivered: { sessionId: SessionId; interactionId: string; answer: InteractionAnswer }[]
  keystrokes: { sessionId: SessionId; answer: string }[]
  published: string[]
}

function harness(opts: { structured?: boolean } = {}): Harness {
  const delivered: Harness['delivered'] = []
  const keystrokes: Harness['keystrokes'] = []
  const published: string[] = []
  const aggregate = new InteractionService({
    // A REAL migrated database, like every sibling suite: the aggregate's
    // idempotence comes from the row's own `status = 'asked'` guard, and a fake
    // store would prove the test's guard rather than the aggregate's.
    store: new InteractionsRepository(
      workspaceQueries(stageASeam(openMigratedTestDatabase()), SELF_HOSTED_WORKSPACE_ID),
    ),
    // A live session with no stored state: these asks come from a driver, with no guard.
    sessionWrite: async (_sessionId, write) => await write({ ended: false, agentState: undefined }),
    turnEpochOf: async () => undefined,
    now: () => '2026-08-14T00:00:01.000Z',
    publish: async (row) => {
      published.push(row.id)
    },
    readTranscript: async () => ({ items: [] }),
    policyPrincipal: () => SYSTEM_INBOX_PRINCIPAL,
    ...(opts.structured === false
      ? {}
      : {
          // The driver's answers are `session.answer` machine commands (POD-8064): the order is
          // what this seam sees; the driver's reply is the command's end
          // (`answer-command.test.ts` holds the refusal table, one test per name).
          driverAnswers: {
            machineOf: async () => asMachineId('m-1'),
            order: async (input) => {
              delivered.push({
                sessionId: input.row.sessionId as SessionId,
                interactionId: driverInteractionId(input.row),
                answer: input.answer,
              })
            },
          },
        }),
  })
  // The machine process's delivery, passed to each call that may type an answer (POD-8167).
  const service = deliveringThrough(aggregate, {
    deliver: async (input) => {
      keystrokes.push({ sessionId: input.sessionId, answer: input.answer })
      // `choices` is REQUIRED on the menu arm of `AnswerDeliveryResult` — it is
      // what the digit path actually pressed, and the audit trail reads it. An
      // earlier version of this fake omitted it and took the epic's whole-graph
      // typecheck red (caught by POD-2059's review); a per-package run had gone
      // green because the fake's inferred type only meets the real one at this
      // seam.
      return { ok: true, via: 'menu', choices: [] }
    },
  })
  return { service, delivered, keystrokes, published }
}

describe('a protocol ask entering the aggregate', () => {
  let h: Harness
  beforeEach(() => {
    h = harness()
  })

  it("keeps the DRIVER's own id, source and answerability", async () => {
    const { row, inserted } = (await h.service.ask({ interaction: protocolAsk() }))!
    expect(inserted).toBe(true)
    /**
     * THE THREE FIELDS THE WIRING COMMENTS PROMISE ARE "CARRIED RATHER THAN
     * RE-DERIVED", asserted rather than promised.
     *
     * The id in particular: it is opencode's `per_…`, which is the handle the
     * driver must reply against. An aggregate that minted its own would need a
     * private map from ours to theirs whose only failure mode is losing an entry
     * and stranding a blocked session.
     */
    expect(row.id).toBe('per_live_1')
    expect(row.source).toBe('protocol')
    expect(row.answerable).toBe('structured')
    expect(row.status).toBe('asked')
    expect(h.published).toContain('per_live_1')
  })

  it('does NOT fingerprint-merge two distinct asks that look alike', async () => {
    // A classifier-sourced ask has no identity of its own, so the aggregate
    // collapses look-alikes. A protocol ask HAS one, and merging two real asks
    // because their text matched would lose one of them permanently.
    await h.service.ask({ interaction: protocolAsk('per_a') })
    await h.service.ask({ interaction: protocolAsk('per_b') })
    expect((await h.service.listOpen(SESSION)).map((r) => r.id).sort()).toEqual(['per_a', 'per_b'])
  })
})

describe('answering a structured ask', () => {
  it('LEAVES THROUGH THE STRUCTURED DOOR, never the keystroke one', async () => {
    const h = harness()
    await h.service.ask({ interaction: protocolAsk() })
    const outcome = await h.service.answer({
      id: 'per_live_1',
      answer: { kind: 'permission', decision: 'allow-once' },
      answeredBy: 'human',
      principal: SYSTEM_INBOX_PRINCIPAL,
    })
    expect(outcome).toEqual({ ok: true, ordered: true })
    // The whole point: this session has no PTY. Typing digits at it would be
    // answering a menu that does not exist, and `deliverAnswerToSession` would
    // have had nowhere to send them.
    expect(h.keystrokes).toHaveLength(0)
    expect(h.delivered).toHaveLength(1)
    expect(h.delivered[0]?.interactionId).toBe('per_live_1')
    expect(h.delivered[0]?.answer).toEqual({ kind: 'permission', decision: 'allow-once' })
    // …and the row says the answer is ORDERED: its command's end writes how it was
    // delivered, which is the audit trail a headless run is judged on.
    expect((await h.service.get('per_live_1'))?.deliveredVia).toBe('ordered')
    expect((await h.service.get('per_live_1'))?.status).toBe('answered')
  })

  it('is REFUSED when no structured route is wired, with the true reason', async () => {
    const h = harness({ structured: false })
    await h.service.ask({ interaction: protocolAsk() })
    const outcome = await h.service.answer({
      id: 'per_live_1',
      answer: { kind: 'permission', decision: 'allow-once' },
      answeredBy: 'human',
      principal: SYSTEM_INBOX_PRINCIPAL,
    })
    // W2's blanket "structured answering needs a protocol driver" is gone — W5
    // shipped one. What remains is a refusal for a BUILD with no route to it,
    // which is a different and true statement.
    expect(outcome).toMatchObject({ ok: false, reason: 'not-yet-supported' })
    expect(h.keystrokes).toHaveLength(0)
    // The ask stays OPEN, which is what keeps the session visibly blocked
    // instead of falsely resolved.
    expect((await h.service.get('per_live_1'))?.status).toBe('asked')
  })

  it('is idempotent — a second answer is refused, not re-delivered', async () => {
    const h = harness()
    await h.service.ask({ interaction: protocolAsk() })
    const input = {
      id: 'per_live_1',
      answer: { kind: 'permission', decision: 'allow-once' } as InteractionAnswer,
      answeredBy: 'human' as const,
      principal: SYSTEM_INBOX_PRINCIPAL,
    }
    expect((await h.service.answer(input)).ok).toBe(true)
    expect(await h.service.answer(input)).toMatchObject({ ok: false, reason: 'already-answered' })
    // One decision, one REST reply. A second would answer a request opencode has
    // already closed.
    expect(h.delivered).toHaveLength(1)
  })
})

describe('the refusal predicate', () => {
  it('refuses a structured ask only where nothing can deliver one', () => {
    const row = { kind: 'permission', answerable: 'structured' } as const
    expect(unsupportedAnswerReason(row, { structuredDelivery: true })).toBeNull()
    expect(unsupportedAnswerReason(row, { structuredDelivery: false })).toContain(
      'no structured delivery route',
    )
  })

  it('still refuses a keystroke-emulated PERMISSION, which POD-707 never shipped', () => {
    // Unchanged by W5, and it must stay that way: the native menu's ordinals vary
    // per ask, so a denial can approve. A structured route for opencode does not
    // make a terminal menu safe to type at.
    expect(
      unsupportedAnswerReason(
        { kind: 'permission', answerable: 'keystroke-emulated' },
        { structuredDelivery: true },
      ),
    ).toContain('POD-707')
  })

  it('refuses a plan in a terminal, and takes one over the harness’s own protocol', () => {
    const plan = (answerable: 'keystroke-emulated' | 'structured') =>
      unsupportedAnswerReason({ kind: 'plan-approval', answerable }, { structuredDelivery: true })
    expect(plan('keystroke-emulated')).toContain('Answer it at the terminal')
    expect(plan('structured')).toBeNull()
  })
})
